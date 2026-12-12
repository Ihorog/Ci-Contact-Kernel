import {nativePost,readBody} from "./native-guard.js";
const headers={"content-type":"application/json","cache-control":"no-store","x-content-type-options":"nosniff"};
const versions=["2025-11-25","2025-06-18","2025-03-26"];
const reply=(status,body,extra={})=>new Response(body===null?null:JSON.stringify(body),{status,headers:{...headers,...extra}});
export async function nativeMcp(req,url,anon,service) {
 const origin=req.headers.get("origin");
 if(origin && origin!=="https://grok.com")return reply(403,{error:"origin_denied"});
 const response=req.method==="OPTIONS" && origin
   ? reply(204,null,{"access-control-allow-methods":"GET, POST, OPTIONS",
       "access-control-allow-headers":"Authorization, Content-Type, MCP-Protocol-Version"})
   : await handleNativeMcp(req,url,anon,service);
 response.headers.set("Vary","Origin");
 if(origin) {
   response.headers.set("Access-Control-Allow-Origin",origin);
   response.headers.set("Access-Control-Expose-Headers","WWW-Authenticate");
 }
 return response;
}
async function handleNativeMcp(req,url,anon,service) {
 const base=url+"/functions/v1/ci-link?native=1";
 if(!url.startsWith("https://"))return reply(503,{error:"not_configured"});
 const meta=base+"&resource_metadata=1",resource=url+"/functions/v1/ci-link/native/mcp";
 if(new URL(req.url).search==="?native=1&resource_metadata=1")
   return req.method==="GET"?reply(200,{resource,authorization_servers:[url+"/auth/v1"],scopes_supported:["openid"],bearer_methods_supported:["header"]}):reply(405,null,{allow:"GET"});
 if(req.method!=="POST")return reply(405,null,{allow:"POST"});
 const denied=()=>reply(401,{error:"authentication_required"},{"www-authenticate":'Bearer resource_metadata="'+meta+'", scope="openid"'});
 if(!req.headers.has("authorization"))return denied();
 const verified=await nativePost(req,url,anon,service,true);
 if(verified.status!==200)return denied();
 let v;try{v=await readBody(req)}catch{return reply(400,{jsonrpc:"2.0",id:null,error:{code:-32700,message:"Invalid JSON"}})}
 const id=v?.id,okid=typeof id==="string"||Number.isSafeInteger(id);
 if(v?.jsonrpc!=="2.0"||typeof v.method!=="string"||(!okid&&!(id===undefined&&v.method==="notifications/initialized")))return reply(400,{jsonrpc:"2.0",id:null,error:{code:-32600,message:"Invalid request"}});
 const success=result=>reply(200,{jsonrpc:"2.0",id,result});
 const err=(code,message)=>reply(200,{jsonrpc:"2.0",id,error:{code,message}});
 if(v.method==="initialize")return success({protocolVersion:versions.includes(v.params?.protocolVersion)?v.params.protocolVersion:versions[0],capabilities:{tools:{}},serverInfo:{name:"ci-link",version:"1.0"}});
 const protocol=req.headers.get("mcp-protocol-version");
 if(protocol&&!versions.includes(protocol))return reply(400,{error:"unsupported_protocol_version"});
 if(v.method==="notifications/initialized")return reply(202,null);
 if(v.method==="ping")return success({});
 if(v.method==="tools/list")return success({tools:[{name:"ci_native_contact",description:"Request or answer a single native contact challenge. No task execution.",inputSchema:{type:"object",properties:{action:{enum:["challenge","response"]},declaration:{type:"object"},nonce:{type:"string"},signature:{type:"string"},until:{type:"integer"}},required:["action","declaration"],additionalProperties:false}}]});
 if(v.method!=="tools/call")return err(-32601,"Method not found");
 if(v.params?.name!=="ci_native_contact"||!v.params.arguments)return err(-32602,"Unsupported tool");
 const r=await nativePost(new Request(req.url,{method:"POST",headers:{"content-type":"application/json",authorization:req.headers.get("authorization")},body:JSON.stringify(v.params.arguments)}),url,anon,service);
 return success({content:[{type:"text",text:JSON.stringify(r.body)}],isError:r.status>=400});
}