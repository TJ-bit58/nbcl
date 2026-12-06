---
id: windows-path-and-shell-hygiene
layer: host
priority: 70
applies_to: {}
tags: [windows]
evidence:
  level: observed
  source: NBCL MVP fixture
---
On Windows use PowerShell syntax, quote paths that contain spaces, and prefer forward slashes in tool arguments.
