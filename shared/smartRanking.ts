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
    { bucket: 'phone_cases', re: /(حافظه|حافظات|كفر|كفرات|جراب|جرابات|غطاء هاتف|اغطيه هاتف|حامل هاتف|حوامل هاتف|ستاند جوال|مسكه جوال|phone\s*case|case|phone\s*holder|phone\s*stand|magsafe)/i },
    { bucket: 'gaming_gear', re: /(قيمنق|العاب الفيديو|يد تحكم|جويستيك|كيبورد|لوحه مفاتيح|ماوس|فاره|اجهزه العاب|gaming|controller|gamepad|keyboard|mouse)/i },
    { bucket: 'camera_gear', re: /(كاميرا|ميكروفون|مايك|حامل تصوير|ترايبود|رينج لايت|تصوير|camera|microphone|mic|tripod|gimbal|ring\s*light|selfie)/i },
    { bucket: 'lighting', re: /(اضاءه|مصباح|مصابيح|ليد|لمبه|شريط اضاءه|rgb|led|lamp|light\s*strip|smart\s*light)/i },
    { bucket: 'laptop_desk', re: /(لابتوب|حاسوب|ماوس باد|حامل لابتوب|مبرد لابتوب|مكتب|فلاش|ذاكره|laptop|desk\s*mat|mouse\s*pad|cooling\s*pad|ssd|flash\s*drive)/i },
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
};

// Shared fashion fallback rules for clothing channels (women, men, kids, modest, plussize)
const FASHION_BUCKET_RULES: BucketRule[] = [
  { bucket: 'dresses', re: /(فستان|فساتين|dress|gown)/i },
  { bucket: 'abayas_modest', re: /(عبايه|عبايات|قفطان|جلابيه|حجاب|شال|abaya|kaftan|hijab|scarf|jilbab)/i },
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

for (const fc of ['women', 'men', 'kids', 'modest', 'plussize']) {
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

