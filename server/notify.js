import nodemailer from 'nodemailer';

// Requires SMTP_HOST / SMTP_USER / SMTP_PASS to be supplied via environment
// variables. The feature stays disabled (silently no-op) until all three are
// set, matching the gating pattern used for Google sign-in in auth.js.
const SMTP_HOST = process.env.SMTP_HOST;
const SMTP_PORT = process.env.SMTP_PORT;
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const SMTP_FROM = process.env.SMTP_FROM || SMTP_USER;

export const emailAlertsEnabled = !!(SMTP_HOST && SMTP_USER && SMTP_PASS);

let transporter = null;
function getTransporter() {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT ? Number(SMTP_PORT) : 587,
      secure: Number(SMTP_PORT) === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    });
  }
  return transporter;
}

const fmtMoney = (n) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n || 0);

const PERIOD_LABEL = { weekly: 'week', monthly: 'month', yearly: 'year' };

export async function sendBudgetAlertEmail(user, budget, spend, effectiveAmount) {
  if (!emailAlertsEnabled) {
    console.log(`[notify] email alerts not configured, skipping alert for ${user.email} (${budget.category}/${budget.period})`);
    return;
  }

  const periodLabel = PERIOD_LABEL[budget.period] || budget.period;
  const subject = `Budget alert: ${budget.category} this ${periodLabel}`;
  const text = budget.amount_type === 'percent_income'
    ? `You've spent ${fmtMoney(spend)} on ${budget.category} this ${periodLabel} — that's over ${budget.amount}% of your income (${fmtMoney(effectiveAmount)}) for the period.`
    : `You've spent ${fmtMoney(spend)} of your ${fmtMoney(effectiveAmount)} ${budget.category} budget this ${periodLabel}.`;

  try {
    await getTransporter().sendMail({ from: SMTP_FROM, to: user.email, subject, text });
  } catch (err) {
    console.error(`[notify] failed to send budget alert to ${user.email}:`, err.message);
  }
}
