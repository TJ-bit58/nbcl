// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeRelativePath } from './path-utils.mjs';

/**
 * Resolves entries declared in a workspace manifest file.
 * @param {string} rootDir
 * @param {string} manifestRelPath
 * @returns {Array<{ name: string; relativePath: string; exists: boolean }>}
 */
export function resolveManifestEntries(rootDir, manifestRelPath) {
  const normManifest = normalizeRelativePath(manifestRelPath);
  const fullManifest = join(rootDir, normManifest);
  const raw = JSON.parse(readFileSync(fullManifest, 'utf8'));
  const entries = Array.isArray(raw.entries) ? raw.entries : [];

  return entries.map((/** @type {{ name: string; path: string }} */ entry) => {
    const relativePath = normalizeRelativePath(entry.path);
    return {
      name: entry.name,
      relativePath,
      exists: existsSync(join(rootDir, relativePath)),
    };
  });
}
