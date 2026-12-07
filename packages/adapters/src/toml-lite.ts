import { cleanValue } from './decode.js';

/** Unquotes a single-line TOML basic ("...") or literal ('...') string. */
export function unquoteTomlString(raw: string): string | undefined {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return cleanValue(s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return cleanValue(s.slice(1, -1));
  }
  return undefined;
}

/** Strips trailing `#` comments outside TOML single/double-quoted strings. */
export function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') inDouble = !inDouble;
    else if (!inDouble && ch === "'") inSingle = !inSingle;
    else if (!inDouble && !inSingle && ch === '#') return line.slice(0, i);
  }
  return line;
}
