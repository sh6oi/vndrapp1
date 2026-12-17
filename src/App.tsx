import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Check, Copy, Instagram, Link2, Loader2, Play, X } from 'lucide-react';
import {
  IQD_EXCHANGE_RATE,
  type CartProduct,
  type SheinCartResponse,
} from './types/cart';
import {
  buildOrderMessage,
  copyTextToClipboard,
  extractCleanLink,
  formatIqd,
  formatUsd,
  sanitizeCartInput,
  toIqd,
} from './utils/format';
import { ProductRow } from './components/ProductRow';

const SAMPLE_CART_URL =
  'https://onelink.shein.com/64/6bj9t27ce6gf?shc=2_RhiQWZroVgL';

const FENDER_INSTAGRAM_URL = 'https://www.instagram.com/vndr1q/';
const TUTORIAL_VIDEO_URL = '/assets/aistudio/Untitled_design_48b61ad0.mp4';

export default function App() {
  const [urlInput, setUrlInput] = useState('');
  const [loadedUrl, setLoadedUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<CartProduct[]>([]);
  const [unavailableItems, setUnavailableItems] = useState<CartProduct[]>([]);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showTutorialVideo, setShowTutorialVideo] = useState(false);

  useEffect(() => {
    if (!showTutorialVideo) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setShowTutorialVideo(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showTutorialVideo]);

  const handleUrlInputChange = (rawValue: string) => {
    const cleaned = sanitizeCartInput(rawValue);
    setUrlInput(cleaned);
  };

  const fetchCart = async (targetUrl: string) => {
    const cleaned = extractCleanLink(targetUrl);
    if (!cleaned) {
      setError('يرجى لصق رابط سلة شي إن أولاً.');
      return;
    }

    if (cleaned !== urlInput) {
      setUrlInput(cleaned);
    }

    setLoading(true);
    setError(null);
    setCopied(false);

    try {
      const response = await fetch('/api/shein-cart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: cleaned }),
      });

      const data = (await response.json()) as SheinCartResponse & {
        error?: string;
      };

      if (!response.ok) {
        setError(data.error || 'تعذر قراءة السلة من هذا الرابط.');
        setHasLoaded(false);
        setItems([]);
        setUnavailableItems([]);
        return;
      }

      setItems(data.items || []);
      setUnavailableItems(data.unavailableItems || []);
      setLoadedUrl(cleaned);
      setHasLoaded(true);
    } catch {
      setError('حدث خطأ في الاتصال بالخادم. يرجى المحاولة مرة أخرى.');
      setHasLoaded(false);
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void fetchCart(urlInput);
  };

  const handleTrySample = () => {
    setUrlInput(SAMPLE_CART_URL);
    void fetchCart(SAMPLE_CART_URL);
  };

  const handleUpdateQty = (id: string, delta: number) => {
    setCopied(false);
    setItems((prev) =>
      prev.map((item) =>
        item.id === id
          ? { ...item, quantity: Math.max(1, Math.min(99, item.quantity + delta)) }
          : item
      )
    );
  };

  const handleRemoveItem = (id: string) => {
    setCopied(false);
    setItems((prev) => prev.filter((item) => item.id !== id));
  };

  const totals = useMemo(() => {
    const totalCount = items.reduce((sum, item) => sum + item.quantity, 0);
    const totalUsd =
      Math.round(
        items.reduce((sum, item) => sum + item.priceUsd * item.quantity, 0) * 100
      ) / 100;
    const totalIqd = toIqd(totalUsd, IQD_EXCHANGE_RATE);
    return { totalCount, totalUsd, totalIqd };
  }, [items]);

  const orderMessage = useMemo(() => {
    if (items.length === 0) return '';
    return buildOrderMessage(
      items,
      loadedUrl || urlInput,
      totals.totalUsd,
      totals.totalIqd
    );
  }, [items, loadedUrl, urlInput, totals.totalUsd, totals.totalIqd]);

  const handleCopyMessage = async () => {
    if (!orderMessage) return;
    const ok = await copyTextToClipboard(orderMessage);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#F6F6F3] text-[#0D0D0D]">
      {/* Sleek Black & Yellow Brand Header */}
      <header className="bg-[#0D0D0D] text-white border-b border-[#222220]">
        <div className="max-w-lg mx-auto px-4 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              aria-hidden="true"
              className="w-8 h-8 rounded-lg bg-[#FACC15] text-[#0D0D0D] font-bold text-base flex items-center justify-center shrink-0"
            >
              ف
            </span>
            <span className="text-[15px] sm:text-base font-bold tracking-tight text-white truncate">
              حاسبة سلة شي إن من فندر
            </span>
          </div>
          <span className="text-xs text-[#D4D4CE] tabular-nums whitespace-nowrap shrink-0">
            الإمارات · 1,520 د.ع
          </span>
        </div>
      </header>

      {/* Mobile-First Main Container */}
      <main className="flex-1 max-w-lg w-full mx-auto px-4 py-6 sm:py-8 space-y-5">
        {/* Link Input Card */}
        <section
          aria-label="إدخال رابط السلة"
          className="bg-white border border-[#E5E5E0] rounded-2xl p-4 sm:p-5"
        >
          <h1 className="text-xl font-bold tracking-tight text-[#0D0D0D] leading-snug">
            احسب سعر سلة شي إن
          </h1>
          <p className="mt-1.5 text-xs sm:text-sm text-[#5E5E5A] leading-relaxed">
            الصق رابط مشاركة السلة من تطبيق شي إن لعرض الأسعار الدقيقة لمتجر
            الإمارات بالدولار الأمريكي والدينار العراقي.
          </p>

          <form onSubmit={handleSubmit} className="mt-4 space-y-3">
            <div className="relative">
              <Link2
                className="w-4 h-4 text-[#7A7A74] absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="text"
                value={urlInput}
                onChange={(e) => handleUrlInputChange(e.target.value)}
                placeholder="https://onelink.shein.com/..."
                dir="ltr"
                aria-label="رابط سلة شي إن"
                className="w-full h-12 pr-10 pl-10 bg-[#F7F7F4] focus:bg-white border border-[#D8D8D2] rounded-xl text-sm text-[#0D0D0D] placeholder:text-[#999993] focus:outline-none focus:border-[#0D0D0D] focus:ring-2 focus:ring-[#FACC15]/50 transition-colors text-left"
              />
              {urlInput && (
                <button
                  type="button"
                  onClick={() => {
                    setUrlInput('');
                    setError(null);
                  }}
                  aria-label="مسح الرابط"
                  className="w-9 h-9 flex items-center justify-center text-[#7A7A74] hover:text-[#0D0D0D] absolute left-1.5 top-1/2 -translate-y-1/2 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full h-12 px-5 bg-[#FACC15] hover:bg-[#EAB308] active:bg-[#CA8A04] text-[#0D0D0D] text-sm font-bold rounded-xl disabled:opacity-60 disabled:cursor-not-allowed transition-colors inline-flex items-center justify-center gap-2 cursor-pointer"
            >
              {loading && <Loader2 className="w-4 h-4 animate-spin" />}
              <span>{loading ? 'جاري حساب السلة...' : 'احسب السلة الآن'}</span>
            </button>

            <button
              type="button"
              onClick={() => setShowTutorialVideo(true)}
              className="w-full h-11 px-4 bg-[#0D0D0D] hover:bg-[#222220] active:bg-[#000000] text-white text-sm font-semibold rounded-xl transition-colors inline-flex items-center justify-center gap-2 cursor-pointer"
            >
              <Play className="w-4 h-4 text-[#FACC15] fill-[#FACC15] shrink-0" />
              <span>طريقة الطلب مع فندر</span>
            </button>

            <div className="pt-0.5 flex items-center justify-between gap-2 text-xs text-[#6B6B65]">
              <span>أسعار دولة الإمارات (× 1,520)</span>
              <button
                type="button"
                onClick={handleTrySample}
                disabled={loading}
                className="text-[#0D0D0D] font-semibold underline underline-offset-4 decoration-[#EAB308] hover:text-[#444440] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                جرّب الرابط المثال
              </button>
            </div>
          </form>

          {error && (
            <div
              role="alert"
              className="mt-4 px-3.5 py-3 bg-[#FEF2F2] border border-[#FECACA] rounded-xl text-xs sm:text-sm text-[#991B1B]"
            >
              {error}
            </div>
          )}
        </section>

        {/* Loading Skeleton */}
        {loading && (
          <section
            aria-label="جاري تحميل السلة"
            className="space-y-4"
          >
            <div className="bg-[#0D0D0D] rounded-2xl p-5 grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <div className="h-3 w-20 bg-white/15 rounded" />
                <div className="h-7 w-24 bg-white/25 rounded" />
              </div>
              <div className="space-y-2 border-r border-white/15 pr-4">
                <div className="h-3 w-24 bg-white/15 rounded" />
                <div className="h-7 w-28 bg-[#FACC15]/30 rounded" />
              </div>
            </div>
            <div className="bg-white border border-[#E5E5E0] rounded-2xl p-4 space-y-4">
              {[1, 2, 3].map((n) => (
                <div key={n} className="flex items-center gap-3">
                  <div className="w-16 h-20 bg-[#F0F0EC] rounded-xl shrink-0" />
                  <div className="flex-1 space-y-2">
                    <div className="h-3.5 w-4/5 bg-[#EDEDEA] rounded" />
                    <div className="h-3 w-1/3 bg-[#F3F3F0] rounded" />
                    <div className="h-4 w-24 bg-[#EDEDEA] rounded" />
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Results Flow */}
        {!loading && hasLoaded && (
          <>
            {/* 1. Final Price Summary (Black & Yellow High-Contrast Card) */}
            <section
              aria-label="السعر النهائي للسلة"
              className="bg-[#0D0D0D] text-white rounded-2xl p-5"
            >
              <div className="flex items-center justify-between text-xs text-[#A8A8A2] pb-3.5 border-b border-white/10">
                <span>ملخص السلة (متجر الإمارات)</span>
                <span className="tabular-nums">
                  {totals.totalCount}{' '}
                  {totals.totalCount === 1 ? 'قطعة' : 'قطع'}
                </span>
              </div>

              <div className="mt-4 grid grid-cols-2 gap-4">
                <div>
                  <div className="text-xs text-[#B8B8B2]">
                    السعر النهائي بالدولار
                  </div>
                  <div
                    className="mt-1 text-2xl sm:text-[26px] font-bold text-white tabular-nums"
                    dir="ltr"
                  >
                    {formatUsd(totals.totalUsd)}
                  </div>
                </div>

                <div className="border-r border-white/15 pr-4">
                  <div className="text-xs text-[#B8B8B2]">
                    بالدينار العراقي
                  </div>
                  <div className="mt-1 text-2xl sm:text-[26px] font-bold text-[#FACC15] tabular-nums">
                    {formatIqd(totals.totalIqd)}
                  </div>
                  <div className="mt-0.5 text-[11px] text-[#9E9E98] tabular-nums">
                    المجموع بالدولار × 1,520
                  </div>
                </div>
              </div>
            </section>

            {/* 2. Dynamic Copyable Message & Fender Instagram Contact Card */}
            {items.length > 0 && (
              <section
                aria-label="نسخ رسالة الطلب والتواصل عبر إنستغرام فندر"
                className="bg-white border border-[#E5E5E0] rounded-2xl p-4 sm:p-5 space-y-3.5"
              >
                <div>
                  <h2 className="text-[15px] font-bold text-[#0D0D0D]">
                    يجب نسخ هذه الرسالة وإرسالها للطلب
                  </h2>
                  <p className="mt-1 text-xs text-[#5E5E5A] leading-relaxed">
                    انسخ الرسالة الجاهزة أدناه وأرسلها إلى حساب{' '}
                    <span className="font-semibold text-[#0D0D0D]">فندر</span>{' '}
                    (<span dir="ltr" className="font-semibold text-[#0D0D0D]">@vndr1q</span>) على إنستغرام لإتمام طلبك. تُضاف روابط صور المنتجات المكررة مع العدد تلقائياً فقط عند تكرار أي منتج أكثر من مرة.
                  </p>
                </div>

                <div
                  aria-label="نص الرسالة الجاهز للنسخ"
                  className="bg-[#F7F7F4] border border-[#E5E5E0] rounded-xl p-3.5 text-xs leading-relaxed text-[#1A1A18] whitespace-pre-wrap break-words max-h-56 overflow-y-auto select-all"
                >
                  {orderMessage}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-0.5">
                  <button
                    type="button"
                    onClick={handleCopyMessage}
                    className="h-12 px-4 bg-[#FACC15] hover:bg-[#EAB308] active:bg-[#CA8A04] text-[#0D0D0D] text-sm font-bold rounded-xl transition-colors inline-flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap"
                  >
                    {copied ? (
                      <>
                        <Check className="w-4 h-4" />
                        <span>تم نسخ الرسالة</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-4 h-4" />
                        <span>نسخ الرسالة</span>
                      </>
                    )}
                  </button>

                  <a
                    href={FENDER_INSTAGRAM_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="h-12 px-4 bg-[#0D0D0D] hover:bg-[#262624] text-white text-sm font-bold rounded-xl transition-colors inline-flex items-center justify-center gap-2 whitespace-nowrap"
                  >
                    <Instagram className="w-4 h-4 text-[#FACC15] shrink-0" />
                    <span>إنستغرام فندر (@vndr1q)</span>
                  </a>
                </div>
              </section>
            )}

            {/* 3. Detailed Itemized Products List */}
            <section
              aria-label="تفاصيل المنتجات"
              className="bg-white border border-[#E5E5E0] rounded-2xl overflow-hidden"
            >
              <div className="px-4 sm:px-5 py-3.5 border-b border-[#ECECE8] flex items-center justify-between text-xs font-semibold text-[#5E5E5A]">
                <span>تفاصيل المنتجات ({items.length})</span>
                <span>تعديل الكمية يحدّث الرسالة تلقائياً</span>
              </div>

              <div className="px-4 sm:px-5">
                {items.length > 0 ? (
                  items.map((item, idx) => (
                    <ProductRow
                      key={item.id}
                      item={item}
                      index={idx}
                      exchangeRate={IQD_EXCHANGE_RATE}
                      onUpdateQty={handleUpdateQty}
                      onRemove={handleRemoveItem}
                    />
                  ))
                ) : (
                  <div className="py-10 text-center text-sm text-[#666660]">
                    تمت إزالة جميع المنتجات. الصق الرابط مجدداً لإعادة الحساب.
                  </div>
                )}
              </div>

              {items.length > 0 && (
                <div className="px-4 sm:px-5 py-4 bg-[#F9F9F6] border-t border-[#ECECE8] flex items-center justify-between gap-3">
                  <span className="text-xs sm:text-sm font-bold text-[#0D0D0D]">
                    المجموع النهائي ({totals.totalCount})
                  </span>
                  <div className="flex items-baseline gap-3">
                    <span
                      className="text-sm font-bold text-[#0D0D0D] tabular-nums"
                      dir="ltr"
                    >
                      {formatUsd(totals.totalUsd)}
                    </span>
                    <span className="text-sm font-bold text-[#0D0D0D] bg-[#FACC15] px-2 py-0.5 rounded-md tabular-nums">
                      {formatIqd(totals.totalIqd)}
                    </span>
                  </div>
                </div>
              )}

              {unavailableItems.length > 0 && (
                <div className="px-4 sm:px-5 py-4 border-t border-[#ECECE8] bg-[#FCFCFA]">
                  <h3 className="text-xs font-semibold text-[#7A7A74] mb-1">
                    منتجات غير متوفرة حالياً (غير محسوبة في المجموع)
                  </h3>
                  {unavailableItems.map((item, idx) => (
                    <ProductRow
                      key={item.id}
                      item={item}
                      index={idx}
                      exchangeRate={IQD_EXCHANGE_RATE}
                    />
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </main>

      {/* Quiet Footer */}
      <footer className="py-5 text-center text-xs text-[#7A7A74]">
        حاسبة سلة شي إن من فندر
      </footer>

      {/* Tutorial Video Modal */}
      {showTutorialVideo && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="طريقة الطلب مع فندر"
          onClick={() => setShowTutorialVideo(false)}
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm bg-[#0D0D0D] border border-white/15 rounded-2xl overflow-hidden shadow-2xl"
          >
            <div className="px-4 py-3 flex items-center justify-between border-b border-white/10">
              <div className="flex items-center gap-2">
                <Play className="w-4 h-4 text-[#FACC15] fill-[#FACC15]" />
                <h2 className="text-sm font-bold text-white">
                  طريقة الطلب مع فندر
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setShowTutorialVideo(false)}
                aria-label="إغلاق الفيديو"
                className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 text-white flex items-center justify-center transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="bg-black flex items-center justify-center">
              <video
                src={TUTORIAL_VIDEO_URL}
                controls
                autoPlay
                playsInline
                className="w-full max-h-[75vh] object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
