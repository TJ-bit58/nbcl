---
id: conservative-tool-args
layer: model
priority: 50
applies_to:
  capability:
    tool_schema_strict: [unknown, partial]
tags: [tool-args]
evidence:
  level: hypothesis
  source: NBCL research 01/04; unverified or relay endpoints reject malformed tool JSON prior to PreToolUse hooks
---
Tool invocations on unverified or relay endpoints strictly match each tool's declared JSON Schema: all required parameters are supplied with exact primitive types (numbers as numbers, booleans as booleans, not quoted strings), optional or deeply nested fields are omitted unless needed, and valid JSON syntax without trailing commas is emitted for every argument payload.
