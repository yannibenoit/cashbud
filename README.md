# 💰 cashbud

A self-hosted web app to manage your expenses. Import your bank statement CSV
each month and get an analytics dashboard — spending by category, income vs.
expenses over time, top merchants, and more.

## Features

- **Import bank statements** — drop in a CSV export from (almost) any bank, or
  pull one straight from Google Drive. Auto-detects the delimiter and the
  date / description / amount columns (US & EU number formats).
- **Import history** — the **Imports** tab logs every file ingested (statements
  and receipts alike) with its record counts, status, timestamp, source and the
  exact rows that could not be read.
- **Auto-categorization** — transactions are tagged (Groceries, Dining,
  Transport, Housing, …) using built-in keyword rules you can extend.
- **Dashboard** — income, expenses, net, a category doughnut chart, an
  income-vs-expenses trend chart, category breakdown and top merchants.
- **Per-month filtering** — pick any month or view all time.
- **Transactions view** — search, re-categorize inline, or delete rows.
- **Custom rules** — map a keyword to a category and apply it retroactively.
- **Duplicate-safe** — re-importing the same statement skips existing rows.
- **Local & private** — all data stays in a local SQLite file (`cashbud.db`).

## Getting started

```bash
npm install
npm start
```

Then open <http://localhost:3000>.

To try it out, import the included `sample-statement.csv` on the **Import** tab.

## How import works

cashbud reads the CSV header row and guesses which columns to use, recognizing
common aliases like `Date` / `Transaction Date` / `Date d'opération`,
`Description` / `Details` / `Libellé`, and `Amount` / `Montant`. It then shows
you the guess next to a preview of the file so you can correct it before
anything is imported — nothing is written until you confirm the mapping.

The amount must be a **single signed column**: negative for expenses, positive
for income. Separate debit/credit columns are not supported.

Rows whose date or amount cannot be parsed are skipped rather than failing the
whole import; the **Imports** tab shows exactly which lines were dropped and why.

## Importing from Google Drive

Two ways, both on the Import tab:

- **Paste a share link** — works out of the box, no configuration. The file has
  to be shared as *"Anyone with the link"*.
- **Connect your Google account** — browse and search the CSVs (and Google
  Sheets) in your own Drive, then import one directly. Set these environment
  variables to enable it:

  ```bash
  GOOGLE_CLIENT_ID=…            # shared with Google sign-in
  GOOGLE_CLIENT_SECRET=…
  GOOGLE_DRIVE_REDIRECT_URI=https://your-host/api/drive/callback
  ```

  Add the redirect URI to your OAuth client in the Google Cloud Console. The
  button stays hidden until all three are set. Note that browsing Drive uses the
  `drive.readonly` scope, which Google treats as *restricted*: an unverified
  self-hosted client works fine for you and up to 100 test users, but publishing
  it to the world would require going through Google's verification review.
  Access is read-only, and the grant can be revoked from the same panel.

## Tech

- Backend: Node + Express + better-sqlite3
- Import: `csv-parse`, `multer`
- Frontend: vanilla JS + Chart.js (no build step)

Data is stored in `cashbud.db` in the project root (git-ignored).
