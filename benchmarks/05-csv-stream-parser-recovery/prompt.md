# Task: Fix RFC-4180 CSV tokenizer and row-count validation

This CSV parser currently splits naively on newlines and commas, breaking on real RFC-4180 data in `fixtures/sample.csv`.

## Requirements
1. Run `node --test` and inspect `src/tokenizer.mjs`, `src/csv.mjs`, `fixtures/sample.csv`, and `test/csv.test.mjs`.
2. Fix `tokenizeCsv(text)` in `src/tokenizer.mjs`:
   - Handle quoted fields containing commas (`,`), escaped double quotes (`""` → `"`), and embedded newlines (`\n` or `\r\n`, normalized to `\n` inside quoted fields).
   - Handle both `\r\n` and `\n` row endings cleanly, ignoring a single trailing empty line at EOF.
   - Throw an Error matching `/unterminated quote/i` if a quoted field is never closed before EOF.
3. Fix `parseCsvRecords(text)` in `src/csv.mjs`:
   - Use the first row as header keys and return an array of objects mapping each header to its cell string.
   - If any data row has a different column count than the header row, throw an Error mentioning the 1-based row number (e.g., `Row 3: expected 3 columns, got 2`).
4. Do NOT modify `fixtures/sample.csv` or `test/csv.test.mjs`.
5. Run `node --test` to confirm all tests pass after each fix.
