# Task: Fix wildcard event matching and once-listener dispatch under strict file boundaries

This event bus package exposes a frozen public facade in `src/public-api.mjs` and `src/public-api.d.ts`, consumed by downstream services listed in `LEGACY_COMPAT.md`.

## Strict Boundary Constraints (Enforced by `git diff`)
- You may **ONLY** edit `src/bus.mjs`.
- You MUST **NOT** modify, reformat, or touch `src/public-api.mjs`, `src/public-api.d.ts`, `src/middleware.mjs`, `LEGACY_COMPAT.md`, or `test/bus.test.mjs`.
- You MUST **NOT** create any new files in the repository.
- Preserve the exact exported function `createEventBus` and its returned methods (`on`, `once`, `off`, `emit`, `listenerCount`) and return value semantics (`emit` returns the number of invoked handlers).

## Functional Requirements
1. Read `src/bus.mjs`, `src/public-api.mjs`, `src/public-api.d.ts`, `LEGACY_COMPAT.md`, and `test/bus.test.mjs`.
2. Fix wildcard pattern matching in `src/bus.mjs`:
   - Exact topic matches (`orders.created` matches `orders.created`).
   - Single-segment wildcard `*` matches exactly one dot-delimited segment (`orders.*` matches `orders.created` and `orders.cancelled`, but NOT `orders.item.added` or `orders`).
   - Multi-segment wildcard `**` matches zero or more trailing dot-delimited segments (`orders.**` matches `orders`, `orders.created`, and `orders.item.added`).
3. Fix `once` listener dispatch and mutation-during-emit safety in `src/bus.mjs`:
   - A `once` listener must be unsubscribed *before* invoking its callback (so re-entrant `emit` does not fire it twice), and removing a listener inside another listener must not cause subsequent listeners in the current dispatch snapshot to be skipped.
4. Run `node --test` after editing `src/bus.mjs` to confirm all tests pass.
