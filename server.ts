import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import multer from 'multer';
import {
  initializeApp as initFirebaseAdminApp,
  getApps as getFirebaseAdminApps,
  getApp as getFirebaseAdminApp,
  cert,
  applicationDefault,
  type ServiceAccount,
} from 'firebase-admin/app';
import { getAuth as getFirebaseAdminAuth } from 'firebase-admin/auth';
import { registerWalletAndOrderRoutes } from './server/walletOrders.ts';
import fs from 'node:fs';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import compression from 'compression';
import { GoogleGenAI } from '@google/genai';
import {
  CORE_SHEIN_CHANNELS,
  applySyncedStockToItems,
  checkCartStockBatch,
  checkProductStockRealtime,
  createSheinShareCartLink,
  fetchSheinCatalogPage,
  fetchSheinProductDetail,
  fetchSheinProductPhotoReviews,
  fetchSheinTrendTabs,
  getIndexedCatalogItemPrice,
  hasFreshCatalogPageCache,
  isSheinCooldownActive,
  searchSheinLive,
  startSilentStockSyncScheduler,
  syncBatchLiveStock,
  verifyItemsLiveStockFast,
} from './server/sheinCatalog.ts';
import {
  PRICING_CONFIG,
  calculateIqdPrice,
  calculateDiscountInfo,
  convertCurrencyAmountToUsd,
  getCategoryExtraSurchargeRate,
} from './shared/pricingConfig.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let FIREBASE_PROJECT_ID = 'gen-lang-client-0516637607';
let FIRESTORE_DATABASE_ID = 'ai-studio-vndrapp1-53eedd4f-77b2-4286-a42f-a2635ae169c0';
try {
  const fbCfgPath = path.resolve(__dirname, 'firebase-applet-config.json');
  const fbCfgRaw = JSON.parse(fs.readFileSync(fbCfgPath, 'utf8')) as {
    projectId?: string;
    firestoreDatabaseId?: string;
  };
  if (fbCfgRaw.projectId) FIREBASE_PROJECT_ID = String(fbCfgRaw.projectId).trim();
  if (fbCfgRaw.firestoreDatabaseId) {
    FIRESTORE_DATABASE_ID = String(fbCfgRaw.firestoreDatabaseId).trim();
  }
} catch {
  // fallback to defaults
}

const ADMIN_EMAIL = 'goosiq10@gmail.com';
const R2_WORKER_URL = (
  process.env.R2_WORKER_URL || 'https://asiaex-image-api.goosiq10.workers.dev'
).replace(/\/+$/, '');

function createFirebaseAdminApp() {
  if (getFirebaseAdminApps().length > 0) {
    return getFirebaseAdminApp();
  }
  const rawSaJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (rawSaJson) {
    try {
      const parsed = JSON.parse(rawSaJson) as Record<string, unknown>;
      if (typeof parsed.private_key === 'string') {
        parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
      }
      const sa = parsed as unknown as ServiceAccount & { project_id?: string };
      return initFirebaseAdminApp({
        credential: cert(sa),
        projectId: sa.project_id || FIREBASE_PROJECT_ID,
      });
    } catch (saErr) {
      console.error('[firebase-admin] Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON:', saErr);
    }
  }
  try {
    return initFirebaseAdminApp({
      credential: applicationDefault(),
      projectId: FIREBASE_PROJECT_ID,
    });
  } catch {
    return initFirebaseAdminApp({ projectId: FIREBASE_PROJECT_ID });
  }
}

const adminApp = createFirebaseAdminApp();
const adminAuth = getFirebaseAdminAuth(adminApp);

const DEFAULT_GEMINI_VISUAL_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_GEMINI_VISUAL_MODEL = 'gemini-3.1-flash-lite';

let cachedGeminiAi: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI | null {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  if (!cachedGeminiAi) {
    cachedGeminiAi = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return cachedGeminiAi;
}

function isGeminiQuotaExhaustedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && /429|RESOURCE_EXHAUSTED/i.test(err);
  }
  const e = err as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
  if (e.status === 429 || e.statusCode === 429 || e.code === 429) return true;
  const msg = typeof e.message === 'string' ? e.message : '';
  return /429|RESOURCE_EXHAUSTED/i.test(msg);
}

const VISUAL_SEARCH_CACHE_TTL_MS = 45 * 60 * 1000; // 45 min SHA-256 visual search cache
const MAX_VISUAL_SEARCH_CACHE = 120;
const visualSearchResultCache = new Map<string, { expiresAt: number; payload: Record<string, unknown> }>();

function getVisualSearchCache(hash: string): Record<string, unknown> | null {
  const hit = visualSearchResultCache.get(hash);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    visualSearchResultCache.delete(hash);
    return null;
  }
  return hit.payload;
}

function setVisualSearchCache(hash: string, payload: Record<string, unknown>) {
  if (visualSearchResultCache.size >= MAX_VISUAL_SEARCH_CACHE) {
    const now = Date.now();
    for (const [k, v] of visualSearchResultCache.entries()) {
      if (v.expiresAt <= now) visualSearchResultCache.delete(k);
    }
    while (visualSearchResultCache.size >= MAX_VISUAL_SEARCH_CACHE) {
      const oldest = visualSearchResultCache.keys().next().value;
      if (!oldest) break;
      visualSearchResultCache.delete(oldest);
    }
  }
  visualSearchResultCache.set(hash, {
    expiresAt: Date.now() + VISUAL_SEARCH_CACHE_TTL_MS,
    payload,
  });
}

const r2UploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    if (allowed.includes(file.mimetype.toLowerCase())) {
      cb(null, true);
    } else {
      cb(new Error('INVALID_IMAGE_TYPE'));
    }
  },
});

function detectImageSignature(buf: Buffer): { mime: string; ext: 'jpg' | 'png' | 'webp' } | null {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

const rateBuckets = new Map<string, { count: number; resetAt: number }>();
const MAX_RATE_BUCKETS = 3000;

function createRateLimiter(bucketName: string, maxRequests: number, windowMs: number) {
  return (req: Request, res: Response, next: () => void) => {
    const ip =
      String(req.ip || req.socket.remoteAddress || 'unknown')
        .split(',')[0]
        .trim()
        .slice(0, 64) || 'unknown';
    const key = `${bucketName}:${ip}`;
    const now = Date.now();
    const existing = rateBuckets.get(key);
    if (!existing || now > existing.resetAt) {
      if (rateBuckets.size >= MAX_RATE_BUCKETS && !rateBuckets.has(key)) {
        const oldest = rateBuckets.keys().next().value;
        if (oldest) rateBuckets.delete(oldest);
      }
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }
    if (existing.count >= maxRequests) {
      res.status(429).json({
        error: 'تم تجاوز الحد المسموح من الطلبات مؤقتاً. يرجى المحاولة بعد دقيقة.',
      });
      return;
    }
    existing.count += 1;
    next();
  };
}

const ALLOWED_APP_HOSTS = new Set([
  'vndriq.store',
  'www.vndriq.store',
  'vndr-store.onrender.com',
  'www.vndr-store.onrender.com',
  'ais-dev-qsg5bczeyxghlfzpmegnxi-3890821904.europe-west3.run.app',
  'ais-pre-qsg5bczeyxghlfzpmegnxi-3890821904.europe-west3.run.app',
  'localhost',
  '127.0.0.1',
]);

for (const envHostCandidate of [process.env.RENDER_EXTERNAL_HOSTNAME, process.env.RENDER_EXTERNAL_URL, process.env.APP_URL]) {
  if (!envHostCandidate || typeof envHostCandidate !== 'string') continue;
  try {
    const parsed = envHostCandidate.includes('://')
      ? new URL(envHostCandidate)
      : new URL(`https://${envHostCandidate}`);
    const cleanHost = parsed.hostname.toLowerCase();
    if (cleanHost) ALLOWED_APP_HOSTS.add(cleanHost);
  } catch {
    // ignore malformed optional env host
  }
}

function isAllowedBrowserOrigin(req: Request): boolean {
  const rawOrigin = req.headers.origin;
  if (!rawOrigin) return true;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_APP_HOSTS.has(host);
  } catch {
    return false;
  }
}

async function requireVerifiedFirebaseUser(
  req: Request
): Promise<{ uid: string; email: string; isAdmin: boolean } | null> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!token || token.length > 8192) {
    return null;
  }
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    const email = typeof decoded.email === 'string' ? decoded.email.toLowerCase() : '';
    if (!decoded.uid || decoded.email_verified !== true || !email) {
      return null;
    }
    return {
      uid: decoded.uid,
      email,
      isAdmin: email === ADMIN_EMAIL,
    };
  } catch {
    return null;
  }
}

function getR2AdminToken(): string {
  return (process.env.R2_ADMIN_TOKEN || process.env.ADMIN_TOKEN || '').trim();
}

function normalizeR2ImageUrl(rawUrlOrKey: { url?: string; key?: string }): {
  key: string;
  url: string;
} {
  let key = typeof rawUrlOrKey.key === 'string' ? rawUrlOrKey.key.trim().replace(/^\/+/, '') : '';
  const rawUrl = typeof rawUrlOrKey.url === 'string' ? rawUrlOrKey.url.trim() : '';

  if (!key && rawUrl) {
    try {
      const parsed = new URL(rawUrl, R2_WORKER_URL);
      const match = parsed.pathname.match(/\/image\/(.+)$/);
      if (match?.[1]) {
        key = match[1].replace(/^\/+/, '');
      }
    } catch {
      // ignore parse failure
    }
  }

  let finalUrl = rawUrl;
  if (key) {
    finalUrl = `${R2_WORKER_URL}/image/${key.split('/').map(encodeURIComponent).join('/')}`;
  } else if (finalUrl && !/^https?:\/\//i.test(finalUrl)) {
    finalUrl = `${R2_WORKER_URL}/${finalUrl.replace(/^\/+/, '')}`;
  }

  return { key, url: finalUrl };
}

const PORT = Number(process.env.PORT) || 3000;
const IQD_EXCHANGE_RATE = PRICING_CONFIG.USD_TO_IQD;
const PRICE_INCREASE_MULTIPLIER = 1;
const USD_PRICE_MULTIPLIER = 1;
const REQUEST_TIMEOUT_MS = 12_000;
const MAX_REDIRECTS = 6;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';

interface RawSheinPrice {
  usdAmount?: string | number;
  amount?: string | number;
  amountWithSymbol?: string;
  symbol?: string;
  currency?: string;
}

interface RawSheinProduct {
  goods_id?: string | number;
  sku_code?: string;
  itemSku?: string;
  goods_name?: string;
  goodsAttr?: string;
  goods_img?: string;
  salePrice?: RawSheinPrice;
  retailPrice?: RawSheinPrice;
  priceData?: {
    unitPrice?: { price?: RawSheinPrice };
    originalPrice?: { price?: RawSheinPrice };
  };
}

interface CartProductDto {
  id: string;
  goodsId: string;
  skuCode: string;
  name: string;
  variant: string;
  image: string;
  priceUsd: number;
  originalPriceUsd: number | null;
  priceIqd: number;
  originalPriceIqd: number | null;
  quantity: number;
  available: boolean;
  productUrl: string | null;
}

function isAllowedSheinHost(hostname: string): boolean {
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

function isAllowedImageHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'ltwebstatic.com' ||
    lower.endsWith('.ltwebstatic.com') ||
    lower === 'shein.com' ||
    lower.endsWith('.shein.com') ||
    lower === 'asiaex-image-api.goosiq10.workers.dev'
  );
}

function extractSheinUrl(rawInput: string): URL | null {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 2048) return null;

  const urlMatch = trimmed.match(
    /https?:\/\/[^\s<>"'\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+/i
  );
  const candidate = urlMatch ? urlMatch[0].replace(/[.,،;!?)]+$/, '') : trimmed;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443' && parsed.port !== '80') return null;
  if (!isAllowedSheinHost(parsed.hostname)) return null;

  return parsed;
}

function sanitizeImageUrl(rawImg: unknown): string {
  if (typeof rawImg !== 'string' || !rawImg.trim()) return '';
  let candidate = rawImg.trim();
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

async function readBoundedText(response: globalThis.Response): Promise<string> {
  const contentLength = Number(response.headers.get('content-length') || '0');
  if (contentLength > MAX_RESPONSE_BYTES) {
    throw new Error('RESPONSE_TOO_LARGE');
  }
  const reader = response.body?.getReader();
  if (!reader) {
    return await response.text();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('RESPONSE_TOO_LARGE');
      }
      chunks.push(value);
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

async function safeSheinFetch(
  initialUrl: URL,
  init: RequestInit = {}
): Promise<{ response: globalThis.Response; finalUrl: URL; text: string }> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isAllowedSheinHost(currentUrl.hostname)) {
      throw new Error('DISALLOWED_HOST');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    let response: globalThis.Response;
    try {
      response = await fetch(currentUrl.toString(), {
        ...init,
        redirect: 'manual',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (
      response.status >= 300 &&
      response.status < 400 &&
      response.headers.get('location')
    ) {
      const loc = response.headers.get('location')!;
      let nextUrl: URL;
      try {
        nextUrl = new URL(loc, currentUrl);
      } catch {
        throw new Error('INVALID_REDIRECT');
      }
      if (
        (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') ||
        nextUrl.username ||
        nextUrl.password ||
        (nextUrl.port && nextUrl.port !== '443' && nextUrl.port !== '80') ||
        !isAllowedSheinHost(nextUrl.hostname)
      ) {
        throw new Error('DISALLOWED_REDIRECT_HOST');
      }
      currentUrl = nextUrl;
      continue;
    }

    const text = await readBoundedText(response);
    return { response, finalUrl: currentUrl, text };
  }

  throw new Error('TOO_MANY_REDIRECTS');
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function extractGroupFromHtml(html: string): {
  groupId: string | null;
  localCountry: string;
  nextJumpUrl: string | null;
} {
  let localCountry = 'OTHER';

  // 1. Fast path: onelink deeplink input containing JSON payload
  const deeplinkMatch = html.match(/id=["']deeplink["'][^>]*value=["']([^"']+)["']/i);
  if (deeplinkMatch?.[1]) {
    const rawDeeplink = decodeHtmlEntities(deeplinkMatch[1]);
    const dataParamMatch = rawDeeplink.match(/[?&]data=([^&]+)/i);
    if (dataParamMatch?.[1]) {
      try {
        const parsed = JSON.parse(decodeURIComponent(dataParamMatch[1])) as {
          group_id?: string;
          local_country?: string;
        };
        if (parsed.group_id && typeof parsed.group_id === 'string') {
          return {
            groupId: parsed.group_id,
            localCountry:
              typeof parsed.local_country === 'string' && parsed.local_country.trim()
                ? parsed.local_country.trim()
                : 'OTHER',
            nextJumpUrl: null,
          };
        }
      } catch {
        // continue to fallback extractors
      }
    }
  }

  // 2. Direct shareInfo object embedded on appjump page
  const shareInfoMatch = html.match(/var\s+shareInfo\s*=\s*(\{[\s\S]*?\});/);
  if (shareInfoMatch?.[1]) {
    try {
      const shareInfo = JSON.parse(shareInfoMatch[1]) as {
        id?: string;
        shareId?: string;
        localcountry?: string;
        local_country?: string;
      };
      const gid = shareInfo.id || shareInfo.shareId;
      if (gid && typeof gid === 'string') {
        localCountry =
          shareInfo.localcountry || shareInfo.local_country || 'OTHER';
        return { groupId: gid, localCountry, nextJumpUrl: null };
      }
    } catch {
      // continue
    }
  }

  // 3. Fallback jump URL inside onelink HTML (<input id="url" value="...">)
  const jumpUrlMatch = html.match(/id=["']url["'][^>]*value=["']([^"']+)["']/i);
  if (jumpUrlMatch?.[1]) {
    return {
      groupId: null,
      localCountry,
      nextJumpUrl: decodeHtmlEntities(jumpUrlMatch[1]),
    };
  }

  return { groupId: null, localCountry, nextJumpUrl: null };
}

function parsePriceNumber(priceObj?: RawSheinPrice): number {
  if (!priceObj) return 0;
  if (
    priceObj.usdAmount !== undefined &&
    priceObj.usdAmount !== null &&
    String(priceObj.usdAmount).trim() !== ''
  ) {
    const usdNum =
      typeof priceObj.usdAmount === 'number'
        ? priceObj.usdAmount
        : Number.parseFloat(String(priceObj.usdAmount));
    if (Number.isFinite(usdNum) && usdNum >= 0) {
      return Math.round(usdNum * 100) / 100;
    }
  }
  const raw = priceObj.amount;
  const num = typeof raw === 'number' ? raw : Number.parseFloat(String(raw ?? ''));
  if (!Number.isFinite(num) || num < 0) return 0;
  const sym = String(
    priceObj.amountWithSymbol ?? priceObj.symbol ?? priceObj.currency ?? ''
  );
  if (/kwd|د\.ك|\bkd\b/i.test(sym)) {
    return convertCurrencyAmountToUsd(num, 'KWD', PRICING_CONFIG.DEFAULT_KWD_TO_USD);
  }
  return Math.round(num * 100) / 100;
}

function normalizeProduct(raw: RawSheinProduct, index: number, available: boolean): CartProductDto {
  const goodsId = String(raw.goods_id ?? '').trim();
  const skuCode = String(raw.sku_code ?? raw.itemSku ?? '').trim();
  const rawUnitPrice =
    parsePriceNumber(raw.priceData?.unitPrice?.price) ||
    parsePriceNumber(raw.salePrice) ||
    parsePriceNumber(raw.retailPrice);

  const rawRetailPrice =
    parsePriceNumber(raw.priceData?.originalPrice?.price) ||
    parsePriceNumber(raw.retailPrice);

  const unitPrice = Math.round(rawUnitPrice * USD_PRICE_MULTIPLIER * 100) / 100;
  const retailPrice =
    Math.round(rawRetailPrice * USD_PRICE_MULTIPLIER * 100) / 100;

  const originalPriceUsd = retailPrice > unitPrice + 0.005 ? retailPrice : null;
  const safeGoodsId = /^\d+$/.test(goodsId) ? goodsId : '';
  const cleanRawName = typeof raw.goods_name === 'string' ? raw.goods_name.trim() : '';
  const normExtraRate = getCategoryExtraSurchargeRate({ name: cleanRawName });
  const discInfo = calculateDiscountInfo(
    unitPrice,
    originalPriceUsd,
    safeGoodsId || skuCode || goodsId,
    normExtraRate
  );

  return {
    id: `${goodsId || 'item'}-${skuCode || index}`,
    goodsId: safeGoodsId || goodsId,
    skuCode,
    name: typeof raw.goods_name === 'string' && raw.goods_name.trim()
      ? raw.goods_name.trim().replace(/شي\s*[إاأ]ن/gi, 'فندر').replace(/shein/gi, 'VNDR')
      : 'منتج من فندر',
    variant: typeof raw.goodsAttr === 'string' ? raw.goodsAttr.trim() : '',
    image: sanitizeImageUrl(raw.goods_img),
    priceUsd: unitPrice,
    originalPriceUsd: originalPriceUsd,
    priceIqd: discInfo.priceIqd,
    originalPriceIqd: discInfo.originalPriceIqd,
    quantity: 1,
    available,
    productUrl: safeGoodsId
      ? `${PRICING_CONFIG.SHEIN_REGION.siteHost}/product-p-${safeGoodsId}.html?countryCode=${PRICING_CONFIG.SHEIN_REGION.countryCode}`
      : null,
  };
}

async function resolveCartGroupId(inputUrl: URL): Promise<{
  groupId: string;
  localCountry: string;
}> {
  const directGroupId = inputUrl.searchParams.get('group_id');
  if (directGroupId) {
    return {
      groupId: directGroupId,
      localCountry: PRICING_CONFIG.SHEIN_REGION.countryCode,
    };
  }

  const firstFetch = await safeSheinFetch(inputUrl, {
    method: 'GET',
    headers: {
      'User-Agent': MOBILE_UA,
      'Accept-Language': PRICING_CONFIG.SHEIN_REGION.acceptLanguage,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });

  const redirectedGroupId = firstFetch.finalUrl.searchParams.get('group_id');
  if (redirectedGroupId) {
    return {
      groupId: redirectedGroupId,
      localCountry: PRICING_CONFIG.SHEIN_REGION.countryCode,
    };
  }

  const extracted = extractGroupFromHtml(firstFetch.text);
  if (extracted.groupId) {
    return {
      groupId: extracted.groupId,
      localCountry: PRICING_CONFIG.SHEIN_REGION.countryCode,
    };
  }

  if (extracted.nextJumpUrl) {
    const validatedJump = extractSheinUrl(extracted.nextJumpUrl);
    if (validatedJump) {
      const secondFetch = await safeSheinFetch(validatedJump, {
        method: 'GET',
        headers: {
          'User-Agent': MOBILE_UA,
          'Accept-Language': PRICING_CONFIG.SHEIN_REGION.acceptLanguage,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });
      const secondExtracted = extractGroupFromHtml(secondFetch.text);
      if (secondExtracted.groupId) {
        return {
          groupId: secondExtracted.groupId,
          localCountry: PRICING_CONFIG.SHEIN_REGION.countryCode,
        };
      }
    }
  }

  throw new Error('GROUP_ID_NOT_FOUND');
}

function mergeDuplicateProducts(products: CartProductDto[]): CartProductDto[] {
  const map = new Map<string, CartProductDto>();
  for (const item of products) {
    const dedupeKey = `${item.goodsId}|${item.skuCode}|${item.variant}`;
    const existing = map.get(dedupeKey);
    if (existing) {
      existing.quantity += item.quantity;
    } else {
      map.set(dedupeKey, { ...item });
    }
  }
  return Array.from(map.values());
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

async function fetchSheinCartData(groupId: string, localCountry: string) {
  // Kuwait on SHEIN uses host "m.shein.com/ar" (siteUid="pwar", country_id=117, value="KW").
  const region = PRICING_CONFIG.SHEIN_REGION;
  const kwCountry = localCountry || region.countryCode;
  const cookieMap = new Map<string, string>([
    ['country_id', region.countryId],
    ['countryCode', region.countryCode],
    ['country', region.countryCode],
    ['local_country', region.countryCode],
    ['currency', region.currency],
    ['language', region.language],
  ]);

  const landingUrl = new URL(`${region.siteHost}/cart/share/landing`);
  landingUrl.searchParams.set('group_id', groupId);
  landingUrl.searchParams.set('local_country', kwCountry);
  landingUrl.searchParams.set('countryCode', region.countryCode);
  landingUrl.searchParams.set('cart_share', '1');

  const landingRes = await safeSheinFetch(landingUrl, {
    method: 'GET',
    headers: {
      'User-Agent': MOBILE_UA,
      'Accept-Language': region.acceptLanguage,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      Cookie: serializeCookieMap(cookieMap),
    },
  });

  mergeCookiesFromHeaders(cookieMap, landingRes.response.headers);
  cookieMap.set('currency', region.currency);
  cookieMap.set('language', region.language);
  cookieMap.set('country_id', region.countryId);
  cookieMap.set('countryCode', region.countryCode);
  cookieMap.set('country', region.countryCode);
  cookieMap.set('local_country', region.countryCode);

  const csrfMatch = landingRes.text.match(/csrf_token['"]?\s*:\s*['"]([^'"]+)['"]/);
  const csrfToken = csrfMatch?.[1] || '';

  // Explicitly bind the SHEIN session address to Kuwait (countryId: 117, value: KW)
  try {
    const updateAddressUrl = new URL(
      `${region.siteHost}/api/common/userInfoManager/update`
    );
    const updateRes = await safeSheinFetch(updateAddressUrl, {
      method: 'POST',
      headers: {
        'User-Agent': MOBILE_UA,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/plain, */*',
        'x-requested-with': 'XMLHttpRequest',
        'x-csrf-token': csrfToken,
        Cookie: serializeCookieMap(cookieMap),
        Origin: 'https://m.shein.com',
        Referer: landingUrl.toString(),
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
    });
    mergeCookiesFromHeaders(cookieMap, updateRes.response.headers);
    cookieMap.set('currency', region.currency);
    cookieMap.set('language', region.language);
    cookieMap.set('country_id', region.countryId);
    cookieMap.set('countryCode', region.countryCode);
    cookieMap.set('country', region.countryCode);
    cookieMap.set('local_country', region.countryCode);
  } catch {
    // Proceed even if session address update endpoint is temporarily unavailable
  }

  const bffUrl = new URL(
    `${region.siteHost}/bff-api/order/cart/share/landing?_ver=1.1.8&_lang=ar`
  );

  const apiRes = await safeSheinFetch(bffUrl, {
    method: 'POST',
    headers: {
      'User-Agent': MOBILE_UA,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      'x-requested-with': 'XMLHttpRequest',
      'x-csrf-token': csrfToken,
      AppCurrency: region.currency,
      AppLanguage: region.language,
      Cookie: serializeCookieMap(cookieMap),
      Origin: 'https://m.shein.com',
      Referer: landingUrl.toString(),
    },
    body: JSON.stringify({
      groupId,
      localCountry: kwCountry,
      userLocalSizeCountry: '',
    }),
  });

  let payload: {
    code?: string;
    msg?: string;
    info?: {
      title?: string;
      normalProducts?: RawSheinProduct[];
      outStock?: RawSheinProduct[];
      unavailable?: RawSheinProduct[];
    };
  };

  try {
    payload = JSON.parse(apiRes.text);
  } catch {
    throw new Error('SHEIN_INVALID_JSON');
  }

  if (payload.code !== '0' || !payload.info) {
    throw new Error('SHEIN_CART_UNAVAILABLE');
  }

  const normalRaw = Array.isArray(payload.info.normalProducts)
    ? payload.info.normalProducts
    : [];
  const outStockRaw = Array.isArray(payload.info.outStock)
    ? payload.info.outStock
    : [];
  const unavailableRaw = Array.isArray(payload.info.unavailable)
    ? payload.info.unavailable
    : [];

  const items = mergeDuplicateProducts(
    normalRaw.map((p, idx) => normalizeProduct(p, idx, true))
  );
  const unavailableItems = mergeDuplicateProducts(
    [...outStockRaw, ...unavailableRaw].map((p, idx) =>
      normalizeProduct(p, idx, false)
    )
  );

  const totalUsd =
    Math.round(items.reduce((sum, item) => sum + item.priceUsd * item.quantity, 0) * 100) /
    100;
  const totalIqd = items.reduce(
    (sum, item) => sum + (item.priceIqd || calculateIqdPrice(item.priceUsd)) * item.quantity,
    0
  );

  return {
    title: payload.info.title || 'سلة شي إن',
    exchangeRate: IQD_EXCHANGE_RATE,
    items,
    unavailableItems,
    totalUsd,
    totalIqd,
  };
}

interface SharedVndrCartItem {
  goodsId: string;
  sku: string;
  name: string;
  colorName: string;
  size: string;
  quantity: number;
  priceUsd: number;
  originalPriceUsd: number | null;
  image: string;
  source: 'store';
}

interface SharedVndrCartRecord {
  shareId: string;
  createdAt: string;
  items: SharedVndrCartItem[];
  promoCode: string | null;
  promoDiscountPercent: number;
  totalCount: number;
  subtotalOriginalIqd: number;
  totalAfterDiscountIqd: number;
  totalAfterDiscountUsd: number;
  totalSavingsIqd: number;
}

const sharedCartStore = new Map<string, SharedVndrCartRecord>();
const MAX_SHARED_CARTS = 500;

interface PwaAuthHandoffRecord {
  sessionId: string;
  claimSecret: string;
  status: 'pending' | 'ready';
  idToken?: string;
  accessToken?: string;
  createdAt: number;
}

const pwaAuthHandoffStore = new Map<string, PwaAuthHandoffRecord>();
const PWA_AUTH_HANDOFF_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_PWA_AUTH_HANDOFFS = 200;

function pruneExpiredPwaAuthHandoffs(): void {
  const now = Date.now();
  for (const [sid, rec] of pwaAuthHandoffStore.entries()) {
    if (now - rec.createdAt > PWA_AUTH_HANDOFF_TTL_MS) {
      pwaAuthHandoffStore.delete(sid);
    }
  }
}

function timingSafeSecretEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function generateShareId(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let out = 'FN';
  for (let i = 0; i < 6; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

function sanitizeSharedCartItem(raw: unknown): SharedVndrCartItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, 180) : '';
  if (!name) return null;
  const goodsId =
    typeof obj.goodsId === 'string'
      ? obj.goodsId.trim().slice(0, 48)
      : typeof obj.productId === 'string'
        ? obj.productId.trim().slice(0, 48)
        : '';
  const sku = typeof obj.sku === 'string' ? obj.sku.trim().slice(0, 48) : '';
  const colorName =
    typeof obj.colorName === 'string' ? obj.colorName.trim().slice(0, 48) : '';
  const size = typeof obj.size === 'string' ? obj.size.trim().slice(0, 32) : '';
  const quantity = Math.max(1, Math.min(99, Math.round(Number(obj.quantity) || 1)));

  let priceUsd = Math.max(0.1, Math.min(10000, Number(obj.priceUsd) || 0));
  const rawOrig = obj.originalPriceUsd !== null && obj.originalPriceUsd !== undefined
    ? Number(obj.originalPriceUsd)
    : null;
  let originalPriceUsd =
    rawOrig !== null && Number.isFinite(rawOrig) && rawOrig > priceUsd
      ? Math.min(10000, rawOrig)
      : null;

  const indexed = goodsId ? getIndexedCatalogItemPrice(goodsId) : null;
  if (indexed && indexed.priceUsd > 0) {
    priceUsd = indexed.priceUsd;
    originalPriceUsd = indexed.originalPriceUsd;
  }

  const rawImage = typeof obj.image === 'string' ? obj.image.trim().slice(0, 500) : '';
  const image = sanitizeImageUrl(rawImage);

  return {
    goodsId,
    sku,
    name,
    colorName,
    size,
    quantity,
    priceUsd: Math.round(priceUsd * 100) / 100,
    originalPriceUsd:
      originalPriceUsd !== null ? Math.round(originalPriceUsd * 100) / 100 : null,
    image,
    source: 'store',
  };
}

const rateBucketsSweepInterval = setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets.entries()) {
    if (!bucket || now >= bucket.resetAt) {
      rateBuckets.delete(key);
    }
  }
}, 5 * 60 * 1000);
if (typeof rateBucketsSweepInterval.unref === 'function') {
  rateBucketsSweepInterval.unref();
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.set('etag', 'weak');

  // Ultra-fast health check for Render / Cloudflare before heavy middleware
  app.get('/healthz', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ ok: true });
  });

  app.use(compression({ threshold: 1024 }));

  // Security Headers (preserves existing passing headers, adds CSP + production HSTS + X-Frame-Options)
  const isProdRuntime = process.env.NODE_ENV === 'production';

  app.use((req: Request, res: Response, next) => {
    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0]
      .trim()
      .split(':')[0]
      .toLowerCase();
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const isHttps = req.secure || forwardedProto === 'https';
    const isLocalHost =
      !reqHost || reqHost === 'localhost' || reqHost === '127.0.0.1' || reqHost === '0.0.0.0';
    const isAiStudioPreviewHost = reqHost.endsWith('.run.app');
    const isFirebaseAuthHelperPath =
      req.path.startsWith('/__/auth') || req.path.startsWith('/__/firebase');

    // Existing passing headers (preserved unchanged)
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');

    // 1. Strict-Transport-Security (HSTS) — HTTPS in production only (no preload)
    if (isHttps && !isLocalHost && (isProdRuntime || !isAiStudioPreviewHost)) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    // 2. X-Frame-Options — SAMEORIGIN on production (allows same-origin /__/auth/iframe while blocking external clickjacking)
    if (!isAiStudioPreviewHost && !isLocalHost) {
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    }

    // 3. Content-Security-Policy (CSP) tailored to all audited origins
    const scriptSrc = isFirebaseAuthHelperPath
      ? "script-src 'self' 'nonce-firebase-auth-helper' https://www.gstatic.com https://apis.google.com https://accounts.google.com https://gen-lang-client-0516637607.firebaseapp.com"
      : isProdRuntime
        ? "script-src 'self' https://www.gstatic.com https://apis.google.com https://accounts.google.com"
        : "script-src 'self' 'unsafe-inline' https://www.gstatic.com https://apis.google.com https://accounts.google.com";

    const frameAncestors =
      isAiStudioPreviewHost || isLocalHost
        ? "frame-ancestors 'self' https://aistudio.google.com https://*.google.com"
        : "frame-ancestors 'self'";

    const cspDirectives = [
      "default-src 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      frameAncestors,
      scriptSrc,
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data: blob: https://*.ltwebstatic.com https://*.shein.com https://asiaex-image-api.goosiq10.workers.dev https://*.googleusercontent.com https://encrypted-tbn0.gstatic.com https://cdn.aptoide.com https://www.gstatic.com",
      "media-src 'self' blob:",
      "connect-src 'self' https://firestore.googleapis.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com https://firebase.googleapis.com https://firebaseinstallations.googleapis.com https://asiaex-image-api.goosiq10.workers.dev https://apis.google.com https://accounts.google.com https://www.gstatic.com https://gen-lang-client-0516637607.firebaseapp.com",
      "frame-src 'self' https://accounts.google.com https://apis.google.com https://gen-lang-client-0516637607.firebaseapp.com",
      "form-action 'self' https://accounts.google.com",
      "manifest-src 'self'",
      "worker-src 'self'",
    ];
    if (isHttps && !isLocalHost && (isProdRuntime || !isAiStudioPreviewHost)) {
      cspDirectives.push('upgrade-insecure-requests');
    }
    res.setHeader('Content-Security-Policy', cspDirectives.join('; '));

    next();
  });

  // Block direct HTTP access to server code, database rules, blueprints, docs, and env/config files
  app.use((req: Request, res: Response, next) => {
    let decodedPath = req.path || '/';
    try {
      decodedPath = decodeURIComponent(decodedPath);
    } catch {
      res.status(400).end();
      return;
    }
    const lower = decodedPath.toLowerCase();
    if (
      lower.includes('..') ||
      lower.startsWith('/server') ||
      lower.startsWith('/shared/') ||
      lower.startsWith('/data/') ||
      lower.startsWith('/skills/') ||
      lower.startsWith('/.') ||
      /\.(ts|rules|md|mjs|lock|log|env|bak|sql)$/i.test(lower) ||
      /^\/(package(-lock)?\.json|tsconfig\.json|firebase-blueprint\.json|metadata\.json|walkthrough\.md)$/i.test(
        lower
      )
    ) {
      res.status(404).send('Not Found');
      return;
    }
    next();
  });

  // Reverse-proxy Firebase Auth helper paths so custom domains (e.g. vndriq.store) can act as authDomain
  const FIREBASE_AUTH_UPSTREAM_ORIGIN = `https://${FIREBASE_PROJECT_ID}.firebaseapp.com`;
  const FIREBASE_PROXY_ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'OPTIONS']);
  const FIREBASE_PROXY_HOP_BY_HOP = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'content-encoding',
    'content-length',
    'strict-transport-security',
    'content-security-policy',
    'x-frame-options',
    'cross-origin-opener-policy',
    'alt-svc',
  ]);

  const proxyFirebaseAuthHelper = async (req: Request, res: Response) => {
    const method = (req.method || 'GET').toUpperCase();
    if (!FIREBASE_PROXY_ALLOWED_METHODS.has(method)) {
      res.status(405).send('Method Not Allowed');
      return;
    }

    const originalUrl = req.originalUrl || '';
    if (
      !/^\/__\/(?:auth|firebase)(?:\/|\?|$)/.test(originalUrl) ||
      originalUrl.includes('..') ||
      originalUrl.includes('\\') ||
      /[\r\n\0]/.test(originalUrl)
    ) {
      res.status(400).send('Bad Request');
      return;
    }

    const upstreamUrl = `${FIREBASE_AUTH_UPSTREAM_ORIGIN}${originalUrl}`;
    const forwardHeaders: Record<string, string> = {};
    const passThroughRequestHeaders = [
      'accept',
      'accept-language',
      'content-type',
      'cookie',
      'user-agent',
      'referer',
      'origin',
    ];
    for (const h of passThroughRequestHeaders) {
      const val = req.headers[h];
      if (typeof val === 'string' && val.length > 0) {
        forwardHeaders[h] = val;
      }
    }

    let rawBody: Buffer | undefined;
    if (method === 'POST') {
      try {
        rawBody = await new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = [];
          let total = 0;
          const MAX_AUTH_POST_BYTES = 64 * 1024;
          req.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.byteLength;
            if (total > MAX_AUTH_POST_BYTES) {
              reject(new Error('BODY_TOO_LARGE'));
              req.destroy();
              return;
            }
            chunks.push(buf);
          });
          req.on('end', () => resolve(Buffer.concat(chunks)));
          req.on('error', reject);
        });
      } catch {
        res.status(413).send('Payload Too Large');
        return;
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const upstreamRes = await fetch(upstreamUrl, {
        method,
        headers: forwardHeaders,
        body: rawBody ? new Uint8Array(rawBody) : undefined,
        redirect: 'manual',
        signal: controller.signal,
      });

      res.status(upstreamRes.status);

      upstreamRes.headers.forEach((value, key) => {
        const lowerKey = key.toLowerCase();
        if (lowerKey === 'set-cookie' || FIREBASE_PROXY_HOP_BY_HOP.has(lowerKey)) return;
        res.setHeader(key, value);
      });

      const setCookies =
        typeof upstreamRes.headers.getSetCookie === 'function'
          ? upstreamRes.headers.getSetCookie()
          : [];
      if (setCookies.length > 0) {
        const rewrittenCookies = setCookies.map((c) =>
          c.replace(/;\s*domain=[^;]+/gi, '')
        );
        res.setHeader('Set-Cookie', rewrittenCookies);
      }

      if (method === 'HEAD') {
        res.end();
        return;
      }

      const buf = Buffer.from(await upstreamRes.arrayBuffer());
      res.send(buf);
    } catch {
      res.status(502).send('Bad Gateway');
    } finally {
      clearTimeout(timer);
    }
  };

  app.use('/__/auth', proxyFirebaseAuthHelper);
  app.use('/__/firebase', proxyFirebaseAuthHelper);

  app.use(express.json({ limit: '128kb' }));

  const generalApiLimiter = createRateLimiter('api', 300, 60_000);
  const sensitiveApiLimiter = createRateLimiter('sensitive', 25, 60_000);

  app.use('/api', generalApiLimiter, (req: Request, res: Response, next) => {
    const rawOrigin = req.headers.origin;
    if (rawOrigin) {
      res.setHeader('Vary', 'Origin');
      if (isAllowedBrowserOrigin(req)) {
        res.setHeader('Access-Control-Allow-Origin', rawOrigin);
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
      }
    }
    if (req.method === 'OPTIONS') {
      if (!isAllowedBrowserOrigin(req)) {
        res.status(403).end();
        return;
      }
      res.status(204).end();
      return;
    }
    if (
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      !isAllowedBrowserOrigin(req)
    ) {
      res.status(403).json({ error: 'مصدر الطلب غير مصرح به.' });
      return;
    }
    next();
  });

  const mapDept = (c: (typeof CORE_SHEIN_CHANNELS)[number]) => ({
    id: c.id,
    label: c.label,
    kind: c.kind,
    subcategories: (c.subcategories || []).map((s) => ({
      id: s.id,
      label: s.label,
      keyword: s.keyword,
    })),
    brands: (c.brands || []).map((b) => ({
      id: b.id,
      label: b.label,
      keyword: b.keyword,
    })),
  });

  const handleChannels = async (req: Request, res: Response) => {
    try {
      const payload = await getOrComputeHttpPayload({
        cacheKey: 'channels::v1',
        freshMs: 300_000,
        staleMs: 1_200_000,
        maxEntries: 8,
        compute: async () => {
          const trends = await fetchSheinTrendTabs();
          return {
            departments: CORE_SHEIN_CHANNELS.map(mapDept),
            trends: trends.map((t) => ({
              id: t.id,
              label: t.label,
              kind: t.kind,
            })),
          };
        },
      });
      res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=600, stale-while-revalidate=1200');
      sendPrecompressedJson(req, res, payload);
    } catch {
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.json({
        departments: CORE_SHEIN_CHANNELS.map(mapDept),
        trends: [],
      });
    }
  };

  interface CachedHttpPayload {
    raw: Buffer;
    gzip: Buffer;
    etag: string;
    freshUntil: number;
    staleUntil: number;
    isFallback?: boolean;
  }

  const httpResponseCache = new Map<string, CachedHttpPayload>();
  const inflightHttpPayloads = new Map<string, Promise<CachedHttpPayload>>();
  const MAX_HTTP_RESPONSE_CACHE = 260;

  function buildHttpPayload(
    data: unknown,
    freshMs: number,
    staleMs: number,
    isFallback = false
  ): CachedHttpPayload {
    const raw = Buffer.from(JSON.stringify(data), 'utf8');
    const gzip = raw.length >= 1024 ? zlib.gzipSync(raw, { level: 5 }) : raw;
    const etag = `W/"${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`;
    const now = Date.now();
    return {
      raw,
      gzip,
      etag,
      freshUntil: now + freshMs,
      staleUntil: now + Math.max(freshMs, staleMs),
      isFallback,
    };
  }

  function storeHttpPayload(key: string, payload: CachedHttpPayload): void {
    if (payload.isFallback) return;
    if (httpResponseCache.has(key)) {
      httpResponseCache.delete(key);
    } else if (httpResponseCache.size >= MAX_HTTP_RESPONSE_CACHE) {
      const oldestKey = httpResponseCache.keys().next().value;
      if (oldestKey !== undefined) httpResponseCache.delete(oldestKey);
    }
    httpResponseCache.set(key, payload);
  }

  async function getOrComputeHttpPayload(opts: {
    cacheKey: string;
    freshMs: number;
    staleMs: number;
    maxEntries: number;
    compute: () => Promise<unknown>;
    isCacheable?: (data: unknown) => boolean;
  }): Promise<CachedHttpPayload> {
    const now = Date.now();
    const cached = httpResponseCache.get(opts.cacheKey);
    if (cached && now < cached.staleUntil) {
      if (now >= cached.freshUntil && !inflightHttpPayloads.has(opts.cacheKey)) {
        const bgPromise = opts
          .compute()
          .then((data) => {
            const cacheable = opts.isCacheable ? opts.isCacheable(data) : true;
            const built = buildHttpPayload(data, opts.freshMs, opts.staleMs, !cacheable);
            if (cacheable) storeHttpPayload(opts.cacheKey, built);
            return built;
          })
          .catch(() => cached)
          .finally(() => {
            if (inflightHttpPayloads.get(opts.cacheKey) === bgPromise) {
              inflightHttpPayloads.delete(opts.cacheKey);
            }
          });
        inflightHttpPayloads.set(opts.cacheKey, bgPromise);
      }
      return cached;
    }

    const existing = inflightHttpPayloads.get(opts.cacheKey);
    if (existing) return existing;

    const work = opts
      .compute()
      .then((data) => {
        const cacheable = opts.isCacheable ? opts.isCacheable(data) : true;
        const built = buildHttpPayload(data, opts.freshMs, opts.staleMs, !cacheable);
        if (cacheable) storeHttpPayload(opts.cacheKey, built);
        return built;
      })
      .finally(() => {
        if (inflightHttpPayloads.get(opts.cacheKey) === work) {
          inflightHttpPayloads.delete(opts.cacheKey);
        }
      });
    inflightHttpPayloads.set(opts.cacheKey, work);
    return work;
  }

  function sendPrecompressedJson(req: Request, res: Response, payload: CachedHttpPayload): void {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('ETag', payload.etag);
    if (req.headers['if-none-match'] === payload.etag) {
      res.status(304).end();
      return;
    }
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (payload.gzip !== payload.raw && acceptEncoding.includes('gzip')) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(payload.gzip.length));
      res.status(200).end(payload.gzip);
      return;
    }
    res.setHeader('Content-Length', String(payload.raw.length));
    res.status(200).end(payload.raw);
  }

  const handleCatalog = async (req: Request, res: Response) => {
    const channel =
      typeof req.query.channel === 'string' && req.query.channel.trim()
        ? req.query.channel.trim().slice(0, 40)
        : 'all';
    const sub =
      typeof req.query.sub === 'string' && req.query.sub.trim()
        ? req.query.sub.trim().slice(0, 40)
        : '';
    const brand =
      typeof req.query.brand === 'string' && req.query.brand.trim()
        ? req.query.brand.trim().slice(0, 48)
        : '';
    const sort =
      typeof req.query.sort === 'string' && req.query.sort.trim()
        ? req.query.sort.trim().slice(0, 24)
        : 'smart';
    const page = Number.parseInt(String(req.query.page ?? '1'), 10) || 1;
    const cacheKey = `cat::${channel}::${sub}::${brand.toLowerCase()}::${sort}::${page}`;

    try {
      const payload = await getOrComputeHttpPayload({
        cacheKey,
        freshMs: 60_000,
        staleMs: 360_000,
        maxEntries: 120,
        compute: async () => {
          const data = await fetchSheinCatalogPage({ channel, sub, brand, sort, page });
          data.items = applySyncedStockToItems(data.items);
          return data;
        },
        isCacheable: (d) => Boolean(d && typeof d === 'object' && Array.isArray((d as { items?: unknown[] }).items) && (d as { items: unknown[] }).items.length > 0),
      });
      res.setHeader('Cache-Control', 'public, max-age=120, s-maxage=180, stale-while-revalidate=600');
      sendPrecompressedJson(req, res, payload);
    } catch {
      res.status(502).json({
        error: 'تعذر تحميل المنتجات من متجر فندر حالياً. يرجى المحاولة مرة أخرى.',
      });
    }
  };

  const handleProductDetail = async (req: Request, res: Response) => {
    const goodsId = String(req.params.goodsId || '').trim();
    if (!/^\d{4,20}$/.test(goodsId)) {
      res.status(400).json({ error: 'معرف المنتج غير صحيح.' });
      return;
    }

    const forceLiveStock = req.query.liveStock === '1';
    const bypassCache = req.query.fresh === '1';
    try {
      if (!forceLiveStock && !bypassCache) {
        const payload = await getOrComputeHttpPayload({
          cacheKey: `prod::${goodsId}`,
          freshMs: 45_000,
          staleMs: 120_000,
          maxEntries: 100,
          compute: () => fetchSheinProductDetail(goodsId, true, false, false),
          isCacheable: (d) => Boolean(d && typeof d === 'object' && !(d as { isFallback?: boolean }).isFallback),
        });
        if (payload.isFallback) {
          res.setHeader('Cache-Control', 'no-store');
        } else {
          res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=180');
        }
        sendPrecompressedJson(req, res, payload);
        return;
      }

      const detail = await fetchSheinProductDetail(goodsId, true, forceLiveStock, bypassCache);
      // Never cache fallback responses or live-refresh responses in HTTP/browser caches
      res.setHeader('Cache-Control', 'no-store');
      res.json(detail);
    } catch {
      res.setHeader('Cache-Control', 'no-store');
      res.status(502).json({
        error: 'تعذر تحميل تفاصيل المنتج من متجر فندر حالياً. يرجى المحاولة مجدداً.',
      });
    }
  };

  const handleProductPhotoReviews = async (req: Request, res: Response) => {
    const goodsId = String(req.params.goodsId || '').trim();
    if (!/^\d{4,20}$/.test(goodsId)) {
      res.status(400).json({ error: 'معرف المنتج غير صحيح.' });
      return;
    }
    const rawSibs =
      typeof req.query.siblings === 'string' ? req.query.siblings.slice(0, 500) : '';
    const siblingIds = rawSibs
      ? rawSibs
          .split(',')
          .map((s) => s.trim())
          .filter((s) => /^\d{4,20}$/.test(s))
          .slice(0, 16)
      : undefined;

    try {
      const data = await fetchSheinProductPhotoReviews(goodsId, siblingIds);
      if (Array.isArray(data.reviews) && data.reviews.length > 0) {
        res.setHeader('Cache-Control', 'public, max-age=600, s-maxage=900, stale-while-revalidate=1200');
      } else {
        res.setHeader('Cache-Control', 'no-store');
      }
      res.json(data);
    } catch {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ reviews: [], totalPhotos: 0, transientError: true });
    }
  };

  const handleSearch = async (req: Request, res: Response) => {
    const q =
      typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) : '';
    const sort =
      typeof req.query.sort === 'string' && req.query.sort.trim()
        ? req.query.sort.trim().slice(0, 24)
        : 'smart';
    const pageRaw = Number(req.query.page || 1);
    const page =
      Number.isFinite(pageRaw) && pageRaw >= 1
        ? Math.min(500, Math.floor(pageRaw))
        : 1;
    if (!q) {
      res.json({ items: [], suggestions: [], hasMore: false });
      return;
    }

    const cacheKey = `srch::${q.toLowerCase()}::${sort}::${page}`;
    try {
      const payload = await getOrComputeHttpPayload({
        cacheKey,
        freshMs: 60_000,
        staleMs: 240_000,
        maxEntries: 100,
        compute: () => searchSheinLive(q, sort, page),
        isCacheable: (d) => Boolean(d && typeof d === 'object' && Array.isArray((d as { items?: unknown[] }).items) && (d as { items: unknown[] }).items.length > 0),
      });
      res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=300');
      sendPrecompressedJson(req, res, payload);
    } catch {
      res.status(502).json({
        error: 'تعذر البحث في منتجات فندر حالياً. يرجى المحاولة مرة أخرى.',
      });
    }
  };

  app.get('/api/r2/mode', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      receiptMode: getR2AdminToken() ? 'r2' : 'firestore',
    });
  });

  app.get('/api/r2/status', sensitiveApiLimiter, async (req: Request, res: Response) => {
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب الإدارة أولاً.' });
      return;
    }
    if (!caller.isAdmin) {
      res.status(403).json({ error: 'هذا الإجراء مخصص لحساب الإدارة فقط.' });
      return;
    }
    res.json({
      configured: Boolean(getR2AdminToken()),
      workerUrl: R2_WORKER_URL,
    });
  });

  app.post('/api/r2/upload', sensitiveApiLimiter, async (req: Request, res: Response) => {
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب موثق لرفع الصورة.' });
      return;
    }

    r2UploadMiddleware.single('file')(req, res, async (uploadErr: unknown) => {
      if (uploadErr) {
        const msg = uploadErr instanceof Error ? uploadErr.message : '';
        if (msg === 'INVALID_IMAGE_TYPE') {
          res.status(400).json({ error: 'يرجى رفع صورة بصيغة JPG أو PNG أو WebP فقط.' });
          return;
        }
        res.status(400).json({ error: 'حجم الصورة يتجاوز الحد المسموح به (5 ميجابايت).' });
        return;
      }

      const purposeRaw = typeof req.body?.purpose === 'string' ? req.body.purpose.trim() : 'receipt';
      const purpose =
        purposeRaw === 'product'
          ? 'product'
          : purposeRaw === 'review'
            ? 'review'
            : 'receipt';
      if (purpose === 'product' && !caller.isAdmin) {
        res.status(403).json({ error: 'غير مصرح لك برفع صور المنتجات. الصلاحية للإدارة فقط.' });
        return;
      }

      const file = req.file;
      if (!file || !file.buffer || file.buffer.byteLength === 0) {
        res.status(400).json({ error: 'لم يتم إرفاق أي ملف صورة للرفع.' });
        return;
      }

      if (purpose === 'receipt' && file.buffer.byteLength >= 100 * 1024) {
        res.status(400).json({
          error: 'يجب أن يكون حجم صورة إيصال العربون أقل من 100 كيلوبايت قبل الرفع.',
        });
        return;
      }

      const detected = detectImageSignature(file.buffer);
      if (!detected) {
        res.status(400).json({
          error: 'محتوى الملف لا يطابق صورة حقيقية بصيغة JPG أو PNG أو WebP.',
        });
        return;
      }

      const r2Token = getR2AdminToken();
      if (!r2Token) {
        res.status(503).json({
          code: 'R2_NOT_CONFIGURED',
          fallback: purpose === 'receipt' || purpose === 'review' ? 'firestore' : undefined,
          error:
            purpose === 'receipt' || purpose === 'review'
              ? 'جاري الحفظ الآمن البديل للصورة.'
              : 'خدمة تخزين الصور R2 غير مهيأة بعد: يرجى ضبط R2_ADMIN_TOKEN في متغيرات البيئة على الخادم.',
        });
        return;
      }

      try {
        const safePrefix =
          purpose === 'product' ? 'product' : purpose === 'review' ? 'review' : 'receipt';
        const randTag = crypto.randomBytes(4).toString('hex');
        const safeFilename = `${safePrefix}-${Date.now()}-${randTag}.${detected.ext}`;

        const form = new FormData();
        const blob = new Blob([new Uint8Array(file.buffer)], { type: detected.mime });
        form.append('file', blob, safeFilename);

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15_000);
        let workerRes: globalThis.Response;
        try {
          workerRes = await fetch(`${R2_WORKER_URL}/upload`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${r2Token}`,
            },
            body: form,
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }

        const rawText = await workerRes.text();
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          parsed = {};
        }

        if (!workerRes.ok) {
          res.status(workerRes.status >= 400 && workerRes.status < 500 ? workerRes.status : 502).json({
            code: 'R2_UNAVAILABLE',
            error:
              typeof parsed.error === 'string' && parsed.error
                ? parsed.error
                : 'تعذر رفع الصورة إلى Cloudflare R2.',
          });
          return;
        }

        const normalized = normalizeR2ImageUrl({
          key: typeof parsed.key === 'string' ? parsed.key : undefined,
          url: typeof parsed.url === 'string' ? parsed.url : undefined,
        });

        if (!normalized.url || !normalized.url.startsWith(`${R2_WORKER_URL}/image/`)) {
          res.status(502).json({
            code: 'R2_UNAVAILABLE',
            error: 'استجابة خادم الصور R2 لا تحتوي على رابط صالح.',
          });
          return;
        }

        res.json({
          success: true,
          key: normalized.key,
          url: normalized.url,
          size: file.buffer.byteLength,
        });
      } catch {
        res.status(502).json({
          code: 'R2_UNAVAILABLE',
          error: 'تعذر الاتصال بخادم صور Cloudflare R2 حالياً.',
        });
      }
    });
  });

  app.delete('/api/r2/delete', sensitiveApiLimiter, async (req: Request, res: Response) => {
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب الإدارة أولاً.' });
      return;
    }
    if (!caller.isAdmin) {
      res.status(403).json({ error: 'حذف الصور متاح لحساب الإدارة فقط.' });
      return;
    }

    const rawKey = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
    const cleanKey = rawKey.replace(/^\/+/, '');
    if (!cleanKey || cleanKey.length > 300 || cleanKey.includes('..') || !/^[a-zA-Z0-9_.\-\/]+$/.test(cleanKey)) {
      res.status(400).json({ error: 'مفتاح الصورة غير صالح.' });
      return;
    }

    const r2Token = getR2AdminToken();
    if (!r2Token) {
      res.status(503).json({
        error: 'خدمة تخزين الصور R2 غير مهيأة بعد: يرجى ضبط R2_ADMIN_TOKEN في الخادم.',
      });
      return;
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      let workerRes: globalThis.Response;
      try {
        workerRes = await fetch(`${R2_WORKER_URL}/delete`, {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${r2Token}`,
          },
          body: JSON.stringify({ key: cleanKey }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (!workerRes.ok) {
        res.status(502).json({ error: 'تعذر حذف الصورة من Cloudflare R2.' });
        return;
      }

      res.json({ success: true, key: cleanKey });
    } catch {
      res.status(502).json({ error: 'تعذر الاتصال بخادم Cloudflare R2 لحذف الصورة.' });
    }
  });

  // iOS Home Screen Standalone PWA Google Sign-In Handoff (RAM-only, single-use, 3-minute TTL)
  const pwaHandoffLimiter = createRateLimiter('pwaHandoff', 60, 60_000);
  const PWA_TOKEN_ID_RE = /^[A-Za-z0-9_-]{32,96}$/;

  app.post('/api/auth/pwa-handoff/init', pwaHandoffLimiter, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    pruneExpiredPwaAuthHandoffs();

    const rawSid = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
    const rawSecret = typeof req.body?.claimSecret === 'string' ? req.body.claimSecret.trim() : '';

    const sessionId = PWA_TOKEN_ID_RE.test(rawSid)
      ? rawSid
      : crypto.randomBytes(24).toString('base64url');
    const claimSecret = PWA_TOKEN_ID_RE.test(rawSecret)
      ? rawSecret
      : crypto.randomBytes(24).toString('base64url');

    if (pwaAuthHandoffStore.has(sessionId)) {
      res.status(409).json({ error: 'جلسة تسجيل الدخول مستخدمة مسبقاً.' });
      return;
    }

    if (pwaAuthHandoffStore.size >= MAX_PWA_AUTH_HANDOFFS) {
      const oldestKey = pwaAuthHandoffStore.keys().next().value;
      if (oldestKey) pwaAuthHandoffStore.delete(oldestKey);
    }

    pwaAuthHandoffStore.set(sessionId, {
      sessionId,
      claimSecret,
      status: 'pending',
      createdAt: Date.now(),
    });

    res.json({ ok: true, sessionId, claimSecret, expiresInSec: 180 });
  });

  app.post('/api/auth/pwa-handoff/complete', pwaHandoffLimiter, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    pruneExpiredPwaAuthHandoffs();

    const verifiedUser = await requireVerifiedFirebaseUser(req);
    if (!verifiedUser) {
      res.status(401).json({ error: 'يرجى إكمال تسجيل الدخول بحساب Google الموثّق أولاً.' });
      return;
    }

    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
    const idToken = typeof req.body?.idToken === 'string' ? req.body.idToken.trim() : '';
    const accessToken = typeof req.body?.accessToken === 'string' ? req.body.accessToken.trim() : '';

    if (!PWA_TOKEN_ID_RE.test(sessionId)) {
      res.status(400).json({ error: 'معرف الجلسة غير صالح.' });
      return;
    }
    if ((!idToken && !accessToken) || idToken.length > 4096 || accessToken.length > 4096) {
      res.status(400).json({ error: 'بيانات توثيق Google غير مكتملة.' });
      return;
    }

    const record = pwaAuthHandoffStore.get(sessionId);
    if (!record || Date.now() - record.createdAt > PWA_AUTH_HANDOFF_TTL_MS) {
      pwaAuthHandoffStore.delete(sessionId);
      res.status(404).json({ error: 'انتهت صلاحية جلسة تسجيل الدخول. يرجى المحاولة مجدداً من التطبيق.' });
      return;
    }
    if (record.status !== 'pending') {
      res.status(409).json({ error: 'تم إكمال جلسة تسجيل الدخول مسبقاً.' });
      return;
    }

    record.status = 'ready';
    record.idToken = idToken || undefined;
    record.accessToken = accessToken || undefined;
    res.json({ ok: true });
  });

  app.post('/api/auth/pwa-handoff/claim', pwaHandoffLimiter, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    pruneExpiredPwaAuthHandoffs();

    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
    const claimSecret = typeof req.body?.claimSecret === 'string' ? req.body.claimSecret.trim() : '';

    if (!PWA_TOKEN_ID_RE.test(sessionId) || !PWA_TOKEN_ID_RE.test(claimSecret)) {
      res.status(400).json({ status: 'invalid' });
      return;
    }

    const record = pwaAuthHandoffStore.get(sessionId);
    if (!record || Date.now() - record.createdAt > PWA_AUTH_HANDOFF_TTL_MS) {
      pwaAuthHandoffStore.delete(sessionId);
      res.status(404).json({ status: 'expired' });
      return;
    }

    if (!timingSafeSecretEqual(record.claimSecret, claimSecret)) {
      res.status(403).json({ status: 'forbidden' });
      return;
    }

    if (record.status !== 'ready') {
      res.json({ status: 'pending' });
      return;
    }

    const payload = {
      status: 'ready',
      idToken: record.idToken || '',
      accessToken: record.accessToken || '',
    };
    pwaAuthHandoffStore.delete(sessionId);
    res.json(payload);
  });

  app.get('/api/vndr/channels', handleChannels);
  app.get('/api/vndr/catalog', handleCatalog);
  app.get('/api/vndr/product/:goodsId/reviews', handleProductPhotoReviews);
  app.get('/api/vndr/product/:goodsId', handleProductDetail);
  app.get('/api/vndr/search', handleSearch);

  const visualSearchLimiter = createRateLimiter('visualSearch', 18, 60_000);

  app.post('/api/vndr/visual-search', visualSearchLimiter, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      await new Promise<void>((resolve, reject) => {
        r2UploadMiddleware.single('image')(req, res, (err: unknown) => {
          if (err) reject(err);
          else resolve();
        });
      });
    } catch (uploadErr) {
      const msg = uploadErr instanceof Error ? uploadErr.message : '';
      if (msg === 'INVALID_IMAGE_TYPE') {
        res.status(400).json({ error: 'يرجى اختيار صورة صالحة بصيغة JPG أو PNG أو WebP.' });
        return;
      }
      res.status(400).json({ error: 'حجم الصورة كبير جداً (الحد الأقصى 5 ميغابايت).' });
      return;
    }

    const file = req.file;
    if (!file || !file.buffer || file.buffer.byteLength === 0) {
      res.status(400).json({ error: 'يرجى إرفاق صورة للبحث عن منتجات مشابهة.' });
      return;
    }

    const detected = detectImageSignature(file.buffer);
    if (!detected) {
      res.status(400).json({
        error: 'محتوى الملف لا يطابق صورة صالحة بصيغة JPG أو PNG أو WebP.',
      });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'خدمة البحث بالصور غير مفعلة حالياً على الخادم. يرجى التأكد من تفعيل مفتاح الخدمة.',
      });
      return;
    }

    // Fast repeat-image cache (returns instantly without another Gemini or catalog call)
    const imageHash = crypto.createHash('sha256').update(file.buffer).digest('hex');
    const cachedVisual = getVisualSearchCache(imageHash);
    if (cachedVisual) {
      const cachedItems = Array.isArray(cachedVisual.items)
        ? applySyncedStockToItems(cachedVisual.items as any[])
        : [];
      res.json({ ...cachedVisual, items: cachedItems });
      return;
    }

    // Always query by relevance ('default') first so the closest visually similar products appear at the top.
    const visualSearchSort = 'default';

    const allowedChannels = CORE_SHEIN_CHANNELS.map((c) => c.id);

    const primaryModel =
      (process.env.GEMINI_MODEL || DEFAULT_GEMINI_VISUAL_MODEL).trim() ||
      DEFAULT_GEMINI_VISUAL_MODEL;

    const imageBase64 = file.buffer.toString('base64');
    const createVisualInteraction = (model: string) =>
      ai.interactions.create({
        model,
        store: false,
        system_instruction:
          'You are a precision e-commerce visual product matcher for an Arabic store in Iraq. ' +
          'Analyze the photo carefully (garment/item type, brand logo/printed text/code, exact primary & secondary colors, fabric/material, pattern, cut, sleeves/collar/heel/strap details). ' +
          'Produce 3 tiered English search queries optimized for live catalog search (exact -> medium -> broad) plus one natural Arabic query. ' +
          'Never mention external marketplace names like SHEIN or Amazon.',
        input: [
          {
            type: 'image',
            mime_type: detected.mime,
            data: imageBase64,
          },
          {
            type: 'text',
            text: `Identify the exact product in this image and output structured search fields + closest categoryId from: ${allowedChannels.join(', ')}.`,
          },
        ],
        generation_config: {
          thinking_level:
            model === 'gemini-3.5-flash-lite' || model === 'gemini-helium'
              ? 'minimal'
              : 'low',
        },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              arabicSummary: {
                type: 'string',
                description: 'Natural short Arabic description of the product (3 to 8 words).',
              },
              itemTypeEn: {
                type: 'string',
                description: 'Exact English product type (e.g. pleated midi dress, wireless earbuds, crossbody bag).',
              },
              itemTypeAr: {
                type: 'string',
                description: 'Exact Arabic product type.',
              },
              primaryColor: {
                type: 'string',
                description: 'Main color in English (e.g. beige, black, burgundy).',
              },
              secondaryColor: {
                type: 'string',
                description: 'Secondary accent color in English, or empty string.',
              },
              materialPattern: {
                type: 'string',
                description: 'Visible fabric/material and pattern in English (e.g. satin floral, ribbed knit, leather quilted).',
              },
              cutDetails: {
                type: 'string',
                description: 'Key cut/silhouette details in English (e.g. long sleeve v-neck belted, chunky heel, gold buckle).',
              },
              brandOrText: {
                type: 'string',
                description: 'Any visible brand name, logo text, or printed code/SKU on the product, or empty string.',
              },
              exactQueryEn: {
                type: 'string',
                description: 'Tier 1 VERY exact English query: brand/text (if visible) + item type + key details + color + material/pattern (4 to 8 words).',
              },
              mediumQueryEn: {
                type: 'string',
                description: 'Tier 2 medium English query: item type + color + style/cut (3 to 5 words).',
              },
              broadQueryEn: {
                type: 'string',
                description: 'Tier 3 broad English fallback query for similar alternatives (2 to 4 words).',
              },
              primaryQueryAr: {
                type: 'string',
                description: 'Best 2 to 4 word Arabic shopping query (type + color/gender).',
              },
              categoryId: {
                type: 'string',
                description: 'Closest matching channel ID from the allowed list.',
              },
              attributes: {
                type: 'array',
                items: { type: 'string' },
                description: '2 to 4 concise Arabic product attributes (color, material, cut/style).',
              },
            },
            required: [
              'arabicSummary',
              'itemTypeEn',
              'itemTypeAr',
              'primaryColor',
              'secondaryColor',
              'materialPattern',
              'cutDetails',
              'brandOrText',
              'exactQueryEn',
              'mediumQueryEn',
              'broadQueryEn',
              'primaryQueryAr',
              'categoryId',
              'attributes',
            ],
          },
        },
      });

    try {
      let usedModel = primaryModel;
      let interaction;
      try {
        interaction = await createVisualInteraction(primaryModel);
      } catch (primaryErr) {
        if (
          isGeminiQuotaExhaustedError(primaryErr) &&
          primaryModel !== FALLBACK_GEMINI_VISUAL_MODEL
        ) {
          usedModel = FALLBACK_GEMINI_VISUAL_MODEL;
          interaction = await createVisualInteraction(FALLBACK_GEMINI_VISUAL_MODEL);
        } else {
          throw primaryErr;
        }
      }
      console.log(`[visual-search] model=${usedModel}`);

      const rawJsonText = (interaction.output_text || '').trim();
      let parsed: {
        arabicSummary?: string;
        itemTypeEn?: string;
        itemTypeAr?: string;
        primaryColor?: string;
        secondaryColor?: string;
        materialPattern?: string;
        cutDetails?: string;
        brandOrText?: string;
        exactQueryEn?: string;
        mediumQueryEn?: string;
        broadQueryEn?: string;
        primaryQueryAr?: string;
        categoryId?: string;
        attributes?: string[];
      } = {};
      try {
        parsed = JSON.parse(rawJsonText);
      } catch {
        const match = rawJsonText.match(/\{[\s\S]*\}/);
        if (match) {
          parsed = JSON.parse(match[0]);
        }
      }

      const cleanStr = (v: unknown, maxLen: number): string =>
        typeof v === 'string'
          ? v
              .replace(/شي\s*[إاأ]ن|shein/gi, '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, maxLen)
          : '';

      const exactQueryEn = cleanStr(parsed.exactQueryEn, 96);
      const mediumQueryEn = cleanStr(parsed.mediumQueryEn, 80);
      const broadQueryEn = cleanStr(parsed.broadQueryEn, 64);
      const primaryQueryAr = cleanStr(parsed.primaryQueryAr, 80);
      const brandOrText = cleanStr(parsed.brandOrText, 48);
      const primaryColor = cleanStr(parsed.primaryColor, 32).toLowerCase();
      const secondaryColor = cleanStr(parsed.secondaryColor, 32).toLowerCase();
      const itemTypeEn = cleanStr(parsed.itemTypeEn, 64).toLowerCase();
      const itemTypeAr = cleanStr(parsed.itemTypeAr, 64);
      const materialPattern = cleanStr(parsed.materialPattern, 64).toLowerCase();
      const cutDetails = cleanStr(parsed.cutDetails, 64).toLowerCase();

      const arabicSummary =
        cleanStr(parsed.arabicSummary, 100) || primaryQueryAr || itemTypeAr || 'منتج مطابق للصورة';
      const categoryId = allowedChannels.includes(String(parsed.categoryId || ''))
        ? String(parsed.categoryId)
        : 'all';
      const attributes = Array.isArray(parsed.attributes)
        ? parsed.attributes
            .map((a) => cleanStr(a, 32))
            .filter(Boolean)
            .slice(0, 4)
        : [];

      // Deduplicated tiered live queries: exact EN -> medium EN -> Arabic -> broad EN fallback
      const primaryTierQueries: Array<{ q: string; tier: 'exact' | 'medium' | 'ar'; weight: number }> = [];
      const seenQ = new Set<string>();
      const pushTierQ = (q: string, tier: 'exact' | 'medium' | 'ar', weight: number) => {
        const clean = q.trim();
        if (!clean) return;
        const k = clean.toLowerCase();
        if (seenQ.has(k)) return;
        seenQ.add(k);
        primaryTierQueries.push({ q: clean, tier, weight });
      };
      if (exactQueryEn) pushTierQ(exactQueryEn, 'exact', 170);
      if (mediumQueryEn) pushTierQ(mediumQueryEn, 'medium', 125);
      if (primaryQueryAr) pushTierQ(primaryQueryAr, 'ar', 115);
      if (primaryTierQueries.length === 0 && broadQueryEn) {
        pushTierQ(broadQueryEn, 'medium', 100);
      }

      if (primaryTierQueries.length === 0) {
        res.status(422).json({
          error: 'لم نتمكن من التعرف على منتج واضح في هذه الصورة. يرجى تجربة صورة أوضح للمنتج.',
        });
        return;
      }

      // Execute tiered queries directly against live full SHEIN Kuwait catalog
      const primaryRuns = await Promise.allSettled(
        primaryTierQueries.map((entry, idx) =>
          searchSheinLive(entry.q, visualSearchSort, 1, {
            limit: 44,
            skipSuggestions: idx > 0,
          })
        )
      );

      const scoreMap = new Map<
        string,
        { item: any; score: number; hitExact: boolean; hitCount: number }
      >();
      const seenSpus = new Set<string>();
      const suggestionSet = new Set<string>();
      let anyHasMore = false;

      const attrTokens = Array.from(
        new Set(
          `${brandOrText} ${itemTypeEn} ${primaryColor} ${secondaryColor} ${materialPattern} ${cutDetails}`
            .toLowerCase()
            .split(/[\s,/+-]+/)
            .filter((t) => t.length >= 3)
        )
      );
      const brandLow = brandOrText.toLowerCase();

      const computeAttrBonus = (item: any): number => {
        const hay = `${item?.name || ''} ${item?.subBrand || ''} ${item?.categoryName || ''} ${item?.sku || ''}`.toLowerCase();
        let bonus = 0;
        if (brandLow && brandLow.length >= 2) {
          if (hay.includes(brandLow)) bonus += 95;
        }
        if (primaryColor && hay.includes(primaryColor)) bonus += 24;
        if (secondaryColor && hay.includes(secondaryColor)) bonus += 12;
        let matchedAttr = 0;
        for (const tk of attrTokens) {
          if (hay.includes(tk)) matchedAttr++;
        }
        bonus += Math.min(60, matchedAttr * 10);
        return bonus;
      };

      primaryRuns.forEach((run, runIdx) => {
        if (run.status !== 'fulfilled') return;
        const meta = primaryTierQueries[runIdx];
        if (run.value.hasMore) anyHasMore = true;
        (run.value.suggestions || []).forEach((s) => {
          const cleanS = cleanStr(s, 48);
          if (cleanS) suggestionSet.add(cleanS);
        });
        (run.value.items || []).forEach((item, itemIdx) => {
          if (!item || !item.goodsId) return;
          const prev = scoreMap.get(item.goodsId);
          const posScore = meta.weight - Math.min(58, itemIdx * 1.4);
          if (prev) {
            prev.score += posScore + 55; // Strong multi-query consensus boost
            prev.hitCount += 1;
            if (meta.tier === 'exact') prev.hitExact = true;
          } else {
            const spuKey = String(item.sku || '').slice(0, 14);
            if (spuKey && seenSpus.has(spuKey) && scoreMap.size > 40) return;
            if (spuKey) seenSpus.add(spuKey);
            scoreMap.set(item.goodsId, {
              item,
              score: posScore + computeAttrBonus(item),
              hitExact: meta.tier === 'exact' && itemIdx < 16,
              hitCount: 1,
            });
          }
        });
      });

      // Stage 3 broad fill for similar alternatives when exact/medium hits are sparse
      if (
        scoreMap.size < 28 &&
        broadQueryEn &&
        !seenQ.has(broadQueryEn.toLowerCase())
      ) {
        try {
          const broadRes = await searchSheinLive(broadQueryEn, visualSearchSort, 1, {
            limit: 44,
            skipSuggestions: true,
          });
          if (broadRes.hasMore) anyHasMore = true;
          (broadRes.suggestions || []).forEach((s) => {
            const cleanS = cleanStr(s, 48);
            if (cleanS) suggestionSet.add(cleanS);
          });
          (broadRes.items || []).forEach((item, itemIdx) => {
            if (!item || !item.goodsId || scoreMap.has(item.goodsId)) return;
            scoreMap.set(item.goodsId, {
              item,
              score: 60 - Math.min(48, itemIdx) + Math.min(25, computeAttrBonus(item)),
              hitExact: false,
              hitCount: 1,
            });
          });
        } catch {
          // Keep primary matches if fallback broad search fails
        }
      }

      let rankedEntries = Array.from(scoreMap.values())
        .sort((a, b) => b.score - a.score)
        .slice(0, 120);

      // Optional fast text-only rerank of top 14 candidates (quota-safe fallback to attribute ranking on 429/timeout)
      if (rankedEntries.length >= 4) {
        try {
          const topSlice = rankedEntries.slice(0, 14);
          const candidateLines = topSlice.map((e, idx) => ({
            i: idx,
            id: String(e.item.goodsId),
            t: String(e.item.name || '').slice(0, 90),
            b: String(e.item.subBrand || ''),
          }));
          const rerankPrompt =
            `Target product: ${itemTypeEn} | Brand/text: ${brandOrText || 'none'} | Colors: ${primaryColor} ${secondaryColor} | Pattern/material: ${materialPattern} | Details: ${cutDetails}. ` +
            `Return the indices ordered best-match-first based on exact item type, brand, color, and details. Candidates: ${JSON.stringify(candidateLines)}`;
          const rerankPromise = ai.interactions.create({
            model: usedModel,
            store: false,
            system_instruction: 'Return ONLY JSON { "order": [indices] } ordering closest matching products first.',
            input: rerankPrompt,
            generation_config: {
              thinking_level: usedModel === 'gemini-3.5-flash-lite' ? 'minimal' : 'low',
            },
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: {
                type: 'object',
                properties: {
                  order: {
                    type: 'array',
                    items: { type: 'integer' },
                  },
                },
                required: ['order'],
              },
            },
          });
          const rerankOut = await Promise.race([
            rerankPromise,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 3200)),
          ]);
          if (rerankOut && rerankOut.output_text) {
            const rJson = JSON.parse(rerankOut.output_text.trim()) as { order?: number[] };
            if (Array.isArray(rJson.order) && rJson.order.length > 0) {
              const pickedIdx = new Set<number>();
              const reorderedTop: typeof rankedEntries = [];
              for (const idx of rJson.order) {
                if (Number.isInteger(idx) && idx >= 0 && idx < topSlice.length && !pickedIdx.has(idx)) {
                  pickedIdx.add(idx);
                  reorderedTop.push(topSlice[idx]);
                }
              }
              for (let idx = 0; idx < topSlice.length; idx++) {
                if (!pickedIdx.has(idx)) reorderedTop.push(topSlice[idx]);
              }
              rankedEntries = [...reorderedTop, ...rankedEntries.slice(14)];
            }
          }
        } catch {
          // Graceful instant fallback to deterministic attribute-match ranking
        }
      }

      // Mark top closest matches vs similar alternatives cleanly
      const exactThreshold = rankedEntries[0] ? Math.max(155, rankedEntries[0].score * 0.68) : 160;
      const taggedItems = rankedEntries.map((e, idx) => ({
        ...e.item,
        matchTier:
          (idx < 12 && (e.hitExact || e.hitCount >= 2 || e.score >= exactThreshold))
            ? 'exact'
            : 'similar',
      }));

      const syncedItems = await verifyItemsLiveStockFast(taggedItems, 2200);
      const exactCount = syncedItems.filter((it: any) => it.matchTier === 'exact').length;

      const alternativeQueries = Array.from(
        new Set([primaryQueryAr, mediumQueryEn, broadQueryEn, ...Array.from(suggestionSet)].filter(Boolean))
      ).slice(0, 6);

      const searchQueries = Array.from(
        new Set([exactQueryEn, mediumQueryEn, primaryQueryAr, broadQueryEn].filter(Boolean))
      ).slice(0, 3);

      const responsePayload = {
        summary: arabicSummary,
        primaryQuery: exactQueryEn || primaryQueryAr || mediumQueryEn || broadQueryEn,
        brandDetected: brandOrText || '',
        searchQueries,
        alternativeQueries,
        attributes,
        categoryId,
        exactCount,
        items: syncedItems,
        totalFound: syncedItems.length,
        hasMore: anyHasMore && searchQueries.length > 0,
        suggestions: alternativeQueries,
      };
      setVisualSearchCache(imageHash, responsePayload);
      res.json(responsePayload);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : '';
      if (isGeminiQuotaExhaustedError(err)) {
        res.status(429).json({
          error: 'تم تجاوز حد طلبات البحث بالصور مؤقتاً. يرجى المحاولة بعد قليل.',
        });
        return;
      }
      if (/403|PERMISSION_DENIED|API_KEY_INVALID/i.test(errMsg)) {
        res.status(503).json({
          error: 'تعذر التحقق من صلاحية خدمة تحليل الصور حالياً.',
        });
        return;
      }
      res.status(502).json({
        error: 'تعذر تحليل الصورة والبحث عنها حالياً. يرجى المحاولة بصورة أخرى أو بعد لحظات.',
      });
    }
  });

  const stockSyncLimiter = createRateLimiter('stockSync', 240, 60_000);

  app.post('/api/vndr/stock/sync', stockSyncLimiter, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const rawIds = Array.isArray(req.body?.goodsIds) ? req.body.goodsIds : [];
    const forceFresh = req.body?.force === true;
    const ids = Array.from(
      new Set(
        rawIds
          .map((x: unknown) => String(x || '').trim())
          .filter((id: string) => /^\d{4,20}$/.test(id))
      )
    ).slice(0, 30) as string[];

    if (ids.length === 0) {
      res.json({ stock: {} });
      return;
    }

    try {
      const stock = await syncBatchLiveStock(ids, forceFresh);
      res.json({ stock });
    } catch (err) {
      console.info('[/api/vndr/stock/sync] batch skipped:', err instanceof Error ? err.message : err);
      res.json({ stock: {} });
    }
  });

  const handleCheckStockRequest = async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const forceRefresh =
      body.forceRefresh === true ||
      body.force === true ||
      req.query.forceRefresh === 'true' ||
      req.query.force === 'true';

    // Mode A: Batch cart/checkout validation (`items[]`) — strict Graceful Fallback on timeout/errors
    if (Array.isArray(body.items)) {
      const rawItems = body.items.slice(0, 40).map((entry: unknown) => {
        const it = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
        return {
          goodsId: String(it.goodsId ?? it.productId ?? '').trim(),
          skuCode: String(it.skuCode ?? it.sku ?? '').trim().slice(0, 40),
          size: String(it.size ?? '').trim().slice(0, 60),
          colorName: String(it.colorName ?? '').trim().slice(0, 60),
          name: String(it.name ?? '').trim().slice(0, 120),
          quantity: Math.max(1, Math.min(99, Math.trunc(Number(it.quantity) || 1))),
        };
      });
      const validItems = rawItems.filter((it) => /^\d{4,20}$/.test(it.goodsId));
      if (validItems.length === 0) {
        res.status(400).json({
          ok: false,
          allAvailable: false,
          error: 'معرّفات المنتجات غير صالحة للتحقق من المخزون.',
        });
        return;
      }

      const buildFallbackResponse = (reason: string) => {
        console.info(`[/api/check-stock] Graceful fallback (${reason}) for ${validItems.length} items`);
        return {
          ok: true,
          allAvailable: true,
          fromCache: false,
          verificationFailed: true,
          fallback: true,
          items: validItems.map((it) => ({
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
          stockByGoodsId: {},
        };
      };

      try {
        const result = await Promise.race([
          checkCartStockBatch(validItems, forceRefresh),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 4950)),
        ]);
        if (!result) {
          res.json(buildFallbackResponse('timeout'));
          return;
        }
        res.json(result);
      } catch (err) {
        console.info('[/api/check-stock] batch fallback:', err instanceof Error ? err.message : err);
        res.json(buildFallbackResponse('error'));
      }
      return;
    }

    // Mode B: Single product + optional sibling color options check
    const rawGoodsId = String(body.goodsId ?? req.query.goodsId ?? '').trim();
    if (!/^\d{4,20}$/.test(rawGoodsId)) {
      res.status(400).json({
        ok: false,
        error: 'معرّف المنتج غير صحيح.',
      });
      return;
    }
    const rawColorIds = Array.isArray(body.colorGoodsIds) ? body.colorGoodsIds : [];
    const colorGoodsIds = rawColorIds
      .map((x: unknown) => String(x || '').trim())
      .filter((id: string) => /^\d{4,20}$/.test(id))
      .slice(0, 8);

    try {
      const result = await Promise.race([
        checkProductStockRealtime({
          goodsId: rawGoodsId,
          forceRefresh,
          colorGoodsIds,
        }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4950)),
      ]);
      if (!result) {
        console.info(`[/api/check-stock] single product timeout goodsId=${rawGoodsId}`);
        res.status(forceRefresh ? 504 : 200).json({
          ok: false,
          fromCache: false,
          staleFallback: !forceRefresh,
          stock: null,
          colorStocks: {},
          error: 'انتهى وقت التحقق اللحظي من المخزون.',
        });
        return;
      }
      res.json(result);
    } catch (err) {
      console.info(`[/api/check-stock] single product error goodsId=${rawGoodsId}:`, err instanceof Error ? err.message : err);
      res.status(forceRefresh ? 502 : 200).json({
        ok: false,
        fromCache: false,
        staleFallback: !forceRefresh,
        stock: null,
        colorStocks: {},
        error: 'تعذر التحقق من المخزون حالياً.',
      });
    }
  };

  app.post('/api/check-stock', stockSyncLimiter, handleCheckStockRequest);
  app.get('/api/check-stock', stockSyncLimiter, handleCheckStockRequest);

  app.post('/api/vndr/verify-prices', sensitiveApiLimiter, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول للتحقق من الأسعار.' });
      return;
    }
    const rawIds = Array.isArray(req.body?.goodsIds) ? req.body.goodsIds : [];
    const ids = Array.from(
      new Set(
        rawIds
          .map((x: unknown) => String(x || '').trim())
          .filter((id: string) => /^\d{4,20}$/.test(id))
      )
    ).slice(0, 40) as string[];

    const prices: Record<
      string,
      {
        priceUsd: number;
        originalPriceUsd: number | null;
        priceIqd: number;
        originalPriceIqd: number | null;
        inStock: boolean;
        stockCount?: number;
        sizes?: Array<{
          id: string;
          name: string;
          skuCode: string;
          stock: number;
          inStock: boolean;
          priceUsd?: number | null;
          originalPriceUsd?: number | null;
          priceIqd?: number | null;
          originalPriceIqd?: number | null;
        }>;
      }
    > = {};
    const missingIds: string[] = [];
    for (const gid of ids) {
      const info = getIndexedCatalogItemPrice(gid);
      if (info) {
        prices[gid] = { ...info };
      } else {
        missingIds.push(gid);
      }
    }

    const liveStockPromise = syncBatchLiveStock(ids, true);

    if (missingIds.length > 0) {
      const fetchMissing = Promise.allSettled(
        missingIds.slice(0, 12).map(async (gid) => {
          const detail = await fetchSheinProductDetail(gid, true, true);
          if (detail && detail.priceUsd > 0) {
            const extraRate = getCategoryExtraSurchargeRate({
              catId: detail.catId,
              categoryName: detail.categoryName,
              name: detail.name,
              extraSurchargeRate: detail.extraSurchargeRate,
            });
            const disc = calculateDiscountInfo(
              detail.priceUsd,
              detail.originalPriceUsd,
              gid,
              extraRate
            );
            prices[gid] = {
              priceUsd: detail.priceUsd,
              originalPriceUsd: detail.originalPriceUsd,
              priceIqd: disc.priceIqd,
              originalPriceIqd: disc.originalPriceIqd,
              inStock: detail.inStock !== false,
              stockCount: detail.stockCount,
              sizes: detail.sizes.map((s) => ({
                id: s.id,
                name: s.name,
                skuCode: s.skuCode,
                stock: s.stock,
                inStock: s.inStock,
                priceUsd: s.priceUsd,
                originalPriceUsd: s.originalPriceUsd ?? null,
                priceIqd: s.priceIqd ?? null,
                originalPriceIqd: s.originalPriceIqd ?? null,
              })),
            };
          }
        })
      );
      await Promise.race([
        fetchMissing,
        new Promise<void>((resolve) => setTimeout(resolve, 3500)),
      ]);
    }

    const liveStockMap = await Promise.race([
      liveStockPromise,
      new Promise<Record<string, never>>((resolve) => setTimeout(() => resolve({}), 4500)),
    ]);

    for (const gid of ids) {
      const live = liveStockMap[gid];
      if (!live) continue;
      if (prices[gid]) {
        const existingSizes = Array.isArray(prices[gid].sizes) ? prices[gid].sizes! : [];
        prices[gid].inStock = live.inStock;
        prices[gid].stockCount = live.stockCount;
        prices[gid].sizes = live.sizes.map((ls) => {
          const matched = existingSizes.find(
            (es) =>
              (ls.skuCode && es.skuCode === ls.skuCode) ||
              (ls.id && es.id === ls.id) ||
              (ls.name && es.name === ls.name)
          );
          return matched
            ? {
                ...ls,
                priceUsd: matched.priceUsd ?? null,
                originalPriceUsd: matched.originalPriceUsd ?? null,
                priceIqd: matched.priceIqd ?? null,
                originalPriceIqd: matched.originalPriceIqd ?? null,
              }
            : ls;
        });
      } else {
        prices[gid] = {
          priceUsd: 0,
          originalPriceUsd: null,
          priceIqd: 0,
          originalPriceIqd: null,
          inStock: live.inStock,
          stockCount: live.stockCount,
          sizes: live.sizes,
        };
      }
    }

    res.json({ prices });
  });

  app.post('/api/admin/shein-cart-link', sensitiveApiLimiter, async (req: Request, res: Response) => {
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب الإدارة أولاً.' });
      return;
    }
    if (!caller.isAdmin) {
      res.status(403).json({ error: 'هذه الميزة مخصصة لحساب الإدارة فقط.' });
      return;
    }

    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    if (rawItems.length === 0 || rawItems.length > 100) {
      res.status(400).json({ error: 'عدد المنتجات في هذا الطلب غير صالح.' });
      return;
    }

    try {
      const result = await createSheinShareCartLink(rawItems);
      res.json(result);
    } catch (err) {
      const code = err instanceof Error ? err.message : 'UNKNOWN';
      if (code === 'NO_SHEIN_GOODS' || code === 'NO_SHEIN_SKUS') {
        res.status(400).json({
          error: 'المنتجات في هذا الطلب مخصصة يدوياً ولا تملك معرف شي إن.',
        });
        return;
      }
      res.status(502).json({
        error: 'تعذر توليد رابط سلة شي إن حالياً. يمكنك فتح المنتجات بشكل فردي أو المحاولة لاحقاً.',
      });
    }
  });

  app.post('/api/admin/resolve-product-url', sensitiveApiLimiter, async (req: Request, res: Response) => {
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب الإدارة أولاً.' });
      return;
    }
    if (!caller.isAdmin) {
      res.status(403).json({ error: 'هذه الميزة مخصصة لحساب الإدارة فقط.' });
      return;
    }

    const rawInput = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!rawInput || rawInput.length > 2000) {
      res.status(400).json({ error: 'يرجى لصق رابط منتج صالح أو معرف المنتج.' });
      return;
    }

    const extractGoodsIdFromText = (text: string): string => {
      if (/^\d{4,20}$/.test(text.trim())) return text.trim();
      const patterns = [
        /-p-(\d{4,20})(?:\.html|\b)/i,
        /[?&](?:goods_id|goodsId|productId|product)=(\d{4,20})\b/i,
        /\/p\/(\d{4,20})\b/i,
        /"goods_id"\s*:\s*"?(\d{4,20})"?/i,
        /goods_detail\?[^"'\\s]*goods_id=(\d{4,20})/i,
      ];
      for (const re of patterns) {
        const m = text.match(re);
        if (m?.[1]) return m[1];
      }
      return '';
    };

    try {
      let goodsId = extractGoodsIdFromText(rawInput);

      if (!goodsId) {
        const sheinUrl = extractSheinUrl(rawInput);
        if (sheinUrl) {
          const hop = await safeSheinFetch(sheinUrl, {
            method: 'GET',
            headers: {
              'User-Agent':
                'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
              Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'Accept-Language': PRICING_CONFIG.SHEIN_REGION.acceptLanguage,
            },
          });
          goodsId = extractGoodsIdFromText(hop.finalUrl.toString());
          if (!goodsId) {
            goodsId = extractGoodsIdFromText((hop.text || '').slice(0, 60000));
          }
        }
      }

      if (!goodsId) {
        res.status(400).json({
          error: 'تعذر استخراج رقم المنتج تلقائياً من الرابط. يمكنك كتابة تفاصيل المنتج البديل يدوياً أدناه.',
        });
        return;
      }

      const detail = await fetchSheinProductDetail(goodsId, true, true);
      const sizes = Array.isArray(detail.sizes) ? detail.sizes : [];
      const firstSize =
        sizes.find((s) => s.inStock)?.name || sizes[0]?.name || '';
      const firstSku =
        sizes.find((s) => s.inStock && s.skuCode)?.skuCode ||
        sizes[0]?.skuCode ||
        detail.sku ||
        '';
      const firstColor =
        Array.isArray(detail.colors) && detail.colors[0]?.name
          ? detail.colors[0].name
          : '';
      const resolveExtraRate = getCategoryExtraSurchargeRate({
        catId: detail.catId,
        categoryName: detail.categoryName,
        name: detail.name,
        extraSurchargeRate: detail.extraSurchargeRate,
      });
      const disc = calculateDiscountInfo(
        Number(detail.priceUsd || 0),
        detail.originalPriceUsd ?? null,
        goodsId,
        resolveExtraRate
      );

      res.json({
        goodsId,
        name: detail.name || `منتج #${goodsId}`,
        image: (Array.isArray(detail.images) ? detail.images[0] : '') || '',
        priceUsd: Number(detail.priceUsd || 0),
        originalPriceUsd: Number(detail.originalPriceUsd || detail.priceUsd || 0),
        priceIqd: disc.priceIqd,
        originalPriceIqd: disc.originalPriceIqd,
        sku: firstSku || detail.sku || '',
        size: firstSize,
        colorName: firstColor,
        sizes: sizes.map((s) => ({
          name: s.name,
          inStock: s.inStock,
          skuCode: s.skuCode || '',
        })),
        sheinUrl: `${PRICING_CONFIG.SHEIN_REGION.siteHost}/product-p-${encodeURIComponent(goodsId)}.html?countryCode=${PRICING_CONFIG.SHEIN_REGION.countryCode}`,
      });
    } catch {
      res.status(502).json({
        error: 'تعذر جلب تفاصيل المنتج تلقائياً حالياً. يمكنك إضافة الرابط وتفاصيل المنتج البديل يدوياً.',
      });
    }
  });

  app.post('/api/vndr-cart/share', sensitiveApiLimiter, (req: Request, res: Response) => {
    const rawItems: unknown[] = Array.isArray(req.body?.items)
      ? req.body.items
      : [];
    const items: SharedVndrCartItem[] = rawItems
      .slice(0, 40)
      .map((entry) => sanitizeSharedCartItem(entry))
      .filter((item): item is SharedVndrCartItem => item !== null);

    if (items.length === 0) {
      res.status(400).json({ error: 'السلة فارغة ولا يمكن إنشاء رابط مشاركة.' });
      return;
    }

    const rawPromo =
      typeof req.body?.promoCode === 'string'
        ? req.body.promoCode.trim().toUpperCase().slice(0, 24)
        : '';
    const promoCode = /^[A-Z0-9_-]{3,24}$/.test(rawPromo) ? rawPromo : null;
    const promoDiscountPercent = 0;

    const totalCount = items.reduce((sum, item) => sum + item.quantity, 0);
    const saleUsd = items.reduce(
      (sum, item) => sum + item.priceUsd * item.quantity,
      0
    );
    const afterPromoUsd = Math.round(saleUsd * 100) / 100;
    let subtotalOriginalIqd = 0;
    let totalAfterDiscountIqd = 0;
    for (const item of items) {
      const shareExtraRate = getCategoryExtraSurchargeRate({ name: item.name });
      const disc = calculateDiscountInfo(
        item.priceUsd,
        item.originalPriceUsd,
        item.goodsId || item.sku || '',
        shareExtraRate
      );
      const unitOrig = disc.originalPriceIqd ?? disc.priceIqd;
      subtotalOriginalIqd += unitOrig * item.quantity;
      totalAfterDiscountIqd += disc.priceIqd * item.quantity;
    }
    const totalSavingsIqd = Math.max(0, subtotalOriginalIqd - totalAfterDiscountIqd);

    let shareId = generateShareId();
    while (sharedCartStore.has(shareId)) {
      shareId = generateShareId();
    }

    if (sharedCartStore.size >= MAX_SHARED_CARTS) {
      const oldestKey = sharedCartStore.keys().next().value;
      if (oldestKey) sharedCartStore.delete(oldestKey);
    }

    const record: SharedVndrCartRecord = {
      shareId,
      createdAt: new Date().toISOString(),
      items,
      promoCode,
      promoDiscountPercent,
      totalCount,
      subtotalOriginalIqd,
      totalAfterDiscountIqd,
      totalAfterDiscountUsd: afterPromoUsd,
      totalSavingsIqd,
    };

    sharedCartStore.set(shareId, record);
    res.json({ shareId, record });
  });

  app.get('/api/vndr-cart/:shareId', (req: Request, res: Response) => {
    const shareId = String(req.params.shareId || '').trim().toUpperCase();
    if (!/^FN[A-Z0-9]{4,12}$/.test(shareId)) {
      res.status(400).json({ error: 'معرف السلة غير صالح.' });
      return;
    }
    const record = sharedCartStore.get(shareId);
    if (!record) {
      res.status(404).json({ error: 'لم يتم العثور على هذه السلة أو انتهت صلاحيتها.' });
      return;
    }
    res.json(record);
  });

  app.get('/c/:shareId', (req: Request, res: Response) => {
    const shareId = String(req.params.shareId || '').trim().toUpperCase();
    if (!/^FN[A-Z0-9]{4,12}$/.test(shareId)) {
      res.redirect(302, '/');
      return;
    }
    res.redirect(302, `/?cart=${encodeURIComponent(shareId)}`);
  });

  app.post('/api/shein-cart', sensitiveApiLimiter, async (req: Request, res: Response) => {
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب الإدارة أولاً.' });
      return;
    }
    if (!caller.isAdmin) {
      res.status(403).json({ error: 'هذه الميزة مخصصة لحساب الإدارة فقط.' });
      return;
    }

    const rawUrl = typeof req.body?.url === 'string' ? req.body.url : '';
    const validatedUrl = extractSheinUrl(rawUrl);

    if (!validatedUrl) {
      res.status(400).json({
        error: 'يرجى إدخال رابط سلة صحيح.',
      });
      return;
    }

    try {
      const { groupId, localCountry } = await resolveCartGroupId(validatedUrl);
      const cartData = await fetchSheinCartData(groupId, localCountry);

      if (cartData.items.length === 0 && cartData.unavailableItems.length === 0) {
        res.status(404).json({
          error: 'هذه السلة فارغة أو انتهت صلاحية رابط المشاركة.',
        });
        return;
      }

      res.json(cartData);
    } catch (err) {
      const code = err instanceof Error ? err.message : 'UNKNOWN';
      if (code === 'GROUP_ID_NOT_FOUND') {
        res.status(400).json({
          error: 'لم نتمكن من قراءة السلة من هذا الرابط.',
        });
        return;
      }
      if (code === 'SHEIN_CART_UNAVAILABLE') {
        res.status(404).json({
          error: 'تعذر العثور على السلة. ربما انتهت صلاحية رابط المشاركة أو تم حذفها.',
        });
        return;
      }
      res.status(502).json({
        error: 'تعذر الاتصال بخادم المورد حالياً. يرجى المحاولة مرة أخرى بعد لحظات.',
      });
    }
  });

  registerWalletAndOrderRoutes(app, {
    adminApp,
    requireVerifiedFirebaseUser,
    sensitiveApiLimiter,
    firestoreDatabaseId: FIRESTORE_DATABASE_ID,
  });

  app.get('/firebase-applet-config.json', (_req: Request, res: Response) => {
    res.sendFile(path.resolve(__dirname, 'firebase-applet-config.json'));
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    const indexHtmlPath = path.join(distPath, 'index.html');
    let cachedIndexRaw: Buffer | null = null;
    let cachedIndexGzip: Buffer | null = null;
    let cachedIndexEtag = '';
    try {
      cachedIndexRaw = fs.readFileSync(indexHtmlPath);
      cachedIndexGzip = zlib.gzipSync(cachedIndexRaw, { level: 6 });
      cachedIndexEtag = `W/"${crypto.createHash('sha1').update(cachedIndexRaw).digest('hex').slice(0, 16)}"`;
    } catch (err) {
      console.error('Failed to preload dist/index.html into RAM:', err);
    }

    const sendProductionIndex = (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'public, no-cache, must-revalidate');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (cachedIndexRaw && cachedIndexGzip) {
        if (cachedIndexEtag) {
          res.setHeader('ETag', cachedIndexEtag);
          if (req.headers['if-none-match'] === cachedIndexEtag) {
            return res.status(304).end();
          }
        }
        const acceptEncoding = String(req.headers['accept-encoding'] || '');
        if (acceptEncoding.includes('gzip')) {
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          res.setHeader('Content-Length', String(cachedIndexGzip.length));
          return res.status(200).end(cachedIndexGzip);
        }
        res.setHeader('Content-Length', String(cachedIndexRaw.length));
        return res.status(200).end(cachedIndexRaw);
      }
      return res.sendFile(indexHtmlPath);
    };

    app.use(
      express.static(distPath, {
        index: false,
        etag: true,
        lastModified: true,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html') || filePath.endsWith('sw.js') || filePath.endsWith('.webmanifest')) {
            res.setHeader('Cache-Control', 'public, no-cache, must-revalidate');
            if (filePath.endsWith('sw.js')) {
              res.setHeader('Service-Worker-Allowed', '/');
            }
            if (filePath.endsWith('.webmanifest')) {
              res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
            }
          } else if (/[\\/]assets[\\/]/.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    app.get('*', (req: Request, res: Response) => {
      // Never return HTML for missing JS/CSS assets or API endpoints (prevents MIME blank screen)
      if (req.path.startsWith('/assets/') || req.path.startsWith('/api/')) {
        return res.status(404).end();
      }
      return sendProductionIndex(req, res);
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
    // Start lightweight background stock verification without reading 2.2MB source HTML on boot
    startSilentStockSyncScheduler([]);

    // Lightweight non-blocking home-feed warm-up only (also primes pre-gzipped HTTP response cache)
    const runGentleCatalogWarm = async () => {
      try {
        if (isSheinCooldownActive()) return;
        const warmHome = await getOrComputeHttpPayload({
          cacheKey: 'cat::all::::::smart::1',
          freshMs: 60_000,
          staleMs: 360_000,
          maxEntries: 120,
          compute: async () => {
            const data = await fetchSheinCatalogPage({
              channel: 'all',
              sort: 'smart',
              page: 1,
              skipPrefetch: true,
            });
            data.items = applySyncedStockToItems(data.items);
            return data;
          },
          isCacheable: (d) =>
            Boolean(d && typeof d === 'object' && Array.isArray((d as { items?: unknown[] }).items) && (d as { items: unknown[] }).items.length > 0),
        }).catch(() => null);
        if (!warmHome || isSheinCooldownActive()) return;
        await getOrComputeHttpPayload({
          cacheKey: 'channels::v1',
          freshMs: 300_000,
          staleMs: 1_200_000,
          maxEntries: 8,
          compute: async () => {
            const trends = await fetchSheinTrendTabs();
            return {
              departments: CORE_SHEIN_CHANNELS.map(mapDept),
              trends: trends.map((t) => ({
                id: t.id,
                label: t.label,
                kind: t.kind,
              })),
            };
          },
        }).catch(() => null);
      } catch {
        // ignore startup warm-up error
      }
    };
    // Warm home feed + channels quickly after boot so first visitor hits pre-gzipped RAM cache
    const gentleWarmTimer = setTimeout(() => {
      void runGentleCatalogWarm();
    }, 3_500);
    if (typeof gentleWarmTimer.unref === 'function') {
      gentleWarmTimer.unref();
    }
    // Keep home feed cache warm every 20 minutes without spiking memory or CPU
    const keepWarmInterval = setInterval(() => {
      void runGentleCatalogWarm();
    }, 20 * 60 * 1000);
    if (typeof keepWarmInterval.unref === 'function') {
      keepWarmInterval.unref();
    }
  });
}

startServer();
