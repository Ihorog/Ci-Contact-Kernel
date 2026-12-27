// Private preview only. Policy is supplied by the server, never by the signal.
export function routePreview(t) {
  const s=t.payload, p=s?.payload;
  if(t.executionCenter!=='ai'||t.targetNode!=='ci.ai.node'||s?.signalId!==t.signalId||
    t.permissionDecision!=='ALLOWED: Low-risk permission level.') return;
  if(s.target==='orangepi3-lts' && s.intent==='inspect' && t.permissionLevel==='L0_READ'
    && t.classification==='intent' && !t.requestedAction) return 'inspect';
  if(t.permissionLevel!=='L1_DRAFT'||t.classification!=='task'||t.requestedAction!==s.action) return;
  if(s.action==='read_only' && s.intent==='verify' && p?.scope==='telegram' && p.mode==='read_only') return 'telegram';
  if(s.target!=='Grok'||s.scope!=='PROJECT_OPERATIONS'||p?.cloud_only!==true||
    p.allow_fallback!==false||p.max_cost_usd!==0||s.intent!==s.action) return;
  if(s.action==='request_ack' && p.canonical_write===false && /^ci\s/.test(s.text)) return s.action;
  if(s.action==='generate_image' && p.provider==='xAI' && /^ci\s/.test(p.prompt)) return s.action;
}

async function grok(task,env,fail,send) {
  const key=env.GROK_WEBHOOK_SIGNING_SECRET;
  if(!/^[A-Za-z0-9_-]{10,100}$/.test(env.CI_GROK_FOLDER || '')) return fail('missing_folder');
  let url;
  try { url = new URL(env.GROK_WEBHOOK_URL); } catch { return fail('missing_url'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      url.search || url.hash || url.pathname === '/' ||
      !/(^|\.)(grok\.com|x\.ai|grokbot\.com)$/.test(url.hostname) ||
      typeof key !== 'string' || !/^whsec_[A-Za-z0-9+/]{22,510}={0,2}$/.test(key))
    return fail('invalid_binding');
  const data = {marker:'ci', signal_id:task.signalId, task_id:task.id, nonce:crypto.randomUUID(),
    scope:'PROJECT_OPERATIONS', max_cost_usd:0, cloud_only:true, folder_id:env.CI_GROK_FOLDER,
    action:task.requestedAction, allow_fallback:false, canonical_write:false, prompt:task.requestedAction==='request_ack' ? task.payload.text : task.payload.payload.prompt};
  const body = JSON.stringify(data);
  const timestamp = String(Math.floor(Date.now()/1000));
  const id = task.id;
  const headers = {'content-type':'application/json','webhook-id':id,'webhook-timestamp':timestamp};
  try {
    const bytes = Uint8Array.from(atob(key.slice(6)), c=>c.charCodeAt(0));
    const signingKey = await crypto.subtle.importKey('raw',bytes,{name:'HMAC',hash:'SHA-256'},false,['sign']);
    const sig = await crypto.subtle.sign('HMAC',signingKey,new TextEncoder().encode(id+'.'+timestamp+'.'+body));
    headers['webhook-signature']='v1,'+btoa(String.fromCharCode(...new Uint8Array(sig)));
  } catch { return fail('invalid_signing_secret'); }
  return send(url.href, {method:'POST',headers,body},data.nonce);
}

async function telegram(env,fail,record,policy) {
  if(!/^[a-zA-Z0-9_]{5,32}$/.test(policy.bot||'') || !/^[a-zA-Z0-9_]{5,32}$/.test(policy.channel||'')) return fail('missing_identity');
  const token=env.TELEGRAM_BOT_TOKEN;
  if(!/^\d+:[\w-]+$/.test(token||'')) return fail('missing_bot_binding');
  const get=async(method,params={})=>{
    if(policy.expires<=Date.now()) throw Error();
    const r=await fetch('https://api.telegram.org/bot'+token+'/'+method+'?'+new URLSearchParams(params),
      {redirect:'error',signal:AbortSignal.timeout(2500)});
    if(!r.ok) throw Error();
    const data=await r.json();
    if(data.ok!==true) throw Error();
    return data.result;
  };
  const me=await get('getMe');
  if(me.username!==policy.bot||me.is_bot!==true||!Number.isSafeInteger(me.id)) return fail('bot_mismatch');
  const chat=await get('getChat',{chat_id:'@'+policy.channel});
  if(chat.type!=='channel'||chat.username!==policy.channel||!Number.isSafeInteger(chat.id)) return fail('channel_mismatch');
  const m=await get('getChatMember',{chat_id:chat.id,user_id:me.id});
  if(m.user?.id!==me.id) return fail('member_mismatch');
  const evidence={inline:me.supports_inline_queries===true,
    post:m.status==='creator'||(m.status==='administrator'&&m.can_post_messages===true),
    unprotected:chat.has_protected_content!==true,forward_tested:false};
  return record('BLOCKED','telegram_readback',{...evidence,reason:'forwarding_unverified'});
}

// Fixed inspection only. Never send a caller command, environment or file contents.
const probe = `python3 -B - <<'PY'
import ast,subprocess,pathlib,json,urllib.request
unit="groq-agent.service"
def show(k):
 return subprocess.check_output(["systemctl","show",unit,"-p",k,"--value"],text=True,timeout=2).strip()
raw=show("ExecStart")
paths=[x for x in raw.split() if x.startswith("/") and x.endswith(".py")]
assert len(paths)==1
tree=ast.parse(pathlib.Path(paths[0]).read_text())
fields={"id","request_id","correlation_id","task_id","prompt","text","model","response","result","error","status","reply_to","timeout","provider"}
out={"active":show("ActiveState")=="active","keys":sorted({n.value for n in ast.walk(tree) if isinstance(n,ast.Constant) and isinstance(n.value,str) and n.value in fields})}
out["redis_ops"]=sorted({n.attr for n in ast.walk(tree) if isinstance(n,ast.Attribute) and n.attr in {"blpop","brpop","lpush","rpush","publish","subscribe","xread","xadd"}})
out["timeouts"]=[n.value.value for n in ast.walk(tree) if isinstance(n,ast.keyword) and n.arg=="timeout" and isinstance(n.value,ast.Constant) and isinstance(n.value.value,(int,float))]
class NoRedirect(urllib.request.HTTPRedirectHandler):
 def redirect_request(self,*args): return None
try:
 client=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect())
 with client.open("http://127.0.0.1:8791/health",timeout=2) as r:
  h=json.loads(r.read(65536))
  out["groq_reported"]=h.get("provider")=="groq" or "groq" in (h.get("providers") or [])
except Exception: out["groq_reported"]=None
print(json.dumps(out))
PY`;

function policyFor(env,id) {
  const raw=env.CI_PREVIEW_POLICY;
  const policies=typeof raw==='string' ? JSON.parse(raw) : raw;
  return policies?.[id];
}

// Called only inside the private MCP Durable Object. Receipt authority is the
// server-side policy. A caller can reference a decision but never supply it.
export function approvePreview(args,storage,env) {
  if(env.CI_STAGE!=='preview'||env.CI_PREVIEW_APPROVAL!=='enabled'||
     Object.keys(args).sort().join()!=='receipt_id,task_id'||
     typeof args.task_id!=='string'||!/^[a-f0-9-]{36}$/.test(args.task_id)||
     typeof args.receipt_id!=='string'||!/^[a-zA-Z0-9_:-]{16,160}$/.test(args.receipt_id)) return;
  const sql=storage.sql;
  return storage.transactionSync(()=>{
    const row=sql.exec('SELECT input, task, expires FROM processes WHERE id = ?',args.task_id).toArray()[0];
    if(!row||row.expires<=Date.now()) return;
    const t=JSON.parse(row.task), p=policyFor(env,t.id), route=routePreview(t);
    if(!route||!p||p.environment!=='preview'||p.principal!=='owner'||p.new_permissions!==false||
       p.operation_id!==args.task_id||t.id!==args.task_id||p.signal_id!==t.signalId||
       p.route!==route||p.revision!==t.updatedAt||p.input_sha256!==row.input||
       !/^[a-f0-9]{64}$/.test(row.input)||p.approval_ref!==args.receipt_id||
       p.approval_state!=='approved'||!Number.isFinite(p.expires)||p.expires<=Date.now()||
       p.expires>row.expires||p.max_usd!==0||t.status!=='BLOCKED'||t.approvalState!=='required'||
       t.approvalId||t.approvalPolicy||t.checkpointId||t.attemptedAt||
       !['safe_stub','preview_policy_required','preview_denied'].includes(t.verification?.method)||
       t.completionPolicy!=='all_verifiers'||JSON.stringify(t.requiredVerifiers)!=='["result_outcome"]') return;
    sql.exec('CREATE TABLE IF NOT EXISTS approval_uses (receipt TEXT PRIMARY KEY, task_id TEXT UNIQUE, expires INTEGER)');
    sql.exec('DELETE FROM approval_uses WHERE expires <= ?',Date.now());
    if(sql.exec('SELECT receipt FROM approval_uses WHERE receipt = ?',args.receipt_id).toArray().length) return;
    sql.exec('INSERT INTO approval_uses VALUES (?,?,?)',args.receipt_id,t.id,row.expires);
    t.approvalState='approved';
    t.checkpointId=crypto.randomUUID();
    t.approvedRevision=t.updatedAt;
    t.updatedAt=new Date().toISOString();
    t.verification={status:'blocked',method:'preview_approved'};
    t.result={outcome:'awaiting_execution'};
    t.nextSuggestedAction='Run separately with an active execution policy.';
    sql.exec('UPDATE processes SET task = ? WHERE id = ?',JSON.stringify(t),t.id);
    const saved=JSON.parse(sql.exec('SELECT task FROM processes WHERE id = ?',t.id).one().task);
    if(saved.approvalState!=='approved'||saved.checkpointId!==t.checkpointId||saved.status!=='BLOCKED')
      throw Error('approval readback failed');
    return {status:'APPROVAL_VERIFIED',task_id:t.id,checkpoint_id:t.checkpointId,executed:false};
  });
}

export async function runPreview(task,env,storage) {
  const route=routePreview(task);
  if(env.CI_STAGE!=='preview'||!route||task.status!=='BLOCKED'||task.attemptedAt||
     !['safe_stub','preview_policy_required','preview_denied','preview_approved'].includes(task.verification.method)) return task;
  function record(status,method,evidence={}) {
    const now=new Date().toISOString();
    task.updatedAt=now;
    task.status=status;
    task.verification={status:'blocked',method};
    task.result={outcome:method,evidence};
    task.nextSuggestedAction=method==='telegram_readback'?'Verify forwarding independently.':task.attemptedAt?'Verify independent receipt. Do not resend.':'Check preview authority and bindings.';
    storage.sql.exec('UPDATE processes SET task = ? WHERE id = ?',JSON.stringify(task),task.id);
    return task;
  }
  const fail=reason=>record('BLOCKED','preview_denied',{reason});
  let policy;
  try {policy=policyFor(env,task.id);} catch {return fail('invalid_server_policy');}
  const confirmed=task.approvedRevision || env.CI_PREVIEW_APPROVAL==='enabled' || policy?.environment==='preview';
  if(confirmed) {
    if(env.CI_PREVIEW_APPROVAL!=='enabled'||!task.approvedRevision||task.approvalState!=='approved'||
       !task.checkpointId||policy?.revision!==task.approvedRevision||policy.environment!=='preview'||
       policy.principal!=='owner'||policy.new_permissions!==false||policy.execute!==true||
       !storage.sql.exec('SELECT receipt FROM approval_uses WHERE task_id=? AND receipt=? AND expires>?',
          task.id,policy.approval_ref,Date.now()).toArray().length) return task;
  }
  const row=storage.sql.exec('SELECT input FROM processes WHERE id = ?',task.id).one();
  if(!policy||policy.approval_state!=='approved'||typeof policy.approval_ref!=='string'||!policy.approval_ref.trim()||
     policy.operation_id!==task.id||policy.signal_id!==task.signalId||policy.route!==route||
     !/^[a-f0-9]{64}$/.test(row.input)||policy.input_sha256!==row.input||
     !Number.isFinite(policy.expires)||policy.expires<=Date.now()||policy.max_usd!==0||
     task.approvalPolicy||!confirmed && !((task.approvalState==='required' && !task.checkpointId && !task.approvalId) ||
       (task.approvalState==='approved' && (task.checkpointId || task.approvalId)===policy.approval_ref &&
        (!task.approvalId || task.approvalId===policy.approval_ref)))||
     task.completionPolicy!=='all_verifiers'||JSON.stringify(task.requiredVerifiers)!=='["result_outcome"]')
    return fail('server_policy_required');
  const send=async(url,options,nonce)=>{
    if(policy.expires<=Date.now()) return fail('expired');
    task.approvalState='approved'; if(!confirmed) task.approvalRef=policy.approval_ref;
    task.attemptedAt=new Date().toISOString();
    task.nonce=nonce;
    record('PENDING','dispatch_uncertain');
    await storage.sync();
    const r=await fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(6000)});
    if(!r.ok) return record('BLOCKED','dispatch_failed',{http:r.status});
    if(route!=='inspect' && r.status!==202) return record('PENDING','dispatch_uncertain',{http:r.status});
    if(route==='inspect') {
      const d=await r.json();
      if(d.request_id!==task.id||d.status!=='delivered'||d.path!=='direct_edge') return record('BLOCKED','unconfirmed_edge');
    }
    return record('PENDING','awaiting_readback',{http:r.status});
  };
  try {
    if(route==='telegram') {
      if(!env.TELEGRAM_BOT_TOKEN) return fail('missing_bot_binding');
      const result=await telegram(env,fail,record,policy);
      if(result.verification.method==='telegram_readback'){
        task.approvalState='approved';
        if(!confirmed) task.approvalRef=policy.approval_ref;
        storage.sql.exec('UPDATE processes SET task = ? WHERE id = ?',JSON.stringify(task),task.id);
      }
      return result;
    }
    if(route==='inspect'){
      if(!env.CI_EDGE_DISPATCH_SECRET || !env.CI_GITAPI_PREVIEW_ORIGIN) return fail('missing_edge_binding');
      const base=new URL(env.CI_GITAPI_PREVIEW_ORIGIN);
      if(base.protocol!=='https:'||base.origin!==env.CI_GITAPI_PREVIEW_ORIGIN||policy.origin!==base.origin||
        policy.direct_read_only!==true) return fail('edge_policy');
      return await send(base.origin+'/v1/edge/dispatch',{method:'POST',
        headers:{'content-type':'application/json','x-ci-dispatch-token':env.CI_EDGE_DISPATCH_SECRET},
        body:JSON.stringify({target:'orange',type:'shell',cmd:probe,request_id:task.id,fallback_to_queue:false})},task.id);
    }
    if(policy.folder_id!==env.CI_GROK_FOLDER||policy.external_dispatch!==true||policy.enforced_zero_cost!==true||
       !env.GROK_WEBHOOK_URL||policy.endpoint!==env.GROK_WEBHOOK_URL) return fail('zero_cost_binding_required');
    return await grok(task,env,fail,send);
  }catch{return task.attemptedAt?task:fail('readback_failed');}
}
