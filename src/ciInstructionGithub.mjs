// CI-DEP-015: independent read-only observation of the public AGENTS.md projection.
// This source observation is not a provider delivery receipt or a node ACK.
const API = 'https://api.github.com/repos/Ihorog/Ci-Contact-Kernel';
const TTL = 60 * 60 * 1000;
const sha40 = s => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
const sha64 = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const token = s => typeof s === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(s);
const hex = data => [...new Uint8Array(data)].map(x => x.toString(16).padStart(2, '0')).join('');
function policyFor(task, env) {
  try {
    const p = typeof env.CI_DEP_015_GITHUB_POLICY === 'string' ? JSON.parse(env.CI_DEP_015_GITHUB_POLICY) : env.CI_DEP_015_GITHUB_POLICY;
    if (!p || !token(p.operation_id) || !token(p.signal_id) || p.operation_id !== task?.id || p.signal_id !== task?.signalId ||
        p.action !== 'read_only' || p.approval_state !== 'approved' || !token(p.approval_ref) ||
        !/^\d+\.\d+$/.test(p.revision) || !sha40(p.accepted_commit_sha) || !sha40(p.blob_sha) || !sha64(p.content_sha256) ||
        task.requestedAction !== 'read_only' || task.executionCenter !== 'ai' || task.targetNode !== 'ci.ai.node' ||
        task.permissionLevel !== 'L1_DRAFT' || task.permissionDecision !== 'ALLOWED: Low-risk permission level.') return null;
    return p;
  } catch { return null; }
}
export function isGithubReadbackAuthorized(task, env = {}) { return !!policyFor(task, env); }
async function jsonGet(fetcher, url, signal) {
  const response = await fetcher(url, { method: 'GET', redirect: 'error', signal,
    headers: { 'accept': 'application/vnd.github+json', 'user-agent': 'Ci-Contact-Kernel-source-readback' } });
  if (!response.ok) throw new Error(response.status === 403 || response.status === 429 ? 'github_rate_or_access_limited' : 'github_unavailable');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('github_invalid_response');
  let n = 0, chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > 131072) throw new Error('github_response_oversize');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const data = new Uint8Array(n); let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder().decode(data));
}
async function observeFile(fetcher, ref, policy, signal) {
  if (!sha40(ref)) throw new Error('github_invalid_ref');
  const obj = await jsonGet(fetcher, API + '/contents/AGENTS.md?ref=' + ref, signal);
  if (obj?.path !== 'AGENTS.md' || obj.type !== 'file' || obj.encoding !== 'base64' ||
      !sha40(obj.sha) || typeof obj.content !== 'string' || !Number.isInteger(obj.size) ||
      obj.size < 1 || obj.size > 65536) throw new Error('github_invalid_file');
  const plain = atob(obj.content.replace(/\s/g, ''));
  const bytes = Uint8Array.from(plain, c => c.charCodeAt(0));
  if (bytes.byteLength !== obj.size) throw new Error('github_size_mismatch');
  const prefix = new TextEncoder().encode('blob ' + bytes.byteLength + '\0');
  const git = new Uint8Array(prefix.length + bytes.length); git.set(prefix); git.set(bytes, prefix.length);
  const [blob, digest] = await Promise.all([crypto.subtle.digest('SHA-1', git), crypto.subtle.digest('SHA-256', bytes)]);
  if (hex(blob) !== obj.sha || obj.sha !== policy.blob_sha || hex(digest) !== policy.content_sha256 ||
      !new TextDecoder().decode(bytes).includes('§' + policy.revision)) throw new Error('github_revision_mismatch');
  return { blob_sha: obj.sha, content_sha256: hex(digest) };
}
const allowedErrors = new Set(['github_rate_or_access_limited','github_unavailable','github_invalid_response','github_response_oversize',
  'github_invalid_ref','github_invalid_file','github_size_mismatch','github_revision_mismatch']);
export async function runGithubReadback(task, env = {}, fetcher = globalThis.fetch, now = Date.now()) {
  const p = policyFor(task, env);
  if (!p) return task;
  const timestamp = new Date(now).toISOString();
  let observation;
  try {
    // Fixed public GETs: no private operation ID, signal, credentials, or payload crosses contours.
    const signal = AbortSignal.timeout(6000);
    const ref = await jsonGet(fetcher, API + '/git/ref/heads/main', signal);
    const head = ref?.object?.sha;
    if (ref?.ref !== 'refs/heads/main' || ref.object.type !== 'commit' || !sha40(head)) throw new Error('github_invalid_ref');
    const current = await observeFile(fetcher, head, p, signal);
    if (head !== p.accepted_commit_sha) await observeFile(fetcher, p.accepted_commit_sha, p, signal);
    observation = { state: 'verified_current', revision: p.revision, accepted_commit_sha: p.accepted_commit_sha,
      observed_commit_sha: head, ...current, observed_at: timestamp, source: 'github_public_contents_api',
      delivery_ack: false, node_application_ack: false };
  } catch (e) {
    observation = { state: 'unavailable_or_mismatch', revision: p.revision, observed_at: timestamp,
      reason: allowedErrors.has(e?.message) ? e.message : 'github_readback_failed', delivery_ack: false, node_application_ack: false };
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
    nextSuggestedAction: 'Obtain authorized node delivery and application evidence for the same revision.' };
}
export function projectGithubReadback(task, env = {}, now = Date.now()) {
  const obs = task?.result?.github_source_observation;
  if (obs?.state !== 'verified_current') return task;
  const p = policyFor(task, env);
  const t = Date.parse(obs.observed_at);
  if (p && p.revision === obs.revision && p.blob_sha === obs.blob_sha && p.content_sha256 === obs.content_sha256 &&
      p.accepted_commit_sha === obs.accepted_commit_sha && Number.isFinite(t) && t <= now && now - t < TTL) return task;
  return { ...task, status: 'BLOCKED', result: { ...task.result, acceptance_verified: false,
    github_source_observation: { ...obs, state: 'no_current_telemetry', reason: 'observation_expired_or_policy_changed',
      projected_at: new Date(now).toISOString() } } };
}
