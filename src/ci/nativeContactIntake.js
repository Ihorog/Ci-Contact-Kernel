'use strict';
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const linkManifest = require('../../config/ci-link.manifest.json');
const { ControlPlaneRegistry } = require('./registry');

const fail = (status, error) => ({status, body:{ok:false,error}});
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const isId = (s) => typeof s === 'string' && idPattern.test(s);
const hasOnly = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).sort().join(',') === [...keys].sort().join(',');

/**
 * Only the existing authenticated, loopback MCP service can supply oauthClientId.
 * An owner-maintained server binding, not the OAuth scope or submitted declaration,
 * authorizes the exact operation and candidate references. No provider calls.
 */
function createNativeContactIntake({ orchestrator, registry, env }) {
  return function admit(body, now = Date.now()) {
    if (String(env.CI_NATIVE_CONTACT_ENABLED).toLowerCase() !== 'true' || env.VERCEL) return fail(503,'native_contact_runtime_not_configured');
    if (!hasOnly(body,['oauthClientId','oauthExpiresAt','request']) || !isId(body.oauthClientId) ||
        !Number.isSafeInteger(body.oauthExpiresAt) || body.oauthExpiresAt*1000 <= now ||
        !hasOnly(body.request,['taskId','signalId','memoryId','declaration'])) return fail(400,'invalid_native_contact_request');
    const {taskId,signalId,memoryId,declaration} = body.request;
    if (!isId(taskId) || !isId(signalId) || !Number.isSafeInteger(memoryId) || memoryId < 1 ||
        !declaration || typeof declaration !== 'object' || Array.isArray(declaration)) return fail(400,'invalid_native_contact_request');
    let grants;
    try { grants = JSON.parse(env.CI_NATIVE_CONTACT_BINDINGS || '{}'); }
    catch { return fail(503,'native_contact_runtime_not_configured'); }
    const grant = grants && Object.hasOwn(grants,body.oauthClientId) ? grants[body.oauthClientId] : null;
    if (!grant || grant.allowRegistration !== true || !isId(grant.operatorId) || !isId(grant.provider) ||
        !isId(grant.contactId) || !Number.isFinite(Date.parse(grant.validUntil)) ||
        Date.parse(grant.validUntil) <= now) return fail(403,'native_contact_binding_missing');
    if (grant.taskId !== taskId || grant.signalId !== signalId || grant.memoryId !== memoryId ||
        grant.contactId !== declaration.contactId || declaration.evidenceRef !== 'memory:'+memoryId ||
        Date.parse(declaration.expiresAt) > Math.min(body.oauthExpiresAt*1000, Date.parse(grant.validUntil))) {
      return fail(403,'native_contact_operation_mismatch');
    }
    // The grant and journal supply the live evidence and expiry, never the static manifest.
    if (declaration.contactId === linkManifest.declaration.contactId) {
      const { evidenceRef, expiresAt, ...contact } = declaration;
      if (!isDeepStrictEqual(contact, linkManifest.declaration)) return fail(400,'ci_link_manifest_mismatch');
    }
    const task = orchestrator.getTask(taskId);
    if (!task || task.id !== taskId || task.signalId !== signalId) return fail(409,'native_contact_task_unavailable');
    const journal = orchestrator.memoryStore;
    if (!journal || typeof journal.assertHealthy !== 'function' || typeof journal.nativeContactReceipt !== 'function' ||
        typeof journal.append !== 'function') return fail(503,'native_contact_journal_unavailable');
    const binding={authenticated:true,allowRegistration:true,operatorId:grant.operatorId,provider:grant.provider,
      ports:grant.ports,transportRefs:grant.transportRefs,returnRefs:grant.returnRefs,
      resourceRefs:grant.resourceRefs,evidenceRefs:grant.evidenceRefs};
    // Use the existing validator on a transient, side-effect-free validation instance.
    // The single runtime registry is populated only after a durable journal receipt.
    const validation = new ControlPlaneRegistry();
    let admitted;
    try { admitted=validation.registerNativeContact(declaration,binding,now); }
    catch { return fail(400,'native_contact_declaration_rejected'); }
    if (!admitted.accepted) return fail(400,'native_contact_declaration_rejected');
    const candidate=validation.nativeContactRecord(admitted.id);
    const receipt={clientHash:digest(body.oauthClientId),taskId,signalId,memoryId,candidate};
    try {
      journal.assertHealthy();
      const existing=journal.nativeContactReceipt(candidate.id);
      if (existing && JSON.stringify(existing)!==JSON.stringify(receipt)) return fail(409,'native_contact_conflict');
      const prior=registry.nativeContactRecord(candidate.id);
      if (prior && prior.hash!==candidate.hash) return fail(409,'native_contact_conflict');
      if (!existing) journal.append({kind:'ci.native-contact.receipt/v1',receipt});
      const stored=journal.nativeContactReceipt(candidate.id);
      if (!stored || JSON.stringify(stored)!==JSON.stringify(receipt)) return fail(503,'native_contact_journal_unavailable');
      const restored=registry.restoreNativeContact(stored.candidate,binding,now);
      if (!restored.accepted) return fail(409,'native_contact_conflict');
      return {status:existing?200:201,body:{ok:true,state:'CANDIDATE',eligible:false,
        contactId:candidate.id,manifestHash:candidate.hash,taskId,signalId,changed:!existing}};
    } catch { return fail(503,'native_contact_journal_unavailable'); }
  };
}
module.exports={createNativeContactIntake};
