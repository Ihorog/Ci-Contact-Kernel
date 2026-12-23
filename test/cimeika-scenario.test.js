'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {generateCiId}=require('../src/cigraph/id');
const {HOST,SCENARIO,KEY,cell,reconcileRoute}=require('../src/cigraph/scenarios/cimeika');

// Isolated SQLite fixture with the relevant existing Ci Graph table names.
// Not a new production registry and not a PostgreSQL migration test.
function open(file) {
  const db=new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS ci_graph_nodes(ci_id TEXT PRIMARY KEY, semantic_address TEXT UNIQUE NOT NULL, row TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ci_graph_edges(from_ci_id TEXT NOT NULL,relation_type TEXT NOT NULL,to_ci_id TEXT NOT NULL,scenario TEXT NOT NULL,observed_at TEXT NOT NULL,evidence_ref TEXT NOT NULL,is_active INTEGER NOT NULL,PRIMARY KEY(from_ci_id,relation_type,to_ci_id,scenario));
  CREATE TABLE IF NOT EXISTS ci_graph_events(signal_id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,result TEXT NOT NULL,occurred_at TEXT NOT NULL)`);
  const read=r=>r?JSON.parse(r.row):null;
  const tx={
    getNode:id=>read(db.prepare('SELECT row FROM ci_graph_nodes WHERE ci_id=?').get(id)),
    findNodes:key=>db.prepare('SELECT row FROM ci_graph_nodes WHERE semantic_address=?').all(key).map(read),
    putNode:(n,prior)=>{
      if (prior) {assert.equal(n.ci_id,prior);assert.equal(db.prepare('UPDATE ci_graph_nodes SET row=? WHERE ci_id=?').run(JSON.stringify(n),prior).changes,1);}
      else db.prepare('INSERT INTO ci_graph_nodes VALUES(?,?,?)').run(n.ci_id,n.semantic_address,JSON.stringify(n));
    },
    getEvent:id=>{const r=db.prepare('SELECT * FROM ci_graph_events WHERE signal_id=?').get(id);return r?{fingerprint:r.fingerprint,result:JSON.parse(r.result)}:null},
    reconcileEdges:(id,rels,at,s)=>{
      db.prepare('UPDATE ci_graph_edges SET is_active=0 WHERE from_ci_id=? AND scenario=?').run(id,s);
      for(const r of rels)db.prepare(`INSERT INTO ci_graph_edges VALUES(?,?,?,?,?,?,1) ON CONFLICT(from_ci_id,relation_type,to_ci_id,scenario) DO UPDATE SET observed_at=excluded.observed_at,evidence_ref=excluded.evidence_ref,is_active=1`).run(id,r.type,r.to_ci_id,s,at,r.evidence_refs[0]);
    },
    putEvent:e=>db.prepare('INSERT INTO ci_graph_events VALUES(?,?,?,?)').run(e.signalId,e.fingerprint,JSON.stringify(e.result),e.observedAt)
  };
  return { db, tx, store:{transaction:async(_key,_signal,fn)=>{db.exec('BEGIN IMMEDIATE');try{const r=await fn(tx);db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}}};
}
const rootId=generateCiId(), timeId=generateCiId(), time2Id=generateCiId(), memoryId=generateCiId(), evidenceId=generateCiId(), evidence2Id=generateCiId();
const refs={'observation-time':timeId,'registry-source':memoryId,'deployment-evidence':evidenceId};
const sources=[
  {id:rootId,key:HOST,cls:'SERVICE',arm:'Керування',url:'https://cimeika.com.ua'},
  {id:timeId,key:'fixture/time',cls:'EVENT',arm:'Час',url:'fixture:observation-clock',data:{observed_at:'2026-12-22T22:21:00.000Z'}},
  {id:time2Id,key:'fixture/time/2',cls:'EVENT',arm:'Час',url:'fixture:observation-clock-2',data:{observed_at:'2026-12-22T22:22:00.000Z'}},
  {id:memoryId,key:'fixture/registry',cls:'DOCUMENT',arm:'Пам’ять',url:'https://github.com/Ihorog/ci_gitapi/blob/main/ci_mesh_registry.yaml',data:{source_repository:'Ihorog/cimeika-app'}},
  {id:evidenceId,key:'fixture/deploy/1',cls:'EVIDENCE',arm:'Стан',url:'fixture:deployment-before',data:{source_repository:'Ihorog/cimeika-app',observed_at:'2026-12-22T22:21:00.000Z'}},
  {id:evidence2Id,key:'fixture/deploy/2',cls:'EVIDENCE',arm:'Стан',url:'fixture:deployment-after',data:{source_repository:'Ihorog/cimeika-unified',observed_at:'2026-12-22T22:22:00.000Z'}},
];
function seed(x){for(const s of sources)x.tx.putNode({ci_id:s.id,semantic_address:s.key,primary_class:s.cls,owner_scope:'CORE',identity_status:'ACTIVE',truth_status:'VERIFIED',metadata:{cimeika_arm:s.arm,evidence_ref:s.url,...s.data}},null);}
const submit=(x,signal,authorize=()=>true)=>reconcileRoute({store:x.store,authorize,signal});
const first={scenario:SCENARIO,host:HOST,signalId:'test-route-1',observedAt:'2026-12-22T22:21:00Z',expected:'Ihorog/cimeika-app',observed:'Ihorog/cimeika-app',rootId,refs};
const second={...first,signalId:'test-route-2',observedAt:'2026-12-22T22:22:00Z',observed:'Ihorog/cimeika-unified',refs:{...refs,'observation-time':time2Id,'deployment-evidence':evidence2Id}};
test('4 generations: exactly 7 children per nonterminal cell and 2401 leaves',()=>{
  let current=[[]], count=0;
  for(let i=0;i<4;i++){for(const p of current)assert.equal(cell(p).children.length,7);current=current.flatMap(p=>cell(p).children.map(c=>c.path));count+=current.length;}
  assert.equal(count,2800);assert.equal(current.length,2401);for(const p of current)assert.equal(cell(p).children.length,0);
  assert.throws(()=>cell([7]),/invalid_cell/);
});
test('generate, restart, adapt same identity, rewire, replay, no duplicate',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'ci-graph-')),file=join(dir,'graph.sqlite');
  let x=open(file);try{
    seed(x);const g=await submit(x,first);
    assert.equal(g.mode,'GENERATE');assert.equal(g.state,'AVAILABLE');assert.equal(g.crossArms.length,3);
    x.db.close();x=open(file);
    const a=await submit(x,second);assert.equal(a.mode,'ADAPT');assert.equal(a.ci_id,g.ci_id);assert.equal(a.state,'DEGRADED');
    assert.equal(x.tx.findNodes(KEY).length,1);
    const active=x.db.prepare('SELECT * FROM ci_graph_edges WHERE from_ci_id=? AND is_active=1').all(a.ci_id);
    assert.equal(active.length,4);assert.ok(active.some(e=>e.to_ci_id===evidence2Id));assert.ok(!active.some(e=>e.to_ci_id===evidenceId));
    const replay=await submit(x,second);assert.equal(replay.replayed,true);assert.equal(replay.ci_id,g.ci_id);
    assert.equal(x.db.prepare('SELECT count(*) n FROM ci_graph_events').get().n,2);
    console.log('DEMO',JSON.stringify({fixture:true,generated:g,adapted:a,replay,activeRelations:active.length,uniqueNodes:1,events:2}));
  }finally{x.db.close();rmSync(dir,{recursive:true,force:true});}
});
test('denied, expired/revoked authorization, missing anchor, duplicate anchor, conflicting replay and stale observation fail closed',async()=>{
  const x=open(':memory:');try{
    seed(x);await assert.rejects(submit(x,first,()=>false),/authority_required/);
    let calls=0;await assert.rejects(submit(x,first,()=>++calls===1),/authority_revoked/);
    await assert.rejects(submit(x,{...first,refs:{...refs,'deployment-evidence':generateCiId()}}),/unverified_dependency/);
    await assert.rejects(submit(x,{...first,refs:{...refs,'deployment-evidence':timeId}}),/distinct_canonical_refs/);
    await assert.rejects(submit(x,{...first,observed:'unsupported'}),/observation_not_supported_by_evidence/);
    assert.equal(x.tx.findNodes(KEY).length,0);
    await submit(x,first);await assert.rejects(submit(x,{...first,observed:'different'}),/signal_conflict/);
    await submit(x,second);await assert.rejects(submit(x,{...first,signalId:'stale'}),/stale_or_conflicting_observation/);
    assert.equal(x.db.prepare('SELECT count(*) n FROM ci_graph_events').get().n,2);
  }finally{x.db.close();}
});
test('atomic rollback on evidence/event write failure',async()=>{
 const x=open(':memory:');try{seed(x);
 x.db.exec("CREATE TRIGGER fail_event BEFORE INSERT ON ci_graph_events BEGIN SELECT RAISE(ABORT,'fixture fail'); END");
 await assert.rejects(submit(x,first),/fixture fail/);
 assert.equal(x.tx.findNodes(KEY).length,0);
 assert.equal(x.db.prepare('SELECT count(*) n FROM ci_graph_edges').get().n,0);
 }finally{x.db.close();}
});
