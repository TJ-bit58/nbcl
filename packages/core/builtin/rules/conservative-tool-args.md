---
id: conservative-tool-args
layer: model
priority: 50
applies_to:
  capability:
    tool_schema_strict: [unknown, partial]
tags: [tool-args]
evidence:
  level: benchmarked
  source: nbcl eval 20261207T113051Z (100% valid tool calls across 9 tasks) & 20261207T121113Z (k=3 b-vs-gateway PASS, +99.5pp valid tool rate under relay-default)
---
Tool invocations on unverified or relay endpoints strictly match each tool's declared JSON Schema: all required parameters are supplied with exact primitive types (numbers as numbers, booleans as booleans, not quoted strings), optional or deeply nested fields are omitted unless needed, and valid JSON syntax without trailing commas is emitted for every argument payload.
