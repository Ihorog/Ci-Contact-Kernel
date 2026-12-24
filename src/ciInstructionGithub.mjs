// CI-DEP-015: independent read-only observation of the public AGENTS.md projection.
// This source observation is not a provider delivery receipt or a node ACK.
const RPC_MS = 6000;
const TTL = 60 * 60 * 1000;
const sha40 = s => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
const sha64 = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const token = s => typeof s === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(s);
function policyFor(task, env) {
  try {
    const p = typeof env.CI_DEP_015_GITHUB_POLICY === 'string' ? JSON.parse(env.CI_DEP_015_GITHUB_POLICY) : env.CI_DEP_015_GITHUB_POLICY;
    if (!p || !token(p.operation_id) || !token(p.signal_id) || p.operation_id !== task?.id || p.signal_id !== task?.signalId ||
        p.action !== 'read_only' || p.approval_state !== 'approved' || !token(p.approval_ref) ||
        p.revision !== '1.16' || !sha40(p.accepted_commit_sha) || !sha40(p.blob_sha) || !sha64(p.content_sha256) ||
        task.requestedAction !== 'read_only' || task.executionCenter !== 'ai' || task.targetNode !== 'ci.ai.node' ||
        task.permissionLevel !== 'L1_DRAFT' || task.permissionDecision !== 'ALLOWED: Low-risk permission level.') return null;
    return p;
  } catch { return null; }
}
export function isGithubReadbackAuthorized(task, env = {}) { return !!policyFor(task, env); }
const allowedErrors = new Set(['reader_timeout','github_rate_or_access_limited','github_unavailable','github_invalid_response','github_response_oversize',
  'github_invalid_ref','github_invalid_file','github_size_mismatch','github_revision_mismatch','reader_rate_limited','reader_unavailable','private reader not configured']);
// Bound the entire wait, including dispatch. Only this caller can write evidence.
async function readWithDeadline(reader) {
  const end = Date.now() + RPC_MS;
  let timer, call, expired = false;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error('reader_timeout'));
    }, RPC_MS);
  });
  try {
    call = reader.readCiAgents116();
    const answer = await Promise.race([call, timeout]);
    // A delayed timer must not allow a late response to win.
    if (Date.now() >= end) throw new Error('reader_timeout');
    return answer;
  } finally {
    clearTimeout(timer);
    // Remote cancellation depends on Worker compatibility. Never rely on it for the deadline.
    if (expired) {
      try { call?.[Symbol.dispose]?.(); } catch { /* retain timeout reason */ }
    }
  }
}
export async function runGithubReadback(task, env = {}, fetcher = globalThis.fetch, now = Date.now()) {
  const p = policyFor(task, env);
  if (!p) return projectGithubReadback(task, env, now);
  const timestamp = new Date(now).toISOString();
  let observation;
  try {
    // Only the existing private service binding. No unauthenticated fallback or credential transfer.
    const reader=env.CI_REVIEW_READER;
    if(typeof reader?.readCiAgents116!=='function')throw new Error('reader_unavailable');
    const answer=await readWithDeadline(reader);
    const head=answer?.head;
    if(!sha40(head)||answer?.accepted_commit_sha!==p.accepted_commit_sha)throw new Error('github_invalid_ref');
    for(const f of [answer.current,answer.accepted]){
      if(f?.blob_sha!==p.blob_sha||f.content_sha256!==p.content_sha256||f.section_present!==true)throw new Error('github_revision_mismatch');
    }
    observation={state:'verified_current',revision:p.revision,accepted_commit_sha:p.accepted_commit_sha,
      observed_commit_sha:head,blob_sha:answer.current.blob_sha,content_sha256:answer.current.content_sha256,
      observed_at:timestamp,source:'github_authorized_reader',delivery_ack:false,node_application_ack:false};
  } catch (e) {
    observation = { state: 'unavailable_or_mismatch', revision: p.revision, observed_at: timestamp,
      reason: allowedErrors.has(e?.message) || /^reader_http_[45][0-9]{2}$/.test(e?.message??'') ? e.message : 'github_readback_failed', delivery_ack: false, node_application_ack: false };
  }
  const old = task.result?.github_source_observation;
  const key = 'github-source:' + p.revision;
  if (observation.state !== 'verified_current') observation.incident = {
    key, state: 'open', first_seen: old?.incident?.key === key && old.incident.state === 'open' ? old.incident.first_seen : timestamp,
    last_seen: timestamp, notification_delivered: false };
  else if (old?.incident?.key === key) observation.incident = {
    ...old.incident, state: 'closed', closed_at: old.incident.closed_at || timestamp, last_seen: timestamp };
  // Other nodes remain independent and uncertified. Never turn this operation green from a source observation.
  return { ...task, status: 'BLOCKED', updatedAt: timestamp, approvalState: 'approved',
    result: { ...task.result, outcome: 'blocked', message: 'GitHub source read-back evaluated; node delivery/application remains independent.',
      github_source_observation: observation, acceptance_verified: false },
    verification: { status: 'blocked', method: 'partial_source_readback' }, verificationResults: [],
    nextSuggestedAction: observation.state !== 'verified_current'
      ? 'Retry authorized source read-back after resolving the incident.'
      : 'Obtain authorized node delivery and application evidence for the same revision.' };
}
export function projectGithubReadback(task, env = {}, now = Date.now()) {
  const obs = task?.result?.github_source_observation;
  if (obs?.state !== 'verified_current') return task;
  const p = policyFor(task, env);
  const t = Date.parse(obs.observed_at);
  if (p && obs.source === 'github_authorized_reader' && sha40(obs.observed_commit_sha) &&
      obs.delivery_ack === false && obs.node_application_ack === false &&
      p.revision === obs.revision && p.blob_sha === obs.blob_sha && p.content_sha256 === obs.content_sha256 &&
      p.accepted_commit_sha === obs.accepted_commit_sha && Number.isFinite(t) && t <= now && now - t < TTL) return task;
  return { ...task, status: 'BLOCKED', result: { ...task.result, acceptance_verified: false,
    github_source_observation: { ...obs, delivery_ack: false, node_application_ack: false, state: 'no_current_telemetry', reason: 'observation_expired_or_policy_changed',
      projected_at: new Date(now).toISOString() } } };
}
