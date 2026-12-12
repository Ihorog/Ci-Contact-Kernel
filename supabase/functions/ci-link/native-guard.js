import { ControlPlaneRegistry } from "./registry.js";
const fail = (status=403) => ({status,body:{ok:false,error:"native_binding_required",executionEnabled:false}});
const enc = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), x=>x.toString(16).padStart(2,"0")).join("");
const digest = async x => hex(await crypto.subtle.digest("SHA-256",enc.encode(x)));
const bytes = s => Uint8Array.from(atob(s.replace(/-/g,"+").replace(/_/g,"/")), c=>c.charCodeAt(0));
const uuid = s => typeof s==="string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
const exact = (o,keys)=>o && typeof o==="object" && !Array.isArray(o) && Object.keys(o).sort().join(",")===keys;
const inactive = {eligible:false,executionEnabled:false};
export async function readBody(req) {
  if(!req.body || req.headers.get("content-type")?.split(";")[0]!=="application/json") throw Error();
  const reader=req.body.getReader(), raw=new Uint8Array(16384);
  let n=0;
  try {
    for(;;) {
      const {value,done}=await reader.read();
      if(done) break;
      if(value.length>raw.length-n) throw Error();
      raw.set(value,n); n+=value.length;
    }
  } finally { await reader.cancel(); }
  return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(raw.subarray(0,n)));
}

// Only keys from the configured issuer are used. The request cannot choose a JWKS URL.
let cache=null;
async function validateSession(auth,url){
 const parts=auth.slice(7).split(".");
 const h=JSON.parse(new TextDecoder().decode(bytes(parts[0]))), c=JSON.parse(new TextDecoder().decode(bytes(parts[1])));
 const now=Math.floor(Date.now()/1000);
 if(c.iss!==url+"/auth/v1"||c.aud!=="ci-link-native"||c.role!=="ci_link_challenge"||c.scope!=="openid"||
    ![c.sub,c.client_id,c.session_id].every(uuid)||!Number.isSafeInteger(c.exp)||!Number.isSafeInteger(c.iat)||
    c.exp<=now||c.iat>now+5||c.exp<=c.iat||c.exp-c.iat>60||
    (c.nbf!==undefined&&(!Number.isSafeInteger(c.nbf)||c.nbf>now))||
    typeof h.kid!=="string"||!h.kid||h.kid.length>128||h.crit||h.jku||h.jwk||h.x5u||
    !["ES256","RS256","EdDSA"].includes(h.alg))return null;
 if(!cache||cache.url!==url||cache.until<=now){
   const r=await fetch(url+"/auth/v1/.well-known/jwks.json",{redirect:"error",signal:AbortSignal.timeout(4000)});
   if(!r.ok)return null;
   const keys=(await r.json()).keys;if(!Array.isArray(keys)||keys.length>64)return null;
   cache={url,until:now+60,keys};
 }
 const matching=cache.keys.filter(k=>k.kid===h.kid&&(!k.alg||k.alg===h.alg)&&(!k.use||k.use==="sig"));
 if(matching.length!==1)return null;
 const key=matching[0], es=h.alg==="ES256", rs=h.alg==="RS256";
 if(es?(key.kty!=="EC"||key.crv!=="P-256"):rs?key.kty!=="RSA":(key.kty!=="OKP"||key.crv!=="Ed25519"))return null;
 const importAlg=es?{name:"ECDSA",namedCurve:"P-256"}:rs?{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}:"Ed25519";
 const pub=await crypto.subtle.importKey("jwk",key,importAlg,false,["verify"]);
 const ok=await crypto.subtle.verify(es?{name:"ECDSA",hash:"SHA-256"}:rs?"RSASSA-PKCS1-v1_5":"Ed25519",
   pub,bytes(parts[2]),enc.encode(parts[0]+"."+parts[1]));
 return ok?c:null;
}
export async function nativePost(req,url,anon,service,checkBindingOnly=false) {
  try {
    const auth=req.headers.get("authorization")||"";
    if(!url || !anon || !service || auth.length>8192 ||
       !/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(auth)) return fail();
    const c=await validateSession(auth,url);
    if(!c)return fail();
    const rpc=async (action,previous=null,next=null)=>{
      const res=await fetch(url+"/rest/v1/rpc/ci_link_native_guard_v1",{
        method:"POST",headers:{apikey:service,authorization:"Bearer "+service,"content-type":"application/json"},
        body:JSON.stringify({p_user:c.sub,p_client:c.client_id,p_session:c.session_id,p_exp:c.exp,
          p_action:action,p_previous:previous,p_next:next}),redirect:"error",signal:AbortSignal.timeout(5000)});
      if(!res.ok) throw Error();
      return res.json();
    };
    const row=await rpc("read");
    if(!row?.binding) return fail();
    const b=row.binding;
    if(!uuid(b.taskId) || !/^[a-f0-9]{64}$/.test(b.contextHash) || !b.returnRef ||
       !b.operatorId || !b.provider || !b.contactId || !b.keyAttestation ||
       !/^[A-Za-z0-9_-]{43}$/.test(b.publicKey) || b.permission!=="challenge-only") return fail();
    if(checkBindingOnly===true)return {status:200,body:{ok:true}};
    const body=await readBody(req);
    const response=body?.action==="response";
    if((!response && body?.action!=="challenge") ||
       !exact(body,response?"action,declaration,nonce,signature,until":"action,declaration") ||
       body.declaration?.contactId!==b.contactId || body.declaration?.returnRef!==b.returnRef ||
       Date.parse(body.declaration.expiresAt)>Math.min(c.exp*1000,Date.parse(b.validUntil))) return fail();
    const registry=new ControlPlaneRegistry();
    const binding={...b,authenticated:true,allowRegistration:true};
    const candidate=registry.registerNativeContact(body.declaration,binding);
    if(!candidate.accepted) return fail();
    if(row.candidate) {
      if(response || !registry.restoreNativeContact(row.candidate,binding).accepted) return fail(409);
      return {status:200,body:{ok:true,state:"CANDIDATE",changed:false,...inactive}};
    }
    const nonce=response?body.nonce:hex(crypto.getRandomValues(new Uint8Array(32)));
    const until=response?body.until:Math.min(Date.now()+55000,c.exp*1000,Date.parse(b.validUntil),Date.parse(body.declaration.expiresAt));
    if(!Number.isSafeInteger(until) || until<=Date.now() || typeof nonce!=="string" || !/^[a-f0-9]{64}$/.test(nonce)) return fail();
    const hash=await digest(JSON.stringify(["ci-link/proof-v1",c.iss,c.client_id,c.session_id,c.sub,b.taskId,
      b.contextHash,b.operatorId,b.provider,b.publicKey,b.keyAttestation,b.validUntil,candidate.hash,nonce,until]));
    if(!response) {
      const saved=await rpc("challenge",row,{hash,until});
      if(saved?.pending?.hash!==hash) return fail(409);
      return {status:200,body:{ok:true,state:"CHALLENGE",hash,nonce,until,...inactive}};
    }
    if(row.pending?.hash!==hash || row.pending.until!==until ||
       typeof body.signature!=="string" || !/^[A-Za-z0-9_-]{86}$/.test(body.signature)) return fail();
    const key=await crypto.subtle.importKey("raw",bytes(b.publicKey),"Ed25519",false,["verify"]);
    if(!await crypto.subtle.verify("Ed25519",key,bytes(body.signature),enc.encode(hash))) return fail();
    const stored=await rpc("response",row,{candidate:registry.nativeContactRecord(candidate.id),proofHash:hash,signature:body.signature});
    if(stored?.proofHash!==hash || !registry.restoreNativeContact(stored.candidate,binding).accepted) return fail(409);
    return {status:201,body:{ok:true,state:"CANDIDATE",manifestHash:candidate.hash,changed:true,...inactive}};
  } catch { return fail(); }
}
