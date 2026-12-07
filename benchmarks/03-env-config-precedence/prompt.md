# Task: Fix layered configuration parser and deep merge precedence

This Node configuration loader reads `.env`-style overrides and merges layered config objects (`defaults < user < project < env`).

## Requirements
1. Inspect `src/parser.mjs`, `src/merge.mjs`, `src/loader.mjs`, `src/schema.d.ts`, and `test/config.test.mjs`.
2. Fix `parseEnvText(text)` in `src/parser.mjs`:
   - Preserve `#` characters inside single-quoted or double-quoted values (only strip `#` comments when outside quotes).
   - Preserve explicit empty string values (`KEY=""` or `KEY=`) as `""` rather than omitting the key.
3. Fix `deepMerge(...layers)` in `src/merge.mjs`:
   - Recursively merge plain objects without mutating inputs, preserving sibling keys from earlier layers.
   - Replace arrays wholesale (do not merge arrays element-by-element).
   - Ignore `undefined` property values in higher layers so unset keys do not erase lower-layer values, while honoring explicit `""`, `false`, `0`, or `null`.
4. Do NOT modify `src/schema.d.ts` or `test/config.test.mjs`.
5. Run `node --test` after your changes to confirm all tests pass.
