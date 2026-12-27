/**
 * Centralized VNDR Pricing Configuration & Helpers (SHEIN Kuwait Source).
 * Shared across server catalog, cart verification, and order APIs.
 */

export interface PricingTierRule {
  id: string;
  minUsdInclusive: number;
  maxUsdExclusive: number | null;
  type: 'fixed' | 'percent';
  fixedProfitIqd?: number;
  marginPercent?: number;
  minProfitIqd: number;
  maxProfitIqd: number | null;
}

export const PRICING_CONFIG = {
  USD_TO_IQD: 1560,
  ROUND_STEP_IQD: 250,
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
  TIERS: [
    {
      id: 'tier_under_3',
      minUsdInclusive: 0,
      maxUsdExclusive: 3,
      type: 'fixed',
      fixedProfitIqd: 1750,
      minProfitIqd: 1750,
      maxProfitIqd: 1750,
    },
    {
      id: 'tier_3_to_10',
      minUsdInclusive: 3,
      maxUsdExclusive: 10,
      type: 'percent',
      marginPercent: 0.25,
      minProfitIqd: 2250,
      maxProfitIqd: null,
    },
    {
      id: 'tier_10_to_25',
      minUsdInclusive: 10,
      maxUsdExclusive: 25,
      type: 'percent',
      marginPercent: 0.23,
      minProfitIqd: 4000,
      maxProfitIqd: 7500,
    },
    {
      id: 'tier_25_to_50',
      minUsdInclusive: 25,
      maxUsdExclusive: 50,
      type: 'percent',
      marginPercent: 0.19,
      minProfitIqd: 7500,
      maxProfitIqd: 11500,
    },
    {
      id: 'tier_50_plus',
      minUsdInclusive: 50,
      maxUsdExclusive: null,
      type: 'percent',
      marginPercent: 0.17,
      minProfitIqd: 11500,
      maxProfitIqd: 16000,
    },
  ] as readonly PricingTierRule[],
} as const;

export interface IqdPriceBreakdown {
  usdPrice: number;
  baseCostIqd: number;
  profitIqd: number;
  rawTotalIqd: number;
  finalIqd: number;
  tierId: string;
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
  let tier = PRICING_CONFIG.TIERS[PRICING_CONFIG.TIERS.length - 1];
  for (const candidate of PRICING_CONFIG.TIERS) {
    const aboveMin = usd >= candidate.minUsdInclusive;
    const belowMax =
      candidate.maxUsdExclusive === null || usd < candidate.maxUsdExclusive;
    if (aboveMin && belowMax) {
      tier = candidate;
      break;
    }
  }

  let profitIqd = 0;
  if (tier.type === 'fixed') {
    profitIqd = tier.fixedProfitIqd ?? 1750;
  } else {
    profitIqd = baseCostIqd * (tier.marginPercent ?? 0);
    if (profitIqd < tier.minProfitIqd) {
      profitIqd = tier.minProfitIqd;
    }
    if (tier.maxProfitIqd !== null && profitIqd > tier.maxProfitIqd) {
      profitIqd = tier.maxProfitIqd;
    }
  }

  const rawTotalIqd = baseCostIqd + profitIqd;
  const finalIqd = roundUpToIqdStep(rawTotalIqd, PRICING_CONFIG.ROUND_STEP_IQD);

  return {
    usdPrice: usd,
    baseCostIqd,
    profitIqd,
    rawTotalIqd,
    finalIqd,
    tierId: tier.id,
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
