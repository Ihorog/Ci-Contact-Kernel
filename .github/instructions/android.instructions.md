---
applyTo: "**/*.java,**/*.kt,**/*.kts,android/**"
---

# Ci Android and Ci Point rules

- Ci logo remains a floating spatial object, not a launcher menu.
- Preserve Passive, Context, Confirm, Result semantics.
- One tap unfolds or selects and never executes. «Підтвердити» executes. Two taps toggle the clock. Three taps open Cimeika, falling back to the Ci GPT link. Hold starts voice and does not hide the point.
- Swipes open context only and never authorize: left parts and dependencies, right development and next steps, up what is established, down potential and preconditions.
- The Android client emits signals and renders result state; provider-specific business logic belongs behind the Ci Runtime boundary.
- Do not force chat UI for ordinary execution.
- Network retries must not duplicate external mutations.
- Use the existing Ci Point Android workflow as evidence for lint, build, emulator smoke, and APK hash.
