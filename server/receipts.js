import { PDFParse } from 'pdf-parse';

// Lines that are clearly not a purchasable item (totals, tax, payment method,
// loyalty/savings footers).
const NON_ITEM_LINE = /\b(total|sous[- ]?total|subtotal|tva|vat|tax|change|monnaie|esp[eè]ces|carte|cb|sans\s+contact|cash|card|paiement|payment|merci|thank|saved|savings|discount|r[ée]duction|remise|[ée]conomie|articles?\s+[ée]ligibles?|nombre\s+de\s+lignes)\b/i;
// Lines that mention "total" but aren't the grand total (subtotal, or a
// savings/discount footer that also happens to say "total").
const TOTAL_EXCLUDE_RE = /sous[- ]?total|subtotal|saved|savings|discount|r[ée]duction|remise|[ée]conomie/i;
// A row that's nothing but digits/currency (e.g. a VAT breakdown table row
// like "11  5,50  2,67 €  48,48 €  51,15 €") — can't be an item description.
const NUMERIC_ROW_RE = /^[\d.,\s€$%-]+$/;
const DATE_RE = /(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/;
// A product line, its price, and (common on French receipts) a trailing
// 1-2 digit VAT-class code, e.g. "VIANDE HACHEE 5%MAT.GR U 350G  7,42 €  11".
const PRICE_AT_END_RE = /^(.{2,60}?)\s+(\d+[.,]\d{2})\s*(?:€|eur)?\s*(?:\d{1,2})?\s*$/i;
// A line that's just a bare price, nothing else — common when OCR detects
// a description and its price as two separate text regions (e.g. widely
// spaced columns) and emits them as adjacent lines rather than one.
const PRICE_ONLY_RE = /^(\d+[.,]\d{2})\s*(?:€|eur)?\s*$/i;
// A small leading/trailing integer glued to a description by whitespace is
// almost always a quantity, e.g. "2 Bread" or "Bread          2".
const QTY_LEADING_RE = /^(\d{1,3})\s+(?=\S)/;
const QTY_TRAILING_RE = /\s+(\d{1,3})\s*$/;
// A standalone "quantity x unit price" line directly under a product line,
// e.g. "1 x    7,42 EUR" or "2 x   1,99 EUR" — must be checked separately
// from PRICE_AT_END_RE, since "1 x" would otherwise be mistaken for the
// product's own description.
const QTY_LINE_RE = /^(\d{1,3})\s*[x×]\s+(\d+[.,]\d{2})\s*(?:€|eur)?\s*$/i;
// Weighed items (produce, deli meat, etc.) print a "Pesée manuelle" marker
// followed by a "<weight> kg x <unit price> €/kg" line instead of a "N x"
// line. Neither carries the item's own description or total, so both are
// recognized and skipped rather than swallowing/losing the item.
const WEIGHT_MARKER_RE = /^p[eé]s[eé]e\s+manuelle$/i;
const WEIGHT_LINE_RE = /^\d+[.,]\d{1,3}\s*kg\s*[x×]\s*\d+[.,]\d{2}\s*€?\s*\/\s*kg\s*$/i;
// A department/aisle header printed above a run of items on French
// supermarket receipts, e.g. "BOUCH.LS (UVCI)", "FRUITS", "ULTRA FRAIS".
// All-caps, digits/punctuation allowed, no lowercase letters, no price.
const CATEGORY_HEADER_RE = /^[A-ZÀ-ÖØ-Þ][A-ZÀ-ÖØ-Þ0-9 .,&()'/-]{1,40}$/;

// Best-effort mapping from a store's own department/aisle labels (mostly
// French supermarket headers) to this app's PURCHASE_CATEGORIES. Matched
// against the accent-stripped, lowercased header text.
const DEPARTMENT_CATEGORY_RULES = [
  ['Meat & Seafood', ['bouch', 'charct', 'charcut', 'viande', 'vol.ls', 'volaille', 'saurisserie', 'poisson', 'maree', 'traiteur']],
  ['Dairy & Eggs',   ['fromage', 'ultra frais', 'oeufs', 'lait', 'cremerie', 'yaourt']],
  ['Produce',        ['fruits', 'legumes']],
  ['Bakery',         ['pain', 'boulang', 'patisserie']],
  ['Frozen',         ['surgel']],
  ['Beverages',      ['boisson', 'vin', 'cave']],
  ['Household',      ['emballage', 'menager', 'entretien', 'droguerie']],
  ['Personal Care',  ['hygiene', 'beaute', 'parfum']],
  ['Pantry',         ['epicerie', 'conserve', 'condiment']],
  ['Snacks',         ['confiserie', 'biscuit', 'aperitif', 'chips']],
  ['Baby & Kids',    ['bebe', 'puericulture', 'enfant']],
  ['Pet',            ['animal']],
  ['Clothing',       ['textile', 'vetement']],
  ['Electronics',    ['multimedia', 'electromenager', 'electro']],
];

function mapDepartmentToCategory(header) {
  if (!header) return 'Uncategorized';
  const norm = header.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  for (const [category, keywords] of DEPARTMENT_CATEGORY_RULES) {
    if (keywords.some((kw) => norm.includes(kw))) return category;
  }
  return 'Uncategorized';
}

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

  // First total-labeled line wins — a savings/discount footer further down
  // ("Total savings this visit  0.50") also matches /total/ and would
  // otherwise silently overwrite the real grand total.
  let total = null;
  for (const l of lines) {
    if (!/\btotal\b/i.test(l) || TOTAL_EXCLUDE_RE.test(l)) continue;
    const m = l.match(/(\d+[.,]\d{2})/);
    if (m) { total = parseFloat(m[1].replace(',', '.')); break; }
  }

  // A leading/trailing number glued to the description is treated as a
  // quantity; the detected amount is then assumed to be that line's total
  // (the common receipt convention), so price is stored as amount/quantity
  // — price * quantity always reproduces the number actually printed.
  function splitQuantity(rawDescription) {
    const trailing = rawDescription.match(QTY_TRAILING_RE);
    if (trailing) {
      const stripped = rawDescription.slice(0, trailing.index).trim();
      if (stripped.length > 1) return { description: stripped, quantity: parseInt(trailing[1], 10) };
    }
    const leading = rawDescription.match(QTY_LEADING_RE);
    if (leading) {
      const stripped = rawDescription.slice(leading[0].length).trim();
      if (stripped.length > 1) return { description: stripped, quantity: parseInt(leading[1], 10) };
    }
    return { description: rawDescription, quantity: 1 };
  }

  const items = [];
  // An item is opened when a "description ... price" line is seen, then
  // finalized once its quantity is known — either from a following "N x"
  // line, a weighed-item "kg x €/kg" line, or (if neither shows up before
  // the next item/header/noise line) inferred from the description text.
  let pendingItem = null;
  function finalizeItem() {
    if (!pendingItem) return;
    let { description, price: lineTotal, quantity, category } = pendingItem;
    pendingItem = null;
    if (quantity == null) ({ description, quantity } = splitQuantity(description));
    if (description.length <= 1 || Number.isNaN(lineTotal)) return;
    const price = quantity > 1 ? Math.round((lineTotal / quantity) * 100) / 100 : lineTotal;
    items.push({ description, category, price, quantity });
  }

  // Walk the lines once, pairing a plain-text line with the next bare-price
  // line when OCR has split a description and its price into separate
  // detected regions (common for receipts with widely spaced columns), and
  // tracking the current department header to categorize items under it.
  let pendingDescription = null;
  let currentCategory = 'Uncategorized';
  for (const l of lines) {
    if (NON_ITEM_LINE.test(l)) { finalizeItem(); pendingDescription = null; continue; }

    const qtyLine = l.match(QTY_LINE_RE);
    if (qtyLine) {
      if (pendingItem) { pendingItem.quantity = parseInt(qtyLine[1], 10); finalizeItem(); }
      pendingDescription = null;
      continue;
    }

    if (WEIGHT_MARKER_RE.test(l)) { pendingDescription = null; continue; }
    if (WEIGHT_LINE_RE.test(l)) {
      if (pendingItem) { pendingItem.quantity = 1; finalizeItem(); }
      pendingDescription = null;
      continue;
    }

    // A bare price line is checked before the generic multi-number-row
    // filter below, since e.g. "4.49" would otherwise also match that
    // broader pattern and lose the split-column pairing with its
    // description on the previous line.
    const priceOnly = l.match(PRICE_ONLY_RE);
    if (priceOnly) {
      finalizeItem();
      if (pendingDescription) {
        const lineTotal = parseFloat(priceOnly[1].replace(',', '.'));
        pendingItem = { description: pendingDescription, price: lineTotal, quantity: null, category: currentCategory };
        finalizeItem();
      }
      pendingDescription = null;
      continue;
    }

    // A row with several numbers/prices but no letters (e.g. a VAT
    // breakdown table row) can't be an item — reject it here, before it
    // reaches PRICE_AT_END_RE below, which would otherwise mistake its
    // last number for an item's price and an earlier number for its
    // description/quantity.
    if (NUMERIC_ROW_RE.test(l)) { finalizeItem(); pendingDescription = null; continue; }

    const sameLine = l.match(PRICE_AT_END_RE);
    if (sameLine) {
      finalizeItem();
      const lineTotal = parseFloat(sameLine[2].replace(',', '.'));
      pendingItem = { description: sameLine[1].trim(), price: lineTotal, quantity: null, category: currentCategory };
      pendingDescription = null;
      continue;
    }

    if (CATEGORY_HEADER_RE.test(l)) {
      finalizeItem();
      currentCategory = mapDepartmentToCategory(l);
      pendingDescription = null;
      continue;
    }

    finalizeItem();
    if (l.length > 1 && !DATE_RE.test(l)) pendingDescription = l;
  }
  finalizeItem();
  if (total === null && items.length) {
    total = Math.round(items.reduce((s, i) => s + i.price * i.quantity, 0) * 100) / 100;
  }

  return { shopName, date, total, items };
}
