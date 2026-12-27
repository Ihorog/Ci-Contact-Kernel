import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {handleProcesses} from '../src/ciProcesses.mjs';
import {routePreview} from '../src/ciPreview.mjs';

const grok={type:'task',target:'Grok',scope:'PROJECT_OPERATIONS',payload:{cloud_only:true,allow_fallback:false,max_cost_usd:0}};
const examples=[
 {...grok,action:'request_ack',intent:'request_ack',text:'ci ACK',payload:{...grok.payload,canonical_write:false}},
 {...grok,action:'generate_image',intent:'generate_image',payload:{...grok.payload,provider:'xAI',prompt:'ci test'}},
 {type:'task',action:'read_only',intent:'verify',payload:{scope:'telegram',mode:'read_only'}},
 {type:'signal',target:'orangepi3-lts',intent:'inspect',text:'inspect queue'}
];
const routes=['request_ack','generate_image','telegram','inspect'];
function setup(t){
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 const storage={sql:{exec(q,...args){
   const st=db.prepare(q);
   if(!q.startsWith('SELECT'))return st.run(...args);
   const rows=st.all(...args);return {one:()=>rows[0],toArray:()=>rows};
 }},setAlarm:async()=>{},sync:async()=>{}};
 const env={CI_STAGE:'preview',CI_PREVIEW_POLICY:{}};
 const call=async(path,data)=> (await (await handleProcesses(new Request('https://test.invalid/ci/'+path,
   {method:'POST',body:JSON.stringify(data)}),storage,env)).json()).task;
 storage.transactionSync=fn=>{
   db.exec('BEGIN');
   try {const result=fn();db.exec('COMMIT');return result;}
   catch(error){db.exec('ROLLBACK');throw error;}
 };
 return {db,env,call,storage};
}
for(const [i,example] of examples.entries()) test(routes[i]+' preview gate and delivery',async t=>{
 const {db,env,call}=setup(t);
 let n=0;
 t.mock.method(globalThis,'fetch',async(url,opts)=>{
   n++;
   assert.equal(opts.redirect,'error');
   if(i===2) return Response.json({ok:true,result:[
     {is_bot:true,id:13,username:'fixture_bot',supports_inline_queries:true},
     {id:-1,username:'fixture_chat',type:'channel'},
     {user:{id:13},status:'administrator',can_post_messages:true}][n-1]});
   const body=JSON.parse(opts.body);
   if(i===3){
     assert.equal(body.fallback_to_queue,false);
     return Response.json({status:'delivered',path:'direct_edge',request_id:body.request_id});
   }
   assert.equal(body.action,routes[i]);assert.ok(opts.headers['webhook-signature']);
   return new Response(null,{status:202});
 });
 const task=await call('signal',{...example,signalId:'fixture-'+i});
 assert.equal(routePreview(task),routes[i]);
 const run=()=>call('task/'+task.id+'/run',{});
 assert.equal((await run()).result.evidence.reason,'server_policy_required');
 const policy=env.CI_PREVIEW_POLICY[task.id]={operation_id:task.id,signal_id:task.signalId,route:routes[i],
   approval_state:'approved',approval_ref:'fixture',input_sha256:db.prepare('SELECT input FROM processes').get().input,
   expires:Date.now()+60000,max_usd:0,external_dispatch:true,enforced_zero_cost:true,
   folder_id:'test-folder',bot:'fixture_bot',channel:'fixture_chat',direct_read_only:true,origin:'https://edge.invalid',endpoint:'https://example.grok.com/test'};
 assert.equal((await run()).status,'BLOCKED');
 Object.assign(env,{CI_EDGE_DISPATCH_SECRET:'fixture',CI_GITAPI_PREVIEW_ORIGIN:policy.origin,
   TELEGRAM_BOT_TOKEN:'123:fixture',CI_GROK_FOLDER:'test-folder',GROK_WEBHOOK_URL:policy.endpoint,
   GROK_WEBHOOK_SIGNING_SECRET:'whsec_'+Buffer.alloc(32,7).toString('base64')});
 for(const change of [{input_sha256:'invalid'},{expires:0},{signal_id:'other'},{max_usd:1},{approval_state:'denied'}]){
   env.CI_PREVIEW_POLICY[task.id]={...policy,...change};
   assert.equal((await run()).status,'BLOCKED');
 }
 env.CI_PREVIEW_POLICY[task.id]=policy;
 env.CI_STAGE='production';assert.equal((await run()).status,'BLOCKED');assert.equal(n,0);
 env.CI_STAGE='preview';
 const out=await run();
 assert.equal(out.status,i===2?'BLOCKED':'PENDING');
 assert.equal(out.verification.method,i===2?'telegram_readback':'awaiting_readback');
 if(i===2) assert.equal(out.result.evidence.reason,'forwarding_unverified');
 assert.deepEqual(await run(),out);assert.equal(n,i===2?3:1);
});

import mcp from '../src/ciMcpCore.js';
for(const [i,example] of examples.entries()) test(routes[i]+' private MCP approval only',async t=>{
 const {db,env,call,storage}=setup(t);
 Object.assign(env,{CI_PREVIEW_APPROVAL:'enabled',CI_LINK_SNAPSHOTS:{}});
 let network=0;
 t.mock.method(globalThis,'fetch',async()=>{network++;throw Error('unexpected external call')});
 const rpc=async(method,args,ownerAuthorized=true)=>(await mcp.handleCiMcpMessage({
   message:{jsonrpc:'2.0',id:1,method,params:{name:'ci_approve',arguments:args}},
   env,headers:{},ownerAuthorized,baseUrl:'https://preview.invalid',
   fetchImpl:(url,init)=>handleProcesses(new Request(url,init),storage,env)
 })).response;
 const visible=async owner=>(await rpc('tools/list',{},owner)).result.tools.some(x=>x.name==='ci_approve');
 assert.equal(await visible(false),false);
 env.CI_STAGE='production';assert.equal(await visible(true),false);
 env.CI_STAGE='preview';assert.equal(await visible(true),true);
 const task=await call('signal',{...example,signalId:'approval-'+i});
 const input={task_id:task.id,receipt_id:crypto.randomUUID()};
 const approve=async()=> (await rpc('tools/call',input)).result;
 assert.ok((await rpc('tools/call',input,false)).error);
 assert.ok((await rpc('tools/call',{...input,approved:true})).error);
 assert.equal((await approve()).isError,true);
 const policy={operation_id:task.id,signal_id:task.signalId,route:routes[i],environment:'preview',
   principal:'owner',revision:task.updatedAt,new_permissions:false,approval_state:'approved',
   approval_ref:input.receipt_id,input_sha256:db.prepare('SELECT input FROM processes').get().input,
   expires:Date.now()+60000,max_usd:0,execute:false};
 for(const diff of [{principal:'other'},{input_sha256:'other'},{expires:0},{revision:'old'},
    {new_permissions:true},{max_usd:1},{approval_ref:crypto.randomUUID()},{environment:'production'}]){
   env.CI_PREVIEW_POLICY[task.id]={...policy,...diff};
   assert.equal((await approve()).isError,true);
 }
 env.CI_PREVIEW_POLICY[task.id]=policy;
 const run=()=>call('task/'+task.id+'/run',{});
 assert.equal((await run()).approvalState,'required');
 db.exec("CREATE TRIGGER fail_write BEFORE UPDATE ON processes BEGIN SELECT RAISE(ABORT,'test'); END");
 assert.equal((await approve()).isError,true);
 db.exec('DROP TRIGGER fail_write');
 const result=(await approve()).structuredContent;
 assert.equal(result.status,'APPROVAL_VERIFIED');assert.equal(result.executed,false);
 assert.equal((await approve()).isError,true);
 const persisted=await run();
 assert.equal(persisted.approvalState,'approved');
 assert.equal(persisted.checkpointId,result.checkpoint_id);
 assert.equal(persisted.status,'BLOCKED');
 assert.ok(!JSON.stringify(persisted).includes(input.receipt_id));
 assert.equal(network,0);
});
