/**
 * Centralized VNDR Pricing & Delivery Configuration & Helpers (SHEIN Kuwait Source).
 * Shared across server catalog, cart verification, and order APIs.
 */

export const USD_TO_IQD = 1560;
export const PROFIT_MARGIN_RATE = 0.15;
export const ROUND_STEP_IQD = 250;

export const MIN_ORDER_ITEMS = 5;
export const MIN_ORDER_SUBTOTAL_IQD = 25000;
export const STANDARD_DELIVERY_FEE_IQD = 5000;
export const FREE_DELIVERY_MIN_ITEMS = 10;
export const FREE_DELIVERY_MIN_SUBTOTAL_IQD = 75000;

export const VNDR_COUPON_CODE = 'VNDR';
export const VNDR_COUPON_DISCOUNT_IQD = 5000;
export const VNDR_COUPON_MIN_ITEMS = 10;
export const VNDR_COUPON_MIN_SUBTOTAL_IQD = 75000;

export const FREE_DELIVERY_CONFIG = {
  STANDARD_FEE_IQD: STANDARD_DELIVERY_FEE_IQD,
  MIN_ORDER_ITEMS,
  MIN_ORDER_SUBTOTAL_IQD,
  FREE_MIN_ITEMS: FREE_DELIVERY_MIN_ITEMS,
  FREE_MIN_SUBTOTAL_IQD: FREE_DELIVERY_MIN_SUBTOTAL_IQD,
} as const;

export const PRICING_CONFIG = {
  USD_TO_IQD,
  PROFIT_MARGIN_RATE,
  ROUND_STEP_IQD,
  DEFAULT_KWD_TO_USD: 3.25,
  SHEIN_REGION: {
    countryCode: 'KW',
    countryId: '117',
    countryName: 'Kuwait',
    language: 'ar',
    currency: 'USD',
    acceptLanguage: 'ar-KW,ar;q=0.9,en;q=0.8',
    siteHost: 'https://m.shein.com/ar',
  },
  PROMO_COMPARE_AT: {
    ENABLED: true,
    MIN_DISCOUNT_PERCENT: 15,
    MAX_DISCOUNT_PERCENT: 62,
    MIN_MULTIPLIER: 1.18,
    MAX_MULTIPLIER: 2.65,
    ROUND_STEP_IQD: 250,
  },
  FREE_DELIVERY: FREE_DELIVERY_CONFIG,
  VNDR_COUPON: {
    CODE: VNDR_COUPON_CODE,
    DISCOUNT_IQD: VNDR_COUPON_DISCOUNT_IQD,
    MIN_ITEMS: VNDR_COUPON_MIN_ITEMS,
    MIN_SUBTOTAL_IQD: VNDR_COUPON_MIN_SUBTOTAL_IQD,
  },
} as const;

export interface IqdPriceBreakdown {
  usdPrice: number;
  baseCostIqd: number;
  profitIqd: number;
  rawTotalIqd: number;
  finalIqd: number;
  tierId: string;
}

export interface ShippingFeeResult {
  feeIqd: number;
  isFree: boolean;
  reason: 'free_qualified' | 'standard';
  requiredItems: number;
  requiredSubtotalIqd: number;
  missingItems: number;
  missingAmountIqd: number;
  meetsMinOrder: boolean;
  minOrderMissingItems: number;
  minOrderMissingAmountIqd: number;
}

export interface VndrCouponEvaluation {
  eligible: boolean;
  discountIqd: number;
  missingItems: number;
  missingAmountIqd: number;
  reason: 'ok' | 'already_used' | 'below_threshold';
}

/**
 * Rounds an IQD amount UP to the nearest step (default 250 IQD) so every
 * displayed price ends strictly in 000 / 250 / 500 / 750.
 */
export function roundUpToIqdStep(
  rawAmountIqd: number,
  step = PRICING_CONFIG.ROUND_STEP_IQD
): number {
  const num = Number(rawAmountIqd);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const safeStep = Number.isFinite(step) && step > 0 ? step : 250;
  const normalized = Math.round(num * 1000) / 1000;
  return Math.ceil(normalized / safeStep) * safeStep;
}

/**
 * Authoritative unified order & delivery calculation for ALL accounts:
 * - Minimum order: totalCount >= 5 AND pre-discount subtotalIqd >= 25,000 IQD
 * - Free delivery (0 IQD): totalCount >= 10 AND pre-discount subtotalIqd >= 75,000 IQD
 * - Standard delivery (5,000 IQD): otherwise.
 * NOTE: `subtotalIqdRaw` MUST be pre-delivery and pre-discount (e.g. before VNDR 5,000 IQD off)
 * so applying VNDR never drops an eligible cart below the free-delivery threshold.
 */
export function computeShippingFeeDetails(
  totalCountRaw: number,
  _priorOrdersCountRaw: number,
  subtotalIqdRaw: number
): ShippingFeeResult {
  const totalCount = Math.max(0, Math.round(Number(totalCountRaw) || 0));
  const subtotalIqd = Math.max(0, Math.round(Number(subtotalIqdRaw) || 0));

  const minOrderMissingItems = Math.max(0, MIN_ORDER_ITEMS - totalCount);
  const minOrderMissingAmountIqd = Math.max(0, MIN_ORDER_SUBTOTAL_IQD - subtotalIqd);
  const meetsMinOrder = totalCount >= MIN_ORDER_ITEMS && subtotalIqd >= MIN_ORDER_SUBTOTAL_IQD;

  const missingItems = Math.max(0, FREE_DELIVERY_MIN_ITEMS - totalCount);
  const missingAmountIqd = Math.max(0, FREE_DELIVERY_MIN_SUBTOTAL_IQD - subtotalIqd);
  const isFree =
    totalCount >= FREE_DELIVERY_MIN_ITEMS && subtotalIqd >= FREE_DELIVERY_MIN_SUBTOTAL_IQD;

  return {
    feeIqd: isFree ? 0 : STANDARD_DELIVERY_FEE_IQD,
    isFree,
    reason: isFree ? 'free_qualified' : 'standard',
    requiredItems: FREE_DELIVERY_MIN_ITEMS,
    requiredSubtotalIqd: FREE_DELIVERY_MIN_SUBTOTAL_IQD,
    missingItems,
    missingAmountIqd,
    meetsMinOrder,
    minOrderMissingItems,
    minOrderMissingAmountIqd,
  };
}

export function computeShippingFeeIqd(
  totalCountRaw: number,
  priorOrdersCountRaw: number,
  subtotalIqdRaw: number
): number {
  return computeShippingFeeDetails(totalCountRaw, priorOrdersCountRaw, subtotalIqdRaw).feeIqd;
}

export function evaluateVndrCoupon(
  totalCountRaw: number,
  subtotalIqdRaw: number,
  alreadyUsed: boolean
): VndrCouponEvaluation {
  if (alreadyUsed) {
    return {
      eligible: false,
      discountIqd: 0,
      missingItems: 0,
      missingAmountIqd: 0,
      reason: 'already_used',
    };
  }
  const totalCount = Math.max(0, Math.round(Number(totalCountRaw) || 0));
  const subtotalIqd = Math.max(0, Math.round(Number(subtotalIqdRaw) || 0));
  const missingItems = Math.max(0, VNDR_COUPON_MIN_ITEMS - totalCount);
  const missingAmountIqd = Math.max(0, VNDR_COUPON_MIN_SUBTOTAL_IQD - subtotalIqd);
  if (missingItems > 0 || missingAmountIqd > 0) {
    return {
      eligible: false,
      discountIqd: 0,
      missingItems,
      missingAmountIqd,
      reason: 'below_threshold',
    };
  }
  return {
    eligible: true,
    discountIqd: VNDR_COUPON_DISCOUNT_IQD,
    missingItems: 0,
    missingAmountIqd: 0,
    reason: 'ok',
  };
}

/**
 * Deterministic 32-bit FNV-1a hash helper used to derive a stable per-product
 * promotional multiplier (never random across reloads).
 */
function hashProductKeyRatio(key: string): number {
  const input = String(key || '').trim() || 'vndr-default';
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return ((h >>> 0) % 10001) / 10000;
}

/**
 * Computes a deterministic promotional compare-at price (crossed-out price) in IQD
 * rounded UP to 250 IQD steps (ending in 000 / 250 / 500 / 750).
 * Preserves any genuine SHEIN original price when higher than the promotional anchor.
 * NEVER affects actual sale prices, cart totals, deposits, referrals, or cashback.
 */
export function calculateCompareAtPrice(
  productKeyOrGoodsId: string | number | null | undefined,
  salePriceIqd: number,
  sheinOriginalIqd?: number | null
): number | null {
  const sale = Math.round(Number(salePriceIqd) || 0);
  if (!Number.isFinite(sale) || sale <= 0) return null;

  const step = PRICING_CONFIG.PROMO_COMPARE_AT.ROUND_STEP_IQD;
  const rawRealOrig =
    sheinOriginalIqd !== null && sheinOriginalIqd !== undefined
      ? Number(sheinOriginalIqd)
      : 0;
  const validRealOrig =
    Number.isFinite(rawRealOrig) && rawRealOrig > sale
      ? roundUpToIqdStep(rawRealOrig, step)
      : 0;

  if (!PRICING_CONFIG.PROMO_COMPARE_AT.ENABLED) {
    return validRealOrig > sale ? validRealOrig : null;
  }

  const minMul = PRICING_CONFIG.PROMO_COMPARE_AT.MIN_MULTIPLIER;
  const maxMul = PRICING_CONFIG.PROMO_COMPARE_AT.MAX_MULTIPLIER;
  const minDisc = Number(PRICING_CONFIG.PROMO_COMPARE_AT.MIN_DISCOUNT_PERCENT);
  const maxDisc = Number(PRICING_CONFIG.PROMO_COMPARE_AT.MAX_DISCOUNT_PERCENT);
  const key = String(productKeyOrGoodsId ?? '').trim() || String(sale);
  const ratio = hashProductKeyRatio(key);
  let multiplier: number;
  if (
    Number.isFinite(minDisc) &&
    Number.isFinite(maxDisc) &&
    minDisc > 0 &&
    maxDisc > minDisc &&
    maxDisc < 95
  ) {
    const targetDiscountPct = minDisc + ratio * (maxDisc - minDisc);
    multiplier = 1 / (1 - targetDiscountPct / 100);
  } else {
    multiplier = minMul + ratio * Math.max(0, maxMul - minMul);
  }
  const promoOrig = roundUpToIqdStep(sale * multiplier, step);

  const finalOrig = Math.max(promoOrig, validRealOrig);
  return finalOrig > sale ? finalOrig : roundUpToIqdStep(sale * minMul, step);
}

/**
 * Converts a SHEIN currency amount to USD. Uses live KWD reverse rate if provided,
 * otherwise defaults to PRICING_CONFIG.DEFAULT_KWD_TO_USD.
 */
export function convertCurrencyAmountToUsd(
  amount: number,
  currencyCode?: string,
  kwdToUsdRate: number = PRICING_CONFIG.DEFAULT_KWD_TO_USD
): number {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const cur = String(currencyCode || '').trim().toUpperCase();
  if (cur === 'KWD' || cur === 'KD' || cur === 'د.ك') {
    const rate =
      Number.isFinite(kwdToUsdRate) && kwdToUsdRate > 0
        ? kwdToUsdRate
        : PRICING_CONFIG.DEFAULT_KWD_TO_USD;
    return Math.round(num * rate * 100) / 100;
  }
  return Math.round(num * 100) / 100;
}

/**
 * Flat 15% profit margin pricing formula:
 * 1. baseCostIqd = usdPrice * USD_TO_IQD (1560)
 * 2. rawSellingPrice = baseCostIqd * (1 + PROFIT_MARGIN_RATE) (1.15)
 * 3. finalIqd = Math.ceil(rawSellingPrice / 250) * 250
 */
export function calculateIqdBreakdown(usdPrice: number): IqdPriceBreakdown {
  const usd = Number(usdPrice);
  if (!Number.isFinite(usd) || usd <= 0) {
    return {
      usdPrice: 0,
      baseCostIqd: 0,
      profitIqd: 0,
      rawTotalIqd: 0,
      finalIqd: 0,
      tierId: 'none',
    };
  }

  const baseCostIqd = usd * PRICING_CONFIG.USD_TO_IQD;
  const rawTotalIqd = baseCostIqd * (1 + PRICING_CONFIG.PROFIT_MARGIN_RATE);
  const profitIqd = rawTotalIqd - baseCostIqd;
  const finalIqd = roundUpToIqdStep(rawTotalIqd, PRICING_CONFIG.ROUND_STEP_IQD);

  return {
    usdPrice: usd,
    baseCostIqd,
    profitIqd,
    rawTotalIqd,
    finalIqd,
    tierId: 'flat_15_percent',
  };
}

export function calculateIqdPrice(usdPrice: number): number {
  return calculateIqdBreakdown(usdPrice).finalIqd;
}

export function calculateOriginalIqdPrice(
  originalUsdPrice: number | null | undefined,
  salePriceIqd?: number
): number | null {
  if (originalUsdPrice === null || originalUsdPrice === undefined) return null;
  const origUsd = Number(originalUsdPrice);
  if (!Number.isFinite(origUsd) || origUsd <= 0) return null;
  const origIqd = calculateIqdPrice(origUsd);
  if (origIqd <= 0) return null;
  if (typeof salePriceIqd === 'number' && salePriceIqd > 0 && origIqd <= salePriceIqd) {
    return null;
  }
  return origIqd;
}

export function calculateDiscountInfo(
  saleUsdPrice: number,
  originalUsdPrice: number | null | undefined,
  productKeyOrGoodsId?: string | number | null
): {
  priceIqd: number;
  originalPriceIqd: number | null;
  savingsIqd: number;
  discountPercent: number;
} {
  const priceIqd = calculateIqdPrice(saleUsdPrice);
  const sheinOrigIqd =
    priceIqd > 0 &&
    originalUsdPrice !== null &&
    originalUsdPrice !== undefined &&
    Number(originalUsdPrice) > Number(saleUsdPrice) + 0.005
      ? calculateOriginalIqdPrice(originalUsdPrice, priceIqd)
      : null;

  const originalPriceIqd = calculateCompareAtPrice(
    productKeyOrGoodsId ?? String(priceIqd),
    priceIqd,
    sheinOrigIqd
  );

  if (!originalPriceIqd || originalPriceIqd <= priceIqd || priceIqd <= 0) {
    return {
      priceIqd,
      originalPriceIqd: null,
      savingsIqd: 0,
      discountPercent: 0,
    };
  }

  const savingsIqd = originalPriceIqd - priceIqd;
  const discountPercent = Math.max(
    1,
    Math.round((savingsIqd / originalPriceIqd) * 100)
  );
  return {
    priceIqd,
    originalPriceIqd,
    savingsIqd,
    discountPercent,
  };
}
