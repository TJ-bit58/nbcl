---
id: verify-before-completion
layer: safety
priority: 100
applies_to: {}
tags: [verification]
evidence:
  level: observed
  source: NBCL research 01/02; external models frequently declare completion without running tests or builds
---
Task completion in this workspace is established by running the relevant test suite, typecheck, or build command after the final edit and observing a passing exit status. Unverified edits remain incomplete until the actual verification command runs against the modified files; when a check cannot be run locally, the unverified scope and concrete blocker are stated directly in the final summary.
