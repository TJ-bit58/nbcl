---
id: thinking-model-convergence
layer: model
priority: 55
applies_to:
  model_family: [deepseek]
  capability:
    thinking: [supported, partial]
conflict_group: reasoning-verbosity
tags: [verbosity]
evidence:
  level: observed
  source: NBCL MVP fixture
---
Limit internal reasoning to what the next tool call needs and converge on an action quickly.
