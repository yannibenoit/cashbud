import db from './db.js';

// Default keyword -> category rules. Matched case-insensitively against the
// transaction description. First match wins, user rules take priority.
const DEFAULT_RULES = [
  ['Groceries',      ['whole foods', 'trader joe', 'safeway', 'aldi', 'kroger', 'grocery', 'supermarket', 'costco', 'walmart', 'tesco', 'sainsbury', 'lidl']],
  ['Dining',         ['restaurant', 'cafe', 'coffee', 'starbucks', 'mcdonald', 'chipotle', 'pizza', 'doordash', 'ubereats', 'uber eats', 'grubhub', 'deliveroo', 'bar ', 'diner']],
  ['Transport',      ['uber', 'lyft', 'shell', 'chevron', 'exxon', 'bp ', 'gas ', 'fuel', 'metro', 'transit', 'parking', 'toll', 'train', 'airline', 'flight']],
  ['Shopping',       ['amazon', 'ebay', 'target', 'best buy', 'apple.com', 'etsy', 'ikea', 'nike', 'store']],
  ['Housing',        ['rent', 'mortgage', 'landlord', 'property', 'hoa']],
  ['Utilities',      ['electric', 'water', 'gas company', 'comcast', 'verizon', 'at&t', 'internet', 'utility', 'power', 'phone', 'mobile']],
  ['Subscriptions',  ['netflix', 'spotify', 'hulu', 'disney', 'youtube', 'prime', 'subscription', 'adobe', 'patreon', 'icloud', 'dropbox']],
  ['Health',         ['pharmacy', 'cvs', 'walgreens', 'doctor', 'medical', 'dental', 'hospital', 'clinic', 'gym', 'fitness']],
  ['Income',         ['payroll', 'salary', 'deposit', 'direct dep', 'interest', 'refund', 'reimbursement']],
  ['Transfers',      ['transfer', 'zelle', 'venmo', 'paypal', 'withdrawal', 'atm']],
  ['Entertainment',  ['cinema', 'movie', 'theater', 'steam', 'playstation', 'xbox', 'nintendo', 'concert', 'ticket']],
];

export function categorize(description, amount) {
  const desc = (description || '').toLowerCase();

  // User-defined rules first
  const userRules = db.prepare('SELECT keyword, category FROM rules').all();
  for (const { keyword, category } of userRules) {
    if (desc.includes(keyword.toLowerCase())) return category;
  }

  // Positive amounts that look like income
  for (const [category, keywords] of DEFAULT_RULES) {
    for (const kw of keywords) {
      if (desc.includes(kw)) return category;
    }
  }

  if (amount > 0) return 'Income';
  return 'Uncategorized';
}

export const CATEGORIES = [
  'Groceries', 'Dining', 'Transport', 'Shopping', 'Housing', 'Utilities',
  'Subscriptions', 'Health', 'Income', 'Transfers', 'Entertainment', 'Uncategorized',
];

// Product-level categories for individual purchase-receipt line items —
// deliberately distinct from the account-level CATEGORIES above (a whole
// receipt maps to one bank-transaction category like "Groceries", but its
// line items need finer, product-oriented categories).
export const PURCHASE_CATEGORIES = [
  'Produce', 'Dairy & Eggs', 'Bakery', 'Meat & Seafood', 'Pantry', 'Beverages',
  'Frozen', 'Snacks', 'Household', 'Personal Care', 'Health', 'Baby & Kids',
  'Pet', 'Clothing', 'Electronics', 'Other', 'Uncategorized',
];
