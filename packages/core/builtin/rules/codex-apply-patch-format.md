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
Codex CLI edits use valid `apply_patch` blocks (`*** Begin Patch` to `*** End Patch`) with workspace-relative paths, exact `*** Update/Add/Delete File:` headers, verbatim space-prefixed context lines, `-` removals, and `+` additions.
