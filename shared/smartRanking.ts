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

/* ============================================================================
 * Cheap & Diverse Category Ranking Engine (`sortCategoryCheapAndDiverse`)
 * ============================================================================ */

export interface CheapDiverseRankableItem extends SmartRankableItem {
  catId?: string | number;
  subCategory?: string;
  productType?: string;
  confirmedOutOfStock?: boolean;
  maxPriceIqd?: number;
}

export interface CheapDiverseSortOptions {
  /** Current category / channel id (e.g. 'beauty', 'home_decor', 'electronics'). */
  channelHint?: string;
  /** Ordered list of admin-pinned product IDs (appear first before interleaving). */
  pinnedIds?: readonly string[];
  /** Optional IQD price resolver (defaults to item.priceIqd or usd * 1560 rounded to 250). */
  priceIqdResolver?: (item: CheapDiverseRankableItem) => number;
  /** Desired minimum spacing between cards from the same bucket/title-stem (default 5). */
  minGap?: number;
}

function normalizeArEnText(raw: unknown): string {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // strip tashkeel & tatweel
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const GENERIC_CATEGORY_LABELS = new Set([
  '',
  'فندر',
  'متجر فندر',
  'vndr',
  'general',
  'all',
  'الكل',
  'اخرى',
  'أخرى',
  'other',
]);

// Tiny single-purpose accessories / protectors / refills / spare parts grouped together
// so they never occupy more than 1 slot per round-robin cycle.
const TINY_PARTS_RE =
  /(حمايه الكابلات|واقي كابل|واقيات كابل|واقي شاشه|واقيات شاشه|فيلم حمايه شاشه|تخزين الكابلات|لفاف سلك|منظم اسلاك|غطاء منفذ|اغطيه منفذ|سداده غبار|سدادات غبار|قطع غيار|غيارات|راس بديل|رؤوس بديله|ملصق|ملصقات|ستيكر|ستيكرات|زجاجه رش|زجاجات الرش|عبوه فارغه|زجاجه فارغه|علبه فارغه|اعواد قطن|عود خشبي مغطي بالقطن|cable protector|cable organizer|cable clip|screen protector|dust plug|spare part|replacement head|replacement tip|refill|sticker|decal|empty bottle|spray bottle|travel bottle)/i;

type BucketRule = { bucket: string; re: RegExp };

const CHANNEL_BUCKET_RULES: Record<string, BucketRule[]> = {
  beauty: [
    { bucket: 'brushes', re: /(فرش|فراش|فرشاه|براش|brush|brushes|applicator)/i },
    { bucket: 'sponges_puffs', re: /(اسفنج|اسفنجه|باف|بيوتي بلندر|سفنجه|sponge|puff|blender)/i },
    { bucket: 'lips', re: /(شفاه|روج|غلوس|قلوس|مرطب شفا|تنت|ملمع شفا|محدد شفا|ليب|lip\s*gloss|lipstick|lip\s*balm|lip\s*liner|lip\s*oil|lip\s*tint|\blip\b)/i },
    { bucket: 'lashes', re: /(رموش|رمش|غراء رموش|مكبس رموش|lash|lashes|eyelash)/i },
    { bucket: 'eyes', re: /(ظلال|اي شادو|ايشادو|ماسكارا|مسكره|ايلاينر|كحل|حواجب|قلم حواجب|عيون|عين|eyeshadow|mascara|eyeliner|brow|eyebrow|kajal|eye\s*palette)/i },
    { bucket: 'face_palettes', re: /(بلاشر|احمر خدود|هايلايتر|كونتور|برونزر|بودره|فاونديشن|اساس|كونسيلر|برايمر|مثبت مكياج|باليت|blush|highlighter|contour|bronzer|foundation|concealer|primer|setting\s*spray|powder|palette)/i },
    { bucket: 'nails', re: /(اظافر|ظفر|مناكير|مانيكير|باديكير|طلاء اظافر|مبرد|مبارد|مثقاب اظافر|فن الاظافر|nail|nails|manicure|pedicure|gel\s*polish|cuticle)/i },
    { bucket: 'skincare', re: /(سيروم|كريم|ماسك|قناع|اقنعه|غسول|تونر|بشره|وجه|مقشر|واقي شمس|مرطب|زيت وجه|لوشن|مضاد تجاعيد|علاج الوجه|serum|cream|mask|cleanser|toner|skincare|skin\s*care|moisturizer|sunscreen|exfoliat|retinol|niacinamide|hyaluronic|acne)/i },
    { bucket: 'fragrance', re: /(عطر|عطور|رذاذ الجسم|معطر جسم|بادي سبلاش|مسك|perfume|fragrance|body\s*mist|cologne|deodorant)/i },
    { bucket: 'hair', re: /(شعر|مشط|امشاط|فرشاه شعر|استشوار|سشوار|مكواه شعر|لفافات|بكل|مشابك شعر|ربطه شعر|زيت شعر|سيروم شعر|علاج شعر|تصفيف الشعر|قص الشعر|ماكينه حلاقه|شامبو|بلسم|hair|comb|curler|straightener|clip|scrunchie|shampoo|conditioner)/i },
    { bucket: 'organizers', re: /(منظم مكياج|منظمات المكياج|حقيبه مكياج|حقائب مكياج|حافظات العرض|مراه|مرايا|حامل فرش|علبه تخزين مكياج|مقص|ملقط|organizer|makeup\s*bag|cosmetic\s*bag|mirror|vanity|holder|tweezer)/i },
    { bucket: 'body_care', re: /(جسم|استحمام|ليفه|صابون|مقشر جسم|حلاقه|ازاله شعر|(?:^|\s)شمع(?:\s|$)|قدم|يدين|body\s*wash|scrub|razor|wax|foot|hand\s*cream|bath)/i },
  ],
  electronics: [
    { bucket: 'earbuds', re: /(سماعه|سماعات|ايربودز|اذن|بلوتوث|earbud|earphone|headphone|headset|airpod|tws)/i },
    { bucket: 'speakers', re: /(مكبر صوت|سبيكر|صوت|مضخم|speaker|soundbar|subwoofer)/i },
    { bucket: 'smartwatch', re: /(ساعه ذكيه|ساعات ذكيه|سوار ذكي|حزام ساعه|سوار ساعه|smart\s*watch|smartwatch|watch\s*band|fitness\s*tracker)/i },
    { bucket: 'chargers', re: /(شاحن|شواحن|باور بانك|بطاريه محموله|شحن سريع|شحن لاسلكي|charger|chargers|power\s*bank|wireless\s*charg|charging\s*dock)/i },
    { bucket: 'cables_adapters', re: /(كابل|كابلات|وصله|محول|محولات|تايب سي|usb|hdmi|type\s*c|cable|adapter|hub|dongle|otg)/i },
    { bucket: 'gaming_gear', re: /(قيمنق|العاب الفيديو|يد تحكم|جويستيك|كيبورد|لوحه مفاتيح|ماوس|فاره|اجهزه العاب|gaming|controller|gamepad|keyboard|mouse)/i },
    { bucket: 'camera_gear', re: /(كاميرا|ميكروفون|مايك|حامل تصوير|ترايبود|رينج لايت|تصوير|camera|microphone|mic|tripod|gimbal|ring\s*light|selfie)/i },
    { bucket: 'lighting', re: /(اضاءه|مصباح|مصابيح|ليد|لمبه|شريط اضاءه|rgb|led|lamp|light\s*strip|smart\s*light)/i },
    { bucket: 'laptop_desk', re: /(لابتوب|حاسوب|ماوس باد|حامل لابتوب|مبرد لابتوب|مكتب|فلاش|ذاكره|laptop|desk\s*mat|mouse\s*pad|cooling\s*pad|ssd|flash\s*drive)/i },
  ],
  phone_cases: [
    { bucket: 'magsafe_cases', re: /(ماج سيف|مغناطيس|مغناطيسي|شحن لاسلكي|magsafe|magnetic)/i },
    { bucket: 'clear_shockproof', re: /(شفاف|شفافه|مقاوم للصدمات|سيليكون|tpu|clear|transparent|shockproof|silicone)/i },
    { bucket: 'wallet_card_cases', re: /(بطاقات|حامل بطاقات|محفظه|جلد|قابله للطي|card\s*holder|wallet|leather|flip|folio)/i },
    { bucket: 'stand_ring_cases', re: /(حامل|الوقوف|ستاند|حلقه|مراه|stand|kickstand|ring\s*holder|mirror)/i },
    { bucket: 'cartoon_novelty', re: /(كرتون|كرتوني|مبتكر|لطيف|زهر|ورود|فيونكه|لؤلؤ|cartoon|cute|floral|bow|novelty|3d)/i },
    { bucket: 'luxury_plated', re: /(فاخر|فاخره|مطلي|ذهبي|لمعه|لامع|luxury|plated|glitter|bling)/i },
  ],
  home_decor: [
    { bucket: 'wall_art', re: /(لوحه|لوحات|فن جداري|فنون الخط|رسم زخرفي|مفروشات جداريه|معلقات جداريه|بوستر|اطار صور|ساعه حائط|تعليقه جدار|wall\s*art|canvas|poster|painting|frame|wall\s*clock|tapestry)/i },
    { bucket: 'lighting', re: /(مصباح|مصابيح|اضاءه|اناره|اباجوره|نيون|ليد|ثريا|lamp|light|lighting|lantern|neon|led|sconce)/i },
    { bucket: 'cushions_textiles', re: /(وساده|وسائد|كوشن|مفرش|بطانيه|غطاء سرير|شرشف|مخده|cushion|pillow|throw|blanket|table\s*runner|linen)/i },
    { bucket: 'organizers_boxes', re: /(منظم|منظمات|صندوق|صناديق|سله|سلال|تخزين|علبه|organizer|storage\s*box|basket|tray|bin)/i },
    { bucket: 'furniture_racks', re: /((?:^|\s)(?:رف|رفوف|طاوله|طاولات|كرسي|كراسي|عربه|ستاند|خزانه|اثاث|منضده|مكتبات|مكتبه)(?:\s|$)|rack|shelf|shelves|table|stool|chair|cart|stand|cabinet|furniture)/i },
    { bucket: 'vases_plants', re: /(فازه|مزهريه|مزهريات|اواني الزهور|نبات|نباتات|زهور|ورد صناعي|اصيص|vase|plant|flower|planter|bouquet|artificial)/i },
    { bucket: 'mirrors_decor', re: /(مراه|مرايا|تحف|مجسم|تمثال|ديكور طاوله|زينه|mirror|figurine|sculpture|ornament|decor|statue)/i },
    { bucket: 'candles_scent', re: /(شمع|شموع|حامل شموع|معطر|مبخره|بخور|فواحه|candle|candle\s*holder|diffuser|incense|aroma)/i },
    { bucket: 'rugs_curtains', re: /(سجاده|سجاد|موكيت|دواسه|ستاره|ستائر|rug|carpet|mat|curtain|drape)/i },
  ],
  home: [
    { bucket: 'kitchen_tools', re: /(مطبخ|تقطيع|مقطعه|قطاعه|سكين|مقص|ملقط|خفاقه|مقشره|مبشره|قالب|سيليكون|ادوات الطبخ|spatula|peeler|chopper|grater|tongs|whisk|utensil|kitchen\s*tool|baking|mold)/i },
    { bucket: 'organizers_storage', re: /(منظم|منظمات|تخزين|صندوق|سله|رف|رفوف|عربه|حامل|تحت المغسله|علبه حفظ|organizer|storage|rack|shelf|cart|container|jar|box|basket)/i },
    { bucket: 'lighting_decor', re: /(اضاءه|مصباح|اباجوره|ضوء ليلي|شريط اضاءه|لوحه|ديكور|تحفه|شمع|مراه|lamp|light|led|decor|wall\s*art|candle|mirror|projector)/i },
    { bucket: 'cups_bottles', re: /(كوب|اكواب|مج|فنجان|زجاجه|قاروره|مطره|ترمس|حافظ حراره|ابريق|mug|cup|tumbler|bottle|thermos|kettle|teapot|glass)/i },
    { bucket: 'serving_tableware', re: /(صحن|صحون|طبق|اطباق|صينيه|تقديم|ضيافه|ملاعق|شوك|اطقم طعام|plate|bowl|tray|serving|cutlery|tableware|dish)/i },
    { bucket: 'bedding_pillows', re: /(سرير|مفروشات|وساده|وسائد|مخده|بطانيه|لحاف|شرشف|مفرش|bedding|sheet|pillow|blanket|duvet|cushion)/i },
    { bucket: 'bath_towels', re: /(حمام|منشفه|مناشف|شامبو|صابون|موزع صابون|ستاره حمام|مغسله|towel|bath|shower|soap\s*dispenser|toothbrush)/i },
    { bucket: 'cleaning', re: /(تنظيف|ممسحه|مكنسه|فرشاه تنظيف|سفنجه تنظيف|مقشه|اسفنجه|قماش تنظيف|mop|broom|brush|clean|wipe|scrub)/i },
    { bucket: 'plants_vases', re: /(مزهريه|فازه|نبات|زهور|ورد صناعي|اصيص|vase|plant|flower|planter)/i },
    { bucket: 'laundry', re: /(غسيل|سله غسيل|شماعه|شماعات|منشر|مشبك غسيل|laundry|hanger|clothes\s*pin|drying\s*rack)/i },
  ],
  toys: [
    { bucket: 'rc_cars', re: /(تحكم عن بعد|سياره|سيارات|رباعيه الدفع|شاحنه|remote\s*control|rc\s*car|car\s*toy|truck)/i },
    { bucket: 'blocks_lego', re: /(مكعبات|تركيب|ليغو|بناء|block|lego|brick|building\s*set)/i },
    { bucket: 'educational', re: /(تعليم|ذكاء|تطور مبكر|تطوير|مونتيسوري|حروف|ارقام|عد|رياضيات|educational|montessori|learning|activity|sorter|sensory)/i },
    { bucket: 'drones_robots', re: /(درون|طائره|روبوت|مروحيه|drone|robot|helicopter|plane)/i },
    { bucket: 'dolls_figures', re: /(دميه|دمي|مجسم|شخصيه|انمي|عروسه|doll|figure|action\s*figure|statue|playset)/i },
    { bucket: 'girls_toys', re: /(مطبخ|بنات|مكياج اطفال|تجميل اطفال|بيت دميه|kitchen\s*set|pretend\s*play|dollhouse|tea\s*set)/i },
    { bucket: 'plush', re: /(قطن|محشو|دبدوب|قطيفه|وساده لعب|plush|stuffed|teddy|soft\s*toy)/i },
    { bucket: 'board_puzzle', re: /(بازل|احجيه|لوحيه|ورق لعب|شطرنج|متاهه|puzzle|board\s*game|card\s*game|chess|maze)/i },
    { bucket: 'video_games', re: /(فيديو|يد تحكم|جهاز العاب|كونسول|بلايستيشن|controller|console|handheld\s*game)/i },
    { bucket: 'outdoor', re: /(خيمه|كره|حديقه|فقاعات|خارجيه|مائيه|مسدس ماء|دراج|tent|ball|bubble|water\s*gun|outdoor|scooter)/i },
  ],
  appliances: [
    { bucket: 'blenders_juicers', re: /(خلاط|عصاره|blender|juicer|smoothie)/i },
    { bucket: 'grinders_coffee', re: /(مطحنه|ماكينه قهوه|صانعه قهوه|قهوه كهربائ|grinder|coffee\s*maker|espresso)/i },
    { bucket: 'vacuums', re: /(مكنسه|مكانس|منافض الغبار|vacuum)/i },
    { bucket: 'fans_coolers', re: /(مروحه|مراوح|مكيف|مشجعين|fan|cooler)/i },
    { bucket: 'steamers_irons', re: /(مكواه|مكابس بخار|كي بالبخار|بخاريه|steamer|steam\s*iron|\biron\b)/i },
    { bucket: 'cooking_machines', re: /(ساندويتش|وافل|شوايه|قلايه|فرن|ميكروويف|غلايه|كاتل|طباخ|sandwich|waffle|toaster|grill|air\s*fryer|kettle|microwave|oven)/i },
    { bucket: 'kitchen_electric', re: /(محضره طعام|خفاقه كهربائ|ميزان مطبخ|المطبخ الكهربائ|food\s*processor|electric\s*mixer|kitchen\s*scale)/i },
    { bucket: 'air_smart', re: /(مرطب هواء|منقي هواء|مدفاه|دفايه|مقبس ذكي|humidifier|purifier|heater|smart\s*plug)/i },
  ],
  shoes: [
    { bucket: 'sneakers', re: /(سنيكرز|رياضي|رياضيه|جري|sneaker|trainer|running)/i },
    { bucket: 'sandals', re: /(صندل|صنادل|شحاطه|sandal|wedge|mule)/i },
    { bucket: 'heels', re: /(كعب|كعوب|heel|pump)/i },
    { bucket: 'boots', re: /(بوت|ابوات|جزمه|ثلج|تشيلسي|boot|chelsea)/i },
    { bucket: 'slippers', re: /(شبشب|شباشب|سليبر|خف|نعال|slipper|slide|flip\s*flop|clog)/i },
    { bucket: 'loafers_flats', re: /(لوفر|بدون كعب|مسطح|باليرينا|موكاسين|loafer|flat|ballet)/i },
    { bucket: 'kids_shoes', re: /(اطفال|كره قدم|kids|children)/i },
  ],
  bags: [
    { bucket: 'shoulder_bags', re: /(اكتاف|كتف|shoulder\s*bag)/i },
    { bucket: 'crossbody', re: /(كروس بودي|كروسبودي|crossbody)/i },
    { bucket: 'handbags_totes', re: /(حقيبه يد|حقائب يد|توت|handbag|tote|satchel)/i },
    { bucket: 'backpacks', re: /(حقيبه ظهر|حقائب ظهر|لابتوب|backpack|laptop\s*bag)/i },
    { bucket: 'wallets_cards', re: /(محفظه|محافظ|حامل بطاقات|wallet|card\s*holder)/i },
    { bucket: 'makeup_bags', re: /(حقيبه مكياج|حقائب مكياج|حقيبه تجميل|makeup\s*bag|cosmetic\s*bag)/i },
    { bucket: 'travel_duffel', re: /(سفر|دافل|travel\s*bag|duffel|luggage|suitcase)/i },
    { bucket: 'clutch_waist', re: /(كلتش|حقيبه خصر|clutch|fanny\s*pack|waist\s*bag)/i },
  ],
  watches_jewelry: [
    { bucket: 'watches_women', re: /(ساعه.*نسائ|ساعات.*نسائ|women.*watch|quartz.*women)/i },
    { bucket: 'watches_men', re: /(ساعه.*رجال|ساعات.*رجال|men.*watch|poedagar|naviforce|curren|lige|skmei|olevs)/i },
    { bucket: 'rings', re: /(خاتم|خواتم|ring)/i },
    { bucket: 'bracelets', re: /(سوار|اساور|بنجل|bracelet|bangle|cuff)/i },
    { bucket: 'necklaces', re: /(قلاده|قلائد|عقد|عقود|سلسله|سلاسل|necklace|pendant|chain|choker)/i },
    { bucket: 'earrings', re: /(اقراط|قرط|حلق|earring)/i },
    { bucket: 'sunglasses', re: /(نظاره|نظارات|sunglass|eyewear|glasses)/i },
    { bucket: 'jewelry_sets', re: /(طقم مجوهرات|اطقم مجوهرات|jewelry\s*set|anklet|brooch|خلخال|بروش)/i },
  ],
  sports: [
    { bucket: 'jump_ropes_gear', re: /(حبل قفز|قبضه|مقاومه|دمبل|تمارين|لياقه|jump\s*rope|resistance|dumbbell|grip|fitness\s*tool)/i },
    { bucket: 'sportswear', re: /(طقم رياضي|بدلات رياضيه|تيشيرتات رياضيه|سروال قصير رياضي|ليغينغ|sportswear|activewear|tracksuit|legging)/i },
    { bucket: 'bottles_bags', re: /(زجاجه مياه|زجاجه رياضيه|مطره|زمزميه|حقيبه اللياقه|حقيبه الخصر الرياضيه|water\s*bottle|gym\s*bag|waist\s*bag)/i },
    { bucket: 'camping_outdoor', re: /(تخييم|فوانيس|خيمه|مصباح التخييم|رحلات|camping|tent|lantern|hiking)/i },
    { bucket: 'cycling', re: /(دراجه|خوذه|bicycle|bike|cycling|helmet)/i },
    { bucket: 'yoga_mats', re: /(يوجا|بيلاتس|بساط|حصيره|yoga|pilates|mat)/i },
    { bucket: 'swimming_balls', re: /(سباحه|كره قدم|كره سله|تنس|ملاكمه|swim|soccer|basketball|tennis|boxing)/i },
  ],
  auto: [
    { bucket: 'cleaning_cloths', re: /(تنظيف السياره|قماش تنظيف|غسيل|تلميع|microfiber|car\s*clean|car\s*wash)/i },
    { bucket: 'car_organizers', re: /(منظم.*سيار|تخزين.*سيار|فجوات مقعد|ظهر مقعد|seat\s*organizer|car\s*storage)/i },
    { bucket: 'car_chargers_mounts', re: /(شاحن سياره|شاحن لاسلكي للسياره|حامل جوال سياره|car\s*charger|car\s*mount)/i },
    { bucket: 'hand_tools', re: /(مفك|براغي|ادوات يدويه|مفتاح ربط|كماشه|زراديه|عده|screwdriver|wrench|plier|tool\s*set|toolkit|drill)/i },
    { bucket: 'car_lights', re: /(مصابيح زينه|اضاءه.*سيار|شريط led|car\s*light|led\s*strip)/i },
    { bucket: 'car_accessories', re: /(مقود|معطر سياره|مظله|شمسيه سياره|ممسحه|غطاء سياره|steering|wiper|sunshade|car\s*cover|tire)/i },
  ],
  office: [
    { bucket: 'notebooks_planners', re: /(دفتر|دفاتر|مخطط|مذكره|مفكره|اجنده|كراسه|notebook|planner|journal|diary|notepad)/i },
    { bucket: 'pens_markers', re: /(قلم|اقلام|جل|تلوين|هايلايتر|ماركر|تحديد|pen|pencil|marker|highlighter)/i },
    { bucket: 'storage_desk', re: /(صناديق تخزين|رفوف تخزين للمكتب|منظم مكتب|حامل اقلام|قلم رصاص|stationery\s*box|desk\s*organizer|pen\s*holder)/i },
    { bucket: 'staplers_clips', re: /(دباسه|دبابيس|خرامة|مشابك|stapler|punch|paper\s*clip)/i },
    { bucket: 'folders_files', re: /(ملف|ملفات|مجلد|جيوب ملفات|حافظه اوراق|folder|binder|file)/i },
    { bucket: 'erasers_tools', re: /(ممحاه|مساحه|مبراه|مسطره|مقص|حاسبه|eraser|sharpener|ruler|calculator)/i },
    { bucket: 'stickers_tapes', re: /(ملصق|ستيكر|واشي|لاصق|sticker|washi|tape)/i },
  ],
  pets: [
    { bucket: 'leashes_collars', re: /(مقود|مقاود|طوق|اطواق|لجام|حبل تمشيه|leash|collar|harness)/i },
    { bucket: 'cat_trees_scratch', re: /(اشجار لعب|برج قطط|خدش|خداشه|cat\s*tree|scratcher)/i },
    { bucket: 'beds_mats', re: /(سرير|حصيره|بيت قطط|pet\s*bed|cat\s*bed|dog\s*bed)/i },
    { bucket: 'bowls_feeders', re: /(اطباق|وعاء|اوعيه|تقديم الطعام|مشربيه|bowl|feeder)/i },
    { bucket: 'grooming_brushes', re: /(مزيل شعر|امشاط|فرش شعر|تمشيط|تنظيف حيوانات|grooming|hair\s*remover|pet\s*brush)/i },
    { bucket: 'carriers_covers', re: /(حاملات الحيوانات|اغطيه مقاعد|حقيبه حمل|carrier|seat\s*cover)/i },
    { bucket: 'pet_toys', re: /(لعبه قطط|لعبه كلاب|العاب|chew\s*toy|catnip)/i },
  ],
  modest: [
    { bucket: 'abayas', re: /(عبايه|عبايات|abaya|abayas)/i },
    { bucket: 'kaftans_jalabiyas', re: /(قفطان|قفاطين|جلابيه|جلابيات|kaftan|caftan|jalabiya)/i },
    { bucket: 'arabic_dresses', re: /(فستان عربي|فساتين عربيه|arabic\s*dress|ramadan\s*dress)/i },
    { bucket: 'maxi_long_dresses', re: /(فستان طويل|فساتين نسائيه طويله|ماكسي|maxi\s*dress|long\s*dress)/i },
    { bucket: 'evening_formal', re: /(سهره|رسمي|رسميه|ام العروس|evening|formal|gown)/i },
    { bucket: 'shirt_wrap_dresses', re: /(فستان قميص|لف|بحزام|مكشكش|shirt\s*dress|wrap\s*dress|belted\s*dress)/i },
    { bucket: 'plus_modest', re: /(مقاسات كبيره|plus\s*size|curve)/i },
    { bucket: 'casual_dresses', re: /(فستان|فساتين|\bdress\b)/i },
  ],
};

// Shared fashion fallback rules for clothing channels (women, men, kids, plussize)
const FASHION_BUCKET_RULES: BucketRule[] = [
  { bucket: 'dresses', re: /(فستان|فساتين|dress|gown)/i },
  { bucket: 'abayas_modest', re: /(عبايه|عبايات|قفطان|جلابيه|abaya|kaftan|jilbab)/i },
  { bucket: 'sleepwear', re: /(بيجامه|بيجامات|نوم|منزليه|روب|pajama|pyjama|sleepwear|nightgown|loungewear|robe)/i },
  { bucket: 'sets_suits', re: /(طقم|اطقم|بدله|قطعتين|jumpsuit|romper|co\s*ord|two\s*piece|set|suit)/i },
  { bucket: 'jackets_coats', re: /(جاكيت|معطف|بليزر|بالطو|ستره|فيست|jacket|coat|blazer|trench|vest|cardigan)/i },
  { bucket: 'hoodies_sweaters', re: /(هودي|سويتشيرت|كنزه|كنزات|بلوفر|تريكو|hoodie|sweatshirt|sweater|pullover|knit)/i },
  { bucket: 'tshirts_polos', re: /(تي شيرت|تيشيرت|بولو|توب|t\s*shirt|tee|polo|tank|crop\s*top)/i },
  { bucket: 'tops_blouses', re: /(بلوزه|بلوزات|قميص|قمصان|blouse|shirt|tunic)/i },
  { bucket: 'pants_jeans', re: /(بنطلون|بناطيل|جينز|كارجو|ليغينغ|سروال|pants|jeans|trouser|cargo|legging)/i },
  { bucket: 'shorts', re: /(شورت|shorts)/i },
  { bucket: 'skirts', re: /(تنوره|تنانير|skirt)/i },
  { bucket: 'activewear', re: /(رياضي|رياضيه|لياقه|يوجا|جيم|activewear|sportswear|yoga|gym)/i },
  { bucket: 'baby', re: /(رضع|مواليد|بيبي|رومبر|baby|newborn|infant|bodysuit)/i },
];

for (const fc of ['women', 'men', 'kids', 'plussize']) {
  CHANNEL_BUCKET_RULES[fc] = FASHION_BUCKET_RULES;
}

function matchRulesList(rules: BucketRule[] | undefined, normalizedText: string): string | null {
  if (!rules || !normalizedText) return null;
  for (let i = 0; i < rules.length; i++) {
    if (rules[i].re.test(normalizedText)) {
      return rules[i].bucket;
    }
  }
  return null;
}

/**
 * Extracts a stable sub-type bucket key for a product inside its category.
 * Priority:
 *  1. Group tiny single-purpose parts/protectors/stickers/refills into one bucket (`tiny_parts`).
 *  2. Use real SHEIN structured category fields (`catId`, `subCategory`, `productType`, `categoryName`)
 *     — normalizing synonymous labels through channel bucket rules when available, otherwise using
 *     the real structured label directly (`cat:<label>`).
 *  3. Fall back to bilingual (Arabic + English) keyword classification on the product title.
 */
export function getProductSubTypeBucket(
  item: CheapDiverseRankableItem,
  channelHint?: string
): string {
  const ch = String(channelHint || item?.channelHint || '')
    .trim()
    .toLowerCase();
  const normCat = normalizeArEnText(item?.subCategory || item?.productType || item?.categoryName);
  const normName = normalizeArEnText(item?.name);
  const catId = String(item?.catId ?? '').trim();

  // 1. Group tiny accessories / protectors / stickers / refills into a single bucket per category
  if ((normCat && TINY_PARTS_RE.test(normCat)) || (normName && TINY_PARTS_RE.test(normName))) {
    return `${ch || 'cat'}:tiny_parts`;
  }

  const rules = CHANNEL_BUCKET_RULES[ch];

  // 2. Real SHEIN structured category field first
  if (normCat && !GENERIC_CATEGORY_LABELS.has(normCat)) {
    const matchedCatRule = matchRulesList(rules, normCat);
    if (matchedCatRule) {
      return `${ch || 'cat'}:${matchedCatRule}`;
    }
    return `${ch || 'cat'}:shein_${normCat.slice(0, 42)}`;
  }

  if (catId) {
    return `${ch || 'cat'}:catid_${catId}`;
  }

  // 3. Keyword fallback on product title (Arabic + English normalized)
  if (normName) {
    const matchedNameRule = matchRulesList(rules, normName);
    if (matchedNameRule) {
      return `${ch || 'cat'}:${matchedNameRule}`;
    }
    // Cross-channel fallback if item sits in a mixed department
    for (const otherCh of Object.keys(CHANNEL_BUCKET_RULES)) {
      if (otherCh === ch) continue;
      const m = matchRulesList(CHANNEL_BUCKET_RULES[otherCh], normName);
      if (m) return `${otherCh}:${m}`;
    }
    const words = normName.split(' ').filter((w) => w.length >= 3);
    if (words.length > 0) {
      return `${ch || 'cat'}:kw_${words.slice(0, 2).join('_')}`;
    }
  }

  return `${ch || 'cat'}:other`;
}

const TITLE_STOPWORDS = new Set([
  'مجموعه', 'طقم', 'قطعه', 'قطع', 'واحده', 'واحد', 'جديد', 'جديده', 'اصلي', 'اصليه',
  'احترافيه', 'احترافي', 'فاخر', 'فاخره', 'مميز', 'مميزه', 'انيق', 'انيقه', 'متعدد',
  'متعدده', 'الاستخدامات', 'للنساء', 'للرجال', 'للاطفال', 'نسائي', 'نسائيه', 'رجالي',
  'بناتي', 'ولادي', 'منزلي', 'منزليه', 'صغير', 'كبير', 'صغيره', 'كبيره', 'لون', 'الوان',
  'موديل', 'شكل', 'نمط', 'عالي', 'عاليه', 'الجوده', 'مع', 'في', 'من', 'الي', 'علي',
  'للبشره', 'للوجه', 'للجسم', 'للشعر', 'عدد', 'pack', 'set', 'pcs', 'piece', 'pieces',
  'new', 'for', 'with', 'and', 'the', 'mini', 'pro', 'plus', 'cute', 'luxury', 'style',
  'fashion', 'women', 'men', 'kids', 'girls', 'boys', 'maange', 'sheglam', 'focallure',
  'pinkflash', 'lameila', 'otwoo', 'handaiyan', 'remax', 'baseus', 'anker', 'ugreen',
  'hoco', 'essager', 'lenovo', 'dazy', 'romwe', 'motf', 'manfinity', 'vndr', 'فندر',
]);

/**
 * Extracts a normalized fingerprint from the first 2–3 meaningful words of a product title
 * so near-duplicate titles (e.g. same brand/line in different pack sizes) aren't placed together.
 */
export function getTitleSimilarityKey(rawName: unknown): string {
  const tokens = normalizeArEnText(rawName)
    .split(' ')
    .filter((tok) => tok.length >= 3 && !/^\d+$/.test(tok) && !TITLE_STOPWORDS.has(tok));
  if (tokens.length === 0) return '';
  return tokens.slice(0, 2).join(' ');
}

function isConfirmedOutForCategory(item: CheapDiverseRankableItem): boolean {
  return item?.confirmedOutOfStock === true || item?.inStock === false;
}

function resolveCheapDiversePriceIqd(
  item: CheapDiverseRankableItem,
  resolver?: (item: CheapDiverseRankableItem) => number
): number {
  if (typeof resolver === 'function') {
    const p = Number(resolver(item));
    if (Number.isFinite(p) && p > 0) return p;
  }
  const direct = Number(item?.priceIqd);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const usd = Number(item?.priceUsd);
  if (Number.isFinite(usd) && usd > 0) return Math.ceil((usd * 1560 * 1.15) / 250) * 250;
  return Number.POSITIVE_INFINITY;
}

/**
 * Sorts a category's products as "Cheapest & Most Diverse" (`الأرخص والمتنوّع`):
 * 1. Pinned products (`pinnedIds` / `pinnedPriority`) always stay first.
 * 2. Confirmed out-of-stock products are pushed strictly to the end.
 * 3. Remaining items are grouped into sub-type buckets (`getProductSubTypeBucket`).
 * 4. Each bucket is sorted ascending by `salePriceIqd` (tie-break: rating, bestSeller, photo, reviews, discount).
 * 5. Round-Robin interleaving: Round 1 picks the cheapest item from every bucket and sorts the
 *    round ascending by price; Round 2 picks the 2nd cheapest from every bucket, etc.
 * 6. Spacing guard ensures same-bucket and near-duplicate title items are separated by 4–6 cards
 *    whenever enough distinct buckets/titles are available.
 */
export function sortCategoryCheapAndDiverse<T extends CheapDiverseRankableItem>(
  items: T[],
  opts: CheapDiverseSortOptions = {}
): T[] {
  if (!Array.isArray(items) || items.length <= 1) return items ? [...items] : [];

  const pinIds = opts.pinnedIds || [];
  const pinIndexMap = new Map<string, number>();
  pinIds.forEach((id, idx) => {
    const clean = String(id || '').trim();
    if (clean && !pinIndexMap.has(clean)) pinIndexMap.set(clean, idx);
  });

  const pinnedEntries: { item: T; rank: number }[] = [];
  const available: T[] = [];
  const outOfStock: T[] = [];

  for (const it of items) {
    if (!it) continue;
    const gid = String(it.goodsId || '').trim();
    if (gid && pinIndexMap.has(gid)) {
      pinnedEntries.push({ item: it, rank: pinIndexMap.get(gid)! });
    } else if (typeof it.pinnedPriority === 'number' && it.pinnedPriority > 0) {
      pinnedEntries.push({ item: it, rank: 100_000 - Math.min(99_999, it.pinnedPriority) });
    } else if (isConfirmedOutForCategory(it)) {
      outOfStock.push(it);
    } else {
      available.push(it);
    }
  }

  pinnedEntries.sort((a, b) => a.rank - b.rank);
  const pinned = pinnedEntries.map((x) => x.item);

  const comparePriceAscQuality = (a: T, b: T): number => {
    const pa = resolveCheapDiversePriceIqd(a, opts.priceIqdResolver);
    const pb = resolveCheapDiversePriceIqd(b, opts.priceIqdResolver);
    if (pa !== pb) return pa - pb;
    const rDiff = (Number(b.rating) || 0) - (Number(a.rating) || 0);
    if (Math.abs(rDiff) > 0.05) return rDiff;
    const bBest = b.isBestSeller ? 1 : 0;
    const aBest = a.isBestSeller ? 1 : 0;
    if (bBest !== aBest) return bBest - aBest;
    const bPhoto = b.hasPhotoReview ? 1 : 0;
    const aPhoto = a.hasPhotoReview ? 1 : 0;
    if (bPhoto !== aPhoto) return bPhoto - aPhoto;
    const revDiff = (Number(b.reviewCount) || 0) - (Number(a.reviewCount) || 0);
    if (revDiff !== 0) return revDiff;
    return (Number(b.discountPercent) || 0) - (Number(a.discountPercent) || 0);
  };

  outOfStock.sort(comparePriceAscQuality);

  if (available.length <= 1) {
    return [...pinned, ...available, ...outOfStock];
  }

  // Group into sub-type buckets and sort each bucket cheapest -> priciest
  const bucketMap = new Map<string, T[]>();
  const itemMeta = new Map<T, { bucket: string; titleKey: string; price: number }>();
  for (const it of available) {
    const bucket = getProductSubTypeBucket(it, opts.channelHint);
    const titleKey = getTitleSimilarityKey(it.name);
    const price = resolveCheapDiversePriceIqd(it, opts.priceIqdResolver);
    itemMeta.set(it, { bucket, titleKey, price });
    const list = bucketMap.get(bucket);
    if (list) list.push(it);
    else bucketMap.set(bucket, [it]);
  }

  const buckets = Array.from(bucketMap.values());
  let maxDepth = 0;
  for (const b of buckets) {
    b.sort(comparePriceAscQuality);
    if (b.length > maxDepth) maxDepth = b.length;
  }

  // Build round-robin ordered candidate queue (each round sorted ascending by price!)
  const candidates: T[] = [];
  for (let round = 0; round < maxDepth; round++) {
    const roundSlice: T[] = [];
    for (const b of buckets) {
      if (round < b.length) roundSlice.push(b[round]);
    }
    roundSlice.sort(comparePriceAscQuality);
    for (const it of roundSlice) candidates.push(it);
  }

  // Enforce spacing gap (4–6 cards target) for both bucket AND similar title stems
  const requestedGap = typeof opts.minGap === 'number' && opts.minGap >= 1 ? Math.floor(opts.minGap) : 5;
  const effectiveGap = Math.max(1, Math.min(requestedGap, Math.max(1, buckets.length - 1)));

  const result: T[] = [];
  const remaining = [...candidates];

  const hasConflictInTail = (item: T, gap: number, checkTitle: boolean): boolean => {
    const meta = itemMeta.get(item);
    if (!meta || gap <= 0 || result.length === 0) return false;
    const start = Math.max(0, result.length - gap);
    for (let i = result.length - 1; i >= start; i--) {
      const prevMeta = itemMeta.get(result[i]);
      if (!prevMeta) continue;
      if (prevMeta.bucket === meta.bucket) return true;
      if (checkTitle && meta.titleKey && prevMeta.titleKey === meta.titleKey) return true;
    }
    return false;
  };

  while (remaining.length > 0) {
    let pickIdx = -1;
    // Pass 1: strict bucket + title-stem gap within a generous lookahead window
    const lookahead = Math.min(remaining.length, Math.max(18, buckets.length * 2));
    for (let i = 0; i < lookahead; i++) {
      if (!hasConflictInTail(remaining[i], effectiveGap, true)) {
        pickIdx = i;
        break;
      }
    }
    // Pass 2: relax title-stem, keep strict bucket gap
    if (pickIdx === -1) {
      for (let i = 0; i < lookahead; i++) {
        if (!hasConflictInTail(remaining[i], effectiveGap, false)) {
          pickIdx = i;
          break;
        }
      }
    }
    // Pass 3: shrink gap gracefully down to 1 (avoid immediate identical bucket back-to-back)
    if (pickIdx === -1 && effectiveGap > 1) {
      for (let g = effectiveGap - 1; g >= 1 && pickIdx === -1; g--) {
        for (let i = 0; i < remaining.length; i++) {
          if (!hasConflictInTail(remaining[i], g, false)) {
            pickIdx = i;
            break;
          }
        }
      }
    }
    if (pickIdx === -1) pickIdx = 0;
    result.push(remaining.splice(pickIdx, 1)[0]);
  }

  return [...pinned, ...result, ...outOfStock];
}

/* ============================================================================
 * Strict Category Relevance Filter (`classifyChannelMatch` / `matchesChannelStrictly`)
 * Official SHEIN `cat_id` whitelists/blacklists + tight compound bilingual rules.
 * Eliminates cross-category leaks across ALL 18 departments with zero blind fallback.
 * ============================================================================ */

export interface ChannelMatchResult {
  matched: boolean;
  source: 'cat_id' | 'text' | 'none';
  reason?: string;
}

interface StrictChannelRule {
  catIdWhitelist?: Set<string>;
  catIdBlacklist?: Set<string>;
  include: RegExp;
  exclude: RegExp;
}

const idSet = (...ids: string[]) => new Set(ids);

const SHARED_APPAREL_NOISE_CATS = idSet(
  '1865', '1869', '1863', '2255', '2261', '2263', '2442', '3679', '3682', '3686', '3699', '4447', '4829', '4859', '7469', '9658', '9659', '9672', '8273', '11083', '14212', '8989', '3383', // beauty/nails/racks/shampoo
  '3338', '3306', '3305', '8965', '2289', '3311', '3706', '2284', '9704', '3333', '2282', '3328', '3331', '3314', '12758', // electronics
  '1925', '13520', '2276', '8954', '8955', '8956', '8957', '12755', // phone_cases
  '4630', '5426', '4676', '4569', '3687', '5433', '3689', '12238', '12279', '3998', '7133', '6101', '8691', '9701', // appliances
  '13546', '4519', '5371', '3893', '4674', '13884', '6902', '9781', '11086', '13888', '4477', '3891', '3003', '5351', // auto/tools
  '1965', '3916', '4148', '1966', '4149', '7994', '4144', '1964', '2271', '3675', '3677', '14514', '7040', '6027', '7993', '11996', '6374', '12339', // office
  '2964', '3848', '2921', '2925', '12585', '2982', '2959', '2912', '2924', '2941', '2961', '14292', '2960', '11794', '2918', // pets
  '3952', '3937', '3484', '3562', '3567', '3542', '3595', '7928', '6855', '3558', '1943', '3544', // home/kitchen
  '1947', '1955', '4022', '9545', '1957', '3548', '12198', '3581', '4968', '2306', '2519', '4928', '4961', '2314', '4624', '3370', // home_decor
  '3555', '4207', '4200', '4218', '1755', '1756', '4211', '1920', '6222', // watches_jewelry
  '3929', '3927', '1770', '2137', '2073', '5859', // glasses
  '7370', '2855', '2850', '7178', '7321', '2858', '11531', '7317', '6185', '7313', '6184', '13820', '7331', '7310', '5978', '5983', '7024', '7025', // toys
  '4338', '4343', '4378' // sports gear
);

const STRICT_CHANNEL_RULES: Record<string, StrictChannelRule> = {
  electronics: {
    // STRICTLY electronics & audio/charging/gaming/smartwatch — ALL phone cases moved to 'phone_cases'!
    catIdWhitelist: idSet('3338', '3306', '3305', '8965', '2289', '3311', '3706', '2284', '9704', '3333', '2282', '3328', '3331', '3314', '12758'),
    catIdBlacklist: idSet(
      '1925', '13520', '2276', '8954', '8955', '8956', '8957', '12755', // phone cases belong exclusively to phone_cases
      '4674', '9781', '13884', '3700', '3000', '3003', // auto car chargers/mounts & toy consoles
      '1869', '1865', '1863', '2442', '3679', '3682', '3686', '3699', '4447', '7469', '9658', '9659', '11083', '14212', '9672', '8273', '3383',
      '3952', '3937', '3484', '3595', '1943', '1947', '1955', '4022', '3548', '4968', '4928', '4961', '3555', '13820',
      '2964', '3848', '2921', '2925', '5371', '4519', '14514', '1965', '4338', '7040', '13546', '3891', '6027',
      '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989', '1981', '1976', '1764', '2152', '2155', '3184', '2092', '2093', '1913',
      '4630', '5426', '4676', '4569', '3687', '5433', '3689', '7133', '6101', '3929', '3927', '2137', '1770', '2073', '5859'
    ),
    include:
      /(سماعه بلوتوث|سماعات بلوتوث|سماعه لاسلكيه|سماعات لاسلكيه|سماعه اذن|سماعات اذن|ايربودز|شاحن سريع|شاحن لاسلكي|شواحن|باور بانك|كابل شحن|كابلات|واقي كابل|حمايه الكابلات|واقي شاشه|واقيات شاشه|ساعه ذكيه|ساعات ذكيه|سوار ذكي|ماوس|كيبورد|لوحه مفاتيح|ميكروفون|رينج لايت|ترايبود|مكبر صوت|سبيكر بلوتوث|فلاش ميموري|كارت ذاكره|بطاقه ذاكره|محول usb|لوحه العاب|bluetooth|earbud|earphone|headphone|headset|airpod|wireless\s*charg|fast\s*charg|charger|power\s*bank|charging\s*cable|usb\s*cable|type\s*c|hdmi|screen\s*protector|smart\s*watch|smartwatch|\bmouse\b|keyboard|webcam|microphone|tripod|ring\s*light|bluetooth\s*speaker|\bspeaker\b|\botg\b|usb\s*hub|sd\s*card|tws)/i,
    exclude:
      /(حافظه هاتف|حافظات هاتف|حافظات الهاتف|اغلفه الهواتف|غلاف هاتف|غطاء هاتف|اغطيه هواتف|كفر هاتف|كفر جوال|كفر ايفون|كفرات هواتف|جراب هاتف|جراب جوال|حاله الهاتف|phone\s*case|mobile\s*case|iphone\s*case|samsung\s*case|phone\s*cover|فستان|فساتين|بلوزه|بلوزات|بنطلون|بناطيل|جينز|تنوره|عبايه|حجاب|بيجامه|مكياج|احمر شفاه|ظلال عيون|فرش مكياج|مناكير|اظافر|سيروم|شامبو|عطر|مزهريه|وساده|بطانيه|مفرش|سجاده|ستاره|سكين مطبخ|قطاعه|صحن|كوب قهوه|ملابس اطفال|ملابس رجالي|ملابس نسائي|حذاء رياضي|كعب عالي|قطط|كلاب|حيوانات اليفه|صنبور|خلاط|مطحنه|مكنسه كهربائ|مكواه بخار|قلايه|للسياره|شاحن سياره|حامل.*سيار|جبل السياره|car\s*mount|car\s*charger|dress|blouse|skirt|abaya|hijab|pajama|lipstick|eyeshadow|makeup\s*brush|nail\s*polish|serum|shampoo|perfume|vase|cushion|blanket|carpet|curtain|dog|cat\s*toy|pet|blender|grinder|vacuum|steamer|sunglass|eyeglass|glasses)/i,
  },
  phone_cases: {
    // STRICTLY phone cases & mobile covers ONLY — zero electronics cables/earbuds/chargers, zero tablet/laptop bags, zero apparel/accessories
    catIdWhitelist: idSet('1925', '13520', '2276', '8954', '8955', '8956', '8957', '12755'),
    catIdBlacklist: idSet(
      '3338', '3306', '3305', '8965', '2289', '3311', '3706', '2284', '9704', '3333', '2282', '3328', '3331', '3314', '12758', // electronics non-case items
      '3341', '8963', '8964', '3007', '8832', // tablet/iPad/laptop cases & sleeves
      '4674', '9781', '13884', '3700', '3000', '3003',
      '1869', '1865', '1863', '2442', '3679', '3682', '3686', '3699', '4447', '7469', '9658', '9659', '11083', '14212', '9672', '8273', '3383',
      '3952', '3937', '3484', '3595', '1943', '1947', '1955', '4022', '3548', '4968', '4928', '4961', '3555', '13820',
      '2964', '3848', '2921', '2925', '5371', '4519', '14514', '1965', '4338', '7040', '13546', '3891', '6027',
      '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989', '1981', '1976', '1764', '2152', '2155', '3184', '2092', '2093', '1913',
      '4630', '5426', '4676', '4569', '3687', '5433', '3689', '7133', '6101', '3929', '3927', '2137', '1770', '2073', '5859'
    ),
    include:
      /(حافظه هاتف|حافظات هاتف|حافظات الهاتف|اغلفه الهواتف|غلاف هاتف|غطاء هاتف|اغطيه هواتف|كفر هاتف|كفر جوال|كفر ايفون|كفرات هواتف|كفرات جوال|جراب هاتف|جراب جوال|حاله الهاتف|phone\s*case|mobile\s*case|iphone\s*case|samsung\s*case|galaxy\s*case|redmi\s*case|xiaomi\s*case|huawei\s*case|phone\s*cover|bumper\s*case|magsafe\s*case|silicone\s*case)/i,
    exclude:
      /(سماعه بلوتوث|سماعات لاسلكيه|سماعات اذن|ايربودز|شاحن سياره|حامل.*سيار|كابل شحن|واقي كابل|حمايه الكابلات|واقي شاشه|تخزين الكابلات|ايباد|تابلت|جهاز لوحي|كمبيوتر لوحي|لابتوب|ماوس|كيبورد|لوحه مفاتيح|ساعه ذكيه|سوار ساعه|حزام ساعه|فستان|فساتين|بلوزه|بنطلون|جينز|تنوره|عبايه|حجاب|بيجامه|مكياج|احمر شفاه|ظلال عيون|فرش مكياج|مناكير|سيروم|شامبو|عطر|حذاء|سنيكرز|صندل|كعب|حقيبه يد|شنطه يد|حقيبه ظهر|مزهريه|وساده|بطانيه|خلاط|مكنسه|قطط|كلاب|لعبه|دميه|نظاره|ساعه يد|خاتم|earbud|earphone|headphone|airpod\s*case|charging\s*cable|cable\s*protector|screen\s*protector|ipad|tablet|laptop|keyboard|\bmouse\b|smart\s*watch|watch\s*band|watch\s*strap|dress|blouse|jeans|skirt|abaya|pajama|lipstick|eyeshadow|serum|shampoo|perfume|shoe|sneaker|sandal|heel|handbag|backpack|vase|pillow|blender|vacuum|cat|dog|toy|doll|sunglass|eyeglass|ring)/i,
  },
  beauty: {
    // STRICTLY: makeup, makeup brushes/sponges, face & body skincare, and contact lenses ONLY!
    catIdWhitelist: idSet('1863', '1865', '2255', '2261', '2263', '4829', '4832', '2251', '6007', '3018', '3019', '3867', '1869', '2442'),
    catIdBlacklist: idSet(
      '9672', '8273', '3383', '3679', '3682', '4447', '3686', '3699', '9658', '9659', '11083', '7469', '8989', '14212', '6227', '9545', '4455', '4859', '11996', '7993', '6374', '3581', '3207', '3740', '14020', '12842', // nails, hair tools, shampoo, racks, organizers, bathroom shelves, desk lamps, makeup bags, apparel leaks
      '7321', '7317', '6184', '2023', '2173', // toy kids makeup, kids hair accessories, manicure sets
      '3555', '3952', '13820', '13546', '3891', '5371', '4519', '7040', '14514', '1965', '4338', '2964', '6027',
      '4630', '5426', '4676', '4569', '3687', '5433', '3689', '7133', '6101',
      '3338', '3306', '3305', '2276', '2289', '8965', '3311', '3706', '2284',
      '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989', '1981', '1976',
      '1764', '2152', '2155', '2151', '2159', '2154', '3184', '2092', '2093', '1913', '1955', '4022', '1947', '1943',
      '3929', '3927', '2137', '1770', '2073', '5859' // glasses frames
    ),
    include:
      /(مكياج|تجميل|فرش مكياج|فراش مكياج|فرشاه مكياج|فراشه المكياج|فرش تجميل|اسفنجه مكياج|بيوتي بلندر|باف مكياج|احمر شفاه|ملمع شفاه|مرطب شفاه|محدد شفاه|ليب غلوس|ليب جلوس|(?:^|[\s,\-/])روج(?=$|[\s,\-/])|رموش صناعيه|رموش|ماسكارا|مسكره|ايلاينر|محدد عيون|كحل|ظلال العيون|ظلال عيون|ايشادو|باليت ظلال|حواجب|بلاشر|احمر خدود|هايلايتر|كونتور|برونزر|بودره وجه|فاونديشن|كريم اساس|كونسيلر|برايمر|مثبت مكياج|سيروم|كريم وجه|كريم جسم|زبده جسم|مرطب وجه|مرطب جسم|ماسك وجه|قناع وجه|اقنعه وجه|غسول وجه|غسول جسم|تونر|مقشر وجه|مقشر جسم|واقي شمس|مرطب بشره|لوشن جسم|عنايه بالوجه|عنايه بالبشره|عنايه بالجسم|زيت جسم|صابون وجه|صابون جسم|عدسات لاصقه|عدسات ملونه|عدسه لاصقه|عدسات تجميليه|makeup|cosmetic|makeup\s*brush|beauty\s*sponge|beauty\s*blender|lipstick|lip\s*gloss|lip\s*balm|lip\s*tint|lip\s*liner|eyelash|\blash\b|mascara|eyeliner|eyeshadow|eyebrow|blush|highlighter|contour|bronzer|foundation|concealer|primer|setting\s*spray|skincare|skin\s*care|face\s*serum|\bserum\b|face\s*mask|sheet\s*mask|cleanser|toner|moisturizer|sunscreen|body\s*lotion|body\s*butter|body\s*cream|body\s*scrub|body\s*wash|body\s*care|face\s*care|contact\s*lens|colored\s*lens|sadoer|maange|sheglam|focallure|pinkflash|lameila|otwoo|handaiyan|laikou|koec|aurany|fsjf)/i,
    exclude:
      /(العاب مكياج|مكياج العاب|مكياج للاطفال|مكياج اطفال|اظافر|ظفر|مناكير|مانيكير|باديكير|طلاء اظافر|مبرد اظافر|مثقاب اظافر|قصافه اظافر|مقص اظافر|فن الاظافر|عصا مغناطيس|فرشاه رسم الاظافر|رموز الاظافر|شعر|مشط|مكواه شعر|مجعد شعر|استشوار|سشوار|باروكه|وصلات شعر|مشابك شعر|ربطه شعر|توكه|شامبو|بلسم شعر|منظم مكياج|منظمات المكياج|رف تخزين|رف استحمام|رف حمام|حمام بدون ثقب|حقيبه مكياج|حقائب مكياج|مراه مكياج|مرايا مكياج|مصباح مكتب|مصباح led|ساعه|عطر|عطور|بادي سبلاش|معطر جسم|رذاذ الجسم|فرشاه اسنان|حلاقه|شفره حلاقه|ازاله شعر|مجوهرات|صندوق مجوهرات|شوايه|خلاط|غلايه|مكنسه|مقلاه|فرن|قطاعه بطاطس|كابل|شاحن|واقي شاشه|سماعات بلوتوث|فستان|بنطلون|جينز|حذاء|سنيكرز|لعبه سياره|ليغو|قطط|كلاب|سياره|مفك براغي|دفتر ملاحظات|قلم جاف|هودي|تي شيرت|بلوزات|دميه|مجسم انمي|حجاب|وشاح|نظاره شمس|نظارات شمس|نظاره طبيه|toy\s*makeup|pretend\s*play|nail\s*art|nail\s*brush|nail\s*polish|nail\s*file|nail\s*clipper|nail\s*drill|manicure|pedicure|press\s*on\s*nail|magnet\s*stick|gel\s*polish|hair\s*curler|hair\s*straightener|hair\s*comb|hair\s*clip|hair\s*brush|wig|shampoo|conditioner|storage\s*rack|shower\s*shelf|bathroom\s*shelf|makeup\s*organizer|makeup\s*bag|vanity\s*mirror|desk\s*lamp|perfume|fragrance|body\s*mist|toothbrush|razor|shaver|jewelry\s*box|kitchen\s*appliance|toaster|blender|vacuum|cable|charger|phone\s*case|screen\s*protector|smart\s*watch|earbud|dress|jeans|sneaker|rc\s*car|lego|dog|cat\s*collar|screwdriver|notebook|car\s*clean|doll|hijab|scarf|sunglass|eyeglass)/i,
  },
  home_decor: {
    catIdWhitelist: idSet('1947', '1955', '4022', '1957', '3548', '12198', '4968', '2306', '2519', '4928', '4961', '2314', '4624', '3370', '2310', '11534', '3439', '6710', '9341', '6483', '3465', '7790', '6536', '12024', '7875', '9407', '3381', '3386', '9545'),
    catIdBlacklist: idSet(
      '3555', '1865', '1863', '1869', '2255', '2261', '2263', '2442', '3679', '3682', '3699', '3952', '3595', '3937', '13546', '3891', '13820',
      '3338', '3306', '3305', '2276', '2289', '8965', '3311', '3706', '2284', '5371', '4519', '2964', '4338', '11083', '9659', '7469',
      '4630', '5426', '4676', '4569', '3687', '5433', '3689', '7133', '6101',
      '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989', '1764', '2152', '2155', '3184', '2092', '2093', '1913',
      '4343', '5859', '3888', '3898', '13898', '3000', '4200', '3604', '1965', '6222', '7310', '6711', '1958', '7178', '12762', '7891', '3567', '2327', '9666', '7190', '6088',
      '3587', '3581', '3544', '4609', '8273', '4447' // oven gloves, monitor desk stand, clothes storage bag, camping light
    ),
    include:
      /(ديكور منزل|ديكور جدار|زخرفي|لوحه جداريه|لوحات جداريه|رسم زخرفي|فن جداري|فنون الخط|بوستر|اطار صور|ساعه حائط|مفروشات جداريه|معلقات جداريه|زينه زخرفيه|تحفه|تحف|تمثال|مصباح طاوله|مصباح مكتب|مصباح ليلي|مصباح حائط|مصابيح مكتبيه|لمبه طاوله|اضاءه ديكور|اباجوره|نيون|ثريا|فانوس|اغطيه وسائد|غطاء وساده|وساده ديكور|كوشن|مزهريه|مزهريات|فازه|نبات صناعي|نباتات صناعيه|زهور صناعيه|ورد صناعي|اصيص|مراه جداريه|مراه ديكور|حامل شموع|شموع معطره|شموع ديكور|مبخره|فواحه|سجاده|سجاد|موكيت|ستاره|ستائر|رف تخزين|رفوف تخزين|مكتبات|طاوله اريكه|طاوله جانبيه|منضده سرير|صناديق ومنظمات تخزين|حاملات ورفوف تخزين|wall\s*art|canvas\s*print|poster|wall\s*painting|photo\s*frame|wall\s*clock|tapestry|table\s*lamp|desk\s*lamp|night\s*light|wall\s*lamp|neon\s*light|lantern|sconce|cushion\s*cover|pillow\s*cover|throw\s*pillow|throw\s*blanket|table\s*runner|\bvase\b|vases|artificial\s*plant|artificial\s*flower|planter|wall\s*mirror|decorative\s*mirror|figurine|sculpture|statue|candle\s*holder|scented\s*candle|diffuser|incense|area\s*rug|carpet|curtain|bookshelf|side\s*table|coffee\s*table|nightstand|storage\s*shelf|storage\s*rack)/i,
    exclude:
      /(فستان|فساتين|بلوزه|بنطلون|جينز|تنوره|تيشيرت|تي شيرت|هودي|بيجامه|عبايه|حجاب|مكياج|روج|احمر شفاه|ماسكارا|رموش|مناكير|جليتر الاظافر|سيروم|شامبو|مرآه مكياج|قناع وجه|مستحضرات التجميل|سماعات اذن|ايربودز|حافظه هاتف|كفر جوال|واقي شاشه|شاحن جوال|كابل|ساعه ذكيه|ساعه كوارتز|ساعه يد|حذاء|سنيكرز|كعب|شنطه يد|حقيبه ظهر|صندوق مجوهرات|سكين مطبخ|قطاعه|مقلاه|قدر|خلاط|مطحنه|مكنسه|عربه.*مطبخ|تخزين مطبخ|قفاز.*مطبخ|قفاز.*فرن|ميكروويف|تخييم|قماش لتنظيف السياره|زخرف السياره|سجاد.*سيار|قواعد اكواب.*سيار|مرآه.*سيار|مفك براغي|قطط|كلاب|حبل قفز|نظارات|سوار|خاتم|ورق ملاحظات|مخطط حلزوني|دميه|بيت الدمى|1:12|انمي|dress|blouse|jeans|skirt|t\s*shirt|hoodie|pajama|abaya|lipstick|mascara|serum|shampoo|vanity\s*mirror|face\s*mask|earbud|phone\s*case|screen\s*protector|smartwatch|sneaker|high\s*heel|backpack|jewelry\s*box|kitchen\s*knife|kitchen\s*cart|oven\s*mitt|microwave|camping|blender|vacuum|car\s*clean|car\s*ornament|screwdriver|cat|dog|jump\s*rope|doll|dollhouse|anime|sunglass|eyeglass)/i,
  },
  home: {
    catIdWhitelist: idSet('1943', '3937', '3484', '3562', '3567', '3542', '3595', '7928', '6855', '3558', '3952', '2327', '3547', '11620', '6619', '3958', '3600', '3408', '3973', '3953', '6669', '6661', '3415', '7975', '11819', '11617', '5418', '3462', '8095', '6614', '3970', '6670', '3479', '6853', '3478', '8367', '1945', '11823', '11854', '3587', '3544', '8273', '13903', '3581', '3740'),
    catIdBlacklist: idSet(
      '3555', '3699', '13546', '3679', '1755', '13820', '9659', '1955', '2442', '3891', '1869', '1865', '1863', '2255', '2261', '2263', '3682', '4447', '7469',
      '4022', '1957', '12198', '2519', '4968', '4928', '4961', '1947', '2306', '2314', '4624', '3370', '3381', '3386', '9545',
      '3338', '3306', '3305', '2276', '2289', '8965', '3311', '3706', '2284', '5371', '4519', '2964', '4338', '11083', '7040', '14514', '1965', '6027',
      '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989', '1764', '2152', '2155', '3184', '2092', '2093', '1913',
      '3411', '2959', '2941', '12585', '10562', '11798', '2924', '3000', '3001', '11086', '5274', '4653', '4514', '5506', '4162', '6311', '9781', '3866', '8438', '3568'
    ),
    include:
      /(ادوات المطبخ|ادوات الطبخ|ادوات اخري للمطبخ|اطقم ادوات الطبخ|تقطيع|مقطعه|قطاعه|سكين مطبخ|مقص مطبخ|خفاقه|مقشره|مبشره|قالب سيليكون|مقلاه|قدر|طنجره|صواني|صينيه تقديم|اطباق|صحون|صحن|فناجين|اكواب قهوه|كوب قهوه|اكواب بدون مقابض|قوارير|ترمس|حافظ حراره|ابريق|ملاعق|شوك|سفره طعام|قفاز.*مطبخ|قفاز.*فرن|منظمات الادراج|سلال تخزين|سله غسيل|رفوف وحوامل|رف.*حمام|علبه حفظ|حفظ الطعام|اكياس هواء|اغطيه اللحاف|طقم سرير|لحاف|شرشف|مفروشات سرير|منشفه حمام|مناشف|موزع صابون|ستاره حمام|ممسحه|مكنسه يدويه|فرشاه تنظيف|شماعات ملابس|منشر غسيل|مشبك غسيل|kitchen\s*tool|kitchen\s*utensil|cooking\s*utensil|baking\s*mold|spatula|peeler|chopper|grater|whisk|cutting\s*board|serving\s*tray|\btray\b|\bmug\b|coffee\s*cup|tumbler|thermos|teapot|plate|bowl|cutlery|tableware|oven\s*mitt|duvet\s*cover|bedding|bed\s*sheet|bath\s*towel|towel|soap\s*dispenser|shower\s*curtain|drawer\s*organizer|storage\s*basket|laundry\s*basket|clothes\s*hanger|drying\s*rack|\bmop\b|cleaning\s*brush|food\s*container)/i,
    exclude:
      /(فستان|فساتين|بنطلون|جينز|تنوره|عبايه|حجاب|مكياج|احمر شفاه|ماسكارا|ظلال عيون|رموش|مناكير|مبرد اظافر|قصافه اظافر|اظافر|سيروم|كريم وجه|مكواه شعر|مجعد شعر|قناع وجه|العنايه بالوجه|العنايه بالبشره|سماعات بلوتوث|ايربودز|كفر جوال|واقي شاشه|شاحن هاتف|ساعه ذكيه|حذاء رياضي|كعب|سياره تحكم|ليغو|لعبه|صندوق مجوهرات|قلاده|خاتم|سوار|تنظيف السياره|زخرف السياره|رسم زخرفي|لوحه جداريه|مزهريه|مصباح طاوله|نموذج ديكور|مفك|الحيوانات الاليفه|قطط|كلاب|هامستر|ماشيه|قبعه نوم|دراجه|تيشيرت|dress|jeans|skirt|abaya|lipstick|mascara|eyeshadow|serum|nail\s*file|nail\s*clipper|hair\s*curler|face\s*mask|earbud|phone\s*case|screen\s*protector|smartwatch|sneaker|rc\s*car|squishy|jewelry\s*box|necklace|ring|bracelet|car\s*clean|car\s*ornament|wall\s*art|vase|table\s*lamp|screwdriver|pet|cat|dog|hamster)/i,
  },
  appliances: {
    catIdWhitelist: idSet('4630', '5426', '4676', '4569', '3687', '5433', '3689', '12238', '12279', '3998', '7133', '6101', '8691', '9701', '5436', '8655', '4633', '8665', '4649', '5810', '12258', '5453', '12274', '4634'),
    catIdBlacklist: idSet(
      '3952', '3555', '2442', '4378', '5371', '7040', '1869', '13546', '3679', '1865', '1863', '2255', '2261', '2263', '3682', '3686', '4447', '13820', '11083', '9659', '3699', '14212', '7469', '4519', '3891', '2964', '4338', '6027',
      '1947', '1955', '4022', '1943', '3484', '3562', '6855', '3558', '1755', '4218', '1920', '6222',
      '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989', '1764', '2152', '2155', '3184', '2092', '2093', '1913',
      '3338', '3306', '3305', '2276', '2289', '8965', '3311', '3706', '2284',
      '3587', '3567', '12745', '7790', '7750', '8438', '7843', '7911', '6100', '6076'
    ),
    include:
      /(خلاط كهربائ|خلاطات صغيره|خلاط عصير|عصاره كهربائ|ماكينات عصاره|مطحنه كهربائ|مطاحن كهربائ|مطحنه قهوه|ماكينه قهوه|صانعه ساندويتش|صانعه وافل|صانعه قهوه|صانعه ثلج|مكنسه كهربائ|مكانس كهربائ|مكانس محموله|منافض الغبار والمكانس|مروحه محموله|مراوح محموله|مراوح الطاوله|مروحه تبريد|مكيف هواء|مدفاه|دفايه|شوايه كهربائ|قلايه هوائ|مقلاه هوائ|فرن كهربائ|ميكروويف|غلايه كهربائ|كاتل|مكواه بخار|جهاز كي بالبخار|مكابس بخاريه|طباخ كهربائ|محضره طعام|خفاقه كهربائ|ميزان مطبخ|المطبخ الكهربائ|مرطب هواء|منقي هواء|موزع ماء|مقبس ذكي|blender|juicer|electric\s*grinder|coffee\s*grinder|coffee\s*maker|espresso\s*machine|sandwich\s*maker|waffle\s*maker|toaster|electric\s*kettle|\bkettle\b|vacuum\s*cleaner|handheld\s*vacuum|car\s*vacuum|portable\s*fan|desk\s*fan|electric\s*fan|air\s*cooler|heater|air\s*fryer|electric\s*grill|microwave|garment\s*steamer|steam\s*iron|food\s*processor|electric\s*mixer|humidifier|air\s*purifier|smart\s*plug|kitchen\s*scale|sokany|konka|sulvgo)/i,
    exclude:
      /(فستان|بلوزه|بنطلون|جينز|تيشيرت|هودي|عبايه|حجاب|حذاء|شنطه|مكياج|روج|ظلال عيون|كريم|سيروم|مناكير|رموش|اظافر|مبرد اظافر|مثقاب اظافر|مقشره|قطاعه بطاطس|تقطيع البطاطس|قفازات|رف تخزين|وحده تحكم العاب|صندوق مجوهرات|قناع وجه|شفره حلاقه|مقعد دراجه|مفك|ادوات يدويه|ملصقات|قماش لتنظيف السياره|خاتم|قلاده|سوار|نظاره|قطط|كلاب|لعبه تركيب|سماعات بلوتوث|ساعه ذكيه|نبات.*اصطناعي|اوراق الاوكالبتوس|زينه معدنيه|حامل شموع|حاويات تخزين الطعام|ابريق حليب|كوب قهوه سيراميك|dress|blouse|jeans|hoodie|abaya|lipstick|eyeshadow|nail\s*polish|nail\s*file|nail\s*drill|potato\s*cutter|oven\s*mitt|gloves|storage\s*rack|game\s*controller|jewelry\s*box|face\s*mask|razor|bike\s*seat|screwdriver|sticker|car\s*clean|ring|necklace|bracelet|sunglass|cat|dog|earbud|smartwatch|candle\s*holder|artificial\s*plant)/i,
  },
  toys: {
    catIdWhitelist: idSet('3700', '7370', '2855', '2850', '7178', '7321', '2858', '11531', '7317', '6185', '7313', '6184', '13820', '7331', '7310', '5978', '5983', '7024', '7025', '12762'),
    catIdBlacklist: idSet(
      '1863', '1865', '1869', '2255', '2261', '2263', '2442', '3679', '4829', '7469', '3682', '4447', '3699', '14212', '2173', '9672',
      '3338', '3306', '3305', '2276', '2289', '8965', '3311', '2284', '3706', '3381', '3386', '4609',
      '4630', '5426', '4676', '4569', '3687', '5433', '3689', '7133', '6101',
      '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989', '1764', '2152', '2155', '3184', '2092', '2093', '1913', '2071', '2072', '2084', '2068', '2385',
      '13546', '5371', '4519', '3893', '6902', '3555', '1947', '1955', '4022', '1943', '2918', '2964', '6027'
    ),
    include:
      /(لعبه|العاب اطفال|مكعبات البناء|مكعبات تركيب|ليغو|تحكم عن بعد|سياره درفت|سياره سباق|سيارات اطفال|درون|طائره لعبه|روبوت|العاب تعليميه|مونتيسوري|دميه|دمي|عروسه|تماثيل ومجسمات|شخصيه انمي|محشو|دبدوب|قطيفه|بازل|احجيه|العاب لوحيه|ورق لعب|شطرنج|لوحات العاب|العاب فيديو|كونسول|خيمه اطفال|فقاعات|مسدس ماء|صلصال|مكياج العاب|مكياج اطفال|مطبخ الاطفال|سكويشي|متاهه مغناطيس|toy|toys|building\s*block|lego|brick|building\s*set|rc\s*car|remote\s*control|drift\s*car|drone|robot|educational\s*toy|montessori|doll|action\s*figure|playset|plush|stuffed\s*toy|teddy|puzzle|board\s*game|card\s*game|chess|maze|bubble|water\s*gun|scooter|slime|play\s*doh|dollhouse|squishy|gamepad|controller)/i,
    exclude:
      /(فستان نسائي|ملابس نسائيه|ملابس رجاليه|تي شيرت|بلوزه|بنطلون جينز|عبايه|حجاب|سيروم|فاونديشن|كونسيلر|ماسكارا|روج|شاحن هاتف|كابل usb|حمايه الكابلات|واقي شاشه|حافظه هاتف|مقلاه|خلاط|مكنسه|عطر|ساعه يد|سنيكرز|كعب عالي|حذاء|احذيه مسطحه|حقيبه يد|مانيكير|باديكير|العنايه باليدين|مصباح حائط|مصباح اسقاط|فانوس تخييم|ضوء التخييم|لعبه قطط|لعبه كلاب|مضغ كلاب|كلاب|قطط|women\s*dress|t\s*shirt|serum|foundation|concealer|mascara|lipstick|phone\s*case|screen\s*protector|usb\s*cable|blender|vacuum|perfume|high\s*heel|flat\s*shoe|manicure|pedicure|wall\s*lamp|projection\s*lamp|camping\s*light|cat\s*toy|dog\s*toy|chew\s*toy)/i,
  },
  shoes_women: {
    catIdWhitelist: idSet('3184', '1913', '4428', '1881', '1929', '1750', '1751', '3186', '3192', '4425', '12453', '12458'),
    catIdBlacklist: idSet(
      // Men's shoes
      '2092', '2093', '2094', '8596', '8598', '8599', '8608', '4429', '12415', '12463',
      // Kids' shoes
      '2069', '2071', '2072', '2075', '2084', '2086', '6255',
      // Bags, apparel, beauty, electronics, home, watches, glasses
      '1764', '2152', '2155', '2151', '2159', '2154', '2126', '4257', '2844', '4455', '1909', '4263', '4282', '9071', '2385', '2068',
      '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989', '2233',
      '1863', '1865', '1869', '2442', '3679', '4859', '3872', '3338', '3306', '3305', '2276', '1947', '1955', '4022', '1943', '3555', '3929', '3927', '2137', '1770'
    ),
    include:
      /(حذاء نسائي|احذيه نسائيه|حذاء حريمي|سنيكرز نسائي|صندل نسائي|صنادل نسائيه|كعب عالي|بوت نسائي|جزمه نسائيه|شبشب نسائي|شباشب نسائيه|سليبر نسائي|نعال نسائيه|باليرينا|احذيه نوم نسائيه|حذاء|احذيه|سنيكرز|صندل|صنادل|كعب|بوت|ابوات|جزمه|شبشب|شباشب|سليبر|لوفر|موكاسين|شحاطه|نعال|حذاء رياضي|حذاء جري|حذاء مسطح|خف منزلي|\bshoe\b|\bshoes\b|sneaker|sandal|high\s*heel|\bheels\b|\bboot\b|\bboots\b|slipper|loafer|\bmule\b|flat\s*shoe|slide|flip\s*flop|wedge|clog|espadrille|trainer|running\s*shoe|footwear|cuccoo|aumu|shuzia)/i,
    exclude:
      /(رجالي|للرجال|رجال|شبابي|اكسفورد|ديربي|اطفال|للاطفال|طفل|طفله|اولاد|ولادي|بناتي|الفتيات|فتيات|مواليد|رضع|حقيبه|شنطه|محفظه|فستان|بلوزه|بنطلون|جينز|تنوره|تيشيرت|هودي|كنزه|بلوفر|عبايه|حجاب|ساعه يد|خاتم|قلاده|نظاره|مكياج|روج|سيروم|فرش مكياج|شامبو|بلسم|رائحه صندل|صندل خشب|سماعات|كفر جوال|شاحن|مصباح|مزهريه|وساده|منظم|صندوق|رف|طاوله|جوارب|شراب|كلاب|قطط|for\s*men|mens|\bmen\b|\bman\b|male|oxford|derby|kids|child|toddler|baby|boys?|girls?|dress|blouse|jeans|skirt|hoodie|sweater|abaya|bag|wallet|watch|ring|necklace|sunglass|eyeglass|makeup|lipstick|serum|shampoo|conditioner|sandalwood|earbud|phone\s*case|lamp|vase|pillow|socks?|dog|cat)/i,
  },
  shoes_men: {
    catIdWhitelist: idSet('2092', '2093', '2094', '8596', '8598', '8599', '8608', '4429', '12415', '12463'),
    catIdBlacklist: idSet(
      // Women's shoes
      '3184', '1913', '4428', '1881', '1929', '1750', '1751', '3186', '3192', '4425', '12453', '12458',
      // Kids' shoes
      '2069', '2071', '2072', '2075', '2084', '2086', '6255',
      // Bags, apparel, beauty, electronics, home, watches, glasses
      '1764', '2152', '2155', '2151', '2159', '2154', '2126', '4257', '2844', '4455', '1909', '4263', '4282', '9071', '2385', '2068',
      '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989', '2233',
      '1863', '1865', '1869', '2442', '3679', '4859', '3872', '3338', '3306', '3305', '2276', '1947', '1955', '4022', '1943', '3555', '3929', '3927', '2137', '1770'
    ),
    include:
      /(حذاء رجالي|احذيه رجاليه|سنيكرز رجالي|حذاء رياضي رجالي|حذاء رسمي رجالي|حذاء كاجوال رجالي|صندل رجالي|شبشب رجالي|نعال رجالي|بوت رجالي|اكسفورد|ديربي|لوفر|موكاسين|حذاء|احذيه|سنيكرز|بوت|شبشب|نعال|صندل|حذاء رياضي|حذاء جري|حذاء للمشي|men'?s?\s*shoe|men'?s?\s*sneaker|men'?s?\s*boot|men'?s?\s*sandal|men'?s?\s*loafer|oxford|derby|running\s*shoe|sneaker|casual\s*shoe|footwear|new\s*balance|camel\s*crown|kaxa|starnovo)/i,
    exclude:
      /(نسائي|نسائيه|للنساء|نساء|حريمي|كعب|كعب عالي|باليرينا|ويدج|اطفال|للاطفال|طفل|طفله|اولاد|ولادي|بناتي|الفتيات|فتيات|مواليد|رضع|حقيبه|شنطه|محفظه|فستان|بلوزه|بنطلون|جينز|تنوره|تيشيرت|هودي|كنزه|بلوفر|عبايه|حجاب|ساعه يد|خاتم|قلاده|نظاره|مكياج|روج|سيروم|فرش مكياج|شامبو|بلسم|رائحه صندل|صندل خشب|سماعات|كفر جوال|شاحن|مصباح|مزهريه|وساده|منظم|صندوق|رف|طاوله|جوارب|شراب|كلاب|قطط|women|woman|ladies|female|high\s*heel|\bheels\b|pump|wedge|ballerina|kids|child|toddler|baby|boys?|girls?|dress|blouse|jeans|skirt|hoodie|sweater|abaya|bag|wallet|watch|ring|necklace|sunglass|eyeglass|makeup|lipstick|serum|shampoo|conditioner|sandalwood|earbud|phone\s*case|lamp|vase|pillow|socks?|dog|cat)/i,
  },
  bags: {
    catIdWhitelist: idSet('1764', '2152', '2155', '2151', '2159', '2154', '2126', '2129', '4257', '2844', '4455', '1909', '4263', '4282', '9071', '2385', '2068', '6024', '4456', '11104', '4457', '8831', '3578', '13343', '13341', '4467', '4259'),
    catIdBlacklist: idSet(
      '3555', '1865', '1863', '1869', '2255', '2261', '2263', '2442', '3679', '3682', '3699', '4447', '7469', '11083', '9659',
      '3952', '3937', '3484', '3595', '1943', '1947', '1955', '4022', '3548', '4968',
      '13820', '7370', '2855', '4338', '4343', '4378', '5371', '4519', '13546', '3893', '6902', '13888',
      '2964', '3848', '2921', '2925', '2982', '7040', '14514', '1965', '6027',
      '3338', '3306', '3305', '2276', '2289', '8965', '3311', '3706', '2284',
      '3184', '2092', '2093', '1913', '2072', '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989',
      '12020', '6185', '12640', '2960', '14347', '2961', '11416', '10459', '14510', '7321', '12767',
      '11085', '3866', '2470', '8242', '9076', '6716', '5438', '3572', '4871', '3544', '8438', '8026', '4583', '3939', '7842', '6085', '7593', '2328',
      '3929', '3927', '2137', '1770', '2073', '5859', '3207', '13356'
    ),
    include:
      /(حقيبه|حقائب|شنطه|شنط|محفظه|محافظ|حامل بطاقات|كروس بودي|كروسبودي|باك باك|توت باج|كلتش|كيس تسوق|حقيبه يد|حقيبه كتف|حقيبه ظهر|حقيبه سفر|حقيبه مكياج|حقيبه خصر|حقيبه لابتوب|حقيبه دافل|حقيبه مدرسيه|\bbag\b|\bbags\b|handbag|purse|tote\s*bag|\btote\b|crossbody|shoulder\s*bag|backpack|clutch|wallet|card\s*holder|satchel|duffel|luggage|suitcase|travel\s*bag|fanny\s*pack|waist\s*bag|messenger\s*bag|laptop\s*bag|makeup\s*bag|cosmetic\s*bag|pouch|shilan|bagsmart|lovevook|mva)/i,
    exclude:
      /(صندوق مجوهرات|منظم مكياج|فرش مكياج|فراش مكياج|قناع وجه|اظافر|مبرد اظافر|قطاعه بطاطس|شفره حلاقه|سكويشي|حبل مقاومه|ادوات تمارين|مفك براغي|ادوات يدويه|مقود حيوانات|طوق كلب|حيوانات اليفه|حامل حيوانات|مطبخ الاطفال|مكياج لعب|خيمه لعب|سلم الرشاقه|تخزين السياره|مقعد السياره|زجاجه مياه|كم زجاجه|ملصقات|ستيكرات|قماش لتنظيف|مجفف ملابس|شبكه غسيل|مشابك الغسيل|سله غسيل|شماعه ملابس|رف معاطف|حامل سكاكين|حامل هاتف.*جيتار|بخاخ عطر|العنايه بالبشره|تنظيف الوجه|تدليك الوجه|بطاقه تتبع|حذاء|احذيه|سنيكرز|صندل|كعب|بوت|شبشب|فستان|بلوزه|بنطلون|جينز|تنوره|تيشيرت|هودي|عبايه|حجاب|ساعه ذكيه|ساعه يد|خاتم|قلاده|سوار|سماعات|كفر جوال|شاحن|واقي شاشه|مصباح|مزهريه|وساده|مقلاه|خلاط|jewelry\s*box|makeup\s*brush|face\s*mask|nail|potato\s*cutter|razor|squishy|resistance\s*band|screwdriver|pet\s*leash|pet\s*carrier|collar|sticker|laundry\s*bag|clothes\s*dryer|coat\s*rack|knife\s*holder|play\s*tent|perfume|shoe|sneaker|sandal|heel|boot|slipper|dress|blouse|jeans|skirt|hoodie|abaya|watch|ring|necklace|earbud|phone\s*case|lamp|vase|pillow|blender|dog\s*bag|cat\s*carrier)/i,
  },
  watches_jewelry: {
    // STRICTLY watches (non-smart) & jewelry — NO eyewear/glasses!
    catIdWhitelist: idSet('1920', '4200', '6222', '4218', '1755', '1756', '1759', '3555', '4211', '4207', '3031'),
    catIdBlacklist: idSet(
      '3929', '3927', '2137', '1770', '2073', '5859', '5351', // ALL glasses/eyewear moved to 'glasses' department
      '3338', '3306', '3305', '2276', '2289', '8965', '3311', '3706', '2284',
      '1863', '1865', '1869', '2255', '2261', '2263', '2442', '3679', '3682', '4447', '7469',
      '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989',
      '1764', '2152', '2155', '3184', '2092', '2093', '1913', '1947', '1955', '4022', '1943', '3595', '3937', '13546', '5371',
      '2023', '12842', '3701', '12797',
      '2963', '9472', '2902', '3891', '13894', '13890', '6711', '3888', '11548', '8199', '4507', '3663', '4346', '5230', '4259', '3003', '11996', '7993', '6374', '3581' // car steering cover & desk organizers
    ),
    include:
      /(ساعه يد|ساعه كوارتز|ساعات كوارتز|ساعات يد|خاتم|خواتم|اطقم خواتم|سوار|اساور|قلاده|قلائد|عقد|عقود|سلسله|سلاسل|اقراط|قرط|حلق|خلخال|بروش|مجوهرات|صناديق المجوهرات|صندوق مجوهرات|تاج|طقم مجوهرات|quartz\s*watch|wrist\s*watch|\bwatch\b|\bwatches\b|\bring\b|\brings\b|bracelet|bangle|necklace|pendant|chain|choker|earring|anklet|brooch|jewelry|jewellery|crown|tiara|cuff|locket|naviforce|curren|poedagar|lige|skmei|olevs)/i,
    exclude:
      /(نظاره|نظارات|شمسيه|طبيه|ساعه ذكيه|ساعات ذكيه|ساعه حائط|ساعات حائط|فستان|بلوزه|بنطلون|جينز|تيشيرت|هودي|بيجامه|حذاء|سنيكرز|شنطه يد|حقيبه|شنطه|محفظه هاتف|محافظ هاتف|مكياج|روج|سيروم|كريم|شامبو|سماعات|كفر جوال|شاحن|مصباح|مزهريه|وساده|مقلاه|اكسسوارات شعر|مشابك شعر|ربطه شعر|تصفيف الشعر|ملابس داخليه|حراريه|لانجري|اطفال|طفل|طفله|قطط|قطه|كلب|كلاب|حيوانات اليفه|طوق|مقود|سياره|سيارات|عجله القياده|دركسيون|كماشه|زراديه|مثقاب|ثاقب|صنع المجوهرات|صناعه المجوهرات|ادوات يدويه|1:12|بيت الدمى|دميه|لياقه|يوجا|رياضيه|تمارين|مقاومه|sunglass|eyeglass|glasses|eyewear|optical|smart\s*watch|smartwatch|wall\s*clock|dress|blouse|jeans|hoodie|pajama|sneaker|lipstick|serum|shampoo|earbud|phone\s*case|phone\s*wallet|crossbody|handbag|hair\s*accessor|hair\s*clip|hair\s*styl|underwear|thermal|kids|toddler|cat|dog|pet|collar|car\s*accessory|car\s*ornament|steering\s*wheel|rearview|plier|hand\s*drill|jewelry\s*making|dollhouse|yoga|fitness|resistance\s*band)/i,
  },
  glasses: {
    // Dedicated Eyewear department: sunglasses, optical frames, blue-light & reading glasses ONLY
    catIdWhitelist: idSet('3929', '3927', '2137', '1770', '2073', '5859'),
    catIdBlacklist: idSet(
      '5351', // motorcycle/ski goggles
      '1920', '6222', '4200', '4218', '1755', '1756', '1759', '3555', '4211', '4207', '3031', // watches & jewelry
      '1863', '1865', '1869', '2255', '2261', '2263', '2442', '4829', '3679', '3682', '4447', '9672', '8273', '3383',
      '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989', '1764', '2152', '2155', '3184', '2092', '2093', '1913',
      '3338', '3306', '3305', '2276', '2289', '4630', '5426', '3689', '1947', '1955', '4022', '1943', '2964', '13546', '5371', '6027', '7370'
    ),
    include:
      /(نظاره|نظارات|شمسيه|طبيه|بلو لايت|مضاد.*الازرق|حمايه.*الاشعه|اطار نظاره|إطار نظاره|عدسات مستقطبه|بولارايزد|sunglass|eyeglass|glasses|eyewear|optical\s*frame|blue\s*light\s*glass|reading\s*glass|polarized|glamine|sojos|feisedy|dubery|aoron)/i,
    exclude:
      /(عدسات لاصقه|عدسات ملونه|عدسه لاصقه|تزلج|دراجه ناريه|موتوسيكل|سباحه|ساعه|ساعات|خاتم|قلاده|سوار|اقراط|حلق|فستان|بلوزه|بنطلون|جينز|تيشيرت|هودي|حذاء|سنيكرز|حقيبه|شنطه|محفظه|مكياج|روج|سيروم|كفر جوال|شاحن|سماعات|سياره|مصباح|مزهريه|قطط|كلاب|لعبه|contact\s*lens|colored\s*lens|ski\s*goggle|motorcycle|motorbike|swim\s*goggle|watch|ring|necklace|bracelet|earring|dress|blouse|jeans|hoodie|shoe|sneaker|bag|wallet|lipstick|serum|phone\s*case|charger|earbud|cat|dog|toy)/i,
  },
  sports: {
    catIdWhitelist: idSet('4343', '1895', '3568', '5337', '3566', '2452', '5235', '2447', '2172', '12691', '5274', '4338', '4378', '2450', '5267', '5115', '5114', '4358', '3207', '13356'),
    catIdBlacklist: idSet(
      '1863', '1865', '1869', '2255', '2261', '2263', '2442', '3679', '4829', '7469', '3682', '4447',
      '3025', '3026', '1924', '12476', '1955', '4022', '1947', '3555', '4630', '5426', '3689', '13546', '5371', '2964', '14514', '1965',
      '14037', '6454', '12797', '14023', '2005', '2108', '2117', '1980', '2129', '1764', '2152', '2155', // casual tee & handbags
      '11602', '1967', '3496', '3929', '3927', '2137', '1770'
    ),
    include:
      /(طقم رياضي|بدلات رياضيه|ملابس رياضيه|تيشيرتات رياضيه|شورت رياضي|شورتات كره|قميص كره|ليغينغ رياضي|جيم|لياقه|يوجا|بيلاتس|ادوات تمارين|حبال قفز|حبل قفز|حبل مقاومه|دمبل|بساط يوجا|حصيره يوجا|مشد رياضي|قفازات جيم|تدريب قوه القبضه|تخييم|فوانيس تخييم|مصباح التخييم|خيمه|زجاجه رياضيه|زجاجات مياه|حقيبه اللياقه|حقيبه الخصر الرياضيه|دراجه هوائيه|مصابيح اماميه للدراجات|خوذه دراجه|سباحه|نظاره سباحه|كره قدم|كره سله|كره قاعده|تنس|ملاكمه|sports|sportswear|activewear|gym|fitness|workout|yoga|pilates|resistance\s*band|dumbbell|jump\s*rope|camping|tent|hiking|cycling|bicycle|\bbike\b|helmet|swimming|soccer|basketball|baseball|tennis|boxing|athletic|legging|glowmode|coreblaze)/i,
    exclude:
      /(فستان سهره|عبايه|حجاب|مكياج|احمر شفاه|ظلال عيون|فرش مكياج|مناكير|سيروم|رموش|مزهريه|لوحه جداريه|شموع|ستاره|سجاده صلاه|خلاط|مقلاه|قطط|كلاب|لعبه تركيب|دفتر|قلم|اطفال|طفل|طفله|اولاد|بنات|رضع|مواليد|ملابس داخليه|لانجري|حقيبه مربعه|شنطه يد|حقيبه يد|كروس بودي|زجاجه.*زيت|بخاخ.*زيت|سكين|مقشره|مطبخ|ادوات مائده|اطباق ورقيه|حفلات|evening\s*dress|abaya|lipstick|eyeshadow|makeup|nail\s*polish|serum|vase|wall\s*art|candle|blender|notebook|kids|toddler|baby|newborn|girls|boys|underwear|lingerie|handbag|crossbody|purse|oil\s*spray|olive\s*oil|vegetable\s*knife|peeler|tableware|disposable\s*plate|kitchen)/i,
  },
  auto: {
    catIdWhitelist: idSet('13546', '3000', '4519', '5371', '3893', '4674', '13884', '6902', '9781', '11086', '13888', '4477', '2999', '3003', '4514', '4507', '5351'),
    catIdBlacklist: idSet(
      '7370', '2855', '2850', '13820',
      '8199', '4653', '3891', '2310', '4358',
      '1863', '1865', '1869', '2255', '2261', '2263', '2442', '3679', '4829', '7469', '4447', '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989',
      '1764', '2152', '2155', '3184', '2092', '2093', '1913', '2964', '3848', '3555', '3929', '3927', '2137', '1770'
    ),
    include:
      /(تنظيف السياره|منظمات ظهر مقعد السياره|تخزين السياره|فجوات مقعد السياره|شاحن سياره|شاحن لاسلكي للسياره|حامل جوال سياره|حامل هاتف.*سيار|اكسسوارات الكترونيه للسياره|مقود سياره|عجله القياده|دركسيون|معطر سياره|ممسحه سياره|غسيل سياره|مظله سياره|شمسيه سياره|غطاء سياره|دواسه سياره|اضاءه سياره|عداد السرعه|مفك براغي|مفكات كهربائيه|اطقم ادوات يدويه|مفتاح ربط|شوكه الربط|كماشه|زراديه|شريط قياس|مثقاب كهربائ|دريل|عده صيانه|اطار سياره|دراجه ناريه|car\s*clean|car\s*organizer|seat\s*gap|car\s*charger|car\s*mount|car\s*accessory|automotive|dashboard|steering\s*wheel|seat\s*cover|windshield|wiper|tire|wrench|screwdriver|plier|tool\s*set|toolkit|drill|hammer|tape\s*measure|motorcycle|motorbike)/i,
    exclude:
      /(لعبه سياره|سياره تحكم|سيارات اطفال|سياره درفت|مجوهرات|زراديات المجوهرات|كماشه المجوهرات|حرفه ارنب|ارنب حرفي|دميه|فستان|بلوزه|بنطلون|جينز|تنوره|عبايه|حجاب|مكياج|روج|ظلال عيون|فرش مكياج|مناكير|سيروم|شامبو|عطر|حذاء كعب|صندل|شنطه يد نسائيه|قطط|كلاب|وساده سرير|بطانيه|toy\s*car|rc\s*car|remote\s*control|jewelry\s*plier|craft\s*rabbit|dress|blouse|jeans|skirt|abaya|lipstick|eyeshadow|makeup|nail\s*polish|serum|shampoo|high\s*heel|cat|dog)/i,
  },
  office: {
    catIdWhitelist: idSet('1965', '3916', '4148', '1966', '4149', '7994', '4144', '1964', '2271', '3675', '3677', '14514', '7040', '6027', '14568', '12337', '12339', '3908', '11994', '3680', '3918', '3922', '7993', '11996', '6374'),
    catIdBlacklist: idSet(
      '9545', '3544', '4447', '8273', // cosmetic/clothes organizers
      '1863', '1865', '1869', '2255', '2261', '2263', '2442', '3679', '4829', '7469', '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989',
      '1764', '2152', '2155', '3184', '2092', '2093', '1913', '3338', '3306', '3305', '2276', '4630', '5426', '3689', '2964', '3555', '13546', '3604', '3929', '3927', '2137', '1770'
    ),
    include:
      /(قرطاسيه|ادوات مكتبيه|دفتر|دفاتر|مخططات|مذكره|مفكره|اجنده|كراسه|ورق ملاحظات|قلم جل|اقلام تحديد|اقلام تلوين|اقلام رصاص|قلم رصاص|اقلام ماركر|هايلايتر|ماركر|ممحاه|مساحه|مبراه|مسطره|ملف اوراق|مجلد حفظ|جيوب ملفات|منظم مكتب|حامل اقلام|مشابك ورق|دباسه|دبابيس|خرامة|واشي تيب|ستيكرات|ملصقات|مقص ورق|قاطع ورق|اله حاسبه|سبوره|مقلمه|stationery|notebook|journal|diary|planner|notepad|sticky\s*note|gel\s*pen|ballpoint|pencil|marker|highlighter|ruler|eraser|sharpener|folder|binder|desk\s*organizer|pen\s*holder|stapler|paper\s*clip|washi|sticker|calculator|whiteboard|pencil\s*case|office\s*suppl|school\s*suppl)/i,
    exclude:
      /(مستحضرات التجميل|تخزين الملابس|مكياج|روج|ظلال عيون|فرش مكياج|ماسكارا|مناكير|سيروم|شامبو|فستان|بلوزه|بنطلون|جينز|تنوره|تيشيرت|هودي|عبايه|حجاب|حذاء|سنيكرز|كعب|سماعات|ايربودز|كفر جوال|شاحن|مقلاه|خلاط|قطط|كلاب|هدايا حفله|حفلات صغيره|cosmetic|clothes\s*storage|party\s*favor|dress|blouse|jeans|skirt|hoodie|abaya|lipstick|eyeshadow|mascara|makeup\s*brush|nail\s*polish|serum|shampoo|sneaker|heel|earbud|phone\s*case|blender)/i,
  },
  pets: {
    catIdWhitelist: idSet('2964', '3848', '2921', '2925', '12585', '2982', '2959', '2912', '2924', '2941', '2961', '14292', '2960', '11794', '2918', '2927', '2963', '2890', '2898', '12588', '14335'),
    catIdBlacklist: idSet(
      '2068', '2385', '2129', '4799', '13356', // handbags with cat prints, baby hats, bike bags
      '1863', '1865', '1869', '2255', '2261', '2263', '2442', '3679', '4829', '7469', '4447', '3025', '3026', '1924', '12476', '1733', '1934', '1880', '1738', '1979', '1980', '1989',
      '1764', '2152', '2155', '3184', '2092', '2093', '1913', '3338', '3306', '3305', '2276', '4630', '5426', '3689', '3555', '13546', '5371', '3929', '3927', '2137', '1770'
    ),
    include:
      /(حيوانات اليفه|قطط|قطه|كلب|كلاب|مقاود قياسية|مقاود قابله للسحب|مقود|لجام حيوانات|طوق كلب|طوق قطه|اشجار لعب للقطط|برج قطط|العاب خدش للقطط|خداشه|سرير حيوانات|حصيره حيوانات|حصيره فرش قطط|تقديم الطعام حيوانات|اوعيه الحيوانات|وعاء.*حيوانات|مزيل شعر الحيوانات|ملحقات تنظيف حيوانات|امشاط وفرش شعر حيوانات|حاملات الحيوانات|اغطيه مقاعد الحيوانات|حفاضات كلاب|بوت للكلاب|لعبه قطط|لعبه كلاب|مضغ كلاب|صندوق رمل|حوض سمك|قفص طيور|pet\s*bed|pet\s*bowl|pet\s*carrier|pet\s*grooming|pet\s*leash|cat\s*tree|cat\s*scratcher|cat\s*toy|dog\s*toy|dog\s*leash|dog\s*collar|cat\s*collar|harness|litter\s*box|aquarium|fish\s*tank|bird\s*cage|hamster|catnip|chew\s*toy)/i,
    exclude:
      /(حقيبه كروس|كروس بودي|حقيبه يد|شنطه يد|محفظه|فستان نسائي|ملابس نسائيه|ملابس رجاليه|جينز|تنوره|عبايه|حجاب|مكياج|روج|ظلال عيون|ماسكارا|رموش|مناكير|سيروم|شامبو بشره|كريم وجه|سماعات|ايربودز|كفر جوال|شاحن|حمايه الكابلات|واقي شاشه|ساعه ذكيه|سنيكرز|كعب|مقلاه|خلاط|crossbody|handbag|purse|wallet|women\s*dress|jeans|skirt|abaya|lipstick|eyeshadow|mascara|nail\s*polish|serum|earbud|phone\s*case|screen\s*protector|smartwatch|sneaker|high\s*heel|blender)/i,
  },
  women: {
    // STRICTLY women's clothing — zero men's clothes, zero kids, zero shoes/bags/accessories/modest-dup/plussize-dup
    catIdWhitelist: idSet('1733', '1734', '1735', '1738', '1740', '1773', '1780', '1880', '1928', '1934', '2223', '2270', '2338', '2977', '3051'),
    catIdBlacklist: new Set([
      ...SHARED_APPAREL_NOISE_CATS,
      // ALL men's clothing catIds
      '1974', '1976', '1977', '1979', '1980', '1981', '1983', '1984', '1985', '1987', '1988', '1989',
      '2447', '2449', '2450', '2452', '4294', '4319', '4324', '5115', '5121', '8869', '9034', '9042', '13777',
      // Kids, teen girls & non-garment leaks
      '4259', '2065', '14039', '14038', '14037', '14023', '14020', '14048', '14040', '14028', '2108', '2016', '6445', '6447', '6454', '6466', '6468', '4764', '4767', '2382',
      '4301', '6516', '5905', '2176', '1872', '13781', '2474', '1929', '7931', '13745', '2233',
      // Shoes (women, men & kids)
      '1750', '1751', '1881', '1913', '2069', '2071', '2072', '2075', '2084', '2086', '2092', '2093', '2094', '3184', '3186', '3192', '4425', '4428', '4429', '6146', '6255', '8596', '8598', '8599', '8608', '12415', '12453', '12458', '12463',
      // Bags & wallets
      '1764', '1909', '2068', '2126', '2129', '2151', '2152', '2154', '2155', '2159', '2385', '2844', '4257', '4263', '4282', '4455', '4467', '9071',
      // Watches, jewelry & eyewear
      '1755', '1756', '1759', '1770', '1920', '2073', '2137', '3031', '3555', '3927', '3929', '4200', '4207', '4211', '4218', '5859', '6222', '6228',
    ]),
    include:
      /(فستان|فساتين|بلوزه|بلوزات|بلايز|قميص نسائ|قمصان نسائ|تي شيرت نسائ|تيشيرت نسائ|تنوره|تنانير|بنطلون نسائ|بناطيل نسائ|سروال نسائ|سراويل نسائ|جينز نسائ|ليغينغ|ليقنز|شورت نسائ|جاكيت نسائ|معطف نسائ|بليزر نسائ|بالطو|كارديغان|كارديجان|هودي نسائ|سويتر نسائ|بلوفر نسائ|بيجامه نسائ|بيجامات نسائ|بوديسوت|جمبسوت|يونيتارد|رومبر|لانجري|حماله صدر|حمالات صدر|ملابس سباحه نسائ|ملابس علويه نسائ|ملابس داخليه نسائ|ملابس منزليه نسائ|ملابس نوم نسائ|مشد|مشدات|كاميسول|تانك|توب|طقم منسق|اطقم منسقه|\bwomen'?s?\b.*\b(dress|top|blouse|skirt|pants|jeans|shorts|sweater|hoodie|jacket|coat|pajama|set|shirt)\b|blouse|skirt|legging|cardigan|lingerie|jumpsuit|romper|unitard|bikini|bodysuit|camisole|dazy|emery\s*rose|motf|frenchy|ezwear|honeyspot|islasuriya|linhara)/i,
    exclude:
      /(رجالي|رجاليه|للرجال|رجال|شبابي|بوكسر|ترنك|بريف|manfinity|vientiro|coreblaze|sumwon|kovsee|himland|calvornis|courvante|liftille|للاطفال|اطفال|طفل|طفله|بناتي|فتاه صغيره|فتيات صغيرات|فتيات مراهقات|اولاد|ولادي|مواليد|رضع|حذاء|احذيه|صندل|صنادل|سنيكرز|كعب|بوت|ابوات|جزمه|شبشب|شباشب|سليبر|لوفر|تزلج|حقيبه|حقائب|شنطه|شنط|محفظه|محافظ|ظهر|كروسبودي|ساعه|ساعات|خاتم|خواتم|سوار|اساور|قلاده|قلائد|عقد|اقراط|قرط|حلق|خلخال|بروش|مجوهرات|نظاره|نظارات|تاج|جورب|جوارب|شراب|قبعه|قبعات|كاب|وشاح|شال|حزام|احزمه|قفاز|قفازات|قناع|اقنعه|ربطه عنق|مقص|خياط|مظله|صناديق تخزين|صندوق تخزين|منظم تخزين|رذاذ الجسم|بادي سبلاش|عطر|علاج شعر|بخاخ.*شعر|العنايه بالشعر|تصفيف الشعر|اكسسوارات شعر|مشابك شعر|ربطه شعر|حافظه هاتف|حامل هاتف|كفر جوال|واقي شاشه|شاحن|كابل|حمايه الكابلات|سماعات بلوتوث|ماوس|كيبورد|مقلاه|خلاط|مكنسه|مزهريه|لوحه جداريه|مصباح طاوله|قطط|كلاب|سياره|مفك|دفتر|قلم|مكياج|اظافر|رموش|for\s*men|mens|\bmen'?s\b|\bman\b|\bmale\b|boxer|briefs?|trunk|boys?|girls?|toddler|baby|newborn|shoe|sandal|heel|boot|sneaker|slipper|loafer|footwear|bag|purse|backpack|wallet|crossbody|tote|clutch|watch|ring|bracelet|necklace|earring|anklet|brooch|jewelry|jewellery|sunglass|eyewear|eyeglass|socks?|\bhat\b|\bcap\b|beanie|scarf|shawl|belt|glove|mask|scissors|storage\s*box|organizer|hair\s*clip|hair\s*accessor|hair\s*treatment|hair\s*spray|body\s*mist|perfume|phone\s*case|phone\s*wallet|screen\s*protector|charger|cable|earbud|smartwatch|keyboard|mouse|blender|vacuum|vase|wall\s*art|dog|cat|screwdriver|lipstick|nail)/i,
  },
  men: {
    // STRICTLY men's clothing — zero women's clothes, zero kids, zero shoes/bags/accessories/stationery
    catIdWhitelist: idSet('1974', '1976', '1977', '1979', '1980', '1981', '1983', '1984', '1985', '1987', '1988', '1989', '2449', '3872', '4294', '4319', '4324', '5121', '8869', '9034', '9042', '13777'),
    catIdBlacklist: new Set([
      ...SHARED_APPAREL_NOISE_CATS,
      // ALL women's, modest & plussize clothing catIds
      '12475', '12476', '12478', '14480', '2005', '1733', '1734', '1735', '1738', '1740', '1773', '1780', '1880', '1889', '1890', '1891', '1893', '1928', '1934', '2223', '2233', '2270', '2338', '2351', '2492', '2977', '2987', '3025', '3026', '3051', '1924',
      '6730', '2117', '1939', '1940', '3130', '3131', '6311', '2055', '3178', '9132', '9549', '13400', '13401',
      // Kids
      '2016', '2108', '4764', '4767', '6445', '6447', '6450', '6454', '6466', '6468', '14020', '14023', '14028', '14037', '14038', '14039', '14040', '14048',
      // Socks, accessories, masks, braces, beauty, car, motorcycle, laptop, fitness, stationery
      '4308', '12797', '12842', '12889', '5096', '4393', '3663', '3003', '4920', '2476', '12681', '9672', '2474', '4353', '5228', '2137', '5870', '5863', '6027',
      // Shoes (women, men & kids)
      '1750', '1751', '1881', '1913', '2069', '2071', '2072', '2075', '2084', '2086', '2092', '2093', '2094', '3184', '3186', '3192', '4425', '4428', '4429', '6146', '6255', '8596', '8598', '8599', '8608', '12415', '12453', '12458', '12463',
      // Bags & wallets
      '1764', '1909', '2068', '2126', '2129', '2151', '2152', '2154', '2155', '2159', '2385', '2844', '3207', '4257', '4259', '4263', '4281', '4282', '4455', '4467', '9071', '9891',
      // Watches, jewelry & eyewear
      '1755', '1756', '1759', '1770', '1920', '2073', '3031', '3555', '3927', '3929', '4200', '4207', '4211', '4218', '5859', '6222', '6228',
    ]),
    include:
      /(قميص رجال|قمصان رجال|تي شيرت رجال|تيشيرت رجال|تيشيرتات رجال|بولو رجال|بنطلون رجال|بناطيل رجال|سروال رجال|سراويل رجال|جينز رجال|كارجو|شورت رجال|شورتات رجال|هودي رجال|ستره رجال|جاكيت رجال|معطف رجال|سويتر رجال|بلوفر رجال|بوكسر|ترنك|بريف|بدله رجال|بيجامه رجال|ملابس داخليه رجال|ملابس خارجيه رجال|ملابس عربيه رجال|ملابس منزليه رجال|\bmen'?s?\b.*\b(shirt|tee|polo|jeans|cargo|shorts|hoodie|sweater|jacket|coat|trousers|pants|boxer|brief|trunk|pajama|suit|tracksuit)\b|boxer|briefs?|trunk|manfinity|vientiro|sumwon|kovsee|himland|calvornis|courvante|liftille)/i,
    exclude:
      /(نسائي|نسائيه|نسائى|للنساء|للنسائ|نساء|سيدات|للسيدات|حريمي|انثوي|انثي|فستان|فساتين|فتاه|فتيات|تنوره|تنانير|بلوزه|بلوزات|بلايز نسائ|لانجري|حماله صدر|كاميسول|بيكيني|عبايه|حجاب|dazy|emery\s*rose|motf|frenchy|ezwear|honeyspot|islasuriya|linhara|al\s*najma|mulvari|graceveil|skyraze|اطفال|طفل|طفله|اولاد|ولادي|بنات|بناتي|مواليد|رضع|حذاء|احذيه|صندل|صنادل|سنيكرز|كعب|بوت|ابوات|جزمه|شبشب|شباشب|سليبر|لوفر|تزلج|رحلات|اكسفورد|ديربي|حقيبه|حقائب|شنطه|شنط|محفظه|محافظ|ظهر|كروسبودي|ساعه|ساعات|خاتم|خواتم|سوار|اساور|قلاده|قلائد|عقد|اقراط|قرط|حلق|خلخال|بروش|مجوهرات|نظاره|نظارات|جورب|جوارب|شراب|قبعه|قبعات|كاب|وشاح|شال|حزام|احزمه|قفاز|قفازات|قناع|اقنعه|دعامه ركبه|عجله القياده|دراجه|دراجات|كمبيوتر محمول|لابتوب|اقلام|قلم|قرطاسيه|اكريليك|ماركر|دفتر|سيراميك|مكياج|روج|ظلال عيون|فرش مكياج|ماسكارا|مناكير|رموش|تصفيف الشعر|شمع.*شعر|فرشاه.*شعر|مشط|بخاخ.*شعر|العنايه بالاظافر|مانيكير|باديكير|قصافه اظافر|مبرد اظافر|عطر|سيروم|كريم وجه|قناع وجه|حبل مقاومه|احزمه المقاومه|مقوي قبضه|تمارين|يوجا|دمبل|حافظه هاتف|حامل هاتف|كفر جوال|واقي شاشه|شاحن|سماعات بلوتوث|خلاط|مكنسه|مزهريه|قطط|كلاب|\bwomen'?s?\b|\bwoman\b|\bladies\b|\bfemale\b|dress|skirt|blouse|lingerie|bra|camisole|bikini|abaya|hijab|kids|toddler|baby|newborn|girls?|boys?|shoe|sandal|heel|boot|sneaker|slipper|loafer|footwear|oxford|derby|bag|purse|backpack|wallet|crossbody|tote|clutch|watch|ring|bracelet|necklace|earring|anklet|brooch|jewelry|jewellery|sunglass|eyewear|eyeglass|socks?|\bhat\b|\bcap\b|beanie|scarf|shawl|belt|glove|mask|knee\s*brace|steering|motorcycle|laptop|gel\s*pen|marker|acrylic|stationery|lipstick|eyeshadow|makeup|mascara|hair\s*wax|hair\s*spray|hair\s*comb|hair\s*styl|manicure|pedicure|nail\s*care|nail\s*clipper|perfume|serum|face\s*mask|resistance\s*band|grip\s*strengthener|yoga|dumbbell|phone\s*case|screen\s*protector|charger|earbud|blender|vacuum|vase|cat|dog)/i,
  },
  kids: {
    // STRICTLY kids/baby clothing & sleepwear — NO toys, NO bags, NO shoes!
    catIdWhitelist: idSet('4767', '13044', '2108', '4764', '2008', '3021', '6450', '6447', '6454', '6466', '6468', '13046', '13053', '14014', '14020', '14023', '14038', '2000', '2005', '2016', '2088', '4799'),
    catIdBlacklist: new Set([
      ...SHARED_APPAREL_NOISE_CATS,
      // NO bags!
      '2385', '2068', '1764', '2152', '2155', '2151', '2159', '2154', '2126', '2129', '2844', '4257', '4259', '4455', '4467',
      // NO shoes!
      '2069', '2071', '2072', '2075', '2084', '2086', '6255', '3184', '2092', '2093', '1913', '4428',
      // NO toys!
      '3700', '7370', '2855', '2850', '7178', '7321', '2858', '11531', '7317', '6185', '7313', '6184', '13820', '7331', '7310', '5978', '5983', '7024', '7025',
    ]),
    include:
      /(ملابس اطفال|طقم اطفال|بيجامه اطفال|فستان بنات|ملابس اولاد|ملابس بنات|ملابس مواليد|ملابس رضع|رومبر|بوديسوت|سالوبيت|اطفال|للاطفال|طفل|طفله|فتاه صغيره|طفل صغير|طفله صغيره|حديثي الولاده|مواليد|رضع|رضيع|بيبي|جوارب.*اطفال|kids\s*cloth|boys?\s*set|girls?\s*dress|toddler|newborn|infant|romper|bodysuit|onesie|baby\s*cloth|kids\s*pajama)/i,
    exclude:
      /(حقيبه|حقائب|شنطه|ظهر|كروس بودي|مدرسيه|محفظه|حذاء|احذيه|صندل|صنادل|سنيكرز|بوت|شبشب|نعال|لعبه|العاب|متاهه|مكعبات|ليغو|بازل|دميه|دمى|تحكم عن بعد|سياره لعبه|حافظه هاتف|كفر جوال|واقي شاشه|شاحن|كابل|سماعات بلوتوث|ماوس|كيبورد|مكياج|روج|فاونديشن|سيروم|كريم تجاعيد|مقلاه|خلاط|مكنسه|مفك|قطط|كلاب|bag|backpack|crossbody|purse|wallet|shoe|sneaker|sandal|boot|slipper|toy|toys|maze|lego|puzzle|doll|rc\s*car|phone\s*case|screen\s*protector|charger|cable|earbud|keyboard|mouse|foundation|serum|retinol|blender|vacuum|screwdriver|cat|dog)/i,
  },
  modest: {
    // STRICTLY women's modest dresses, abayas & kaftans — zero kids/girls dresses, zero scarves/shoes/bags
    catIdWhitelist: idSet('3025', '1924', '3026', '12475', '12476', '12478', '1889', '2987', '14480'),
    catIdBlacklist: new Set([
      ...SHARED_APPAREL_NOISE_CATS,
      '5819', '1872', '5820', '5905', '4301', '3184', '2092', '2093', '1913', '2071', '2072', '2084', '1751', '1881', '2094',
      '1764', '2152', '2155', '2151', '2159', '2154', '2126', '2129', '2068', '2385', '4257', '2844', '4455', '1909', '4263', '4282', '9071',
      '1733', '1734', '1735', '1738', '1740', '1773', '1780', '1880', '1934', '2223', '2233', '2270', '2338', '1891', '1893', '2351', '1890', '6311', '2055', '3178',
      '1979', '1980', '1989', '1981', '1976', '9034', '8869', '13777', '1983',
      '7310', '1958', '2885', '2327', '2005', '2016', '2135', '2546', '13053', '14028',
      '2065', '14038', '14039', '14037', '14023', '14020', '14048', '2108', '6445', '6454',
    ]),
    include:
      /(عبايه|عبايات|قفطان|قفاطين|جلابيه|جلابيات|فستان|فساتين|دشداشه|جلباب|ماكسي|ثوب نسائي|abaya|abayas|kaftan|caftan|jalabiya|jilbab|\bdress\b|\bdresses\b|maxi\s*dress|midi\s*dress|long\s*dress|arabic\s*dress|evening\s*gown|\bgown\b|modely|najma|mulvari|graceveil)/i,
    exclude:
      /(اظافر|ظفر|مناكير|فرشاه|فرش|فراشه المكياج|مكياج|روج|ايلاينر|ماسكارا|رموش|ظلال|سيروم|كريم|شامبو|عطر|اقراط|قرط|حلق|خاتم|قلاده|سوار|ساعه|نظاره|نظارات|حقيبه|شنطه|محفظه|حذاء|صندل|صنادل|سنيكرز|كعب|بوت|شبشب|جوارب|شراب|قبعه|كاب|وشاح|حجاب|شال|شيله|خمار|دفتر|مذكره|قلم|ستيكر|اضاءه|مصباح|شريط ليد|ستاره ضوء|بيجامه|ملابس نوم|لانجري|بيكيني|كروب توب|ميني سكيرت|بنطلون|جينز|شورت|رجالي|للرجال|اطفال|طفل|طفله|اولاد|بنات|بناتي|رضع|مواليد|سماعات|كفر جوال|شاحن|مزهريه|وساده|خلاط|قطط|كلاب|لعبه|دميه|انمي|مجسم|تخزين|nail|lash|eyelash|makeup|brush|lipstick|mascara|serum|perfume|earring|ring|necklace|bracelet|watch|glasses|sunglass|\bbag\b|purse|wallet|shoe|sandal|sneaker|heel|boot|slipper|socks|\bhat\b|\bcap\b|beanie|hijab|scarf|shawl|khimar|notebook|planner|sticker|led\s*light|curtain\s*light|pajama|lingerie|bikini|crop\s*top|jeans|shorts|for\s*men|mens|kids|toddler|\bgirl\b|\bgirls\b|\bboy\b|\bboys\b|baby|infant|newborn|earbud|phone\s*case|charger|vase|pillow|blender|cat|dog|doll|anime|figure)/i,
  },
  plussize: {
    // STRICTLY women's plus-size clothing — zero socks, zero shoes, zero bags
    catIdWhitelist: idSet('1891', '1893', '2351', '1890', '6311', '2055', '3178', '2492', '9132', '9549', '13401', '13400'),
    catIdBlacklist: new Set([
      ...SHARED_APPAREL_NOISE_CATS,
      '5864', '2233', // socks!
      '1751', '3184', '2092', '2093', '1913', '2072', '3186', '4425', '4428', '1750', '2084',
      '1764', '2152', '2155', '2151', '2844', '2385', '2068',
      '1979', '1980', '1989', '1981', '1976', '2447', '2450', '5115',
    ]),
    include:
      /(مقاس كبير|مقاسات كبيره|حجم كبير|بلس سايز|0xl|1xl|2xl|3xl|4xl|5xl|plus\s*size|curve|curvy|oversize|xxl|xxxl)/i,
    exclude:
      /(رجالي|للرجال|مواليد|رضع|جوارب|جورب|شراب|حافظه هاتف|كفر جوال|واقي شاشه|شاحن|كابل|سماعات|خلاط|مكنسه|مزهريه|قطط|كلاب|سياره|مكياج|روج|سيروم|مناكير|اظافر|لعبه|قفازات|حذاء|احذيه|صندل|صنادل|كعب|بوت|سنيكرز|شبشب|حقيبه|شنطه|محفظه|for\s*men|mens|newborn|socks?|phone\s*case|charger|earbud|blender|vacuum|vase|cat|dog|lipstick|serum|nail\s*polish|rc\s*car|gloves|shoe|sandal|heel|boot|sneaker|slipper|bag|purse|wallet)/i,
  },
};

// Auto-build cross-department foreign cat_id sets so any official SHEIN cat_id
// belonging exclusively to ANOTHER department is automatically rejected without
// blocking legitimate newly discovered cat_ids on deep paginated SHEIN pages.
const FOREIGN_WHITELIST_CAT_IDS: Record<string, Set<string>> = {};
for (const chKey of Object.keys(STRICT_CHANNEL_RULES)) {
  const own = STRICT_CHANNEL_RULES[chKey].catIdWhitelist || new Set<string>();
  const foreign = new Set<string>();
  for (const otherKey of Object.keys(STRICT_CHANNEL_RULES)) {
    if (otherKey === chKey) continue;
    const otherWl = STRICT_CHANNEL_RULES[otherKey].catIdWhitelist;
    if (!otherWl) continue;
    for (const id of otherWl) {
      if (!own.has(id)) foreign.add(id);
    }
  }
  FOREIGN_WHITELIST_CAT_IDS[chKey] = foreign;
}

/**
 * Classifies whether a product strictly belongs to `channelId`, returning match source
 * (`'cat_id'` for verified official SHEIN category ID, `'text'` for tight keyword match
 * on legitimate newly discovered SHEIN sub-categories that do not belong to any other department).
 * Zero blind `channelHint` trust and zero generic fallback!
 */
export function classifyChannelMatch(
  item: CheapDiverseRankableItem,
  channelId?: string
): ChannelMatchResult {
  const ch = String(channelId || '').trim().toLowerCase();
  if (!ch || ch === 'all' || ch.startsWith('trend-')) {
    return { matched: true, source: 'cat_id' };
  }
  if (!item) return { matched: false, source: 'none', reason: 'empty_item' };

  const rule = STRICT_CHANNEL_RULES[ch];
  if (!rule) return { matched: true, source: 'cat_id' };

  const catId = String(item.catId ?? '').trim();
  const normCat = normalizeArEnText(item.subCategory || item.productType || item.categoryName);
  const normName = normalizeArEnText(item.name);
  const hay = `${normCat} ${normName}`.trim();

  // 1. Official SHEIN cat_id blacklist ALWAYS rejects first
  if (catId && rule.catIdBlacklist && rule.catIdBlacklist.has(catId)) {
    return { matched: false, source: 'none', reason: `blacklisted_cat_id:${catId}` };
  }

  // 2. Auto-block any official cat_id that exclusively belongs to a different department
  const foreignSet = FOREIGN_WHITELIST_CAT_IDS[ch];
  if (catId && foreignSet && foreignSet.has(catId)) {
    return { matched: false, source: 'none', reason: `foreign_cat_id:${catId}` };
  }

  // 3. Negative exclusion rules ALWAYS reject cross-category intruders
  if (hay && rule.exclude.test(hay)) {
    if (!(ch === 'modest' && /(فستان|فساتين|عبايه|قفطان|جلابيه|\bdress\b|abaya|kaftan)/i.test(normName) && !/(اظافر|مكياج|حقيبه|شنطه|حذاء|صندل|جوارب|دفتر|قبعه|وشاح|حجاب|شال|اقراط|قرط|ساعه|نظار|اضاءه|ليد|بيجامه|بنطلون|جينز|دميه|انمي|مجسم|تخزين|اطفال|طفل|طفله|اولاد|بناتي|رضع|مواليد|nail|lash|makeup|bag|shoe|sandal|socks|notebook|hat|hijab|scarf|shawl|earring|watch|glasses|led|pajama|jeans|doll|anime|figure|kids|toddler|\bgirl\b|\bgirls\b|\bboy\b|\bboys\b|baby|infant|newborn)/i.test(hay))) {
      return { matched: false, source: 'none', reason: 'excluded_keyword' };
    }
  }

  // 4. Verified official SHEIN cat_id whitelist match
  if (catId && rule.catIdWhitelist && rule.catIdWhitelist.has(catId)) {
    return { matched: true, source: 'cat_id' };
  }

  // 5. Tight title/category text match for unknown/new legitimate SHEIN sub-categories
  //    (already guaranteed NOT blacklisted and NOT belonging to any other department!)
  if (hay && rule.include.test(hay)) {
    if (ch === 'modest' && !/(فستان|فساتين|عبايه|عبايات|قفطان|قفاطين|جلابيه|جلابيات|دشداشه|جلباب|ثوب نسائي|abaya|kaftan|caftan|jalabiya|jilbab|\bdress\b|\bgown\b)/i.test(hay)) {
      return { matched: false, source: 'none', reason: 'modest_requires_dress_or_abaya' };
    }
    return { matched: true, source: 'text' };
  }

  return { matched: false, source: 'none', reason: 'no_match' };
}

/**
 * Checks strictly whether a product belongs to the selected department/channel.
 * Always returns true for `all` or `trend-*` feeds.
 */
export function matchesChannelStrictly(
  item: CheapDiverseRankableItem,
  channelId?: string
): boolean {
  return classifyChannelMatch(item, channelId).matched;
}

/**
 * Filters a product list strictly to items belonging to `channelId`.
 */
export function filterItemsStrictlyForChannel<T extends CheapDiverseRankableItem>(
  items: T[],
  channelId?: string
): T[] {
  const ch = String(channelId || '').trim().toLowerCase();
  if (!ch || ch === 'all' || ch.startsWith('trend-')) return items;
  if (!Array.isArray(items) || items.length === 0) return [];
  return items.filter((it) => classifyChannelMatch(it, ch).matched);
}
