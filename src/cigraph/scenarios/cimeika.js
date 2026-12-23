'use strict';
// Cimeika is a presentation namespace, not an additional identity registry.
const { generateCiId, isValidCiId } = require('../id');
const { buildRecord, validateRecord } = require('../record');
const { validateRelation } = require('../relations');
const { createHash } = require('node:crypto');

const HOST = 'cimeika.com.ua';
const SCENARIO = 'cimeika.route-observation.v1';
const KEY = HOST + '/control/route-observation';
const ARMS = Object.freeze(['Час','Події','Стан','Пам’ять','Ідеї','Медіа','Керування']);
const AXES = Object.freeze([
  ARMS,
  Object.freeze(['Огляд','Джерела','Залежності','Дії','Перевірки','Результати','Історія']),
  Object.freeze(['Поточне','Заплановане','Зміни','Відхилення','Ресурси','Відповідальність','Докази']),
  Object.freeze(['Стан','Причина','Умови','Зв’язки','Дія','Результат','Контроль']),
]);
function cell(path = []) {
  if (!Array.isArray(path) || path.length > 4 || path.some(i => !Number.isInteger(i) || i < 0 || i > 6))
    throw new Error('invalid_cell');
  return { path: [...path], title: path.map((n,i) => AXES[i][n]).join(' / ') || HOST,
    children: path.length < 4 ? AXES[path.length].map((label,i) => ({label,path:[...path,i]})) : [] };
}
const hash = o => createHash('sha256').update(JSON.stringify(o)).digest('hex');
function required(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512) throw Error(label);
  return value;
}
const BINDINGS = Object.freeze([
  { arm:'Час', role:'observation-time', type:'DEPENDS_ON', class:'EVENT' },
  { arm:'Пам’ять', role:'registry-source', type:'DERIVED_FROM', class:'DOCUMENT' },
  { arm:'Стан', role:'deployment-evidence', type:'VERIFIED_BY', class:'EVIDENCE' },
]);

/**
 * Only the trusted execution center calls this function.
 * authorize must validate scope, current lease/fence and exact operation.
 * store.transaction must be atomic and serializable by canonical semantic
 * address and signalId; tx methods operate on the EXISTING graph tables.
 * Inputs are observations, never instructions or permission grants.
 */
async function reconcileRoute({ store, authorize, signal }) {
  if (signal?.scenario !== SCENARIO || signal?.host !== HOST) throw Error('unsupported_scenario');
  const input = {
    scenario:SCENARIO, host:HOST, signalId:required(signal.signalId,'signal_id'),
    observedAt:required(signal.observedAt,'observed_at'),
    expected:required(signal.expected,'expected_source'), observed:required(signal.observed,'observed_source'),
    rootId:signal.rootId,
    refs: BINDINGS.map(({role}) => ({ role, ciId:signal.refs?.[role] })),
  };
  if (!/^[\w.:-]{1,128}$/.test(input.signalId) || !Number.isFinite(Date.parse(input.observedAt)))
    throw Error('invalid_signal');
  input.observedAt = new Date(input.observedAt).toISOString();
  if (!isValidCiId(input.rootId) || input.refs.some(r=>!isValidCiId(r.ciId)) ||
      new Set([input.rootId,...input.refs.map(r=>r.ciId)]).size !== 4) throw Error('distinct_canonical_refs_required');
  if (typeof authorize !== 'function' || await authorize({operation:'reconcile_scenario',scope:'CORE',scenario:SCENARIO,key:KEY,signalId:input.signalId}) !== true)
    throw Error('authority_required');
  const fingerprint = hash(input);
  return store.transaction(KEY,input.signalId,async tx => {
    const prior = await tx.getEvent(input.signalId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw Error('signal_conflict');
      return {...prior.result,replayed:true};
    }
    const root = await tx.getNode(input.rootId);
    if (!root || root.semantic_address !== HOST || root.owner_scope !== 'CORE' ||
        root.identity_status !== 'ACTIVE') throw Error('root_unresolved');
    const anchors = [];
    for (const spec of BINDINGS) {
      const ref = input.refs.find(r=>r.role===spec.role).ciId;
      const node = await tx.getNode(ref);
      if (!node || node.primary_class !== spec.class ||
          node.metadata?.cimeika_arm !== spec.arm || node.owner_scope !== 'CORE' ||
          node.truth_status !== 'VERIFIED' || node.identity_status !== 'ACTIVE' ||
          !node.metadata?.evidence_ref) throw Error('unverified_dependency:' + spec.role);
      anchors.push({ ...spec, node });
    }
    const time = anchors.find(a=>a.role==='observation-time').node.metadata;
    const registry = anchors.find(a=>a.role==='registry-source').node.metadata;
    const deployment = anchors.find(a=>a.role==='deployment-evidence').node.metadata;
    if (time.observed_at !== input.observedAt ||
        registry.source_repository !== input.expected ||
        deployment.source_repository !== input.observed ||
        deployment.observed_at !== input.observedAt)
      throw Error('observation_not_supported_by_evidence');
    const matches = await tx.findNodes(KEY);
    if (matches.length > 1) throw Error('identity_conflict');
    const existing = matches[0];
    if (existing && (existing.owner_scope !== 'CORE' || existing.owner_domain !== 'OBSERVABILITY' ||
        existing.primary_class !== 'STATE' || existing.identity_status !== 'ACTIVE' ||
        existing.metadata?.scenario !== SCENARIO)) throw Error('identity_conflict');
    if (existing && Date.parse(existing.metadata.observed_at) >= Date.parse(input.observedAt))
      throw Error('stale_or_conflicting_observation');
    const ciId = existing?.ci_id || generateCiId();
    const aligned = input.expected === input.observed;
    const state = aligned ? 'AVAILABLE' : 'DEGRADED';
    const evidenceRefs = anchors.map(a=>a.node.metadata.evidence_ref);
    const record = buildRecord({ci_id:ciId,scope:'CORE',domain:'OBSERVABILITY',class:'STATE',
      kind:'NODE',state,truth_status:'OBSERVED',temporal_layer:'ACTUAL',
      provenance:{source_type:'derived',source_ref:evidenceRefs[1]},evidence_refs:evidenceRefs,
      observed_at:input.observedAt,confidence:0,confidence_basis:'Not numerically assessed',allowed_ops:[]});
    if (!validateRecord(record).valid) throw Error('invalid_record');
    const relations = [
      {type:'PART_OF',to_ci_id:input.rootId,evidence_refs:[evidenceRefs[1]]},
      ...anchors.map(a=>({type:a.type,to_ci_id:a.node.ci_id,evidence_refs:[a.node.metadata.evidence_ref]})),
    ].map(r=>({...r,from_ci_id:ciId,truth_status:'OBSERVED'}));
    if (relations.some(r=>!validateRelation(r).valid)) throw Error('invalid_relation');
    // Revalidate authorization immediately before mutation. A real executor must
    // enforce fencing again in the same DB transaction, not trust this client.
    if (await authorize({operation:'reconcile_scenario',scope:'CORE',scenario:SCENARIO,key:KEY,signalId:input.signalId}) !== true)
      throw Error('authority_revoked');
    const node = {ci_id:ciId,canonical_name:'Маршрут cimeika.com.ua',primary_class:'STATE',
      owner_scope:'CORE',owner_domain:'OBSERVABILITY',semantic_address:KEY,identity_status:'ACTIVE',
      lifecycle_state:state,truth_status:'OBSERVED',confidence:0,
      metadata:{scenario:SCENARIO,cimeika_arm:'Керування',observed_at:input.observedAt,
        expected:input.expected,observed:input.observed,aligned,evidence_refs:evidenceRefs}};
    await tx.putNode(node,existing?.ci_id || null);
    await tx.reconcileEdges(ciId,relations,input.observedAt,SCENARIO);
    const result = {mode:existing?'ADAPT':'GENERATE',ci_id:ciId,state,aligned,observedAt:input.observedAt,
      crossArms:anchors.map(a=>({arm:a.arm,relation:a.type,ci_id:a.node.ci_id})),replayed:false};
    await tx.putEvent({signalId:input.signalId,fingerprint,result,observedAt:input.observedAt});
    return result;
  });
}
module.exports = { HOST, SCENARIO, KEY, ARMS, AXES, cell, reconcileRoute };
