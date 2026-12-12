'use strict';
// Test adapter for the unmodified ci_exec migration. Each statement uses a
// dedicated auto-commit connection; no transaction spans a mock dispatch.
const { createHash } = require('node:crypto');

// Namespace stays stable across context-key rotation. RFC 9562 UUIDv8.
function operationId(updateKey) {
  const bytes = createHash('sha256').update('ci/118/mock/v1/' + updateKey).digest();
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex', 0, 16);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16),
    hex.slice(16, 20), hex.slice(20)].join('-');
}

function localRegistry(client) {
  if (!client.host?.startsWith('/') || client.database !== 'ci118_synthetic')
    throw new Error('Local synthetic PostgreSQL required');

  async function advance(id, from, to, fields) {
    const result = await client.query(`
      UPDATE ci_exec.changesets SET state = $3, scope = scope || $4::jsonb,
        completed_at = CASE WHEN $3 = 'EXECUTING' THEN NULL ELSE now() END
      WHERE ci_id = $1 AND state = $2 AND package_code = 'telegram118.mock' AND revision = '1'`,
    [id, from, to, fields]);
    if (result.rowCount !== 1) throw new Error('Operation requires reconciliation');
  }

  return {
    operationId,
    async claim(id, claim) {
      const result = await client.query(`
        INSERT INTO ci_exec.changesets (ci_id, package_code, revision, state, scope)
        VALUES ($1, 'telegram118.mock', '1', 'READY', $2)
        ON CONFLICT (ci_id) DO NOTHING`, [id, { claim }]);
      return result.rowCount === 1;
    },
    authorize: (id, grant) => advance(id, 'READY', 'EXECUTING', { grant }),
    finish(id, status, replyRef, snapshot) {
      if (status === 'BLOCKED') return advance(id, 'READY', 'FAILED', { snapshot });
      return advance(id, 'EXECUTING', status === 'COMPLETED' ? 'VERIFIED' : 'QUARANTINED',
        { replyRef, snapshot });
    },
    async findVerified(ref) {
      const { rows } = await client.query(`
        SELECT ci_id AS id, scope->>'snapshot' AS snapshot FROM ci_exec.changesets
        WHERE package_code = 'telegram118.mock' AND revision = '1'
          AND state = 'VERIFIED' AND scope->>'replyRef' = $1 LIMIT 2`, [ref]);
      if (rows.length > 1) throw new Error('Ambiguous receipt');
      return rows[0];
    }
  };
}
module.exports = { localRegistry };
