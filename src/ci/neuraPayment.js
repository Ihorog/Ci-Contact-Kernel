'use strict';

// Local diagnostic adapter for the existing order and artifact verifiers.
// No checkout, settlement or artifact generation. The reader must resolve
// the operation server-side. A client or webhook body is not a receipt.
function paymentReader(readProof) {
  return { async observe(unit, event) {
    const proof = await readProof(event.operationId);
    if (!proof || proof.operationId !== event.operationId ||
        proof.environment !== 'sandbox' || unit.environment !== 'local' ||
        !proof.orderId || !proof.artifactId || proof.orderId !== proof.artifactOrderId ||
        proof.artifactId !== proof.orderArtifactId || proof.orderStatus !== 'fulfilled' ||
        proof.verification !== 'verified' || proof.amountCents !== 1700 || proof.currency !== 'USD')
      return { status: 'unverified' };
    return { status: 'healthy', evidence: { ...event, unitId: unit.id,
      ref: 'sandbox-order-artifact-check', verified: true } };
  } };
}

module.exports = { paymentReader };
