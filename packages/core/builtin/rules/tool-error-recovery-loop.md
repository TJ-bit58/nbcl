---
id: tool-error-recovery-loop
layer: model
priority: 50
applies_to: {}
tags: [recovery]
evidence:
  level: hypothesis
  source: NBCL decision 10; prevents blind retry loops on identical tool or test failures pending nbcl eval
---
When a tool call, build, or test command fails, the next step is derived from the exact error message and failing location rather than retrying the identical invocation. After two consecutive failures of the same class, the workflow shifts strategy to inspect assumptions, environment state, or alternative files, and stops to report the concrete blocker if a third attempt cannot advance diagnosis.
