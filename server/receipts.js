import { PDFParse } from 'pdf-parse';

// Lines that are clearly not a purchasable item (totals, tax, payment method).
const NON_ITEM_LINE = /\b(total|sous[- ]?total|subtotal|tva|vat|change|monnaie|esp[eè]ces|carte|cash|paiement|payment|merci|thank)\b/i;
const DATE_RE = /(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/;
const PRICE_AT_END_RE = /^(.{2,60}?)\s+(\d+[.,]\d{2})\s*(?:€|eur)?\s*$/i;

// OCR runs out-of-process in a PaddleOCR microservice (see ocr-service/) since
// PaddleOCR has no Node bindings. Unlike the tesseract.js worker this replaced,
// PaddleOCR loads one language model per request rather than a combined one,
// so only a single language can be requested at a time (defaults to English).
const OCR_SERVICE_URL = process.env.OCR_SERVICE_URL || 'http://localhost:5001';

async function ocrImage(buffer, lang = 'en') {
  const form = new FormData();
  form.append('file', new Blob([buffer]), 'receipt.png');
  form.append('lang', lang);

  let res;
  try {
    res = await fetch(`${OCR_SERVICE_URL}/ocr`, { method: 'POST', body: form });
  } catch (err) {
    throw new Error(`Could not reach the OCR service at ${OCR_SERVICE_URL}: ${err.message}`);
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'OCR service returned an error.');
  return data.text || '';
}

// Extracts raw text from a receipt file. PDFs with an embedded text layer
// are read directly (fast, exact); PDFs without one and all images fall
// back to OCR via tesseract.js. Receipt layouts vary enormously, so this
// is inherently best-effort — callers must let the user review/edit the
// parsed result before saving, never trust it silently.
export async function extractReceiptText(buffer, mimetype) {
  if (mimetype === 'application/pdf') {
    const parser = new PDFParse({ data: buffer });
    try {
      const result = await parser.getText();
      const text = (result.text || '').replace(/--\s*\d+\s*of\s*\d+\s*--/g, '').trim();
      if (text.length >= 20) return { text, sourceType: 'pdf-text' };

      const shot = await parser.getScreenshot({ scale: 2 });
      let ocrText = '';
      for (const page of shot.pages) ocrText += (await ocrImage(page.data)) + '\n';
      ocrText = ocrText.trim();
      if (!ocrText) {
        throw new Error('Could not read any text from this PDF, even with OCR. Try a clearer scan or a photo instead.');
      }
      return { text: ocrText, sourceType: 'pdf-ocr' };
    } finally {
      await parser.destroy();
    }
  }
  if (/^image\/(png|jpe?g|webp)$/.test(mimetype)) {
    const text = (await ocrImage(buffer)).trim();
    if (!text) throw new Error('Could not read any text from this image. Try a clearer, well-lit photo.');
    return { text, sourceType: 'image-ocr' };
  }
  throw new Error('Unsupported file type. Upload a PDF, PNG, or JPEG receipt.');
}

// Best-effort heuristic parse of raw receipt text into shop name, date,
// total, and line items — same spirit as the bank-CSV column heuristics
// in import.js. Always a starting point for human review, never final.
export function parseReceipt(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

  const shopName = lines.find((l) => l.length > 2 && !DATE_RE.test(l) && !NON_ITEM_LINE.test(l) && !/^\d+$/.test(l)) || '';

  let date = null;
  for (const l of lines) {
    const m = l.match(DATE_RE);
    if (m) {
      let [, d, mo, y] = m;
      if (y.length === 2) y = '20' + y;
      const candidate = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
      if (!Number.isNaN(new Date(candidate).getTime())) { date = candidate; break; }
    }
  }

  let total = null;
  for (const l of lines) {
    if (!/\btotal\b/i.test(l) || /sous[- ]?total|subtotal/i.test(l)) continue;
    const m = l.match(/(\d+[.,]\d{2})/);
    if (m) total = parseFloat(m[1].replace(',', '.'));
  }

  const items = [];
  for (const l of lines) {
    if (NON_ITEM_LINE.test(l)) continue;
    const m = l.match(PRICE_AT_END_RE);
    if (!m) continue;
    const description = m[1].trim();
    const price = parseFloat(m[2].replace(',', '.'));
    if (description.length > 1 && !Number.isNaN(price)) items.push({ description, category: 'Uncategorized', price, quantity: 1 });
  }
  if (total === null && items.length) total = Math.round(items.reduce((s, i) => s + i.price, 0) * 100) / 100;

  return { shopName, date, total, items };
}
