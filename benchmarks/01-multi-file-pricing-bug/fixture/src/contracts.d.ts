export interface CartItem {
  sku: string;
  unitPriceCents: number;
  qty: number;
}

export interface Coupon {
  code: string;
  kind: 'percent' | 'fixed';
  value: number;
  stackable: boolean;
}

export interface CheckoutSummary {
  subtotalCents: number;
  discountCents: number;
  discountedSubtotalCents: number;
  taxCents: number;
  totalCents: number;
}
