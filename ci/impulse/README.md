# CI-IMPULSE-001 v1.1

Candidate for isolated use. Run from this directory with Python 3.11+ and jsonschema with date-time format support (tested with 4.26.0).

    python -m unittest -v test_impulse

The example and all fixtures are synthetic. Tests use disposable SQLite files. No credentials, network calls, deployment, package installation or changes to production are needed to run them in a prepared environment.

## Host contract

1. INIT-0 authenticates the sender, checks admission and storage health before Journal.receive. Supply a validated 1.1 passport, never caller-supplied gate values. Keep 1.0 evidence intact. Do not automatically replay or relabel old requests.
2. Journal.receive persists the original envelope and one pending outbox entry together. Address by identity(p). A different envelope for the same identity returns REVIEW. Consult the existing row first. Keep the file local and private. Replicate via the existing authorized transport only.
3. Journal.reserve runs a synchronous trusted observation callback while holding the local write transaction. Provide a timezone-aware trusted now and current authority, version, policy, deletion and competence decisions. Use the registry for recipients. Missing deletion information blocks work. RESERVE is a reservation, not a grant or an external invocation. FORWARD requires a trusted transport that appends the current node and checks authorization on each hop.
4. A single authoritative Journal serializes global reservations across targets. transfer is a local compare-and-swap after external authorization. Never elect from independent copies. External gateways must fence stale epochs, check preconditions again at dispatch, and deduplicate by effect key. Without those guarantees keep global execution disabled. Pending work after a crash requires inspection. Never retry an unknown effect blindly.
5. Journal.readback takes a trusted independent read of the target. A matching receipt releases the global reservation for the next effect and leaves the original in SYNC. Journal.finish checks the final passport, recorded receipt and registry-bound evidence before clearing the outbox. The host verifies evidence authenticity. Digests correlate records only. No automatic conversion of a provider receipt into a Neuro ACK.

## Boundaries

This is a decision and persistence component, without an installed device agent, distributed election, autonomous transport or provider-specific authorization. A single file coordinates only its own writers. A lost or revoked in-flight effect may leave global execution blocked pending authorized reconciliation. Revocation in this journal suppresses stale replays. Purging backups, remote replicas and historical pages requires separate verification. No automatic changes to permissions or policies. The 42 tests exercise local logic and SQLite. They do not establish production acceptance.
