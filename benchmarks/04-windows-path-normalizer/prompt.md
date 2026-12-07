# Task: Fix Windows/POSIX path normalization and manifest resolution

This workspace resolves relative asset paths listed in JSON manifests (including paths with spaces and Windows `\\` separators) while blocking directory traversal outside the workspace root.

## Requirements
1. Run `node --test` to inspect the current failures and read `src/path-utils.mjs`, `src/manifest.mjs`, and `fixtures/nested dir/app config.json` (note the space in the directory and file name).
2. Fix `normalizeRelativePath(rawPath)` in `src/path-utils.mjs`:
   - Convert all backslashes (`\\`) to forward slashes (`/`), collapse duplicate slashes, and strip leading `./`.
   - Reject absolute paths (POSIX `/...` or Windows drive paths like `C:/...` or `C:\\...`) and any path that escapes root via `..` by throwing an Error matching `/outside workspace|invalid path/i`.
   - Preserve spaces inside path segments verbatim.
3. Fix `resolveManifestEntries(rootDir, manifestRelPath)` in `src/manifest.mjs`:
   - Normalize the manifest path and every entry path using `normalizeRelativePath`.
   - Ensure resolved entries stay strictly inside `rootDir`, and return `{ name, relativePath, exists }` sorted by `relativePath`.
4. Do NOT modify `fixtures/nested dir/app config.json` or `test/manifest.test.mjs`.
5. Run `node --test` and confirm every test passes before finishing.
