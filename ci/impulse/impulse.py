"""CI-IMPULSE-001/1.1. Trusted host supplies current observations separately."""
import json,sqlite3,datetime as dt
from contextlib import contextmanager
from pathlib import Path
from hashlib import sha256
from jsonschema import Draft202012Validator, FormatChecker
schema=json.loads(Path(__file__).with_name('passport.schema.json').read_text())
Draft202012Validator.check_schema(schema)
validator=Draft202012Validator(schema,format_checker=FormatChecker())
def encode(x):
    return json.dumps(x,sort_keys=True,separators=(',',':'),allow_nan=False)
def digest(x):
    return sha256(encode(x).encode()).hexdigest()
def identity(p):
    return encode([p['owner_ref'],p['space'],p['source'],p['id']])
def core(p):
    return digest([identity(p),p['intent'],p['context'],p['kind'],p['basis_ref'],
        p['actor_ref'],p['clock']['origin'],p['execution']['key'],p['validity']['deadline'],
        p['validity']['condition_ref'],{k:v for k,v in p['authority'].items() if k!='execution_ref'},p['route']['reply_to'],p['route']['limit'],p['validity']['reconfirm']])
def proof(p):
    return digest([core(p),p['chronology'],p['execution']['receipt'],p['evidence']['readback'],
                   p['evidence']['required']])
def stamp(s):
    return dt.datetime.fromisoformat(s.replace('Z','+00:00'))

CLOSED={'EXPIRED','DENIED','CANCELLED','REVOKED'}
def decide(p,g):
    validator.validate(p)
    ok=lambda k:g.get(k) is True
    state=p['lifecycle']['state']
    eff=p['execution']['status']
    v=p['validity']
    if not ok('identity') or not ok('intake'):return 'DENIED'
    if g.get('binding')!=core(p) or ok('same_id_conflict'):return 'REVIEW'
    if eff in ('unknown','reserved','applied'):return 'RECONCILE'
    if ok('deleted') or p['lifecycle']['tombstone']:return 'REVOKED'
    if state in CLOSED:return state
    if v['cancelled']:return 'CANCELLED'
    if not ok('current') or not ok('revocations_checked') or g.get('deleted') is not False:return 'WAIT'
    if eff=='verified':
        e=p['evidence']
        if not (ok('independent') and e['verifier'] and e['verifier']!=g.get('executor')
                and g.get('executor') and e['readback'] and g.get('verified_read')==proof(p)):
            return 'RECONCILE'
        required=g.get('required')
        if not (ok('registry') and isinstance(required,list) and
                (required or ok('empty_authorized')) and sorted(required)==sorted(e['required'])
                and p['chronology']['receipt'] and p['chronology']['sequence']
                and p['chronology']['epoch'] and e['neuro_ack']
                and set(required)==set(e['acks']) and
                g.get('verified_acks')==digest([proof(p),e['acks'],e['neuro_ack']])):
            return 'SYNC'
        return 'NO_OP' if state=='DONE' else 'CHECK_COMPLETION'
    if state not in {'RECEIVED','READY','WAIT','REVIEW'}:return 'REVIEW'
    if state in {'WAIT','REVIEW'} and not ok('resume_authorized'):return state
    if not ok('time_ok') or p['clock']['quality']!='trusted':return 'WAIT'
    now=g.get('now')
    if not isinstance(now,dt.datetime) or now.utcoffset() is None:return 'WAIT'
    try:
        if ok('expired') or (v['deadline'] and stamp(v['deadline'])<=now):return 'EXPIRED'
        if stamp(p['clock']['origin'])>now:return 'WAIT'
    except (ValueError,OverflowError):return 'WAIT'
    if not ok('condition') or v['reconfirm'] or not ok('version_ok'):return 'REVIEW'
    if not (ok('dependencies') and ok('evidence_ok') and ok('policy_current')):return 'WAIT'
    if p['kind'] in {'hypothesis','forecast'} and not ok('independent_basis'):return 'REVIEW'
    if g.get('protected_change') is not False and not ok('owner_decision'):return 'REVIEW'
    if g.get('competent') is False:
        r=p['route'];here=g.get('here');dest=g.get('next')
        if not (ok('forward_allowed') and isinstance(here,str) and isinstance(dest,str) and here.strip() and dest.strip() and here!=dest):return 'WAIT'
        if here in r['visited'] or dest in r['visited'] or len(r['visited'])>=r['limit']:return 'WAIT'
        return 'FORWARD'
    if not ok('competent') or not ok('permission'):return 'DENIED'
    if p['intent']['scope']=='global' and not ok('exclusive_epoch'):return 'WAIT'
    return 'RESERVE'

class Journal:
    """Single local SQLite authority. Keep this file on local storage only."""
    def __init__(self,path):
        self.db=sqlite3.connect(path,isolation_level=None,timeout=10)
        self.db.execute('pragma synchronous=FULL')
        self.db.executescript("""
        create table if not exists events(id text primary key, payload text, fingerprint text,
            effect text unique, state text, seq integer unique, receipt text);
        create table if not exists outbox(id text primary key);
        create table if not exists writer(single integer primary key check(single=1),epoch integer,
            holder text,active text,seq integer);
        insert or ignore into writer values(1,0,null,null,0);
        create table if not exists revoked(id text primary key);
        """)
    @contextmanager
    def tx(self):
        self.db.execute('begin immediate')
        try:
            yield self.db
            self.db.commit()
        except BaseException:
            self.db.rollback()
            raise
    def transfer(self,old,holder):
        # Local CAS only. Host must independently authorize handover.
        if not holder:raise ValueError('holder')
        with self.tx() as db:
            return db.execute('update writer set epoch=epoch+1,holder=? where epoch=?',
                              (holder,old)).rowcount==1
    def receive(self,p):
        validator.validate(p)
        key=identity(p)
        with self.tx() as db:
            if db.execute('select 1 from revoked where id=?',(key,)).fetchone():return 'REVOKED'
            row=db.execute('select fingerprint,payload,state from events where id=?',(key,)).fetchone()
            if row:
                return row[2] if row[:2]==(core(p),encode(p)) else 'REVIEW'
            if any(p['chronology'].values()) or any(p['clock'][k] for k in ['registered','executed']) or p['execution']['receipt']:return 'REVIEW'
            if p['execution']['status']!='none' or p['lifecycle']['state']!='RECEIVED':
                return 'REVIEW'
            if p['validity']['cancelled'] or p['lifecycle']['tombstone']:return 'REVIEW'
            effect=encode([p['owner_ref'],p['execution']['key']])
            if db.execute('select 1 from events where effect=?',(effect,)).fetchone():return 'REVIEW'
            db.execute("insert into events values(?,?,?,?,'PENDING',null,null)",(key,encode(p),core(p),effect))
            db.execute('insert into outbox values(?)',(key,))
            return 'PENDING'
    def revoke(self,key):
        with self.tx() as db:
            db.execute('insert or ignore into revoked values(?)',(key,))
            db.execute('delete from outbox where id=?',(key,))
            db.execute("update events set payload=null,state='REVOKED' where id=?",(key,))
    def reserve(self,key,holder,epoch,observe):
        with self.tx() as db:
            if db.execute('select 1 from revoked where id=?',(key,)).fetchone():return 'REVOKED'
            payload,state=db.execute('select payload,state from events where id=?',(key,)).fetchone()
            if state!='PENDING':return 'RECONCILE' if state=='RESERVED' else state
            p=json.loads(payload)
            result=decide(p,observe(json.loads(payload)))
            if result in CLOSED:
                db.execute('update events set state=? where id=?',(result,key))
                db.execute('delete from outbox where id=?',(key,))
            if result!='RESERVE':return result
            seq=None
            if p['intent']['scope']=='global':
                current,owner,active,last=db.execute('select epoch,holder,active,seq from writer').fetchone()
                if not owner or (epoch,holder)!=(current,owner) or active:return 'WAIT'
                seq=last+1
                db.execute('update writer set active=?,seq=?',(key,seq))
            db.execute("update events set state='RESERVED',seq=? where id=?",(seq,key))
            return 'RESERVE'
    def readback(self,key,holder,epoch,verify):
        with self.tx() as db:
            payload,state,seq=db.execute('select payload,state,seq from events where id=?',(key,)).fetchone()
            if state!='RESERVED':return state
            if seq and db.execute('select epoch,holder,active from writer').fetchone()!=(epoch,holder,key):
                return 'WAIT'
            p=json.loads(payload)
            receipt=verify(json.loads(payload))
            if not receipt or receipt.get('core')!=core(p) or not receipt.get('ref') or receipt.get('matched') is not True:
                return 'RECONCILE'
            db.execute("update events set state='SYNC',receipt=? where id=?",(encode(receipt),key))
            db.execute('update writer set active=null where active=?',(key,))
            return 'SYNC'
    def finish(self,key,p,g):
        with self.tx() as db:
            fingerprint,state,seq,receipt=db.execute('select fingerprint,state,seq,receipt from events where id=?',(key,)).fetchone()
            if state!='SYNC':return state
            validator.validate(p)
            if core(p)!=fingerprint or p['lifecycle']['state']!='DONE':return 'REVIEW'
            if seq and p['chronology']['sequence']!=seq:return 'REVIEW'
            if json.loads(receipt)['ref']!=p['evidence']['readback']:return 'REVIEW'
            result=decide(p,g)
            if result!='NO_OP':return result
            db.execute("update events set state='DONE',payload=? where id=?",(encode(p),key))
            db.execute('delete from outbox where id=?',(key,))
            return 'DONE'
