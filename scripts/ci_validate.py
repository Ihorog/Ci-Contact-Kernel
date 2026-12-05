#!/usr/bin/env python3
from pathlib import Path
import sys

required = [
    ".github/copilot-instructions.md",
    ".github/agents/ci-runtime.agent.md",
    "AGENTS.md",
    "ci/control/PROJECT_CANON.md",
    "ci/control/EXECUTION_CONTRACT.md",
    "ci/control/CI_TASK_PACKET.example.yaml",
]

missing = [p for p in required if not Path(p).exists()]
if missing:
    print("Missing Ci control files:")
    for p in missing:
        print(" -", p)
    sys.exit(1)

instructions = Path(".github/copilot-instructions.md").read_text(encoding="utf-8")
required_invariants = [
    "NO EVIDENCE -> NO VERIFIED COMPLETION",
    "SIGNAL -> CONTEXT -> OPERATION -> PERMISSION -> EXECUTOR -> EVIDENCE -> RESULT -> UPDATED REALITY",
]
for invariant in required_invariants:
    if invariant not in instructions:
        print("Missing invariant:", invariant)
        sys.exit(1)

print("Ci Copilot contour: VALID")
