---
id: codex-apply-patch-format
layer: host
priority: 70
applies_to:
  host: [codex]
tags: [apply-patch]
evidence:
  level: observed
  source: NBCL research 02/04; Codex apply_patch freeform grammar fails when headers or context lines drift
---
File modifications in Codex CLI use valid `apply_patch` blocks beginning with `*** Begin Patch` and ending with `*** End Patch`, using workspace-relative file paths and exact `*** Update File:` / `*** Add File:` / `*** Delete File:` headers. Each hunk includes accurate verbatim context lines prefixed with a space, removed lines with `-`, and added lines with `+` so patches apply cleanly on the first attempt.
