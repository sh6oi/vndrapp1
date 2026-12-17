import { IQD_EXCHANGE_RATE, type CartProduct } from '../types/cart';

const usdFormatter = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const iqdFormatter = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 0,
});

export function formatUsd(amount: number): string {
  return `$${usdFormatter.format(amount)}`;
}

export function toIqd(usdAmount: number, rate: number = IQD_EXCHANGE_RATE): number {
  return Math.round(usdAmount * rate);
}

export function formatIqd(iqdAmount: number): string {
  return `${iqdFormatter.format(iqdAmount)} د.ع`;
}

const URL_EXTRACT_REGEX =
  /https?:\/\/[^\s<>"'\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+/i;

export function extractCleanLink(rawInput: string): string {
  const match = rawInput.trim().match(URL_EXTRACT_REGEX);
  return match ? match[0].replace(/[.,،;!?)]+$/, '') : rawInput.trim();
}

export function sanitizeCartInput(rawInput: string): string {
  const match = rawInput.match(URL_EXTRACT_REGEX);
  if (match) {
    return match[0].replace(/[.,،;!?)]+$/, '');
  }
  return rawInput;
}

export function getProductAppUrl(item: CartProduct): string {
  const cleanGoodsId = item.goodsId.trim();
  if (
    /^\d{1,20}$/.test(cleanGoodsId) &&
    typeof window !== 'undefined' &&
    /^https?:\/\//i.test(window.location.origin)
  ) {
    return `${window.location.origin}/p/${cleanGoodsId}`;
  }
  return (item.productUrl || item.name).trim();
}

export function buildOrderMessage(
  items: CartProduct[],
  cartUrl: string,
  totalUsd: number,
  totalIqd: number
): string {
  // Group identical products + variants so duplicate quantities combine accurately
  const grouped: {
    key: string;
    imageLink: string;
    quantity: number;
  }[] = [];

  for (const item of items) {
    const key = `${item.goodsId || item.image || item.name}|${item.variant.trim()}`;
    const imageLink = (item.image || getProductAppUrl(item)).trim();
    const existing = grouped.find((g) => g.key === key);
    if (existing) {
      existing.quantity += item.quantity;
    } else {
      grouped.push({
        key,
        imageLink,
        quantity: item.quantity,
      });
    }
  }

  const repeatedItems = grouped.filter((entry) => entry.quantity > 1);
  const totalCount = items.reduce((sum, item) => sum + item.quantity, 0);
  const cleanUrl = extractCleanLink(cartUrl);

  const sections: string[] = ['أريد أن أقوم بطلب هذه السلة:'];

  if (cleanUrl) {
    sections.push('', `رابط السلة:\n${cleanUrl}`);
  }

  sections.push(
    '',
    `عدد القطع: ${totalCount}`,
    `السعر النهائي بالدولار: ${formatUsd(totalUsd)}`,
    `السعر النهائي بالدينار العراقي: ${formatIqd(totalIqd)}`
  );

  if (repeatedItems.length > 0) {
    const repeatedBlock = repeatedItems
      .map((entry) => `${entry.imageLink} (${entry.quantity})`)
      .join('\n──────────\n');
    sections.push('', 'المنتجات المكررة:', repeatedBlock);
  }

  return sections.join('\n');
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
