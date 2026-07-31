# 💰 cashbud

A self-hosted web app to manage your expenses. Import your bank statement CSV
each month and get an analytics dashboard — spending by category, income vs.
expenses over time, top merchants, and more.

## Features

- **Import bank statements** — drop in a CSV export from (almost) any bank.
  Auto-detects the delimiter and the date / description / amount columns
  (supports separate debit/credit columns and US & EU number formats).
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

cashbud reads the CSV header row and maps columns by name. It recognizes common
aliases like `Date` / `Transaction Date`, `Description` / `Details` / `Memo`,
`Amount`, or separate `Debit`/`Credit` (a.k.a. `Money Out`/`Money In`) columns.
Expenses are stored as negative amounts, income as positive.

If your bank uses unusual headers and import fails, the error message lists the
headers it found so you can rename them in the CSV.

## Tech

- Backend: Node + Express + better-sqlite3
- Import: `csv-parse`, `multer`
- Frontend: vanilla JS + Chart.js (no build step)

Data is stored in `cashbud.db` in the project root (git-ignored).
