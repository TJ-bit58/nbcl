---
id: windows-path-and-shell-hygiene
layer: host
priority: 70
applies_to: {}
tags: [windows]
evidence:
  level: observed
  source: NBCL research 01/02; Windows PowerShell 5.1 and Bash syntax mismatches and path quoting break tool calls
---
On Windows hosts, shell commands match the active shell tool: PowerShell invocations use PowerShell 5.1 syntax (`;` with `$LASTEXITCODE` checks and native cmdlets instead of `&&`, `rm -rf`, or `grep`), while Bash invocations use POSIX syntax with quoted or Unix-style paths. Paths containing spaces or non-ASCII characters are explicitly quoted, and file tool arguments avoid double-escaped backslashes.
