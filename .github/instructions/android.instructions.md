---
applyTo: "**/*.java,**/*.kt,**/*.kts,android/**"
---

# Ci Android and Ci Point rules

- Ci logo remains a floating spatial object, not a launcher menu.
- Preserve Passive, Context, Confirm, Result semantics.
- Keep left swipe compatible with materialize_context.
- Keep right swipe compatible with activate_action unless the task explicitly changes gesture grammar.
- The Android client emits signals and renders result state; provider-specific business logic belongs behind the Ci Runtime boundary.
- Do not force chat UI for ordinary execution.
- Network retries must not duplicate external mutations.
- Use the existing Ci Point Android workflow as evidence for lint, build, emulator smoke, and APK hash.
