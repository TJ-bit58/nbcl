// @ts-check
import { createEventBus } from './bus.mjs';

/** @returns {import('./public-api.d.ts').EventBus} */
export function createPublicBus() {
  return createEventBus();
}
