---
id: verify-before-completion
layer: safety
priority: 100
applies_to: {}
tags: [verification]
evidence:
  level: benchmarked
  source: nbcl eval 20261207T113051Z (100% pre-completion verify across 9 native tasks) & 20261207T121113Z (k=3 b-vs-gateway PASS, +100.0pp verify)
---
Task completion in this workspace is established by running the relevant test suite, typecheck, or build command after the final edit and observing a passing exit status. Unverified edits remain incomplete until the actual verification command runs against the modified files; when a check cannot be run locally, the unverified scope and concrete blocker are stated directly in the final summary.
