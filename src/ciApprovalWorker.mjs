import core from './ciMcpCore.js';
import {isKazkar} from './ciNeuro.mjs';
import {handleProcesses,processRequest,pruneProcesses} from './ciProcesses.mjs';

export class ApprovalPreviewStore {
  constructor(ctx,env){ this.ctx=ctx; this.env=env; }
  fetch(request){
    return this.ctx.blockConcurrencyWhile(()=>handleProcesses(request,this.ctx.storage,this.env));
  }
  async alarm(){
    await this.ctx.blockConcurrencyWhile(async()=>{
      const store=this.ctx.storage;
      const next=pruneProcesses(store);
      if(store.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='approval_uses'").toArray().length)
        store.sql.exec('DELETE FROM approval_uses WHERE expires <= ?',Date.now());
      if(next) await store.setAlarm(next);
    });
  }
}

const deny=status=>new Response(null,{status,headers:{'Cache-Control':'no-store'}});
// Validate the actual MCP schema during Worker startup, without external I/O.
// No requests or identities from callers are used in this self-check.
async function schemaFor(ownerAuthorized,stage) {
 const reply=await core.handleCiMcpMessage({
   env:{CI_STAGE:stage,CI_PREVIEW_APPROVAL:'enabled',CI_LINK_SNAPSHOTS:{}},
   ownerAuthorized,headers:{},message:{id:1,jsonrpc:'2.0',method:'tools/list'},
   fetchImpl:async()=>{throw Error('Unexpected I/O during schema test')}
 });
 return reply.response.result.tools.filter(t=>t.name==='ci_approve').length;
}
const ready=await schemaFor(true,'preview')===1 &&
  await schemaFor(false,'preview')===0 && await schemaFor(true,'production')===0;
if(!ready) throw Error('Private preview MCP schema failed validation');
export default {
 async fetch(req,env){
   const u=new URL(req.url);
   if(env.CI_STAGE!=='preview'||env.CI_PREVIEW_APPROVAL!=='enabled'||!env.CI_LINK_SNAPSHOTS)
     return deny(503);
   if(u.pathname==='/health'&&req.method==='GET'){
     return Response.json({stage:'preview',revision:'2cdad339',approval_schema:!!ready},
       {status:ready?200:503,headers:{'Cache-Control':'no-store'}});
   }
   if(u.pathname!=='/mcp/ci/private') return deny(404);
   const assertion=req.headers.get('cf-access-jwt-assertion');
   if(!assertion||assertion.length>16384||env.CI_ACCESS_ISSUER!=='https://cimeika.cloudflareaccess.com'||
      !(Date.parse(env.CI_ACCESS_JWKS_VALID_UNTIL)>Date.now())||!await isKazkar(req,env)) return deny(403);
   if(req.method!=='POST') return deny(405);
   if(!(Number(req.headers.get('content-length')||Infinity)<=65536)) return deny(413);
   let message;
   try{message=await req.json()}catch{return deny(400)}
   const fetchImpl=async(input,init)=>{
     const path=new URL(input);
     if(path.origin!==u.origin||!path.pathname.startsWith('/ci/')) return deny(403);
     if(path.pathname==='/ci/status') return Response.json({stage:'preview',approval:true});
     return processRequest(new Request(path,init),env,'approval-preview');
   };
   const result=await core.handleCiMcpMessage({message,headers:req.headers,env,fetchImpl,
     baseUrl:u.origin,ownerAuthorized:true});
   if(result.notification) return deny(202);
   return Response.json(result.response,{status:result.httpStatus,headers:{'Cache-Control':'no-store'}});
 }
};
