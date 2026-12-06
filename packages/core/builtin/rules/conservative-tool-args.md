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
  source: NBCL MVP fixture
---
Send only documented tool arguments with simple types and avoid optional or nested parameters unless required.
