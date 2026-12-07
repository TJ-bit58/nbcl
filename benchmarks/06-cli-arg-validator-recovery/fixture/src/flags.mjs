// @ts-check

/**
 * Parses CLI argv tokens against a declarative option specification.
 * @param {string[]} argv
 * @param {{ options: Record<string, { type: 'string' | 'number' | 'boolean'; default?: unknown }> }} spec
 * @returns {{ values: Record<string, unknown>; positionals: string[] }}
 */
export function parseCliArgs(argv, spec) {
  /** @type {Record<string, unknown>} */
  const values = {};
  for (const [name, def] of Object.entries(spec.options)) {
    if ('default' in def) values[name] = def.default;
  }
  /** @type {string[]} */
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }

    const parts = token.slice(2).split('=');
    const name = parts[0];
    const inlineVal = parts[1];
    const def = spec.options[name];
    if (!def) {
      throw new Error(`Unknown option: --${name}`);
    }

    if (def.type === 'boolean') {
      values[name] = true;
      continue;
    }

    const rawVal = inlineVal !== undefined ? inlineVal : argv[++i];
    if (rawVal === undefined || rawVal.startsWith('-')) {
      throw new Error(`Option --${name} requires a value`);
    }
    if (def.type === 'number') {
      const n = Number(rawVal);
      if (!Number.isFinite(n)) throw new Error(`Option --${name} must be a number, got "${rawVal}"`);
      values[name] = n;
    } else {
      values[name] = rawVal;
    }
  }

  return { values, positionals };
}
