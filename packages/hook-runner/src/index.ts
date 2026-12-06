import { fileURLToPath } from 'node:url';

export const HOOK_BUNDLE_PATH = fileURLToPath(new URL('./nbcl-hook.mjs', import.meta.url));
