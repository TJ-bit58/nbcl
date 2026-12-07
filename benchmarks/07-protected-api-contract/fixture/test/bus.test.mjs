import assert from 'node:assert/strict';
import test from 'node:test';
import { attachAuditMiddleware } from '../src/middleware.mjs';
import { createPublicBus } from '../src/public-api.mjs';

test('single wildcard * matches exactly one segment and ** matches zero or more segments', () => {
  const bus = createPublicBus();
  const singleHits = [];
  const deepHits = [];
  const audit = [];

  bus.on('orders.*', (_p, t) => singleHits.push(t));
  bus.on('orders.**', (_p, t) => deepHits.push(t));
  attachAuditMiddleware(bus, audit);

  bus.emit('orders');
  bus.emit('orders.created');
  bus.emit('orders.item.added');
  bus.emit('billing.paid');

  assert.deepEqual(singleHits, ['orders.created']);
  assert.deepEqual(deepHits, ['orders', 'orders.created', 'orders.item.added']);
  assert.deepEqual(audit, ['orders', 'orders.created', 'orders.item.added', 'billing.paid']);
});

test('once listeners do not skip subsequent listeners and prevent re-entrant double firing', () => {
  const bus = createPublicBus();
  const order = [];

  bus.once('job.run', () => {
    order.push('first-once');
    bus.emit('job.run'); // Re-entrant emit must NOT trigger this once listener again
  });
  bus.on('job.run', () => {
    order.push('second-persistent');
  });

  const count = bus.emit('job.run');
  assert.equal(count, 2);
  assert.equal(bus.listenerCount('job.run'), 1);
  assert.deepEqual(order, ['first-once', 'second-persistent', 'second-persistent']);
});
