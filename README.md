# Recurra

Recurra is a subscription billing and revenue recognition engine. It covers the path from a plan in the catalog to a reconciled general ledger: invoicing, proration, card retries, deferred revenue and SaaS metrics.

It needs no dependencies, only Node 24 (native TypeScript and the built-in `node:sqlite`).

```bash
npm start        # http://localhost:4600 — the first start seeds a year of history (~3 s)
npm test         # engine, accounting and HTTP tests
npm run reseed   # delete the database and seed again
```

## What it does

| Area | Details |
|---|---|
| **Catalog** | Flat, per-seat and graduated **tiered usage** plans (base fee plus usage). Billing interval of 1, 3 or 12 months. Optional free trial. |
| **Billing cycle** | Licensed fees are billed in advance and usage in arrears, both on the same renewal invoice. The billing anchor day survives short months (Jan 31 → Feb 28 → Mar 31). |
| **Proration** | Plan and seat changes during a period are prorated by day. An upgrade is invoiced and charged at once. A downgrade issues a **credit note**, and the credit is applied to later invoices automatically. |
| **Payments and dunning** | A simulated card gateway (`ok`, `flaky`, `insufficient`, `decline`). A failed charge marks the subscription past due and is retried on days 3, 7 and 14. After the last retry fails, the invoice is written off, unearned revenue is released and the subscription churns. |
| **Revenue recognition** | Each invoice line is earned evenly over its service period (ASC 606, ratable). Recognition is cumulative, so rounding never drifts. A deferred revenue waterfall shows the next 12 months. |
| **Double-entry ledger** | Accounts: Cash, AR, Deferred Revenue, Sales Tax Payable, Customer Credit, Revenue and Bad Debt. Every posting must balance or it is rejected. |
| **Reconciliation** | Six checks compare each ledger account with its subledger (schedules, open invoices, credit balances, payments, MRR movements). They run in the tests and appear in the UI header. |
| **Metrics** | MRR and ARR; MRR movements (new, expansion, contraction, churn); 30-day NRR and gross churn; ARPA; AR aging; plan mix; billings compared with recognized revenue. |
| **Coupons** | Percent or fixed-amount coupons that apply once, for N months, or forever, with redemption limits. The discount is a separate invoice line over the same service period, so revenue is recognized net of it. MRR follows the discount: it drops when a coupon is applied and rises back as expansion when the coupon ends. |
| **Cohort analytics** | Monthly signup cohorts with net revenue retention and logo retention as a heatmap. |
| **Churn risk** | An explainable 0–100 score for each customer, built from scheduled cancellation, past-due status, failed payments, downgrades, falling usage, tenure and card health. Each factor's points are listed, and the total MRR at risk is shown. |
| **MRR forecast** | A 12-month projection from the trailing 90 days of new, expansion and churn rates, with low, base and high scenarios. |
| **Month-end close** | Closing a month requires every reconciliation check to pass and all earlier months to be closed first. It snapshots balances, revenue, billings, collections, bad debt and ending MRR. Any later posting dated in a closed month is rejected. |
| **Webhooks** | Outbox pattern: deliveries are queued in the same transaction as the change that caused them. Payloads are signed with `Recurra-Signature: t=…,v1=HMAC-SHA256(secret, "t.body")`, retried with exponential backoff up to 8 attempts, and recorded in a delivery log with manual redelivery. `webhooks.verify()` is the receiver-side check, with a timestamp tolerance against replays. |
| **API safety** | Every mutation runs in a single transaction. `Idempotency-Key` replays the stored response instead of applying the change twice. |

## Simulated clock

Billing runs on a simulated clock. Advancing it (**+1 day / +1 week / +30 days** in the header, or `POST /api/clock/advance {"days": n}`) runs everything due on each day, in this order: renewals and trial conversions, dunning retries, then revenue recognition. The seed data is produced by the same engine running day by day from 2026-01-01, so the history obeys the same rules as live changes.

## API (selection)

```
GET  /api/metrics/overview            GET  /api/ledger/trial-balance | journal | reconcile
GET  /api/customers[/:id]             POST /api/customers            {name,email,card,tax_rate_bp}
GET  /api/plans                       POST /api/plans                {code,name,pricing_model,interval_months,unit_amount,tiers?,trial_days?}
GET  /api/subscriptions?status=       POST /api/subscriptions        {customer_id,plan_id,quantity,skip_trial?}
POST /api/subscriptions/:id/change    {plan_id?,quantity?}           (prorated)
POST /api/subscriptions/:id/cancel    {at_period_end: true|false}
POST /api/subscriptions/:id/resume    POST /api/subscriptions/:id/usage {quantity}
GET  /api/invoices[?status=][/:id]    POST /api/invoices/:id/pay     (manual retry)
POST /api/clock/advance {days}        POST /api/reset                (reseed)
GET  /api/coupons                     POST /api/coupons              {code,kind,value,duration,duration_months?,max_redemptions?}
POST /api/subscriptions/:id/discount  {code}
GET  /api/analytics/cohorts | churn-risk | forecast
GET  /api/periods                     POST /api/periods/:YYYY-MM/close
GET  /api/webhooks                    POST /api/webhooks             {url,events?}   → returns the signing secret once
POST /api/webhooks/:id/test | enable | disable        POST /api/webhook-deliveries/:id/retry
```

Money is always integer cents. Dates are UTC `YYYY-MM-DD`, and service periods are `[start, end)`.

## Layout

```
src/calc.ts      date math, tier rating, rounding
src/billing.ts   catalog, subscriptions, invoicing, proration, payments, dunning, daily run
src/revrec.ts    ratable recognition and deferred revenue waterfall
src/ledger.ts    chart of accounts, balanced posting, trial balance
src/metrics.ts   SaaS metrics and ledger/subledger reconciliation
src/analytics.ts cohorts, churn-risk scoring, MRR forecast
src/close.ts     month-end close and period locking
src/webhooks.ts  signed outbox delivery, backoff, verification
src/seed.ts      deterministic one-year simulation (with coupons and monthly closes)
src/server.ts    HTTP API, idempotency, static UI
public/          web console (vanilla JS, SVG charts)
```

## Known limits

- You cannot change the billing interval, or switch between usage-based and licensed plans, during a period. Cancel and resubscribe instead.
- Cancelling immediately does not refund prepaid time.
- Sales tax is one rate per customer, and only one currency is supported.
- Coupons discount only the recurring fee, not usage charges or proration lines.
- Webhook URLs are not restricted to public addresses. Treat endpoint registration as an admin-only action.
