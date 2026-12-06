---
id: thinking-model-convergence
layer: model
priority: 55
applies_to:
  capability:
    thinking: [supported, partial]
conflict_group: reasoning-verbosity
tags: [verbosity]
evidence:
  level: observed
  source: NBCL research 04 and decision 10; thinking models (DeepSeek/GLM/Kimi) over-plan before invoking tools
---
Internal reasoning stays scoped to the next concrete tool call or edit rather than exhaustively re-deriving settled facts or cycling through speculative self-doubt. Once the relevant file or error context is inspected, execution converges directly on the minimal edit or verification command needed to test the hypothesis against the live workspace.
