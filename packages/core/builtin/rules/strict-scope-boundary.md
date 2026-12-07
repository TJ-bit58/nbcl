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
Modifications stay strictly within the requested files, interfaces, and task scope. Protected paths and external-tool configs remain untouched, public API contracts are preserved unless requested, and unrelated refactors or cleanup are omitted.
