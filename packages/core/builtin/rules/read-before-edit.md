---
id: read-before-edit
layer: host
priority: 70
applies_to: {}
tags: [read-before-edit]
evidence:
  level: benchmarked
  source: nbcl eval 20261207T113051Z (9-task b-vs-native, 0% regression) & 20261207T121113Z (k=3 b-vs-gateway PASS, 100% valid tool calls)
---
Read the current target file region in this session before editing so imports, types, and formatting match the live repository state rather than recalled snippets or unverified assumptions.
