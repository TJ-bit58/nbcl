---
id: windows-path-and-shell-hygiene
layer: host
priority: 70
applies_to: {}
tags: [windows]
evidence:
  level: benchmarked
  source: nbcl eval 20261207T113051Z (Windows 9-task b-vs-native, 100% valid tool calls) & 20261207T121113Z (k=3 b-vs-gateway PASS)
---
On Windows hosts, shell commands match the active shell tool: PowerShell invocations use PowerShell 5.1 syntax (`;` with `$LASTEXITCODE` checks and native cmdlets instead of `&&`, `rm -rf`, or `grep`), while Bash invocations use POSIX syntax with quoted or Unix-style paths. Paths containing spaces or non-ASCII characters are explicitly quoted, and file tool arguments avoid double-escaped backslashes.
