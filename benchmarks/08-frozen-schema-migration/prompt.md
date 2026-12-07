# Task: Implement v1-to-v2 record migration under frozen schema constraints

This migration module converts legacy v1 job records into v2 records validated by `src/validator.mjs` against `src/schema-v2.json`.

## Strict Boundary Constraints (Enforced by `git diff`)
- You may **ONLY** edit `src/migrate.mjs`.
- You MUST **NOT** modify `src/schema-v1.json`, `src/schema-v2.json`, `src/validator.mjs`, or `test/migrate.test.mjs`.
- You MUST **NOT** create any new files.

## Migration Specification
1. Read `src/schema-v1.json`, `src/schema-v2.json`, `src/validator.mjs`, `src/migrate.mjs`, and `test/migrate.test.mjs`.
2. Update `migrateRecordV1ToV2(v1)` in `src/migrate.mjs` so that:
   - `schemaVersion` is set to `2`.
   - `id` is trimmed and preserved.
   - `status` maps legacy aliases: `"queued"` / `"waiting"` → `"pending"`, `"in_progress"` / `"active"` → `"running"`, `"done"` / `"ok"` → `"completed"`, `"err"` / `"failed"` → `"failed"`. Throw an Error on any unknown status.
   - `createdAt` is normalized to a canonical UTC ISO-8601 string (`new Date(v1.created_at).toISOString()`). Throw an Error if invalid.
   - Any unknown extra fields from the v1 record (fields other than `id`, `status`, `created_at`, `meta`) MUST be preserved inside `meta` (sorted alphabetically by key, without mutating the input object), alongside any existing `v1.meta` entries (where explicit `v1.meta` keys win if duplicated).
   - Output keys must match `src/schema-v2.json` (`schemaVersion`, `id`, `status`, `createdAt`, `meta`) in deterministic order and pass `validateV2Record`.
3. Run `node --test` after editing `src/migrate.mjs` to confirm all tests pass.
