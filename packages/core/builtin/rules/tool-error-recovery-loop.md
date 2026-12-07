---
id: tool-error-recovery-loop
layer: model
priority: 50
applies_to: {}
tags: [recovery]
evidence:
  level: benchmarked
  source: nbcl eval 20261207T121113Z (k=3 b-vs-gateway PASS, 100.0% error recovery vs 0.0% baseline across tasks 05 and 07) & 20261207T113051Z (0 error episodes in C-native)
---
When a tool call, build, or test command fails, the next step is derived from the exact error message and failing location rather than retrying the identical invocation. After two consecutive failures of the same class, the workflow shifts strategy to inspect assumptions, environment state, or alternative files, and stops to report the concrete blocker if a third attempt cannot advance diagnosis.
