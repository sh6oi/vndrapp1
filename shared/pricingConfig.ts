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
  originalUsdPrice: number | null | undefined
): {
  priceIqd: number;
  originalPriceIqd: number | null;
  savingsIqd: number;
  discountPercent: number;
} {
  const priceIqd = calculateIqdPrice(saleUsdPrice);
  const originalPriceIqd =
    priceIqd > 0 &&
    originalUsdPrice !== null &&
    originalUsdPrice !== undefined &&
    Number(originalUsdPrice) > Number(saleUsdPrice) + 0.005
      ? calculateOriginalIqdPrice(originalUsdPrice, priceIqd)
      : null;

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
