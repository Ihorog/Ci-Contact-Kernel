from impulse import *
import unittest,tempfile,copy,concurrent.futures
def sample():
    return json.loads(Path(__file__).with_name('example.json').read_text())
def gates(p):
    g=dict.fromkeys('identity intake current revocations_checked time_ok condition version_ok dependencies evidence_ok policy_current competent permission exclusive_epoch'.split(),True)
    return dict(g,deleted=False,binding=core(p),protected_change=False,now=dt.datetime(2026,12,28,tzinfo=dt.timezone.utc))
def done(p):
    p=copy.deepcopy(p)
    p['lifecycle']['state']='DONE'
    p['execution'].update(status='verified',receipt='r1')
    p['clock'].update(executed=p['clock']['origin'],registered=p['clock']['origin'])
    p['authority']['execution_ref']='permit'
    p['chronology'].update(epoch=1,sequence=1,receipt='r5')
    p['evidence'].update(verifier='observer',readback='r2',neuro_ack='r3',acks={'phone':'r4'})
    return p
def ack(p):
    e=p['evidence']
    return dict(gates(p),independent=True,executor='device',registry=True,required=['phone'],
        verified_read=proof(p),verified_acks=digest([proof(p),e['acks'],e['neuro_ack']]))
def case(**changes):
    p=sample()
    for k,v in changes.items():p[k].update(v)
    return p
class Test(unittest.TestCase):
    def test_ledger(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=tmp+'/db';j=Journal(path);p=sample();key=identity(p)
            self.assertTrue(j.transfer(0,'a'))
            self.assertEqual(j.receive(p),'PENDING')
            self.assertEqual(j.receive(case(intent={'target':'another'})),'REVIEW')
            self.assertEqual(j.receive(dict(p,id='collision')),'REVIEW')
            j.db.close()
            def race(i):
                u=Journal(path)
                try:return u.reserve(key,'a',1,gates)
                finally:u.db.close()
            with concurrent.futures.ThreadPoolExecutor(4) as pool:
                self.assertEqual(list(pool.map(race,range(8))).count('RESERVE'),1)
            j=Journal(path)
            self.assertTrue(j.transfer(1,'b'))
            self.assertFalse(j.transfer(1,'c'))
            q=dict(case(execution={'key':'second'},intent={'target':'other'}),id='second')
            k=identity(q);j.receive(q)
            self.assertEqual(j.reserve(k,'b',2,gates),'WAIT')
            self.assertEqual(j.readback(key,'a',1,lambda p:None),'WAIT')
            self.assertEqual(j.readback(key,'b',2,lambda p:None),'RECONCILE')
            self.assertEqual(j.readback(key,'b',2,lambda p:dict(core=core(p),ref='r2',matched=True)),'SYNC')
            self.assertEqual(j.reserve(k,'a',1,gates),'WAIT')
            d=done(p)
            self.assertEqual(j.finish(key,d,gates(d)),'RECONCILE')
            self.assertEqual(j.finish(key,d,ack(d)),'DONE')
            self.assertEqual(j.db.execute('select count(*) from outbox').fetchone()[0],1)
            self.assertEqual(j.reserve(k,'b',2,gates),'RESERVE')
            j.revoke(key);j.db.close();j=Journal(path)
            self.assertEqual(j.receive(p),'REVOKED')
            j.db.close()
    def test_rollback(self):
        j=Journal(':memory:')
        j.db.execute("create trigger fail before insert on outbox begin select raise(abort,'stop'); end")
        with self.assertRaises(sqlite3.IntegrityError):j.receive(sample())
        self.assertEqual(j.db.execute('select count(*) from events').fetchone()[0],0)
        j.db.close()
def test(name,result,p=None,**kw):
    p=p or sample()
    def run(self):self.assertEqual(decide(p,dict(gates(p),**kw)),result)
    setattr(Test,'test_'+name,run)
for state in ('DENIED','EXPIRED','CANCELLED'):
    test(state,state,case(lifecycle={'state':state}))
test('deadline','EXPIRED',case(validity={'deadline':'2020-01-01T00:00:00Z'}))
test('time','WAIT',now=None)
test('time_quality','WAIT',case(clock={'quality':'uncertain'}))
test('version','REVIEW',version_ok=False)
test('conflict','REVIEW',same_id_conflict=True)
test('expired_gate','EXPIRED',expired=True)
test('cancel','CANCELLED',case(validity={'cancelled':True}))
test('lost','RECONCILE',case(execution={'status':'unknown'}))
test('lost_and_cancel','RECONCILE',case(execution={'status':'reserved'},validity={'cancelled':True}))
test('stale','WAIT',exclusive_epoch=False)
test('permission','DENIED',permission=False)
test('removed','REVOKED',deleted=True)
test('claim','REVIEW',dict(sample(),kind='hypothesis'))
test('unsupported','WAIT',evidence_ok=False)
test('protected','REVIEW',protected_change=True)
test('self','WAIT',here='phone',next='phone',competent=False,forward_allowed=True)
test('cycle','WAIT',case(route={'visited':['a']}),here='b',next='a',competent=False,forward_allowed=True)
test('limit','WAIT',case(route={'visited':['a'],'limit':1}),here='b',next='c',competent=False,forward_allowed=True)
test('next','FORWARD',here='a',next='b',competent=False,forward_allowed=True)
test('no_route','WAIT',competent=False)
test('applied','RECONCILE',case(execution={'status':'applied'}))
test('offline','RESERVE',case(intent={'scope':'local'}),exclusive_epoch=False)
test('global','RESERVE')
d=done(sample())
test('repeat','NO_OP',d,**ack(d))
test('same_executor','RECONCILE',d,**dict(ack(d),executor='observer'))
test('wrong_version','RECONCILE',d,**dict(ack(d),verified_read='stale'))
for name,required,acks in [('missing',['phone'],{}),('empty',[],{}),('unexpected',[],{'phone':'r4'})]:
    x=copy.deepcopy(d);x['evidence'].update(required=required,acks=acks)
    test(name,'SYNC',x,**dict(ack(x),required=required))
test('false_done','RECONCILE',case(lifecycle={'state':'LOCAL_OK'},execution={'status':'verified','receipt':'r'},authority={'execution_ref':'r'},clock={'executed':'2026-12-27T09:00:00Z'},evidence={'verifier':'v','readback':'r'}),**{'independent':False})
test('revocations_unknown','WAIT',deleted=None)
x=copy.deepcopy(d)
x['evidence'].update(required=[],acks={})
test('explicit_zero','NO_OP',x,**dict(ack(x),required=[],empty_authorized=True))
test('missing_deadline_clock','WAIT',case(validity={'deadline':'2026-12-27T09:00:00Z'}),now=None)
test('dependency','WAIT',dependencies=False)
test('policy','WAIT',policy_current=False)
test('unclassified','REVIEW',protected_change=None)
test('review_hold','REVIEW',case(lifecycle={'state':'REVIEW','reason':'conflict','resume':'owner'}))
