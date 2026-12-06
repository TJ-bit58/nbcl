export const REDACTED_SET = '[SET, redacted]';
const SECRET_ENV_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;
const SENSITIVE_QUERY = /^(api[_-]?key|key|token|access[_-]?token|auth|secret|password|passwd|sig|signature|apikey|x-api-key)$/i;

/** Environment variable names whose presence is reported (never their values). */
export const KNOWN_SECRET_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'CODEX_API_KEY',
  'CODEX_ACCESS_TOKEN',
];

export function secretEnvValues(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= 4 && SECRET_ENV_NAME.test(name)) out.push(value);
  }
  // Longest first so overlapping values redact fully.
  return out.sort((a, b) => b.length - a.length);
}

/** Zero-secret redaction: env secret values, bearer/API-key strings, URL userinfo and sensitive query params. */
export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  const MARK = '\u0000SET\u0000';
  let out = text.split(REDACTED_SET).join(MARK);
  for (const value of secretEnvValues(env)) out = out.split(value).join(REDACTED_SET);
  // URL userinfo: scheme://user:pass@host
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, '$1[redacted]@');
  // Sensitive query parameters
  out = out.replace(/([?&])([A-Za-z0-9_-]+)=([^&\s"'#]*)/g, (m, sep: string, name: string) =>
    SENSITIVE_QUERY.test(name) ? `${sep}${name}=[redacted]` : m,
  );
  // Authorization / Bearer
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]');
  // key=value / key: value assignments with secret-looking names
  out = out.replace(
    /\b([A-Za-z0-9_-]*(?:api[_-]?key|token|secret|password|passwd))(\s*[=:]\s*)(["']?)([A-Za-z0-9][^\s"',;]{5,})\3/gi,
    (m, name: string, sep: string, q: string, val: string) => (/^\d+$/.test(val) ? m : `${name}${sep}${q}[redacted]${q}`),
  );
  // JSON-style string values under secret-looking keys
  out = out.replace(/("[A-Za-z0-9_-]*(?:api[_-]?key|token|secret|password|passwd)"\s*:\s*")([^"]+)(")/gi, (m, a: string, v: string, c: string) => (v.includes(MARK) ? m : `${a}[redacted]${c}`));
  // Provider-style API keys
  out = out.replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '[redacted]');
  return out.split(MARK).join(REDACTED_SET);
}

export function redactDeep<T>(value: T, env: NodeJS.ProcessEnv = process.env): T {
  if (typeof value === 'string') return redact(value, env) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, env)) as unknown as T;
  if (value && typeof value === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) o[k] = redactDeep(v, env);
    return o as T;
  }
  return value;
}

/** Report presence of known secret env vars without values. */
export function envPresence(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of KNOWN_SECRET_ENV) out[name] = env[name] ? REDACTED_SET : 'unset';
  return out;
}


