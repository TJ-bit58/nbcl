// @ts-check

/**
 * Normalizes a workspace-relative path to POSIX format and rejects traversal/absolute paths.
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizeRelativePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('Invalid path: empty');
  }
  // Bug: only replaces first backslash, strips spaces, and does not check traversal or drive letters
  return rawPath.replace('\\', '/').replace(/\s+/g, '');
}
