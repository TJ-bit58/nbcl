// @ts-check
import { deepMerge } from './merge.mjs';
import { parseEnvText } from './parser.mjs';

/**
 * Loads layered configuration applying defaults < user < project < env overrides.
 * @param {{ defaults: Record<string, unknown>; user?: Record<string, unknown>; project?: Record<string, unknown>; envText?: string }} input
 * @returns {Record<string, unknown>}
 */
export function loadConfig(input) {
  const envMap = input.envText ? parseEnvText(input.envText) : {};
  /** @type {Record<string, unknown>} */
  const envLayer = {};

  if ('SERVER_HOST' in envMap) {
    envLayer.server = { .../** @type {Record<string, unknown>} */ (envLayer.server ?? {}), host: envMap.SERVER_HOST };
  }
  if ('SERVER_PORT' in envMap && envMap.SERVER_PORT !== '') {
    envLayer.server = { .../** @type {Record<string, unknown>} */ (envLayer.server ?? {}), port: Number(envMap.SERVER_PORT) };
  }
  if ('SERVER_PREFIX' in envMap) {
    envLayer.server = { .../** @type {Record<string, unknown>} */ (envLayer.server ?? {}), prefix: envMap.SERVER_PREFIX };
  }
  if ('APP_TAG' in envMap) {
    envLayer.tag = envMap.APP_TAG;
  }

  return deepMerge(input.defaults, input.user ?? {}, input.project ?? {}, envLayer);
}
