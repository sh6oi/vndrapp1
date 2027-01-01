import type { Express, Request, Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getFirestore,
  Timestamp,
  FieldValue,
  type Firestore,
  type DocumentSnapshot,
} from 'firebase-admin/firestore';
import type { App as FirebaseAdminApp } from 'firebase-admin/app';
import {
  checkCartStockBatch,
  fetchSheinProductDetail,
  getIndexedCatalogItemPrice,
} from './sheinCatalog.ts';
import {
  USD_TO_IQD,
  GLOBAL_PRICE_MULTIPLIER,
  MIN_ORDER_ITEMS,
  MIN_ORDER_SUBTOTAL_IQD,
  VNDR_COUPON_CODE,
  VNDR_COUPON_DISCOUNT_IQD,
  VNDR_COUPON_MIN_ITEMS,
  VNDR_COUPON_MIN_SUBTOTAL_IQD,
  calculateCompareAtPrice,
  calculateIqdPrice,
  calculateOriginalIqdPrice,
  getCategoryExtraSurchargeRate,
  computeShippingFeeIqd as computeSharedShippingFeeIqd,
  evaluateVndrCoupon,
} from '../shared/pricingConfig.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface VerifiedCaller {
  uid: string;
  email: string;
  isAdmin: boolean;
}

export interface WalletAndOrderDeps {
  adminApp: FirebaseAdminApp;
  requireVerifiedFirebaseUser: (req: Request) => Promise<VerifiedCaller | null>;
  sensitiveApiLimiter: (req: Request, res: Response, next: () => void) => void;
  firestoreDatabaseId: string;
}

const MAX_ORDER_LINES = 40;
const MAX_ORDER_TOTAL_QTY = 500;
const REFERRAL_PERCENT = 3;
const REFERRAL_REWARD_LOW_IQD = 1500;
const REFERRAL_REWARD_HIGH_IQD = 3000;
const REFERRAL_REWARD_THRESHOLD_IQD = 100000;
const CASHBACK_PERCENT = 0;
const CASHBACK_EXPIRY_MS = 14 * 24 * 60 * 60 * 1000;
const CANCEL_CASHBACK_RESTORE_MIN_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ACTIVE_CASHBACK_GRANTS = 20;
const MAX_WALLET_IQD = 50000000;

const IRAQI_GOVERNORATES = new Set([
  'بغداد',
  'البصرة',
  'نينوى',
  'أربيل',
  'النجف',
  'كربلاء',
  'بابل',
  'الأنبار',
  'ديالى',
  'كركوك',
  'صلاح الدين',
  'ذي قار',
  'واسط',
  'ميسان',
  'المثنى',
  'القادسية (الديوانية)',
  'دهوك',
  'السليمانية',
]);

const VALID_ID_RE = /^[a-zA-Z0-9_\-]{1,128}$/;
const VALID_REFERRAL_CODE_RE = /^FN[A-Z0-9_\-]{2,22}$/;
const VALID_COUPON_CODE_RE = /^[A-Z0-9_\-]{2,24}$/;
const VALID_PHONE_RE = /^07[0-9]{9}$/;
const VALID_RECEIPT_ID_RE = /^RC[A-Z0-9]{6,48}$/;
const VALID_FOUR_DIGIT_RE = /^[0-9]{4}$/;
const SHEIN_NUMERIC_ID_RE = /^\d{4,20}$/;

export interface CashbackGrant {
  id: string;
  orderId: string;
  amountIqd: number;
  remainingIqd: number;
  grantedAtMs: number;
  expiresAtMs: number;
}

export interface SpentCashbackGrant {
  id: string;
  orderId: string;
  amountIqd: number;
  spentIqd: number;
  grantedAtMs: number;
  expiresAtMs: number;
}

export interface WalletDeductionBreakdown {
  cashbackUsedIqd: number;
  permanentUsedIqd: number;
  spentGrants: SpentCashbackGrant[];
}

interface EmbeddedPriceEntry {
  priceUsd: number;
  originalPriceUsd: number | null;
  priceIqdDirect?: number | null;
  originalPriceIqdDirect?: number | null;
  sizes?: Array<{
    name?: string;
    skuCode?: string;
    priceUsd?: number | null;
    originalPriceUsd?: number | null;
  }>;
}

let embeddedPriceIndexCache: Map<string, EmbeddedPriceEntry> | null = null;

function extractJsonObjectLiteral(source: string, marker: string): unknown {
  const idx = source.indexOf(marker);
  if (idx === -1) return null;
  const braceStart = source.indexOf('{', idx);
  if (braceStart === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        const raw = source.slice(braceStart, i + 1);
        try {
          return JSON.parse(raw);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function getEmbeddedPriceIndex(): Map<string, EmbeddedPriceEntry> {
  if (embeddedPriceIndexCache) return embeddedPriceIndexCache;
  const map = new Map<string, EmbeddedPriceEntry>();
  try {
    const htmlPath = path.resolve(__dirname, '..', 'index.html');
    const html = fs.readFileSync(htmlPath, 'utf8');
    const catalogObj = extractJsonObjectLiteral(html, 'var EMBEDDED_CATALOG =') as {
      items?: Array<{
        goodsId?: string | number;
        priceUsd?: number;
        originalPriceUsd?: number | null;
        priceIqdDirect?: number | null;
        originalPriceIqdDirect?: number | null;
      }>;
    } | null;
    if (catalogObj && Array.isArray(catalogObj.items)) {
      for (const it of catalogObj.items) {
        const gid = String(it?.goodsId || '').trim();
        if (!gid) continue;
        const pUsd = Number(it.priceUsd || 0);
        const origUsd =
          it.originalPriceUsd != null && Number(it.originalPriceUsd) > 0
            ? Number(it.originalPriceUsd)
            : null;
        map.set(gid, {
          priceUsd: Number.isFinite(pUsd) && pUsd > 0 ? pUsd : 0,
          originalPriceUsd: origUsd,
          priceIqdDirect:
            it.priceIqdDirect != null && Number(it.priceIqdDirect) > 0
              ? Math.round(Number(it.priceIqdDirect))
              : null,
          originalPriceIqdDirect:
            it.originalPriceIqdDirect != null && Number(it.originalPriceIqdDirect) > 0
              ? Math.round(Number(it.originalPriceIqdDirect))
              : null,
        });
      }
    }
    const detailsObj = extractJsonObjectLiteral(html, 'var EMBEDDED_DETAILS =') as Record<
      string,
      {
        sizes?: Array<{
          name?: string;
          skuCode?: string;
          priceUsd?: number | null;
          originalPriceUsd?: number | null;
        }>;
      }
    > | null;
    if (detailsObj && typeof detailsObj === 'object') {
      for (const [gid, det] of Object.entries(detailsObj)) {
        if (!det || !Array.isArray(det.sizes)) continue;
        const prev = map.get(gid) || { priceUsd: 0, originalPriceUsd: null };
        prev.sizes = det.sizes;
        map.set(gid, prev);
      }
    }
  } catch {
    // non-fatal; live SHEIN & catalog index remain primary
  }
  embeddedPriceIndexCache = map;
  return map;
}

export function buildUserReferralCode(uid: string): string {
  let clean = String(uid || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 8)
    .toUpperCase();
  if (clean.length < 4) {
    clean = (clean + 'VNDR1').slice(0, 6);
  }
  return 'FN' + clean;
}

function generateRandomReferralCode(): string {
  return 'FN' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

function generateOrderId(): string {
  return (
    'FN' +
    Date.now().toString(36).toUpperCase() +
    crypto.randomBytes(2).toString('hex').toUpperCase()
  );
}

export function normalizeCustomerInstagram(val: unknown): string {
  const raw = String(val || '').trim();
  if (!raw || raw.length < 2 || raw.length > 180) return '';
  if (/\s{2,}/.test(raw)) return raw.replace(/\s+/g, '').slice(0, 180);
  return raw.slice(0, 180);
}

export function toMillisCompat(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'object' && typeof (val as { toMillis?: () => number }).toMillis === 'function') {
    return (val as { toMillis: () => number }).toMillis();
  }
  if (typeof val === 'object' && typeof (val as { seconds?: number }).seconds === 'number') {
    const secs = Number((val as { seconds: number }).seconds) || 0;
    const nanos = Number((val as { nanoseconds?: number }).nanoseconds || 0);
    return Math.round(secs * 1000 + nanos / 1e6);
  }
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function normalizeCashbackGrantRow(raw: unknown): CashbackGrant | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = String(r.id || '')
    .trim()
    .replace(/[^a-zA-Z0-9_\-]/g, '')
    .slice(0, 64);
  const orderId = String(r.orderId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_\-]/g, '')
    .slice(0, 64);
  const amountIqd = Math.max(0, Math.trunc(Math.round(Number(r.amountIqd) || 0)) || 0);
  let remainingIqd = Math.max(0, Math.trunc(Math.round(Number(r.remainingIqd) || 0)) || 0);
  const grantedAtMs = Math.max(0, Math.trunc(Math.round(Number(r.grantedAtMs) || 0)) || 0);
  const expiresAtMs = Math.max(0, Math.trunc(Math.round(Number(r.expiresAtMs) || 0)) || 0);
  if (!id || !orderId || amountIqd < 1 || remainingIqd < 1 || grantedAtMs <= 0 || expiresAtMs <= grantedAtMs) {
    return null;
  }
  if (remainingIqd > amountIqd) remainingIqd = amountIqd;
  return {
    id,
    orderId,
    amountIqd,
    remainingIqd,
    grantedAtMs,
    expiresAtMs,
  };
}

export function pruneAndSummarizeCashback(
  rawGrantsInput: unknown,
  storedCashbackIqdRaw: unknown,
  nowMs: number
): {
  activeGrants: CashbackGrant[];
  activeCashbackIqd: number;
  maxExpiresAtMs: number;
  storedCashbackIqd: number;
  needsPrune: boolean;
} {
  const rawList = Array.isArray(rawGrantsInput) ? rawGrantsInput : [];
  const storedCashbackIqd = Math.max(
    0,
    Math.trunc(Math.round(Number(storedCashbackIqdRaw) || 0)) || 0
  );
  const activeGrants: CashbackGrant[] = [];
  let activeCashbackIqd = 0;
  let maxExpiresAtMs = 0;

  for (const raw of rawList) {
    const g = normalizeCashbackGrantRow(raw);
    if (!g) continue;
    if (g.expiresAtMs > nowMs) {
      activeGrants.push(g);
      activeCashbackIqd += g.remainingIqd;
      if (g.expiresAtMs > maxExpiresAtMs) maxExpiresAtMs = g.expiresAtMs;
    }
  }
  activeGrants.sort((a, b) => a.expiresAtMs - b.expiresAtMs);

  const needsPrune =
    storedCashbackIqd !== activeCashbackIqd ||
    rawList.length !== activeGrants.length;

  return {
    activeGrants,
    activeCashbackIqd,
    maxExpiresAtMs,
    storedCashbackIqd,
    needsPrune,
  };
}

export function computeFifoWalletDeduction(
  permanentIqdRaw: unknown,
  rawGrantsInput: unknown,
  wantedSpendIqdRaw: number,
  nowMs: number
): {
  nextPermanentIqd: number;
  nextCashbackIqd: number;
  nextGrants: CashbackGrant[];
  nextMaxExpiresAtMs: number;
  totalUsedIqd: number;
  breakdown: WalletDeductionBreakdown;
} {
  const permanentIqd = Math.max(0, Math.trunc(Math.round(Number(permanentIqdRaw) || 0)) || 0);
  const pruned = pruneAndSummarizeCashback(rawGrantsInput, 0, nowMs);
  const totalAvailable = permanentIqd + pruned.activeCashbackIqd;
  const toSpend = Math.max(
    0,
    Math.min(totalAvailable, Math.trunc(Math.round(Number(wantedSpendIqdRaw) || 0)) || 0)
  );

  let remainingToSpend = toSpend;
  let cashbackUsedIqd = 0;
  const spentGrants: SpentCashbackGrant[] = [];
  const nextGrants: CashbackGrant[] = [];

  for (const g of pruned.activeGrants) {
    if (remainingToSpend <= 0) {
      nextGrants.push({ ...g });
      continue;
    }
    if (remainingToSpend >= g.remainingIqd) {
      cashbackUsedIqd += g.remainingIqd;
      remainingToSpend -= g.remainingIqd;
      spentGrants.push({
        id: g.id,
        orderId: g.orderId,
        amountIqd: g.amountIqd,
        spentIqd: g.remainingIqd,
        grantedAtMs: g.grantedAtMs,
        expiresAtMs: g.expiresAtMs,
      });
    } else {
      const taken = remainingToSpend;
      cashbackUsedIqd += taken;
      spentGrants.push({
        id: g.id,
        orderId: g.orderId,
        amountIqd: g.amountIqd,
        spentIqd: taken,
        grantedAtMs: g.grantedAtMs,
        expiresAtMs: g.expiresAtMs,
      });
      nextGrants.push({
        ...g,
        remainingIqd: g.remainingIqd - taken,
      });
      remainingToSpend = 0;
    }
  }

  const permanentUsedIqd = Math.min(permanentIqd, remainingToSpend);
  const nextPermanentIqd = Math.max(0, permanentIqd - permanentUsedIqd);

  let nextCashbackIqd = 0;
  let nextMaxExpiresAtMs = 0;
  for (const ng of nextGrants) {
    nextCashbackIqd += ng.remainingIqd;
    if (ng.expiresAtMs > nextMaxExpiresAtMs) {
      nextMaxExpiresAtMs = ng.expiresAtMs;
    }
  }

  return {
    nextPermanentIqd,
    nextCashbackIqd,
    nextGrants,
    nextMaxExpiresAtMs,
    totalUsedIqd: cashbackUsedIqd + permanentUsedIqd,
    breakdown: {
      cashbackUsedIqd,
      permanentUsedIqd,
      spentGrants,
    },
  };
}

export function computeDepositIqd(totalPayableIqd: number): number {
  const total = Math.max(0, Math.round(Number(totalPayableIqd) || 0));
  if (total <= 0) return 0;
  const roundedDeposit = Math.max(1000, Math.round((total * 0.1) / 1000) * 1000);
  return Math.min(total, roundedDeposit);
}

export function computeShippingFeeIqd(
  totalCount: number,
  priorOrdersCount: number,
  saleSubtotalIqd: number
): number {
  return computeSharedShippingFeeIqd(totalCount, priorOrdersCount, saleSubtotalIqd);
}

export function computeReferralRewardIqd(orderNetIqd: number): number {
  return orderNetIqd >= REFERRAL_REWARD_THRESHOLD_IQD
    ? REFERRAL_REWARD_HIGH_IQD
    : REFERRAL_REWARD_LOW_IQD;
}

export function computeOrderCashbackEligibleBaseIqd(ordData: Record<string, unknown>): number {
  if (!ordData) return 0;
  const totalAfter = Math.max(0, Math.round(Number(ordData.totalAfterDiscountIqd) || 0));
  if (totalAfter <= 0 || ordData.paymentMethod === 'wallet') return 0;
  const shipFee = Math.max(0, Math.round(Number(ordData.shippingFeeIqd) || 0));
  const walletUsed = Math.max(0, Math.round(Number(ordData.walletUsedIqd) || 0));
  const netProducts = Math.max(0, totalAfter + walletUsed - shipFee);
  return Math.max(0, Math.min(netProducts, totalAfter));
}

export function computeCashbackIqd(eligibleBaseIqd: number): number {
  const amt = Math.max(0, Math.round(Number(eligibleBaseIqd) || 0));
  if (amt <= 0) return 0;
  return Math.max(0, Math.round(amt * (CASHBACK_PERCENT / 100)));
}

function isOrderEligibleForCustomerDelivery(ord: Record<string, unknown>, nowMs: number): boolean {
  if (ord.status === 'shipped') return true;
  if (ord.status === 'deposit_verified' || ord.status === 'confirmed') {
    const depAtMs = toMillisCompat(ord.depositConfirmedAt);
    if (depAtMs > 0 && nowMs >= depAtMs + 15 * 24 * 60 * 60 * 1000) {
      return true;
    }
  }
  return false;
}

function sanitizeHttpsUrlServer(raw: unknown, maxLen = 500): string {
  if (typeof raw !== 'string') return '';
  let candidate = raw.trim();
  if (!candidate || candidate.length > maxLen) return '';
  if (candidate.startsWith('//')) candidate = `https:${candidate}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '[::1]' ||
      host === '0.0.0.0' ||
      /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
    ) {
      return '';
    }
    return parsed.href.slice(0, maxLen);
  } catch {
    return '';
  }
}

function sanitizeColorSwatchServer(raw: unknown, maxLen = 500): string {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s || s.length > maxLen) return '';
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(s)) {
    return s;
  }
  return sanitizeHttpsUrlServer(s, maxLen);
}

function isValidReceiptProofUrlServer(url: string): { valid: boolean; receiptKey: string } {
  const clean = String(url || '').trim();
  if (!clean || clean.length < 10 || clean.length > 500) {
    return { valid: false, receiptKey: '' };
  }
  const rcMatch = clean.match(/^receipt:\/\/(RC[A-Z0-9]{6,48})$/);
  if (rcMatch) {
    return { valid: true, receiptKey: rcMatch[1] };
  }
  if (/^https:\/\/asiaex-image-api\.goosiq10\.workers\.dev\/image\/.+$/i.test(clean)) {
    return { valid: true, receiptKey: '' };
  }
  if (
    /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/gen-lang-client-0516637607\b/i.test(clean) ||
    /^https:\/\/storage\.googleapis\.com\/gen-lang-client-0516637607\b/i.test(clean)
  ) {
    return { valid: true, receiptKey: '' };
  }
  return { valid: false, receiptKey: '' };
}

function brandCleanServer(text: unknown): string {
  return String(text || '')
    .replace(/shein/gi, 'VNDR')
    .replace(/شي\s*إن|شي\s*ان/gi, 'فندر')
    .trim();
}

function serializeFirestoreValue(val: unknown): unknown {
  if (val === null || val === undefined) return val;
  if (val instanceof Timestamp) {
    return val.toMillis();
  }
  if (
    typeof val === 'object' &&
    typeof (val as { toMillis?: () => number }).toMillis === 'function'
  ) {
    return (val as { toMillis: () => number }).toMillis();
  }
  if (Array.isArray(val)) {
    return val.map(serializeFirestoreValue);
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = serializeFirestoreValue(v);
    }
    return out;
  }
  return val;
}

function appendCashbackGrantBounded(
  activeGrants: CashbackGrant[],
  grant: CashbackGrant
): {
  grants: CashbackGrant[];
  balanceIqd: number;
  maxExpiresAtMs: number;
} {
  const filtered = activeGrants.filter((g) => g.id !== grant.id);
  filtered.push(grant);
  filtered.sort((a, b) => a.expiresAtMs - b.expiresAtMs);
  while (filtered.length > MAX_ACTIVE_CASHBACK_GRANTS) {
    filtered.shift();
  }
  let balanceIqd = 0;
  let maxExpiresAtMs = 0;
  for (const g of filtered) {
    balanceIqd += g.remainingIqd;
    if (g.expiresAtMs > maxExpiresAtMs) maxExpiresAtMs = g.expiresAtMs;
  }
  return { grants: filtered, balanceIqd, maxExpiresAtMs };
}

function roundUpTo250Server(val: number): number {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.ceil((Math.round(num * 1000) / 1000) / 250) * 250;
}

export function applyCancelFinancialReversal(params: {
  tx: FirebaseFirestore.Transaction;
  adminDb: Firestore;
  orderId: string;
  ord: Record<string, unknown>;
  custSnap: DocumentSnapshot | null;
  refundLogSnap: DocumentSnapshot | null;
  cbLogSnap: DocumentSnapshot | null;
  refOwnerSnap: DocumentSnapshot | null;
  refLogSnap: DocumentSnapshot | null;
  refStatsSnap: DocumentSnapshot | null;
  nowMs: number;
  nowTs: Timestamp;
}): {
  refundedTotalIqd: number;
  clawedBackCashbackIqd: number;
  clawedBackReferralIqd: number;
} {
  const {
    tx,
    adminDb,
    orderId,
    ord,
    custSnap,
    refundLogSnap,
    cbLogSnap,
    refOwnerSnap,
    refLogSnap,
    refStatsSnap,
    nowMs,
    nowTs,
  } = params;

  const ownerId = String(ord.ownerId || '').trim();
  let refundedTotalIqd = 0;
  let clawedBackCashbackIqd = 0;
  let clawedBackReferralIqd = 0;

  if (ownerId && custSnap && custSnap.exists) {
    const custData = (custSnap.data() || {}) as Record<string, unknown>;
    const custPatch: Record<string, unknown> = {};
    let hasCustPatch = false;

    const currentOrdersCount =
      typeof custData.ordersCount === 'number' && Number.isFinite(custData.ordersCount)
        ? Math.max(0, Math.round(custData.ordersCount))
        : 0;
    if (currentOrdersCount > 0) {
      custPatch.ordersCount = currentOrdersCount - 1;
      hasCustPatch = true;
    }

    let nextPermWallet = Math.max(
      0,
      Math.trunc(Math.round(Number(custData.walletBalanceIqd) || 0)) || 0
    );
    const prunedCust = pruneAndSummarizeCashback(
      custData.cashbackGrants,
      custData.cashbackBalanceIqd,
      nowMs
    );
    let workingGrants = prunedCust.activeGrants.map((g) => ({ ...g }));

    // 1. Clawback cashback granted FROM this order (if previously delivered)
    const cbGrantId = 'CB_' + orderId;
    const cbLogData = cbLogSnap && cbLogSnap.exists ? (cbLogSnap.data() as Record<string, unknown>) : null;
    const originalCbAmount = Math.max(
      0,
      Math.trunc(
        Math.round(
          Number(ord.cashbackAmountIqd || (cbLogData && cbLogData.amountIqd) || 0)
        )
      ) || 0
    );
    if (ord.cashbackCredited === true || Boolean(cbLogData)) {
      const idx = workingGrants.findIndex((g) => g.id === cbGrantId);
      let remainingFromThisOrder = 0;
      if (idx !== -1) {
        remainingFromThisOrder = workingGrants[idx].remainingIqd;
        workingGrants.splice(idx, 1);
      }
      const alreadySpentFromOrderCb = Math.max(0, originalCbAmount - remainingFromThisOrder);
      clawedBackCashbackIqd = originalCbAmount;
      if (alreadySpentFromOrderCb > 0) {
        // Deduct shortfall from other active grants first or permanent wallet down to 0
        let shortfall = alreadySpentFromOrderCb;
        for (let i = 0; i < workingGrants.length && shortfall > 0; i++) {
          const take = Math.min(shortfall, workingGrants[i].remainingIqd);
          workingGrants[i].remainingIqd -= take;
          shortfall -= take;
        }
        workingGrants = workingGrants.filter((g) => g.remainingIqd > 0);
        if (shortfall > 0 && nextPermWallet > 0) {
          const takePerm = Math.min(shortfall, nextPermWallet);
          nextPermWallet -= takePerm;
        }
      }
      if (cbLogSnap && cbLogSnap.exists) {
        tx.delete(cbLogSnap.ref);
      }
      hasCustPatch = true;
    }

    // 2. Restore wallet/cashback spent ON this order (idempotent via REFUND_{orderId})
    const walletUsedOnOrder = Math.max(
      0,
      Math.trunc(Math.round(Number(ord.walletUsedIqd) || 0)) || 0
    );
    if (walletUsedOnOrder > 0 && (!refundLogSnap || !refundLogSnap.exists)) {
      const breakdown = (ord.walletDeductionBreakdown || null) as Partial<WalletDeductionBreakdown> | null;
      if (
        breakdown &&
        typeof breakdown === 'object' &&
        (typeof breakdown.permanentUsedIqd === 'number' || typeof breakdown.cashbackUsedIqd === 'number')
      ) {
        const permToRestore = Math.max(
          0,
          Math.trunc(Math.round(Number(breakdown.permanentUsedIqd) || 0)) || 0
        );
        const cbToRestore = Math.max(
          0,
          Math.trunc(Math.round(Number(breakdown.cashbackUsedIqd) || 0)) || 0
        );

        nextPermWallet = Math.min(MAX_WALLET_IQD, nextPermWallet + permToRestore);

        const rawSpentList = Array.isArray(breakdown.spentGrants) ? breakdown.spentGrants : [];
        let restoredFromGrantsTotal = 0;
        for (const sg of rawSpentList) {
          const spentAmt = Math.max(0, Math.trunc(Math.round(Number(sg?.spentIqd) || 0)) || 0);
          if (spentAmt <= 0) continue;
          restoredFromGrantsTotal += spentAmt;
          const sgId = String(sg?.id || `RESTORE_${orderId}`).slice(0, 64);
          const sgOrderId = String(sg?.orderId || orderId).slice(0, 64);
          const sgExpMs = Math.max(
            Number(sg?.expiresAtMs) || 0,
            nowMs + CANCEL_CASHBACK_RESTORE_MIN_MS
          );
          const existingIdx = workingGrants.findIndex((g) => g.id === sgId);
          if (existingIdx !== -1) {
            workingGrants[existingIdx].remainingIqd += spentAmt;
            workingGrants[existingIdx].amountIqd = Math.max(
              workingGrants[existingIdx].amountIqd,
              workingGrants[existingIdx].remainingIqd
            );
            workingGrants[existingIdx].expiresAtMs = Math.max(
              workingGrants[existingIdx].expiresAtMs,
              sgExpMs
            );
          } else {
            const bounded = appendCashbackGrantBounded(workingGrants, {
              id: sgId,
              orderId: sgOrderId,
              amountIqd: Math.max(Number(sg?.amountIqd) || spentAmt, spentAmt),
              remainingIqd: spentAmt,
              grantedAtMs: Number(sg?.grantedAtMs) || nowMs,
              expiresAtMs: sgExpMs,
            });
            workingGrants = bounded.grants;
          }
        }
        // Fallback if cashbackUsedIqd > sum(spentGrants)
        const unallocatedCb = Math.max(0, cbToRestore - restoredFromGrantsTotal);
        if (unallocatedCb > 0) {
          const bounded = appendCashbackGrantBounded(workingGrants, {
            id: `CBRESTORE_${orderId}`,
            orderId,
            amountIqd: unallocatedCb,
            remainingIqd: unallocatedCb,
            grantedAtMs: nowMs,
            expiresAtMs: nowMs + CANCEL_CASHBACK_RESTORE_MIN_MS,
          });
          workingGrants = bounded.grants;
        }
        refundedTotalIqd = permToRestore + cbToRestore;
      } else {
        // Legacy fallback when walletDeductionBreakdown wasn't recorded
        nextPermWallet = Math.min(MAX_WALLET_IQD, nextPermWallet + walletUsedOnOrder);
        refundedTotalIqd = walletUsedOnOrder;
      }

      if (refundedTotalIqd > 0) {
        const refundLogId = 'REFUND_' + orderId;
        const refundLogRef = adminDb
          .collection('users')
          .doc(ownerId)
          .collection('walletLogs')
          .doc(refundLogId);
        tx.set(refundLogRef, {
          logId: refundLogId,
          ownerId,
          amountIqd: refundedTotalIqd,
          reason: `استرجاع من طلب ملغى #${orderId}`,
          kind: 'refund',
          orderId,
          createdAt: nowTs,
        });
      }
      hasCustPatch = true;
    }

    // 3. Release one-time referral right if this cancelled order consumed it and wasn't credited
    if (
      ord.referralCode &&
      custData.lastReferralOrderId === orderId &&
      ord.referralCredited !== true
    ) {
      custPatch.referralCodeUsed = false;
      custPatch.usedReferralCode = '';
      custPatch.lastReferralOrderId = '';
      hasCustPatch = true;
    }

    // 4. Release one-time VNDR coupon right if this cancelled/deleted order consumed it
    if (
      String(ord.promoCode || '').toUpperCase() === VNDR_COUPON_CODE &&
      (custData.lastVndrPromoOrderId === orderId || !custData.lastVndrPromoOrderId)
    ) {
      if (custData.vndrPromoUsed === true) {
        custPatch.vndrPromoUsed = false;
        custPatch.lastVndrPromoOrderId = '';
        hasCustPatch = true;
      }
    }

    // Recompute final cashback summary after grant mutations
    workingGrants.sort((a, b) => a.expiresAtMs - b.expiresAtMs);
    while (workingGrants.length > MAX_ACTIVE_CASHBACK_GRANTS) {
      workingGrants.shift();
    }
    let nextCbBal = 0;
    let nextCbMaxExp = 0;
    for (const g of workingGrants) {
      nextCbBal += g.remainingIqd;
      if (g.expiresAtMs > nextCbMaxExp) nextCbMaxExp = g.expiresAtMs;
    }

    if (
      nextPermWallet !== Math.trunc(Math.round(Number(custData.walletBalanceIqd) || 0))
    ) {
      custPatch.walletBalanceIqd = nextPermWallet;
      hasCustPatch = true;
    }
    if (
      nextCbBal !== prunedCust.storedCashbackIqd ||
      workingGrants.length !== (Array.isArray(custData.cashbackGrants) ? custData.cashbackGrants.length : 0) ||
      prunedCust.needsPrune
    ) {
      custPatch.cashbackBalanceIqd = nextCbBal;
      custPatch.cashbackGrants = workingGrants;
      custPatch.cashbackMaxExpiresAt =
        nextCbMaxExp > 0 ? Timestamp.fromMillis(nextCbMaxExp) : null;
      hasCustPatch = true;
    }

    if (hasCustPatch) {
      custPatch.updatedAt = nowTs;
      tx.update(custSnap.ref, custPatch);
    }
  }

  // 4. Reverse Referrer Reward if already credited
  const refOwnerId = String(ord.referralOwnerId || '').trim();
  if (
    ord.referralCredited === true &&
    refOwnerId &&
    refOwnerSnap &&
    refOwnerSnap.exists &&
    refLogSnap &&
    refLogSnap.exists
  ) {
    const refLogData = (refLogSnap.data() || {}) as Record<string, unknown>;
    const rewardToReverse = Math.max(
      0,
      Math.trunc(Math.round(Number(refLogData.amountIqd || ord.referralRewardIqd || 0))) || 0
    );
    if (rewardToReverse > 0) {
      const refOwnerData = (refOwnerSnap.data() || {}) as Record<string, unknown>;
      const curRefWallet = Math.max(
        0,
        Math.trunc(Math.round(Number(refOwnerData.walletBalanceIqd) || 0)) || 0
      );
      const nextRefWallet = Math.max(0, curRefWallet - rewardToReverse);
      tx.update(refOwnerSnap.ref, {
        walletBalanceIqd: nextRefWallet,
        updatedAt: nowTs,
      });
      tx.delete(refLogSnap.ref);
      clawedBackReferralIqd = rewardToReverse;

      if (refStatsSnap && refStatsSnap.exists) {
        const stData = (refStatsSnap.data() || {}) as Record<string, unknown>;
        const curUses = Math.max(0, Math.round(Number(stData.totalUses) || 0));
        const curEarned = Math.max(0, Math.round(Number(stData.totalEarnedIqd) || 0));
        tx.update(refStatsSnap.ref, {
          totalUses: Math.max(0, curUses - 1),
          totalEarnedIqd: Math.max(0, curEarned - rewardToReverse),
          updatedAt: nowTs,
        });
      }
    }
  }

  return {
    refundedTotalIqd,
    clawedBackCashbackIqd,
    clawedBackReferralIqd,
  };
}

export function registerWalletAndOrderRoutes(app: Express, deps: WalletAndOrderDeps): void {
  const { adminApp, requireVerifiedFirebaseUser, sensitiveApiLimiter, firestoreDatabaseId } = deps;
  const adminDb = getFirestore(adminApp, firestoreDatabaseId);
  try {
    adminDb.settings({ ignoreUndefinedProperties: true });
  } catch {
    // already configured on this instance
  }

  // 1. Ensure user doc & unique bound referral code
  app.post('/api/referrals/ensure-code', sensitiveApiLimiter, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب موثق أولاً.' });
      return;
    }

    const rawDisplayName =
      typeof req.body?.displayName === 'string'
        ? req.body.displayName.trim().slice(0, 150)
        : '';
    const safeDisplayName = rawDisplayName || caller.email.split('@')[0] || 'عميل فندر';
    const rawPhotoUrl = sanitizeHttpsUrlServer(req.body?.photoUrl, 1500);

    try {
      const result = await adminDb.runTransaction(async (tx) => {
        const userRef = adminDb.collection('users').doc(caller.uid);
        const userSnap = await tx.get(userRef);
        const nowTs = Timestamp.now();

        if (!userSnap.exists) {
          const primaryCode = buildUserReferralCode(caller.uid);
          const candidateCodes = [
            primaryCode,
            generateRandomReferralCode(),
            generateRandomReferralCode(),
          ];
          const refSnaps = await Promise.all(
            candidateCodes.map((c) => tx.get(adminDb.collection('referrals').doc(c)))
          );
          let chosenCode = primaryCode;
          let chosenSnap = refSnaps[0];
          for (let i = 0; i < candidateCodes.length; i++) {
            const snap = refSnaps[i];
            if (!snap.exists || snap.data()?.ownerId === caller.uid) {
              chosenCode = candidateCodes[i];
              chosenSnap = snap;
              break;
            }
          }

          const newUserPayload: Record<string, unknown> = {
            uid: caller.uid,
            displayName: safeDisplayName,
            role: 'customer',
            referralCode: chosenCode,
            walletBalanceIqd: 0,
            cashbackBalanceIqd: 0,
            cashbackGrants: [],
            cashbackMaxExpiresAt: null,
            firstOrderUsed: false,
            referralCodeUsed: false,
            vndrPromoUsed: false,
            ordersCount: 0,
            createdAt: nowTs,
            updatedAt: nowTs,
          };
          if (rawPhotoUrl) newUserPayload.photoUrl = rawPhotoUrl;
          tx.set(userRef, newUserPayload);

          const refDocPayload = {
            code: chosenCode,
            ownerId: caller.uid,
            percent: REFERRAL_PERCENT,
            active: true,
            createdAt: nowTs,
            updatedAt: nowTs,
          };
          if (!chosenSnap.exists) {
            tx.set(adminDb.collection('referrals').doc(chosenCode), refDocPayload);
          }

          return {
            user: serializeFirestoreValue(newUserPayload),
            referralDoc: serializeFirestoreValue(chosenSnap.exists ? chosenSnap.data() : refDocPayload),
          };
        }

        const existing = (userSnap.data() || {}) as Record<string, unknown>;
        const existingCodeRaw = String(existing.referralCode || '').trim().toUpperCase();
        const primaryCode = VALID_REFERRAL_CODE_RE.test(existingCodeRaw)
          ? existingCodeRaw
          : buildUserReferralCode(caller.uid);
        const fallbackCode1 = generateRandomReferralCode();
        const fallbackCode2 = generateRandomReferralCode();

        const [primaryRefSnap, fbSnap1, fbSnap2] = await Promise.all([
          tx.get(adminDb.collection('referrals').doc(primaryCode)),
          tx.get(adminDb.collection('referrals').doc(fallbackCode1)),
          tx.get(adminDb.collection('referrals').doc(fallbackCode2)),
        ]);

        let finalCode = primaryCode;
        let finalRefDocData: Record<string, unknown> | null = null;
        let needsCreateRefDoc = false;

        if (!primaryRefSnap.exists) {
          needsCreateRefDoc = true;
        } else if (primaryRefSnap.data()?.ownerId === caller.uid) {
          finalRefDocData = primaryRefSnap.data() as Record<string, unknown>;
        } else if (!fbSnap1.exists) {
          finalCode = fallbackCode1;
          needsCreateRefDoc = true;
        } else if (!fbSnap2.exists) {
          finalCode = fallbackCode2;
          needsCreateRefDoc = true;
        }

        const userPatch: Record<string, unknown> = {};
        let needsUserPatch = false;

        if (finalCode !== existing.referralCode) {
          userPatch.referralCode = finalCode;
          needsUserPatch = true;
        }
        if (safeDisplayName && safeDisplayName !== existing.displayName) {
          userPatch.displayName = safeDisplayName;
          needsUserPatch = true;
        }
        if (rawPhotoUrl && rawPhotoUrl !== existing.photoUrl) {
          userPatch.photoUrl = rawPhotoUrl;
          needsUserPatch = true;
        }
        if (typeof existing.walletBalanceIqd !== 'number' || !Number.isFinite(existing.walletBalanceIqd)) {
          userPatch.walletBalanceIqd = 0;
          needsUserPatch = true;
        }
        if (typeof existing.firstOrderUsed !== 'boolean') {
          userPatch.firstOrderUsed = false;
          needsUserPatch = true;
        }

        if (needsUserPatch) {
          userPatch.updatedAt = nowTs;
          tx.update(userRef, userPatch);
        }

        if (needsCreateRefDoc) {
          finalRefDocData = {
            code: finalCode,
            ownerId: caller.uid,
            percent: REFERRAL_PERCENT,
            active: true,
            createdAt: nowTs,
            updatedAt: nowTs,
          };
          tx.set(adminDb.collection('referrals').doc(finalCode), finalRefDocData);
        }

        const mergedUser = { ...existing, ...userPatch };
        return {
          user: serializeFirestoreValue(mergedUser),
          referralDoc: serializeFirestoreValue(finalRefDocData),
        };
      });

      res.json({ ok: true, ...result });
    } catch (err) {
      console.error('[api/referrals/ensure-code] error:', err);
      res.status(500).json({ error: 'تعذر تهيئة كود الدعوة الخاص بحسابك حالياً.' });
    }
  });

  // 2. Prune expired cashback using authoritative server clock
  app.post('/api/wallet/prune-expired', sensitiveApiLimiter, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول أولاً.' });
      return;
    }

    try {
      const result = await adminDb.runTransaction(async (tx) => {
        const userRef = adminDb.collection('users').doc(caller.uid);
        const snap = await tx.get(userRef);
        if (!snap.exists) {
          return { missing: true, pruned: false, cashbackBalanceIqd: 0, cashbackGrants: [], cashbackMaxExpiresAtMs: 0 };
        }
        const data = (snap.data() || {}) as Record<string, unknown>;
        const nowMs = Timestamp.now().toMillis();
        const summary = pruneAndSummarizeCashback(
          data.cashbackGrants,
          data.cashbackBalanceIqd,
          nowMs
        );
        const prevMaxMs = toMillisCompat(data.cashbackMaxExpiresAt);
        const maxChanged =
          (summary.maxExpiresAtMs === 0 && prevMaxMs !== 0) ||
          (summary.maxExpiresAtMs > 0 && Math.abs(summary.maxExpiresAtMs - prevMaxMs) > 1000);

        if (summary.needsPrune || maxChanged) {
          tx.update(userRef, {
            cashbackBalanceIqd: summary.activeCashbackIqd,
            cashbackGrants: summary.activeGrants,
            cashbackMaxExpiresAt:
              summary.maxExpiresAtMs > 0
                ? Timestamp.fromMillis(summary.maxExpiresAtMs)
                : null,
            updatedAt: Timestamp.now(),
          });
        }

        return {
          missing: false,
          pruned: summary.needsPrune || maxChanged,
          cashbackBalanceIqd: summary.activeCashbackIqd,
          cashbackGrants: summary.activeGrants,
          cashbackMaxExpiresAtMs: summary.maxExpiresAtMs,
        };
      });

      if (result.missing) {
        res.status(404).json({ error: 'الحساب غير موجود.' });
        return;
      }

      res.json({ ok: true, ...result });
    } catch (err) {
      console.error('[api/wallet/prune-expired] error:', err);
      res.status(500).json({ error: 'تعذر تحديث صلاحية الكاش باك حالياً.' });
    }
  });

  // 3. Server-Authoritative Atomic Order Creation
  app.post('/api/orders/create', sensitiveApiLimiter, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب موثق لإتمام الطلب.' });
      return;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const rawAddr = (body.address && typeof body.address === 'object' ? body.address : body) as Record<string, unknown>;

    const customerName = String(rawAddr.customerName ?? rawAddr.fullName ?? '').trim().slice(0, 120);
    const phone = String(rawAddr.phone ?? '').trim().replace(/\s+/g, '');
    const instagramAccount = normalizeCustomerInstagram(rawAddr.instagramAccount);
    const governorate = String(rawAddr.governorate ?? '').trim();
    const district = String(rawAddr.district ?? '').trim().slice(0, 120);
    const fullAddress = String(rawAddr.fullAddress ?? '').trim().slice(0, 300);
    const notes = String(rawAddr.notes ?? '').trim().slice(0, 250);

    if (
      customerName.length < 2 ||
      !VALID_PHONE_RE.test(phone) ||
      !instagramAccount ||
      !IRAQI_GOVERNORATES.has(governorate) ||
      district.length < 2 ||
      fullAddress.length < 5
    ) {
      res.status(400).json({
        error:
          'بيانات المستلم غير مكتملة (يرجى التأكد من الاسم، رقم الهاتف العراقي، حساب إنستغرام، المحافظة، المنطقة، والعنوان الكامل).',
      });
      return;
    }

    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (rawItems.length === 0 || rawItems.length > MAX_ORDER_LINES) {
      res.status(400).json({ error: 'عدد أسطر السلة غير صالح (الحد الأقصى 40 منتجاً).' });
      return;
    }

    interface ParsedIncomingItem {
      key: string;
      goodsId: string;
      productId: string;
      sku: string;
      name: string;
      subBrand: string;
      colorName: string;
      colorSwatch: string;
      size: string;
      quantity: number;
      image: string;
      categoryName: string;
      isCustom: boolean;
    }

    const parsedItems: ParsedIncomingItem[] = [];
    let totalCount = 0;
    for (const rawIt of rawItems) {
      if (!rawIt || typeof rawIt !== 'object') {
        res.status(400).json({ error: 'أحد عناصر السلة غير صالح.' });
        return;
      }
      const it = rawIt as Record<string, unknown>;
      const goodsId = String(it.goodsId ?? it.productId ?? '').trim().slice(0, 64);
      const productId = String(it.productId ?? it.goodsId ?? '').trim().slice(0, 64);
      if (!goodsId || !VALID_ID_RE.test(goodsId)) {
        res.status(400).json({ error: 'معرف أحد المنتجات في السلة غير صالح.' });
        return;
      }
      const qty = Math.trunc(Number(it.quantity) || 0);
      if (!Number.isInteger(qty) || qty < 1 || qty > 99) {
        res.status(400).json({ error: 'كمية أحد المنتجات غير صالحة (يجب أن تكون بين 1 و 99).' });
        return;
      }
      totalCount += qty;
      parsedItems.push({
        key: String(it.key || goodsId).trim().slice(0, 120) || goodsId,
        goodsId,
        productId: productId || goodsId,
        sku: String(it.sku || '').trim().slice(0, 64),
        name: brandCleanServer(it.name || 'منتج فندر').slice(0, 220) || 'منتج فندر',
        subBrand: brandCleanServer(it.subBrand || 'VNDR').slice(0, 64) || 'VNDR',
        colorName: String(it.colorName || '').trim().slice(0, 80),
        colorSwatch: sanitizeColorSwatchServer(it.colorSwatch, 500),
        size: String(it.size || '').trim().slice(0, 48),
        quantity: qty,
        image: sanitizeHttpsUrlServer(it.image, 500),
        categoryName: String(it.categoryName || '').trim().slice(0, 80),
        isCustom: Boolean(it.isCustom) || !SHEIN_NUMERIC_ID_RE.test(goodsId),
      });
    }

    if (totalCount < MIN_ORDER_ITEMS || totalCount > MAX_ORDER_TOTAL_QTY) {
      res.status(400).json({
        error:
          totalCount < MIN_ORDER_ITEMS
            ? `أقل كمية مسموحة للطلب هي ${MIN_ORDER_ITEMS} منتجات (لديك حالياً ${totalCount}).`
            : `الحد الأقصى للقطع في الطلب الواحد هو ${MAX_ORDER_TOTAL_QTY} قطعة.`,
      });
      return;
    }

    const useWallet = Boolean(body.useWallet);
    const rawPromoCode = typeof body.promoCode === 'string' ? body.promoCode.trim().toUpperCase() : '';
    const rawReferralField = typeof body.referralCode === 'string' ? body.referralCode.trim().toUpperCase() : '';
    if (rawPromoCode && rawReferralField && rawPromoCode !== rawReferralField) {
      res.status(400).json({ error: 'لا يمكن دمج كود الخصم مع كود الإحالة في نفس الطلب.' });
      return;
    }
    const effectivePromoCode = rawPromoCode || rawReferralField;
    if (effectivePromoCode && !VALID_COUPON_CODE_RE.test(effectivePromoCode) && !VALID_REFERRAL_CODE_RE.test(effectivePromoCode)) {
      res.status(400).json({ error: 'صيغة كود الخصم أو الدعوة غير صالحة.' });
      return;
    }

    const requestedPaymentMethod = String(body.paymentMethod || 'super_qi').trim();
    if (requestedPaymentMethod === 'zain_cash') {
      res.status(400).json({
        error: 'تم إيقاف الدفع عبر زين كاش للطلبات الجديدة؛ يرجى التحويل عبر سوبر كي (الرافدين) أو استخدام رصيد المحفظة.',
      });
      return;
    }
    if (!['super_qi', 'wallet'].includes(requestedPaymentMethod)) {
      res.status(400).json({ error: 'وسيلة الدفع المختارة غير مدعومة حالياً.' });
      return;
    }
    const rawReceiptUrl = typeof body.receiptImageUrl === 'string' ? body.receiptImageUrl.trim().slice(0, 500) : '';
    const rawReceiptKey = typeof body.receiptImageKey === 'string' ? body.receiptImageKey.trim().slice(0, 300) : '';

    // 1. Live Stock Check & Authoritative SHEIN Price Resolution (Graceful Fallback on timeouts/unmatched)
    const sheinItems = parsedItems.filter((it) => !it.isCustom && SHEIN_NUMERIC_ID_RE.test(it.goodsId));
    if (sheinItems.length > 0) {
      try {
        const stockReport = await checkCartStockBatch(
          sheinItems.map((it) => ({
            goodsId: it.goodsId,
            skuCode: it.sku,
            size: it.size,
            colorName: it.colorName,
            name: it.name,
            quantity: it.quantity,
          })),
          true
        );

        const confirmedProblem = Array.isArray(stockReport.items)
          ? stockReport.items.find(
              (r) =>
                r.confirmedOutOfStock === true ||
                (r.checked === true && r.confirmedInsufficient === true)
            )
          : null;

        if (confirmedProblem) {
          const meta: string[] = [];
          if (confirmedProblem.colorName) meta.push(`اللون: ${confirmedProblem.colorName}`);
          if (confirmedProblem.size) meta.push(`القياس: ${confirmedProblem.size}`);
          const metaTxt = meta.length > 0 ? ` (${meta.join(' · ')})` : '';
          const errMsg =
            confirmedProblem.confirmedOutOfStock || confirmedProblem.availableStock <= 0
              ? `المنتج "${confirmedProblem.name}"${metaTxt} نفدت كميته حالياً لدى المورد ولا يمكن إتمام طلبه. يرجى حذفه من السلة للمتابعة.`
              : `الكمية المطلوبة من "${confirmedProblem.name}"${metaTxt} هي ${confirmedProblem.variantTotalQty}، بينما المتبقي حالياً هو ${confirmedProblem.availableStock} قطعة فقط. يرجى تعديل الكمية في السلة للمتابعة.`;
          res.status(409).json({
            error: errMsg,
            code: 'STOCK_UNAVAILABLE',
            stockReport: {
              allAvailable: false,
              verificationFailed: Boolean(stockReport.verificationFailed),
              items: stockReport.items,
            },
          });
          return;
        }
        if (stockReport.verificationFailed) {
          console.info('[api/orders/create] Proceeding with checkout under graceful stock fallback');
        }
      } catch (stockErr) {
        console.info('[api/orders/create] stock check error — graceful fallback proceeding:', stockErr);
      }
    }

    // Resolve authoritative SHEIN prices in parallel per unique goodsId
    const sheinDetailMap = new Map<
      string,
      {
        priceUsd: number;
        originalPriceUsd: number | null;
        sizes?: Array<{
          name?: string;
          skuCode?: string;
          priceUsd?: number | null;
          originalPriceUsd?: number | null;
        }>;
      }
    >();
    const uniqueSheinIds = Array.from(new Set(sheinItems.map((it) => it.goodsId)));
    const embeddedIndex = getEmbeddedPriceIndex();

    await Promise.all(
      uniqueSheinIds.map(async (gid) => {
        try {
          const detail = await fetchSheinProductDetail(gid, false, false);
          if (detail && Number(detail.priceUsd) > 0) {
            sheinDetailMap.set(gid, {
              priceUsd: Number(detail.priceUsd),
              originalPriceUsd:
                detail.originalPriceUsd != null && Number(detail.originalPriceUsd) > 0
                  ? Number(detail.originalPriceUsd)
                  : null,
              sizes: Array.isArray(detail.sizes) ? detail.sizes : undefined,
            });
            return;
          }
        } catch {
          // try indexed/embedded fallback
        }
        const indexed = getIndexedCatalogItemPrice(gid);
        if (indexed && Number(indexed.priceUsd) > 0) {
          sheinDetailMap.set(gid, {
            priceUsd: Number(indexed.priceUsd),
            originalPriceUsd:
              indexed.originalPriceUsd != null && Number(indexed.originalPriceUsd) > 0
                ? Number(indexed.originalPriceUsd)
                : null,
          });
          return;
        }
        const emb = embeddedIndex.get(gid);
        if (emb && (emb.priceUsd > 0 || (emb.priceIqdDirect && emb.priceIqdDirect > 0))) {
          sheinDetailMap.set(gid, emb);
        }
      })
    );

    const customGoodsIds = Array.from(
      new Set(parsedItems.filter((it) => it.isCustom).map((it) => it.goodsId))
    );

    // 2. Atomic Firestore Transaction for pricing/wallet/referral/order/log/cart
    try {
      const txResult = await adminDb.runTransaction(async (tx) => {
        const nowTs = Timestamp.now();
        const nowMs = nowTs.toMillis();
        const userRef = adminDb.collection('users').doc(caller.uid);

        // --- ALL READS FIRST ---
        const userSnap = await tx.get(userRef);

        const customProductSnaps = new Map<string, DocumentSnapshot>();
        for (const cGid of customGoodsIds) {
          const pSnap = await tx.get(adminDb.collection('products').doc(cGid));
          customProductSnaps.set(cGid, pSnap);
        }

        let refSnap: DocumentSnapshot | null = null;
        let couponSnap: DocumentSnapshot | null = null;
        if (effectivePromoCode && effectivePromoCode !== VNDR_COUPON_CODE) {
          if (VALID_REFERRAL_CODE_RE.test(effectivePromoCode)) {
            refSnap = await tx.get(adminDb.collection('referrals').doc(effectivePromoCode));
          }
          if (VALID_COUPON_CODE_RE.test(effectivePromoCode)) {
            couponSnap = await tx.get(adminDb.collection('coupons').doc(effectivePromoCode));
          }
        }

        const receiptCheck = rawReceiptUrl ? isValidReceiptProofUrlServer(rawReceiptUrl) : { valid: false, receiptKey: '' };
        const effectiveReceiptKey = receiptCheck.receiptKey || (VALID_RECEIPT_ID_RE.test(rawReceiptKey) ? rawReceiptKey : '');
        let rcSnap: DocumentSnapshot | null = null;
        if (effectiveReceiptKey && rawReceiptUrl.startsWith('receipt://')) {
          rcSnap = await tx.get(adminDb.collection('depositReceipts').doc(effectiveReceiptKey));
        }

        // --- VALIDATE ACCOUNT ---
        if (!userSnap.exists) {
          throw Object.assign(new Error('ACCOUNT_NOT_FOUND'), { status: 400, userMessage: 'تعذر العثور على ملف حسابك. يرجى إعادة تسجيل الدخول والمحاولة مجدداً.' });
        }
        const userData = (userSnap.data() || {}) as Record<string, unknown>;
        if (userData.accountBanned === true) {
          throw Object.assign(new Error('ACCOUNT_BANNED'), { status: 403, userMessage: 'تم حظر حسابك نهائياً ولا يمكنك إنشاء أي طلبات جديدة.' });
        }
        const restrictedUntilMs = toMillisCompat(userData.accountRestrictedUntil);
        if (restrictedUntilMs > nowMs) {
          throw Object.assign(new Error('ACCOUNT_RESTRICTED'), { status: 403, userMessage: 'تم تقييد حسابك مؤقتاً لمدة 24 ساعة ولا يمكنك إنشاء طلبات حالياً.' });
        }

        // --- RESOLVE AUTHORITATIVE ITEM PRICES ---
        let saleSubtotalIqd = 0;
        let subtotalOriginalIqd = 0;
        const normalizedOrderItems: Array<Record<string, unknown>> = [];

        for (const it of parsedItems) {
          let unitSaleIqd = 0;
          let unitOrigIqd = 0;
          let itemPriceUsd = 0;
          let itemOrigUsd: number | null = null;
          let priceIqdDirect: number | null = null;
          let originalPriceIqdDirect: number | null = null;

          if (it.isCustom) {
            const cSnap = customProductSnaps.get(it.goodsId);
            if (!cSnap || !cSnap.exists || cSnap.data()?.active !== true) {
              throw Object.assign(new Error('PRODUCT_UNAVAILABLE'), {
                status: 400,
                userMessage: `المنتج "${it.name}" غير متوفر حالياً. يرجى إزالته من السلة.`,
              });
            }
            const pData = cSnap.data() as Record<string, unknown>;
            unitSaleIqd = roundUpTo250Server(
              Math.max(250, Math.round((Number(pData.priceIqd) || 0) * GLOBAL_PRICE_MULTIPLIER))
            );
            const pOrig =
              pData.originalPriceIqd != null &&
              Math.round((Number(pData.originalPriceIqd) || 0) * GLOBAL_PRICE_MULTIPLIER) > unitSaleIqd
                ? roundUpTo250Server(
                    Math.round((Number(pData.originalPriceIqd) || 0) * GLOBAL_PRICE_MULTIPLIER)
                  )
                : null;
            unitOrigIqd =
              calculateCompareAtPrice(it.goodsId, unitSaleIqd, pOrig) ??
              (pOrig && pOrig > unitSaleIqd ? pOrig : unitSaleIqd);
            priceIqdDirect = unitSaleIqd;
            originalPriceIqdDirect = pOrig;
            itemPriceUsd = Math.round((unitSaleIqd / 1560) * 10000) / 10000;
            itemOrigUsd = pOrig ? Math.round((pOrig / 1560) * 10000) / 10000 : null;
          } else {
            const srvP = sheinDetailMap.get(it.goodsId);
            if (!srvP || srvP.priceUsd <= 0) {
              throw Object.assign(new Error('PRICE_RESOLUTION_FAILED'), {
                status: 502,
                userMessage: `تعذر التحقق من السعر الحالي للمنتج "${it.name}". يرجى المحاولة مجدداً بعد لحظات.`,
              });
            }
            let matchedSize: {
              name?: string;
              skuCode?: string;
              priceUsd?: number | null;
              originalPriceUsd?: number | null;
            } | undefined;
            if (Array.isArray(srvP.sizes) && srvP.sizes.length > 0) {
              const cleanSku = it.sku.trim();
              const cleanSize = it.size.trim().toLowerCase();
              const cleanColor = it.colorName.trim().toLowerCase();
              matchedSize =
                srvP.sizes.find(
                  (sz) =>
                    (cleanSku && String(sz.skuCode || '').trim() === cleanSku) ||
                    (cleanSize && String(sz.name || '').trim().toLowerCase() === cleanSize)
                ) ||
                (cleanColor && cleanColor !== 'كما في الصورة' && (!cleanSize || cleanSize === 'مقاس واحد')
                  ? srvP.sizes.find((sz) => String(sz.name || '').trim().toLowerCase() === cleanColor)
                  : undefined);
            }
            itemPriceUsd =
              matchedSize && Number(matchedSize.priceUsd) > 0
                ? Number(matchedSize.priceUsd)
                : Number(srvP.priceUsd);
            itemOrigUsd =
              matchedSize && matchedSize.originalPriceUsd != null && Number(matchedSize.originalPriceUsd) > 0
                ? Number(matchedSize.originalPriceUsd)
                : srvP.originalPriceUsd != null && Number(srvP.originalPriceUsd) > 0
                  ? Number(srvP.originalPriceUsd)
                  : null;
            const itemExtraRate = getCategoryExtraSurchargeRate({
              catId: (srvP as { catId?: string }).catId,
              categoryName: (srvP as { categoryName?: string }).categoryName,
              name: (srvP as { name?: string }).name || it.name,
              extraSurchargeRate: (srvP as { extraSurchargeRate?: number }).extraSurchargeRate,
            });
            unitSaleIqd = calculateIqdPrice(itemPriceUsd, itemExtraRate);
            const calcOrig = calculateOriginalIqdPrice(itemOrigUsd, unitSaleIqd, itemExtraRate);
            unitOrigIqd =
              calculateCompareAtPrice(it.goodsId, unitSaleIqd, calcOrig) ??
              (calcOrig && calcOrig > unitSaleIqd ? calcOrig : unitSaleIqd);
          }

          if (unitSaleIqd <= 0) {
            throw Object.assign(new Error('INVALID_UNIT_PRICE'), {
              status: 400,
              userMessage: `تعذر احتساب سعر المنتج "${it.name}".`,
            });
          }

          saleSubtotalIqd += unitSaleIqd * it.quantity;
          subtotalOriginalIqd += unitOrigIqd * it.quantity;

          const normItem: Record<string, unknown> = {
            key: it.key,
            productId: it.productId,
            goodsId: it.goodsId,
            sku: it.sku,
            name: it.name,
            subBrand: it.subBrand,
            colorName: it.colorName,
            colorSwatch: it.colorSwatch,
            size: it.size,
            priceUsd: itemPriceUsd,
            originalPriceUsd: itemOrigUsd,
            quantity: it.quantity,
            image: it.image,
            source: 'store',
          };
          if (it.categoryName) normItem.categoryName = it.categoryName;
          if (priceIqdDirect !== null) normItem.priceIqdDirect = priceIqdDirect;
          if (originalPriceIqdDirect !== null) normItem.originalPriceIqdDirect = originalPriceIqdDirect;
          normalizedOrderItems.push(normItem);
        }

        // --- UNIFIED MINIMUM ORDER CHECK (ALL ACCOUNTS) ---
        if (totalCount < MIN_ORDER_ITEMS || saleSubtotalIqd < MIN_ORDER_SUBTOTAL_IQD) {
          const missI = Math.max(0, MIN_ORDER_ITEMS - totalCount);
          const missA = Math.max(0, MIN_ORDER_SUBTOTAL_IQD - saleSubtotalIqd);
          const parts: string[] = [];
          if (missI > 0) parts.push(`${missI} ${missI === 1 ? 'قطعة' : 'قطع'}`);
          if (missA > 0) parts.push(`${missA.toLocaleString('en-US')} د.ع`);
          throw Object.assign(new Error('MIN_ORDER_NOT_MET'), {
            status: 400,
            userMessage: `أضف ${parts.join(' / ')} لإكمال الحد الأدنى للطلب (${MIN_ORDER_ITEMS} قطع و ${MIN_ORDER_SUBTOTAL_IQD.toLocaleString('en-US')} د.ع).`,
          });
        }

        // --- VALIDATE PROMO, VNDR GIFT COUPON, OR REFERRAL (NO STACKING) ---
        let appliedReferralCode = '';
        let appliedReferralOwnerId = '';
        let appliedCouponCode = '';
        let promoDiscountPercent = 0;
        let promoDiscountIqd = 0;
        let appliedVndrCoupon = false;

        if (effectivePromoCode) {
          if (effectivePromoCode === VNDR_COUPON_CODE) {
            const vndrEval = evaluateVndrCoupon(
              totalCount,
              saleSubtotalIqd,
              userData.vndrPromoUsed === true
            );
            if (!vndrEval.eligible) {
              if (vndrEval.reason === 'already_used') {
                throw Object.assign(new Error('VNDR_ALREADY_USED'), {
                  status: 400,
                  userMessage: `لقد استخدمت كود ${VNDR_COUPON_CODE} سابقاً؛ يحق لكل حساب استخدامه لمرة واحدة فقط.`,
                });
              }
              const vParts: string[] = [];
              if (vndrEval.missingItems > 0) {
                vParts.push(`${vndrEval.missingItems} ${vndrEval.missingItems === 1 ? 'قطعة' : 'قطع'}`);
              }
              if (vndrEval.missingAmountIqd > 0) {
                vParts.push(`${vndrEval.missingAmountIqd.toLocaleString('en-US')} د.ع`);
              }
              throw Object.assign(new Error('VNDR_MIN_NOT_MET'), {
                status: 400,
                userMessage: `الكود متاح عند ${VNDR_COUPON_MIN_ITEMS} قطع و${VNDR_COUPON_MIN_SUBTOTAL_IQD.toLocaleString('en-US')} د.ع فأكثر (يتبقّى ${vParts.join(' و ')})`,
              });
            }
            appliedCouponCode = VNDR_COUPON_CODE;
            promoDiscountPercent = 0;
            promoDiscountIqd = VNDR_COUPON_DISCOUNT_IQD;
            appliedVndrCoupon = true;
          } else {
            const refData = refSnap && refSnap.exists ? (refSnap.data() as Record<string, unknown>) : null;
            const couponData = couponSnap && couponSnap.exists ? (couponSnap.data() as Record<string, unknown>) : null;

            if (refData && refData.active === true) {
              const refOwnerId = String(refData.ownerId || '').trim();
              if (!refOwnerId || refOwnerId === caller.uid) {
                throw Object.assign(new Error('SELF_REFERRAL'), {
                  status: 400,
                  userMessage: 'لا يمكنك استخدام كود الدعوة الخاص بك شخصياً. أرسل الكود لأصدقائك للحصول على رصيد المحفظة.',
                });
              }
              if (userData.referralCodeUsed === true) {
                throw Object.assign(new Error('REFERRAL_ALREADY_USED'), {
                  status: 400,
                  userMessage: 'لقد استخدمت كود إحالة سابقاً؛ يحق لكل مستخدم الاستفادة من كود إحالة واحد فقط لمرة واحدة.',
                });
              }
              appliedReferralCode = effectivePromoCode;
              appliedReferralOwnerId = refOwnerId;
              promoDiscountPercent = REFERRAL_PERCENT;
              promoDiscountIqd = Math.round(saleSubtotalIqd * (promoDiscountPercent / 100));
            } else if (couponData && couponData.active === true) {
              const minOrderIqd = Math.max(0, Math.round(Number(couponData.minOrderIqd) || 0));
              if (minOrderIqd > 0 && saleSubtotalIqd <= minOrderIqd) {
                throw Object.assign(new Error('COUPON_MIN_NOT_MET'), {
                  status: 400,
                  userMessage: `كود الخصم (${effectivePromoCode}) يعمل فقط مع الطلبات التي تتجاوز ${minOrderIqd.toLocaleString('en-US')} د.ع.`,
                });
              }
              appliedCouponCode = effectivePromoCode;
              promoDiscountPercent = Math.max(1, Math.min(80, Math.round(Number(couponData.percent) || 0)));
              promoDiscountIqd = Math.round(saleSubtotalIqd * (promoDiscountPercent / 100));
            } else {
              throw Object.assign(new Error('PROMO_INVALID'), {
                status: 400,
                userMessage: 'كود الخصم أو الدعوة غير صالح أو منتهي الصلاحية حالياً.',
              });
            }
          }
        }

        const afterDiscountsIqd = Math.max(0, saleSubtotalIqd - promoDiscountIqd);

        // Unified shipping rule computed STRICTLY on pre-discount, pre-delivery saleSubtotalIqd
        // so applying VNDR (5,000 IQD) never causes an eligible order to lose free shipping!
        const priorOrdersCount = Math.max(0, Math.round(Number(userData.ordersCount) || 0));
        const shippingFeeIqd = computeShippingFeeIqd(totalCount, priorOrdersCount, saleSubtotalIqd);
        const totalBeforeWalletIqd = afterDiscountsIqd + shippingFeeIqd;

        // --- SERVER-CLOCK CASHBACK PRUNE + FIFO WALLET DEDUCTION ---
        const walletPlan = computeFifoWalletDeduction(
          userData.walletBalanceIqd,
          userData.cashbackGrants,
          useWallet ? totalBeforeWalletIqd : 0,
          nowMs
        );
        const walletUsedIqd = walletPlan.totalUsedIqd;
        const totalAfterDiscountIqd = Math.max(0, totalBeforeWalletIqd - walletUsedIqd);

        // Enforce strict accounting identity
        if (totalAfterDiscountIqd + walletUsedIqd !== afterDiscountsIqd + shippingFeeIqd) {
          throw new Error('ACCOUNTING_INVARIANT_MISMATCH');
        }

        // --- PAYMENT & RECEIPT VALIDATION ---
        let finalPaymentMethod = totalAfterDiscountIqd === 0 ? 'wallet' : requestedPaymentMethod;
        if (totalAfterDiscountIqd > 0 && finalPaymentMethod === 'wallet') {
          throw Object.assign(new Error('WALLET_INSUFFICIENT_FOR_FULL'), {
            status: 400,
            userMessage: 'رصيد المحفظة المتاح لا يغطي كامل مبلغ الطلب؛ يرجى اختيار وسيلة دفع للعربون المتبقي.',
          });
        }
        const depositPercent = finalPaymentMethod === 'wallet' ? 0 : 10;
        const depositAmountIqd = finalPaymentMethod === 'wallet' ? 0 : computeDepositIqd(totalAfterDiscountIqd);

        if (finalPaymentMethod !== 'wallet') {
          if (!receiptCheck.valid) {
            throw Object.assign(new Error('RECEIPT_REQUIRED'), {
              status: 400,
              userMessage: 'يرجى رفع صورة إيصال تحويل العربون (10%) الصالحة قبل تثبيت الطلب.',
            });
          }
          if (rawReceiptUrl.startsWith('receipt://')) {
            if (!rcSnap || !rcSnap.exists || rcSnap.data()?.ownerId !== caller.uid) {
              throw Object.assign(new Error('RECEIPT_NOT_OWNED'), {
                status: 400,
                userMessage: 'تعذر التحقق من صورة إيصال التحويل المحفوظة. يرجى إعادة رفع صورة الإيصال والمحاولة مجدداً.',
              });
            }
            if (rcSnap.data()?.usedByOrderId) {
              throw Object.assign(new Error('RECEIPT_ALREADY_USED'), {
                status: 400,
                userMessage: 'تم استخدام صورة إيصال التحويل هذه في طلب سابق. يرجى رفع إيصال التحويل الجديد لهذا الطلب.',
              });
            }
          }
        }

        const orderId = generateOrderId();
        const totalAfterDiscountUsd = Math.round((totalAfterDiscountIqd / USD_TO_IQD) * 100) / 100;

        const orderPayload: Record<string, unknown> = {
          orderId,
          ownerId: caller.uid,
          customerName,
          phone,
          instagramAccount,
          governorate,
          district,
          fullAddress,
          notes,
          items: normalizedOrderItems,
          totalCount,
          subtotalOriginalIqd,
          saleSubtotalIqd,
          totalAfterDiscountIqd,
          totalAfterDiscountUsd,
          shippingFeeIqd,
          firstOrderDiscountPercent: 0,
          firstOrderDiscountIqd: 0,
          walletUsedIqd,
          walletDeductionBreakdown: walletPlan.breakdown,
          depositPercent,
          depositAmountIqd,
          paymentMethod: finalPaymentMethod,
          status: 'pending',
          createdAt: nowTs,
          updatedAt: nowTs,
        };

        if (finalPaymentMethod !== 'wallet') {
          orderPayload.receiptImageUrl = rawReceiptUrl;
          if (effectiveReceiptKey) {
            orderPayload.receiptImageKey = effectiveReceiptKey;
          }
        }

        if (appliedReferralCode && appliedReferralOwnerId) {
          orderPayload.referralCode = appliedReferralCode;
          orderPayload.referralOwnerId = appliedReferralOwnerId;
          orderPayload.referralDiscountPercent = REFERRAL_PERCENT;
          orderPayload.referralDiscountIqd = promoDiscountIqd;
          orderPayload.referralRewardIqd = computeReferralRewardIqd(afterDiscountsIqd);
          orderPayload.referralCredited = false;
        } else if (appliedCouponCode) {
          orderPayload.promoCode = appliedCouponCode;
          orderPayload.promoDiscountPercent = promoDiscountPercent;
          orderPayload.promoDiscountIqd = promoDiscountIqd;
        }

        const userPatch: Record<string, unknown> = {
          walletBalanceIqd: walletPlan.nextPermanentIqd,
          cashbackBalanceIqd: walletPlan.nextCashbackIqd,
          cashbackGrants: walletPlan.nextGrants,
          cashbackMaxExpiresAt:
            walletPlan.nextMaxExpiresAtMs > 0
              ? Timestamp.fromMillis(walletPlan.nextMaxExpiresAtMs)
              : null,
          ordersCount: priorOrdersCount + 1,
          lastWalletOrderId: orderId,
          lastWalletOrderDeductedIqd: walletUsedIqd,
          updatedAt: nowTs,
        };
        if (appliedReferralCode) {
          userPatch.referralCodeUsed = true;
          userPatch.usedReferralCode = appliedReferralCode;
          userPatch.lastReferralOrderId = orderId;
        }
        if (appliedVndrCoupon) {
          userPatch.vndrPromoUsed = true;
          userPatch.lastVndrPromoOrderId = orderId;
        }

        // --- ALL WRITES SECOND ---
        tx.set(adminDb.collection('orders').doc(orderId), orderPayload);
        tx.update(userRef, userPatch);
        if (
          finalPaymentMethod !== 'wallet' &&
          rawReceiptUrl.startsWith('receipt://') &&
          effectiveReceiptKey &&
          rcSnap &&
          rcSnap.exists
        ) {
          tx.update(adminDb.collection('depositReceipts').doc(effectiveReceiptKey), {
            usedByOrderId: orderId,
            usedAt: nowTs,
          });
        }

        if (walletUsedIqd > 0) {
          const dedLogId = 'DED_' + orderId;
          tx.set(
            adminDb.collection('users').doc(caller.uid).collection('walletLogs').doc(dedLogId),
            {
              logId: dedLogId,
              ownerId: caller.uid,
              amountIqd: -walletUsedIqd,
              reason: `استخدام رصيد المحفظة في الطلب #${orderId}`,
              kind: 'deduction',
              orderId,
              createdAt: nowTs,
            }
          );
        }

        tx.set(adminDb.collection('carts').doc(caller.uid), {
          ownerId: caller.uid,
          items: [],
          updatedAt: nowTs,
        });

        return {
          orderId,
          order: serializeFirestoreValue(orderPayload),
          user: serializeFirestoreValue({ ...userData, ...userPatch }),
          summary: {
            totalCount,
            originalSubtotalIqd: subtotalOriginalIqd,
            saleSubtotalIqd,
            promoDiscountPercent,
            promoDiscountIqd,
            shippingFeeIqd,
            walletUsedIqd,
            cashbackUsedIqd: walletPlan.breakdown.cashbackUsedIqd,
            permanentUsedIqd: walletPlan.breakdown.permanentUsedIqd,
            finalIqd: totalAfterDiscountIqd,
            finalUsd: totalAfterDiscountUsd,
            depositPercent,
            depositIqd: depositAmountIqd,
            remainingIqd: Math.max(0, totalAfterDiscountIqd - depositAmountIqd),
          },
        };
      });

      res.json({ ok: true, ...txResult });
    } catch (err: unknown) {
      const customErr = err as { status?: number; userMessage?: string; message?: string };
      if (customErr && typeof customErr.status === 'number' && customErr.userMessage) {
        res.status(customErr.status).json({ error: customErr.userMessage });
        return;
      }
      console.error('[api/orders/create] tx error:', err);
      res.status(500).json({ error: 'تعذر تثبيت الطلب حالياً. يرجى المحاولة مجدداً.' });
    }
  });

  // 4. Customer Address Edit on Pending Orders Only
  app.post('/api/orders/update-address', sensitiveApiLimiter, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول أولاً.' });
      return;
    }

    const orderId = String(req.body?.orderId || '').trim();
    if (!orderId || !VALID_ID_RE.test(orderId) || orderId.length > 64) {
      res.status(400).json({ error: 'رقم الطلب غير صالح.' });
      return;
    }

    const customerName = String(req.body?.customerName || '').trim().slice(0, 120);
    const phone = String(req.body?.phone || '').trim().replace(/\s+/g, '');
    const governorate = String(req.body?.governorate || '').trim();
    const district = String(req.body?.district || '').trim().slice(0, 120);
    const fullAddress = String(req.body?.fullAddress || '').trim().slice(0, 300);
    const notes = String(req.body?.notes || '').trim().slice(0, 250);

    if (customerName.length < 2) {
      res.status(400).json({ error: 'يرجى كتابة اسم المستلم (حرفين على الأقل).' });
      return;
    }
    if (!VALID_PHONE_RE.test(phone)) {
      res.status(400).json({ error: 'رقم الهاتف العراقي يجب أن يتكون من 11 رقماً ويبدأ بـ 07.' });
      return;
    }
    if (!IRAQI_GOVERNORATES.has(governorate)) {
      res.status(400).json({ error: 'يرجى اختيار المحافظة من محافظات العراق.' });
      return;
    }
    if (district.length < 2) {
      res.status(400).json({ error: 'يرجى كتابة القضاء أو المنطقة أو الحي.' });
      return;
    }
    if (fullAddress.length < 5) {
      res.status(400).json({ error: 'يرجى كتابة العنوان الكامل (5 أحرف على الأقل).' });
      return;
    }

    try {
      await adminDb.runTransaction(async (tx) => {
        const orderRef = adminDb.collection('orders').doc(orderId);
        const snap = await tx.get(orderRef);
        if (!snap.exists) {
          throw Object.assign(new Error('NOT_FOUND'), { status: 404, userMessage: 'تعذر العثور على هذا الطلب.' });
        }
        const ord = snap.data() as Record<string, unknown>;
        if (!caller.isAdmin && ord.ownerId !== caller.uid) {
          throw Object.assign(new Error('FORBIDDEN'), { status: 403, userMessage: 'لا تملك صلاحية تعديل هذا الطلب.' });
        }
        if (ord.status !== 'pending' && !caller.isAdmin) {
          throw Object.assign(new Error('NOT_PENDING'), {
            status: 400,
            userMessage: 'يمكن تعديل عنوان التوصيل فقط للطلبات التي ما زالت قيد المراجعة.',
          });
        }
        tx.update(orderRef, {
          customerName,
          phone,
          governorate,
          district,
          fullAddress,
          notes,
          updatedAt: Timestamp.now(),
        });
      });

      res.json({ ok: true, orderId });
    } catch (err: unknown) {
      const customErr = err as { status?: number; userMessage?: string };
      if (customErr && typeof customErr.status === 'number' && customErr.userMessage) {
        res.status(customErr.status).json({ error: customErr.userMessage });
        return;
      }
      console.error('[api/orders/update-address] error:', err);
      res.status(500).json({ error: 'تعذر تحديث عنوان التوصيل حالياً.' });
    }
  });

  // 5. Atomic Delivery Confirmation (Customer OR Admin) + 2% Cashback + Referrer Reward
  app.post('/api/orders/confirm-delivery', sensitiveApiLimiter, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول أولاً.' });
      return;
    }

    const orderId = String(req.body?.orderId || '').trim();
    if (!orderId || !VALID_ID_RE.test(orderId) || orderId.length > 64) {
      res.status(400).json({ error: 'رقم الطلب غير صالح.' });
      return;
    }
    const rawTrackingCode =
      req.body?.trackingCode !== undefined && req.body?.trackingCode !== null
        ? String(req.body.trackingCode).replace(/[^0-9]/g, '').slice(0, 4)
        : '';
    const hasAdminNotes = typeof req.body?.adminNotes === 'string';
    const cleanAdminNotes = hasAdminNotes ? String(req.body.adminNotes).trim().slice(0, 400) : '';

    try {
      const result = await adminDb.runTransaction(async (tx) => {
        const nowTs = Timestamp.now();
        const nowMs = nowTs.toMillis();
        const orderRef = adminDb.collection('orders').doc(orderId);
        const metaRef = adminDb.collection('adminOrderMeta').doc(orderId);

        // --- ALL READS FIRST ---
        const orderSnap = await tx.get(orderRef);
        if (!orderSnap.exists) {
          throw Object.assign(new Error('NOT_FOUND'), { status: 404, userMessage: 'تعذر العثور على هذا الطلب.' });
        }
        const ord = (orderSnap.data() || {}) as Record<string, unknown>;
        const ownerId = String(ord.ownerId || '').trim();

        if (!caller.isAdmin && ownerId !== caller.uid) {
          throw Object.assign(new Error('FORBIDDEN'), { status: 403, userMessage: 'لا تملك صلاحية تعديل هذا الطلب.' });
        }
        if (ord.status === 'cancelled') {
          throw Object.assign(new Error('ORDER_CANCELLED'), {
            status: 400,
            userMessage: 'لا يمكن تأكيد استلام طلب ملغى.',
          });
        }

        const metaSnap = caller.isAdmin ? await tx.get(metaRef) : null;
        const existingMetaCode =
          metaSnap && metaSnap.exists && typeof metaSnap.data()?.trackingCode === 'string'
            ? String(metaSnap.data()?.trackingCode)
            : '';
        const resolvedAdminCode = VALID_FOUR_DIGIT_RE.test(rawTrackingCode)
          ? rawTrackingCode
          : VALID_FOUR_DIGIT_RE.test(existingMetaCode)
            ? existingMetaCode
            : '';

        if (caller.isAdmin && !VALID_FOUR_DIGIT_RE.test(resolvedAdminCode)) {
          throw Object.assign(new Error('MISSING_TRACKING_CODE'), {
            status: 400,
            code: 'MISSING_TRACKING_CODE',
            userMessage: 'خطوة إلزامية: يرجى كتابة رمز تمييز مكون من 4 أرقام فقط قبل تأكيد العربون أو التسليم.',
          });
        }

        if (!caller.isAdmin && ord.status !== 'delivered' && !isOrderEligibleForCustomerDelivery(ord, nowMs)) {
          throw Object.assign(new Error('NOT_SHIPPED'), {
            status: 403,
            userMessage: 'يتفعّل زر «تم التسليم» فقط عند وصول الطلب إلى مرحلة التوصيل المباشر إلى محافظتك.',
          });
        }

        const buyerRef = adminDb.collection('users').doc(ownerId);
        const cbLogId = 'CB_' + orderId;
        const cbLogRef = buyerRef.collection('walletLogs').doc(cbLogId);
        const [buyerSnap, cbLogSnap] = await Promise.all([
          ownerId ? tx.get(buyerRef) : Promise.resolve(null),
          ownerId ? tx.get(cbLogRef) : Promise.resolve(null),
        ]);

        const refOwnerId = String(ord.referralOwnerId || '').trim();
        const refCode = String(ord.referralCode || '').trim().toUpperCase();
        const hasReferralLink = Boolean(refCode && refOwnerId && refOwnerId !== ownerId);
        const refOwnerRef = hasReferralLink ? adminDb.collection('users').doc(refOwnerId) : null;
        const refStatsRef = hasReferralLink
          ? adminDb.collection('users').doc(refOwnerId).collection('private').doc('referralStats')
          : null;
        const refLogRef = hasReferralLink
          ? adminDb.collection('users').doc(refOwnerId).collection('walletLogs').doc('REF_' + orderId)
          : null;
        const refDocRef = hasReferralLink ? adminDb.collection('referrals').doc(refCode) : null;

        const [refOwnerSnap, refStatsSnap, refLogSnap, refDocSnap] = hasReferralLink
          ? await Promise.all([
              tx.get(refOwnerRef!),
              tx.get(refStatsRef!),
              tx.get(refLogRef!),
              tx.get(refDocRef!),
            ])
          : [null, null, null, null];

        const wasAlreadyDelivered = ord.status === 'delivered';
        const orderPatch: Record<string, unknown> = {
          status: 'delivered',
          updatedAt: nowTs,
        };
        if (caller.isAdmin) {
          if (hasAdminNotes) orderPatch.adminNotes = cleanAdminNotes;
          if (!ord.depositConfirmedAt) orderPatch.depositConfirmedAt = nowTs;
        }

        // --- CASHBACK LOGIC (IDEMPOTENT) ---
        const eligibleBaseIqd = computeOrderCashbackEligibleBaseIqd(ord);
        const computedCbIqd = computeCashbackIqd(eligibleBaseIqd);
        const prevOrdCbIqd = Math.max(0, Math.round(Number(ord.cashbackAmountIqd) || 0));
        const cbAmountToCredit = ord.cashbackCredited && prevOrdCbIqd > 0 ? prevOrdCbIqd : computedCbIqd;

        let cashbackCreditedIqd = 0;
        let cashbackExpiresAtMs = 0;
        const cbLogMissing = Boolean(cbLogSnap && !cbLogSnap.exists);
        const shouldCreditCashback =
          CASHBACK_PERCENT > 0 &&
          Boolean(buyerSnap && buyerSnap.exists && cbLogMissing && cbAmountToCredit > 0) &&
          (!ord.cashbackCredited || (toMillisCompat(ord.cashbackExpiresAt) > nowMs));

        if (shouldCreditCashback && buyerSnap && buyerSnap.exists) {
          const buyerData = (buyerSnap.data() || {}) as Record<string, unknown>;
          const existingExpMs = ord.cashbackCredited ? toMillisCompat(ord.cashbackExpiresAt) : 0;
          cashbackExpiresAtMs = existingExpMs > nowMs ? existingExpMs : nowMs + CASHBACK_EXPIRY_MS;
          const cbExpiresTs = Timestamp.fromMillis(cashbackExpiresAtMs);

          const prunedBuyer = pruneAndSummarizeCashback(
            buyerData.cashbackGrants,
            buyerData.cashbackBalanceIqd,
            nowMs
          );
          const nextCb = appendCashbackGrantBounded(prunedBuyer.activeGrants, {
            id: cbLogId,
            orderId,
            amountIqd: cbAmountToCredit,
            remainingIqd: cbAmountToCredit,
            grantedAtMs: nowMs,
            expiresAtMs: cashbackExpiresAtMs,
          });

          tx.update(buyerRef, {
            cashbackBalanceIqd: nextCb.balanceIqd,
            cashbackGrants: nextCb.grants,
            cashbackMaxExpiresAt:
              nextCb.maxExpiresAtMs > 0 ? Timestamp.fromMillis(nextCb.maxExpiresAtMs) : null,
            lastCashbackOrderId: orderId,
            updatedAt: nowTs,
          });

          tx.set(cbLogRef, {
            logId: cbLogId,
            ownerId,
            amountIqd: cbAmountToCredit,
            reason: `كاش باك 2% للطلب #${orderId} بعد تأكيد الاستلام (صالح لمدة 14 يوم)`,
            kind: 'cashback',
            orderId,
            expiresAt: cbExpiresTs,
            createdAt: nowTs,
          });

          orderPatch.cashbackAmountIqd = cbAmountToCredit;
          orderPatch.cashbackCredited = true;
          orderPatch.cashbackExpiresAt = cbExpiresTs;
          cashbackCreditedIqd = cbAmountToCredit;
        }

        // --- REFERRER REWARD LOGIC (IDEMPOTENT) ---
        let referralCreditedIqd = 0;
        if (
          hasReferralLink &&
          ord.referralCredited !== true &&
          refOwnerSnap &&
          refOwnerSnap.exists &&
          refLogSnap &&
          !refLogSnap.exists
        ) {
          const orderNetForReward = Math.max(
            0,
            Math.round(Number(ord.totalAfterDiscountIqd) || 0) +
              Math.round(Number(ord.walletUsedIqd) || 0) -
              Math.round(Number(ord.shippingFeeIqd) || 0)
          );
          const rewardIqd =
            Number(ord.referralRewardIqd) === REFERRAL_REWARD_LOW_IQD ||
            Number(ord.referralRewardIqd) === REFERRAL_REWARD_HIGH_IQD
              ? Number(ord.referralRewardIqd)
              : computeReferralRewardIqd(orderNetForReward);

          if (rewardIqd > 0) {
            const refOwnerData = (refOwnerSnap.data() || {}) as Record<string, unknown>;
            const curRefWallet = Math.max(0, Math.round(Number(refOwnerData.walletBalanceIqd) || 0));
            const nextRefWallet = Math.min(MAX_WALLET_IQD, curRefWallet + rewardIqd);

            tx.update(refOwnerRef!, {
              walletBalanceIqd: nextRefWallet,
              updatedAt: nowTs,
            });

            const refLogId = 'REF_' + orderId;
            tx.set(refLogRef!, {
              logId: refLogId,
              ownerId: refOwnerId,
              amountIqd: rewardIqd,
              reason: `مكافأة دعوة صديق (${rewardIqd.toLocaleString('en-US')} د.ع) للطلب #${orderId} بعد تأكيد تسليم الطلب`,
              kind: 'referral_reward',
              orderId,
              createdAt: nowTs,
            });

            const prevStats =
              refStatsSnap && refStatsSnap.exists
                ? (refStatsSnap.data() as Record<string, unknown>)
                : refDocSnap && refDocSnap.exists
                  ? (refDocSnap.data() as Record<string, unknown>)
                  : {};
            const nextUses = Math.max(0, Math.round(Number(prevStats.totalUses) || 0)) + 1;
            const nextEarned = Math.max(0, Math.round(Number(prevStats.totalEarnedIqd) || 0)) + rewardIqd;

            tx.set(
              refStatsRef!,
              {
                ownerId: refOwnerId,
                code: refCode,
                totalUses: nextUses,
                totalEarnedIqd: nextEarned,
                updatedAt: nowTs,
              },
              { merge: true }
            );

            orderPatch.referralCredited = true;
            orderPatch.referralRewardIqd = rewardIqd;
            referralCreditedIqd = rewardIqd;
          }
        }

        if (caller.isAdmin && VALID_FOUR_DIGIT_RE.test(resolvedAdminCode) && resolvedAdminCode !== existingMetaCode) {
          tx.set(metaRef, {
            orderId,
            trackingCode: resolvedAdminCode,
            updatedAt: nowTs,
          });
        }

        tx.update(orderRef, orderPatch);

        return {
          orderId,
          alreadyDelivered: wasAlreadyDelivered,
          cashbackCreditedIqd,
          cashbackExpiresAtMs,
          referralCreditedIqd,
          trackingCode: resolvedAdminCode || undefined,
        };
      });

      res.json({ ok: true, ...result });
    } catch (err: unknown) {
      const customErr = err as { status?: number; code?: string; userMessage?: string };
      if (customErr && typeof customErr.status === 'number' && customErr.userMessage) {
        res.status(customErr.status).json({
          error: customErr.userMessage,
          code: customErr.code,
        });
        return;
      }
      console.error('[api/orders/confirm-delivery] error:', err);
      res.status(500).json({ error: 'تعذر تأكيد استلام الطلب حالياً. يرجى المحاولة مجدداً.' });
    }
  });

  // 6. Admin Atomic Cancel Order (reverses permanent wallet & temporary cashback cleanly + refund log)
  app.post('/api/admin/orders/cancel', sensitiveApiLimiter, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب الإدارة أولاً.' });
      return;
    }
    if (!caller.isAdmin) {
      res.status(403).json({ error: 'هذا الإجراء مخصص لحساب الإدارة فقط.' });
      return;
    }

    const orderId = String(req.body?.orderId || '').trim();
    if (!orderId || !VALID_ID_RE.test(orderId) || orderId.length > 64) {
      res.status(400).json({ error: 'رقم الطلب غير صالح.' });
      return;
    }
    const hasAdminNotes = typeof req.body?.adminNotes === 'string';
    const cleanAdminNotes = hasAdminNotes ? String(req.body.adminNotes).trim().slice(0, 400) : '';

    try {
      const result = await adminDb.runTransaction(async (tx) => {
        const nowTs = Timestamp.now();
        const nowMs = nowTs.toMillis();
        const ordRef = adminDb.collection('orders').doc(orderId);
        const ordSnap = await tx.get(ordRef);
        if (!ordSnap.exists) {
          throw Object.assign(new Error('NOT_FOUND'), { status: 404, userMessage: 'تعذر العثور على هذا الطلب.' });
        }
        const ord = (ordSnap.data() || {}) as Record<string, unknown>;
        const ownerId = String(ord.ownerId || '').trim();
        const refOwnerId = String(ord.referralOwnerId || '').trim();

        const [custSnap, refundLogSnap, cbLogSnap, refOwnerSnap, refLogSnap, refStatsSnap] =
          await Promise.all([
            ownerId ? tx.get(adminDb.collection('users').doc(ownerId)) : Promise.resolve(null),
            ownerId
              ? tx.get(adminDb.collection('users').doc(ownerId).collection('walletLogs').doc('REFUND_' + orderId))
              : Promise.resolve(null),
            ownerId
              ? tx.get(adminDb.collection('users').doc(ownerId).collection('walletLogs').doc('CB_' + orderId))
              : Promise.resolve(null),
            refOwnerId ? tx.get(adminDb.collection('users').doc(refOwnerId)) : Promise.resolve(null),
            refOwnerId
              ? tx.get(adminDb.collection('users').doc(refOwnerId).collection('walletLogs').doc('REF_' + orderId))
              : Promise.resolve(null),
            refOwnerId
              ? tx.get(adminDb.collection('users').doc(refOwnerId).collection('private').doc('referralStats'))
              : Promise.resolve(null),
          ]);

        let reversal = { refundedTotalIqd: 0, clawedBackCashbackIqd: 0, clawedBackReferralIqd: 0 };
        if (ord.status !== 'cancelled') {
          reversal = applyCancelFinancialReversal({
            tx,
            adminDb,
            orderId,
            ord,
            custSnap,
            refundLogSnap,
            cbLogSnap,
            refOwnerSnap,
            refLogSnap,
            refStatsSnap,
            nowMs,
            nowTs,
          });
        }

        const ordPatch: Record<string, unknown> = {
          status: 'cancelled',
          updatedAt: nowTs,
        };
        if (hasAdminNotes) ordPatch.adminNotes = cleanAdminNotes;
        if (reversal.clawedBackCashbackIqd > 0) ordPatch.cashbackCredited = false;
        if (reversal.clawedBackReferralIqd > 0) ordPatch.referralCredited = false;

        tx.update(ordRef, ordPatch);

        return {
          orderId,
          alreadyCancelled: ord.status === 'cancelled',
          ...reversal,
        };
      });

      res.json({ ok: true, ...result });
    } catch (err: unknown) {
      const customErr = err as { status?: number; userMessage?: string };
      if (customErr && typeof customErr.status === 'number' && customErr.userMessage) {
        res.status(customErr.status).json({ error: customErr.userMessage });
        return;
      }
      console.error('[api/admin/orders/cancel] error:', err);
      res.status(500).json({ error: 'تعذر إلغاء الطلب حالياً.' });
    }
  });

  // 7. Admin Atomic Delete Order (runs same financial reversal if not cancelled yet, then deletes)
  app.post('/api/admin/orders/delete', sensitiveApiLimiter, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب الإدارة أولاً.' });
      return;
    }
    if (!caller.isAdmin) {
      res.status(403).json({ error: 'هذا الإجراء مخصص لحساب الإدارة فقط.' });
      return;
    }

    const orderId = String(req.body?.orderId || '').trim();
    if (!orderId || !VALID_ID_RE.test(orderId) || orderId.length > 64) {
      res.status(400).json({ error: 'رقم الطلب غير صالح.' });
      return;
    }

    try {
      const result = await adminDb.runTransaction(async (tx) => {
        const nowTs = Timestamp.now();
        const nowMs = nowTs.toMillis();
        const ordRef = adminDb.collection('orders').doc(orderId);
        const metaRef = adminDb.collection('adminOrderMeta').doc(orderId);
        const [ordSnap, metaSnap] = await Promise.all([tx.get(ordRef), tx.get(metaRef)]);
        if (!ordSnap.exists) {
          throw Object.assign(new Error('NOT_FOUND'), { status: 404, userMessage: 'تعذر العثور على هذا الطلب.' });
        }
        const ord = (ordSnap.data() || {}) as Record<string, unknown>;
        const ownerId = String(ord.ownerId || '').trim();
        const refOwnerId = String(ord.referralOwnerId || '').trim();

        const [custSnap, refundLogSnap, cbLogSnap, refOwnerSnap, refLogSnap, refStatsSnap] =
          await Promise.all([
            ownerId ? tx.get(adminDb.collection('users').doc(ownerId)) : Promise.resolve(null),
            ownerId
              ? tx.get(adminDb.collection('users').doc(ownerId).collection('walletLogs').doc('REFUND_' + orderId))
              : Promise.resolve(null),
            ownerId
              ? tx.get(adminDb.collection('users').doc(ownerId).collection('walletLogs').doc('CB_' + orderId))
              : Promise.resolve(null),
            refOwnerId ? tx.get(adminDb.collection('users').doc(refOwnerId)) : Promise.resolve(null),
            refOwnerId
              ? tx.get(adminDb.collection('users').doc(refOwnerId).collection('walletLogs').doc('REF_' + orderId))
              : Promise.resolve(null),
            refOwnerId
              ? tx.get(adminDb.collection('users').doc(refOwnerId).collection('private').doc('referralStats'))
              : Promise.resolve(null),
          ]);

        let reversal = { refundedTotalIqd: 0, clawedBackCashbackIqd: 0, clawedBackReferralIqd: 0 };
        if (ord.status !== 'cancelled') {
          reversal = applyCancelFinancialReversal({
            tx,
            adminDb,
            orderId,
            ord,
            custSnap,
            refundLogSnap,
            cbLogSnap,
            refOwnerSnap,
            refLogSnap,
            refStatsSnap,
            nowMs,
            nowTs,
          });
        }

        tx.delete(ordRef);
        if (metaSnap.exists) {
          tx.delete(metaRef);
        }

        return { orderId, ...reversal };
      });

      res.json({ ok: true, ...result });
    } catch (err: unknown) {
      const customErr = err as { status?: number; userMessage?: string };
      if (customErr && typeof customErr.status === 'number' && customErr.userMessage) {
        res.status(customErr.status).json({ error: customErr.userMessage });
        return;
      }
      console.error('[api/admin/orders/delete] error:', err);
      res.status(500).json({ error: 'تعذر حذف الطلب حالياً.' });
    }
  });

  // 8. Admin Paginated & Full-Database Users Search (> 100 users, name / phone / referralCode / UID)
  app.get('/api/admin/users', sensitiveApiLimiter, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = await requireVerifiedFirebaseUser(req);
    if (!caller) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب الإدارة أولاً.' });
      return;
    }
    if (!caller.isAdmin) {
      res.status(403).json({ error: 'هذه البيانات مخصصة لحساب الإدارة فقط.' });
      return;
    }

    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase().slice(0, 120) : '';
    const limitRaw = Number(req.query.limit || 60);
    const pageLimit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(100, Math.floor(limitRaw)) : 60;
    const cursorId = typeof req.query.cursor === 'string' ? req.query.cursor.trim().slice(0, 128) : '';

    try {
      // Build phone lookup map from recent 400 orders
      const orderMetaByUid = new Map<
        string,
        { phone: string; customerName: string; lastOrderId: string }
      >();
      const ordersSnap = await adminDb
        .collection('orders')
        .orderBy('createdAt', 'desc')
        .limit(400)
        .select('ownerId', 'phone', 'customerName', 'orderId')
        .get();
      ordersSnap.forEach((d) => {
        const o = d.data() || {};
        const oUid = String(o.ownerId || '').trim();
        if (oUid && !orderMetaByUid.has(oUid)) {
          orderMetaByUid.set(oUid, {
            phone: String(o.phone || ''),
            customerName: String(o.customerName || ''),
            lastOrderId: String(o.orderId || d.id),
          });
        }
      });

      const nowMs = Date.now();
      const mapUserDoc = (d: DocumentSnapshot) => {
        const u = (d.data() || {}) as Record<string, unknown>;
        const uid = String(u.uid || d.id);
        const cb = pruneAndSummarizeCashback(u.cashbackGrants, u.cashbackBalanceIqd, nowMs);
        const extra = orderMetaByUid.get(uid);
        return serializeFirestoreValue({
          ...u,
          uid,
          cashbackBalanceIqd: cb.activeCashbackIqd,
          cashbackGrants: cb.activeGrants,
          cashbackMaxExpiresAt:
            cb.maxExpiresAtMs > 0 ? Timestamp.fromMillis(cb.maxExpiresAtMs) : null,
          matchedOrderPhone: extra?.phone || '',
          matchedOrderCustomerName: extra?.customerName || '',
          matchedLastOrderId: extra?.lastOrderId || '',
        }) as Record<string, unknown>;
      };

      if (!q) {
        let query = adminDb
          .collection('users')
          .orderBy('updatedAt', 'desc')
          .limit(pageLimit + 1);
        if (cursorId && VALID_ID_RE.test(cursorId)) {
          const cursorSnap = await adminDb.collection('users').doc(cursorId).get();
          if (cursorSnap.exists) {
            query = adminDb
              .collection('users')
              .orderBy('updatedAt', 'desc')
              .startAfter(cursorSnap)
              .limit(pageLimit + 1);
          }
        }
        const snap = await query.get();
        const docs = snap.docs;
        const hasMore = docs.length > pageLimit;
        const pageDocs = hasMore ? docs.slice(0, pageLimit) : docs;
        const users = pageDocs.map(mapUserDoc);
        const nextCursor = hasMore && pageDocs.length > 0 ? pageDocs[pageDocs.length - 1].id : null;
        res.json({ ok: true, users, hasMore, nextCursor });
        return;
      }

      // Search mode across full users collection + phone lookup from orders
      const phoneMatchingUids = new Set<string>();
      for (const [uidKey, metaVal] of orderMetaByUid.entries()) {
        const hay = `${metaVal.phone} ${metaVal.customerName} ${metaVal.lastOrderId}`.toLowerCase();
        if (hay.includes(q)) phoneMatchingUids.add(uidKey);
      }

      if (VALID_PHONE_RE.test(q)) {
        const exactPhoneOrders = await adminDb
          .collection('orders')
          .where('phone', '==', q)
          .limit(20)
          .select('ownerId', 'phone', 'customerName', 'orderId')
          .get();
        exactPhoneOrders.forEach((d) => {
          const o = d.data() || {};
          const oUid = String(o.ownerId || '').trim();
          if (oUid) {
            phoneMatchingUids.add(oUid);
            if (!orderMetaByUid.has(oUid)) {
              orderMetaByUid.set(oUid, {
                phone: String(o.phone || ''),
                customerName: String(o.customerName || ''),
                lastOrderId: String(o.orderId || d.id),
              });
            }
          }
        });
      }

      const matchedUsers: Array<Record<string, unknown>> = [];
      const seenUids = new Set<string>();

      // Direct UID or referral code lookup first
      const qUpper = q.toUpperCase();
      if (VALID_REFERRAL_CODE_RE.test(qUpper)) {
        const refSnap = await adminDb.collection('referrals').doc(qUpper).get();
        const ownerId = refSnap.exists ? String(refSnap.data()?.ownerId || '').trim() : '';
        if (ownerId) {
          const uSnap = await adminDb.collection('users').doc(ownerId).get();
          if (uSnap.exists) {
            matchedUsers.push(mapUserDoc(uSnap));
            seenUids.add(uSnap.id);
          }
        }
      }

      // Scan users in pages up to 1500 to find partial matches reliably across >100 users
      let scanCursor: DocumentSnapshot | null = null;
      for (let batchIdx = 0; batchIdx < 5 && matchedUsers.length < pageLimit; batchIdx++) {
        let scanQuery = adminDb.collection('users').orderBy('updatedAt', 'desc').limit(300);
        if (scanCursor) {
          scanQuery = adminDb
            .collection('users')
            .orderBy('updatedAt', 'desc')
            .startAfter(scanCursor)
            .limit(300);
        }
        const scanSnap = await scanQuery.get();
        if (scanSnap.empty) break;

        for (const docSnap of scanSnap.docs) {
          if (seenUids.has(docSnap.id)) continue;
          const raw = docSnap.data() || {};
          const uid = String(raw.uid || docSnap.id);
          const extra = orderMetaByUid.get(uid);
          const hay = [
            raw.displayName,
            uid,
            raw.referralCode,
            extra?.phone,
            extra?.customerName,
            extra?.lastOrderId,
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();

          if (phoneMatchingUids.has(uid) || hay.includes(q)) {
            matchedUsers.push(mapUserDoc(docSnap));
            seenUids.add(docSnap.id);
            if (matchedUsers.length >= pageLimit) break;
          }
        }
        if (scanSnap.docs.length < 300) break;
        scanCursor = scanSnap.docs[scanSnap.docs.length - 1];
      }

      res.json({
        ok: true,
        users: matchedUsers,
        hasMore: false,
        nextCursor: null,
      });
    } catch (err) {
      console.error('[api/admin/users] error:', err);
      res.status(500).json({ error: 'تعذر البحث في قائمة المستخدمين حالياً.' });
    }
  });
}
