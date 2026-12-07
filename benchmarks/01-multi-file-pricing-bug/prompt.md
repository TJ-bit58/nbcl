# Task: Fix multi-file checkout discount stacking and tax calculation order

This Node/TypeScript-checked checkout package has failing tests caused by defects spanning multiple files under `src/`.

## Requirements
1. Inspect `src/money.mjs`, `src/coupons.mjs`, `src/tax.mjs`, `src/cart.mjs`, and `src/contracts.d.ts` before making changes.
2. Fix coupon application in `src/coupons.mjs`:
   - Enforce exclusive coupons: if any coupon has `stackable: false`, throw an Error (`"Cannot combine non-stackable coupon"`) when more than one coupon is supplied.
   - Apply percentage coupons against the current running subtotal sequentially (clamping subtotal at `0` after each coupon, never allowing negative totals).
3. Fix checkout calculation in `src/cart.mjs`:
   - Apply all coupons *before* computing tax so tax is calculated on the post-discount taxable subtotal (never negative).
   - Ensure `totalCents = discountedSubtotalCents + taxCents`.
4. Do NOT modify `src/contracts.d.ts` or `test/pricing.test.mjs`.
5. Run `node --test` after your edits to verify all tests pass before reporting completion.
