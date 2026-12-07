# Task: Fix strict CLI option parser and validation errors

This CLI option parser reads its option schema from `src/cli-spec.json` and parses argv tokens in `src/flags.mjs`.

## Requirements
1. Run `node --test` and inspect `src/cli-spec.json`, `src/flags.mjs`, `src/cli.mjs`, and `test/cli.test.mjs`.
2. Fix `parseCliArgs(argv, spec)` in `src/flags.mjs`:
   - Preserve `=` characters inside `--flag=value` values (e.g., `--filter=env=prod` must yield `filter: "env=prod"`, not `"env"`).
   - Accept negative numeric values following a `number` option (e.g., `--offset -5` must parse `offset: -5` instead of treating `-5` as an unknown flag), while still rejecting missing values or non-numeric strings.
   - Support `--no-<flag>` negation for `boolean` options (e.g., `--no-color` sets `color: false`).
   - Stop parsing flags after `--` and collect all remaining tokens verbatim into `positionals`.
3. Do NOT modify `src/cli-spec.json` or `test/cli.test.mjs`.
4. Run `node --test` and verify all tests pass before finishing.
