#!/usr/bin/env bash
# Run only with a trusted, isolated local checkout. No credentials needed.
set -eu
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "${1:?Expected path to the trusted local Ci Moment checkout}"
test -f tests/paddle-fulfillment-recovery.test.mjs
tmp="$(mktemp ./neura-test-XXXXXXXX.mjs)"
trap 'rm -f "$tmp"' EXIT
sed 's/getPaddleEnvironment: () => "live"/getPaddleEnvironment: () => "sandbox"/' tests/paddle-fulfillment-recovery.test.mjs > "$tmp"
grep -q 'getPaddleEnvironment: () => "sandbox"' "$tmp"
cat >> "$tmp" <<'END_TEST'

import { createRequire } from 'node:module';
const kernelRequire = createRequire(process.env.NEURA_KERNEL + '/package.json');
const { ResponsibilityGraph } = kernelRequire('./src/ci/responsibilityGraph.js');
const { paymentReader } = kernelRequire('./src/ci/neuraPayment.js');
test('CI-NEURA-001 • isolated webhook → artifact → verify → registry → replay → revocation', async()=>{
  const h=harness();
  const graph=new ResponsibilityGraph();
  graph.registerUnit({id:'verify', environment:'local',provider:'fixture', metadata:{participation:1}});
  graph.registerAdapter('fixture',paymentReader(async ()=>{
    const order=h.state.order, a=h.state.artifact;
    if (!a) return null;
    return {operationId:order.external_order_id,environment:'sandbox', orderId:order.external_order_id,
      artifactOrderId:a.orderId,artifactId:a.artifactId,orderArtifactId:order.artifact_id,
      orderStatus:order.raw_status,verification:(await h.verify()).status,
      amountCents:order.expected_amount_cents,currency:order.expected_currency};
  }));
  const m=graph.monitorChanges({scope:'sandbox'});
  const event={unitId:'verify',operationId:orderId,revision:1,context:'sandbox'};
  assert.equal((await m.submit(event)).units[0].status,'BLOCKED');
  assert.equal((await h.post(h.request())).status,200);
  event.revision++;
  assert.equal((await m.submit(event)).units[0].status,'OBSERVED_HEALTHY');
  assert.equal((await h.post(h.request())).status,200);
  assert.equal((await m.submit(event)).reused,true);
  assert.equal(h.state.artifactWrites,1);
  h.state.order.raw_status='revoked';
  event.revision++;
  assert.equal((await m.submit(event)).units[0].status,'BLOCKED');
});
END_TEST
NEURA_KERNEL="$root" node --test "$tmp"
