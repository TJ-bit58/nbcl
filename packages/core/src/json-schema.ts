import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  ConfigFile,
  EndpointOverlay,
  HostProfile,
  LocalCapabilities,
  ModelProfile,
  RuleFrontmatter,
  TaskProfile,
} from './schemas.js';

export type JsonSchema = Record<string, unknown>;

export interface SchemaSpec {
  filename: string;
  title: string;
  description: string;
  schema: z.ZodTypeAny;
}

export const SCHEMA_SPECS: readonly SchemaSpec[] = [
  {
    filename: 'host-profile.schema.json',
    title: 'NBCL Host Profile',
    description: 'Declarative Host Profile describing host conventions, protocol, and already-covered Behavior Rule tags.',
    schema: HostProfile,
  },
  {
    filename: 'model-profile.schema.json',
    title: 'NBCL Model Profile',
    description: 'Declarative Model Profile describing cross-endpoint behavior traits, window/output limits, and ideal capabilities.',
    schema: ModelProfile,
  },
  {
    filename: 'endpoint-overlay.schema.json',
    title: 'NBCL Endpoint Capability Overlay',
    description: 'Endpoint Capability Overlay defining alias mapping, required headers, protocol quirks, and SSE sanitization.',
    schema: EndpointOverlay,
  },
  {
    filename: 'task-profile.schema.json',
    title: 'NBCL Task Profile',
    description: 'Optional Task Profile for explicit task-specific behavior overrides.',
    schema: TaskProfile,
  },
  {
    filename: 'behavior-rule-frontmatter.schema.json',
    title: 'NBCL Behavior Rule Frontmatter',
    description: 'YAML Frontmatter schema for atomic NBCL Behavior Rule Markdown files.',
    schema: RuleFrontmatter,
  },
  {
    filename: 'config.schema.json',
    title: 'NBCL Configuration File',
    description: 'User (~/.nbcl/config.yaml) or project (<repo>/.nbcl/config.yaml) NBCL configuration file.',
    schema: ConfigFile,
  },
  {
    filename: 'local-capabilities.schema.json',
    title: 'NBCL Local Capabilities Cache',
    description: 'Locally measured capability evidence stored in ~/.nbcl/capabilities.local.yaml by nbcl probe.',
    schema: LocalCapabilities,
  },
];

export function schemasDir(): string {
  return fileURLToPath(new URL('../schemas', import.meta.url));
}

function isOptionalField(schema: z.ZodTypeAny): boolean {
  const typeName = (schema._def as { typeName?: string }).typeName;
  return typeName === z.ZodFirstPartyTypeKind.ZodOptional || typeName === z.ZodFirstPartyTypeKind.ZodDefault;
}

function convertNode(schema: z.ZodTypeAny): JsonSchema {
  const def = schema._def as Record<string, unknown>;
  const typeName = def.typeName as z.ZodFirstPartyTypeKind | undefined;
  const desc = schema.description;

  const attachDesc = (node: JsonSchema): JsonSchema => (desc ? { ...node, description: desc } : node);

  switch (typeName) {
    case z.ZodFirstPartyTypeKind.ZodOptional:
      return attachDesc(convertNode(def.innerType as z.ZodTypeAny));

    case z.ZodFirstPartyTypeKind.ZodDefault: {
      const inner = convertNode(def.innerType as z.ZodTypeAny);
      const defaultVal = (def.defaultValue as () => unknown)();
      return attachDesc({ ...inner, default: defaultVal });
    }

    case z.ZodFirstPartyTypeKind.ZodString: {
      const out: JsonSchema = { type: 'string' };
      const checks = (def.checks as Array<{ kind: string; value?: unknown }>) ?? [];
      for (const c of checks) {
        if (c.kind === 'min' && typeof c.value === 'number') out.minLength = c.value;
      }
      return attachDesc(out);
    }

    case z.ZodFirstPartyTypeKind.ZodNumber: {
      const checks = (def.checks as Array<{ kind: string; value?: number; inclusive?: boolean }>) ?? [];
      const isInt = checks.some((c) => c.kind === 'int');
      const out: JsonSchema = { type: isInt ? 'integer' : 'number' };
      for (const c of checks) {
        if (c.kind === 'min' && typeof c.value === 'number') {
          if (c.inclusive === false) out.exclusiveMinimum = c.value;
          else out.minimum = c.value;
        } else if (c.kind === 'max' && typeof c.value === 'number') {
          if (c.inclusive === false) out.exclusiveMaximum = c.value;
          else out.maximum = c.value;
        }
      }
      return attachDesc(out);
    }

    case z.ZodFirstPartyTypeKind.ZodBoolean:
      return attachDesc({ type: 'boolean' });

    case z.ZodFirstPartyTypeKind.ZodEnum:
      return attachDesc({ type: 'string', enum: [...(def.values as string[])] });

    case z.ZodFirstPartyTypeKind.ZodArray: {
      const out: JsonSchema = { type: 'array', items: convertNode(def.type as z.ZodTypeAny) };
      const minLen = def.minLength as { value: number } | null | undefined;
      if (minLen && typeof minLen.value === 'number') out.minItems = minLen.value;
      return attachDesc(out);
    }

    case z.ZodFirstPartyTypeKind.ZodRecord: {
      const keySchema = convertNode(def.keyType as z.ZodTypeAny);
      const valSchema = convertNode(def.valueType as z.ZodTypeAny);
      const out: JsonSchema = { type: 'object', additionalProperties: valSchema };
      if (Object.keys(keySchema).some((k) => k !== 'type' && k !== 'description')) {
        out.propertyNames = keySchema;
      }
      return attachDesc(out);
    }

    case z.ZodFirstPartyTypeKind.ZodObject: {
      const shape = (def.shape as () => Record<string, z.ZodTypeAny>)();
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      for (const [k, v] of Object.entries(shape)) {
        properties[k] = convertNode(v);
        if (!isOptionalField(v)) required.push(k);
      }
      const out: JsonSchema = { type: 'object', properties };
      if (required.length > 0) out.required = required;
      if (def.unknownKeys === 'strict') out.additionalProperties = false;
      return attachDesc(out);
    }

    default:
      throw new Error(`Unsupported Zod type in JSON Schema exporter: ${String(typeName)}`);
  }
}

export function zodToJsonSchema(
  schema: z.ZodTypeAny,
  meta: { id: string; title: string; description: string },
): JsonSchema {
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: meta.id,
    title: meta.title,
    description: meta.description,
    ...convertNode(schema),
  };
}

export function generateJsonSchemas(): Record<string, JsonSchema> {
  const out: Record<string, JsonSchema> = {};
  for (const spec of SCHEMA_SPECS) {
    out[spec.filename] = zodToJsonSchema(spec.schema, {
      id: `https://nbcl.dev/schemas/${spec.filename}`,
      title: spec.title,
      description: spec.description,
    });
  }
  return out;
}

export function exportJsonSchemas(outDir: string = schemasDir()): Record<string, JsonSchema> {
  mkdirSync(outDir, { recursive: true });
  const generated = generateJsonSchemas();
  for (const [filename, schemaObj] of Object.entries(generated)) {
    writeFileSync(join(outDir, filename), JSON.stringify(schemaObj, null, 2) + '\n', 'utf8');
  }
  return generated;
}
