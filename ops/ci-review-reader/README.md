# CI-DEP-015 authenticated reader projection

The additive method in `CI-DEP-015.method.txt` is the production reader change. It belongs inside the existing private Cloudflare `ci-review-reader` WorkerEntrypoint class, using its existing `read(env, repo, path)` helper and `sha` validator. This public projection does not publish the rest of the private worker or any credential values. It has no HTTP route or new binding.

`src/ciInstructionGithub.mjs` consumes the fixed internal service method, checks the pinned operation policy and exact revision hashes, and never falls back to unauthenticated HTTP. Source verification is explicitly distinct from delivery and application ACK.

Deployment guard: this repository by itself is not a complete export of the production private worker modules and bindings. Do not rebuild/deploy production solely from this public snapshot. Preserve the current runtime and bindings; verify code and all bindings before activation. This change does not alter the production build workflow, credentials, policy or AGENTS.md.
