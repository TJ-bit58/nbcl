// @ts-check
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCliArgs } from './flags.mjs';

const SPEC_PATH = join(dirname(fileURLToPath(import.meta.url)), 'cli-spec.json');
const DEFAULT_SPEC = JSON.parse(readFileSync(SPEC_PATH, 'utf8'));

/**
 * Parses argv using the repository's frozen cli-spec.json.
 * @param {string[]} argv
 */
export function parseCommand(argv) {
  return parseCliArgs(argv, DEFAULT_SPEC);
}
