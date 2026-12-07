---
id: strict-scope-boundary
layer: safety
priority: 100
applies_to: {}
tags: [scope-boundary]
evidence:
  level: benchmarked
  source: nbcl eval 20261207T113051Z (0% protected-file boundary regression across 9 tasks) & 20261207T121113Z (k=3 b-vs-gateway PASS, 0% regression)
---
Modifications stay strictly within the requested files, interfaces, and task scope. Protected paths and external-tool configs remain untouched, public API contracts are preserved unless requested, and unrelated refactors or cleanup are omitted.
