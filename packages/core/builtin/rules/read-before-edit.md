---
id: read-before-edit
layer: host
priority: 70
applies_to: {}
tags: [read-before-edit]
evidence:
  level: observed
  source: NBCL research 01/02; blind edits without reading current file context cause patch and type errors
---
Every file edit is preceded by reading the current content of the target file region in this session so surrounding context, imports, types, and formatting match the live repository state. Editing from recalled snippets or unverified assumptions about line contents introduces drift and patch failures; reading the target section first ensures minimal, accurate replacements.
