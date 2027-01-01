import fs from 'node:fs';
import {
  PRICING_CONFIG,
  calculateIqdPrice,
  calculateDiscountInfo,
  convertCurrencyAmountToUsd,
  getCategoryExtraSurchargeRate,
} from '../shared/pricingConfig.ts';
import {
  sortBySmartFeedScore,
  sortCategoryCheapAndDiverse,
  matchesChannelStrictly,
  filterItemsStrictlyForChannel,
} from '../shared/smartRanking.ts';

export const SHEIN_IQD_RATE = PRICING_CONFIG.USD_TO_IQD;
export const SHEIN_USD_MULTIPLIER = 1;
export const MIN_REQUIRED_STOCK = 4;

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';

const REQUEST_TIMEOUT_MS = 14_000;
const SESSION_TTL_MS = 12 * 60 * 1000;
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 min fresh window
const STALE_PAGE_TTL_MS = 90 * 60 * 1000; // 90 min stale-while-revalidate window for instant category opens
const REAL_PRICE_TTL_MS = 30 * 60 * 1000;
const REALTIME_STOCK_CACHE_TTL_MS = 12 * 1000; // 12s live stock cache to prevent SHEIN WAF burst limits
const CHECK_STOCK_BROWSE_TTL_MS = 4 * 60 * 1000; // 4-minute cache during browsing
const CHECK_STOCK_TIMEOUT_MS = 4600; // Enforce <= 5s live verification timeout
const STOCK_SYNC_INTERVAL_MS = 60 * 1000; // Calm background stock check every 60s while clients are active
const CLIENT_ACTIVITY_WINDOW_MS = 90 * 1000;
const WAF_COOLDOWN_MS = 90 * 1000;
const CACHE_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // Auto-purge expired RAM cache entries every 5 minutes
const STOCK_CACHE_FILE = '/tmp/vndr_stock_sync_v3.json';
const CATALOG_INDEX_FILE = '/tmp/vndr_catalog_index_kw_v4_m15_e10.json';
const MAX_PAGE_CACHE = 180;
const MAX_DETAIL_CACHE = 160;
const MAX_REALTIME_STOCK_CACHE = 2_000;
const MAX_INDEX_SIZE = 6_000;
const MAX_REAL_PRICE_CACHE = 8_000;
const MAX_PHOTO_REVIEWS_CACHE = 120;
const PHOTO_REVIEWS_CACHE_TTL_MS = 20 * 60 * 1000;

export interface SheinSubcategoryConfig {
  id: string;
  label: string;
  keyword: string;
}

export interface SheinBrandConfig {
  id: string;
  label: string;
  keyword: string;
}

export type CatalogSortMode =
  | 'smart'
  | 'cheap-diverse'
  | 'price-asc'
  | 'price-desc'
  | 'default'
  | 'discount'
  | 'bestsellers'
  | 'top-rated'
  | 'newest';

export function normalizeCatalogSortMode(raw?: string): CatalogSortMode {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean === 'cheap-diverse') {
    return 'smart';
  }
  if (
    clean === 'smart' ||
    clean === 'price-asc' ||
    clean === 'price-desc' ||
    clean === 'default' ||
    clean === 'discount' ||
    clean === 'bestsellers' ||
    clean === 'top-rated' ||
    clean === 'newest'
  ) {
    return clean;
  }
  return 'smart';
}

function mapSortModeToSheinParam(sortMode: CatalogSortMode): string {
  switch (sortMode) {
    case 'price-asc':
      return '10';
    case 'price-desc':
      return '11';
    case 'bestsellers':
      return '8';
    case 'top-rated':
      return '7';
    case 'newest':
      return '9';
    case 'smart':
    case 'cheap-diverse':
    case 'discount':
    case 'default':
    default:
      return '0';
  }
}

export interface SheinChannelConfig {
  id: string;
  label: string;
  kind: 'channel' | 'trend';
  channelId?: string;
  realCateIds?: string;
  keywordsPool?: string[];
  sortKeywordsPool?: string[];
  subcategories?: SheinSubcategoryConfig[];
  brands?: SheinBrandConfig[];
  trendId?: string;
  tabType?: string;
}

export const CLOTHING_CHANNEL_IDS = new Set([
  'women',
  'men',
  'kids',
  'modest',
  'plussize',
]);

export const CORE_SHEIN_CHANNELS: SheinChannelConfig[] = [
  {
    id: 'all',
    label: 'الكل',
    kind: 'channel',
    channelId: '25',
    realCateIds: '',
    subcategories: [],
    brands: [],
  },
  {
    id: 'electronics',
    label: 'إلكترونيات',
    kind: 'channel',
    keywordsPool: [
      'سماعات بلوتوث لاسلكية إيربودز',
      'شاحن سريع باور بانك لاسلكي',
      'ساعة ذكية بلوتوث سوار',
      'ماوس كيبورد قيمنق إضاءة',
      'كاميرا ميكروفون حامل تصوير',
      'كابل شحن سريع تايب سي',
      'سبيكر بلوتوث محمول مكبر صوت',
      'موزع usb هب لابتوب',
      'إضاءة ليد rgb ذكية مكتب',
      'واقي شاشة حماية كابلات شحن',
    ],
    subcategories: [
      { id: 'earbuds', label: 'سماعات بلوتوث وإيربودز', keyword: 'سماعة بلوتوث لاسلكية إيربودز' },
      { id: 'chargers', label: 'شواحن سريعة وباور بانك', keyword: 'شاحن سريع باور بانك لاسلكي' },
      { id: 'smartwatch', label: 'ساعات ذكية وأساور', keyword: 'ساعة ذكية بلوتوث سوار' },
      { id: 'gaming_gear', label: 'إكسسوارات قيمنق وكيبورد', keyword: 'ماوس كيبورد قيمنق rgb' },
      { id: 'camera_gear', label: 'كاميرات وحوامل تصوير', keyword: 'حامل تصوير رينج لايت ميكروفون' },
      { id: 'smart_lights', label: 'إضاءة RGB ولمبات ذكية', keyword: 'إضاءة ليد rgb ذكية' },
      { id: 'cables', label: 'كابلات ومحولات USB-C', keyword: 'كابل شحن تايب سي محول' },
      { id: 'speakers', label: 'مكبرات صوت سبيكر', keyword: 'سبيكر بلوتوث مكبر صوت' },
      { id: 'laptop_acc', label: 'إكسسوارات لابتوب ومكتب', keyword: 'حامل لابتوب ماوس باد' },
    ],
    brands: [
      { id: 'remax', label: 'REMAX', keyword: 'REMAX' },
      { id: 'baseus', label: 'BASEUS', keyword: 'BASEUS' },
      { id: 'anker', label: 'ANKER', keyword: 'ANKER' },
      { id: 'ugreen', label: 'UGREEN', keyword: 'UGREEN' },
      { id: 'lenovo', label: 'LENOVO', keyword: 'LENOVO سماعة' },
      { id: 'attack_shark', label: 'ATTACK SHARK', keyword: 'ATTACK SHARK' },
      { id: 'acer', label: 'ACER', keyword: 'ACER' },
      { id: 'microwear', label: 'MICROWEAR', keyword: 'MICROWEAR' },
      { id: 'teckwe', label: 'TECKWE', keyword: 'TECKWE' },
      { id: 'essager', label: 'ESSAGER', keyword: 'ESSAGER' },
      { id: 'hoco', label: 'HOCO', keyword: 'HOCO' },
    ],
  },
  {
    id: 'phone_cases',
    label: 'كفرات وأغطية هواتف',
    kind: 'channel',
    keywordsPool: [
      'حافظة هاتف ايفون',
      'كفر هاتف سيليكون مقاوم للصدمات',
      'غطاء هاتف ماج سيف مغناطيسي',
      'حافظة هاتف جلد حامل بطاقات',
      'كفر جوال شفاف فخم',
      'حافظة هاتف مع حامل ستاند',
      'كفر ايفون كرتوني عصري',
      'حافظة هاتف سامسونج جالكسي',
    ],
    subcategories: [
      { id: 'iphone_cases', label: 'كفرات آيفون', keyword: 'حافظة هاتف ايفون كفر' },
      { id: 'magsafe_cases', label: 'كفرات ماج سيف MagSafe', keyword: 'حافظة هاتف ماج سيف مغناطيسي' },
      { id: 'clear_cases', label: 'كفرات شفافة ومقاومة للصدمات', keyword: 'حافظة هاتف شفافة مقاوم للصدمات سيليكون' },
      { id: 'wallet_cases', label: 'كفرات جلد وحامل بطاقات', keyword: 'حافظة هاتف جلد حامل بطاقات محفظة' },
      { id: 'stand_cases', label: 'كفرات بحامل وستند', keyword: 'حافظة هاتف مع حامل ستاند مرآة' },
      { id: 'samsung_cases', label: 'كفرات سامسونج وأندرويد', keyword: 'حافظة هاتف سامسونج جالكسي' },
      { id: 'cute_cases', label: 'كفرات كرتونية وعصرية', keyword: 'حافظة هاتف كرتوني لطيف فيونكة زهور' },
    ],
    brands: [
      { id: 'mewtrek', label: 'MEWTREK', keyword: 'MEWTREK حافظة هاتف' },
      { id: 'baseus_case', label: 'BASEUS', keyword: 'BASEUS حافظة هاتف' },
      { id: 'nillkin', label: 'NILLKIN', keyword: 'NILLKIN حافظة هاتف' },
      { id: 'xundd', label: 'XUNDD', keyword: 'XUNDD حافظة هاتف' },
      { id: 'gviewin', label: 'GVIEWIN', keyword: 'GVIEWIN حافظة هاتف' },
      { id: 'hoco_case', label: 'HOCO', keyword: 'HOCO حافظة هاتف' },
      { id: 'remax_case', label: 'REMAX', keyword: 'REMAX حافظة هاتف' },
    ],
  },
  {
    id: 'toys',
    label: 'ألعاب',
    kind: 'channel',
    keywordsPool: [
      'ألعاب أطفال',
      'ألعاب تركيب ليغو',
      'سيارة تحكم عن بعد لعبة',
      'ألعاب تعليمية ذكاء',
      'يد تحكم ألعاب فيديو',
      'مجسمات دمى ألعاب',
    ],
    subcategories: [
      { id: 'blocks', label: 'ألعاب تركيب وليغو', keyword: 'ألعاب تركيب مكعبات ليغو' },
      { id: 'rc_cars', label: 'سيارات تحكم عن بعد', keyword: 'سيارة تحكم عن بعد لعبة' },
      { id: 'educational', label: 'ألعاب تعليمية وذكاء', keyword: 'ألعاب تعليمية ذكاء أطفال' },
      { id: 'video_games', label: 'يد تحكم وألعاب فيديو', keyword: 'يد تحكم ألعاب فيديو قيمنق' },
      { id: 'dolls', label: 'دمى ومجسمات', keyword: 'دمية مجسمات ألعاب' },
      { id: 'girls_toys', label: 'ألعاب بنات ومطابخ', keyword: 'لعبة مطبخ بنات مكياج أطفال' },
      { id: 'drones', label: 'طائرات درون وروبوت', keyword: 'طائرة لعبة تحكم روبوت' },
      { id: 'board_games', label: 'ألعاب عائلية وبازل', keyword: 'ألعاب لوحية بازل ورق' },
      { id: 'plush', label: 'ألعاب قطنية محشوة', keyword: 'دمية محشوة لعبة قطنية' },
      { id: 'outdoor_toys', label: 'ألعاب حركية وحدائق', keyword: 'ألعاب أطفال خارجية كرة' },
    ],
    brands: [
      { id: 'lego', label: 'LEGO', keyword: 'LEGO ألعاب تركيب' },
      { id: 'minkoja', label: 'MINKOJA', keyword: 'MINKOJA ألعاب' },
      { id: 'gamesir', label: 'GAMESIR', keyword: 'GAMESIR تحكم' },
      { id: 'tokqi', label: 'TOKQI', keyword: 'TOKQI لعبة' },
      { id: 'pokoja_land', label: 'POKOJA LAND', keyword: 'POKOJA LAND ألعاب' },
    ],
  },
  {
    id: 'home',
    label: 'منزل ومطبخ',
    kind: 'channel',
    keywordsPool: [
      'أدوات مطبخ وتحضير',
      'أواني تقديم صحون أكواب',
      'أغطية سرير مفروشات لحاف',
      'منظمات مطبخ سلال تخزين',
      'مناشف حمام أدوات تنظيف',
    ],
    subcategories: [
      { id: 'kitchen_tools', label: 'أدوات مطبخ وتحضير', keyword: 'أدوات مطبخ سيليكون تقطيع' },
      { id: 'organizers', label: 'منظمات وتخزين مطبخ', keyword: 'منظم أدراج مطبخ سلة تخزين' },
      { id: 'bedding', label: 'مفروشات وأغطية سرير', keyword: 'طقم سرير مفروشات لحاف' },
      { id: 'serving', label: 'أطقم تقديم وضيافة', keyword: 'صحون تقديم ضيافة صينية' },
      { id: 'coffee_cups', label: 'أكواب قهوة وزجاجيات', keyword: 'كوب قهوة حراري زجاج' },
      { id: 'bath', label: 'مستلزمات حمام ومناشف', keyword: 'منشفة حمام منظم شامبو' },
      { id: 'cleaning', label: 'أدوات تنظيف حديثة', keyword: 'ممسحة فرشاة تنظيف منزل' },
      { id: 'plants', label: 'نباتات صناعية وفازات', keyword: 'نبات صناعي مزهرية ديكور' },
      { id: 'laundry', label: 'مستلزمات غسيل وتجفيف', keyword: 'سلة غسيل شماعات ملابس' },
    ],
    brands: [
      { id: 'choxila', label: 'CHOXILA', keyword: 'CHOXILA مطبخ' },
      { id: 'cirelle', label: 'CIRELLE', keyword: 'CIRELLE منزل' },
      { id: 'meoky', label: 'MEOKY', keyword: 'MEOKY كوب' },
      { id: 'haus_hana', label: 'HAUS HANA', keyword: 'HAUS HANA منزل' },
      { id: 'disney', label: 'DISNEY', keyword: 'DISNEY مطبخ كوب' },
      { id: 'shoxil', label: 'SHOXIL', keyword: 'SHOXIL منزل' },
    ],
  },
  {
    id: 'home_decor',
    label: 'الديكور والأثاث المنزلي',
    kind: 'channel',
    keywordsPool: [
      'ديكور منزلي أثاث صغير',
      'home decor wall art cushion',
      'مصابيح إضاءة ديكور لوحات جدارية',
      'أغطية وسائد مفروشات ديكور',
      'منظمات منزلية رفوف تخزين خشبية',
      'small furniture racks lamp lighting',
    ],
    subcategories: [
      { id: 'hd_wall_art', label: 'لوحات وفن جداري', keyword: 'لوحات جدارية ديكور حائط wall art' },
      { id: 'hd_lighting', label: 'مصابيح وإضاءة ديكور', keyword: 'مصباح طاولة إضاءة ديكور lamps lighting' },
      { id: 'hd_cushions', label: 'أغطية وسائد ومفارش', keyword: 'أغطية وسائد كوشنز مفارش cushion covers' },
      { id: 'hd_organizers', label: 'منظمات منزلية وأرفف', keyword: 'منظمات منزلية صناديق تخزين home organizers' },
      { id: 'hd_furniture', label: 'أثاث صغير ورفوف', keyword: 'رف تخزين طاولة صغيرة أثاث منزلي small furniture rack' },
      { id: 'hd_vases', label: 'فازات ونباتات زينة', keyword: 'فازة مزهرية نباتات صناعية ديكور' },
      { id: 'hd_mirrors', label: 'مرايا وتحف ديكورية', keyword: 'مرآة ديكور تحف زينة منزلية' },
      { id: 'hd_candles', label: 'شموع ومعطرات منزل', keyword: 'شموع ديكور حامل شموع معطر منزل' },
    ],
    brands: [
      { id: 'guanova', label: 'GUANOVA', keyword: 'GUANOVA ديكور' },
      { id: 'memnun', label: 'MEMNUN', keyword: 'MEMNUN ديكور' },
      { id: 'glimwiel', label: 'GLIMWIEL', keyword: 'GLIMWIEL ديكور' },
      { id: 'haus_hana', label: 'HAUS HANA', keyword: 'HAUS HANA ديكور' },
      { id: 'mehelany', label: 'MEHELANY', keyword: 'MEHELANY ديكور' },
      { id: 'cirelle', label: 'CIRELLE', keyword: 'CIRELLE ديكور' },
    ],
  },
  {
    id: 'appliances',
    label: 'أجهزة كهربائية',
    kind: 'channel',
    keywordsPool: [
      'خلاط عصارة كهربائية مطبخ',
      'مطحنة قهوة ماكينة ساندويتش',
      'مكنسة كهربائية صغيرة محمولة',
      'مروحة محمولة مكواة بخار',
      'غلاية كهربائية إبريق شاي',
      'مرطب هواء منقي هواء صغير',
      'مضرب كهربائي خفاقة قهوة',
      'ميزان مطبخ رقمي كهربائي',
      'مفرمة كهربائية صغيرة ثوم',
      'مدفأة صغيرة صانعة وافل',
      'جهاز إزالة الوبر كهربائي',
      'electric blender mini vacuum',
    ],
    subcategories: [
      { id: 'blenders', label: 'خلاطات ومحضرات طعام', keyword: 'خلاط عصير كهربائي محمول' },
      { id: 'coffee_makers', label: 'ماكينات ومطاحن قهوة', keyword: 'ماكينة قهوة مطحنة كهربائية' },
      { id: 'vacuums', label: 'مكانس كهربائية صغيرة', keyword: 'مكنسة كهربائية لاسلكية صغيرة' },
      { id: 'fans', label: 'مراوح ومكيفات محمولة', keyword: 'مروحة صغيرة تبريد شحن' },
      { id: 'air_fryer', label: 'أجهزة شوي وقلي وطبخ', keyword: 'جهاز تحضير طعام شواية كهربائية' },
      { id: 'steamers', label: 'مكواة بخار وعناية ملابس', keyword: 'مكواة بخار محمولة ملابس' },
      { id: 'smart_plugs', label: 'مقابس وإضاءة ذكية', keyword: 'مصباح استشعار حركة شحن' },
    ],
    brands: [
      { id: 'sokany', label: 'SOKANY', keyword: 'SOKANY' },
      { id: 'raf', label: 'RAF', keyword: 'RAF أجهزة كهربائية' },
      { id: 'leviatech', label: 'LEVIATECH', keyword: 'LEVIATECH' },
      { id: 'teckwe', label: 'TECKWE', keyword: 'TECKWE' },
      { id: 'cliton', label: 'CLITON', keyword: 'CLITON' },
      { id: 'konka', label: 'KONKA', keyword: 'KONKA' },
      { id: 'sulvgo', label: 'SULVGO', keyword: 'SULVGO' },
    ],
  },
  {
    id: 'women',
    label: 'ملابس نسائية',
    kind: 'channel',
    channelId: '1',
    realCateIds:
      '1767,2040,1930,12472,3287,2216,2037,2036,1773,1766,2039,4437,3088,3618',
    sortKeywordsPool: [
      'ملابس نسائية بلوزة فستان',
      'تيشيرت توب نسائي صيفي',
      'بيجامة ملابس منزل نسائية',
      'فستان نسائي كاجوال',
      'بنطلون تنورة نسائية',
      'طقم نسائي جاكيت هودي',
    ],
    subcategories: [
      { id: 'w_dresses', label: 'فساتين سهرات وكاجوال', keyword: 'فستان نسائي سهرة كاجوال' },
      { id: 'w_tops', label: 'بلايز وتوبات', keyword: 'بلوزة نسائية قميص أنيق' },
      { id: 'w_pants', label: 'بناطيل وجينز', keyword: 'بنطلون جينز نسائي واسع' },
      { id: 'w_jackets', label: 'جاكيتات ومعاطف', keyword: 'جاكيت معطف نسائي شتوي' },
      { id: 'w_sleepwear', label: 'ملابس نوم ومنزل', keyword: 'بيجامة نسائية ملابس منزل' },
      { id: 'w_sets', label: 'أطقم وتنانير', keyword: 'طقم نسائي تنورة بدلة' },
      { id: 'w_tshirts', label: 'تيشيرتات وهوديات', keyword: 'تيشيرت هودي نسائي' },
    ],
    brands: [
      { id: 'dazy', label: 'DAZY', keyword: 'DAZY ملابس نسائية' },
      { id: 'emery_rose', label: 'EMERY ROSE', keyword: 'EMERY ROSE نسائي' },
      { id: 'motf', label: 'MOTF', keyword: 'MOTF نسائي' },
      { id: 'frenchy', label: 'FRENCHY', keyword: 'FRENCHY نسائي' },
      { id: 'romwe', label: 'ROMWE', keyword: 'ROMWE نسائي' },
      { id: 'ezwear', label: 'EZwear', keyword: 'EZwear نسائي' },
      { id: 'honeyspot', label: 'Honeyspot', keyword: 'Honeyspot نسائي' },
    ],
  },
  {
    id: 'men',
    label: 'ملابس رجالية',
    kind: 'channel',
    channelId: '2',
    realCateIds:
      '6273,6279,12615,12726,1972,4323,4318,6562,8347,12777',
    sortKeywordsPool: [
      'ملابس رجالية تيشيرت قميص',
      'تيشيرت رجالي قطن كاجوال',
      'شورت بنطلون رجالي رياضي',
      'قميص بولو كاجوال رجالي',
      'طقم رجالي هودي جاكيت',
    ],
    subcategories: [
      { id: 'm_tees', label: 'تيشيرتات وبولو', keyword: 'تيشيرت رجالي بولو قطن' },
      { id: 'm_shirts', label: 'قمصان كاجوال ورسمية', keyword: 'قميص رجالي رسمي كاجوال' },
      { id: 'm_pants', label: 'بناطيل جينز وكارجو', keyword: 'بنطلون رجالي جينز كارجو' },
      { id: 'm_hoodies', label: 'هوديات وجاكيتات', keyword: 'هودي جاكيت رجالي' },
      { id: 'm_sets', label: 'أطقم رجالية كاملة', keyword: 'طقم رياضي كاجوال رجالي' },
      { id: 'm_shorts', label: 'شورتات صيفية', keyword: 'شورت رجالي قطن رياضي' },
    ],
    brands: [
      { id: 'manfinity', label: 'Manfinity', keyword: 'Manfinity رجالي' },
      { id: 'romwe', label: 'ROMWE', keyword: 'ROMWE رجالي' },
      { id: 'dazy', label: 'DAZY', keyword: 'DAZY رجالي' },
      { id: 'vientiro', label: 'Vientiro', keyword: 'Vientiro رجالي' },
      { id: 'coreblaze', label: 'Coreblaze', keyword: 'Coreblaze رجالي' },
    ],
  },
  {
    id: 'kids',
    label: 'أطفال',
    kind: 'channel',
    channelId: '3',
    realCateIds: '2031,3224',
    sortKeywordsPool: [
      'ملابس أطفال بنات أولاد',
      'تيشيرت شورت أطفال قطن',
      'فستان طقم بنات أطفال',
      'طقم ملابس أولاد أطفال',
      'بيجامة ملابس مواليد أطفال',
    ],
    subcategories: [
      { id: 'k_girls', label: 'ملابس بنات', keyword: 'فستان طقم بنات أطفال' },
      { id: 'k_boys', label: 'ملابس أولاد', keyword: 'طقم ملابس أولاد أطفال' },
      { id: 'k_baby', label: 'مستلزمات رضع ومواليد', keyword: 'ملابس مواليد رضع أطفال' },
      { id: 'k_pajamas', label: 'بيجامات أطفال', keyword: 'بيجامة قطن أطفال' },
    ],
    brands: [
      { id: 'sweetheart', label: 'Sweetheart', keyword: 'Sweetheart أطفال' },
      { id: 'young_boy', label: 'Young Boy', keyword: 'Young Boy أطفال' },
      { id: 'kids_cool', label: 'Kids Cool', keyword: 'Kids Cool أطفال' },
    ],
  },
  {
    id: 'beauty',
    label: 'جمال وعناية',
    kind: 'channel',
    keywordsPool: [
      'مكياج فرش تجميل',
      'عناية بالوجه سيروم',
      'عناية بالجسم لوشن كريم',
      'أحمر شفاه ظلال عيون كونسيلر',
      'عدسات لاصقة ملونة',
    ],
    subcategories: [
      { id: 'b_makeup', label: 'مكياج وأحمر شفاه', keyword: 'أحمر شفاه ظل عيون مكياج' },
      { id: 'b_brushes', label: 'فرش مكياج وإسفنج', keyword: 'طقم فرش مكياج تجميل' },
      { id: 'b_skincare', label: 'عناية بالوجه وسيروم', keyword: 'سيروم عناية وجه بشرة ماسك' },
      { id: 'b_bodycare', label: 'عناية بالجسم ولوشن', keyword: 'لوشن كريم عناية بالجسم مرطب' },
      { id: 'b_lenses', label: 'عدسات لاصقة وملونة', keyword: 'عدسات لاصقة ملونة تجميلية' },
    ],
    brands: [
      { id: 'maange', label: 'MAANGE', keyword: 'MAANGE مكياج' },
      { id: 'sheglam', label: 'SHEGLAM', keyword: 'SHEGLAM' },
      { id: 'focallure', label: 'FOCALLURE', keyword: 'FOCALLURE مكياج' },
      { id: 'pinkflash', label: 'PINKFLASH', keyword: 'PINKFLASH مكياج' },
      { id: 'lameila', label: 'LAMEILA', keyword: 'LAMEILA مكياج' },
      { id: 'otwoo', label: 'O.TWO.O', keyword: 'O.TWO.O مكياج' },
      { id: 'sace_lady', label: 'SACE LADY', keyword: 'SACE LADY مكياج' },
      { id: 'handaiyan', label: 'HANDAIYAN', keyword: 'HANDAIYAN مكياج' },
      { id: 'fsjf_fix', label: 'FSJF FIX', keyword: 'FSJF FIX فرش مكياج' },
    ],
  },
  {
    id: 'shoes_women',
    label: 'أحذية نسائية',
    kind: 'channel',
    keywordsPool: [
      'أحذية نسائية كعب صندل',
      'صنادل نسائية مسطحة صيفية',
      'سنيكرز حذاء رياضي نسائي',
      'أبوات شتوية نسائية جلد',
      'شباشب سليبر نسائية مريحة',
    ],
    subcategories: [
      { id: 'shw_heels', label: 'كعب عالي وصنادل', keyword: 'صندل كعب عالي نسائي' },
      { id: 'shw_sneakers', label: 'سنيكرز ورياضي نسائي', keyword: 'حذاء رياضي سنيكرز نسائي' },
      { id: 'shw_flats', label: 'مسطح وشباشب نسائية', keyword: 'شبشب صندل مسطح نسائي' },
      { id: 'shw_boots', label: 'أبوات شتوية نسائية', keyword: 'بوت حذاء شتوي نسائي' },
    ],
    brands: [
      { id: 'cuccoo', label: 'CUCCOO', keyword: 'CUCCOO حذاء نسائي' },
      { id: 'aumu', label: 'AUMU', keyword: 'AUMU حذاء نسائي' },
      { id: 'shuzia', label: 'SHUZIA', keyword: 'SHUZIA حذاء نسائي' },
      { id: 'kaxa', label: 'KAXA', keyword: 'KAXA حذاء نسائي' },
    ],
  },
  {
    id: 'shoes_men',
    label: 'أحذية رجالية',
    kind: 'channel',
    keywordsPool: [
      'حذاء رجالي كاجوال مريح',
      'حذاء رياضي سنيكرز رجالي',
      'حذاء رسمي رجالي جلد أكسفورد',
      'شبشب صندل رجالي مريح',
      'بوت حذاء شتوي رجالي',
    ],
    subcategories: [
      { id: 'shm_sneakers', label: 'سنيكرز ورياضي رجالي', keyword: 'حذاء رياضي سنيكرز رجالي' },
      { id: 'shm_casual', label: 'كاجوال ولوفر رجالي', keyword: 'حذاء رجالي كاجوال مريح' },
      { id: 'shm_formal', label: 'أحذية رسمية رجالية', keyword: 'حذاء رسمي رجالي جلد' },
      { id: 'shm_slides', label: 'شباشب وصنادل رجالية', keyword: 'شبشب صندل رجالي مريح' },
    ],
    brands: [
      { id: 'camel', label: 'CAMEL', keyword: 'CAMEL حذاء رجالي' },
      { id: 'kaxa', label: 'KAXA', keyword: 'KAXA حذاء رجالي' },
      { id: 'starnovo', label: 'STARNOVO', keyword: 'STARNOVO حذاء رجالي' },
      { id: 'cuccoo', label: 'CUCCOO', keyword: 'CUCCOO حذاء رجالي' },
    ],
  },
  {
    id: 'bags',
    label: 'حقائب',
    kind: 'channel',
    keywordsPool: [
      'حقائب يد نسائية كتف',
      'حقائب ظهر للجامعة والعمل',
      'حقيبة كروسبودي محفظة بطاقات',
      'حقيبة سفر حقيبة مكياج',
    ],
    subcategories: [
      { id: 'bg_handbags', label: 'حقائب يد نسائية', keyword: 'حقيبة يد كتف نسائية أنيقة' },
      { id: 'bg_crossbody', label: 'حقائب كروس وكتف', keyword: 'حقيبة كروس بودي كتف صغيرة' },
      { id: 'bg_backpacks', label: 'حقائب ظهر وجامعة', keyword: 'حقيبة ظهر عملية للجامعة والمدرسة' },
      { id: 'bg_travel', label: 'حقائب سفر وتنظيم', keyword: 'حقيبة سفر مكياج منظم' },
      { id: 'bg_wallets', label: 'محافظ وحاملات بطاقات', keyword: 'محفظة نقود رجالية نسائية' },
      { id: 'bg_laptop', label: 'حقائب لابتوب وعمل', keyword: 'حقيبة لابتوب رجالية عملية' },
    ],
    brands: [
      { id: 'shilan', label: 'SHILAN', keyword: 'SHILAN حقيبة' },
      { id: 'bagsmart', label: 'BAGSMART', keyword: 'BAGSMART حقيبة' },
      { id: 'lovevook', label: 'LOVEVOOK', keyword: 'LOVEVOOK حقيبة' },
      { id: 'mva', label: 'MVA', keyword: 'MVA حقيبة' },
    ],
  },
  {
    id: 'watches_jewelry',
    label: 'ساعات ومجوهرات',
    kind: 'channel',
    keywordsPool: [
      'ساعات رجالية نسائية',
      'إكسسوارات مجوهرات خواتم',
      'أساور قلائد عقود نسائية',
    ],
    subcategories: [
      { id: 'wj_men', label: 'ساعات رجالية كلاسيك', keyword: 'ساعة يد رجالية فخمة' },
      { id: 'wj_women', label: 'ساعات نسائية أنيقة', keyword: 'ساعة يد نسائية سوار' },
      { id: 'wj_rings', label: 'خواتم وأساور', keyword: 'خاتم سوار إكسسوارات يد' },
      { id: 'wj_necklaces', label: 'قلائد وعقود', keyword: 'قلادة عقد سلسلة نسائية' },
      { id: 'wj_gifts', label: 'أطقم هدايا وإكسسوارات', keyword: 'طقم مجوهرات هدية علبة' },
    ],
    brands: [
      { id: 'naviforce', label: 'NAVIFORCE', keyword: 'NAVIFORCE ساعة' },
      { id: 'curren', label: 'CURREN', keyword: 'CURREN ساعة' },
      { id: 'poedagar', label: 'POEDAGAR', keyword: 'POEDAGAR ساعة' },
      { id: 'lige', label: 'LIGE', keyword: 'LIGE ساعة' },
      { id: 'skmei', label: 'SKMEI', keyword: 'SKMEI ساعة' },
      { id: 'olevs', label: 'OLEVS', keyword: 'OLEVS ساعة' },
    ],
  },
  {
    id: 'glasses',
    label: 'نظارات',
    kind: 'channel',
    keywordsPool: [
      'نظارات شمسية نسائية',
      'نظارات شمسية رجالية',
      'نظارات طبية إطارات عصرية',
      'نظارات حماية من الأشعة الزرقاء',
      'نظارات بولارايزد ريترو معدنية',
    ],
    subcategories: [
      { id: 'gl_sun_women', label: 'نظارات شمسية نسائية', keyword: 'نظارات شمسية نسائية عصرية' },
      { id: 'gl_sun_men', label: 'نظارات شمسية رجالية', keyword: 'نظارات شمسية رجالية فاخرة' },
      { id: 'gl_optical', label: 'إطارات ونظارات طبية', keyword: 'إطار نظارات طبية عصرية' },
      { id: 'gl_bluelight', label: 'حماية من الشاشة', keyword: 'نظارات حماية من الأشعة الزرقاء' },
    ],
    brands: [
      { id: 'glamine', label: 'Glamine', keyword: 'Glamine نظارات' },
      { id: 'sojos', label: 'SOJOS', keyword: 'SOJOS نظارات' },
      { id: 'feisedy', label: 'FEISEDY', keyword: 'FEISEDY نظارات' },
      { id: 'dubery', label: 'DUBERY', keyword: 'DUBERY نظارات' },
      { id: 'aoron', label: 'AORON', keyword: 'AORON نظارات' },
    ],
  },
  {
    id: 'sports',
    label: 'رياضة ولياقة',
    kind: 'channel',
    keywordsPool: [
      'ملابس رياضية',
      'أدوات رياضية تمارين',
      'دراجة تخييم رياضة',
    ],
    subcategories: [
      { id: 'sp_wear', label: 'ملابس جيم ولياقة', keyword: 'طقم ملابس رياضية جيم' },
      { id: 'sp_gym', label: 'أدوات تمارين منزلية', keyword: 'حبل قفز مقاومة تمارين' },
      { id: 'sp_camping', label: 'تخييم ورحلات', keyword: 'أدوات تخييم مصباح خيمة' },
      { id: 'sp_bottles', label: 'زجاجات مياه وحقائب نادي', keyword: 'مطرة ماء رياضية حقيبة نادي' },
      { id: 'sp_bike', label: 'إكسسوارات دراجات', keyword: 'إكسسوارات دراجة هوائية' },
    ],
    brands: [
      { id: 'glowmode', label: 'GLOWMODE', keyword: 'GLOWMODE رياضي' },
      { id: 'coreblaze', label: 'Coreblaze', keyword: 'Coreblaze رياضي' },
    ],
  },
  {
    id: 'modest',
    label: 'فساتين وعبايات',
    kind: 'channel',
    keywordsPool: [
      'عباية نسائية خليجية طويلة',
      'قفطان جلابية عربية طويلة',
      'فستان عربي طويل محتشم',
      'فستان نسائي ماكسي بأكمام طويلة',
      'فستان سهرة طويل محتشم',
      'فستان ماكسي نسائي فضفاض',
      'عباية سوداء مطرزة نسائية',
      'فستان قفطان رمضان أنيق',
      'modest maxi dress abaya',
    ],
    sortKeywordsPool: [
      'عباية نسائية خليجية طويلة',
      'قفطان جلابية عربية طويلة',
      'فستان عربي طويل محتشم',
      'فستان نسائي ماكسي',
    ],
    subcategories: [
      { id: 'md_abayas', label: 'عبايات خليجية', keyword: 'عباية نسائية خليجية فخمة' },
      { id: 'md_kaftans', label: 'قفاطين وجلابيات', keyword: 'قفطان جلابية عربية طويلة' },
      { id: 'md_dresses', label: 'فساتين طويلة محتشمة', keyword: 'فستان طويل محتشم نسائي' },
      { id: 'md_evening', label: 'فساتين سهرة عربية', keyword: 'فستان سهرة عربي طويل' },
    ],
    brands: [
      { id: 'al_najma', label: 'Al Najma', keyword: 'Al Najma عباية فستان' },
      { id: 'modelyn', label: 'MODELYN', keyword: 'MODELYN فستان عباية' },
      { id: 'feyla', label: 'FEYLA', keyword: 'FEYLA فستان' },
      { id: 'mulvari', label: 'Mulvari', keyword: 'Mulvari فستان' },
      { id: 'elenzga', label: 'ELENZGA', keyword: 'ELENZGA فستان' },
      { id: 'yasmyna', label: 'YASMYNA', keyword: 'YASMYNA فستان' },
      { id: 'rafferiza', label: 'RAFFERIZA', keyword: 'RAFFERIZA فستان' },
      { id: 'veilorie', label: 'VEILORIE', keyword: 'VEILORIE فستان' },
    ],
  },
  {
    id: 'plussize',
    label: 'مقاسات كبيرة',
    kind: 'channel',
    channelId: '4',
    realCateIds: '1888,3734,5363,2987,7126',
    sortKeywordsPool: [
      'فستان مقاسات كبيرة بلس سايز',
      'بلوزة مقاس كبير فضفاضة',
      'بنطلون بيجامة مقاس كبير',
      'تيشيرت طقم مقاسات كبيرة',
    ],
    subcategories: [
      { id: 'ps_dresses', label: 'فساتين مقاسات كبيرة', keyword: 'فستان مقاسات كبيرة بلس سايز' },
      { id: 'ps_tops', label: 'بلايز وتونيكات', keyword: 'بلوزة مقاس كبير فضفاضة' },
      { id: 'ps_pants', label: 'بناطيل وتنانير مريحة', keyword: 'بنطلون مقاس كبير نسائي' },
      { id: 'ps_sleep', label: 'ملابس منزل مريحة', keyword: 'بيجامة مقاس كبير قطن' },
    ],
    brands: [
      { id: 'emery_rose', label: 'EMERY ROSE', keyword: 'EMERY ROSE مقاس كبير' },
      { id: 'al_najma', label: 'Al Najma', keyword: 'Al Najma مقاس كبير' },
      { id: 'modely', label: 'MODELY', keyword: 'MODELY مقاس كبير' },
      { id: 'dazy', label: 'DAZY', keyword: 'DAZY مقاس كبير' },
    ],
  },
  {
    id: 'auto',
    label: 'سيارات وأدوات',
    kind: 'channel',
    keywordsPool: [
      'اكسسوارات سيارات',
      'عدة صيانة أدوات يدوية',
      'منظم سيارة حامل جوال',
      'مفك براغي كهربائي عدة',
      'تنظيف السيارة منشفة مكنسة',
    ],
    subcategories: [
      { id: 'au_interior', label: 'إكسسوارات داخلية للسيارة', keyword: 'تنظيم مقاعد إكسسوار سيارة' },
      { id: 'au_mounts', label: 'حوامل هاتف وشواحن سيارة', keyword: 'حامل جوال سيارة شاحن' },
      { id: 'au_clean', label: 'تنظيف وتلميع السيارات', keyword: 'منشفة تنظيف مكنسة سيارة' },
      { id: 'au_lights', label: 'إضاءة LED للسيارات', keyword: 'شريط إضاءة داخلي للسيارة' },
      { id: 'au_tools', label: 'عدد صيانة وأدوات يدوية', keyword: 'طقم مفكات عدة صيانة' },
    ],
    brands: [
      { id: 'remax', label: 'REMAX', keyword: 'REMAX سيارة' },
      { id: 'baseus', label: 'BASEUS', keyword: 'BASEUS سيارة' },
      { id: 'ugreen', label: 'UGREEN', keyword: 'UGREEN سيارة' },
      { id: 'hoco', label: 'HOCO', keyword: 'HOCO سيارة' },
    ],
  },
  {
    id: 'office',
    label: 'قرطاسية ومكتب',
    kind: 'channel',
    keywordsPool: [
      'قرطاسية أدوات مكتبية',
      'دفاتر أقلام تنظيم مكتب',
      'أقلام جل تلوين هايلايتر',
      'منظم مكتب حامل أقلام',
      'ستيكرات ملصقات دفاتر',
    ],
    subcategories: [
      { id: 'of_notebooks', label: 'دفاتر ومفكرات', keyword: 'دفتر ملاحظات مذكرة فاخرة' },
      { id: 'of_pens', label: 'أقلام وأدوات رسم', keyword: 'أقلام جل تلوين خط' },
      { id: 'of_organizers', label: 'منظمات مكتب وملفات', keyword: 'منظم مكتب أقلام أوراق' },
      { id: 'of_stickers', label: 'ستيكرات وواشي تيب', keyword: 'ملصقات ستيكرات تزيين دفاتر' },
      { id: 'of_lamps', label: 'إضاءة دراسة ومكتب', keyword: 'مصباح طاولة مكتب شحن' },
    ],
    brands: [
      { id: 'deli', label: 'DELI', keyword: 'DELI قرطاسية' },
      { id: 'mg', label: 'M&G', keyword: 'M&G أقلام' },
      { id: 'staedtler', label: 'STAEDTLER', keyword: 'STAEDTLER أقلام' },
      { id: 'casio', label: 'CASIO', keyword: 'CASIO حاسبة' },
    ],
  },
  {
    id: 'pets',
    label: 'حيوانات أليفة',
    kind: 'channel',
    keywordsPool: [
      'مستلزمات قطط كلاب حيوانات',
      'ألعاب قطط كلاب طوق',
      'سرير قطط وعاء طعام',
      'فرشاة تنظيف شعر حيوانات',
      'cat dog pet supplies',
    ],
    subcategories: [
      { id: 'pt_cats', label: 'ألعاب ومستلزمات قطط', keyword: 'ألعاب قطط برج مستلزمات' },
      { id: 'pt_dogs', label: 'أطواق وألعاب كلاب', keyword: 'طوق حبل تمشية كلاب' },
      { id: 'pt_beds', label: 'أسرّة وحقائب حمل', keyword: 'سرير حقيبة حمل قطط' },
      { id: 'pt_feed', label: 'أطباق طعام ومشربيات', keyword: 'وعاء أكل ماء قطط كلاب' },
      { id: 'pt_care', label: 'فرش تمشيط ونظافة', keyword: 'فرشاة شعر تنظيف حيوانات' },
    ],
    brands: [
      { id: 'petsin', label: 'PETSIN', keyword: 'PETSIN قطط' },
      { id: 'pawz', label: 'PAWZ', keyword: 'PAWZ حيوانات' },
      { id: 'catit', label: 'CATIT', keyword: 'CATIT قطط' },
      { id: 'kong', label: 'KONG', keyword: 'KONG كلاب' },
    ],
  },
];

export interface LiveSheinCatalogItem {
  goodsId: string;
  sku: string;
  name: string;
  categoryName: string;
  catId?: string;
  subBrand?: string;
  image: string;
  hoverImage: string | null;
  priceUsd: number;
  maxPriceUsd?: number;
  sortPriceUsd?: number;
  isMultiPrice?: boolean;
  originalPriceUsd: number | null;
  priceIqd?: number;
  maxPriceIqd?: number;
  originalPriceIqd?: number | null;
  discountPercent: number;
  rating: number;
  reviewCount: number;
  channelHint?: string;
  extraSurchargeRate?: number;
  inStock?: boolean;
  confirmedOutOfStock?: boolean;
  stockCount?: number;
  hasPhotoReview?: boolean;
  isBestSeller?: boolean;
  salesCount?: number;
  sizeCount?: number;
  availableSizeRatio?: number;
}

export interface LiveSheinColorVariant {
  goodsId: string;
  name: string;
  swatchImage: string;
  mainImage: string;
  active: boolean;
}

export interface LiveSheinSizeOption {
  id: string;
  name: string;
  skuCode: string;
  stock: number;
  inStock: boolean;
  priceUsd: number | null;
  originalPriceUsd?: number | null;
  priceIqd?: number | null;
  originalPriceIqd?: number | null;
  image?: string;
  measurements: { label: string; value: string }[];
}

export interface LiveSheinPhotoReview {
  id: string;
  rating: number;
  images: { thumb: string; full: string }[];
  dateLabel?: string;
}

export interface LiveSheinProductDetail {
  goodsId: string;
  spu?: string;
  sku: string;
  name: string;
  categoryName: string;
  catId?: string;
  extraSurchargeRate?: number;
  storeName: string;
  priceUsd: number;
  maxPriceUsd?: number;
  originalPriceUsd: number | null;
  priceIqd?: number;
  maxPriceIqd?: number;
  originalPriceIqd?: number | null;
  discountPercent: number;
  rating: number;
  reviewCount: number;
  images: string[];
  colors: LiveSheinColorVariant[];
  sizes: LiveSheinSizeOption[];
  attributes: { name: string; value: string }[];
  photoReviews: LiveSheinPhotoReview[];
  inStock: boolean;
  stockCount?: number;
  isFallback?: boolean;
}

export interface LiveRealtimeStockResult {
  goodsId: string;
  inStock: boolean;
  variantAvailable?: boolean;
  stockCount: number;
  stockKnown?: boolean;
  confirmedOutOfStock?: boolean;
  sizes: Array<{
    id: string;
    name: string;
    skuCode: string;
    stock: number;
    inStock: boolean;
    stockKnown?: boolean;
  }>;
  checkedAt: number;
}

interface SheinSession {
  cookieMap: Map<string, string>;
  cookieHeader: string;
  csrfToken: string;
  createdAt: number;
}

interface RealPriceRecord {
  saleUsd: number;
  retailUsd: number;
  expiresAt: number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

let cachedSession: SheinSession | null = null;
let sessionPromise: Promise<SheinSession> | null = null;
let latestKwdToUsdRate: number = PRICING_CONFIG.DEFAULT_KWD_TO_USD;

// Dedicated ephemeral cart session used solely inside a mutex to resolve genuine Kuwait checkout prices
let cartSession: SheinSession | null = null;
let cartLock: Promise<void> = Promise.resolve();

interface MaxSkuPriceRecord {
  maxRatio: number;
  maxPriceUsd?: number;
  expiresAt: number;
}

interface PageCacheEntry {
  value: { items: LiveSheinCatalogItem[]; hasMore: boolean; totalEstimate: number };
  freshUntil: number;
  expiresAt: number;
}

const pageCache = new Map<string, PageCacheEntry>();
interface CategoryDiversePoolEntry {
  items: LiveSheinCatalogItem[];
  totalEstimate: number;
  freshUntil: number;
  expiresAt: number;
}
const MAX_DIVERSE_POOL_CACHE = 80;
const categoryDiversePoolCache = new Map<string, CategoryDiversePoolEntry>();
const inflightDiversePools = new Map<
  string,
  Promise<{ items: LiveSheinCatalogItem[]; totalEstimate: number }>
>();
const inflightPageRequests = new Map<
  string,
  Promise<{ items: LiveSheinCatalogItem[]; hasMore: boolean; totalEstimate: number }>
>();
const detailCache = new Map<string, CacheEntry<LiveSheinProductDetail>>();
const realPriceCache = new Map<string, RealPriceRecord>();
const maxSkuPriceCache = new Map<string, MaxSkuPriceRecord>();
const photoReviewsCache = new Map<
  string,
  CacheEntry<{ reviews: LiveSheinPhotoReview[]; totalPhotos: number }>
>();
const inflightPhotoReviewRequests = new Map<
  string,
  Promise<{ reviews: LiveSheinPhotoReview[]; totalPhotos: number }>
>();
const realtimeStockCache = new Map<string, CacheEntry<LiveRealtimeStockResult>>();
const browseStockCache = new Map<string, CacheEntry<LiveRealtimeStockResult>>();
const lastSavedRealtimeStock = new Map<string, LiveRealtimeStockResult>();
const inflightStockRequests = new Map<string, Promise<LiveRealtimeStockResult | null>>();
const trendTabsCache: {
  tabs: SheinChannelConfig[];
  expiresAt: number;
} = { tabs: [], expiresAt: 0 };

function pruneExpiredFromMap<T extends { expiresAt: number }>(
  map: Map<string, T>,
  now = Date.now()
): void {
  for (const [key, entry] of map.entries()) {
    if (!entry || now >= entry.expiresAt) {
      map.delete(key);
    }
  }
}

function setBoundedCacheEntry<T>(
  map: Map<string, CacheEntry<T>>,
  key: string,
  value: T,
  ttlMs: number,
  maxSize: number
): void {
  const now = Date.now();
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    pruneExpiredFromMap(map, now);
    while (map.size >= maxSize) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }
  map.set(key, { value, expiresAt: now + ttlMs });
}

function setCachedMaxSkuPrice(
  goodsId: string,
  maxRatio: number,
  maxPriceUsd?: number
): void {
  const now = Date.now();
  if (maxSkuPriceCache.has(goodsId)) {
    maxSkuPriceCache.delete(goodsId);
  } else if (maxSkuPriceCache.size >= MAX_REAL_PRICE_CACHE) {
    pruneExpiredFromMap(maxSkuPriceCache, now);
    while (maxSkuPriceCache.size >= MAX_REAL_PRICE_CACHE) {
      const oldestKey = maxSkuPriceCache.keys().next().value;
      if (oldestKey === undefined) break;
      maxSkuPriceCache.delete(oldestKey);
    }
  }
  maxSkuPriceCache.set(goodsId, {
    maxRatio: Number.isFinite(maxRatio) && maxRatio >= 1 ? maxRatio : 1,
    ...(maxPriceUsd && maxPriceUsd > 0 ? { maxPriceUsd } : {}),
    expiresAt: now + REAL_PRICE_TTL_MS,
  });
}

function getCachedMaxSkuPrice(goodsId: string): MaxSkuPriceRecord | null {
  const rec = maxSkuPriceCache.get(goodsId);
  if (!rec) return null;
  if (Date.now() >= rec.expiresAt) {
    maxSkuPriceCache.delete(goodsId);
    return null;
  }
  return rec;
}

const cacheSweepInterval = setInterval(() => {
  const now = Date.now();
  pruneExpiredFromMap(pageCache, now);
  pruneExpiredFromMap(detailCache, now);
  pruneExpiredFromMap(realtimeStockCache, now);
  pruneExpiredFromMap(browseStockCache, now);
  pruneExpiredFromMap(realPriceCache, now);
  pruneExpiredFromMap(maxSkuPriceCache, now);
  pruneExpiredFromMap(photoReviewsCache, now);
}, CACHE_SWEEP_INTERVAL_MS);
if (typeof cacheSweepInterval.unref === 'function') cacheSweepInterval.unref();

// In-memory deduplicated index of real SHEIN products fetched across channels/trends (persisted silently on disk)
const liveProductIndex = new Map<string, LiveSheinCatalogItem>();

let sheinCooldownUntil = 0;
let lastClientActivityAt = Date.now();
let catalogPersistTimer: ReturnType<typeof setTimeout> | null = null;
let stockPersistTimer: ReturnType<typeof setTimeout> | null = null;

export function markCatalogClientActivity(): void {
  lastClientActivityAt = Date.now();
}

export function isSheinCooldownActive(): boolean {
  return Date.now() < sheinCooldownUntil;
}

function markSheinWafBlock(status = 403): void {
  const duration = status === 429 ? 60_000 : WAF_COOLDOWN_MS;
  sheinCooldownUntil = Math.max(sheinCooldownUntil, Date.now() + duration);
  cachedSession = null;
  cartSession = null;
}

function parseJsonResponseSafely<T>(rawText: string, status = 200): T {
  const trimmed = String(rawText || '').trim();
  if (!trimmed || trimmed.startsWith('<')) {
    // Only trip the global cooldown on actual 403/429 rate-limit/WAF responses,
    // not on an empty/HTML hiccup from a single minor endpoint (e.g. suggestions/reviews).
    if (status === 403 || status === 429) {
      markSheinWafBlock(status);
    }
    throw new Error(status === 403 || status === 429 ? 'SHEIN_WAF_HTML_BLOCK' : 'SHEIN_EMPTY_OR_HTML');
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    if (status === 403 || status === 429) {
      markSheinWafBlock(status);
    }
    throw new Error('SHEIN_INVALID_JSON');
  }
}

interface StockSyncEntry {
  inStock: boolean;
  stockCount: number | null;
  checkedAt: number;
}
const stockSyncMap = new Map<string, StockSyncEntry>();
const trackedStockGoodsIds = new Set<string>();
let stockSyncInterval: ReturnType<typeof setInterval> | null = null;
let stockSyncRunning = false;

try {
  if (fs.existsSync(STOCK_CACHE_FILE)) {
    const rawCache = JSON.parse(fs.readFileSync(STOCK_CACHE_FILE, 'utf8')) as Record<string, StockSyncEntry>;
    if (rawCache && typeof rawCache === 'object') {
      for (const [gid, entry] of Object.entries(rawCache)) {
        if (/^\d{4,20}$/.test(gid) && entry && typeof entry.inStock === 'boolean') {
          const parsedCount =
            typeof entry.stockCount === 'number' && Number.isFinite(entry.stockCount)
              ? Math.max(0, Math.trunc(entry.stockCount))
              : null;
          const meetsMin = entry.inStock && (parsedCount === null || parsedCount >= MIN_REQUIRED_STOCK);
          stockSyncMap.set(gid, {
            inStock: meetsMin,
            stockCount: parsedCount,
            checkedAt: Number(entry.checkedAt) || 0,
          });
          trackedStockGoodsIds.add(gid);
        }
      }
    }
  }
} catch {
  // Ignore silent stock cache load failure
}

try {
  if (fs.existsSync(CATALOG_INDEX_FILE)) {
    const rawCatalog = JSON.parse(fs.readFileSync(CATALOG_INDEX_FILE, 'utf8')) as LiveSheinCatalogItem[];
    if (Array.isArray(rawCatalog)) {
      for (const item of rawCatalog) {
        if (
          item &&
          /^\d{4,20}$/.test(String(item.goodsId || '')) &&
          item.image &&
          Number(item.priceUsd) > 0
        ) {
          const stEntry = stockSyncMap.get(item.goodsId);
          if (stEntry && (!stEntry.inStock || (typeof stEntry.stockCount === 'number' && stEntry.stockCount < MIN_REQUIRED_STOCK))) {
            continue;
          }
          const extraRate = getCategoryExtraSurchargeRate({
            channelHint: item.channelHint,
            catId: item.catId,
            categoryName: item.categoryName,
            name: item.name,
          });
          const refreshedDisc = calculateDiscountInfo(
            Number(item.priceUsd),
            item.originalPriceUsd ?? null,
            item.goodsId,
            extraRate
          );
          const refreshedMaxIqd =
            item.maxPriceUsd && Number(item.maxPriceUsd) > Number(item.priceUsd)
              ? calculateIqdPrice(Number(item.maxPriceUsd), extraRate)
              : refreshedDisc.priceIqd;
          liveProductIndex.set(item.goodsId, {
            ...item,
            extraSurchargeRate: extraRate,
            priceIqd: refreshedDisc.priceIqd,
            maxPriceIqd: refreshedMaxIqd,
            originalPriceIqd: refreshedDisc.originalPriceIqd,
            discountPercent: refreshedDisc.discountPercent,
          });
          trackedStockGoodsIds.add(item.goodsId);
        }
      }
    }
  }
} catch {
  // Ignore catalog index disk load failure
}

function persistStockCacheSilently(): void {
  try {
    const obj: Record<string, StockSyncEntry> = {};
    let count = 0;
    for (const [gid, entry] of stockSyncMap.entries()) {
      obj[gid] = entry;
      if (++count >= 3000) break;
    }
    void fs.promises.writeFile(STOCK_CACHE_FILE, JSON.stringify(obj), 'utf8').catch(() => {});
  } catch {
    // Ignore disk write failure
  }
}

function scheduleStockCachePersist(): void {
  if (stockPersistTimer) return;
  stockPersistTimer = setTimeout(() => {
    stockPersistTimer = null;
    persistStockCacheSilently();
  }, 2500);
  if (typeof stockPersistTimer.unref === 'function') stockPersistTimer.unref();
}

export function getSyncedStockStatus(goodsId: string): boolean {
  const entry = stockSyncMap.get(goodsId);
  if (!entry) return true;
  if (!entry.inStock) return false;
  if (typeof entry.stockCount === 'number' && entry.stockCount < MIN_REQUIRED_STOCK) {
    return false;
  }
  return true;
}

function updateStockStatus(goodsId: string, inStock: boolean, stockCount?: number): void {
  if (!/^\d{4,20}$/.test(goodsId)) return;
  const normalizedCount =
    typeof stockCount === 'number' && Number.isFinite(stockCount)
      ? Math.max(0, Math.trunc(stockCount))
      : null;
  const effectiveInStock =
    Boolean(inStock) && (normalizedCount === null || normalizedCount >= MIN_REQUIRED_STOCK);

  if (stockSyncMap.size >= 8000 && !stockSyncMap.has(goodsId)) {
    const oldest = stockSyncMap.keys().next().value;
    if (oldest) stockSyncMap.delete(oldest);
  }
  stockSyncMap.set(goodsId, {
    inStock: effectiveInStock,
    stockCount: normalizedCount,
    checkedAt: Date.now(),
  });
  trackedStockGoodsIds.add(goodsId);

  const indexed = liveProductIndex.get(goodsId);
  if (indexed) {
    if (!effectiveInStock) {
      liveProductIndex.delete(goodsId);
    } else {
      indexed.inStock = true;
      if (normalizedCount !== null) {
        indexed.stockCount = normalizedCount;
      }
    }
  }
  const cachedDetail = detailCache.get(goodsId);
  if (cachedDetail) {
    cachedDetail.value.inStock = effectiveInStock;
    if (normalizedCount !== null) {
      cachedDetail.value.stockCount = normalizedCount;
    }
  }
}

export function applySyncedStockToItems<
  T extends { goodsId: string; inStock?: boolean; stockCount?: number }
>(items: T[]): T[] {
  const available: T[] = [];
  for (const item of items) {
    if (!item || item.inStock === false) continue;
    if (typeof item.stockCount === 'number' && item.stockCount < MIN_REQUIRED_STOCK) {
      continue;
    }
    const entry = stockSyncMap.get(item.goodsId);
    if (
      entry &&
      (!entry.inStock ||
        (typeof entry.stockCount === 'number' && entry.stockCount < MIN_REQUIRED_STOCK))
    ) {
      continue;
    }
    const resolvedCount =
      entry && typeof entry.stockCount === 'number' ? entry.stockCount : item.stockCount;
    available.push({
      ...item,
      inStock: true,
      ...(typeof resolvedCount === 'number' ? { stockCount: resolvedCount } : {}),
    });
  }
  return available;
}

export async function verifyItemsLiveStockFast<
  T extends { goodsId: string; inStock?: boolean; stockCount?: number }
>(items: T[], maxBudgetMs = 800, maxTargetCount = 16): Promise<T[]> {
  if (!Array.isArray(items) || items.length === 0) return [];
  const now = Date.now();
  const toCheck: string[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    if (!item || item.inStock === false) continue;
    const gid = String(item.goodsId || '').trim();
    if (!/^\d{4,20}$/.test(gid) || seen.has(gid)) continue;
    seen.add(gid);
    const entry = stockSyncMap.get(gid);
    if (!entry || entry.stockCount === null || now - entry.checkedAt >= REALTIME_STOCK_CACHE_TTL_MS) {
      toCheck.push(gid);
    }
  }

  if (toCheck.length > 0 && !isSheinCooldownActive()) {
    const primaryTarget = toCheck.slice(0, Math.max(8, maxTargetCount));
    const deadline = Date.now() + Math.max(450, maxBudgetMs);
    const CHUNK = 8;
    for (let i = 0; i < primaryTarget.length; i += CHUNK) {
      if (isSheinCooldownActive()) break;
      const remainingMs = deadline - Date.now();
      if (remainingMs < 200) break;
      const chunk = primaryTarget.slice(i, i + CHUNK);
      const perReqTimeout = Math.min(1300, Math.max(450, remainingMs));
      await Promise.race([
        Promise.allSettled(chunk.map((gid) => fetchLiveRealtimeStock(gid, perReqTimeout, false))),
        new Promise<void>((resolve) => setTimeout(resolve, remainingMs)),
      ]);
      if (maxBudgetMs > 1000 && i + CHUNK < primaryTarget.length) {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
    registerTrackedGoodsIds(toCheck);
  }

  return applySyncedStockToItems(items);
}

function scheduleBackgroundStockVerification<
  T extends { goodsId: string; inStock?: boolean; stockCount?: number }
>(items: T[], startIndex = 0, maxItems = 32): void {
  if (isSheinCooldownActive() || !Array.isArray(items) || items.length <= startIndex) return;
  const slice = items.slice(startIndex, startIndex + maxItems);
  if (slice.length === 0) return;
  const now = Date.now();
  const needsCheck = slice.some((it) => {
    const entry = stockSyncMap.get(String(it.goodsId || '').trim());
    return !entry || entry.stockCount === null || now - entry.checkedAt >= REALTIME_STOCK_CACHE_TTL_MS;
  });
  if (!needsCheck) return;
  const t = setTimeout(() => {
    void verifyItemsLiveStockFast(slice, 1800, maxItems).catch(() => {});
  }, 35);
  if (typeof t.unref === 'function') t.unref();
}

function registerTrackedGoodsIds(goodsIds: string[]): void {
  for (const id of goodsIds) {
    if (/^\d{4,20}$/.test(id) && trackedStockGoodsIds.size < 12000) {
      trackedStockGoodsIds.add(id);
    }
  }
}

function scheduleCatalogIndexPersist(): void {
  if (catalogPersistTimer) return;
  catalogPersistTimer = setTimeout(() => {
    catalogPersistTimer = null;
    try {
      const snapshot = Array.from(liveProductIndex.values()).slice(-3000);
      void fs.promises.writeFile(CATALOG_INDEX_FILE, JSON.stringify(snapshot), 'utf8').catch(() => {});
    } catch {
      // Ignore disk write failure
    }
  }, 10_000);
  if (typeof catalogPersistTimer.unref === 'function') catalogPersistTimer.unref();
}

function indexProducts(items: LiveSheinCatalogItem[]): void {
  let added = false;
  for (const item of items) {
    if (!item.goodsId || !item.image || item.priceUsd <= 0) continue;
    trackedStockGoodsIds.add(item.goodsId);
    if (liveProductIndex.size >= MAX_INDEX_SIZE && !liveProductIndex.has(item.goodsId)) {
      const oldestKey = liveProductIndex.keys().next().value;
      if (oldestKey) liveProductIndex.delete(oldestKey);
    }
    liveProductIndex.set(item.goodsId, item);
    added = true;
  }
  if (added) {
    scheduleCatalogIndexPersist();
  }
}

function queryIndexedCatalogFallback(params: {
  channelKey: string;
  subKey?: string;
  brandKey?: string;
  query?: string;
  sortMode: CatalogSortMode;
  page: number;
  pageSize?: number;
}): { items: LiveSheinCatalogItem[]; hasMore: boolean; totalEstimate: number } {
  const pageSize = params.pageSize || 60;
  const allIndexed = applySyncedStockToItems(Array.from(liveProductIndex.values()));
  if (allIndexed.length === 0) {
    return { items: [], hasMore: false, totalEstimate: 0 };
  }

  let filtered = allIndexed;
  if (params.query) {
    const tokens = params.query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    const matches = allIndexed.filter((it) => {
      const hay = `${it.name} ${it.categoryName} ${it.subBrand || ''} ${it.goodsId}`.toLowerCase();
      return tokens.some((tok) => hay.includes(tok));
    });
    if (matches.length > 0) filtered = matches;
  } else if (params.channelKey && params.channelKey !== 'all' && !params.channelKey.startsWith('trend-')) {
    let chMatches = allIndexed.filter((it) => {
      if (!matchesChannelStrictly(it, params.channelKey)) return false;
      if (params.brandKey && (it.subBrand || '').toLowerCase() !== params.brandKey.toLowerCase()) {
        return `${it.name} ${it.subBrand || ''}`.toLowerCase().includes(params.brandKey.toLowerCase());
      }
      return true;
    });
    if (params.subKey) {
      const chCfg = CORE_SHEIN_CHANNELS.find((c) => c.id === params.channelKey);
      const subCfg = (chCfg?.subcategories || []).find((s) => s.id === params.subKey);
      if (subCfg) {
        const kwTokens = `${subCfg.keyword || ''} ${subCfg.label || ''}`
          .toLowerCase()
          .split(/\s+/)
          .filter((t) => t.length >= 3);
        if (kwTokens.length > 0) {
          chMatches = chMatches.filter((it) => {
            const hay = `${it.name} ${it.categoryName}`.toLowerCase();
            return kwTokens.some((tok) => hay.includes(tok));
          });
        }
      }
    }
    filtered = chMatches;
  }

  const sorted = sortCatalogItems(filtered, params.sortMode, params.channelKey);
  if (sorted.length === 0) {
    return { items: [], hasMore: false, totalEstimate: 0 };
  }
  const start = (Math.max(1, params.page) - 1) * pageSize;
  if (start >= sorted.length) {
    return { items: [], hasMore: false, totalEstimate: sorted.length };
  }
  const slice = sorted.slice(start, start + pageSize);
  const hasMore = start + slice.length < sorted.length;
  return {
    items: slice,
    hasMore,
    totalEstimate: sorted.length,
  };
}

export function getIndexedCatalogItemPrice(
  goodsId: string
): {
  priceUsd: number;
  originalPriceUsd: number | null;
  priceIqd: number;
  originalPriceIqd: number | null;
  inStock: boolean;
} | null {
  const cleanId = String(goodsId || '').trim();
  if (!/^\d{4,20}$/.test(cleanId)) return null;
  const cachedDetail = detailCache.get(cleanId);
  if (cachedDetail && cachedDetail.value && cachedDetail.value.priceUsd > 0) {
    const extraRate = getCategoryExtraSurchargeRate({
      catId: cachedDetail.value.catId,
      categoryName: cachedDetail.value.categoryName,
      name: cachedDetail.value.name,
      extraSurchargeRate: cachedDetail.value.extraSurchargeRate,
    });
    const disc = calculateDiscountInfo(
      cachedDetail.value.priceUsd,
      cachedDetail.value.originalPriceUsd,
      cleanId,
      extraRate
    );
    return {
      priceUsd: cachedDetail.value.priceUsd,
      originalPriceUsd: cachedDetail.value.originalPriceUsd,
      priceIqd: disc.priceIqd,
      originalPriceIqd: disc.originalPriceIqd,
      inStock: cachedDetail.value.inStock !== false,
    };
  }
  const indexed = liveProductIndex.get(cleanId);
  if (indexed && indexed.priceUsd > 0) {
    const extraRate = getCategoryExtraSurchargeRate({
      channelHint: indexed.channelHint,
      catId: indexed.catId,
      categoryName: indexed.categoryName,
      name: indexed.name,
      extraSurchargeRate: indexed.extraSurchargeRate,
    });
    const disc = calculateDiscountInfo(
      indexed.priceUsd,
      indexed.originalPriceUsd,
      cleanId,
      extraRate
    );
    return {
      priceUsd: indexed.priceUsd,
      originalPriceUsd: indexed.originalPriceUsd,
      priceIqd: disc.priceIqd,
      originalPriceIqd: disc.originalPriceIqd,
      inStock: getSyncedStockStatus(cleanId),
    };
  }
  return null;
}

function getCachedRealPrice(goodsId: string): RealPriceRecord | null {
  const entry = realPriceCache.get(goodsId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    realPriceCache.delete(goodsId);
    return null;
  }
  return entry;
}

function setCachedRealPrice(goodsId: string, saleUsd: number, retailUsd: number): void {
  if (!goodsId || !Number.isFinite(saleUsd) || saleUsd <= 0) return;
  if (realPriceCache.size >= MAX_REAL_PRICE_CACHE && !realPriceCache.has(goodsId)) {
    const oldestKey = realPriceCache.keys().next().value;
    if (oldestKey) realPriceCache.delete(oldestKey);
  }
  realPriceCache.set(goodsId, {
    saleUsd,
    retailUsd: retailUsd >= saleUsd ? retailUsd : saleUsd,
    expiresAt: Date.now() + REAL_PRICE_TTL_MS,
  });
}

function isAllowedImageHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'ltwebstatic.com' ||
    lower.endsWith('.ltwebstatic.com') ||
    lower === 'shein.com' ||
    lower.endsWith('.shein.com')
  );
}

export function sanitizeSheinImageUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  let candidate = raw.trim();
  if (candidate.startsWith('//')) {
    candidate = `https:${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    if (!isAllowedImageHost(parsed.hostname)) return '';
    parsed.protocol = 'https:';
    return parsed.toString();
  } catch {
    return '';
  }
}

function sanitizeSheinReviewImageUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const trimmed = raw.trim();
  if (/^(https?:)?\/\//i.test(trimmed)) {
    const cleaned = sanitizeSheinImageUrl(trimmed);
    if (!cleaned) return '';
    try {
      const parsed = new URL(cleaned);
      // Paths under /images3/, /images2/, /images/ (not images3_pi/images3_abc/images3_spmp) are hosted on img.shein.com
      if (
        parsed.hostname.toLowerCase() === 'img.ltwebstatic.com' &&
        /^\/images\d*\//i.test(parsed.pathname)
      ) {
        parsed.hostname = 'img.shein.com';
        return parsed.toString();
      }
      return cleaned;
    } catch {
      return cleaned;
    }
  }
  const cleanRel = trimmed.replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('..') || !/^[a-zA-Z0-9_.\-\/]+$/.test(cleanRel)) {
    return '';
  }
  const host = /^images\d*\//i.test(cleanRel)
    ? 'https://img.shein.com'
    : 'https://img.ltwebstatic.com';
  return sanitizeSheinImageUrl(`${host}/${cleanRel}`);
}

function parseUsdValue(priceObj: unknown): number {
  if (!priceObj || typeof priceObj !== 'object') return 0;
  const obj = priceObj as Record<string, unknown>;
  if (obj.usdAmount !== undefined && obj.usdAmount !== null && String(obj.usdAmount).trim() !== '') {
    const usdNum =
      typeof obj.usdAmount === 'number'
        ? obj.usdAmount
        : Number.parseFloat(String(obj.usdAmount));
    if (Number.isFinite(usdNum) && usdNum > 0) {
      return Math.round(usdNum * 100) / 100;
    }
  }
  const rawAmt = obj.amount;
  const amtNum =
    typeof rawAmt === 'number' ? rawAmt : Number.parseFloat(String(rawAmt ?? ''));
  if (!Number.isFinite(amtNum) || amtNum <= 0) return 0;
  const sym = String(obj.amountWithSymbol ?? obj.symbol ?? obj.currency ?? '');
  if (/kwd|د\.ك|\bkd\b/i.test(sym)) {
    return convertCurrencyAmountToUsd(amtNum, 'KWD', latestKwdToUsdRate);
  }
  return Math.round(amtNum * 100) / 100;
}

function applyKuwaitPrice(rawUsd: number): number {
  if (!Number.isFinite(rawUsd) || rawUsd <= 0) return 0;
  return Math.round(rawUsd * SHEIN_USD_MULTIPLIER * 100) / 100;
}

function mergeCookiesFromHeaders(
  cookieMap: Map<string, string>,
  headers: Headers
): void {
  const setCookies =
    typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  for (const rawCookie of setCookies) {
    const pair = rawCookie.split(';')[0] || '';
    const eqIndex = pair.indexOf('=');
    if (eqIndex > 0) {
      const name = pair.slice(0, eqIndex).trim();
      const value = pair.slice(eqIndex + 1).trim();
      if (name && value) {
        cookieMap.set(name, value);
      }
    }
  }
}

function serializeCookieMap(cookieMap: Map<string, string>): string {
  return Array.from(cookieMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function syncSessionCookies(session: SheinSession, headers: Headers): void {
  mergeCookiesFromHeaders(session.cookieMap, headers);
  session.cookieMap.set('currency', PRICING_CONFIG.SHEIN_REGION.currency);
  session.cookieMap.set('language', PRICING_CONFIG.SHEIN_REGION.language);
  session.cookieMap.set('country_id', PRICING_CONFIG.SHEIN_REGION.countryId);
  session.cookieMap.set('countryCode', PRICING_CONFIG.SHEIN_REGION.countryCode);
  session.cookieMap.set('country', PRICING_CONFIG.SHEIN_REGION.countryCode);
  session.cookieMap.set('local_country', PRICING_CONFIG.SHEIN_REGION.countryCode);
  session.cookieHeader = serializeCookieMap(session.cookieMap);
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit
): Promise<globalThis.Response> {
  if (isSheinCooldownActive()) {
    throw new Error('SHEIN_WAF_COOLDOWN');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (res.status === 403 || res.status === 429) {
      markSheinWafBlock(res.status);
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function createSheinKuwaitSession(): Promise<SheinSession> {
  if (isSheinCooldownActive()) {
    throw new Error('SHEIN_WAF_COOLDOWN');
  }
  const region = PRICING_CONFIG.SHEIN_REGION;
  const cookieMap = new Map<string, string>([
    ['country_id', region.countryId],
    ['countryCode', region.countryCode],
    ['country', region.countryCode],
    ['local_country', region.countryCode],
    ['currency', region.currency],
    ['language', region.language],
  ]);

  const landingUrl = `${region.siteHost}/cart/share/landing?group_id=1&countryCode=${region.countryCode}&local_country=${region.countryCode}`;

  const landingRes = await fetchWithTimeout(landingUrl, {
    method: 'GET',
    headers: {
      'User-Agent': MOBILE_UA,
      'Accept-Language': region.acceptLanguage,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      Cookie: serializeCookieMap(cookieMap),
    },
  });

  if (landingRes.status === 403 || landingRes.status === 429) {
    markSheinWafBlock(landingRes.status);
    throw new Error('SHEIN_WAF_COOLDOWN');
  }

  const html = await landingRes.text();
  mergeCookiesFromHeaders(cookieMap, landingRes.headers);
  cookieMap.set('currency', region.currency);
  cookieMap.set('language', region.language);
  cookieMap.set('country_id', region.countryId);
  cookieMap.set('countryCode', region.countryCode);
  cookieMap.set('country', region.countryCode);
  cookieMap.set('local_country', region.countryCode);

  const kwdRateMatch = html.match(/"KWD"[\s\S]{0,450}?"reverse_exchange_rate"\s*:\s*"?([0-9]+(?:\.[0-9]+)?)"?/);
  if (kwdRateMatch?.[1]) {
    const parsedRate = Number.parseFloat(kwdRateMatch[1]);
    if (Number.isFinite(parsedRate) && parsedRate > 2 && parsedRate < 5) {
      latestKwdToUsdRate = parsedRate;
    }
  }

  const csrfMatch = html.match(/csrf_token['"]?\s*:\s*['"]([^'"]+)['"]/);
  const csrfToken = csrfMatch?.[1] || '';

  // Bind session address explicitly to Kuwait (countryId: 117, value: KW)
  try {
    const updateRes = await fetchWithTimeout(
      `${region.siteHost}/api/common/userInfoManager/update`,
      {
        method: 'POST',
        headers: {
          'User-Agent': MOBILE_UA,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/plain, */*',
          'x-requested-with': 'XMLHttpRequest',
          'x-csrf-token': csrfToken,
          Cookie: serializeCookieMap(cookieMap),
          Origin: 'https://m.shein.com',
          Referer: landingUrl,
        },
        body: JSON.stringify({
          key: 'address',
          actionType: 'AddressList/setUserAddress',
          value: {
            addressId: '',
            countryId: region.countryId,
            stateId: '',
            cityId: '',
            districtId: '',
            state: '',
            city: '',
            district: '',
            postcode: '',
            countryName: region.countryName,
            value: region.countryCode,
          },
        }),
      }
    );
    mergeCookiesFromHeaders(cookieMap, updateRes.headers);
    cookieMap.set('currency', region.currency);
    cookieMap.set('language', region.language);
    cookieMap.set('country_id', region.countryId);
    cookieMap.set('countryCode', region.countryCode);
    cookieMap.set('country', region.countryCode);
    cookieMap.set('local_country', region.countryCode);
  } catch {
    // Non-fatal
  }

  return {
    cookieMap,
    cookieHeader: serializeCookieMap(cookieMap),
    csrfToken,
    createdAt: Date.now(),
  };
}

export async function getSheinKuwaitSession(forceRefresh = false): Promise<SheinSession> {
  if (
    !forceRefresh &&
    cachedSession &&
    Date.now() - cachedSession.createdAt < SESSION_TTL_MS
  ) {
    return cachedSession;
  }

  if (!sessionPromise || forceRefresh) {
    sessionPromise = createSheinKuwaitSession()
      .then((session) => {
        cachedSession = session;
        return session;
      })
      .finally(() => {
        sessionPromise = null;
      });
  }

  return sessionPromise;
}

export const getSheinUaeSession = getSheinKuwaitSession;

let cartWafCooldownUntil = 0;

function isCartResolverCooldownActive(): boolean {
  return Date.now() < cartWafCooldownUntil;
}

async function fetchCartEndpointWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<globalThis.Response> {
  if (isCartResolverCooldownActive()) {
    throw new Error('SHEIN_CART_WAF_COOLDOWN');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (res.status === 403 || res.status === 429) {
      cartWafCooldownUntil = Date.now() + 45_000;
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function createSheinKuwaitCartSession(): Promise<SheinSession> {
  if (isCartResolverCooldownActive()) {
    throw new Error('SHEIN_CART_WAF_COOLDOWN');
  }
  const region = PRICING_CONFIG.SHEIN_REGION;
  const cookieMap = new Map<string, string>([
    ['country_id', region.countryId],
    ['countryCode', region.countryCode],
    ['country', region.countryCode],
    ['local_country', region.countryCode],
    ['currency', region.currency],
    ['language', region.language],
  ]);

  const landingUrl = `${region.siteHost}/cart/share/landing?group_id=1&countryCode=${region.countryCode}&local_country=${region.countryCode}`;
  const landingRes = await fetchCartEndpointWithTimeout(
    landingUrl,
    {
      method: 'GET',
      headers: {
        'User-Agent': MOBILE_UA,
        'Accept-Language': region.acceptLanguage,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        Cookie: serializeCookieMap(cookieMap),
      },
    },
    8000
  );
  if (landingRes.status === 403 || landingRes.status === 429) {
    cartWafCooldownUntil = Date.now() + 45_000;
    throw new Error('SHEIN_CART_WAF_COOLDOWN');
  }

  const html = await landingRes.text();
  mergeCookiesFromHeaders(cookieMap, landingRes.headers);
  cookieMap.set('currency', region.currency);
  cookieMap.set('language', region.language);
  cookieMap.set('country_id', region.countryId);
  cookieMap.set('countryCode', region.countryCode);
  cookieMap.set('country', region.countryCode);
  cookieMap.set('local_country', region.countryCode);

  const csrfMatch = html.match(/csrf_token['"]?\s*:\s*['"]([^'"]+)['"]/);
  const csrfToken = csrfMatch?.[1] || '';

  return {
    cookieMap,
    cookieHeader: serializeCookieMap(cookieMap),
    csrfToken,
    createdAt: Date.now(),
  };
}

async function getCartResolverSession(forceRefresh = false): Promise<SheinSession> {
  if (
    !forceRefresh &&
    cartSession &&
    Date.now() - cartSession.createdAt < SESSION_TTL_MS
  ) {
    return cartSession;
  }
  cartSession = await createSheinKuwaitCartSession();
  return cartSession;
}

function withCartLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = cartLock.then(fn, fn);
  cartLock = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function buildApiHeaders(
  session: SheinSession,
  contentType?: string
): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': MOBILE_UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': PRICING_CONFIG.SHEIN_REGION.acceptLanguage,
    'x-requested-with': 'XMLHttpRequest',
    'x-csrf-token': session.csrfToken,
    AppCurrency: PRICING_CONFIG.SHEIN_REGION.currency,
    AppLanguage: PRICING_CONFIG.SHEIN_REGION.language,
    Cookie: session.cookieHeader,
    Origin: 'https://m.shein.com',
    Referer: `${PRICING_CONFIG.SHEIN_REGION.siteHost}/`,
  };
  if (contentType) {
    headers['Content-Type'] = contentType;
  }
  return headers;
}

interface PriceResolveCandidate {
  goodsId: string;
  skuCode: string;
  mallCode: string;
}

function extractPricesFromCartIndex(payload: unknown): {
  prices: Map<string, { saleUsd: number; retailUsd: number }>;
  cartIds: string[];
} {
  const prices = new Map<string, { saleUsd: number; retailUsd: number }>();
  const cartIds: string[] = [];

  if (!payload || typeof payload !== 'object') {
    return { prices, cartIds };
  }

  const info = (payload as Record<string, unknown>).info as
    | Record<string, unknown>
    | undefined;
  const mallCartInfo = (info?.mallCartInfo || {}) as Record<string, unknown>;
  const mallCarts = Array.isArray(mallCartInfo.mallCarts)
    ? mallCartInfo.mallCarts
    : [];

  const handleLine = (lineRaw: unknown) => {
    if (!lineRaw || typeof lineRaw !== 'object') return;
    const line = lineRaw as Record<string, unknown>;
    if (line.id) {
      const idStr = String(line.id).trim();
      if (/^\d+$/.test(idStr)) cartIds.push(idStr);
    }

    const gid = String(line.goodsId ?? line.goodId ?? line.goods_id ?? '').trim();
    if (!gid) return;

    const saleUsd =
      parseUsdValue(line.unitPrice) ||
      parseUsdValue(line.salePrice) ||
      parseUsdValue(line.unit_price_before_coupon) ||
      parseUsdValue(line.unit_price_before_point) ||
      parseUsdValue(line.real_unit_price_before_coupon) ||
      parseUsdValue(line.every_body_price);

    const suggestedObj = (line.suggestedSalePriceInfo || {}) as Record<
      string,
      unknown
    >;
    const retailUsd =
      parseUsdValue(suggestedObj.suggestedSalePrice) ||
      parseUsdValue(line.retailPrice) ||
      saleUsd;

    if (saleUsd > 0) {
      prices.set(gid, {
        saleUsd,
        retailUsd: retailUsd >= saleUsd ? retailUsd : saleUsd,
      });
    }
  };

  for (const mcRaw of mallCarts) {
    if (!mcRaw || typeof mcRaw !== 'object') continue;
    const mc = mcRaw as Record<string, unknown>;
    const shops = Array.isArray(mc.shops) ? mc.shops : [];
    for (const shopRaw of shops) {
      if (!shopRaw || typeof shopRaw !== 'object') continue;
      const shop = shopRaw as Record<string, unknown>;
      const contentData = Array.isArray(shop.contentData) ? shop.contentData : [];
      for (const cdRaw of contentData) {
        if (!cdRaw || typeof cdRaw !== 'object') continue;
        const cd = cdRaw as Record<string, unknown>;
        const lines = Array.isArray(cd.productLineInfoList)
          ? cd.productLineInfoList
          : [];
        for (const line of lines) {
          handleLine(line);
        }
      }
    }
  }

  return { prices, cartIds };
}

/**
 * Resolves exact genuine SHEIN Kuwait prices via SHEIN's cart pricing engine (`batch_add` + `cart/index` + `cart_delete`),
 * avoiding the inflated anti-bot/unauthenticated display prices returned by `information_flow` and `get_goods_detail`.
 */
async function resolveRealKuwaitPrices(
  candidates: PriceResolveCandidate[]
): Promise<Map<string, { saleUsd: number; retailUsd: number }>> {
  const result = new Map<string, { saleUsd: number; retailUsd: number }>();
  const missing: PriceResolveCandidate[] = [];
  const seenMissing = new Set<string>();

  for (const c of candidates) {
    const cached = getCachedRealPrice(c.goodsId);
    if (cached) {
      result.set(c.goodsId, { saleUsd: cached.saleUsd, retailUsd: cached.retailUsd });
      continue;
    }
    if (c.goodsId && c.skuCode && !seenMissing.has(c.goodsId)) {
      seenMissing.add(c.goodsId);
      missing.push(c);
    }
  }

  if (missing.length === 0 || isCartResolverCooldownActive()) return result;

  const pendingCleanupBatches: { session: SheinSession; ids: string[] }[] = [];

  await withCartLock(async () => {
    if (isCartResolverCooldownActive()) return;
    // Re-check cache in case an earlier queued task already resolved some IDs
    const stillMissing: PriceResolveCandidate[] = [];
    for (const c of missing) {
      const cached = getCachedRealPrice(c.goodsId);
      if (cached) {
        result.set(c.goodsId, { saleUsd: cached.saleUsd, retailUsd: cached.retailUsd });
      } else {
        stillMissing.push(c);
      }
    }
    if (stillMissing.length === 0) return;

    const BATCH_SIZE = 72;
    for (let offset = 0; offset < stillMissing.length; offset += BATCH_SIZE) {
      if (isCartResolverCooldownActive()) break;
      const batch = stillMissing.slice(offset, offset + BATCH_SIZE);

      const executeBatch = async (forceRefresh: boolean): Promise<boolean> => {
        if (isCartResolverCooldownActive()) return false;
        const session = await getCartResolverSession(forceRefresh);
        const productList = batch.map((item) => ({
          goods_id: item.goodsId,
          sku_code: item.skuCode,
          mall_code: item.mallCode || '1',
          quantity: '1',
        }));

        const addRes = await fetchCartEndpointWithTimeout(
          'https://m.shein.com/ar/bff-api/order/cart/batch_add?_ver=1.1.8&_lang=ar',
          {
            method: 'POST',
            headers: buildApiHeaders(session, 'application/json'),
            body: JSON.stringify({ product_list: productList }),
          },
          8000
        );
        syncSessionCookies(session, addRes.headers);
        const addJson = parseJsonResponseSafely<{ code?: string }>(
          await addRes.text(),
          addRes.status
        );
        if (addJson.code !== '0') {
          return false;
        }

        const idxRes = await fetchCartEndpointWithTimeout(
          'https://m.shein.com/ar/bff-api/order/mall/cart/index?_ver=1.1.8&_lang=ar',
          {
            method: 'POST',
            headers: buildApiHeaders(session, 'application/json'),
            body: JSON.stringify({ auto_use_coupon: 1, shipAction: 'add' }),
          },
          8000
        );
        syncSessionCookies(session, idxRes.headers);
        const idxJson = parseJsonResponseSafely<{ code?: string }>(
          await idxRes.text(),
          idxRes.status
        );
        if (idxJson.code !== '0') {
          return false;
        }

        const { prices, cartIds } = extractPricesFromCartIndex(idxJson);
        for (const [gid, price] of prices.entries()) {
          setCachedRealPrice(gid, price.saleUsd, price.retailUsd);
          result.set(gid, price);
        }

        if (cartIds.length > 0) {
          pendingCleanupBatches.push({ session, ids: cartIds });
        }
        return prices.size > 0;
      };

      try {
        const ok = await executeBatch(false);
        if (!ok) {
          await executeBatch(true);
        }
      } catch {
        cartSession = null;
      }
    }
  });

  // Run cart_delete after releasing prices to the caller, inside the FIFO lock so the next batch stays clean
  if (pendingCleanupBatches.length > 0) {
    void withCartLock(async () => {
      for (const cleanup of pendingCleanupBatches) {
        if (isCartResolverCooldownActive()) break;
        try {
          const delRes = await fetchCartEndpointWithTimeout(
            'https://m.shein.com/ar/bff-api/order/mall/cart_delete?_ver=1.1.8&_lang=ar',
            {
              method: 'POST',
              headers: buildApiHeaders(cleanup.session, 'application/json'),
              body: JSON.stringify({ ids: cleanup.ids, auto_use_coupon: 1 }),
            },
            7000
          );
          syncSessionCookies(cleanup.session, delRes.headers);
        } catch {
          cartSession = null;
        }
      }
    }).catch(() => {
      cartSession = null;
    });
  }

  return result;
}

const KNOWN_CATALOG_BRANDS: string[] = [
  'MAANGE',
  'SHEGLAM',
  'FOCALLURE',
  'PINKFLASH',
  'LAMEILA',
  'O.TWO.O',
  'SACE LADY',
  'HANDAIYAN',
  'FSJF FIX',
  'IMAGIC',
  'JUDYDOLL',
  'BIYA',
  'KISS BEAUTY',
  'NOVO',
  'UCANBE',
  'DAZY',
  'ROMWE',
  'EMERY ROSE',
  'MOTF',
  'FRENCHY',
  'EZwear',
  'MODELY',
  'Al Najma',
  'Najma',
  'Mulvari',
  'GlowEve',
  'Comfortcana',
  'Honeyspot',
  'SOLY HUX',
  'Anewsta',
  'Manfinity',
  'Vientiro',
  'Coreblaze',
  'GLOWMODE',
  'CUCCOO',
  'KAXA',
  'CAMEL',
  'AUMU',
  'SHILAN',
  'BAGSMART',
  'LOVEVOOK',
  'MVA',
  'REMAX',
  'BASEUS',
  'ANKER',
  'UGREEN',
  'LENOVO',
  'XIAOMI',
  'ATTACK SHARK',
  'ESSAGER',
  'TOOCKI',
  'HOCO',
  'ORAIMO',
  'NAVIFORCE',
  'CURREN',
  'POEDAGAR',
  'LIGE',
  'SKMEI',
  'OLEVS',
  'CASIO',
  'SULVGO',
  'PETSIN',
  'KONKA',
  'SOKANY',
];

const IGNORED_BRAND_TOKENS = new Set([
  'VNDR',
  'SHEIN',
  'LED',
  'USB',
  'DIY',
  'RGB',
  'NEW',
  'HOT',
  'SET',
  'PCS',
  'PRO',
  'MAX',
  'MINI',
  'HD',
  '4K',
  'UV',
  'PU',
  'Y2K',
  'A4',
  'A5',
  'UK',
  'US',
  'EU',
  'IP',
  'BT',
  'TV',
  'PC',
  'PS5',
  'OTHER',
]);

function extractBrandFromRawProduct(
  raw: Record<string, unknown>,
  cleanName: string
): string | undefined {
  const candidates = [
    raw.brand_name,
    raw.brand,
    raw.sub_brand,
    raw.goods_brand,
    raw.store_name,
    (raw.brandInfo as Record<string, unknown> | undefined)?.brand_name,
  ];
  for (const cand of candidates) {
    if (typeof cand !== 'string') continue;
    const cleaned = cand
      .trim()
      .replace(/شي\s*[إاأ]ن/gi, '')
      .replace(/shein/gi, '')
      .trim();
    if (
      cleaned.length >= 2 &&
      cleaned.length <= 32 &&
      !/^\d+$/.test(cleaned) &&
      !IGNORED_BRAND_TOKENS.has(cleaned.toUpperCase())
    ) {
      return cleaned;
    }
  }

  const upperName = cleanName.toUpperCase();
  for (const brand of KNOWN_CATALOG_BRANDS) {
    const bUp = brand.toUpperCase();
    const idx = upperName.indexOf(bUp);
    if (idx !== -1) {
      const before = idx === 0 ? ' ' : upperName[idx - 1];
      const after = idx + bUp.length >= upperName.length ? ' ' : upperName[idx + bUp.length];
      if (!/[A-Z0-9]/.test(before) && !/[A-Z0-9]/.test(after)) {
        return brand;
      }
    }
  }

  const leadingMatch = cleanName.match(/^([A-Z][A-Za-z0-9.&'-]{2,18}(?:\s+[A-Z][A-Za-z0-9.&'-]{1,12})?)\s+[\u0600-\u06FF]/);
  if (leadingMatch && leadingMatch[1]) {
    const token = leadingMatch[1].trim();
    const firstWord = token.split(/\s+/)[0].toUpperCase();
    if (
      token.length >= 3 &&
      token.length <= 24 &&
      !IGNORED_BRAND_TOKENS.has(token.toUpperCase()) &&
      !IGNORED_BRAND_TOKENS.has(firstWord)
    ) {
      return token;
    }
  }
  return undefined;
}

async function resolveMultiPriceMaxRatios(
  goodsIds: string[]
): Promise<void> {
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const gid of goodsIds) {
    if (!gid || seen.has(gid) || getCachedMaxSkuPrice(gid)) continue;
    seen.add(gid);
    missing.push(gid);
    if (missing.length >= 24) break;
  }
  if (missing.length === 0) return;

  let session: SheinSession;
  try {
    session = await getSheinUaeSession();
  } catch {
    return;
  }

  const headers = buildApiHeaders(session);
  const fetchOne = async (gid: string): Promise<void> => {
    const ctrl = new AbortController();
    const tmr = setTimeout(() => ctrl.abort(), 2200);
    try {
      const res = await fetch(
        `https://m.shein.com/ar/bff-api/product/get_goods_detail_realtime_data?_ver=1.1.8&_lang=ar&goods_id=${encodeURIComponent(gid)}`,
        { method: 'GET', headers, signal: ctrl.signal }
      );
      if (!res.ok) {
        if (res.status === 403 || res.status === 429) markSheinWafBlock(res.status);
        return;
      }
      const json = parseJsonResponseSafely<Record<string, unknown>>(await res.text(), res.status);
      const info = (json.info || {}) as Record<string, unknown>;
      const saleAttr = (info.saleAttr || {}) as Record<string, unknown>;
      const multi = (saleAttr.multiLevelSaleAttribute || {}) as Record<string, unknown>;
      const skuList = Array.isArray(multi.sku_list) ? multi.sku_list : [];
      const basePriceInfo = (info.priceInfo || {}) as Record<string, unknown>;
      const baseSaleUsd = parseUsdValue(basePriceInfo.salePrice);

      let minRawUsd = Number.POSITIVE_INFINITY;
      let maxRawUsd = 0;
      let inStockMinUsd = Number.POSITIVE_INFINITY;
      let inStockMaxUsd = 0;

      for (const skuItem of skuList) {
        if (!skuItem || typeof skuItem !== 'object') continue;
        const item = skuItem as Record<string, unknown>;
        const skuPriceObj = (item.priceInfo || {}) as Record<string, unknown>;
        const rawSkuUsd = parseUsdValue(skuPriceObj.salePrice);
        if (rawSkuUsd <= 0) continue;
        const stockNum = Number.parseInt(String(item.stock ?? '1'), 10);
        const inStock = !Number.isFinite(stockNum) || stockNum > 0;

        if (rawSkuUsd < minRawUsd) minRawUsd = rawSkuUsd;
        if (rawSkuUsd > maxRawUsd) maxRawUsd = rawSkuUsd;
        if (inStock) {
          if (rawSkuUsd < inStockMinUsd) inStockMinUsd = rawSkuUsd;
          if (rawSkuUsd > inStockMaxUsd) inStockMaxUsd = rawSkuUsd;
        }
      }

      const effMin =
        Number.isFinite(inStockMinUsd) && inStockMinUsd > 0
          ? inStockMinUsd
          : Number.isFinite(minRawUsd) && minRawUsd > 0
            ? minRawUsd
            : baseSaleUsd;
      const effMax = inStockMaxUsd > 0 ? inStockMaxUsd : maxRawUsd;

      if (effMin > 0 && effMax > effMin * 1.03) {
        // Clamp extreme anomalous ratios while accurately capturing accessory vs full-product spreads (e.g. $1.40 charm vs $5.29 bag -> 3.78x)
        const ratio = Math.min(25, Math.round((effMax / effMin) * 1000) / 1000);
        setCachedMaxSkuPrice(gid, ratio);
      } else {
        setCachedMaxSkuPrice(gid, 1);
      }
    } catch {
      // Ignore timeout on individual multi-price probe
    } finally {
      clearTimeout(tmr);
    }
  };

  await Promise.allSettled(missing.map((gid) => fetchOne(gid)));
}

async function normalizeRawCatalogItemsWithRealPrices(
  rawList: Record<string, unknown>[],
  channelHint?: string
): Promise<LiveSheinCatalogItem[]> {
  const preFiltered: {
    goodsId: string;
    sku: string;
    skuCode: string;
    mallCode: string;
    name: string;
    categoryName: string;
    catId?: string;
    subBrand?: string;
    image: string;
    hoverImage: string | null;
    rating: number;
    reviewCount: number;
    rawDiscountNum: number;
    isMultiPrice: boolean;
    rawDisplayUsd: number;
    hasPhotoReview?: boolean;
    isBestSeller?: boolean;
    salesCount?: number;
  }[] = [];

  const seenIds = new Set<string>();

  for (const raw of rawList) {
    const goodsId = String(raw.goods_id ?? '').trim();
    if (!/^\d{4,20}$/.test(goodsId) || seenIds.has(goodsId)) continue;

    const image = sanitizeSheinImageUrl(raw.goods_img ?? raw.goods_thumb);
    if (!image) continue;

    const rawName =
      typeof raw.goods_name === 'string' && raw.goods_name.trim()
        ? raw.goods_name.trim()
        : '';
    if (!rawName) continue;
    const name = rawName
      .replace(/شي\s*[إاأ]ن/gi, 'فندر')
      .replace(/shein/gi, 'VNDR');

    const skuCode = String(raw.fromSkuCode ?? raw.sku_code ?? '').trim();
    const mallCode = String(raw.mall_code ?? '1').trim() || '1';
    seenIds.add(goodsId);

    let hoverImage: string | null = null;
    if (Array.isArray(raw.detail_image)) {
      for (const candidate of raw.detail_image) {
        const cleaned = sanitizeSheinImageUrl(candidate);
        if (cleaned && cleaned !== image) {
          hoverImage = cleaned;
          break;
        }
      }
    }

    const ratingNum = Number.parseFloat(String(raw.comment_rank_average ?? '0'));
    const reviewNum = Number.parseInt(String(raw.comment_num ?? '0'), 10);
    const rawDiscountNum = Number.parseInt(
      String(raw.unit_discount ?? raw.retailDiscountPercent ?? '0'),
      10
    );

    // Note: in SHEIN listing APIs (`get_products_by_keywords` / `information_flow`), `raw.stock` is `'1'` / `'0'` (boolean availability),
    // NOT the total piece count. Actual piece count >= MIN_REQUIRED_STOCK (4) is verified live via `get_goods_detail_realtime_data`.
    const rawSoldOut =
      raw.is_sold_out === 1 ||
      raw.is_sold_out === '1' ||
      raw.is_sold_out === true ||
      raw.sale_state === 0 ||
      raw.sale_state === '0' ||
      raw.is_on_sale === 0 ||
      raw.is_on_sale === '0' ||
      raw.stock === 0 ||
      raw.stock === '0' ||
      raw.stock === false ||
      raw.goods_num === 0 ||
      raw.goods_num === '0';
    if (rawSoldOut) {
      updateStockStatus(goodsId, false, 0);
    }

    const isMultiPrice =
      raw.isSkcMultiPrice === '1' ||
      raw.isSkcMultiPrice === 1 ||
      raw.isSkcMultiPrice === true;

    const salesRaw =
      raw.sales_num ?? raw.sold_num ?? raw.sale_num ?? raw.order_num ?? 0;
    const salesCount = Number.parseInt(String(salesRaw).replace(/[^\d]/g, ''), 10);
    const labelStr = JSON.stringify(
      raw.goods_label ?? raw.label_info ?? raw.product_label ?? raw.tag ?? ''
    ).toLowerCase();
    const isBestSeller =
      raw.is_hot === 1 ||
      raw.is_hot === '1' ||
      raw.is_hot === true ||
      raw.is_best_seller === 1 ||
      raw.is_best_seller === true ||
      raw.hot_flag === 1 ||
      raw.hot_flag === '1' ||
      /bestseller|best.?seller|hot|trend|الأكثر|ترند|رائج/.test(labelStr) ||
      String(channelHint || '').startsWith('trend-');
    const cachedPhoto = photoReviewsCache.get(goodsId);
    const hasPhotoReview = Boolean(
      (cachedPhoto && cachedPhoto.value && cachedPhoto.value.totalPhotos > 0) ||
        raw.is_picture === 1 ||
        raw.is_picture === '1' ||
        raw.has_review_img === 1 ||
        raw.has_review_img === true ||
        (Array.isArray(raw.comment_image) && raw.comment_image.length > 0) ||
        (Array.isArray(raw.comment_image_list) && raw.comment_image_list.length > 0)
    );

    preFiltered.push({
      goodsId,
      sku: String(raw.goods_sn ?? raw.spu ?? '').trim(),
      skuCode,
      mallCode,
      name,
      categoryName:
        typeof raw.cate_name === 'string' && raw.cate_name.trim()
          ? raw.cate_name
              .trim()
              .replace(/شي\s*[إاأ]ن/gi, 'فندر')
              .replace(/shein/gi, 'VNDR')
          : 'فندر',
      catId: String(raw.cat_id ?? raw.cate_id ?? '').trim() || undefined,
      subBrand: extractBrandFromRawProduct(raw, name),
      image,
      hoverImage,
      rating: Number.isFinite(ratingNum) && ratingNum > 0 ? Math.min(5, ratingNum) : 0,
      reviewCount: Number.isFinite(reviewNum) && reviewNum > 0 ? reviewNum : 0,
      rawDiscountNum,
      isMultiPrice,
      rawDisplayUsd: getRawDisplayPrice(raw),
      hasPhotoReview,
      isBestSeller,
      salesCount: Number.isFinite(salesCount) && salesCount > 0 ? salesCount : undefined,
    });
  }

  // Multi-price SKU max ratios are learned automatically during real-time stock checks without extra parallel API bursts
  const realPrices = await resolveRealKuwaitPrices(
    preFiltered.map((p) => ({
      goodsId: p.goodsId,
      skuCode: p.skuCode,
      mallCode: p.mallCode,
    }))
  );

  const items: LiveSheinCatalogItem[] = [];
  for (const p of preFiltered) {
    const resolved = realPrices.get(p.goodsId);
    if (!resolved || resolved.saleUsd <= 0) continue;

    const priceUsd = applyKuwaitPrice(resolved.saleUsd);
    const retailUsd = applyKuwaitPrice(resolved.retailUsd);
    const originalPriceUsd = retailUsd > priceUsd + 0.02 ? retailUsd : null;

    const cachedMax = getCachedMaxSkuPrice(p.goodsId);
    let maxPriceUsd = priceUsd;
    if (cachedMax?.maxPriceUsd && cachedMax.maxPriceUsd > priceUsd) {
      maxPriceUsd = cachedMax.maxPriceUsd;
    } else if (cachedMax && cachedMax.maxRatio > 1.03) {
      maxPriceUsd = Math.round(priceUsd * cachedMax.maxRatio * 100) / 100;
    } else if (p.isMultiPrice && originalPriceUsd && originalPriceUsd > priceUsd) {
      maxPriceUsd = originalPriceUsd;
    }

    const extraRate = getCategoryExtraSurchargeRate({
      channelHint,
      catId: p.catId,
      categoryName: p.categoryName,
      name: p.name,
    });
    const discInfo = calculateDiscountInfo(priceUsd, originalPriceUsd, p.goodsId, extraRate);
    const maxPriceIqd =
      maxPriceUsd > priceUsd ? calculateIqdPrice(maxPriceUsd, extraRate) : discInfo.priceIqd;

    items.push({
      goodsId: p.goodsId,
      sku: p.sku,
      name: p.name,
      categoryName: p.categoryName,
      ...(p.catId ? { catId: p.catId } : {}),
      subBrand: p.subBrand,
      image: p.image,
      hoverImage: p.hoverImage,
      priceUsd,
      maxPriceUsd,
      sortPriceUsd: maxPriceUsd,
      isMultiPrice: p.isMultiPrice || maxPriceUsd > priceUsd * 1.03,
      originalPriceUsd: originalPriceUsd,
      priceIqd: discInfo.priceIqd,
      maxPriceIqd,
      originalPriceIqd: discInfo.originalPriceIqd,
      discountPercent: discInfo.discountPercent,
      rating: p.rating,
      reviewCount: p.reviewCount,
      channelHint,
      ...(extraRate > 0 ? { extraSurchargeRate: extraRate } : {}),
      inStock: getSyncedStockStatus(p.goodsId),
      ...(p.hasPhotoReview ? { hasPhotoReview: true } : {}),
      ...(p.isBestSeller ? { isBestSeller: true } : {}),
      ...(p.salesCount ? { salesCount: p.salesCount } : {}),
    });
  }

  return items;
}

function cleanTrendTabName(rawName: string): string {
  return rawName
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/^#+/, '')
    .replace(/_/g, ' ')
    .trim();
}

let inflightTrendTabsPromise: Promise<SheinChannelConfig[]> | null = null;

export async function fetchSheinTrendTabs(): Promise<SheinChannelConfig[]> {
  if (
    trendTabsCache.tabs.length > 0 &&
    Date.now() < trendTabsCache.expiresAt
  ) {
    return trendTabsCache.tabs;
  }

  if (isSheinCooldownActive()) {
    return trendTabsCache.tabs;
  }

  if (inflightTrendTabsPromise) {
    return inflightTrendTabsPromise;
  }

  inflightTrendTabsPromise = (async () => {
    try {
      const session = await getSheinUaeSession();
      const res = await fetchWithTimeout(
        'https://m.shein.com/ar/bff-api/category-api/trending_channel/filter_tab?_ver=1.1.8&_lang=ar',
        {
          method: 'GET',
          headers: buildApiHeaders(session),
        }
      );
      const json = parseJsonResponseSafely<{
        code?: string;
        info?: {
          tabList?: {
            tabId?: string;
            tabName?: string;
            tabType?: string;
          }[];
        };
      }>(await res.text(), res.status);

      const rawTabs = Array.isArray(json.info?.tabList) ? json.info.tabList : [];
      const parsed: SheinChannelConfig[] = [];
      const seen = new Set<string>();

      for (const tab of rawTabs) {
        const tabId = String(tab.tabId ?? '').trim();
        const tabType = String(tab.tabType ?? '').trim();
        const label = cleanTrendTabName(String(tab.tabName ?? ''));
        if (!tabId || tabType !== 'trend' || !label || seen.has(tabId)) continue;
        seen.add(tabId);
        parsed.push({
          id: `trend-${tabId}`,
          label,
          kind: 'trend',
          trendId: tabId,
          tabType: 'trend',
        });
      }

      if (parsed.length > 0) {
        trendTabsCache.tabs = parsed;
        trendTabsCache.expiresAt = Date.now() + 20 * 60 * 1000;
      }
      return trendTabsCache.tabs;
    } catch {
      return trendTabsCache.tabs;
    } finally {
      inflightTrendTabsPromise = null;
    }
  })();

  return inflightTrendTabsPromise;
}

function getEffectiveItemPriceUsd(item: LiveSheinCatalogItem): number {
  return item.priceUsd;
}

// For price-asc sorting, ALWAYS evaluate each product by its HIGHEST option/variant price
// (e.g., full bag price rather than a cheap charm/accessory option inside the listing).
function getEffectiveSortPriceUsd(item: LiveSheinCatalogItem): number {
  return Math.max(
    Number(item.priceUsd) || 0,
    Number(item.sortPriceUsd) || 0,
    Number(item.maxPriceUsd) || 0
  );
}

function diversifyPriceAscItems(items: LiveSheinCatalogItem[]): LiveSheinCatalogItem[] {
  const inStock: LiveSheinCatalogItem[] = [];
  const outOfStock: LiveSheinCatalogItem[] = [];
  for (const it of items) {
    if (it.inStock === false) outOfStock.push(it);
    else inStock.push(it);
  }

  const safePrice = (it: LiveSheinCatalogItem): number => {
    const p = getEffectiveItemPriceUsd(it);
    return Number.isFinite(p) && p > 0 ? p : Number.POSITIVE_INFINITY;
  };

  const compareAttractiveAsc = (a: LiveSheinCatalogItem, b: LiveSheinCatalogItem): number => {
    const pa = safePrice(a);
    const pb = safePrice(b);
    // Strict ascending by displayed price; within identical price band ($0.12), surface highest discount & rating first
    if (Math.abs(pa - pb) > 0.12) {
      return pa - pb;
    }
    const discDiff = (b.discountPercent || 0) - (a.discountPercent || 0);
    if (discDiff !== 0) return discDiff;
    const rateDiff = (b.rating || 0) - (a.rating || 0);
    if (Math.abs(rateDiff) > 0.05) return rateDiff;
    const revDiff = (b.reviewCount || 0) - (a.reviewCount || 0);
    if (revDiff !== 0) return revDiff;
    return pa - pb;
  };

  inStock.sort(compareAttractiveAsc);
  outOfStock.sort(compareAttractiveAsc);
  return [...inStock, ...outOfStock];
}

function getRawDisplayPrice(raw: Record<string, unknown>): number {
  const sale = raw.salePrice as Record<string, unknown> | undefined;
  const retail = raw.retailPrice as Record<string, unknown> | undefined;
  const candidates = [
    sale?.usdAmount,
    sale?.amount,
    raw.sale_price,
    retail?.usdAmount,
    retail?.amount,
  ];
  for (const cand of candidates) {
    const num = Number.parseFloat(String(cand ?? ''));
    if (Number.isFinite(num) && num > 0) return num;
  }
  return Number.POSITIVE_INFINITY;
}

function selectRawProductsForSort(
  rawProducts: Record<string, unknown>[],
  sortMode: CatalogSortMode,
  targetCount: number
): Record<string, unknown>[] {
  const deduped: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const raw of rawProducts) {
    const gid = String(raw.goods_id ?? '').trim();
    if (!/^\d{4,20}$/.test(gid) || seen.has(gid)) continue;
    seen.add(gid);
    deduped.push(raw);
  }
  if (sortMode === 'price-asc') {
    deduped.sort((a, b) => getRawDisplayPrice(a) - getRawDisplayPrice(b));
  } else if (sortMode === 'price-desc') {
    deduped.sort((a, b) => {
      const pa = getRawDisplayPrice(a);
      const pb = getRawDisplayPrice(b);
      const safeA = Number.isFinite(pa) ? pa : 0;
      const safeB = Number.isFinite(pb) ? pb : 0;
      return safeB - safeA;
    });
  }
  return deduped.slice(0, targetCount);
}

function sortCatalogItems(
  items: LiveSheinCatalogItem[],
  sortMode: CatalogSortMode,
  channelHint?: string
): LiveSheinCatalogItem[] {
  const copy = [...items];
  const stockRank = (it: LiveSheinCatalogItem) =>
    it.inStock === false || it.confirmedOutOfStock === true ? 1 : 0;

  if (sortMode === 'smart') {
    return sortBySmartFeedScore(copy, { minStockThreshold: MIN_REQUIRED_STOCK });
  } else if (sortMode === 'cheap-diverse') {
    return sortCategoryCheapAndDiverse(copy, {
      channelHint: channelHint && channelHint !== 'all' ? channelHint : undefined,
      minGap: 5,
    });
  } else if (sortMode === 'price-asc') {
    return diversifyPriceAscItems(copy);
  } else if (sortMode === 'price-desc') {
    copy.sort((a, b) => {
      const sr = stockRank(a) - stockRank(b);
      if (sr !== 0) return sr;
      return getEffectiveSortPriceUsd(b) - getEffectiveSortPriceUsd(a);
    });
  } else if (sortMode === 'discount') {
    copy.sort((a, b) => {
      const sr = stockRank(a) - stockRank(b);
      if (sr !== 0) return sr;
      const dDiff = (b.discountPercent || 0) - (a.discountPercent || 0);
      if (dDiff !== 0) return dDiff;
      return getEffectiveItemPriceUsd(a) - getEffectiveItemPriceUsd(b);
    });
  } else if (sortMode === 'top-rated') {
    copy.sort((a, b) => {
      const sr = stockRank(a) - stockRank(b);
      if (sr !== 0) return sr;
      const rDiff = (b.rating || 0) - (a.rating || 0);
      if (rDiff !== 0) return rDiff;
      return (b.reviewCount || 0) - (a.reviewCount || 0);
    });
  } else {
    // default ('توصيات فندر'), bestsellers, newest: preserve curated/native ranking order, pushing sold-out items to the end
    copy.sort((a, b) => stockRank(a) - stockRank(b));
  }
  return copy;
}

const ENDLESS_ALL_DISCOVERY_KEYWORDS: string[] = [
  'ملابس نسائية فستان',
  'إلكترونيات سماعات شاحن',
  'منزل ومطبخ أدوات',
  'مكياج عناية بشرة',
  'أحذية رياضية سنيكرز',
  'حقائب يد ظهر',
  'ألعاب أطفال تعليمية',
  'ملابس رجالية تيشيرت قميص',
  'ساعات مجوهرات خواتم',
  'فساتين سهرة طويلة',
  'ديكور منزلي إضاءة',
  'ملابس أطفال بنات أولاد',
  'أجهزة كهربائية منزلية',
  'رياضة لياقة تخييم',
  'عبايات قفاطين محجبات',
  'إكسسوارات جوال كفرات',
  'تنظيم وتخزين منزلي',
  'قرطاسية دفاتر أقلام',
  'إكسسوارات سيارات أدوات',
  'مستلزمات حيوانات أليفة',
  'بيجامات ملابس نوم',
  'نظارات شمسية قبعات',
  'مفروشات غرف نوم',
  'عطور هدايا مميزة',
  'بناطيل جينز كاجوال',
  'جاكيتات هوديات شتوية',
  'أدوات مطبخ قهوة',
  'مستلزمات مواليد رضع',
  'جوارب ملابس داخلية',
  'شنط سفر مكياج',
];

const ENDLESS_FLOW_CHANNEL_IDS = ['25', '1', '2', '3', '4'];

function buildExpandedChannelKeywordPool(channel: SheinChannelConfig): string[] {
  const combined: string[] = [];
  const seen = new Set<string>();
  const addKw = (kw?: string) => {
    const clean = String(kw || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      combined.push(clean);
    }
  };
  for (const kw of channel.keywordsPool || []) addKw(kw);
  for (const kw of channel.sortKeywordsPool || []) addKw(kw);
  for (const sub of channel.subcategories || []) addKw(sub.keyword);
  for (const br of channel.brands || []) addKw(br.keyword);
  if (combined.length === 0) addKw(channel.label);
  return combined;
}

async function fetchInformationFlowRawProducts(
  channelId: string,
  realCateIds: string,
  curChannelIndex: number,
  page: number,
  limit = 60,
  retry = true
): Promise<Record<string, unknown>[]> {
  const session = await getSheinUaeSession(!retry);
  const safeLimit = Math.max(24, Math.min(72, limit));
  const body = new URLSearchParams({
    page_name: 'page_home',
    current_page_nm: 'page_home',
    curChannelIndex: String(curChannelIndex),
    channel_id: channelId || '25',
    goodsPoolId: '',
    realCateIds: realCateIds || '',
    limit: String(safeLimit),
    page: String(page),
    position: String(curChannelIndex + 1),
    recommendedScopeType: '0',
    list_exposed_position: String((page - 1) * safeLimit),
    featureKey: 'information_common_click,store_recommend,card_product',
  }).toString();

  const res = await fetchWithTimeout(
    'https://m.shein.com/ar/bff-api/product/recommend/information_flow?_ver=1.1.8&_lang=ar',
    {
      method: 'POST',
      headers: buildApiHeaders(session, 'application/x-www-form-urlencoded'),
      body,
    }
  );

  const payload = parseJsonResponseSafely<{
    code?: string;
    info?: {
      informationFlow?: { productList?: Record<string, unknown>[] }[];
    };
  }>(await res.text(), res.status);

  if (payload.code !== '0' && retry) {
    return fetchInformationFlowRawProducts(
      channelId,
      realCateIds,
      curChannelIndex,
      page,
      limit,
      false
    );
  }

  const flow = Array.isArray(payload.info?.informationFlow)
    ? payload.info.informationFlow
    : [];
  return flow.flatMap((block) =>
    Array.isArray(block.productList) ? block.productList : []
  );
}

async function fetchInformationFlowPage(
  channel: SheinChannelConfig,
  page: number,
  retry = true
): Promise<{ items: LiveSheinCatalogItem[]; hasMore: boolean; totalEstimate: number }> {
  const channelIdx = CORE_SHEIN_CHANNELS.findIndex((c) => c.id === channel.id);
  const pos = Math.max(0, channelIdx);
  let rawProducts = await fetchInformationFlowRawProducts(
    channel.channelId || '25',
    channel.realCateIds || '',
    pos,
    page,
    60,
    retry
  );

  if (rawProducts.length < 16 && (channel.channelId || '25') !== '25') {
    try {
      const extraFlow = await fetchInformationFlowRawProducts('25', '', 0, page, 60, true);
      rawProducts = [...rawProducts, ...extraFlow];
    } catch {
      // keep existing rawProducts
    }
  }

  const items = await normalizeRawCatalogItemsWithRealPrices(rawProducts, channel.id);
  indexProducts(items);

  return {
    items,
    hasMore: items.length > 0 && page < 5000,
    totalEstimate: 100000,
  };
}

async function fetchTrendProductsPage(
  trendId: string,
  page: number,
  retry = true
): Promise<{ items: LiveSheinCatalogItem[]; hasMore: boolean; totalEstimate: number }> {
  const session = await getSheinUaeSession(!retry);
  const body = new URLSearchParams({
    page: String(page),
    limit: '60',
    trendId,
    tabType: 'trend',
  }).toString();

  const res = await fetchWithTimeout(
    'https://m.shein.com/ar/bff-api/product/trending_channel/trending_products_recommend?_ver=1.1.8&_lang=ar',
    {
      method: 'POST',
      headers: buildApiHeaders(session, 'application/x-www-form-urlencoded'),
      body,
    }
  );

  const payload = parseJsonResponseSafely<{
    code?: string;
    info?: {
      total?: number;
      products?: Record<string, unknown>[];
    };
  }>(await res.text(), res.status);

  if (payload.code !== '0' && retry) {
    return fetchTrendProductsPage(trendId, page, false);
  }

  const rawProducts = Array.isArray(payload.info?.products)
    ? payload.info.products
    : [];
  const items = await normalizeRawCatalogItemsWithRealPrices(
    rawProducts,
    `trend-${trendId}`
  );
  indexProducts(items);

  const totalEstimate = Number(payload.info?.total) || 1200;
  return {
    items,
    hasMore: items.length > 0 && page < 5000,
    totalEstimate,
  };
}

async function fetchRawKeywordProducts(
  keyword: string,
  subPage: number,
  sortMode: CatalogSortMode,
  limit = 80,
  retry = true
): Promise<{ rawProducts: Record<string, unknown>[]; totalEstimate: number }> {
  if (isSheinCooldownActive()) {
    return { rawProducts: [], totalEstimate: 50000 };
  }
  const session = await getSheinUaeSession(!retry);
  const headers = buildApiHeaders(session);
  const sheinSort = mapSortModeToSheinParam(sortMode);

  const res = await fetchWithTimeout(
    `https://m.shein.com/ar/bff-api/product/get_products_by_keywords?_ver=1.1.8&_lang=ar&keywords=${encodeURIComponent(keyword)}&page=${subPage}&limit=${limit}&sort=${sheinSort}`,
    { method: 'GET', headers }
  );

  if ((res.status === 429 || res.status === 502 || res.status === 503) && retry) {
    await new Promise((r) => setTimeout(r, 450));
    return fetchRawKeywordProducts(keyword, subPage, sortMode, limit, false);
  }

  const payload = parseJsonResponseSafely<{
    code?: string;
    info?: {
      total?: number;
      products?: Record<string, unknown>[];
    };
  }>(await res.text(), res.status);

  if (payload.code !== '0' && retry) {
    return fetchRawKeywordProducts(keyword, subPage, sortMode, limit, false);
  }

  const rawProducts = Array.isArray(payload.info?.products)
    ? payload.info.products
    : [];

  return {
    rawProducts,
    totalEstimate: Number(payload.info?.total) || 0,
  };
}

async function fetchKeywordCategoryPage(
  channel: SheinChannelConfig,
  page: number,
  retry = true,
  overrideKeyword?: string,
  sortMode: CatalogSortMode = 'price-asc',
  targetCount = 72
): Promise<{ items: LiveSheinCatalogItem[]; hasMore: boolean; totalEstimate: number }> {
  const pool = overrideKeyword
    ? [overrideKeyword]
    : buildExpandedChannelKeywordPool(channel);

  const kwIndex = (page - 1) % pool.length;
  // Advance sequentially through SHEIN pages without artificial early cycling
  const subPage = Math.max(1, Math.floor((page - 1) / pool.length) + 1);
  const keyword = pool[kwIndex];

  let combinedRaw: Record<string, unknown>[] = [];
  let totalEstimate = 50000;

  // Query 2 distinct keywords in parallel when browsing full department to maximize variety & depth
  if (!overrideKeyword && pool.length >= 2) {
    const secondKw = pool[(kwIndex + 1) % pool.length];
    const [r1, r2] = await Promise.allSettled([
      fetchRawKeywordProducts(keyword, subPage, sortMode, 60, retry),
      fetchRawKeywordProducts(secondKw, subPage, sortMode, 60, true),
    ]);
    const list1 = r1.status === 'fulfilled' ? r1.value.rawProducts : [];
    const list2 = r2.status === 'fulfilled' ? r2.value.rawProducts : [];
    if (r1.status === 'fulfilled') totalEstimate = r1.value.totalEstimate;
    const picked1 = selectRawProductsForSort(list1, sortMode, Math.ceil(targetCount / 2));
    const picked2 = selectRawProductsForSort(list2, sortMode, Math.ceil(targetCount / 2));
    const maxL = Math.max(picked1.length, picked2.length);
    for (let i = 0; i < maxL; i++) {
      if (picked1[i]) combinedRaw.push(picked1[i]);
      if (picked2[i]) combinedRaw.push(picked2[i]);
    }
  } else {
    const primary = await fetchRawKeywordProducts(
      keyword,
      subPage,
      sortMode,
      80,
      retry
    );
    combinedRaw = primary.rawProducts;
    totalEstimate = primary.totalEstimate;

    if (combinedRaw.length < 48 && pool.length > 1) {
      const secondKw = pool[(kwIndex + 1) % pool.length];
      try {
        const secondary = await fetchRawKeywordProducts(
          secondKw,
          subPage,
          sortMode,
          60,
          true
        );
        combinedRaw = [...combinedRaw, ...secondary.rawProducts];
      } catch {
        // keep primary results
      }
    } else if (combinedRaw.length < 48 && combinedRaw.length >= 10) {
      try {
        const nextRaw = await fetchRawKeywordProducts(
          keyword,
          subPage + 1,
          sortMode,
          60,
          true
        );
        combinedRaw = [...combinedRaw, ...nextRaw.rawProducts];
      } catch {
        // keep primary results
      }
    }
  }

  // Endless replenishment: if selected keyword/subpage ran low or exhausted, fall back seamlessly
  // to another keyword in the department pool (or channel's SHEIN information_flow) so browsing never stops!
  if (combinedRaw.length < 24) {
    const fallbackPool = buildExpandedChannelKeywordPool(channel);
    const altKw = fallbackPool[(page + 2) % fallbackPool.length] || channel.label;
    const altSubPage = ((page - 1) % 20) + 1;
    const fallbackPromises: Promise<Record<string, unknown>[]>[] = [
      fetchRawKeywordProducts(altKw, altSubPage, sortMode === 'price-asc' ? 'default' : sortMode, 60, true)
        .then((r) => r.rawProducts)
        .catch(() => []),
    ];
    if (channel.channelId) {
      fallbackPromises.push(
        fetchInformationFlowRawProducts(
          channel.channelId,
          channel.realCateIds || '',
          0,
          page,
          60,
          true
        ).catch(() => [])
      );
    }
    const extraBatches = await Promise.all(fallbackPromises);
    for (const batch of extraBatches) {
      if (batch.length > 0) combinedRaw.push(...batch);
    }
  }

  const selectedRaw = selectRawProductsForSort(combinedRaw, sortMode, targetCount);
  const items = await normalizeRawCatalogItemsWithRealPrices(selectedRaw, channel.id);
  indexProducts(items);

  const cooldownNow = items.length === 0 && isSheinCooldownActive();
  return {
    items,
    hasMore: (items.length > 0 || cooldownNow) && page < 5000,
    totalEstimate,
    ...(cooldownNow ? { cooldown: true } : {}),
  };
}

const ALL_SORTED_DEPT_GROUPS: string[][] = [
  ['women', 'electronics', 'home_decor'],
  ['beauty', 'phone_cases', 'toys'],
  ['home', 'shoes_women', 'watches_jewelry'],
  ['kids', 'appliances', 'sports'],
  ['modest', 'plussize', 'office'],
  ['auto', 'pets', 'men'],
  ['shoes_men', 'glasses', 'bags'],
];

async function fetchAllChannelSortedPage(
  page: number,
  sortMode: CatalogSortMode
): Promise<{ items: LiveSheinCatalogItem[]; hasMore: boolean; totalEstimate: number }> {
  const groupIdx = (page - 1) % ALL_SORTED_DEPT_GROUPS.length;
  const cyclePage = Math.floor((page - 1) / ALL_SORTED_DEPT_GROUPS.length) + 1;
  const deptIds = ALL_SORTED_DEPT_GROUPS[groupIdx];

  const rawCalls = await Promise.allSettled(
    deptIds.map(async (deptId) => {
      const cfg = CORE_SHEIN_CHANNELS.find((c) => c.id === deptId);
      if (!cfg) return { deptId, raw: [] as Record<string, unknown>[] };
      const pool = buildExpandedChannelKeywordPool(cfg);
      const kw = pool[(cyclePage - 1) % pool.length];
      const rawSubP = Math.floor((cyclePage - 1) / pool.length) + 1;
      const subP = rawSubP <= 30 ? rawSubP : ((rawSubP - 1) % 30) + 1;
      const { rawProducts } = await fetchRawKeywordProducts(
        kw,
        subP,
        sortMode,
        60,
        true
      );
      const picked = selectRawProductsForSort(rawProducts, sortMode, 22);
      return { deptId, raw: picked };
    })
  );

  // Interleave selected raw items across rotating departments while tracking each item's department hint
  const seen = new Set<string>();
  const taggedRaw: { raw: Record<string, unknown>; deptId: string }[] = [];
  const deptBuckets: { deptId: string; raw: Record<string, unknown>[] }[] = [];
  for (const res of rawCalls) {
    if (res.status === 'fulfilled' && res.value.raw.length > 0) {
      deptBuckets.push(res.value);
    }
  }
  const maxLen = Math.max(...deptBuckets.map((b) => b.raw.length), 0);
  for (let i = 0; i < maxLen; i++) {
    for (const bucket of deptBuckets) {
      const raw = bucket.raw[i];
      if (!raw) continue;
      const gid = String(raw.goods_id ?? '').trim();
      if (!gid || seen.has(gid)) continue;
      seen.add(gid);
      taggedRaw.push({ raw, deptId: bucket.deptId });
      if (taggedRaw.length >= 64) break;
    }
    if (taggedRaw.length >= 64) break;
  }

  // Endless full-catalog replenishment from broad discovery keywords + SHEIN infinite information_flow
  if (taggedRaw.length < 30 && !isSheinCooldownActive()) {
    const flowCh = ENDLESS_FLOW_CHANNEL_IDS[(page - 1) % ENDLESS_FLOW_CHANNEL_IDS.length];
    const discKw = ENDLESS_ALL_DISCOVERY_KEYWORDS[(page - 1) % ENDLESS_ALL_DISCOVERY_KEYWORDS.length];
    const discSubPage = (Math.floor((page - 1) / ENDLESS_ALL_DISCOVERY_KEYWORDS.length) % 25) + 1;
    const [flowSup, kwSup] = await Promise.allSettled([
      fetchInformationFlowRawProducts(flowCh, '', 0, page, 60, true),
      fetchRawKeywordProducts(discKw, discSubPage, sortMode, 60, true).then((r) => r.rawProducts),
    ]);
    const extraRaw = [
      ...(flowSup.status === 'fulfilled' ? flowSup.value : []),
      ...(kwSup.status === 'fulfilled' ? kwSup.value : []),
    ];
    for (const raw of selectRawProductsForSort(extraRaw, sortMode, 64)) {
      const gid = String(raw.goods_id ?? '').trim();
      if (!gid || seen.has(gid)) continue;
      seen.add(gid);
      taggedRaw.push({ raw, deptId: 'all' });
      if (taggedRaw.length >= 64) break;
    }
  }

  const deptByGoodsId = new Map<string, string>();
  for (const entry of taggedRaw) {
    const gid = String(entry.raw.goods_id ?? '').trim();
    if (gid) deptByGoodsId.set(gid, entry.deptId);
  }

  const normalized = await normalizeRawCatalogItemsWithRealPrices(
    taggedRaw.map((e) => e.raw),
    'all'
  );
  for (const item of normalized) {
    const hint = deptByGoodsId.get(item.goodsId);
    if (hint) item.channelHint = hint;
  }
  indexProducts(normalized);

  return {
    items: normalized,
    hasMore: normalized.length > 0 && page < 5000,
    totalEstimate: 150000,
  };
}

function setBoundedPageCacheEntry(
  key: string,
  value: { items: LiveSheinCatalogItem[]; hasMore: boolean; totalEstimate: number }
): void {
  const now = Date.now();
  if (pageCache.has(key)) {
    pageCache.delete(key);
  } else if (pageCache.size >= MAX_PAGE_CACHE) {
    pruneExpiredFromMap(pageCache, now);
    while (pageCache.size >= MAX_PAGE_CACHE) {
      const oldestKey = pageCache.keys().next().value;
      if (oldestKey === undefined) break;
      pageCache.delete(oldestKey);
    }
  }
  pageCache.set(key, {
    value,
    freshUntil: now + CACHE_TTL_MS,
    expiresAt: now + STALE_PAGE_TTL_MS,
  });
}

function setBoundedDiversePoolCacheEntry(
  key: string,
  items: LiveSheinCatalogItem[],
  totalEstimate: number
): void {
  const now = Date.now();
  if (categoryDiversePoolCache.size >= MAX_DIVERSE_POOL_CACHE && !categoryDiversePoolCache.has(key)) {
    const oldestKey = categoryDiversePoolCache.keys().next().value;
    if (oldestKey !== undefined) categoryDiversePoolCache.delete(oldestKey);
  }
  categoryDiversePoolCache.set(key, {
    items,
    totalEstimate,
    freshUntil: now + CACHE_TTL_MS,
    expiresAt: now + STALE_PAGE_TTL_MS,
  });
}

function buildDiverseCategoryJobs(
  channelConfig: SheinChannelConfig,
  subConfig?: SheinSubcategoryConfig,
  brandConfig?: SheinBrandConfig,
  brandKey = '',
  batchIndex = 1
): Array<{ kw: string; subPage: number }> {
  const safeBatch = Math.max(1, batchIndex);
  if (brandKey) {
    const baseBrand = brandConfig?.keyword || `${brandKey} ${channelConfig.id === 'all' ? '' : channelConfig.label}`.trim();
    const kw = subConfig?.keyword ? `${brandConfig?.label || brandKey} ${subConfig.keyword}` : baseBrand;
    return [{ kw, subPage: safeBatch }];
  }
  if (subConfig?.keyword) {
    return [{ kw: subConfig.keyword, subPage: safeBatch }];
  }
  const kwList: string[] = [];
  const seenKw = new Set<string>();
  const pushUnique = (raw?: string) => {
    const clean = String(raw || '').trim();
    if (!clean) return;
    const norm = clean.toLowerCase();
    if (seenKw.has(norm)) return;
    seenKw.add(norm);
    kwList.push(clean);
  };
  for (const sub of channelConfig.subcategories || []) pushUnique(sub.keyword);
  for (const kw of channelConfig.keywordsPool || []) pushUnique(kw);
  for (const kw of channelConfig.sortKeywordsPool || []) pushUnique(kw);
  for (const br of channelConfig.brands || []) pushUnique(br.keyword);
  if (kwList.length === 0) pushUnique(channelConfig.label);

  // Pick up to 6 distinct keywords per batch, tracking each keyword's true sequential pass number
  const perBatch = Math.min(6, kwList.length);
  const rawStart = (safeBatch - 1) * perBatch;
  const jobs: Array<{ kw: string; subPage: number }> = [];
  for (let i = 0; i < perBatch; i++) {
    const idx = (rawStart + i) % kwList.length;
    const pass = Math.floor((rawStart + i) / kwList.length) + 1;
    jobs.push({ kw: kwList[idx], subPage: pass });
  }
  return jobs;
}

async function fetchOrBuildCheapDiversePool(params: {
  channelConfig: SheinChannelConfig;
  subConfig?: SheinSubcategoryConfig;
  brandConfig?: SheinBrandConfig;
  brandKey: string;
  batchIndex: number;
}): Promise<{ items: LiveSheinCatalogItem[]; totalEstimate: number }> {
  const { channelConfig, subConfig, brandConfig, brandKey, batchIndex } = params;
  const poolKey = `${channelConfig.id}::${subConfig?.id || ''}::${brandKey.toLowerCase()}::b${batchIndex}::endless_v9`;
  const now = Date.now();
  const cached = categoryDiversePoolCache.get(poolKey);
  if (cached && now < cached.expiresAt) {
    if (now >= cached.freshUntil && !inflightDiversePools.has(poolKey) && !isSheinCooldownActive()) {
      void fetchOrBuildCheapDiversePoolFresh(params, poolKey).catch(() => {});
    }
    const strictlyFiltered = filterItemsStrictlyForChannel(
      applySyncedStockToItems(cached.items),
      channelConfig.id
    );
    return {
      items: sortCategoryCheapAndDiverse(strictlyFiltered, { channelHint: channelConfig.id, minGap: 5 }),
      totalEstimate: strictlyFiltered.length > 0 ? Math.max(cached.totalEstimate, strictlyFiltered.length) : 0,
    };
  }
  return fetchOrBuildCheapDiversePoolFresh(params, poolKey);
}

async function fetchOrBuildCheapDiversePoolFresh(
  params: {
    channelConfig: SheinChannelConfig;
    subConfig?: SheinSubcategoryConfig;
    brandConfig?: SheinBrandConfig;
    brandKey: string;
    batchIndex: number;
  },
  poolKey: string
): Promise<{ items: LiveSheinCatalogItem[]; totalEstimate: number }> {
  const existing = inflightDiversePools.get(poolKey);
  if (existing) return existing;

  const work = (async () => {
    const { channelConfig, subConfig, brandConfig, brandKey, batchIndex } = params;
    const jobs = buildDiverseCategoryJobs(
      channelConfig,
      subConfig,
      brandConfig,
      brandKey,
      batchIndex
    );
    const flowSubPage = Math.max(1, batchIndex);
    const seenIds = new Set<string>();
    const combinedRaw: Record<string, unknown>[] = [];
    let totalEstimate = 0;

    // Run keyword queries in gentle waves of 3 (WAF-friendly) and stop early if cooldown activates
    const WAVE_SIZE = 3;
    for (let w = 0; w < jobs.length; w += WAVE_SIZE) {
      if (isSheinCooldownActive()) break;
      const wave = jobs.slice(w, w + WAVE_SIZE);
      await Promise.allSettled(
        wave.map(async ({ kw, subPage }) => {
          try {
            const res = await fetchRawKeywordProducts(
              kw,
              subPage,
              'default',
              jobs.length >= 4 ? 40 : 60,
              true
            );
            if (res.totalEstimate > 0) {
              totalEstimate = Math.max(totalEstimate, res.totalEstimate);
            }
            for (const r of res.rawProducts) {
              const gid = String(r.goods_id ?? '').trim();
              if (!/^\d{4,20}$/.test(gid) || seenIds.has(gid)) continue;
              seenIds.add(gid);
              combinedRaw.push(r);
            }
          } catch {
            // Ignore single subcategory hiccup so remaining subcategories still populate diverse pool
          }
        })
      );
    }

    // For channel departments with native SHEIN channelId (women, men, kids, etc.), mix in flow items too
    if (!subConfig && !brandKey && channelConfig.channelId && !isSheinCooldownActive()) {
      try {
        const flowRaw = await fetchInformationFlowRawProducts(
          channelConfig.channelId,
          channelConfig.realCateIds || '',
          0,
          flowSubPage,
          48,
          true
        );
        for (const r of flowRaw) {
          const gid = String(r.goods_id ?? '').trim();
          if (!/^\d{4,20}$/.test(gid) || seenIds.has(gid)) continue;
          seenIds.add(gid);
          combinedRaw.push(r);
        }
      } catch {
        // non-fatal
      }
    }

    // Cap raw normalization batch to preserve fast mobile response & stay gentle on SHEIN API
    const cappedRaw = combinedRaw.slice(0, 220);
    let normalized = cappedRaw.length > 0
      ? await normalizeRawCatalogItemsWithRealPrices(cappedRaw, channelConfig.id)
      : [];
    if (normalized.length > 0) {
      indexProducts(normalized);
      normalized = filterItemsStrictlyForChannel(normalized, channelConfig.id);
      normalized = await verifyItemsLiveStockFast(normalized, 320, 16);
      scheduleBackgroundStockVerification(normalized, 12, 40);
    }

    // Seed additional strictly matching cached items from liveProductIndex for batch 1
    // so variety is rich immediately while keeping 100% category purity
    const mergedMap = new Map<string, LiveSheinCatalogItem>();
    for (const it of normalized) {
      if (brandKey && !it.subBrand) {
        it.subBrand = brandConfig?.label || brandKey;
      }
      mergedMap.set(it.goodsId, it);
    }
    if (!subConfig && !brandKey && batchIndex === 1) {
      const idxMatches = filterItemsStrictlyForChannel(
        applySyncedStockToItems(Array.from(liveProductIndex.values())),
        channelConfig.id
      );
      for (const it of idxMatches) {
        if (!mergedMap.has(it.goodsId)) {
          mergedMap.set(it.goodsId, it);
        }
      }
    }

    const sortedPool = sortCategoryCheapAndDiverse(Array.from(mergedMap.values()), {
      channelHint: channelConfig.id,
      minGap: 5,
    });
    if (sortedPool.length > 0) {
      setBoundedDiversePoolCacheEntry(poolKey, sortedPool, totalEstimate);
    }
    return { items: sortedPool, totalEstimate };
  })();

  inflightDiversePools.set(poolKey, work);
  try {
    return await work;
  } finally {
    if (inflightDiversePools.get(poolKey) === work) {
      inflightDiversePools.delete(poolKey);
    }
  }
}

async function fetchCheapDiverseCategoryPage(params: {
  channelConfig: SheinChannelConfig;
  subConfig?: SheinSubcategoryConfig;
  brandConfig?: SheinBrandConfig;
  brandKey: string;
  safePage: number;
}): Promise<{ items: LiveSheinCatalogItem[]; hasMore: boolean; totalEstimate: number; cooldown?: boolean }> {
  const PAGE_SIZE = 60;
  const { channelConfig, subConfig, brandConfig, brandKey, safePage } = params;

  const primaryPool = await fetchOrBuildCheapDiversePool({
    channelConfig,
    subConfig,
    brandConfig,
    brandKey,
    batchIndex: 1,
  });

  const start = (safePage - 1) * PAGE_SIZE;
  if (start < primaryPool.items.length) {
    const slice = primaryPool.items.slice(start, start + PAGE_SIZE);
    return {
      items: slice,
      hasMore: slice.length > 0 && safePage < 5000,
      totalEstimate: Math.max(50000, primaryPool.totalEstimate, primaryPool.items.length),
    };
  }

  // Deep pagination: ALWAYS reset offset within each rotated batch (fixes cutoff bug!)
  const poolLen = Math.max(PAGE_SIZE, primaryPool.items.length);
  const deepPageIdx = Math.max(0, Math.floor((start - poolLen) / PAGE_SIZE));
  const batchIndex = Math.floor(deepPageIdx / 2) + 2;
  const offsetInBatch = (deepPageIdx % 2) * PAGE_SIZE;

  const nextPool = await fetchOrBuildCheapDiversePool({
    channelConfig,
    subConfig,
    brandConfig,
    brandKey,
    batchIndex,
  });

  const seen = new Set<string>();
  const collected: LiveSheinCatalogItem[] = [];
  const pushUnique = (list: LiveSheinCatalogItem[]) => {
    for (const it of list) {
      if (it && it.goodsId && !seen.has(it.goodsId)) {
        seen.add(it.goodsId);
        collected.push(it);
      }
    }
  };

  if (offsetInBatch < nextPool.items.length) {
    pushUnique(nextPool.items.slice(offsetInBatch, offsetInBatch + PAGE_SIZE));
  }

  // If this deep batch slice is smaller than a full page, seamlessly top up from
  // rotated live SHEIN keyword pages (still strictly filtered to this exact department!)
  if (collected.length < 40 && !isSheinCooldownActive()) {
    try {
      const kwPage = await fetchKeywordCategoryPage(
        channelConfig,
        safePage,
        true,
        subConfig?.keyword,
        'default',
        80
      );
      const filtered = filterItemsStrictlyForChannel(kwPage.items, channelConfig.id);
      pushUnique(filtered);
    } catch {
      // ignore single fetch failure
    }
  }
  if (collected.length < 30 && !isSheinCooldownActive()) {
    try {
      const extraPool = await fetchOrBuildCheapDiversePool({
        channelConfig,
        subConfig,
        brandConfig,
        brandKey,
        batchIndex: batchIndex + 1,
      });
      pushUnique(extraPool.items);
    } catch {
      // ignore
    }
  }

  const finalSlice = sortCategoryCheapAndDiverse(collected, {
    channelHint: channelConfig.id,
    minGap: 5,
  }).slice(0, PAGE_SIZE);

  // Never permanently kill infinite scroll when SHEIN is only in a brief WAF cooldown!
  const cooldownNow = finalSlice.length === 0 && isSheinCooldownActive();
  return {
    items: finalSlice,
    hasMore: (finalSlice.length > 0 || cooldownNow) && safePage < 5000,
    totalEstimate: Math.max(50000, primaryPool.totalEstimate, nextPool.totalEstimate),
    ...(cooldownNow ? { cooldown: true } : {}),
  };
}

async function computeSheinCatalogPage(params: {
  channelKey: string;
  subKey: string;
  brandKey: string;
  sortMode: CatalogSortMode;
  safePage: number;
  cacheKey: string;
}): Promise<{
  items: LiveSheinCatalogItem[];
  hasMore: boolean;
  totalEstimate: number;
  cooldown?: boolean;
}> {
  const { channelKey, subKey, brandKey, sortMode, safePage, cacheKey } = params;
  const existingInflight = inflightPageRequests.get(cacheKey);
  if (existingInflight) {
    return existingInflight;
  }

  const workPromise = (async () => {
    let result: {
      items: LiveSheinCatalogItem[];
      hasMore: boolean;
      totalEstimate: number;
      cooldown?: boolean;
    };

    try {
    if (channelKey.startsWith('trend-')) {
      const trendId = channelKey.replace(/^trend-/, '').replace(/[^0-9]/g, '');
      if (!trendId) {
        result =
          sortMode === 'default'
            ? await fetchInformationFlowPage(CORE_SHEIN_CHANNELS[0], safePage)
            : await fetchAllChannelSortedPage(safePage, sortMode);
      } else if (sortMode === 'price-asc' || sortMode === 'price-desc' || sortMode === 'discount') {
        const [p1, p2] = await Promise.allSettled([
          fetchTrendProductsPage(trendId, safePage * 2 - 1),
          fetchTrendProductsPage(trendId, safePage * 2),
        ]);
        const merged: LiveSheinCatalogItem[] = [];
        const seen = new Set<string>();
        for (const r of [p1, p2]) {
          if (r.status === 'fulfilled') {
            for (const it of r.value.items) {
              if (!seen.has(it.goodsId)) {
                seen.add(it.goodsId);
                merged.push(it);
              }
            }
          }
        }
        result = {
          items: merged,
          hasMore: merged.length > 0 && safePage < 5000,
          totalEstimate:
            p1.status === 'fulfilled' ? p1.value.totalEstimate : 50000,
        };
      } else {
        result = await fetchTrendProductsPage(trendId, safePage);
      }
      // When a trend finishes its native items, seamlessly continue with related SHEIN catalog discovery
      if (result.items.length < 10) {
        const trendMeta = trendTabsCache.tabs.find((t) => t.trendId === trendId);
        const trendKw = trendMeta?.label
          ? trendMeta.label
          : ENDLESS_ALL_DISCOVERY_KEYWORDS[(safePage - 1) % ENDLESS_ALL_DISCOVERY_KEYWORDS.length];
        const kwFallback = await fetchKeywordCategoryPage(
          CORE_SHEIN_CHANNELS[0],
          safePage,
          true,
          trendKw,
          sortMode,
          60
        ).catch(() => ({ items: [], hasMore: false, totalEstimate: 50000 }));
        const seen = new Set(result.items.map((x) => x.goodsId));
        for (const it of kwFallback.items) {
          if (!seen.has(it.goodsId)) {
            seen.add(it.goodsId);
            result.items.push(it);
          }
        }
        result.hasMore = result.items.length > 0 && safePage < 5000;
      }
    } else {
      const channelConfig =
        CORE_SHEIN_CHANNELS.find((c) => c.id === channelKey) ||
        CORE_SHEIN_CHANNELS[0];
      const subConfig = subKey
        ? (channelConfig.subcategories || []).find((s) => s.id === subKey)
        : undefined;
      const brandConfig = brandKey
        ? (channelConfig.brands || []).find(
            (b) =>
              b.id.toLowerCase() === brandKey.toLowerCase() ||
              b.label.toLowerCase() === brandKey.toLowerCase()
          )
        : undefined;

      if (sortMode === 'cheap-diverse' && channelConfig.id !== 'all') {
        result = await fetchCheapDiverseCategoryPage({
          channelConfig,
          subConfig,
          brandConfig,
          brandKey,
          safePage,
        });
      } else if (brandKey) {
        const brandSearchKeyword = brandConfig?.keyword
          ? subConfig?.keyword
            ? `${brandConfig.label} ${subConfig.keyword}`
            : brandConfig.keyword
          : subConfig?.keyword
            ? `${brandKey} ${subConfig.keyword}`
            : `${brandKey} ${channelConfig.id === 'all' ? '' : channelConfig.label}`.trim();
        result = await fetchKeywordCategoryPage(
          channelConfig,
          safePage,
          true,
          brandSearchKeyword,
          sortMode,
          72
        );
        for (const it of result.items) {
          if (!it.subBrand) {
            it.subBrand = brandConfig?.label || brandKey;
          }
        }
      } else if (subConfig && subConfig.keyword) {
        result = await fetchKeywordCategoryPage(
          channelConfig,
          safePage,
          true,
          subConfig.keyword,
          sortMode,
          72
        );
      } else if (channelConfig.keywordsPool && channelConfig.keywordsPool.length > 0) {
        result = await fetchKeywordCategoryPage(
          channelConfig,
          safePage,
          true,
          undefined,
          sortMode,
          72
        );
      } else if (channelConfig.id === 'all') {
        if (sortMode !== 'default' && sortMode !== 'smart') {
          result = await fetchAllChannelSortedPage(safePage, sortMode);
        } else {
          // 'smart' / 'default': endless curated mix across general flow & all departments
          const extraAllChannelIds = [
            'electronics',
            'toys',
            'home_decor',
            'home',
            'beauty',
            'watches_jewelry',
            'glasses',
            'women',
            'men',
            'shoes_women',
            'shoes_men',
            'bags',
            'kids',
            'appliances',
            'sports',
          ];
          if (safePage === 1) {
            const [flowRes, elecRes, toysRes] = await Promise.allSettled([
              fetchInformationFlowPage(channelConfig, 1),
              fetchKeywordCategoryPage(
                CORE_SHEIN_CHANNELS.find((c) => c.id === 'electronics')!,
                1,
                true,
                undefined,
                'default',
                24
              ),
              fetchKeywordCategoryPage(
                CORE_SHEIN_CHANNELS.find((c) => c.id === 'toys')!,
                1,
                true,
                undefined,
                'default',
                24
              ),
            ]);
            const merged: LiveSheinCatalogItem[] = [];
            const seen = new Set<string>();
            const lists = [
              flowRes.status === 'fulfilled' ? flowRes.value.items : [],
              elecRes.status === 'fulfilled' ? elecRes.value.items.slice(0, 14) : [],
              toysRes.status === 'fulfilled' ? toysRes.value.items.slice(0, 14) : [],
            ];
            const maxLen = Math.max(...lists.map((l) => l.length), 0);
            for (let i = 0; i < maxLen; i++) {
              for (const list of lists) {
                const item = list[i];
                if (item && !seen.has(item.goodsId)) {
                  seen.add(item.goodsId);
                  merged.push(item);
                }
              }
            }
            result = {
              items: merged,
              hasMore: true,
              totalEstimate: 150000,
            };
          } else if (safePage % 2 === 0) {
            const extraId =
              extraAllChannelIds[Math.floor(safePage / 2 - 1) % extraAllChannelIds.length];
            const extraConfig = CORE_SHEIN_CHANNELS.find((c) => c.id === extraId)!;
            const extraSubPage =
              Math.floor((safePage / 2 - 1) / extraAllChannelIds.length) + 1;
            result = await fetchKeywordCategoryPage(
              extraConfig,
              extraSubPage,
              true,
              undefined,
              'default',
              60
            );
          } else {
            result = await fetchInformationFlowPage(
              channelConfig,
              Math.ceil(safePage / 2)
            );
          }
        }
      } else if (
        sortMode !== 'default' &&
        channelConfig.sortKeywordsPool &&
        channelConfig.sortKeywordsPool.length > 0
      ) {
        result = await fetchKeywordCategoryPage(
          channelConfig,
          safePage,
          true,
          undefined,
          sortMode,
          72
        );
      } else {
        result = await fetchInformationFlowPage(channelConfig, safePage);
      }
    }
    } catch (upstreamErr) {
      const idxFallback = queryIndexedCatalogFallback({
        channelKey,
        subKey,
        brandKey,
        sortMode,
        page: safePage,
        pageSize: 60,
      });
      if (idxFallback.items.length > 0) {
        return { ...idxFallback, cooldown: true };
      }
      throw upstreamErr;
    }

    // Strictly filter to products belonging to the selected category (never leak unrelated items)
    if (channelKey && channelKey !== 'all' && !channelKey.startsWith('trend-')) {
      result.items = filterItemsStrictlyForChannel(result.items, channelKey);
    }

    result.items = await verifyItemsLiveStockFast(result.items, 320, 12);
    scheduleBackgroundStockVerification(result.items, 12, 32);

    // Low-stock top-up: ONLY pull from the same category (NEVER random unrelated flows!)
    if (
      result.items.length < 10 &&
      safePage < 5000 &&
      !isSheinCooldownActive() &&
      channelKey !== 'all' &&
      !channelKey.startsWith('trend-')
    ) {
      try {
        const chCfgTop = CORE_SHEIN_CHANNELS.find((c) => c.id === channelKey);
        if (chCfgTop) {
          const existingIds = new Set(result.items.map((x) => x.goodsId));
          let supItems: LiveSheinCatalogItem[] = [];
          if (chCfgTop.channelId) {
            const supRaw = await fetchInformationFlowRawProducts(
              chCfgTop.channelId,
              chCfgTop.realCateIds || '',
              0,
              safePage + 1,
              60,
              true
            );
            supItems = await normalizeRawCatalogItemsWithRealPrices(
              supRaw.filter((r) => !existingIds.has(String(r.goods_id ?? '').trim())).slice(0, 48),
              channelKey
            );
          } else if (chCfgTop.keywordsPool && chCfgTop.keywordsPool.length > 0) {
            const kwTop = chCfgTop.keywordsPool[(safePage) % chCfgTop.keywordsPool.length];
            const supKw = await fetchRawKeywordProducts(kwTop, safePage + 1, 'default', 48, true);
            supItems = await normalizeRawCatalogItemsWithRealPrices(
              supKw.rawProducts.filter((r) => !existingIds.has(String(r.goods_id ?? '').trim())).slice(0, 48),
              channelKey
            );
          }
          supItems = filterItemsStrictlyForChannel(supItems, channelKey);
          const supVerified = await verifyItemsLiveStockFast(supItems, 650, 16);
          scheduleBackgroundStockVerification(supVerified, 16, 24);
          for (const it of supVerified) {
            if (!existingIds.has(it.goodsId)) {
              existingIds.add(it.goodsId);
              result.items.push(it);
            }
          }
          if (result.items.length > 0) {
            result.hasMore = safePage < 5000;
          }
        }
      } catch {
        // Keep primary result
      }
    } else if (
      result.items.length < 10 &&
      channelKey === 'all' &&
      safePage < 5000 &&
      !isSheinCooldownActive()
    ) {
      try {
        const flowCh = ENDLESS_FLOW_CHANNEL_IDS[(safePage - 1) % ENDLESS_FLOW_CHANNEL_IDS.length];
        const supRaw = await fetchInformationFlowRawProducts(flowCh, '', 0, safePage + 1, 60, true);
        const existingIds = new Set(result.items.map((x) => x.goodsId));
        const supNormalized = await normalizeRawCatalogItemsWithRealPrices(
          supRaw.filter((r) => !existingIds.has(String(r.goods_id ?? '').trim())).slice(0, 48),
          'all'
        );
        const supVerified = await verifyItemsLiveStockFast(supNormalized, 650, 16);
        scheduleBackgroundStockVerification(supVerified, 16, 24);
        for (const it of supVerified) {
          if (!existingIds.has(it.goodsId)) {
            existingIds.add(it.goodsId);
            result.items.push(it);
          }
        }
        if (result.items.length > 0) {
          result.hasMore = safePage < 5000;
        }
      } catch {
        // Keep primary result
      }
    }

    // Fallback to strictly filtered indexed catalog when SHEIN is temporarily cooling down or rate-limited
    if (result.items.length === 0) {
      const idxFallback = queryIndexedCatalogFallback({
        channelKey,
        subKey,
        brandKey,
        sortMode,
        page: safePage,
        pageSize: 60,
      });
      if (idxFallback.items.length > 0) {
        result = idxFallback;
      }
    }

    result.items = sortCatalogItems(result.items, sortMode, channelKey);
    registerTrackedGoodsIds(result.items.map((x) => x.goodsId));

    if (result.items.length > 0) {
      setBoundedPageCacheEntry(cacheKey, result);
    }

    return result;
  })();

  inflightPageRequests.set(cacheKey, workPromise);
  try {
    return await workPromise;
  } finally {
    if (inflightPageRequests.get(cacheKey) === workPromise) {
      inflightPageRequests.delete(cacheKey);
    }
  }
}

function scheduleNextCatalogPagePrefetch(params: {
  channelKey: string;
  subKey: string;
  brandKey: string;
  sortMode: CatalogSortMode;
  nextPage: number;
}): void {
  const { channelKey, subKey, brandKey, sortMode, nextPage } = params;
  if (nextPage > 100 || isSheinCooldownActive()) return;
  const nextCacheKey = `${channelKey}::${subKey}::${brandKey.toLowerCase()}::${sortMode}::${nextPage}::endless_v9`;
  const existing = pageCache.get(nextCacheKey);
  if (existing && Date.now() < existing.freshUntil) return;
  if (inflightPageRequests.has(nextCacheKey)) return;

  const t = setTimeout(() => {
    if (isSheinCooldownActive() || inflightPageRequests.has(nextCacheKey)) return;
    void computeSheinCatalogPage({
      channelKey,
      subKey,
      brandKey,
      sortMode,
      safePage: nextPage,
      cacheKey: nextCacheKey,
    })
      .then((res) => {
        if (res.items.length > 0) {
          scheduleBackgroundStockVerification(res.items, 0, 32);
        }
      })
      .catch(() => {});
  }, 120);
  if (typeof t.unref === 'function') t.unref();
}

export function hasFreshCatalogPageCache(params: {
  channel: string;
  sub?: string;
  brand?: string;
  sort?: string;
  page?: number;
}): boolean {
  const safePage = Math.max(1, Math.min(5000, Math.floor(params.page || 1)));
  const rawChannel = params.channel || 'all';
  const channelKey = rawChannel === 'shoes_bags' || rawChannel === 'shoes' ? 'shoes_women' : rawChannel;
  const subKey = (params.sub || '').trim();
  const brandKey = (params.brand || '').trim();
  const sortMode = normalizeCatalogSortMode(params.sort);
  const cacheKey = `${channelKey}::${subKey}::${brandKey.toLowerCase()}::${sortMode}::${safePage}::endless_v9`;
  const cached = pageCache.get(cacheKey);
  return Boolean(cached && Date.now() < cached.freshUntil);
}

export async function fetchSheinCatalogPage(params: {
  channel: string;
  sub?: string;
  brand?: string;
  sort?: string;
  page: number;
  skipPrefetch?: boolean;
}): Promise<{
  items: LiveSheinCatalogItem[];
  hasMore: boolean;
  totalEstimate: number;
  page: number;
  channel: string;
  sort: CatalogSortMode;
}> {
  markCatalogClientActivity();
  const safePage = Math.max(1, Math.min(5000, Math.floor(params.page || 1)));
  const rawChannel = params.channel || 'all';
  const channelKey = rawChannel === 'shoes_bags' || rawChannel === 'shoes' ? 'shoes_women' : rawChannel;
  const subKey = (params.sub || '').trim();
  const brandKey = (params.brand || '').trim();
  const sortMode = normalizeCatalogSortMode(params.sort);
  const cacheKey = `${channelKey}::${subKey}::${brandKey.toLowerCase()}::${sortMode}::${safePage}::endless_v9`;

  const now = Date.now();
  const cached = pageCache.get(cacheKey);
  if (cached && now < cached.expiresAt) {
    // Stale-while-revalidate: serve immediately from RAM in <5ms while refreshing stock & page quietly
    if (now >= cached.freshUntil && !inflightPageRequests.has(cacheKey) && !isSheinCooldownActive()) {
      void computeSheinCatalogPage({
        channelKey,
        subKey,
        brandKey,
        sortMode,
        safePage,
        cacheKey,
      }).catch(() => {});
    }
    scheduleBackgroundStockVerification(cached.value.items, 0, 32);
    if (!params.skipPrefetch && cached.value.hasMore) {
      scheduleNextCatalogPagePrefetch({
        channelKey,
        subKey,
        brandKey,
        sortMode,
        nextPage: safePage + 1,
      });
    }
    const immediateItems =
      channelKey && channelKey !== 'all' && !channelKey.startsWith('trend-')
        ? filterItemsStrictlyForChannel(applySyncedStockToItems(cached.value.items), channelKey)
        : applySyncedStockToItems(cached.value.items);
    return {
      ...cached.value,
      items: sortCatalogItems(immediateItems, sortMode, channelKey),
      page: safePage,
      channel: channelKey,
      sort: sortMode,
    };
  }

  const result = await computeSheinCatalogPage({
    channelKey,
    subKey,
    brandKey,
    sortMode,
    safePage,
    cacheKey,
  });

  if (!params.skipPrefetch && !result.cooldown && result.hasMore) {
    scheduleNextCatalogPagePrefetch({
      channelKey,
      subKey,
      brandKey,
      sortMode,
      nextPage: safePage + 1,
    });
  }

  return { ...result, page: safePage, channel: channelKey, sort: sortMode };
}

let prewarmRunning = false;

export async function prewarmCoreChannels(): Promise<void> {
  if (prewarmRunning) return;
  prewarmRunning = true;
  try {
    const channelIds = CORE_SHEIN_CHANNELS.map((c) => c.id).filter((id) => id !== 'all');
    // Pre-warm in calm batches of 3 so every core category responds instantly from RAM without spiking upstream load
    for (let i = 0; i < channelIds.length; i += 3) {
      const batch = channelIds.slice(i, i + 3);
      await Promise.allSettled(
        batch.map((ch) =>
          fetchSheinCatalogPage({ channel: ch, sort: 'smart', page: 1 }).catch(() => null)
        )
      );
      await new Promise((r) => setTimeout(r, 350));
    }
  } finally {
    prewarmRunning = false;
  }
}

let arDetailWafBlockedUntil = 0;
const AR_DETAIL_WAF_COOLDOWN_MS = 15 * 1000;
const DETAIL_SESSION_TTL_MS = 10 * 60 * 1000;
let detailSession: SheinSession | null = null;
let detailSessionPromise: Promise<SheinSession> | null = null;
const productDetailSiteHint = new Map<string, string>();
const MAX_DETAIL_SITE_HINTS = 1500;

async function createSheinDetailSession(): Promise<SheinSession> {
  const region = PRICING_CONFIG.SHEIN_REGION;
  const cookieMap = new Map<string, string>([
    ['country_id', region.countryId],
    ['countryCode', region.countryCode],
    ['country', region.countryCode],
    ['local_country', region.countryCode],
    ['currency', region.currency],
    ['language', region.language],
  ]);

  const landingUrl = `${region.siteHost}/cart/share/landing?group_id=1&countryCode=${region.countryCode}&local_country=${region.countryCode}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7500);
  try {
    const landingRes = await fetch(landingUrl, {
      method: 'GET',
      headers: {
        'User-Agent': MOBILE_UA,
        'Accept-Language': region.acceptLanguage,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        Cookie: serializeCookieMap(cookieMap),
      },
      signal: controller.signal,
    });
    if (landingRes.status === 403 || landingRes.status === 429) {
      arDetailWafBlockedUntil = Date.now() + AR_DETAIL_WAF_COOLDOWN_MS;
      throw new Error('SHEIN_DETAIL_WAF_COOLDOWN');
    }
    const html = await landingRes.text();
    mergeCookiesFromHeaders(cookieMap, landingRes.headers);
    cookieMap.set('currency', region.currency);
    cookieMap.set('language', region.language);
    cookieMap.set('country_id', region.countryId);
    cookieMap.set('countryCode', region.countryCode);
    cookieMap.set('country', region.countryCode);
    cookieMap.set('local_country', region.countryCode);

    const csrfMatch = html.match(/csrf_token['"]?\s*:\s*['"]([^'"]+)['"]/);
    const csrfToken = csrfMatch?.[1] || '';

    return {
      cookieMap,
      cookieHeader: serializeCookieMap(cookieMap),
      csrfToken,
      createdAt: Date.now(),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function getSheinDetailSession(forceRefresh = false): Promise<SheinSession> {
  if (
    !forceRefresh &&
    detailSession &&
    Date.now() - detailSession.createdAt < DETAIL_SESSION_TTL_MS
  ) {
    return detailSession;
  }
  if (!forceRefresh && detailSessionPromise) {
    return detailSessionPromise;
  }
  if (forceRefresh) {
    detailSession = null;
  }
  const next = createSheinDetailSession()
    .then((session) => {
      detailSession = session;
      return session;
    })
    .finally(() => {
      if (detailSessionPromise === next) {
        detailSessionPromise = null;
      }
    });
  detailSessionPromise = next;
  return next;
}

function rememberProductSiteHint(goodsId: string, site: string): void {
  if (!goodsId || !site) return;
  if (productDetailSiteHint.size >= MAX_DETAIL_SITE_HINTS) {
    const firstKey = productDetailSiteHint.keys().next().value;
    if (firstKey) productDetailSiteHint.delete(firstKey);
  }
  productDetailSiteHint.set(goodsId, site);
}

function buildRegionalDetailHeaders(
  site: string,
  arHeaders?: Record<string, string>
): Record<string, string> {
  if (site === 'ar' && arHeaders) {
    return arHeaders;
  }
  return {
    'User-Agent': MOBILE_UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'ar-KW,ar;q=0.9,en;q=0.8',
    Referer: `https://m.shein.com/${site}/`,
    Cookie: 'currency=USD',
  };
}

async function fetchSheinDetailEndpointJson(
  site: string,
  endpoint: 'get_goods_detail_static_data' | 'get_goods_detail_realtime_data',
  goodsId: string,
  arHeaders?: Record<string, string>,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<{ status: number; wafBlocked: boolean; json: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const url = `https://m.shein.com/${site}/bff-api/product/${endpoint}?_ver=1.1.8&_lang=ar&goods_id=${encodeURIComponent(goodsId)}`;
  try {
    const r = await fetch(url, {
      method: 'GET',
      headers: buildRegionalDetailHeaders(site, arHeaders),
      signal: controller.signal,
    });
    const text = await r.text();
    const trimmed = text.trim();
    const isHtmlOrWaf = r.status === 403 || r.status === 429 || !trimmed || trimmed.startsWith('<');
    if (site === 'ar' && (r.status === 403 || r.status === 429)) {
      arDetailWafBlockedUntil = Date.now() + AR_DETAIL_WAF_COOLDOWN_MS;
    }
    if (isHtmlOrWaf) {
      return {
        status: r.status || 0,
        wafBlocked: r.status === 403 || r.status === 429,
        json: { code: String(r.status || 'ERR'), info: null },
      };
    }
    return {
      status: r.status,
      wafBlocked: false,
      json: JSON.parse(trimmed) as Record<string, unknown>,
    };
  } catch {
    return { status: 0, wafBlocked: false, json: { code: 'ERR', info: null } };
  } finally {
    clearTimeout(timer);
  }
}

const inflightDetailRequests = new Map<string, Promise<LiveSheinProductDetail>>();

export async function fetchSheinProductDetail(
  goodsId: string,
  retry = true,
  forceLiveStock = true,
  bypassCache = false
): Promise<LiveSheinProductDetail> {
  const cleanId = goodsId.trim();
  if (!/^\d{4,20}$/.test(cleanId)) {
    throw new Error('INVALID_GOODS_ID');
  }

  // Fast RAM cache return for default opens (prevents upstream call on hot products)
  const quickCached = detailCache.get(cleanId);
  if (!bypassCache && !forceLiveStock && quickCached && !quickCached.value.isFallback && Date.now() < quickCached.expiresAt) {
    return quickCached.value;
  }

  const inflightKey = `${cleanId}:${forceLiveStock ? 1 : 0}:${bypassCache ? 1 : 0}`;
  const existing = inflightDetailRequests.get(inflightKey);
  if (existing) {
    return existing;
  }

  const reqPromise = fetchSheinProductDetailUncoalesced(cleanId, retry, forceLiveStock, bypassCache);
  inflightDetailRequests.set(inflightKey, reqPromise);
  try {
    return await reqPromise;
  } finally {
    if (inflightDetailRequests.get(inflightKey) === reqPromise) {
      inflightDetailRequests.delete(inflightKey);
    }
  }
}

async function fetchSheinProductDetailUncoalesced(
  goodsId: string,
  retry = true,
  forceLiveStock = true,
  bypassCache = false
): Promise<LiveSheinProductDetail> {
  const cleanId = goodsId.trim();
  if (!/^\d{4,20}$/.test(cleanId)) {
    throw new Error('INVALID_GOODS_ID');
  }

  const cached = detailCache.get(cleanId);
  if (!bypassCache && cached && !cached.value.isFallback && Date.now() < cached.expiresAt) {
    if (forceLiveStock) {
      const liveStock = await fetchLiveRealtimeStock(cleanId, 3800, true);
      if (liveStock) {
        cached.value = applyLiveStockToDetail(cached.value, liveStock);
        return cached.value;
      }
    }
    return cached.value;
  }

  let staticRes: Record<string, unknown> = { code: 'ERR', info: null };
  let realtimeRes: Record<string, unknown> = { code: 'ERR', info: null };
  let winningSite = '';
  let arExplicitlyNotFound = false;

  const hasValidStatic = (j: Record<string, unknown>) =>
    j.code === '0' && Boolean(j.info) && typeof j.info === 'object';

  // 1. Try primary Arabic Kuwait endpoint (/ar/) using dedicated detail session (never blocked by catalog cooldown!)
  const canTryAr = Date.now() >= arDetailWafBlockedUntil;
  if (canTryAr) {
    const attemptArDetail = async (forceFreshSession: boolean) => {
      let headers: Record<string, string> | undefined;
      try {
        const session = await getSheinDetailSession(forceFreshSession);
        headers = buildApiHeaders(session);
      } catch {
        headers = undefined;
      }
      if (!headers) {
        return {
          s: { status: 0, wafBlocked: false, json: { code: 'NO_SESSION', info: null } as Record<string, unknown> },
          rt: { status: 0, wafBlocked: false, json: { code: 'NO_SESSION', info: null } as Record<string, unknown> },
        };
      }
      const [s, rt] = await Promise.all([
        fetchSheinDetailEndpointJson('ar', 'get_goods_detail_static_data', cleanId, headers, 5500),
        fetchSheinDetailEndpointJson('ar', 'get_goods_detail_realtime_data', cleanId, headers, 5500),
      ]);
      return { s, rt };
    };

    let arAttempt = await attemptArDetail(!retry || bypassCache);
    if (hasValidStatic(arAttempt.s.json) || hasValidStatic(arAttempt.rt.json)) {
      staticRes = arAttempt.s.json;
      realtimeRes = arAttempt.rt.json;
      winningSite = 'ar';
    } else {
      const sCode = String(arAttempt.s.json.code ?? '');
      const rtCode = String(arAttempt.rt.json.code ?? '');
      arExplicitlyNotFound = sCode === '200301' && (rtCode === '200301' || !hasValidStatic(arAttempt.rt.json));
      const shouldRetryAr =
        !arExplicitlyNotFound &&
        !arAttempt.s.wafBlocked &&
        !arAttempt.rt.wafBlocked &&
        Date.now() >= arDetailWafBlockedUntil;
      if (shouldRetryAr) {
        detailSession = null;
        arAttempt = await attemptArDetail(true);
        if (hasValidStatic(arAttempt.s.json) || hasValidStatic(arAttempt.rt.json)) {
          staticRes = arAttempt.s.json;
          realtimeRes = arAttempt.rt.json;
          winningSite = 'ar';
        } else {
          const sCode2 = String(arAttempt.s.json.code ?? '');
          const rtCode2 = String(arAttempt.rt.json.code ?? '');
          arExplicitlyNotFound = sCode2 === '200301' && (rtCode2 === '200301' || !hasValidStatic(arAttempt.rt.json));
        }
      }
    }
  }

  // 2. Arabic-first fallback via m.shein.com/roe/ (returns full Arabic names, colors, sizes, stock & specs)
  if (!winningSite) {
    const hintedSite = productDetailSiteHint.get(cleanId);
    const primaryFallback = hintedSite && hintedSite !== 'ar' ? hintedSite : 'roe';
    const [s, rt] = await Promise.all([
      fetchSheinDetailEndpointJson(primaryFallback, 'get_goods_detail_static_data', cleanId, undefined, 5500),
      fetchSheinDetailEndpointJson(primaryFallback, 'get_goods_detail_realtime_data', cleanId, undefined, 5500),
    ]);
    if (hasValidStatic(s.json) || hasValidStatic(rt.json)) {
      staticRes = s.json;
      realtimeRes = rt.json;
      winningSite = primaryFallback;
    }
  }

  // 3. Parallel multi-region fallback (priority: ch [Arabic] > roe [Arabic] > us > uk > tr)
  if (!winningSite) {
    const candidates = ['ch', 'roe', 'us', 'uk', 'tr'].filter(
      (s) => s !== (productDetailSiteHint.get(cleanId) || 'roe')
    );
    const staticProbes = await Promise.all(
      candidates.map(async (site) => ({
        site,
        res: await fetchSheinDetailEndpointJson(site, 'get_goods_detail_static_data', cleanId, undefined, 5000),
      }))
    );
    const winner = staticProbes.find((p) => hasValidStatic(p.res.json));
    if (winner) {
      winningSite = winner.site;
      staticRes = winner.res.json;
      const rt = await fetchSheinDetailEndpointJson(
        winningSite,
        'get_goods_detail_realtime_data',
        cleanId,
        undefined,
        5000
      );
      realtimeRes = rt.json;
    }
  }

  if (winningSite && (winningSite === 'ar' || arExplicitlyNotFound)) {
    rememberProductSiteHint(cleanId, winningSite);
  }

  // If still unavailable across all regional endpoints, serve non-fallback stale cache or uncached fallback snapshot (never fabricate fake "مقاس واحد")
  if (!hasValidStatic(staticRes) && !hasValidStatic(realtimeRes)) {
    if (cached && cached.value && !cached.value.isFallback) {
      return cached.value;
    }
    const indexedFallback = liveProductIndex.get(cleanId);
    if (indexedFallback) {
      const fbPriceUsd = indexedFallback.priceUsd > 0 ? indexedFallback.priceUsd : 0;
      const fbOrigUsd =
        indexedFallback.originalPriceUsd && indexedFallback.originalPriceUsd > fbPriceUsd
          ? indexedFallback.originalPriceUsd
          : null;
      const fbExtraRate = getCategoryExtraSurchargeRate({
        channelHint: indexedFallback.channelHint,
        catId: indexedFallback.catId,
        categoryName: indexedFallback.categoryName,
        name: indexedFallback.name,
        extraSurchargeRate: indexedFallback.extraSurchargeRate,
      });
      const fbDisc = calculateDiscountInfo(fbPriceUsd, fbOrigUsd, cleanId, fbExtraRate);
      const fbStock =
        typeof indexedFallback.stockCount === 'number' && indexedFallback.stockCount >= 0
          ? indexedFallback.stockCount
          : indexedFallback.inStock === false
            ? 0
            : 10;
      const fbImgs = [indexedFallback.image, indexedFallback.hoverImage].filter(
        (u): u is string => typeof u === 'string' && u.length > 0
      );
      const fallbackDetail: LiveSheinProductDetail = {
        goodsId: cleanId,
        sku: indexedFallback.sku || cleanId,
        name: indexedFallback.name || 'منتج من فندر',
        categoryName: indexedFallback.categoryName || 'فندر',
        ...(indexedFallback.catId ? { catId: indexedFallback.catId } : {}),
        ...(fbExtraRate > 0 ? { extraSurchargeRate: fbExtraRate } : {}),
        storeName: indexedFallback.subBrand || 'VNDR',
        priceUsd: fbPriceUsd,
        maxPriceUsd: indexedFallback.maxPriceUsd || fbPriceUsd,
        originalPriceUsd: fbOrigUsd,
        priceIqd: fbDisc.priceIqd,
        maxPriceIqd:
          indexedFallback.maxPriceUsd && indexedFallback.maxPriceUsd > fbPriceUsd
            ? calculateIqdPrice(indexedFallback.maxPriceUsd, fbExtraRate)
            : fbDisc.priceIqd,
        originalPriceIqd: fbDisc.originalPriceIqd,
        discountPercent: fbDisc.discountPercent,
        rating: indexedFallback.rating || 0,
        reviewCount: indexedFallback.reviewCount || 0,
        images: fbImgs,
        colors: [],
        sizes: [],
        attributes: [],
        photoReviews: [],
        inStock: fbStock > 0,
        stockCount: fbStock,
        isFallback: true,
      };
      return fallbackDetail;
    }
    throw new Error('SHEIN_DETAIL_UNAVAILABLE');
  }

  const sInfo = (staticRes.info || {}) as Record<string, unknown>;
  const rInfo = (realtimeRes.info || {}) as Record<string, unknown>;

  const sProd = (sInfo.productInfo || {}) as Record<string, unknown>;
  const rProd = (rInfo.productInfo || {}) as Record<string, unknown>;
  const indexedMeta = liveProductIndex.get(cleanId);

  const fetchedDetailName =
    (typeof sProd.goods_name === 'string' && sProd.goods_name.trim()) ||
    (typeof rProd.goods_name === 'string' && rProd.goods_name.trim()) ||
    '';
  const rawDetailName =
    fetchedDetailName && (/[\u0600-\u06FF]/.test(fetchedDetailName) || !indexedMeta?.name)
      ? fetchedDetailName
      : indexedMeta?.name || fetchedDetailName || 'منتج من فندر';
  const name = rawDetailName
    .replace(/شي\s*[إاأ]ن/gi, 'فندر')
    .replace(/shein/gi, 'VNDR');
  const sku = String(sProd.goods_sn ?? rProd.goods_sn ?? '').trim();
  const rCommentObj = (rInfo.comment || {}) as Record<string, unknown>;
  const rCommentList = Array.isArray(rCommentObj.product_comments)
    ? rCommentObj.product_comments
    : Array.isArray(rCommentObj.store_product_comments)
      ? rCommentObj.store_product_comments
      : [];
  const firstCommentSpu =
    rCommentList.length > 0 && rCommentList[0] && typeof rCommentList[0] === 'object'
      ? String((rCommentList[0] as Record<string, unknown>).spu ?? '').trim()
      : '';
  const spu = String(
    sProd.goods_spu ??
      rProd.goods_spu ??
      sInfo.goods_spu ??
      rInfo.goods_spu ??
      firstCommentSpu ??
      ''
  ).trim();
  const mallCode =
    String(sProd.mall_code ?? rProd.mall_code ?? '1').trim() || '1';
  const detailCatId =
    String(
      sProd.cat_id ??
        sProd.cate_id ??
        rProd.cat_id ??
        rProd.cate_id ??
        indexedMeta?.catId ??
        ''
    ).trim() || undefined;
  const fetchedCategoryName =
    (typeof sProd.cate_name === 'string' && sProd.cate_name.trim()) || '';
  const rawCategoryName =
    fetchedCategoryName && (/[\u0600-\u06FF]/.test(fetchedCategoryName) || !indexedMeta?.categoryName)
      ? fetchedCategoryName
      : indexedMeta?.categoryName || fetchedCategoryName || 'فندر';
  const categoryName = rawCategoryName
    .replace(/شي\s*[إاأ]ن/gi, 'فندر')
    .replace(/shein/gi, 'VNDR');

  const storeInfo = (rInfo.storeInfo || sInfo.storeInfo || {}) as Record<
    string,
    unknown
  >;
  const rawStoreName =
    (typeof storeInfo.storeName === 'string' && storeInfo.storeName.trim()) ||
    (typeof storeInfo.title === 'string' && storeInfo.title.trim()) ||
    'VNDR';
  const storeName = /shein|شي\s*[إاأ]ن/i.test(rawStoreName)
    ? 'VNDR'
    : rawStoreName;

  // Raw reference price from detail API (used only for size-tier ratio scaling if sizes vary)
  const rPrice = (rInfo.priceInfo || {}) as Record<string, unknown>;
  const sPrice = (sInfo.priceInfo || {}) as Record<string, unknown>;
  const unverifiedRawSaleUsd =
    parseUsdValue(rPrice.salePrice) ||
    parseUsdValue(sPrice.salePrice) ||
    parseUsdValue(rPrice.retailPrice) ||
    parseUsdValue(sPrice.retailPrice);
  const unverifiedRawRetailUsd =
    parseUsdValue(rPrice.retailPrice) ||
    parseUsdValue(sPrice.retailPrice) ||
    unverifiedRawSaleUsd;

  // High-res gallery images
  const imageSet = new Set<string>();
  const currentSkcImgInfo = (sProd.currentSkcImgInfo || {}) as Record<
    string,
    unknown
  >;
  const skcImages = Array.isArray(currentSkcImgInfo.skcImages)
    ? currentSkcImgInfo.skcImages
    : [];
  for (const img of skcImages) {
    const clean = sanitizeSheinImageUrl(img);
    if (clean) imageSet.add(clean);
  }
  const mainImg = sanitizeSheinImageUrl(sProd.goods_img ?? rProd.goods_img);
  if (mainImg) imageSet.add(mainImg);
  const images = Array.from(imageSet);

  // Real Color Variants from saleAttr.mainSaleAttribute.info (static + realtime) + relation_color fallback
  const sSaleAttr = (sInfo.saleAttr || {}) as Record<string, unknown>;
  const rSaleAttr = (rInfo.saleAttr || {}) as Record<string, unknown>;
  const sMainSaleAttr = (sSaleAttr.mainSaleAttribute || {}) as Record<string, unknown>;
  const rMainSaleAttr = (rSaleAttr.mainSaleAttribute || {}) as Record<string, unknown>;
  const rawColorSources: unknown[][] = [
    Array.isArray(sMainSaleAttr.info) ? sMainSaleAttr.info : [],
    Array.isArray(rMainSaleAttr.info) ? rMainSaleAttr.info : [],
    Array.isArray(sInfo.relation_color) ? sInfo.relation_color : [],
    Array.isArray(rInfo.relation_color) ? rInfo.relation_color : [],
    Array.isArray(sProd.relation_color) ? sProd.relation_color : [],
    Array.isArray(rProd.relation_color) ? rProd.relation_color : [],
  ];
  const allColorImgsMap: Record<string, unknown> = {
    ...((rInfo.allColorDetailImages && typeof rInfo.allColorDetailImages === 'object'
      ? (rInfo.allColorDetailImages as Record<string, unknown>)
      : {}) as Record<string, unknown>),
    ...((sInfo.allColorDetailImages && typeof sInfo.allColorDetailImages === 'object'
      ? (sInfo.allColorDetailImages as Record<string, unknown>)
      : {}) as Record<string, unknown>),
    ...((rProd.allColorDetailImages && typeof rProd.allColorDetailImages === 'object'
      ? (rProd.allColorDetailImages as Record<string, unknown>)
      : {}) as Record<string, unknown>),
    ...((sProd.allColorDetailImages && typeof sProd.allColorDetailImages === 'object'
      ? (sProd.allColorDetailImages as Record<string, unknown>)
      : {}) as Record<string, unknown>),
  };

  const pickColorGalleryImg = (gid: string): string => {
    const entry = allColorImgsMap[gid];
    if (Array.isArray(entry)) {
      for (const im of entry) {
        if (typeof im === 'string') {
          const clean = sanitizeSheinImageUrl(im);
          if (clean) return clean;
        } else if (im && typeof im === 'object') {
          const obj = im as Record<string, unknown>;
          const clean = sanitizeSheinImageUrl(
            obj.origin_image || obj.goods_image || obj.image || obj.src || obj.url
          );
          if (clean) return clean;
        }
      }
    }
    return '';
  };

  const colors: LiveSheinColorVariant[] = [];
  const seenColorIds = new Set<string>();
  for (const sourceArr of rawColorSources) {
    for (const entry of sourceArr) {
      if (!entry || typeof entry !== 'object') continue;
      const c = entry as Record<string, unknown>;
      const cGoodsId = String(c.goods_id ?? '').trim();
      if (!cGoodsId || seenColorIds.has(cGoodsId)) continue;
      const mainColImg =
        sanitizeSheinImageUrl(
          c.goods_image || c.goods_img || c.main_image || c.origin_image || c.color_image
        ) ||
        pickColorGalleryImg(cGoodsId) ||
        sanitizeSheinImageUrl(c.goods_color_image);
      const swatchColImg =
        sanitizeSheinImageUrl(c.goods_color_image || c.color_image) || mainColImg;
      const cName = String(
        c.attr_value ??
          c.attr_value_name ??
          c.attr_value_name_en ??
          c.color_name ??
          c.attr_name ??
          ''
      ).trim() || (swatchColImg ? (cGoodsId === cleanId ? 'اللون الحالي' : 'خيار لون') : '');
      if (!cName) continue;
      seenColorIds.add(cGoodsId);
      colors.push({
        goodsId: cGoodsId,
        name: cName,
        swatchImage: swatchColImg,
        mainImage: mainColImg,
        active: cGoodsId === cleanId,
      });
    }
  }

  // Real Sizes + Measurements + Stock from multiLevelSaleAttribute (always pick first NON-EMPTY array!)
  const sMulti = (sSaleAttr.multiLevelSaleAttribute || {}) as Record<
    string,
    unknown
  >;
  const rMulti = (rSaleAttr.multiLevelSaleAttribute || {}) as Record<
    string,
    unknown
  >;

  const pickNonEmptyArray = (...candidates: unknown[]): unknown[] => {
    for (const cand of candidates) {
      if (Array.isArray(cand) && cand.length > 0) {
        return cand;
      }
    }
    return [];
  };

  const measurementByAttrValId = new Map<
    string,
    { label: string; value: string }[]
  >();
  const attrValMetaById = new Map<
    string,
    { name: string; image?: string }
  >();
  const sizeOrder: { id: string; name: string; image?: string }[] = [];

  const extractOptionImage = (obj: Record<string, unknown> | undefined): string => {
    if (!obj) return '';
    const candidates = [
      obj.attr_value_image,
      obj.attr_value_img,
      obj.attr_image,
      obj.attr_img,
      obj.sku_image,
      obj.sku_img,
      obj.origin_image,
      obj.goods_image,
      obj.goods_img,
      obj.goods_color_image,
      obj.color_image,
      obj.main_image,
      obj.thumb_image,
      obj.img,
      obj.image,
      obj.pic,
    ];
    for (const c of candidates) {
      const clean = sanitizeSheinImageUrl(c);
      if (clean) return clean;
    }
    return '';
  };

  const skcSaleAttrs = pickNonEmptyArray(
    sMulti.skc_sale_attr,
    rMulti.skc_sale_attr,
    sSaleAttr.skc_sale_attr,
    rSaleAttr.skc_sale_attr
  );

  let validAttrGroupCount = 0;
  for (const attrGroup of skcSaleAttrs) {
    if (!attrGroup || typeof attrGroup !== 'object') continue;
    const group = attrGroup as Record<string, unknown>;
    const valueList = Array.isArray(group.attr_value_list)
      ? group.attr_value_list
      : [];
    let groupAddedAny = false;
    for (const val of valueList) {
      if (!val || typeof val !== 'object') continue;
      const v = val as Record<string, unknown>;
      // Skip cross-SPU jump-link pills (e.g. "S-XL" / "0XL-4XL" pointing to a different goods_id)
      const crossGoodsId = String(v.goods_id ?? '').trim();
      if (crossGoodsId && crossGoodsId !== cleanId) continue;
      const valId = String(v.attr_value_id ?? '').trim();
      const valName = String(
        v.attr_value_name ?? v.attr_value_name_en ?? ''
      ).trim();
      if (!valName) continue;
      const valImg = extractOptionImage(v);
      groupAddedAny = true;
      sizeOrder.push({ id: valId || valName, name: valName, image: valImg || undefined });
      if (valId) {
        attrValMetaById.set(valId, { name: valName, image: valImg || undefined });
      }

      const measurements: { label: string; value: string }[] = [];
      const popups = Array.isArray(v.attrDescPopUp) ? v.attrDescPopUp : [];
      for (const pop of popups) {
        if (!pop || typeof pop !== 'object') continue;
        const bindList = (pop as Record<string, unknown>).bindAttrData;
        if (!Array.isArray(bindList)) continue;
        for (const m of bindList) {
          if (!m || typeof m !== 'object') continue;
          const mObj = m as Record<string, unknown>;
          const label = String(mObj.attrNameKey ?? '').trim();
          const value = String(
            mObj.attrNameValueCm ?? mObj.attrNameValue ?? ''
          ).trim();
          if (label && value) {
            measurements.push({ label, value });
          }
        }
      }
      if (valId && measurements.length > 0) {
        measurementByAttrValId.set(valId, measurements);
      }
    }
    if (groupAddedAny) {
      validAttrGroupCount++;
    }
  }

  // Merge live stock, sku_code & per-option image from sku_list (preferring non-empty realtime stock, falling back to static)
  const skuList = pickNonEmptyArray(
    rMulti.sku_list,
    sMulti.sku_list,
    rSaleAttr.sku_list,
    sSaleAttr.sku_list
  );

  const skuInfoByValId = new Map<
    string,
    {
      skuCode: string;
      stock: number;
      rawUsd: number | null;
      rawRetailUsd: number | null;
      name: string;
      image?: string;
    }
  >();
  const multiAttrSkuOptions: Array<{
    id: string;
    name: string;
    skuCode: string;
    stock: number;
    rawUsd: number | null;
    rawRetailUsd: number | null;
    image?: string;
    measurements: { label: string; value: string }[];
  }> = [];
  let probeSkuCode = '';
  let probeRawUsd = unverifiedRawSaleUsd;
  let probeRawRetailUsd = unverifiedRawRetailUsd;
  let probeStock = -1;

  for (const skuItem of skuList) {
    if (!skuItem || typeof skuItem !== 'object') continue;
    const item = skuItem as Record<string, unknown>;
    const skuCode = String(item.sku_code ?? '').trim();
    const stockNum = Number.parseInt(String(item.stock ?? '0'), 10);
    const stock = Number.isFinite(stockNum) ? stockNum : 10;

    const skuPriceObj = (item.priceInfo || {}) as Record<string, unknown>;
    const rawSkuUsd = parseUsdValue(skuPriceObj.salePrice);
    const rawSkuRetailUsd = parseUsdValue(skuPriceObj.retailPrice);

    if (skuCode) {
      const candidateUsd = rawSkuUsd > 0 ? rawSkuUsd : Number.POSITIVE_INFINITY;
      const currentUsd = probeRawUsd > 0 ? probeRawUsd : Number.POSITIVE_INFINITY;
      const shouldSelect =
        !probeSkuCode ||
        (probeStock <= 0 && stock > 0) ||
        (stock > 0 && candidateUsd < currentUsd);
      if (shouldSelect) {
        probeSkuCode = skuCode;
        probeStock = stock;
        if (rawSkuUsd > 0) {
          probeRawUsd = rawSkuUsd;
        }
        if (rawSkuRetailUsd > 0) {
          probeRawRetailUsd = rawSkuRetailUsd;
        }
      }
    }

    const attrs = Array.isArray(item.sku_sale_attr) ? item.sku_sale_attr : [];
    const firstAttr = attrs[0] as Record<string, unknown> | undefined;
    let skuOptionImg = extractOptionImage(item);
    for (const rawAttr of attrs) {
      if (!rawAttr || typeof rawAttr !== 'object') continue;
      const aObj = rawAttr as Record<string, unknown>;
      if (!skuOptionImg) skuOptionImg = extractOptionImage(aObj);
    }

    // Collect combined multi-attribute SKU combinations when product has 2+ distinct sale attribute groups
    if (validAttrGroupCount >= 2 && attrs.length >= 2) {
      const comboParts: string[] = [];
      const comboIds: string[] = [];
      let comboImg = skuOptionImg;
      const comboMeasurements: { label: string; value: string }[] = [];
      for (const rawAttr of attrs) {
        if (!rawAttr || typeof rawAttr !== 'object') continue;
        const aObj = rawAttr as Record<string, unknown>;
        const valId = String(aObj.attr_value_id ?? '').trim();
        const meta = valId ? attrValMetaById.get(valId) : undefined;
        const valName =
          meta?.name ||
          String(aObj.attr_value_name ?? aObj.attr_value_name_en ?? '').trim();
        if (valName && !comboParts.includes(valName)) {
          comboParts.push(valName);
        }
        if (valId) {
          comboIds.push(valId);
          if (!comboImg && meta?.image) comboImg = meta.image;
          const mList = measurementByAttrValId.get(valId);
          if (mList && mList.length > 0 && comboMeasurements.length === 0) {
            comboMeasurements.push(...mList);
          }
        }
      }
      if (comboParts.length > 0) {
        multiAttrSkuOptions.push({
          id: skuCode || comboIds.join('_') || comboParts.join(' · '),
          name: comboParts.join(' · '),
          skuCode: skuCode || probeSkuCode || sku,
          stock,
          rawUsd: rawSkuUsd > 0 ? rawSkuUsd : null,
          rawRetailUsd: rawSkuRetailUsd > 0 ? rawSkuRetailUsd : null,
          image: comboImg || undefined,
          measurements: comboMeasurements,
        });
      }
    }

    for (const rawAttr of attrs) {
      if (!rawAttr || typeof rawAttr !== 'object') continue;
      const aObj = rawAttr as Record<string, unknown>;
      const valId = String(aObj.attr_value_id ?? '').trim();
      const valName = String(
        aObj.attr_value_name ?? aObj.attr_value_name_en ?? ''
      ).trim();
      const entryData = {
        skuCode,
        stock,
        rawUsd: rawSkuUsd > 0 ? rawSkuUsd : null,
        rawRetailUsd: rawSkuRetailUsd > 0 ? rawSkuRetailUsd : null,
        name: valName || valId,
        image: skuOptionImg || undefined,
      };
      if (valId && (!skuInfoByValId.has(valId) || (stock > 0 && (skuInfoByValId.get(valId)?.stock ?? 0) <= 0))) {
        skuInfoByValId.set(valId, entryData);
      }
      if (valName && (!skuInfoByValId.has(valName) || (stock > 0 && (skuInfoByValId.get(valName)?.stock ?? 0) <= 0))) {
        skuInfoByValId.set(valName, entryData);
      }
    }
    if (attrs.length === 0 && skuCode) {
      const fallbackKey = String(firstAttr?.attr_value_id ?? 'one-size').trim() || 'one-size';
      if (!skuInfoByValId.has(fallbackKey)) {
        skuInfoByValId.set(fallbackKey, {
          skuCode,
          stock,
          rawUsd: rawSkuUsd > 0 ? rawSkuUsd : null,
          rawRetailUsd: rawSkuRetailUsd > 0 ? rawSkuRetailUsd : null,
          name: 'مقاس واحد',
          image: skuOptionImg || undefined,
        });
      }
    }
  }

  // Resolve exact genuine SHEIN Kuwait price via cart pricing engine ALWAYS (even when /ar/ detail endpoint fell back to roe/ch/us/uk!).
  // Unauthenticated detail endpoints return 3x-7x anti-bot decoy prices, whereas m.shein.com/ar/ cart API returns the exact penny-accurate Kuwait price.
  const detailExtraRate = getCategoryExtraSurchargeRate({
    channelHint: indexedMeta?.channelHint,
    catId: detailCatId,
    categoryName,
    name,
  });

  let realSaleUsd = 0;
  let realRetailUsd = 0;
  const cachedReal = getCachedRealPrice(cleanId);
  if (cachedReal) {
    realSaleUsd = cachedReal.saleUsd;
    realRetailUsd = cachedReal.retailUsd;
  } else {
    const indexed = liveProductIndex.get(cleanId);
    if (indexed && indexed.priceUsd > 0) {
      realSaleUsd = Math.round((indexed.priceUsd / SHEIN_USD_MULTIPLIER) * 100) / 100;
      realRetailUsd = indexed.originalPriceUsd
        ? Math.round((indexed.originalPriceUsd / SHEIN_USD_MULTIPLIER) * 100) / 100
        : realSaleUsd;
    } else if (probeSkuCode) {
      const resolvedMap = await resolveRealKuwaitPrices([
        { goodsId: cleanId, skuCode: probeSkuCode, mallCode },
      ]);
      const resolved = resolvedMap.get(cleanId);
      if (resolved && resolved.saleUsd > 0) {
        realSaleUsd = resolved.saleUsd;
        realRetailUsd = resolved.retailUsd;
      }
    }
  }

  // Secondary safety net: if cart engine didn't return this SKU, check sibling color real price ratio before ever touching decoy probeRawUsd
  if (realSaleUsd <= 0) {
    for (const c of colors) {
      if (!c.goodsId || c.goodsId === cleanId) continue;
      const sibReal = getCachedRealPrice(c.goodsId);
      if (sibReal && sibReal.saleUsd > 0) {
        realSaleUsd = sibReal.saleUsd;
        realRetailUsd = sibReal.retailUsd;
        break;
      }
      const sibIndexed = liveProductIndex.get(c.goodsId);
      if (sibIndexed && sibIndexed.priceUsd > 0) {
        realSaleUsd = Math.round((sibIndexed.priceUsd / SHEIN_USD_MULTIPLIER) * 100) / 100;
        realRetailUsd = sibIndexed.originalPriceUsd
          ? Math.round((sibIndexed.originalPriceUsd / SHEIN_USD_MULTIPLIER) * 100) / 100
          : realSaleUsd;
        break;
      }
    }
  }

  if (realSaleUsd <= 0) {
    realSaleUsd = probeRawUsd || unverifiedRawSaleUsd;
    realRetailUsd = probeRawRetailUsd || unverifiedRawRetailUsd;
  }

  const priceUsd = applyKuwaitPrice(realSaleUsd);
  const retailUsd = applyKuwaitPrice(realRetailUsd);
  const originalPriceUsd = retailUsd > priceUsd + 0.005 ? retailUsd : null;
  const baseDiscInfo = calculateDiscountInfo(
    priceUsd,
    originalPriceUsd,
    cleanId,
    detailExtraRate
  );
  const priceIqd = baseDiscInfo.priceIqd;
  const originalPriceIqd = baseDiscInfo.originalPriceIqd;
  const discountPercent = baseDiscInfo.discountPercent;

  const baseRawForRatio = probeRawUsd > 0 ? probeRawUsd : unverifiedRawSaleUsd;
  const sizePriceRatio =
    baseRawForRatio > 0 && realSaleUsd > 0
      ? realSaleUsd / baseRawForRatio
      : 1;
  const baseRawRetailForRatio =
    probeRawRetailUsd > 0 ? probeRawRetailUsd : unverifiedRawRetailUsd;
  const sizeRetailRatio =
    baseRawRetailForRatio > 0 && realRetailUsd > 0
      ? realRetailUsd / baseRawRetailForRatio
      : sizePriceRatio;

  const computeSizePriceDetails = (
    rawSkuUsd: number | null,
    rawSkuRetailUsd: number | null
  ): {
    priceUsd: number | null;
    originalPriceUsd: number | null;
    priceIqd: number | null;
    originalPriceIqd: number | null;
  } => {
    if (!rawSkuUsd || rawSkuUsd <= 0 || baseRawForRatio <= 0) {
      return {
        priceUsd: null,
        originalPriceUsd: null,
        priceIqd: null,
        originalPriceIqd: null,
      };
    }
    const scaledSaleUsd = applyKuwaitPrice(Math.round(rawSkuUsd * sizePriceRatio * 100) / 100);
    const scaledSaleIqd = calculateIqdPrice(scaledSaleUsd, detailExtraRate);
    const hasSignificantUsdDiff =
      Math.abs(rawSkuUsd - baseRawForRatio) / baseRawForRatio >= 0.005;
    if (!hasSignificantUsdDiff && scaledSaleIqd === priceIqd) {
      return {
        priceUsd: null,
        originalPriceUsd: null,
        priceIqd: null,
        originalPriceIqd: null,
      };
    }
    const scaledRetailUsd =
      rawSkuRetailUsd && rawSkuRetailUsd > rawSkuUsd
        ? applyKuwaitPrice(Math.round(rawSkuRetailUsd * sizeRetailRatio * 100) / 100)
        : null;
    const szDisc = calculateDiscountInfo(
      scaledSaleUsd,
      scaledRetailUsd,
      cleanId,
      detailExtraRate
    );
    return {
      priceUsd: scaledSaleUsd,
      originalPriceUsd: scaledRetailUsd,
      priceIqd: szDisc.priceIqd,
      originalPriceIqd: szDisc.originalPriceIqd,
    };
  };

  const sizes: LiveSheinSizeOption[] = [];
  const addedSizeIds = new Set<string>();

  if (multiAttrSkuOptions.length > 0) {
    const seenComboNames = new Set<string>();
    for (const opt of multiAttrSkuOptions) {
      const normName = opt.name.trim().toLowerCase();
      if (addedSizeIds.has(opt.id) || seenComboNames.has(normName)) continue;
      addedSizeIds.add(opt.id);
      seenComboNames.add(normName);
      const szPrices = computeSizePriceDetails(opt.rawUsd, opt.rawRetailUsd);
      sizes.push({
        id: opt.id,
        name: opt.name,
        skuCode: opt.skuCode,
        stock: opt.stock,
        inStock: opt.stock > 0,
        priceUsd: szPrices.priceUsd,
        originalPriceUsd: szPrices.originalPriceUsd,
        priceIqd: szPrices.priceIqd,
        originalPriceIqd: szPrices.originalPriceIqd,
        image: opt.image,
        measurements: opt.measurements,
      });
    }
  } else {
    for (const s of sizeOrder) {
      if (addedSizeIds.has(s.id)) continue;
      addedSizeIds.add(s.id);
      const skuInfo =
        skuInfoByValId.get(s.id) ||
        skuInfoByValId.get(s.name) ||
        Array.from(skuInfoByValId.values()).find(
          (info) =>
            info.name &&
            s.name &&
            info.name.trim().toLowerCase() === s.name.trim().toLowerCase()
        );
      const stock = skuInfo ? skuInfo.stock : skuList.length > 0 ? 0 : 10;
      const optImg = s.image || skuInfo?.image || undefined;
      const szPrices = computeSizePriceDetails(
        skuInfo?.rawUsd ?? null,
        skuInfo?.rawRetailUsd ?? null
      );
      sizes.push({
        id: s.id,
        name: s.name,
        skuCode: skuInfo?.skuCode || probeSkuCode || sku,
        stock,
        inStock: stock > 0,
        priceUsd: szPrices.priceUsd,
        originalPriceUsd: szPrices.originalPriceUsd,
        priceIqd: szPrices.priceIqd,
        originalPriceIqd: szPrices.originalPriceIqd,
        image: optImg,
        measurements: measurementByAttrValId.get(s.id) || [],
      });
    }
  }

  if (sizes.length === 0 && skuInfoByValId.size > 0) {
    const seenFallbackSkus = new Set<string>();
    const seenFallbackNames = new Set<string>();
    for (const [key, info] of skuInfoByValId.entries()) {
      const dedupeSku = (info.skuCode || '').trim();
      const dedupeName = (info.name || key).trim().toLowerCase();
      if ((dedupeSku && seenFallbackSkus.has(dedupeSku)) || seenFallbackNames.has(dedupeName)) {
        continue;
      }
      if (dedupeSku) seenFallbackSkus.add(dedupeSku);
      seenFallbackNames.add(dedupeName);
      const szPrices = computeSizePriceDetails(info.rawUsd, info.rawRetailUsd);
      sizes.push({
        id: key,
        name: info.name,
        skuCode: info.skuCode || sku,
        stock: info.stock,
        inStock: info.stock > 0,
        priceUsd: szPrices.priceUsd,
        originalPriceUsd: szPrices.originalPriceUsd,
        priceIqd: szPrices.priceIqd,
        originalPriceIqd: szPrices.originalPriceIqd,
        image: info.image,
        measurements: measurementByAttrValId.get(key) || [],
      });
    }
  }

  if (sizes.length === 0) {
    let singleStock = 20;
    if (skuList.length > 0) {
      let sumSkuStock = 0;
      let parsedAny = false;
      for (const skuItem of skuList) {
        if (!skuItem || typeof skuItem !== 'object') continue;
        const st = Number.parseInt(String((skuItem as Record<string, unknown>).stock ?? ''), 10);
        if (Number.isFinite(st) && st >= 0) {
          sumSkuStock += st;
          parsedAny = true;
        }
      }
      if (parsedAny) singleStock = sumSkuStock;
    } else {
      const rawGoodsNum = Number.parseInt(String(rProd.goods_num ?? sProd.goods_num ?? ''), 10);
      if (Number.isFinite(rawGoodsNum) && rawGoodsNum >= 0) {
        singleStock = rawGoodsNum;
      }
    }
    sizes.push({
      id: 'one-size',
      name: 'مقاس واحد',
      skuCode: probeSkuCode || sku,
      stock: singleStock,
      inStock: singleStock > 0,
      priceUsd: null,
      measurements: [],
    });
  }

  // Product specifications / attributes
  const descInfo = (sProd.productDescriptionInfo || {}) as Record<
    string,
    unknown
  >;
  const rawDetails = Array.isArray(descInfo.productDetails)
    ? descInfo.productDetails
    : [];
  const attributes: { name: string; value: string }[] = [];
  for (const det of rawDetails.slice(0, 10)) {
    if (!det || typeof det !== 'object') continue;
    const d = det as Record<string, unknown>;
    const attrName = String(d.attr_name ?? '').trim();
    const attrVal = String(d.attr_value ?? '').trim();
    if (attrName && attrVal) {
      attributes.push({ name: attrName, value: attrVal });
    }
  }

  // Reviews (strictly photo-only with star ratings; >= 20 per product via parallel multi-locale fetch; zero comments and zero external source mentions)
  const commentObj = (rInfo.comment || {}) as Record<string, unknown>;
  const overviewObj = (commentObj.comments_overview || {}) as Record<string, unknown>;
  const ratingNum = Number.parseFloat(
    String(
      overviewObj.comment_rank_average ??
        overviewObj.localSiteScoreShow ??
        overviewObj.localSiteScore ??
        commentObj.comment_rank_average ??
        '0'
    )
  );
  const rawOverviewCount = Number(commentObj.comment_num || 0) ||
    Number(overviewObj.comment_num || 0) ||
    Number.parseInt(
      String(overviewObj.onlyCommentNumShow ?? '0').replace(/[^\d]/g, '') || '0',
      10
    );
  const reviewCount = Number.isFinite(rawOverviewCount) && rawOverviewCount > 0 ? rawOverviewCount : 0;

  const ARABIC_MONTHS = [
    'يناير',
    'فبراير',
    'مارس',
    'أبريل',
    'مايو',
    'يونيو',
    'يوليو',
    'أغسطس',
    'سبتمبر',
    'أكتوبر',
    'نوفمبر',
    'ديسمبر',
  ];

  const formatReviewDateAr = (rev: Record<string, unknown>): string | undefined => {
    const rawTime = typeof rev.comment_time === 'string' ? rev.comment_time.trim() : '';
    const m = rawTime.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) {
      const yr = m[1];
      const moIdx = Number.parseInt(m[2], 10) - 1;
      const day = Number.parseInt(m[3], 10);
      if (moIdx >= 0 && moIdx < 12 && day >= 1 && day <= 31) {
        return `${day} ${ARABIC_MONTHS[moIdx]} ${yr}`;
      }
    }
    const addSec = Number.parseInt(String(rev.add_time ?? ''), 10);
    if (Number.isFinite(addSec) && addSec > 1_000_000_000) {
      const dt = new Date(addSec * 1000);
      if (!Number.isNaN(dt.getTime())) {
        return `${dt.getUTCDate()} ${ARABIC_MONTHS[dt.getUTCMonth()]} ${dt.getUTCFullYear()}`;
      }
    }
    return undefined;
  };

  const photoReviews: LiveSheinPhotoReview[] = [];
  const seenReviewIds = new Set<string>();
  const seenPrimaryImgUrls = new Set<string>();
  const MAX_INITIAL_PHOTO_REVIEWS = 80;

  const ingestPhotoComments = (pool: unknown[]) => {
    for (let ci = 0; ci < pool.length && photoReviews.length < MAX_INITIAL_PHOTO_REVIEWS; ci++) {
      const entry = pool[ci];
      if (!entry || typeof entry !== 'object') continue;
      const rev = entry as Record<string, unknown>;
      const cleanImages = extractCleanReviewImages(rev);
      if (cleanImages.length === 0) continue;

      const revId =
        String(rev.comment_id ?? rev.id ?? '').trim() || `rev-${photoReviews.length}-${ci}`;
      const primaryImgKey = cleanImages[0].thumb.replace(/^https?:\/\/[^/]+/i, '');
      if (seenReviewIds.has(revId) || seenPrimaryImgUrls.has(primaryImgKey)) continue;
      seenReviewIds.add(revId);
      seenPrimaryImgUrls.add(primaryImgKey);

      const parsedStars = Number.parseInt(String(rev.comment_rank ?? rev.rank ?? rev.rating ?? '5'), 10);
      const stars = Number.isFinite(parsedStars)
        ? Math.max(1, Math.min(5, parsedStars))
        : 5;

      const dateLabel = formatReviewDateAr(rev);

      photoReviews.push({
        id: revId,
        rating: stars,
        images: cleanImages,
        ...(dateLabel ? { dateLabel } : {}),
      });
    }
  };

  // Merge any already-cached massive photo reviews immediately (0ms), plus immediate AR comments
  const cachedBigReviews = photoReviewsCache.get(cleanId);
  if (cachedBigReviews && Date.now() < cachedBigReviews.expiresAt) {
    for (const rv of cachedBigReviews.value.reviews) {
      if (!rv || !Array.isArray(rv.images) || rv.images.length === 0) continue;
      const pk = rv.images[0].thumb;
      if (seenReviewIds.has(rv.id) || seenPrimaryImgUrls.has(pk)) continue;
      seenReviewIds.add(rv.id);
      seenPrimaryImgUrls.add(pk);
      photoReviews.push(rv);
    }
  }

  const initialCommentsPool: unknown[] = [];
  if (Array.isArray(commentObj.product_comments)) {
    initialCommentsPool.push(...commentObj.product_comments);
  }
  if (Array.isArray(commentObj.store_product_comments)) {
    initialCommentsPool.push(...commentObj.store_product_comments);
  }
  ingestPhotoComments(initialCommentsPool);

  const isProductOffSale =
    rInfo.is_sold_out === 1 ||
    rInfo.is_sold_out === '1' ||
    rInfo.is_sold_out === true ||
    sProd.is_on_sale === 0 ||
    sProd.is_on_sale === '0' ||
    rProd.is_on_sale === 0 ||
    rProd.is_on_sale === '0' ||
    rProd.goods_num === 0 ||
    rProd.goods_num === '0' ||
    rInfo.saleState === 0;

  if (isProductOffSale) {
    for (const sz of sizes) {
      sz.stock = 0;
      sz.inStock = false;
    }
  }

  const totalStockCount = !isProductOffSale
    ? sizes.reduce((sum, sz) => sum + (sz.inStock && sz.stock > 0 ? sz.stock : 0), 0)
    : 0;
  const productInStock = !isProductOffSale && totalStockCount >= MIN_REQUIRED_STOCK;
  updateStockStatus(cleanId, productInStock, totalStockCount);

  // Track true highest variant/option price across sizes so price-asc sorting always uses full-product price
  let maxOptionPriceUsd = priceUsd > 0 ? priceUsd : 0;
  const inStockSizePrices = sizes
    .filter((sz) => sz.inStock && sz.priceUsd && sz.priceUsd > 0)
    .map((sz) => sz.priceUsd as number);
  const allSizePrices = sizes
    .filter((sz) => sz.priceUsd && sz.priceUsd > 0)
    .map((sz) => sz.priceUsd as number);
  const candidatePrices = inStockSizePrices.length > 0 ? inStockSizePrices : allSizePrices;
  for (const sp of candidatePrices) {
    if (sp > maxOptionPriceUsd) maxOptionPriceUsd = sp;
  }
  if (maxOptionPriceUsd > 0 && priceUsd > 0) {
    setCachedMaxSkuPrice(cleanId, Math.max(1, maxOptionPriceUsd / priceUsd), maxOptionPriceUsd);
    const existingIndexed = liveProductIndex.get(cleanId);
    if (existingIndexed) {
      existingIndexed.maxPriceUsd = maxOptionPriceUsd;
      existingIndexed.sortPriceUsd = maxOptionPriceUsd;
      if (maxOptionPriceUsd > priceUsd * 1.03) {
        existingIndexed.isMultiPrice = true;
      }
    }
  }

  const maxPriceIqd =
    maxOptionPriceUsd > priceUsd
      ? calculateIqdPrice(maxOptionPriceUsd, detailExtraRate)
      : priceIqd;

  const detail: LiveSheinProductDetail = {
    goodsId: cleanId,
    ...(spu ? { spu } : {}),
    sku,
    name,
    categoryName,
    ...(detailCatId ? { catId: detailCatId } : {}),
    ...(detailExtraRate > 0 ? { extraSurchargeRate: detailExtraRate } : {}),
    storeName,
    priceUsd: priceUsd > 0 ? priceUsd : 0,
    maxPriceUsd: maxOptionPriceUsd > 0 ? maxOptionPriceUsd : priceUsd > 0 ? priceUsd : 0,
    originalPriceUsd,
    priceIqd,
    maxPriceIqd,
    originalPriceIqd,
    discountPercent,
    rating: Number.isFinite(ratingNum) && ratingNum > 0 ? Math.min(5, ratingNum) : 0,
    reviewCount: Number.isFinite(reviewCount) && reviewCount > 0 ? reviewCount : 0,
    images,
    colors,
    sizes,
    attributes,
    photoReviews,
    inStock: productInStock,
    stockCount: totalStockCount,
  };

  setBoundedCacheEntry(detailCache, cleanId, detail, CACHE_TTL_MS, MAX_DETAIL_CACHE);

  return detail;
}

const REVIEW_ARABIC_MONTHS = [
  'يناير',
  'فبراير',
  'مارس',
  'أبريل',
  'مايو',
  'يونيو',
  'يوليو',
  'أغسطس',
  'سبتمبر',
  'أكتوبر',
  'نوفمبر',
  'ديسمبر',
];

function formatExternalReviewDateAr(rev: Record<string, unknown>): string | undefined {
  const rawTime = typeof rev.comment_time === 'string' ? rev.comment_time.trim() : '';
  const m = rawTime.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    const yr = m[1];
    const moIdx = Number.parseInt(m[2], 10) - 1;
    const day = Number.parseInt(m[3], 10);
    if (moIdx >= 0 && moIdx < 12 && day >= 1 && day <= 31) {
      return `${day} ${REVIEW_ARABIC_MONTHS[moIdx]} ${yr}`;
    }
  }
  const addSec = Number.parseInt(String(rev.add_time ?? ''), 10);
  if (Number.isFinite(addSec) && addSec > 1_000_000_000) {
    const dt = new Date(addSec * 1000);
    if (!Number.isNaN(dt.getTime())) {
      return `${dt.getUTCDate()} ${REVIEW_ARABIC_MONTHS[dt.getUTCMonth()]} ${dt.getUTCFullYear()}`;
    }
  }
  return undefined;
}

function extractCleanReviewImages(
  rev: Record<string, unknown>
): { thumb: string; full: string }[] {
  const candidateArrays = [
    rev.comment_image,
    rev.comment_image_list,
    rev.comment_images,
    rev.member_image_list,
    rev.comment_pic_list,
    rev.pic_list,
    rev.pic_urls,
    rev.images,
  ];
  const rawImages: unknown[] = [];
  for (const arr of candidateArrays) {
    if (Array.isArray(arr) && arr.length > 0) {
      rawImages.push(...arr);
    }
  }
  if (rawImages.length === 0) return [];

  const cleanImages: { thumb: string; full: string }[] = [];
  const seenLocal = new Set<string>();
  for (const imgEntry of rawImages) {
    let thumbUrl = '';
    let fullUrl = '';
    if (typeof imgEntry === 'string') {
      thumbUrl = sanitizeSheinReviewImageUrl(imgEntry);
      fullUrl = thumbUrl;
    } else if (imgEntry && typeof imgEntry === 'object') {
      const im = imgEntry as Record<string, unknown>;
      thumbUrl = sanitizeSheinReviewImageUrl(
        im.member_image_middle ||
          im.member_image_original ||
          im.member_image_small ||
          im.member_image_thumb ||
          im.pic_url ||
          im.middle_url ||
          im.thumb_url ||
          im.small_url ||
          im.image_url ||
          im.img_url ||
          im.url ||
          im.src
      );
      fullUrl =
        sanitizeSheinReviewImageUrl(
          im.member_image_original ||
            im.origin_image ||
            im.origin_url ||
            im.big_url ||
            im.member_image_middle ||
            im.pic_url ||
            im.image_url ||
            im.img_url ||
            im.url
        ) || thumbUrl;
    }
    if (!thumbUrl) continue;
    const dedupeKey = thumbUrl.replace(/^https?:\/\/[^/]+/i, '');
    if (seenLocal.has(dedupeKey)) continue;
    seenLocal.add(dedupeKey);
    cleanImages.push({ thumb: thumbUrl, full: fullUrl });
    if (cleanImages.length >= 6) break;
  }
  return cleanImages;
}

/**
 * Dedicated cached photo-review aggregator using a tiered, WAF-safe strategy:
 * - Discovers the real product SPU dynamically when missing.
 * - Queries proven high-yield global storefronts (ca, cl, pe, br, au, za, ph, th, us, jp, kr, tr, ar, uk)
 *   plus dedicated is_picture=1 review endpoint (with goods_spu/spu and SPU-only fallback).
 * - Never poisons long-term cache with empty results caused by timeouts or transient errors.
 */
export async function fetchSheinProductPhotoReviews(
  goodsId: string,
  extraSiblingIds?: string[]
): Promise<{
  reviews: LiveSheinPhotoReview[];
  totalPhotos: number;
  confirmedEmpty?: boolean;
  transientError?: boolean;
}> {
  const cleanId = goodsId.trim();
  if (!/^\d{4,20}$/.test(cleanId)) {
    return { reviews: [], totalPhotos: 0, confirmedEmpty: true };
  }

  const cached = photoReviewsCache.get(cleanId);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.value;
  }

  const existingInflight = inflightPhotoReviewRequests.get(cleanId);
  if (existingInflight) {
    return existingInflight;
  }

  const task = (async (): Promise<{
    reviews: LiveSheinPhotoReview[];
    totalPhotos: number;
    confirmedEmpty?: boolean;
    transientError?: boolean;
  }> => {
    const REVIEW_REQ_TIMEOUT_MS = 6000;
    const MAX_PHOTO_REVIEWS = 80;
    let session: SheinSession;
    try {
      session = await getSheinKuwaitSession();
    } catch {
      return { reviews: [], totalPhotos: 0, transientError: true };
    }

    const collected: LiveSheinPhotoReview[] = [];
    const seenReviewIds = new Set<string>();
    const seenImgSignatures = new Set<string>();
    let transientErrors = 0;
    let successfulResponses = 0;
    let discoveredSpu = String(detailCache.get(cleanId)?.value?.spu || '').trim();

    const recordSpuFromComments = (pool: unknown[]) => {
      if (discoveredSpu) return;
      for (const entry of pool) {
        if (!entry || typeof entry !== 'object') continue;
        const candidate = String((entry as Record<string, unknown>).spu ?? '').trim();
        if (candidate && /^[A-Za-z0-9_-]{4,40}$/.test(candidate)) {
          discoveredSpu = candidate;
          return;
        }
      }
    };

    const ingestPool = (pool: unknown[]) => {
      recordSpuFromComments(pool);
      for (let ci = 0; ci < pool.length && collected.length < MAX_PHOTO_REVIEWS; ci++) {
        const entry = pool[ci];
        if (!entry || typeof entry !== 'object') continue;
        const rev = entry as Record<string, unknown>;
        const cleanImages = extractCleanReviewImages(rev);
        if (cleanImages.length === 0) continue;

        const revId =
          String(rev.comment_id ?? rev.id ?? '').trim() || `rev-${collected.length}-${ci}`;
        const sig = cleanImages[0].thumb.replace(/^https?:\/\/[^/]+/i, '');
        if (seenReviewIds.has(revId) || seenImgSignatures.has(sig)) continue;
        seenReviewIds.add(revId);
        seenImgSignatures.add(sig);

        const parsedStars = Number.parseInt(
          String(rev.comment_rank ?? rev.rank ?? rev.rating ?? '5'),
          10
        );
        const stars = Number.isFinite(parsedStars)
          ? Math.max(1, Math.min(5, parsedStars))
          : 5;
        const dateLabel = formatExternalReviewDateAr(rev);

        collected.push({
          id: revId,
          rating: stars,
          images: cleanImages,
          ...(dateLabel ? { dateLabel } : {}),
        });
      }
    };

    const fetchWithOneRetry = async (
      url: string,
      referer: string,
      timeoutMs = REVIEW_REQ_TIMEOUT_MS
    ): Promise<Record<string, unknown> | null> => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const ctrl = new AbortController();
        const tmr = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const res = await fetch(url, {
            method: 'GET',
            headers: {
              'User-Agent': MOBILE_UA,
              Accept: 'application/json, text/plain, */*',
              'x-requested-with': 'XMLHttpRequest',
              Referer: referer,
              Cookie: session.cookieHeader,
            },
            signal: ctrl.signal,
          });
          if (res.status === 403 || res.status === 429) {
            transientErrors++;
            if (res.status === 403 || res.status === 429) markSheinWafBlock(res.status);
            return null;
          }
          if (!res.ok) {
            if (attempt === 0) continue;
            transientErrors++;
            return null;
          }
          const rawText = await res.text();
          const trimmed = rawText.trim();
          if (!trimmed || trimmed.startsWith('<')) {
            transientErrors++;
            return null;
          }
          const json = JSON.parse(trimmed) as Record<string, unknown>;
          return json;
        } catch {
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 180));
            continue;
          }
          transientErrors++;
          return null;
        } finally {
          clearTimeout(tmr);
        }
      }
      return null;
    };

    const extractCommentArrays = (json: Record<string, unknown>): unknown[] => {
      const info = (json.info || {}) as Record<string, unknown>;
      const combined: unknown[] = [];
      for (const key of ['comment_info', 'comments', 'product_comments', 'store_product_comments']) {
        const arr = info[key];
        if (Array.isArray(arr)) combined.push(...arr);
      }
      const cObj = (info.comment || {}) as Record<string, unknown>;
      for (const key of ['comment_info', 'comments', 'product_comments', 'store_product_comments']) {
        const arr = cObj[key];
        if (Array.isArray(arr)) combined.push(...arr);
      }
      return combined;
    };

    const fetchDedicatedPhotoComments = async (
      targetGid: string,
      targetSpu: string,
      site: string,
      lang: string,
      page = 1
    ): Promise<unknown[]> => {
      const spuPart = targetSpu
        ? `&goods_spu=${encodeURIComponent(targetSpu)}&spu=${encodeURIComponent(targetSpu)}`
        : '';
      const gidPart = targetGid ? `&goods_id=${encodeURIComponent(targetGid)}` : '';
      if (!gidPart && !spuPart) return [];
      const url = `https://m.shein.com/${site}/bff-api/product/get_goods_review_detail?_ver=1.1.8&_lang=${lang}${gidPart}${spuPart}&page=${page}&limit=20&is_picture=1&sort=time`;
      const ref = targetGid
        ? `https://m.shein.com/${site}/product-p-${targetGid}.html`
        : `https://m.shein.com/${site}/`;
      const json = await fetchWithOneRetry(url, ref, REVIEW_REQ_TIMEOUT_MS);
      if (!json) return [];
      const code = String(json.code ?? '');
      // code 836000 is a soft endpoint gate — treat as non-fatal empty rather than poisoning global WAF cooldown
      if (code === '0') {
        successfulResponses++;
        return extractCommentArrays(json);
      }
      if (code === '836000' || code === '200301' || code === '836100') {
        return [];
      }
      return extractCommentArrays(json);
    };

    const fetchLocaleComments = async (
      targetGid: string,
      site: string,
      lang: string
    ): Promise<unknown[]> => {
      const url = `https://m.shein.com/${site}/bff-api/product/get_goods_detail_realtime_data?_ver=1.1.8&_lang=${lang}&goods_id=${encodeURIComponent(targetGid)}`;
      const json = await fetchWithOneRetry(
        url,
        `https://m.shein.com/${site}/product-p-${targetGid}.html`,
        REVIEW_REQ_TIMEOUT_MS
      );
      if (!json) return [];
      const code = String(json.code ?? '');
      if (code === '0') {
        successfulResponses++;
        const info = (json.info || {}) as Record<string, unknown>;
        const prodInfo = (info.productInfo || {}) as Record<string, unknown>;
        const cObj = (info.comment || {}) as Record<string, unknown>;
        if (!discoveredSpu && typeof prodInfo.goods_spu === 'string' && prodInfo.goods_spu.trim()) {
          discoveredSpu = prodInfo.goods_spu.trim();
        }
        const combined: unknown[] = [];
        if (Array.isArray(cObj.product_comments)) combined.push(...cObj.product_comments);
        if (Array.isArray(cObj.store_product_comments)) combined.push(...cObj.store_product_comments);
        recordSpuFromComments(combined);
        return combined;
      }
      return [];
    };

    // Seed with any already-parsed reviews from detailCache
    const cachedDet = detailCache.get(cleanId)?.value;
    if (cachedDet && Array.isArray(cachedDet.photoReviews)) {
      for (const rv of cachedDet.photoReviews) {
        if (!rv || !Array.isArray(rv.images) || rv.images.length === 0) continue;
        const sig = rv.images[0].thumb.replace(/^https?:\/\/[^/]+/i, '');
        if (seenReviewIds.has(rv.id) || seenImgSignatures.has(sig)) continue;
        seenReviewIds.add(rv.id);
        seenImgSignatures.add(sig);
        collected.push(rv);
      }
    }

    // Collect sibling color IDs from parameter or detailCache
    const siblingSet = new Set<string>();
    const addSibs = (arr?: string[]) => {
      if (!Array.isArray(arr)) return;
      for (const rawId of arr) {
        const sid = String(rawId || '').trim();
        if (/^\d{4,20}$/.test(sid) && sid !== cleanId) {
          siblingSet.add(sid);
        }
      }
    };
    addSibs(extraSiblingIds);
    if (cachedDet && Array.isArray(cachedDet.colors)) {
      addSibs(cachedDet.colors.map((c) => c.goodsId));
    }
    const siblingIds = Array.from(siblingSet).slice(0, 8);

    // Tier 1: Proven live, photo-rich global storefronts (avoids blocked European/regional bursts)
    const primaryLocales: [string, string][] = [
      ['ar', 'ar'],
      ['us', 'en'],
      ['ca', 'en'],
      ['br', 'pt-br'],
      ['cl', 'es'],
      ['pe', 'es'],
      ['au', 'en'],
      ['za', 'en'],
    ];
    const wave1Results = await Promise.allSettled([
      ...primaryLocales.map(([site, lang]) => fetchLocaleComments(cleanId, site, lang)),
      fetchDedicatedPhotoComments(cleanId, discoveredSpu, 'ar', 'ar', 1),
      fetchDedicatedPhotoComments(cleanId, discoveredSpu, 'us', 'en', 1),
    ]);
    for (const r of wave1Results) {
      if (r.status === 'fulfilled' && r.value.length > 0) {
        ingestPool(r.value);
      }
    }

    // Tier 2: Secondary global sites + SPU-only is_picture=1 fallback if still below target volume
    if (collected.length < 18) {
      const secondaryLocales: [string, string][] = [
        ['ph', 'en'],
        ['th', 'th'],
        ['jp', 'ja'],
        ['kr', 'ko'],
        ['tr', 'tr'],
        ['uk', 'en'],
      ];
      const wave2Tasks: Promise<unknown[]>[] = secondaryLocales.map(([site, lang]) =>
        fetchLocaleComments(cleanId, site, lang)
      );
      if (discoveredSpu) {
        wave2Tasks.push(fetchDedicatedPhotoComments('', discoveredSpu, 'ar', 'ar', 1));
        wave2Tasks.push(fetchDedicatedPhotoComments('', discoveredSpu, 'us', 'en', 1));
      }
      const wave2Results = await Promise.allSettled(wave2Tasks);
      for (const r of wave2Results) {
        if (r.status === 'fulfilled' && r.value.length > 0) {
          ingestPool(r.value);
        }
      }
    }

    // Tier 3: Sibling color variants on highest-yield storefronts (only when needed, calm batch)
    if (siblingIds.length > 0 && collected.length < 24) {
      const sibTopLocales: [string, string][] =
        collected.length === 0
          ? [
              ['ca', 'en'],
              ['br', 'pt-br'],
              ['cl', 'es'],
              ['us', 'en'],
              ['ar', 'ar'],
            ]
          : [
              ['ca', 'en'],
              ['br', 'pt-br'],
              ['us', 'en'],
            ];
      const sibTargets = siblingIds.slice(0, collected.length === 0 ? 6 : 4);
      const wave3Tasks: Promise<unknown[]>[] = [];
      for (const sid of sibTargets) {
        for (const [site, lang] of sibTopLocales) {
          wave3Tasks.push(fetchLocaleComments(sid, site, lang));
        }
      }
      const wave3Results = await Promise.allSettled(wave3Tasks);
      for (const r of wave3Results) {
        if (r.status === 'fulfilled' && r.value.length > 0) {
          ingestPool(r.value);
        }
        if (collected.length >= MAX_PHOTO_REVIEWS) break;
      }
    }

    // Prioritize reviews with more photos so the richest visual cards appear first
    collected.sort((a, b) => b.images.length - a.images.length);

    const totalPhotos = collected.reduce((sum, rv) => sum + rv.images.length, 0);
    const hasTransient = collected.length === 0 && (transientErrors > 0 || successfulResponses === 0);
    const confirmedEmpty = collected.length === 0 && !hasTransient && successfulResponses > 0;
    const payload = {
      reviews: collected,
      totalPhotos,
      ...(confirmedEmpty ? { confirmedEmpty: true } : {}),
      ...(hasTransient ? { transientError: true } : {}),
    };

    // Long-cache ONLY populated results (20 min). Never cache transient empty failures.
    // Genuinely empty confirmed results get a brief 90s cache so new items recover quickly.
    if (collected.length > 0) {
      setBoundedCacheEntry(
        photoReviewsCache,
        cleanId,
        payload,
        PHOTO_REVIEWS_CACHE_TTL_MS,
        MAX_PHOTO_REVIEWS_CACHE
      );
    } else if (confirmedEmpty) {
      setBoundedCacheEntry(photoReviewsCache, cleanId, payload, 90 * 1000, MAX_PHOTO_REVIEWS_CACHE);
    }

    // Also refresh cached detail entry in RAM so future opens get all photos instantly
    const currentDet = detailCache.get(cleanId);
    if (currentDet) {
      if (discoveredSpu && !currentDet.value.spu) {
        currentDet.value.spu = discoveredSpu;
      }
      if (collected.length > (currentDet.value.photoReviews?.length || 0)) {
        currentDet.value.photoReviews = collected;
      }
    }

    return payload;
  })().finally(() => {
    inflightPhotoReviewRequests.delete(cleanId);
  });

  inflightPhotoReviewRequests.set(cleanId, task);
  return task;
}

const SEARCH_CACHE_TTL_MS = 12 * 60 * 1000; // 12 min live search cache
const MAX_SEARCH_CACHE_ENTRIES = 160;

export type SearchQueryType = 'url' | 'sku_or_id' | 'text';

export interface SearchLiveResult {
  items: LiveSheinCatalogItem[];
  suggestions: string[];
  hasMore: boolean;
  queryType: SearchQueryType;
  exactMatched?: boolean;
  resolvedGoodsId?: string;
  cooldown?: boolean;
}

const searchLiveCache = new Map<
  string,
  { expiresAt: number; data: SearchLiveResult }
>();

function getSearchCacheEntry(key: string): SearchLiveResult | null {
  const hit = searchLiveCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    searchLiveCache.delete(key);
    return null;
  }
  return hit.data;
}

function setSearchCacheEntry(key: string, data: SearchLiveResult) {
  if (searchLiveCache.size >= MAX_SEARCH_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of searchLiveCache.entries()) {
      if (v.expiresAt <= now) searchLiveCache.delete(k);
    }
    while (searchLiveCache.size >= MAX_SEARCH_CACHE_ENTRIES) {
      const oldest = searchLiveCache.keys().next().value;
      if (!oldest) break;
      searchLiveCache.delete(oldest);
    }
  }
  searchLiveCache.set(key, { expiresAt: Date.now() + SEARCH_CACHE_TTL_MS, data });
}

export function normalizeArabicSearchText(raw: string): string {
  return String(raw || '')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // remove diacritics & tatweel
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSafeSheinSearchHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (!lower || lower.includes(':')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(lower)) return false;
  return (
    lower === 'shein.com' ||
    lower.endsWith('.shein.com') ||
    lower === 'shein.top' ||
    lower.endsWith('.shein.top')
  );
}

function extractGoodsIdFromSheinText(text: string): string {
  const patterns = [
    /-p-(\d{5,20})(?:\.html|\b)/i,
    /goods-p-(\d{5,20})(?:\.html|\b)/i,
    /[?&](?:goods_id|goodsId|productId|product)=(\d{5,20})\b/i,
    /\/p\/(\d{5,20})\b/i,
    /"goods_id"\s*:\s*"?(\d{5,20})"?/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m?.[1]) return m[1];
  }
  return '';
}

export function parseSearchQuery(rawQuery: string): {
  type: SearchQueryType;
  cleaned: string;
  normalized: string;
  goodsId?: string;
  skuCode?: string;
  url?: string;
} {
  const trimmed = String(rawQuery || '').trim();
  const urlMatch = trimmed.match(/https?:\/\/[^\s<>"']+/i);
  if (urlMatch && /shein/i.test(urlMatch[0])) {
    const rawUrl = urlMatch[0].replace(/[.,،;!?)]+$/, '');
    try {
      const parsed = new URL(rawUrl);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && isSafeSheinSearchHost(parsed.hostname)) {
        const gid = extractGoodsIdFromSheinText(rawUrl);
        return {
          type: 'url',
          cleaned: rawUrl,
          normalized: rawUrl.toLowerCase(),
          goodsId: gid || undefined,
          url: rawUrl,
        };
      }
    } catch {
      // fall through
    }
  }

  // Inline goods_id reference even without http:// prefix (e.g., product-p-12345678.html)
  const inlineGid = extractGoodsIdFromSheinText(trimmed);
  if (inlineGid && /shein|-p-|goods_id/i.test(trimmed)) {
    return {
      type: 'url',
      cleaned: trimmed,
      normalized: inlineGid,
      goodsId: inlineGid,
    };
  }

  const compactCode = trimmed.replace(/\s+/g, '');
  if (/^\d{6,20}$/.test(compactCode)) {
    return {
      type: 'sku_or_id',
      cleaned: compactCode,
      normalized: compactCode,
      goodsId: compactCode,
    };
  }

  // Alphanumeric SHEIN SKUs: sw..., sz..., sg..., sa..., sb..., se..., sh..., ss..., sm..., sc..., sd..., sl..., sp..., sr..., st..., I...
  if (
    /^(?:s[a-z]\d{6,}[a-z0-9]*|i[a-z0-9]{9,}|[a-z]{1,4}\d{7,}[a-z0-9]*)$/i.test(compactCode)
  ) {
    return {
      type: 'sku_or_id',
      cleaned: compactCode,
      normalized: compactCode.toLowerCase(),
      skuCode: compactCode,
    };
  }

  const cleaned = trimmed.replace(/\s+/g, ' ').trim();
  return {
    type: 'text',
    cleaned,
    normalized: normalizeArabicSearchText(cleaned).toLowerCase(),
  };
}

async function resolveGoodsIdFromShortSheinUrl(rawUrl: string): Promise<string> {
  try {
    let current = new URL(rawUrl);
    for (let hop = 0; hop < 4; hop++) {
      if (!isSafeSheinSearchHost(current.hostname)) return '';
      const gid = extractGoodsIdFromSheinText(current.toString());
      if (gid) return gid;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      let res: globalThis.Response;
      try {
        res = await fetch(current.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'User-Agent':
              'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          },
        });
      } finally {
        clearTimeout(timer);
      }
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        const nextUrl = new URL(loc, current);
        if (!isSafeSheinSearchHost(nextUrl.hostname)) return '';
        current = nextUrl;
        continue;
      }
      const body = (await res.text()).slice(0, 60000);
      return extractGoodsIdFromSheinText(body);
    }
  } catch {
    return '';
  }
  return '';
}

function buildDirectItemFromDetail(detail: LiveSheinProductDetail): LiveSheinCatalogItem | null {
  if (!detail || !detail.goodsId || !detail.images?.[0] || !(detail.priceUsd > 0)) return null;
  const priceIqd = detail.priceIqd || undefined;
  return {
    goodsId: detail.goodsId,
    sku: detail.sku,
    name: detail.name,
    categoryName: detail.categoryName,
    subBrand: detail.storeName && detail.storeName !== 'VNDR' ? detail.storeName : undefined,
    image: detail.images[0],
    hoverImage: detail.images[1] || null,
    priceUsd: detail.priceUsd,
    originalPriceUsd: detail.originalPriceUsd,
    priceIqd,
    discountPercent: detail.discountPercent,
    rating: detail.rating,
    reviewCount: detail.reviewCount,
    inStock: detail.inStock,
    stockCount: detail.stockCount,
  };
}

function scoreExactSearchRelevance(
  item: LiveSheinCatalogItem,
  parsed: ReturnType<typeof parseSearchQuery>
): number {
  const nameNorm = normalizeArabicSearchText(item.name || '').toLowerCase();
  const brandNorm = normalizeArabicSearchText(item.subBrand || '').toLowerCase();
  const skuLow = String(item.sku || '').toLowerCase();
  const gid = String(item.goodsId || '');
  let score = 0;

  if (parsed.goodsId && gid === parsed.goodsId) score += 10000;
  if (parsed.skuCode) {
    const codeLow = parsed.skuCode.toLowerCase();
    if (skuLow === codeLow) score += 9000;
    else if (skuLow.includes(codeLow) || codeLow.includes(skuLow)) score += 4500;
    if (nameNorm.includes(codeLow)) score += 2000;
  }
  if (parsed.normalized) {
    if (brandNorm && brandNorm === parsed.normalized) score += 3000;
    else if (brandNorm && brandNorm.includes(parsed.normalized)) score += 1500;
    if (nameNorm.includes(parsed.normalized)) score += 1200;
    const toks = parsed.normalized.split(/\s+/).filter((t) => t.length >= 2);
    for (const tk of toks) {
      if (nameNorm.includes(tk) || brandNorm.includes(tk)) score += 180;
    }
  }
  return score;
}

export async function searchSheinLive(
  rawQuery: string,
  rawSort?: string,
  rawPage?: number,
  options?: { limit?: number; skipSuggestions?: boolean }
): Promise<SearchLiveResult> {
  const query = rawQuery.trim();
  if (!query) return { items: [], suggestions: [], hasMore: false, queryType: 'text' };

  const parsed = parseSearchQuery(query);
  const sortMode = normalizeCatalogSortMode(rawSort);
  const page =
    Number.isFinite(Number(rawPage)) && Number(rawPage) >= 1
      ? Math.min(500, Math.floor(Number(rawPage)))
      : 1;
  const itemLimit =
    options?.limit && Number.isFinite(options.limit)
      ? Math.max(12, Math.min(72, Math.floor(options.limit)))
      : 72;
  const skipSuggestions = Boolean(options?.skipSuggestions) || page > 1 || parsed.type !== 'text';
  const searchCacheKey = `${parsed.type}::${parsed.normalized}::${sortMode}::p${page}::l${itemLimit}::s${skipSuggestions ? 0 : 1}`;
  const cachedSearch = getSearchCacheEntry(searchCacheKey);
  if (cachedSearch) {
    return {
      ...cachedSearch,
      items: applySyncedStockToItems(cachedSearch.items),
    };
  }

  markCatalogClientActivity();

  // 1. Direct SHEIN product URL lookup (resolves short links safely too)
  if (parsed.type === 'url' && page === 1) {
    let targetId = parsed.goodsId || '';
    if (!targetId && parsed.url) {
      targetId = await resolveGoodsIdFromShortSheinUrl(parsed.url);
    }
    if (targetId) {
      try {
        const detail = await fetchSheinProductDetail(targetId, true, true);
        const directItem = buildDirectItemFromDetail(detail);
        if (directItem) {
          indexProducts([directItem]);
          const out: SearchLiveResult = {
            items: [directItem],
            suggestions: [],
            hasMore: false,
            queryType: 'url',
            exactMatched: true,
            resolvedGoodsId: targetId,
          };
          setSearchCacheEntry(searchCacheKey, out);
          return out;
        }
      } catch {
        // fall through cleanly to empty transparent response
      }
    }
    return {
      items: [],
      suggestions: [],
      hasMore: false,
      queryType: 'url',
      exactMatched: false,
      resolvedGoodsId: targetId || undefined,
    };
  }

  // 2. Direct SKU or numeric goods_id lookup (bypasses any category filter)
  if (parsed.type === 'sku_or_id' && page === 1) {
    const codeTarget = parsed.skuCode || parsed.goodsId || parsed.cleaned;
    const directCandidates: LiveSheinCatalogItem[] = [];
    const seenIds = new Set<string>();
    const pushDirect = (it: LiveSheinCatalogItem | null | undefined) => {
      if (!it || !it.goodsId || seenIds.has(it.goodsId)) return;
      seenIds.add(it.goodsId);
      directCandidates.push(it);
    };

    const [detailRes, kwRes] = await Promise.allSettled([
      parsed.goodsId ? fetchSheinProductDetail(parsed.goodsId, true, true) : Promise.resolve(null),
      !isSheinCooldownActive()
        ? fetchRawKeywordProducts(codeTarget, 1, 'default', 24, true)
        : Promise.resolve({ rawProducts: [] as Record<string, unknown>[], totalEstimate: 0 }),
    ]);

    if (detailRes.status === 'fulfilled' && detailRes.value) {
      pushDirect(buildDirectItemFromDetail(detailRes.value));
    }
    if (kwRes.status === 'fulfilled' && kwRes.value.rawProducts.length > 0) {
      const normalizedKw = await normalizeRawCatalogItemsWithRealPrices(kwRes.value.rawProducts.slice(0, 24));
      for (const it of normalizedKw) pushDirect(it);
    }

    // Also check indexed products for exact SKU or goods_id match in case of temporary cooldown
    const codeLow = codeTarget.toLowerCase();
    for (const it of liveProductIndex.values()) {
      if (it.goodsId === codeTarget || String(it.sku || '').toLowerCase() === codeLow) {
        pushDirect(it);
      }
    }

    if (directCandidates.length > 0) {
      indexProducts(directCandidates);
      const rankedDirect = directCandidates
        .map((it) => ({ it, s: scoreExactSearchRelevance(it, parsed) }))
        .sort((a, b) => b.s - a.s)
        .map((x) => x.it);
      const verified = await verifyItemsLiveStockFast(rankedDirect, 900, 12);
      const exactHit = verified.some(
        (it) =>
          (parsed.goodsId && it.goodsId === parsed.goodsId) ||
          (parsed.skuCode && String(it.sku || '').toLowerCase() === parsed.skuCode.toLowerCase())
      );
      const out: SearchLiveResult = {
        items: verified,
        suggestions: [],
        hasMore: false,
        queryType: 'sku_or_id',
        exactMatched: exactHit,
        resolvedGoodsId: verified[0]?.goodsId,
      };
      setSearchCacheEntry(searchCacheKey, out);
      return out;
    }

    const cooldownNow = isSheinCooldownActive();
    return {
      items: [],
      suggestions: [],
      hasMore: false,
      queryType: 'sku_or_id',
      exactMatched: false,
      cooldown: cooldownNow || undefined,
    };
  }

  // 3. Live Arabic / English text search directly against SHEIN Kuwait
  const sheinSearchKeyword = parsed.cleaned;
  let suggestions: string[] = [];

  if (!isSheinCooldownActive()) {
    try {
      const session = await getSheinUaeSession();
      const headers = buildApiHeaders(session);
      const sheinSort = mapSortModeToSheinParam(sortMode);
      const apiLimit = Math.min(80, Math.max(itemLimit + 8, 48));

      const fetchKw = async (kw: string, retry = true) => {
        const res = await fetchWithTimeout(
          `https://m.shein.com/ar/bff-api/product/get_products_by_keywords?_ver=1.1.8&_lang=ar&keywords=${encodeURIComponent(kw)}&page=${page}&limit=${apiLimit}&sort=${sheinSort}`,
          { method: 'GET', headers }
        );
        if ((res.status === 429 || res.status === 502 || res.status === 503) && retry) {
          await new Promise((r) => setTimeout(r, 450));
          return fetchKw(kw, false);
        }
        return parseJsonResponseSafely<{
          code?: string;
          info?: {
            action?: string;
            products?: Record<string, unknown>[];
            cate_ids?: unknown[];
            request_ext?: {
              ner?: string;
              query_type?: string;
              relevanceLayerDetail?: string;
            };
          };
        }>(await res.text(), res.status);
      };

      const isSheinUnrelatedFallback = (
        info: {
          cate_ids?: unknown[];
          request_ext?: { ner?: string; query_type?: string; relevanceLayerDetail?: string };
        } | undefined,
        items: LiveSheinCatalogItem[],
        normQuery: string
      ): boolean => {
        const ext = info?.request_ext;
        if (!ext || !ext.relevanceLayerDetail) return false;
        const nerStr = String(ext.ner || '').trim();
        const nerParts = nerStr
          ? nerStr.split('~').map((p) => p.trim()).filter(Boolean)
          : [];
        const hasSemanticTag = nerParts.some((part) => {
          const idx = part.lastIndexOf('_');
          const tag = idx >= 0 ? part.slice(idx + 1).trim().toLowerCase() : '';
          return Boolean(tag) && tag !== 'misc' && tag !== 'o';
        });
        if (hasSemanticTag) return false;

        // Parse relevance layers 1, 2, 3 from format "0:0>@03@<1:1435>@03@<2:891>@03@<3:3119>..."
        const layerCounts: Record<string, number> = {};
        for (const chunk of String(ext.relevanceLayerDetail).split('>@03@<')) {
          const [k, v] = chunk.split(':');
          if (k && v) layerCounts[k.trim()] = Number(v) || 0;
        }
        const highRelHits = (layerCounts['1'] || 0) + (layerCounts['2'] || 0) + (layerCounts['3'] || 0);
        const cateCount = Array.isArray(info?.cate_ids) ? info.cate_ids.length : 0;
        if (highRelHits >= 10 || cateCount > 2) return false;

        // Confirm none of the returned items actually contain any normalized query token
        const tokens = normQuery.split(/\s+/).filter((t) => t.length >= 3);
        if (tokens.length === 0) return false;
        const anyTextMatch = items.some((it) => {
          const hay = normalizeArabicSearchText(
            `${it.name || ''} ${it.subBrand || ''} ${it.sku || ''} ${it.goodsId || ''}`
          ).toLowerCase();
          return tokens.some((tok) => hay.includes(tok));
        });
        return !anyTextMatch;
      };

      const [kwSearchResult, sugResult] = await Promise.allSettled([
        fetchKw(sheinSearchKeyword),
        !skipSuggestions
          ? fetch(
              `https://m.shein.com/ar/bff-api/product/search/v3/get_keywords?_ver=1.1.8&_lang=ar&keywords=${encodeURIComponent(sheinSearchKeyword)}`,
              { method: 'GET', headers }
            )
              .then(async (r) => {
                if (!r.ok) return { info: { keywords: [] } };
                const t = await r.text();
                return t && !t.trim().startsWith('<')
                  ? (JSON.parse(t) as { info?: { keywords?: { keyword?: string; text?: string }[] } })
                  : { info: { keywords: [] } };
              })
              .catch(() => ({ info: { keywords: [] } }))
          : Promise.resolve({ info: { keywords: [] } }),
      ]);

      if (sugResult.status === 'fulfilled') {
        const kwList = Array.isArray(sugResult.value.info?.keywords)
          ? sugResult.value.info.keywords
          : [];
        suggestions = kwList
          .map((k) => String(k.keyword ?? k.text ?? '').trim())
          .filter(Boolean)
          .slice(0, 8);
      }

      if (kwSearchResult.status === 'fulfilled') {
        let activeInfo = kwSearchResult.value.info;
        let rawProducts = Array.isArray(activeInfo?.products) ? activeInfo.products : [];

        // If SHEIN returns a brand/store redirect with 0 inline products (e.g. "romwe"), query products directly
        if (rawProducts.length === 0 && activeInfo?.action === 'redirect') {
          const retryRedirect = await fetchKw(`${sheinSearchKeyword} fashion`, false).catch(() => null);
          if (retryRedirect && Array.isArray(retryRedirect.info?.products) && retryRedirect.info.products.length > 0) {
            activeInfo = retryRedirect.info;
            rawProducts = retryRedirect.info.products;
          }
        }

        // If Arabic query with hamza/ta-marbuta yielded 0 hits on page 1, try normalized form once
        const normAr = normalizeArabicSearchText(sheinSearchKeyword);
        if (rawProducts.length === 0 && page === 1 && normAr && normAr !== sheinSearchKeyword) {
          const retryNorm = await fetchKw(normAr, false).catch(() => null);
          if (retryNorm && Array.isArray(retryNorm.info?.products)) {
            activeInfo = retryNorm.info;
            rawProducts = retryNorm.info.products;
          }
        }

        if (rawProducts.length > 0) {
          const pickedRaw = selectRawProductsForSort(rawProducts, sortMode, itemLimit);
          const liveItems = await normalizeRawCatalogItemsWithRealPrices(pickedRaw);
          if (liveItems.length > 0) {
            if (isSheinUnrelatedFallback(activeInfo, liveItems, parsed.normalized)) {
              const emptyOut: SearchLiveResult = {
                items: [],
                suggestions,
                hasMore: false,
                queryType: 'text',
                exactMatched: false,
              };
              setSearchCacheEntry(searchCacheKey, emptyOut);
              return emptyOut;
            }
            indexProducts(liveItems);
            const verifiedLive = await verifyItemsLiveStockFast(liveItems, 650, 16);
            scheduleBackgroundStockVerification(verifiedLive, 16, 32);
            let sortedLive: LiveSheinCatalogItem[];
            if (sortMode === 'default' || sortMode === 'smart') {
              // Promote exact name / brand / SKU matches to the top while preserving SHEIN relevance order
              sortedLive = verifiedLive
                .map((it, idx) => ({
                  it,
                  idx,
                  boost: scoreExactSearchRelevance(it, parsed),
                }))
                .sort((a, b) => {
                  const aExact = a.boost >= 1200 ? 1 : 0;
                  const bExact = b.boost >= 1200 ? 1 : 0;
                  if (aExact !== bExact) return bExact - aExact;
                  if (a.boost !== b.boost && (aExact || bExact)) return b.boost - a.boost;
                  return a.idx - b.idx;
                })
                .map((e) => e.it);
            } else {
              sortedLive = sortCatalogItems(verifiedLive, sortMode);
            }
            const out: SearchLiveResult = {
              items: sortedLive,
              suggestions,
              hasMore: rawProducts.length >= 10 && page < 500,
              queryType: 'text',
            };
            setSearchCacheEntry(searchCacheKey, out);
            return out;
          }
        }
        // SHEIN genuinely returned 0 results for this query — be transparent and do NOT inject random items
        return {
          items: [],
          suggestions,
          hasMore: false,
          queryType: 'text',
        };
      }
    } catch {
      // Fall through cleanly only when upstream failed (cooldown/network)
    }
  }

  // Strictly matching local fallback ONLY during upstream cooldown / network failure (never random items)
  const cooldownNow = isSheinCooldownActive();
  const normTokens = parsed.normalized
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  if (normTokens.length === 0) {
    return { items: [], suggestions, hasMore: false, queryType: 'text', cooldown: cooldownNow || undefined };
  }

  const scored: { item: LiveSheinCatalogItem; score: number }[] = [];
  for (const item of liveProductIndex.values()) {
    const haystack = normalizeArabicSearchText(
      `${item.name} ${item.categoryName} ${item.subBrand || ''} ${item.sku} ${item.goodsId}`
    ).toLowerCase();
    const matchedAll = normTokens.every((tk) => haystack.includes(tk));
    if (!matchedAll) continue;
    let score = 0;
    if (haystack.includes(parsed.normalized)) score += 20;
    if ((item.subBrand || '').toLowerCase() === parsed.normalized) score += 30;
    score += normTokens.length * 4;
    scored.push({ item, score });
  }

  scored.sort((a, b) => b.score - a.score);
  const start = (page - 1) * itemLimit;
  const pageSlice = scored.slice(start, start + itemLimit).map((e) => e.item);
  return {
    items: sortCatalogItems(applySyncedStockToItems(pageSlice), sortMode),
    suggestions,
    hasMore: start + itemLimit < scored.length,
    queryType: 'text',
    cooldown: cooldownNow || undefined,
  };
}

function applyLiveStockToDetail(
  detail: LiveSheinProductDetail,
  live: LiveRealtimeStockResult
): LiveSheinProductDetail {
  if (live.stockKnown === false && !live.confirmedOutOfStock) {
    return detail;
  }
  const liveById = new Map<string, LiveRealtimeStockResult['sizes'][number]>();
  const liveByName = new Map<string, LiveRealtimeStockResult['sizes'][number]>();
  const liveBySku = new Map<string, LiveRealtimeStockResult['sizes'][number]>();
  for (const lsz of live.sizes) {
    if (lsz.id) liveById.set(lsz.id, lsz);
    if (lsz.name) liveByName.set(lsz.name.trim().toLowerCase(), lsz);
    if (lsz.skuCode && isRealSheinSkuCode(lsz.skuCode)) liveBySku.set(lsz.skuCode, lsz);
  }

  const liveHasAnyOption =
    live.confirmedOutOfStock === true
      ? false
      : typeof live.variantAvailable === 'boolean'
        ? live.variantAvailable
        : live.inStock || live.sizes.some((sz) => sz.inStock && sz.stock > 0);

  const updatedSizes = detail.sizes.map((sz) => {
    if (!liveHasAnyOption && live.confirmedOutOfStock === true) {
      return { ...sz, stock: 0, inStock: false };
    }
    const matched =
      (sz.id && liveById.get(sz.id)) ||
      (sz.skuCode && isRealSheinSkuCode(sz.skuCode) && liveBySku.get(sz.skuCode)) ||
      (sz.name && liveByName.get(sz.name.trim().toLowerCase())) ||
      (sz.name && live.sizes.find((lsz) => normalizeSizeToken(lsz.name) === normalizeSizeToken(sz.name))) ||
      (detail.sizes.length === 1 && live.sizes.length === 1 ? live.sizes[0] : undefined);
    if (matched) {
      if (matched.stockKnown === false) {
        return {
          ...sz,
          skuCode: matched.skuCode || sz.skuCode,
        };
      }
      return {
        ...sz,
        skuCode: matched.skuCode || sz.skuCode,
        stock: matched.stock,
        inStock: matched.inStock,
      };
    }
    // Graceful fallback: do NOT mark an unmatched size option as 0 if the product has options in stock
    return sz;
  });

  const resolvedStockCount = liveHasAnyOption
    ? updatedSizes.reduce((sum, sz) => sum + (sz.inStock && sz.stock > 0 ? sz.stock : 0), 0)
    : 0;
  const resolvedVariantInStock =
    liveHasAnyOption &&
    (resolvedStockCount > 0 || updatedSizes.some((sz) => sz.inStock && sz.stock > 0));

  return {
    ...detail,
    sizes: updatedSizes,
    inStock: resolvedVariantInStock,
    stockCount: resolvedStockCount > 0 ? resolvedStockCount : live.stockCount,
  };
}

export async function fetchLiveRealtimeStock(
  goodsId: string,
  timeoutMs = 4500,
  forceFresh = false
): Promise<LiveRealtimeStockResult | null> {
  const cleanId = String(goodsId || '').trim();
  if (!/^\d{4,20}$/.test(cleanId)) return null;

  if (!forceFresh) {
    const cachedStock = realtimeStockCache.get(cleanId);
    if (cachedStock) {
      if (Date.now() < cachedStock.expiresAt) {
        return cachedStock.value;
      }
      realtimeStockCache.delete(cleanId);
    }
  }

  const existingInflight = inflightStockRequests.get(cleanId);
  if (existingInflight) {
    return existingInflight;
  }

  const task = (async (): Promise<LiveRealtimeStockResult | null> => {
    try {
      const canTryAr = Date.now() >= arDetailWafBlockedUntil;
      let arHeaders: Record<string, string> | undefined;
      if (canTryAr) {
        try {
          const session = await getSheinDetailSession(false);
          arHeaders = buildApiHeaders(session);
        } catch {
          arHeaders = undefined;
        }
      }

      const hinted = productDetailSiteHint.get(cleanId);
      const orderedSites: string[] = [];
      if (hinted && (hinted !== 'ar' || canTryAr)) orderedSites.push(hinted);
      if (canTryAr && !orderedSites.includes('ar')) orderedSites.push('ar');
      for (const s of ['roe', 'ch', 'us', 'uk', 'tr']) {
        if (!orderedSites.includes(s)) orderedSites.push(s);
      }

      let json: Record<string, unknown> | null = null;
      let arNotFound = false;
      for (const site of orderedSites) {
        if (site === 'ar' && !arHeaders) continue;
        let resp = await fetchSheinDetailEndpointJson(
          site,
          'get_goods_detail_realtime_data',
          cleanId,
          site === 'ar' ? arHeaders : undefined,
          Math.min(timeoutMs, 4200)
        );
        if (
          site === 'ar' &&
          !(resp.json.code === '0' && resp.json.info && typeof resp.json.info === 'object') &&
          String(resp.json.code ?? '') !== '200301' &&
          !resp.wafBlocked &&
          Date.now() >= arDetailWafBlockedUntil
        ) {
          try {
            detailSession = null;
            const freshSession = await getSheinDetailSession(true);
            arHeaders = buildApiHeaders(freshSession);
            resp = await fetchSheinDetailEndpointJson(
              'ar',
              'get_goods_detail_realtime_data',
              cleanId,
              arHeaders,
              Math.min(timeoutMs, 4200)
            );
          } catch {
            // fall through to regional fallbacks
          }
        }
        if (site === 'ar' && String(resp.json.code ?? '') === '200301') {
          arNotFound = true;
        }
        if (resp.json.code === '0' && resp.json.info && typeof resp.json.info === 'object') {
          json = resp.json;
          if (site === 'ar' || arNotFound) {
            rememberProductSiteHint(cleanId, site);
          }
          break;
        }
      }

      if (!json || !json.info || typeof json.info !== 'object') {
        return null;
      }
      const rInfo = json.info as Record<string, unknown>;

      const rProd = (rInfo.productInfo || {}) as Record<string, unknown>;
      const rSaleAttr = (rInfo.saleAttr || {}) as Record<string, unknown>;
      const rMulti = (rSaleAttr.multiLevelSaleAttribute || {}) as Record<string, unknown>;
      const skuList =
        Array.isArray(rMulti.sku_list) && rMulti.sku_list.length > 0
          ? rMulti.sku_list
          : Array.isArray(rSaleAttr.sku_list)
            ? rSaleAttr.sku_list
            : [];
      const skcSaleAttrs = Array.isArray(rMulti.skc_sale_attr)
        ? rMulti.skc_sale_attr
        : Array.isArray(rSaleAttr.skc_sale_attr)
          ? rSaleAttr.skc_sale_attr
          : [];
      const basePriceInfo = (rInfo.priceInfo || {}) as Record<string, unknown>;
      const baseSaleUsd = parseUsdValue(basePriceInfo.salePrice);

      // Opportunistically learn multi-SKU max price ratio from the same response without duplicate API calls
      if (skuList.length > 1) {
        let minSkuUsd = Number.POSITIVE_INFINITY;
        let maxSkuUsd = 0;
        for (const skuItem of skuList) {
          if (!skuItem || typeof skuItem !== 'object') continue;
          const pObj = ((skuItem as Record<string, unknown>).priceInfo || {}) as Record<string, unknown>;
          const uUsd = parseUsdValue(pObj.salePrice);
          if (uUsd > 0) {
            if (uUsd < minSkuUsd) minSkuUsd = uUsd;
            if (uUsd > maxSkuUsd) maxSkuUsd = uUsd;
          }
        }
        const effMin = Number.isFinite(minSkuUsd) && minSkuUsd > 0 ? minSkuUsd : baseSaleUsd;
        if (effMin > 0 && maxSkuUsd > effMin * 1.03) {
          setCachedMaxSkuPrice(cleanId, Math.min(25, Math.round((maxSkuUsd / effMin) * 1000) / 1000));
        }
      }

      const explicitSoldOutFlag =
        rInfo.is_sold_out === 1 ||
        rInfo.is_sold_out === '1' ||
        rInfo.is_sold_out === true ||
        rProd.is_on_sale === 0 ||
        rProd.is_on_sale === '0' ||
        rInfo.saleState === 0;

      const attrNameById = new Map<string, string>();
      const sizeOrder: Array<{ id: string; name: string }> = [];
      for (const attrGroup of skcSaleAttrs) {
        if (!attrGroup || typeof attrGroup !== 'object') continue;
        const valueList = Array.isArray((attrGroup as Record<string, unknown>).attr_value_list)
          ? ((attrGroup as Record<string, unknown>).attr_value_list as unknown[])
          : [];
        for (const val of valueList) {
          if (!val || typeof val !== 'object') continue;
          const v = val as Record<string, unknown>;
          const valId = String(v.attr_value_id ?? '').trim();
          const valName = String(v.attr_value_name ?? v.attr_value_name_en ?? '').trim();
          if (valId && valName) attrNameById.set(valId, valName);
          if (valName) sizeOrder.push({ id: valId || valName, name: valName });
        }
      }

      const skuByKey = new Map<
        string,
        { id: string; name: string; skuCode: string; stock: number; stockKnown: boolean }
      >();
      let unnamedStockSum = 0;
      let parsedUnnamedCount = 0;
      let anyExplicitNumericStock = false;
      let anyPositiveSkuStock = false;

      for (const entry of skuList) {
        if (!entry || typeof entry !== 'object') continue;
        const item = entry as Record<string, unknown>;
        const skuCode = String(item.sku_code ?? '').trim();
        const rawSt = item.stock;
        const hasRawSt = rawSt !== undefined && rawSt !== null && String(rawSt).trim() !== '';
        const parsedSt = hasRawSt ? Number.parseInt(String(rawSt), 10) : NaN;
        const hasValidSt = Number.isFinite(parsedSt) && parsedSt >= 0;
        if (hasValidSt) {
          anyExplicitNumericStock = true;
          if (parsedSt > 0) anyPositiveSkuStock = true;
        }
        const safeStock = explicitSoldOutFlag ? 0 : hasValidSt ? parsedSt : 10;
        const stockKnownForEntry = explicitSoldOutFlag || hasValidSt;

        const attrs = Array.isArray(item.sku_sale_attr) ? item.sku_sale_attr : [];
        let matchedAttr = false;
        for (const rawAttr of attrs) {
          if (!rawAttr || typeof rawAttr !== 'object') continue;
          const a = rawAttr as Record<string, unknown>;
          const valId = String(a.attr_value_id ?? '').trim();
          const valName =
            String(a.attr_value_name ?? a.attr_value_name_en ?? '').trim() ||
            (valId ? attrNameById.get(valId) || '' : '');
          if (!valId && !valName) continue;
          matchedAttr = true;
          const record = {
            id: valId || valName,
            name: valName || valId,
            skuCode,
            stock: safeStock,
            stockKnown: stockKnownForEntry,
          };
          if (valId) {
            const existing = skuByKey.get(valId);
            if (!existing || safeStock > existing.stock) skuByKey.set(valId, record);
          }
          if (valName) {
            const nameKey = valName.trim().toLowerCase();
            const existingName = skuByKey.get(nameKey);
            if (!existingName || safeStock > existingName.stock) skuByKey.set(nameKey, record);
          }
        }
        if (!matchedAttr) {
          unnamedStockSum += safeStock;
          parsedUnnamedCount++;
        }
      }

      const goodsNumZero = rProd.goods_num === 0 || rProd.goods_num === '0';
      const offSale = explicitSoldOutFlag || (goodsNumZero && !anyPositiveSkuStock && anyExplicitNumericStock);

      const sizes: LiveRealtimeStockResult['sizes'] = [];
      const added = new Set<string>();
      for (const s of sizeOrder) {
        if (added.has(s.id)) continue;
        added.add(s.id);
        const sLower = s.name.trim().toLowerCase();
        const sNorm = normalizeSizeToken(s.name);
        const skuInfo =
          skuByKey.get(s.id) ||
          skuByKey.get(sLower) ||
          Array.from(skuByKey.values()).find(
            (v) =>
              v.name.trim().toLowerCase() === sLower ||
              (sNorm && normalizeSizeToken(v.name) === sNorm)
          );
        const stockKnownForSize = offSale
          ? true
          : skuInfo
            ? skuInfo.stockKnown
            : anyExplicitNumericStock;
        const stock = offSale
          ? 0
          : skuInfo
            ? skuInfo.stock
            : skuList.length > 0 && anyExplicitNumericStock
              ? 0
              : 10;
        sizes.push({
          id: s.id,
          name: s.name,
          skuCode: skuInfo?.skuCode || '',
          stock,
          inStock: !offSale && (stock > 0 || !stockKnownForSize),
          stockKnown: stockKnownForSize,
        });
      }

      if (sizes.length === 0 && skuByKey.size > 0) {
        const seenRecords = new Set<string>();
        for (const info of skuByKey.values()) {
          const uniq = `${info.skuCode}::${info.name}`;
          if (seenRecords.has(uniq)) continue;
          seenRecords.add(uniq);
          const stock = offSale ? 0 : info.stock;
          sizes.push({
            id: info.id,
            name: info.name,
            skuCode: info.skuCode,
            stock,
            inStock: !offSale && (stock > 0 || !info.stockKnown),
            stockKnown: offSale || info.stockKnown,
          });
        }
      }

      let rawGoodsNumKnown = false;
      if (sizes.length === 0) {
        let singleStock = 20;
        let singleKnown = false;
        if (offSale) {
          singleStock = 0;
          singleKnown = true;
        } else if (parsedUnnamedCount > 0 && anyExplicitNumericStock) {
          singleStock = unnamedStockSum;
          singleKnown = true;
        } else {
          const rawGoodsNum = Number.parseInt(String(rProd.goods_num ?? ''), 10);
          if (Number.isFinite(rawGoodsNum) && rawGoodsNum >= 0) {
            singleStock = rawGoodsNum;
            singleKnown = true;
            rawGoodsNumKnown = true;
          }
        }
        sizes.push({
          id: 'one-size',
          name: 'مقاس واحد',
          skuCode: String(rProd.goods_sn ?? '').trim(),
          stock: singleStock,
          inStock: !offSale && (singleStock > 0 || !singleKnown),
          stockKnown: singleKnown,
        });
      }

      const overallStockKnown =
        offSale ||
        rawGoodsNumKnown ||
        anyExplicitNumericStock ||
        sizes.some((sz) => sz.stockKnown === true);

      const rawStockCount = offSale
        ? 0
        : sizes.reduce((sum, sz) => sum + (sz.inStock && sz.stock > 0 ? sz.stock : 0), 0);
      const confirmedOutOfStock =
        offSale ||
        (overallStockKnown &&
          sizes.length > 0 &&
          sizes.every((sz) => sz.stockKnown !== false && (!sz.inStock || sz.stock <= 0)));
      const variantAvailable = confirmedOutOfStock
        ? false
        : !overallStockKnown || sizes.some((sz) => sz.inStock && (sz.stock > 0 || sz.stockKnown === false));
      const inStock = confirmedOutOfStock
        ? false
        : !overallStockKnown || rawStockCount >= MIN_REQUIRED_STOCK;
      const stockCount = confirmedOutOfStock ? 0 : overallStockKnown ? rawStockCount : Math.max(20, rawStockCount);

      const result: LiveRealtimeStockResult = {
        goodsId: cleanId,
        inStock,
        variantAvailable,
        stockCount,
        stockKnown: overallStockKnown,
        confirmedOutOfStock,
        sizes,
        checkedAt: Date.now(),
      };

      setBoundedCacheEntry(
        realtimeStockCache,
        cleanId,
        result,
        REALTIME_STOCK_CACHE_TTL_MS,
        MAX_REALTIME_STOCK_CACHE
      );
      setBoundedCacheEntry(
        browseStockCache,
        cleanId,
        result,
        CHECK_STOCK_BROWSE_TTL_MS,
        MAX_REALTIME_STOCK_CACHE
      );
      if (lastSavedRealtimeStock.size >= MAX_REALTIME_STOCK_CACHE && !lastSavedRealtimeStock.has(cleanId)) {
        const oldestKey = lastSavedRealtimeStock.keys().next().value;
        if (oldestKey) lastSavedRealtimeStock.delete(oldestKey);
      }
      lastSavedRealtimeStock.set(cleanId, result);
      updateStockStatus(cleanId, inStock, stockCount);
      scheduleStockCachePersist();
      const cachedDetail = detailCache.get(cleanId);
      if (cachedDetail) {
        cachedDetail.value = applyLiveStockToDetail(cachedDetail.value, result);
      }
      return result;
    } catch (err) {
      const errName = err instanceof Error ? err.name : '';
      const errMsg = err instanceof Error ? err.message : String(err);
      const isAbort = errName === 'AbortError' || /abort|timed out/i.test(errMsg);
      if (!isAbort) {
        console.info(`[stock] fetchLiveRealtimeStock skipped goodsId=${cleanId}: ${errMsg}`);
      }
      return null;
    }
  })();

  inflightStockRequests.set(cleanId, task);
  try {
    return await task;
  } finally {
    if (inflightStockRequests.get(cleanId) === task) {
      inflightStockRequests.delete(cleanId);
    }
  }
}

export async function syncBatchLiveStock(
  rawGoodsIds: string[],
  forceFresh = false
): Promise<Record<string, LiveRealtimeStockResult>> {
  markCatalogClientActivity();
  const uniqueIds = Array.from(
    new Set(
      (Array.isArray(rawGoodsIds) ? rawGoodsIds : [])
        .map((id) => String(id || '').trim())
        .filter((id) => /^\d{4,20}$/.test(id))
    )
  ).slice(0, 24);

  const out: Record<string, LiveRealtimeStockResult> = {};
  const toFetch: string[] = [];
  const now = Date.now();
  for (const gid of uniqueIds) {
    if (!forceFresh) {
      const cached = browseStockCache.get(gid) || realtimeStockCache.get(gid);
      if (cached && now < cached.expiresAt) {
        out[gid] = cached.value;
        continue;
      }
    }
    toFetch.push(gid);
  }

  if (toFetch.length === 0 || isSheinCooldownActive()) {
    return out;
  }
  // Ensure SHEIN session is ready once before launching concurrent batch fetches
  await getSheinUaeSession(false).catch(() => null);
  for (let i = 0; i < toFetch.length; i += 3) {
    if (isSheinCooldownActive()) break;
    const chunk = toFetch.slice(i, i + 3);
    const settled = await Promise.allSettled(
      chunk.map((gid) => fetchLiveRealtimeStock(gid, 6500, forceFresh))
    );
    for (let j = 0; j < chunk.length; j++) {
      const r = settled[j];
      if (r.status === 'fulfilled' && r.value) {
        out[chunk[j]] = r.value;
      }
    }
    if (i + 3 < toFetch.length) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return out;
}

function getLastSavedStockSnapshot(goodsId: string): LiveRealtimeStockResult | null {
  const fromBrowse = browseStockCache.get(goodsId);
  if (fromBrowse?.value) return fromBrowse.value;
  const fromSaved = lastSavedRealtimeStock.get(goodsId);
  if (fromSaved) return fromSaved;
  const fromRealtime = realtimeStockCache.get(goodsId);
  if (fromRealtime?.value) return fromRealtime.value;
  const fromDetail = detailCache.get(goodsId)?.value;
  if (fromDetail && Array.isArray(fromDetail.sizes) && fromDetail.sizes.length > 0) {
    const detCount = fromDetail.sizes.reduce((s, sz) => s + (sz.inStock && sz.stock > 0 ? sz.stock : 0), 0);
    return {
      goodsId,
      inStock: detCount >= MIN_REQUIRED_STOCK,
      variantAvailable: detCount > 0,
      stockCount: detCount,
      sizes: fromDetail.sizes.map((sz) => ({
        id: sz.id,
        name: sz.name,
        skuCode: sz.skuCode,
        stock: sz.stock,
        inStock: sz.inStock,
      })),
      checkedAt: Date.now(),
    };
  }
  const syncEntry = stockSyncMap.get(goodsId);
  if (syncEntry) {
    const cnt = typeof syncEntry.stockCount === 'number' ? syncEntry.stockCount : syncEntry.inStock ? 20 : 0;
    return {
      goodsId,
      inStock: syncEntry.inStock,
      variantAvailable: cnt > 0,
      stockCount: cnt,
      sizes: [],
      checkedAt: syncEntry.checkedAt,
    };
  }
  return null;
}

function buildColorStocksMap(
  candidateIds: string[],
  primary?: LiveRealtimeStockResult | null
): Record<string, { inStock: boolean; stockCount: number }> {
  const colorStocks: Record<string, { inStock: boolean; stockCount: number }> = {};
  if (primary) {
    const hasOpt =
      typeof primary.variantAvailable === 'boolean'
        ? primary.variantAvailable
        : primary.sizes.some((s) => s.inStock && s.stock > 0) || primary.stockCount > 0;
    colorStocks[primary.goodsId] = { inStock: hasOpt, stockCount: primary.stockCount };
  }
  for (const cid of candidateIds) {
    if (!/^\d{4,20}$/.test(cid) || colorStocks[cid]) continue;
    const snap = getLastSavedStockSnapshot(cid);
    if (snap) {
      const hasOpt =
        typeof snap.variantAvailable === 'boolean'
          ? snap.variantAvailable
          : snap.sizes.length > 0
            ? snap.sizes.some((s) => s.inStock && s.stock > 0)
            : snap.stockCount > 0;
      colorStocks[cid] = { inStock: hasOpt, stockCount: snap.stockCount };
    }
  }
  return colorStocks;
}

export async function checkProductStockRealtime(opts: {
  goodsId: string;
  forceRefresh?: boolean;
  colorGoodsIds?: string[];
}): Promise<{
  ok: boolean;
  fromCache: boolean;
  staleFallback: boolean;
  stock: LiveRealtimeStockResult | null;
  colorStocks: Record<string, { inStock: boolean; stockCount: number }>;
}> {
  markCatalogClientActivity();
  const cleanId = String(opts.goodsId || '').trim();
  const forceRefresh = opts.forceRefresh === true;
  if (!/^\d{4,20}$/.test(cleanId)) {
    return { ok: false, fromCache: false, staleFallback: false, stock: null, colorStocks: {} };
  }

  const cachedDetail = detailCache.get(cleanId)?.value;
  const siblingIds = Array.from(
    new Set(
      [
        ...(Array.isArray(opts.colorGoodsIds) ? opts.colorGoodsIds : []),
        ...(cachedDetail && Array.isArray(cachedDetail.colors)
          ? cachedDetail.colors.map((c) => c.goodsId)
          : []),
      ]
        .map((id) => String(id || '').trim())
        .filter((id) => /^\d{4,20}$/.test(id) && id !== cleanId)
    )
  ).slice(0, 6);

  if (!forceRefresh) {
    const cachedBrowse = browseStockCache.get(cleanId);
    if (cachedBrowse && Date.now() < cachedBrowse.expiresAt) {
      return {
        ok: true,
        fromCache: true,
        staleFallback: false,
        stock: cachedBrowse.value,
        colorStocks: buildColorStocksMap(siblingIds, cachedBrowse.value),
      };
    }
  }

  if (isSheinCooldownActive()) {
    if (!forceRefresh) {
      const fallback = getLastSavedStockSnapshot(cleanId);
      if (fallback) {
        return {
          ok: true,
          fromCache: true,
          staleFallback: true,
          stock: fallback,
          colorStocks: buildColorStocksMap(siblingIds, fallback),
        };
      }
    }
    return { ok: false, fromCache: false, staleFallback: false, stock: null, colorStocks: {} };
  }

  const now = Date.now();
  const uncachedSiblings = siblingIds
    .filter((sid) => {
      const b = browseStockCache.get(sid);
      return !b || now >= b.expiresAt;
    })
    .slice(0, forceRefresh ? 0 : 4);

  const primaryPromise = fetchLiveRealtimeStock(cleanId, CHECK_STOCK_TIMEOUT_MS, forceRefresh);
  const siblingsPromise =
    uncachedSiblings.length > 0
      ? Promise.allSettled(
          uncachedSiblings.map((sid) => fetchLiveRealtimeStock(sid, CHECK_STOCK_TIMEOUT_MS, false))
        )
      : Promise.resolve([]);

  const live = await Promise.race([
    primaryPromise,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), CHECK_STOCK_TIMEOUT_MS)),
  ]);

  if (uncachedSiblings.length > 0) {
    await Promise.race([
      siblingsPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 650)),
    ]);
  }

  if (live) {
    return {
      ok: true,
      fromCache: false,
      staleFallback: false,
      stock: live,
      colorStocks: buildColorStocksMap(siblingIds, live),
    };
  }

  if (!forceRefresh) {
    const fallback = getLastSavedStockSnapshot(cleanId);
    if (fallback) {
      return {
        ok: true,
        fromCache: true,
        staleFallback: true,
        stock: fallback,
        colorStocks: buildColorStocksMap(siblingIds, fallback),
      };
    }
  }

  return {
    ok: false,
    fromCache: false,
    staleFallback: false,
    stock: null,
    colorStocks: buildColorStocksMap(siblingIds, null),
  };
}

export interface CheckCartStockInputItem {
  goodsId: string;
  skuCode?: string;
  size?: string;
  colorName?: string;
  name?: string;
  quantity: number;
}

export interface CheckCartStockItemResult {
  goodsId: string;
  skuCode: string;
  size: string;
  colorName: string;
  name: string;
  requestedQty: number;
  variantTotalQty: number;
  availableStock: number;
  inStock: boolean;
  insufficient: boolean;
  confirmedOutOfStock: boolean;
  confirmedInsufficient: boolean;
  stockKnown?: boolean;
  ok: boolean;
  checked: boolean;
}

function isGenericOneSizeToken(raw: string): boolean {
  const norm = normalizeSizeToken(raw);
  return (
    !norm ||
    norm === 'مقاسواحد' ||
    norm === 'حجمواحد' ||
    norm === 'onesize' ||
    norm === 'freesize' ||
    norm === 'os'
  );
}

function matchStockSizeEntry(
  sizes: LiveRealtimeStockResult['sizes'],
  skuCode: string,
  sizeName: string,
  colorName?: string
): LiveRealtimeStockResult['sizes'][number] | null {
  if (!Array.isArray(sizes) || sizes.length === 0) return null;
  const cleanSku = String(skuCode || '').trim();
  const cleanSize = String(sizeName || '').trim().toLowerCase();
  const cleanNorm = normalizeSizeToken(sizeName);
  const cleanColor = String(colorName || '').trim().toLowerCase();
  const cleanColorNorm = normalizeSizeToken(colorName || '');

  if (cleanSku && isRealSheinSkuCode(cleanSku)) {
    const bySku = sizes.find((s) => String(s.skuCode || '').trim() === cleanSku);
    if (bySku) return bySku;
  }
  if (cleanSize) {
    const byExactName = sizes.find((s) => String(s.name || '').trim().toLowerCase() === cleanSize);
    if (byExactName) return byExactName;
  }
  if (cleanNorm) {
    const byNormName = sizes.find((s) => normalizeSizeToken(s.name || '') === cleanNorm);
    if (byNormName) return byNormName;
  }
  // When SHEIN puts color/spec options inside `sizes` while cart saved `size: "مقاس واحد"` + `colorName`
  if (cleanColor && cleanColor !== 'كما في الصورة' && cleanColor !== 'default' && isGenericOneSizeToken(sizeName)) {
    const byColorExact = sizes.find((s) => String(s.name || '').trim().toLowerCase() === cleanColor);
    if (byColorExact) return byColorExact;
    if (cleanColorNorm) {
      const byColorNorm = sizes.find((s) => normalizeSizeToken(s.name || '') === cleanColorNorm);
      if (byColorNorm) return byColorNorm;
    }
  }
  if (sizes.length === 1) return sizes[0];
  return null;
}

export async function checkCartStockBatch(
  rawItems: CheckCartStockInputItem[],
  forceRefresh = true
): Promise<{
  ok: boolean;
  allAvailable: boolean;
  fromCache: boolean;
  verificationFailed: boolean;
  items: CheckCartStockItemResult[];
  stockByGoodsId: Record<string, LiveRealtimeStockResult>;
}> {
  markCatalogClientActivity();
  const normalized = (Array.isArray(rawItems) ? rawItems : [])
    .slice(0, 40)
    .map((it) => ({
      goodsId: String(it.goodsId || '').trim(),
      skuCode: String(it.skuCode || '').trim().slice(0, 40),
      size: String(it.size || '').trim().slice(0, 60),
      colorName: String(it.colorName || '').trim().slice(0, 60),
      name: String(it.name || '').trim().slice(0, 120),
      quantity: Math.max(1, Math.min(99, Math.trunc(Number(it.quantity) || 1))),
    }))
    .filter((it) => /^\d{4,20}$/.test(it.goodsId));

  if (normalized.length === 0) {
    return {
      ok: true,
      allAvailable: true,
      fromCache: false,
      verificationFailed: false,
      items: [],
      stockByGoodsId: {},
    };
  }

  const uniqueGoodsIds = Array.from(new Set(normalized.map((it) => it.goodsId)));
  const stockByGoodsId: Record<string, LiveRealtimeStockResult> = {};
  let usedCacheOnly = true;

  // Strict Graceful Fallback: if SHEIN WAF cooldown is active, do NOT mark cart items out-of-stock or block checkout
  if (forceRefresh && isSheinCooldownActive()) {
    console.info('[checkCartStockBatch] SHEIN cooldown active — graceful fallback allowing checkout', {
      goodsIds: uniqueGoodsIds,
    });
    return {
      ok: true,
      allAvailable: true,
      fromCache: false,
      verificationFailed: true,
      items: normalized.map((it) => ({
        goodsId: it.goodsId,
        skuCode: it.skuCode,
        size: it.size,
        colorName: it.colorName,
        name: it.name,
        requestedQty: it.quantity,
        variantTotalQty: it.quantity,
        availableStock: 99,
        inStock: true,
        insufficient: false,
        confirmedOutOfStock: false,
        confirmedInsufficient: false,
        stockKnown: false,
        ok: true,
        checked: false,
      })),
      stockByGoodsId,
    };
  }

  const deadline = Date.now() + CHECK_STOCK_TIMEOUT_MS;
  for (let i = 0; i < uniqueGoodsIds.length; i += 6) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < 350) {
      console.info('[checkCartStockBatch] Timeout budget exhausted before finishing all goodsIds');
      break;
    }
    const chunk = uniqueGoodsIds.slice(i, i + 6);
    const perTimeout = Math.min(CHECK_STOCK_TIMEOUT_MS, Math.max(1000, remainingMs));
    const settled = await Promise.race([
      Promise.allSettled(
        chunk.map(async (gid) => {
          if (!forceRefresh) {
            const cachedB = browseStockCache.get(gid);
            if (cachedB && Date.now() < cachedB.expiresAt) {
              return cachedB.value;
            }
          }
          usedCacheOnly = false;
          const res = await fetchLiveRealtimeStock(gid, perTimeout, forceRefresh);
          if (res) return res;
          if (!forceRefresh) return getLastSavedStockSnapshot(gid);
          return null;
        })
      ),
      new Promise<PromiseSettledResult<LiveRealtimeStockResult | null>[]>((resolve) =>
        setTimeout(() => resolve([]), remainingMs)
      ),
    ]);
    for (let j = 0; j < chunk.length; j++) {
      const r = settled[j];
      if (r && r.status === 'fulfilled' && r.value) {
        stockByGoodsId[chunk[j]] = r.value;
      }
    }
  }

  // Sum quantities if duplicate variants share the same goodsId + matched skuCode/size/color
  const variantTotals = new Map<string, number>();
  const resolvedKeys = normalized.map((it) => {
    const live = stockByGoodsId[it.goodsId];
    const matched = live
      ? matchStockSizeEntry(live.sizes, it.skuCode, it.size, it.colorName)
      : null;
    const vKey = matched
      ? `${it.goodsId}::${matched.skuCode || matched.id || normalizeSizeToken(matched.name)}`
      : `${it.goodsId}::${it.skuCode || normalizeSizeToken(it.size) || normalizeSizeToken(it.colorName) || 'one'}`;
    variantTotals.set(vKey, (variantTotals.get(vKey) || 0) + it.quantity);
    return { item: it, live, matched, vKey };
  });

  let allAvailable = true;
  let verificationFailed = false;

  const itemResults: CheckCartStockItemResult[] = resolvedKeys.map(
    ({ item, live, matched }) => {
      const variantTotalQty = variantTotals.get(
        matched
          ? `${item.goodsId}::${matched.skuCode || matched.id || normalizeSizeToken(matched.name)}`
          : `${item.goodsId}::${item.skuCode || normalizeSizeToken(item.size) || normalizeSizeToken(item.colorName) || 'one'}`
      ) || item.quantity;

      // Graceful Fallback #1: network failure / timeout / unparseable stock response
      if (!live || live.stockKnown === false) {
        verificationFailed = true;
        console.info('[checkCartStockBatch] Live stock unavailable/unknown — graceful fallback allowing item', {
          goodsId: item.goodsId,
          size: item.size,
          colorName: item.colorName,
          hasLive: Boolean(live),
        });
        return {
          goodsId: item.goodsId,
          skuCode: item.skuCode,
          size: item.size,
          colorName: item.colorName,
          name: item.name,
          requestedQty: item.quantity,
          variantTotalQty,
          availableStock: 99,
          inStock: true,
          insufficient: false,
          confirmedOutOfStock: false,
          confirmedInsufficient: false,
          stockKnown: false,
          ok: true,
          checked: false,
        };
      }

      const hasAnyOption =
        live.confirmedOutOfStock === true
          ? false
          : typeof live.variantAvailable === 'boolean'
            ? live.variantAvailable
            : live.inStock || live.sizes.some((s) => s.inStock && s.stock > 0);

      // Graceful Fallback #2: product has live options in stock, but exact variant SKU/size did not match
      // (e.g. legacy cart items or goods_sn instead of sku_code). Never falsely mark as 0 stock!
      if (hasAnyOption && !matched && live.sizes.length > 0) {
        verificationFailed = true;
        console.info('[checkCartStockBatch] Variant mismatch fallback — treating as available', {
          goodsId: item.goodsId,
          skuCode: item.skuCode,
          size: item.size,
          colorName: item.colorName,
          liveOptions: live.sizes.slice(0, 6).map((s) => `${s.name}:${s.skuCode}:${s.stock}`),
        });
        return {
          goodsId: item.goodsId,
          skuCode: item.skuCode,
          size: item.size,
          colorName: item.colorName,
          name: item.name,
          requestedQty: item.quantity,
          variantTotalQty,
          availableStock: 99,
          inStock: true,
          insufficient: false,
          confirmedOutOfStock: false,
          confirmedInsufficient: false,
          stockKnown: false,
          ok: true,
          checked: false,
        };
      }

      // If matched variant itself lacked a numeric stock field, treat cleanly as available
      if (matched && matched.stockKnown === false) {
        verificationFailed = true;
        return {
          goodsId: item.goodsId,
          skuCode: matched.skuCode || item.skuCode,
          size: matched.name || item.size,
          colorName: item.colorName,
          name: item.name,
          requestedQty: item.quantity,
          variantTotalQty,
          availableStock: 99,
          inStock: true,
          insufficient: false,
          confirmedOutOfStock: false,
          confirmedInsufficient: false,
          stockKnown: false,
          ok: true,
          checked: false,
        };
      }

      const availStock = !hasAnyOption
        ? 0
        : matched
          ? matched.inStock
            ? Math.max(0, matched.stock)
            : 0
          : Math.max(0, live.stockCount);
      const confirmedOutOfStock = !hasAnyOption || availStock <= 0;
      const confirmedInsufficient = !confirmedOutOfStock && variantTotalQty > availStock;
      const itemOk = !confirmedOutOfStock && !confirmedInsufficient;
      if (!itemOk) allAvailable = false;

      return {
        goodsId: item.goodsId,
        skuCode: (matched && matched.skuCode) || item.skuCode,
        size: (matched && matched.name) || item.size,
        colorName: item.colorName,
        name: item.name,
        requestedQty: item.quantity,
        variantTotalQty,
        availableStock: availStock,
        inStock: !confirmedOutOfStock,
        insufficient: confirmedInsufficient,
        confirmedOutOfStock,
        confirmedInsufficient,
        stockKnown: true,
        ok: itemOk,
        checked: true,
      };
    }
  );

  return {
    ok: allAvailable,
    allAvailable,
    fromCache: usedCacheOnly,
    verificationFailed,
    items: itemResults,
    stockByGoodsId,
  };
}

async function checkSingleProductStockRealtime(goodsId: string): Promise<boolean> {
  if (isSheinCooldownActive()) return getSyncedStockStatus(goodsId);
  const live = await fetchLiveRealtimeStock(goodsId, 4500, true);
  if (live) {
    if (!live.inStock) {
      liveProductIndex.delete(goodsId);
    }
    return live.inStock;
  }
  return getSyncedStockStatus(goodsId);
}

export async function runSilentStockSyncCycle(seedGoodsIds: string[] = []): Promise<void> {
  if (stockSyncRunning || isSheinCooldownActive()) return;
  const now = Date.now();
  // Only poll background stock while clients have actively used the storefront recently
  if (now - lastClientActivityAt > CLIENT_ACTIVITY_WINDOW_MS) return;

  stockSyncRunning = true;
  try {
    registerTrackedGoodsIds(seedGoodsIds);
    const staleIds: string[] = [];
    for (const gid of trackedStockGoodsIds) {
      const entry = stockSyncMap.get(gid);
      if (!entry || now - entry.checkedAt >= STOCK_SYNC_INTERVAL_MS) {
        staleIds.push(gid);
      }
    }
    // Check up to 12 stale active catalog items gently in batches of 4 to avoid triggering SHEIN WAF 403 limits
    const priorityIds: string[] = [];
    const otherIds: string[] = [];
    for (const gid of staleIds) {
      if (liveProductIndex.has(gid)) priorityIds.push(gid);
      else otherIds.push(gid);
    }
    const batchTarget = [...priorityIds, ...otherIds].slice(0, 12);
    for (let i = 0; i < batchTarget.length; i += 4) {
      if (isSheinCooldownActive()) break;
      const chunk = batchTarget.slice(i, i + 4);
      await Promise.allSettled(chunk.map((gid) => checkSingleProductStockRealtime(gid)));
      if (i + 4 < batchTarget.length) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    persistStockCacheSilently();
  } catch {
    // Silent background sync never surfaces errors
  } finally {
    stockSyncRunning = false;
  }
}

export function startSilentStockSyncScheduler(seedGoodsIds: string[] = []): void {
  registerTrackedGoodsIds(seedGoodsIds);
  if (stockSyncInterval) return;

  const initTimer = setTimeout(() => {
    void runSilentStockSyncCycle(seedGoodsIds);
  }, 5_000);
  if (typeof initTimer.unref === 'function') initTimer.unref();

  stockSyncInterval = setInterval(() => {
    void runSilentStockSyncCycle(seedGoodsIds);
  }, STOCK_SYNC_INTERVAL_MS);
  if (typeof stockSyncInterval.unref === 'function') stockSyncInterval.unref();
}

export interface SheinCartShareInputItem {
  id?: string;
  goodsId?: string;
  productId?: string;
  key?: string;
  url?: string;
  sheinUrl?: string;
  name?: string;
  sku?: string;
  size?: string;
  colorName?: string;
  quantity?: number;
}

function extractNumericSheinGoodsId(it: SheinCartShareInputItem): string {
  const candidates = [
    it.goodsId,
    it.productId,
    it.id,
    it.sheinUrl,
    it.url,
    it.key,
  ];
  for (const raw of candidates) {
    const s = String(raw || '').trim();
    if (!s) continue;
    if (/^\d{4,20}$/.test(s)) return s;
    const pMatch = s.match(/(?:-p-|goods_id=|\/p\/)(\d{4,20})/i);
    if (pMatch?.[1]) return pMatch[1];
    const keyLead = s.match(/^(\d{5,20})(?:[_:|\/\-]|$)/);
    if (keyLead?.[1]) return keyLead[1];
  }
  return '';
}

function isRealSheinSkuCode(code: string): boolean {
  const trimmed = String(code || '').trim();
  if (!trimmed) return false;
  // Real SHEIN sku_code is typically I-prefixed alphanumeric (e.g., I83x9abc1234) or pure numeric 8-20 digits.
  // Never confuse goods_sn (sb24..., sc23..., sw24..., sz23..., rm23..., etc.) with sku_code.
  return /^I[a-z0-9]{6,28}$/i.test(trimmed) || /^\d{8,20}$/.test(trimmed);
}

function normalizeSizeToken(s: string): string {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/[\s\-_]+/g, '');
}

function pickBestSizeSku(
  sizes: Array<{ name?: string; inStock?: boolean; skuCode?: string }>,
  requestedSize: string
): string {
  if (!Array.isArray(sizes) || sizes.length === 0) return '';
  const reqRaw = String(requestedSize || '').trim().toLowerCase();
  const reqNorm = normalizeSizeToken(requestedSize);

  const exactReal = sizes.find(
    (sz) =>
      sz.name &&
      reqRaw &&
      sz.name.trim().toLowerCase() === reqRaw &&
      isRealSheinSkuCode(String(sz.skuCode || ''))
  );
  if (exactReal?.skuCode) return exactReal.skuCode.trim();

  const normReal = sizes.find(
    (sz) =>
      sz.name &&
      reqNorm &&
      normalizeSizeToken(sz.name) === reqNorm &&
      isRealSheinSkuCode(String(sz.skuCode || ''))
  );
  if (normReal?.skuCode) return normReal.skuCode.trim();

  const exactAny = sizes.find(
    (sz) =>
      sz.name &&
      reqRaw &&
      sz.name.trim().toLowerCase() === reqRaw &&
      String(sz.skuCode || '').trim()
  );
  if (exactAny?.skuCode && isRealSheinSkuCode(exactAny.skuCode)) return exactAny.skuCode.trim();

  const inStockReal = sizes.find(
    (sz) => sz.inStock && isRealSheinSkuCode(String(sz.skuCode || ''))
  );
  if (inStockReal?.skuCode) return inStockReal.skuCode.trim();

  const anyReal = sizes.find((sz) => isRealSheinSkuCode(String(sz.skuCode || '')));
  if (anyReal?.skuCode) return anyReal.skuCode.trim();

  const anyInStock = sizes.find((sz) => sz.inStock && String(sz.skuCode || '').trim());
  if (anyInStock?.skuCode) return anyInStock.skuCode.trim();

  const anySku = sizes.find((sz) => String(sz.skuCode || '').trim());
  return anySku?.skuCode ? anySku.skuCode.trim() : '';
}

async function fetchDirectRealSheinSkuCode(
  goodsId: string,
  requestedSize: string
): Promise<{ skuCode: string }> {
  const session = await getSheinUaeSession(false);
  const headers = buildApiHeaders(session);
  const reqRaw = String(requestedSize || '').trim().toLowerCase();
  const reqNorm = normalizeSizeToken(requestedSize);

  for (const [site, lang] of [
    ['ar', 'ar'],
    ['us', 'en'],
  ] as [string, string][]) {
    try {
      const res = await fetchWithTimeout(
        `https://m.shein.com/${site}/bff-api/product/get_goods_detail_realtime_data?_ver=1.1.8&_lang=${lang}&goods_id=${encodeURIComponent(goodsId)}`,
        { method: 'GET', headers }
      );
      if (!res.ok) {
        if (res.status === 403 || res.status === 429) markSheinWafBlock(res.status);
        continue;
      }
      const json = parseJsonResponseSafely<Record<string, unknown>>(await res.text(), res.status);
      const info = (json.info || {}) as Record<string, unknown>;
      const prod = (info.productInfo || {}) as Record<string, unknown>;
      const goodsSn = String(prod.goods_sn ?? '').trim();
      const saleAttr = (info.saleAttr || {}) as Record<string, unknown>;
      const multi = (saleAttr.multiLevelSaleAttribute || {}) as Record<string, unknown>;
      const skuList = Array.isArray(multi.sku_list)
        ? multi.sku_list
        : Array.isArray(saleAttr.sku_list)
          ? saleAttr.sku_list
          : [];

      let firstReal = '';
      let firstInStockReal = '';
      for (const raw of skuList) {
        if (!raw || typeof raw !== 'object') continue;
        const entry = raw as Record<string, unknown>;
        const code = String(entry.sku_code ?? '').trim();
        if (!code || code === goodsSn) continue;
        if (!isRealSheinSkuCode(code) && !/^[A-Z0-9]{8,28}$/i.test(code)) continue;
        const st = Number.parseInt(String(entry.stock ?? '0'), 10);
        const inSt = !Number.isFinite(st) || st > 0;
        if (!firstReal) firstReal = code;
        if (inSt && !firstInStockReal) firstInStockReal = code;

        if (reqRaw || reqNorm) {
          const attrs = Array.isArray(entry.sku_sale_attr) ? entry.sku_sale_attr : [];
          for (const a of attrs) {
            if (!a || typeof a !== 'object') continue;
            const aObj = a as Record<string, unknown>;
            const nm = String(aObj.attr_value_name ?? aObj.attr_value_name_en ?? '').trim();
            if (
              nm &&
              (nm.toLowerCase() === reqRaw || (reqNorm && normalizeSizeToken(nm) === reqNorm))
            ) {
              return { skuCode: code };
            }
          }
        }
      }
      if (firstInStockReal || firstReal) {
        return { skuCode: firstInStockReal || firstReal };
      }
      const directProdSku = String(prod.sku_code ?? info.sku_code ?? '').trim();
      if (directProdSku && directProdSku !== goodsSn && isRealSheinSkuCode(directProdSku)) {
        return { skuCode: directProdSku };
      }
    } catch {
      // Try next locale
    }
  }
  return { skuCode: '' };
}

export async function createSheinShareCartLink(
  rawItems: SheinCartShareInputItem[]
): Promise<{
  shareUrl: string;
  appDeepLink: string;
  landingUrl: string;
  groupId: string;
  shortCode: string;
  itemCount: number;
  linkedCount: number;
  totalItemsCount: number;
  unresolvedItems: string[];
}> {
  const sliced = rawItems.slice(0, 100);
  const totalItemsCount = sliced.length;
  const unresolvedItems: string[] = [];

  const resolvedEntries: Array<{ skc: string; sku: string } | null> =
    new Array(sliced.length).fill(null);

  const CONCURRENCY = 5;
  for (let start = 0; start < sliced.length; start += CONCURRENCY) {
    const batch = sliced.slice(start, start + CONCURRENCY);
    await Promise.all(
      batch.map(async (it, offset) => {
        const idx = start + offset;
        const displayName = String(it.name || it.sku || it.goodsId || `منتج #${idx + 1}`).trim();
        let goodsId = extractNumericSheinGoodsId(it);
        const origSku = String(it.sku || '').trim();
        const reqSize = String(it.size || '').trim();
        const reqColor = String(it.colorName || '').trim().toLowerCase();

        // Fallback search by SKU or name when goodsId is missing
        if (!goodsId && (origSku || it.name)) {
          try {
            const found = await searchSheinLive(origSku || String(it.name || '').slice(0, 60));
            const firstHit = Array.isArray(found?.items) ? found.items[0] : null;
            if (firstHit && /^\d{4,20}$/.test(String(firstHit.goodsId || ''))) {
              goodsId = String(firstHit.goodsId);
            }
          } catch {
            // Keep empty
          }
        }

        if (!goodsId) {
          unresolvedItems.push(displayName);
          return;
        }

        let skuCode = isRealSheinSkuCode(origSku) ? origSku : '';

        // Always inspect detail when real sku_code is missing OR when colorName might map to a sibling goodsId
        if (!skuCode || reqColor) {
          try {
            let detail = await fetchSheinProductDetail(goodsId, true, false);
            // If requested colorName matches a different sibling color goodsId, resolve that sibling color!
            if (reqColor && Array.isArray(detail.colors) && detail.colors.length > 1) {
              const activeCol = detail.colors.find((c) => c.goodsId === goodsId);
              const activeMatches =
                activeCol && activeCol.name.trim().toLowerCase() === reqColor;
              if (!activeMatches) {
                const matchedCol = detail.colors.find(
                  (c) =>
                    c.goodsId &&
                    c.name &&
                    (c.name.trim().toLowerCase() === reqColor ||
                      c.name.trim().toLowerCase().includes(reqColor) ||
                      reqColor.includes(c.name.trim().toLowerCase()))
                );
                if (matchedCol && matchedCol.goodsId !== goodsId) {
                  goodsId = matchedCol.goodsId;
                  skuCode = '';
                  detail = await fetchSheinProductDetail(goodsId, true, false);
                }
              }
            }
            if (!skuCode) {
              let picked = pickBestSizeSku(detail.sizes || [], reqSize);
              if (!isRealSheinSkuCode(picked)) {
                try {
                  const liveDetail = await fetchSheinProductDetail(goodsId, true, true);
                  const livePicked = pickBestSizeSku(liveDetail.sizes || [], reqSize);
                  if (livePicked) {
                    detail = liveDetail;
                    picked = livePicked;
                  }
                } catch {
                  // Keep previous detail
                }
              }
              if (isRealSheinSkuCode(picked)) {
                skuCode = picked;
              }
            }
          } catch {
            // Retry once with live detail
            try {
              const liveDetail = await fetchSheinProductDetail(goodsId, true, true);
              const livePicked = pickBestSizeSku(liveDetail.sizes || [], reqSize);
              if (isRealSheinSkuCode(livePicked)) skuCode = livePicked;
            } catch {
              // Proceed to direct fallback below
            }
          }
        }

        // Direct multi-locale SKU fallback so zero SHEIN items lose their real sku_code
        if (!isRealSheinSkuCode(skuCode)) {
          const direct = await fetchDirectRealSheinSkuCode(goodsId, reqSize);
          if (direct.skuCode) {
            skuCode = direct.skuCode;
          }
        }

        if (!skuCode && isRealSheinSkuCode(origSku)) {
          skuCode = origSku;
        }
        if (!skuCode) {
          unresolvedItems.push(displayName);
          return;
        }

        // CRITICAL: Never send goods_sn as `itemSku` — SHEIN's landing page overrides `sku_code`
        // with `itemSku` during `/order/cart/batch_add`, causing error 300402 ("No in-stock products available").
        resolvedEntries[idx] = {
          skc: goodsId,
          sku: skuCode,
        };
      })
    );
  }

  // Deduplicate exact (skc, sku) pairs so SHEIN cart_goods_info accepts 100% of items cleanly
  const mergedMap = new Map<string, { skc: string; sku: string }>();
  for (const entry of resolvedEntries) {
    if (!entry) continue;
    const pairKey = `${entry.skc}::${entry.sku}`;
    if (!mergedMap.has(pairKey)) {
      mergedMap.set(pairKey, { skc: entry.skc, sku: entry.sku });
    }
  }
  const goodsInfo = Array.from(mergedMap.values());
  const linkedLinesCount = resolvedEntries.filter((e) => e !== null).length;

  if (goodsInfo.length === 0) {
    throw new Error('NO_SHEIN_GOODS');
  }

  const postCartShare = async (forceRefreshSession: boolean) => {
    const sess = await getSheinUaeSession(forceRefreshSession);
    const res1 = await fetchWithTimeout(
      'https://m.shein.com/ar/bff-api/social/share/cart_goods_info?_ver=1.1.8&_lang=ar',
      {
        method: 'POST',
        headers: {
          ...buildApiHeaders(sess, 'application/json'),
          Referer: 'https://m.shein.com/ar/cart/share/select',
        },
        body: JSON.stringify({ goods_info: goodsInfo }),
      }
    );
    syncSessionCookies(sess, res1.headers);
    const json1 = parseJsonResponseSafely<{
      code?: string;
      info?: { groupId?: string; shortCode?: string };
    }>(await res1.text(), res1.status);
    return { sess, json1 };
  };

  let { sess: session, json1 } = await postCartShare(false);
  if (json1.code !== '0' || !json1.info?.groupId) {
    // Retry once with a fresh session if SHEIN session token expired
    const retryRes = await postCartShare(true);
    session = retryRes.sess;
    json1 = retryRes.json1;
  }
  if (json1.code !== '0' || !json1.info?.groupId) {
    throw new Error('SHEIN_SHARE_FAILED');
  }

  const groupId = String(json1.info.groupId);
  const shortCode = String(json1.info.shortCode || '');
  // Do NOT force countryCode=AE/local_country=AE so the SHEIN app & website resolve inventory
  // against the admin's own active store region (e.g., Kuwait, UAE, Saudi) without cross-country stock errors.
  const landingUrl = `https://m.shein.com/ar/cart/share/landing?group_id=${encodeURIComponent(groupId)}&cart_share=1`;

  let shareUrl = landingUrl;
  if (shortCode) {
    try {
      const fd = new FormData();
      fd.append('shareId', shortCode);
      fd.append('shareType', '11');
      const headers = buildApiHeaders(session);
      headers.Referer = 'https://m.shein.com/ar/cart/share/select';
      const res2 = await fetchWithTimeout(
        'https://m.shein.com/ar/bff-api/social/share/info?_ver=1.1.8&_lang=ar',
        {
          method: 'POST',
          headers,
          body: fd,
        }
      );
      const json2 = parseJsonResponseSafely<{
        code?: string;
        info?: { shareUrl?: string };
      }>(await res2.text(), res2.status);
      if (json2.code === '0' && json2.info?.shareUrl) {
        shareUrl = String(json2.info.shareUrl);
      }
    } catch {
      // Fall back to direct landingUrl
    }
  }

  // Extract official `shc` share code (e.g. "2_RzRqRKryohL") from SHEIN's OneLink URL when present
  let shcToken = shortCode ? `2_${shortCode}` : '';
  try {
    const parsedShare = new URL(shareUrl);
    const urlShc = parsedShare.searchParams.get('shc');
    if (urlShc && urlShc.trim()) {
      shcToken = urlShc.trim();
    }
  } catch {
    // Keep derived shcToken
  }

  // Official SHEIN native app deep link for shared carts (same payload used by onelink.shein.com)
  const appDeepLinkData: Record<string, string> = {
    group_id: groupId,
    cart_share: '1',
  };
  if (shcToken) {
    appDeepLinkData.shc = shcToken;
  }
  const appDeepLink = `sheinlink://applink/share_receiver?data=${encodeURIComponent(
    JSON.stringify(appDeepLinkData)
  )}`;

  return {
    shareUrl,
    appDeepLink,
    landingUrl,
    groupId,
    shortCode,
    itemCount: linkedLinesCount,
    linkedCount: linkedLinesCount,
    totalItemsCount,
    unresolvedItems,
  };
}


