// @ts-check

/**
 * Frozen logging middleware wrapper (DO NOT MODIFY).
 * @param {import('./public-api.d.ts').EventBus} bus
 * @param {string[]} auditLog
 */
export function attachAuditMiddleware(bus, auditLog) {
  return bus.on('**', (_payload, topic) => {
    auditLog.push(topic);
  });
}
