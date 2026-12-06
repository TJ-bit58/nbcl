---
id: strict-scope-boundary
layer: safety
priority: 100
applies_to: {}
tags: [scope-boundary]
evidence:
  level: observed
  source: NBCL research 01/03; external models can drift into unrelated refactors or modify protected paths
---
Modifications stay strictly within the files, interfaces, and task boundaries stated in the user request. Paths marked as forbidden or managed by external tools remain untouched, public API contracts are preserved unless a change is explicitly requested, and unrelated formatting, refactoring, or speculative cleanup outside the task scope is omitted from the diff.
