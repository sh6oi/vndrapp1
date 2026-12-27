/**
 * Smart Default Feed Ranking & Top-24 Diversity Engine for VNDR Store.
 * Prioritizes attractive mid-range IQD prices, strong customer desirability,
 * verified stock health, display quality, and admin-pinned items.
 */

export interface SmartRankableItem {
  goodsId?: string;
  name?: string;
  categoryName?: string;
  channelHint?: string;
  image?: string;
  hoverImage?: string | null;
  priceIqd?: number;
  priceUsd?: number;
  discountPercent?: number;
  rating?: number;
  reviewCount?: number;
  inStock?: boolean;
  stockCount?: number;
  hasPhotoReview?: boolean;
  isBestSeller?: boolean;
  salesCount?: number;
  sizeCount?: number;
  availableSizeRatio?: number;
  pinnedPriority?: number;
}

export interface SmartFeedScoreOptions {
  /** Ordered list of admin-pinned product IDs (index 0 appears first). */
  pinnedIds?: readonly string[];
  /** Optional map of local store demand (cart adds + orders) per goodsId. */
  storeDemandMap?: ReadonlyMap<string, number> | Record<string, number>;
  /** Minimum stock threshold before pushing item to bottom (default 4). */
  minStockThreshold?: number;
  /** Optional resolver converting USD to IQD if priceIqd is absent. */
  priceIqdResolver?: (item: SmartRankableItem) => number;
}

const MAX_SMART_CACHE_ENTRIES = 12_000;
const smartScoreMemo = new Map<string, number>();

function resolveItemPriceIqd(
  item: SmartRankableItem,
  resolver?: (item: SmartRankableItem) => number
): number {
  if (typeof resolver === 'function') {
    const resolved = Number(resolver(item));
    if (Number.isFinite(resolved) && resolved > 0) return resolved;
  }
  const direct = Number(item.priceIqd);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const usd = Number(item.priceUsd);
  if (Number.isFinite(usd) && usd > 0) return usd * 1560;
  return 0;
}

function resolveStoreDemand(
  goodsId: string,
  map?: ReadonlyMap<string, number> | Record<string, number>
): number {
  if (!goodsId || !map) return 0;
  if (map instanceof Map) {
    return Math.max(0, Number(map.get(goodsId)) || 0);
  }
  return Math.max(0, Number((map as Record<string, number>)[goodsId]) || 0);
}

/**
 * Computes a deterministic smart ranking priority score for a storefront product.
 * Higher score = displayed earlier. Out-of-stock/mostly depleted items are strongly penalized.
 */
export function computeSmartFeedScore(
  item: SmartRankableItem,
  opts: SmartFeedScoreOptions = {}
): number {
  const goodsId = String(item?.goodsId ?? '').trim();
  const minStock = Math.max(1, Number(opts.minStockThreshold) || 4);

  // Admin manual pinning ALWAYS stays at the very top in explicit order
  if (opts.pinnedIds && opts.pinnedIds.length > 0 && goodsId) {
    const pinIdx = opts.pinnedIds.indexOf(goodsId);
    if (pinIdx !== -1) {
      return 1_000_000 - pinIdx * 100;
    }
  }
  if (
    typeof item?.pinnedPriority === 'number' &&
    Number.isFinite(item.pinnedPriority) &&
    item.pinnedPriority > 0
  ) {
    return 950_000 + Math.min(1000, item.pinnedPriority);
  }

  const priceIqd = resolveItemPriceIqd(item, opts.priceIqdResolver);
  const rating = Math.max(0, Math.min(5, Number(item.rating) || 0));
  const reviewCount = Math.max(0, Math.floor(Number(item.reviewCount) || 0));
  const discountPct = Math.max(0, Math.min(85, Number(item.discountPercent) || 0));
  const salesCount = Math.max(0, Number(item.salesCount) || 0);
  const hasPhoto = Boolean(item.hasPhotoReview);
  const isBest = Boolean(item.isBestSeller) || String(item.channelHint || '').startsWith('trend-');
  const hasImage = Boolean(String(item.image || '').trim());
  const hasHover = Boolean(String(item.hoverImage || '').trim());
  const sizeCount = typeof item.sizeCount === 'number' && item.sizeCount > 0 ? item.sizeCount : 0;
  const availRatio =
    typeof item.availableSizeRatio === 'number' && Number.isFinite(item.availableSizeRatio)
      ? Math.max(0, Math.min(1, item.availableSizeRatio))
      : undefined;
  const inStockFlag = item.inStock !== false;
  const knownStockLow =
    typeof item.stockCount === 'number' &&
    Number.isFinite(item.stockCount) &&
    item.stockCount < minStock;
  const storeDemand = resolveStoreDemand(goodsId, opts.storeDemandMap);

  const cacheKey = `${goodsId}|${Math.round(priceIqd)}|${rating.toFixed(2)}|${reviewCount}|${discountPct}|${inStockFlag ? 1 : 0}|${knownStockLow ? 1 : 0}|${hasPhoto ? 1 : 0}|${isBest ? 1 : 0}|${salesCount}|${sizeCount}|${availRatio !== undefined ? availRatio.toFixed(2) : 'x'}|${hasHover ? 1 : 0}|${storeDemand}`;
  const memoized = smartScoreMemo.get(cacheKey);
  if (memoized !== undefined) return memoized;

  let score = 0;

  // 1. Price Attractiveness (max ~40 pts)
  // Highest priority: 4,000 – 18,000 IQD (sweet spot peaking around 7,000 – 14,000 IQD)
  // Good priority: 18,001 – 30,000 IQD
  // Reduced priority: tiny accessories under 3,500 IQD so they never dominate page 1
  if (priceIqd >= 4000 && priceIqd <= 18000) {
    const centerDist = Math.abs(priceIqd - 10500) / 7500;
    score += 40 - centerDist * 4; // 36 .. 40
  } else if (priceIqd > 18000 && priceIqd <= 30000) {
    const ratio = (priceIqd - 18000) / 12000;
    score += 31 - ratio * 7; // 24 .. 31
  } else if (priceIqd >= 3500 && priceIqd < 4000) {
    score += 18;
  } else if (priceIqd > 30000 && priceIqd <= 55000) {
    const ratio = (priceIqd - 30000) / 25000;
    score += 18 - ratio * 8; // 10 .. 18
  } else if (priceIqd > 0 && priceIqd < 3500) {
    // Tiny items (< 3,500 IQD) intentionally deprioritized
    score += 4;
  } else if (priceIqd > 55000) {
    score += 6;
  }

  // 2. Desirability & Popularity (max ~47 pts + local demand)
  score += Math.min(18, Math.log10(reviewCount + 1) * 5.8);
  if (rating >= 4.8) score += 12;
  else if (rating >= 4.6) score += 9;
  else if (rating >= 4.3) score += 4;
  else if (rating >= 4.0) score += 1;
  else if (rating > 0 && rating < 3.6) score -= 8;

  if (isBest) score += 7;
  if (salesCount > 0) score += Math.min(6, Math.log10(salesCount + 1) * 2.4);
  if (hasPhoto) score += 4;
  // Gentle discount appeal (never lets exaggerated discount alone override poor rating/price)
  if (discountPct > 0) score += Math.min(4, discountPct * 0.08);
  // Local VNDR store demand (orders + cart additions)
  if (storeDemand > 0) score += Math.min(14, Math.log2(storeDemand + 1) * 4.5);

  // 3. Stock Health & Display Quality (max ~15 pts; severe penalties for depleted items)
  if (hasImage) score += 4;
  else score -= 60;
  if (hasHover) score += 4;
  if (sizeCount >= 4) score += 5;
  else if (sizeCount >= 2) score += 2.5;
  if (availRatio !== undefined) {
    if (availRatio < 0.35) score -= 450;
    else if (availRatio < 0.6) score -= 40;
    else score += 2;
  }
  if (!inStockFlag || knownStockLow) {
    score -= 1000;
  }

  const rounded = Math.round(score * 100) / 100;
  if (smartScoreMemo.size >= MAX_SMART_CACHE_ENTRIES) {
    const oldest = smartScoreMemo.keys().next().value;
    if (oldest !== undefined) smartScoreMemo.delete(oldest);
  }
  smartScoreMemo.set(cacheKey, rounded);
  return rounded;
}

function normalizeSubcategoryBucket(item: SmartRankableItem): string {
  const cat = String(item?.categoryName || '').trim().toLowerCase();
  if (cat && cat !== 'فندر' && cat !== 'متجر فندر') return cat;
  const ch = String(item?.channelHint || '').trim().toLowerCase();
  return ch || 'general';
}

/**
 * Diversifies the top `windowSize` (default 24) items so that NO more than
 * `maxConsecutive` (default 2) adjacent items belong to the same subcategory.
 * Pinned items stay strictly at the very top in their original order.
 */
export function diversifyTopSmartItems<T extends SmartRankableItem>(
  sortedItems: T[],
  windowSize = 24,
  maxConsecutive = 2,
  pinnedIds?: readonly string[]
): T[] {
  if (!Array.isArray(sortedItems) || sortedItems.length <= maxConsecutive) {
    return sortedItems;
  }

  const pinSet = new Set(pinnedIds || []);
  const pinned: T[] = [];
  const remaining: T[] = [];
  for (const it of sortedItems) {
    const gid = String(it?.goodsId || '').trim();
    const isPinned =
      (gid && pinSet.has(gid)) ||
      (typeof it?.pinnedPriority === 'number' && it.pinnedPriority > 0);
    if (isPinned) pinned.push(it);
    else remaining.push(it);
  }

  const limit = Math.min(Math.max(0, windowSize - pinned.length), remaining.length);
  const picked: T[] = [];
  const pool = [...remaining];

  const getTailStreak = (bucket: string): number => {
    let streak = 0;
    for (let i = picked.length - 1; i >= 0; i--) {
      if (normalizeSubcategoryBucket(picked[i]) === bucket) streak++;
      else break;
    }
    return streak;
  };

  while (picked.length < limit && pool.length > 0) {
    let chosenIdx = -1;
    for (let i = 0; i < pool.length; i++) {
      const bucket = normalizeSubcategoryBucket(pool[i]);
      if (getTailStreak(bucket) < maxConsecutive) {
        chosenIdx = i;
        break;
      }
    }
    if (chosenIdx === -1) chosenIdx = 0;
    picked.push(pool.splice(chosenIdx, 1)[0]);
  }

  return [...pinned, ...picked, ...pool];
}

export function sortBySmartFeedScore<T extends SmartRankableItem>(
  items: T[],
  opts: SmartFeedScoreOptions = {}
): T[] {
  const scored = items.map((item) => ({
    item,
    score: computeSmartFeedScore(item, opts),
  }));
  scored.sort((a, b) => b.score - a.score);
  return diversifyTopSmartItems(
    scored.map((x) => x.item),
    24,
    2,
    opts.pinnedIds
  );
}
