<p align="center"><img src="assets/logo.svg" alt="Kart Kokpiti logo" width="96"></p>

# Kart Kokpiti ("Card Cockpit")

[![Tests](https://github.com/hasanakkaya0/kart-kokpiti/actions/workflows/tests.yml/badge.svg)](https://github.com/hasanakkaya0/kart-kokpiti/actions/workflows/tests.yml)

A credit card dashboard that tracks balances, statements, payments, installments and shared expenses in one place.
It runs **entirely in the browser**: no server, no build step. Data is stored locally (`localStorage`); if sync is configured it is also
mirrored to the owner's private Firestore project for cross-device access — nobody else's data mixes in, and nobody else can sign in.

**Live app:** https://hasanakkaya0.github.io/kart-kokpiti/ — this is the author's personal, single-user instance: sync is configured and
login is required, so a visitor can look at the source but can't actually use the hosted page without the owner's account.

> **Language & market:** The interface is in Turkish and the money rules follow Turkish banking practice (TRY / EUR / USD accounts, central-bank interest-rate tiers, KKDF/BSMV taxes).
> The calculation core is language-neutral and covered by unit tests.

> **License:** All rights reserved — see [LICENSE](LICENSE). The source is public for viewing only; it may not be copied, modified or redistributed.
> Using the hosted app for personal purposes is fine.

## Highlights

- **Rollover-based debt model.** Every card currency is its own account. Payments are entered against the account and applied to the latest closed statement by date.
  Current debt = what remains of the last closed statement, so balances are never double-counted.
- **Two ways to enter a statement:** the bank's statement total (rollover included) or only the new spending (the rollover is added dynamically).
- **Minimum payment rule** based on card limit (configurable); shared-limit card groups use the group limit; the bank's exact figure can be entered.
- **Interest engine:** tiered monthly rates chosen from the statement balance (TL + foreign currency combined, converted at that month's rate), plus taxes (x1.30),
  day-by-day accrual from the statement date when the full balance is not paid by the due date, late-payment surcharge, and a yearly "interest paid" counter.
- **Multi-currency:** TL / EUR / USD accounts with a rate per month (carried forward when empty) and a one-click fetch of the latest reference rate.
- **Period spending, installments and limit:** unbilled spending, installment plans (including deferred ones), converting a statement into installments, prepaying installments,
  pending authorizations ("provizyon"), and a limit bar that accounts for all of them.
- **Refunds, credits and foreign-to-TL conversion** handled explicitly, so totals and minimums stay consistent with the bank.
- **When money is short:** "Distribute my cash" (late minimums first, then due-soon minimums, then the highest-interest debt) and a **debt payoff plan** with end month, total interest and month-by-month table.
- **Shared expenses ledger:** multiple people, trip groups, per-currency balances, flexible splits (half / mine / theirs / custom / percentage), grouped by the due date of the statement each expense lands on (open dates first, settled ones folded away), one-tap settlement per due date or per expense, a ready-to-send message per due date (share sheet on phones), partial settlements, WhatsApp/CSV summaries.
- **Data checks:** a one-click check in Settings flags missing exchange rates, skipped statements and statements that don't add up with the carried-over balance; Reports compare the bank's charged interest with the app's estimate per statement.
- **Reports:** debt trend, monthly interest, payment history, a year-to-date summary, a payment-day heatmap and a printable monthly statement summary; the monthly spending chart marks the other person's share of shared expenses.
- **Look and feel:** light / dark / follow-system theme, five accent colours, an on-time payment streak, and a small celebration when a card's debt hits zero.
- **Import / export:** JSON backup and restore, Excel export, import from the original spreadsheet.
- **Optional cross-device sync:** when configured, signing in mirrors data to a private Firestore project in real time. Changes made on two devices are merged record by record, and anything not uploaded yet is kept and sent later — no setup for a visitor, since login is restricted to the owner's own account.
- **Keyboard-first:** single-key shortcuts for the common actions, multi-step undo with Ctrl+Z, a Ctrl+K command palette (type "wings 5000" to open a pre-filled payment), right-click actions and drag-to-reorder on card tiles, drag-and-drop backup restore, and shareable URLs per page and card; works on desktop and phone, installable to the home screen (PWA, network-first offline cache); light and dark themes.

## Using it

1. Open the live app (or `index.html` locally in Chrome / Edge). Use **Settings → Load sample data** (*Ayarlar → Örnek veri yükle*) to explore with fictional data.
2. Add your cards and set each card's **statement day** and **due day**.
3. Enter the latest statement of each card ("Statement received"), then record payments as you make them.
4. Back up regularly with **Settings → Download backup (JSON)** (*Ayarlar → Yedek indir*) — without sync configured, data lives only in
   your browser and clearing site data erases it; a backup file is also a portable copy either way.

## Project structure

```
index.html          app shell
manifest.webmanifest, sw.js   home-screen install and offline cache
assets/logo.svg     logo and favicon
css/style.css       design system (light/dark theme, responsive)
js/core.js          calculation core — UI-independent, unit-tested (window.KT)
js/app.js           shell: persistence, navigation, modals, shared helpers (App.I), icons, actions, keyboard, startup
js/ozet.js          Overview screen
js/kartlar-cards.js     Card tiles, card detail, add/edit/delete card
js/kartlar-forms.js     Payment / statement / period / pending / installment dialogs
js/kartlar-planning.js  Payoff plan, cash distribution
js/raporlar.js      Reports: debt trend, monthly interest, payment history, year summary, heatmap, printable month
js/ayarlar.js       Settings, exchange-rate fetching, shared-limit groups
js/shared.js        Shared expenses
js/io.js            import / export (Excel, JSON, legacy data), sample data
js/palette.js       Ctrl+K command palette
tests/core.test.js  node tests/core.test.js  -> 220 tests
tests/ui.test.js    node tests/ui.test.js    -> browser tests in headless Chrome (made-up data, no installation)
eslint.config.mjs   npx --yes eslint js  -> development lint (not needed to run the app)
```

Vanilla JavaScript and CSS; no framework, no bundler, no dependencies at runtime. Files share helpers through a small `App.I` registry and are loaded in a fixed order from `index.html`.

## How the numbers work

**Rollover.** Older statements' leftovers are not summed; they are shown as "carried over" into the next statement.

**Minimum payment.** Default: cards with a limit up to 100,000 TL pay 20%, above that 40% (editable).

**Interest.** The monthly rate comes from the central-bank tier table, picked by the statement balance (a TL account uses its own statement; a foreign-currency
account uses the card's TL + foreign total). The table is dated: each statement uses the tiers valid on its closing date (default: before 1 Dec 2026
below 30,000 TL 3.25% · 30,000–180,000 TL 3.75% · above 4.25%; from 1 Dec 2026 3.08% · 3.58% · 4.08%; late +0.30), multiplied by taxes
(KKDF 15% + BSMV 15% = x1.30). Tiers and their start dates are editable in Settings, and a card can use a manual rate. Projections do not compound interest on interest.

**Day-by-day interest.** If the statement balance is paid in full by the due date, there is no interest. Otherwise, as banks do, payments made by the due date count as of the statement date:
interest accrues from the day after the statement date until the next statement date (monthly rate / 30) on the amount still unpaid at the due date,
and payments after the due date lower it from that day on. The rate is applied per day, so a new rate period that starts mid-cycle takes effect from its start date; after the due date the unpaid part of the minimum gets the late rate.
The interest lands on the next statement. Before the due date the app shows it as conditional ("if not paid in full"). The payoff plan uses the same rule.

**Limit.** Used limit = current debt + period spending + all remaining installments + pending authorizations; foreign-currency amounts are converted at the current rate.

**Statement installments / prepayment.** Converting a statement removes it from current debt and spreads it as interest-bearing installments (never counted twice).
Prepaying installments creates a credit balance that is deducted from later statements and frees the limit.

## Keyboard

When not typing in a field: `1`–`5` tabs · `O` payment · `E` statement · `T` batch statements · `D` period spending · `B` pending · `H` shared expense · `P` distribute cash · `F` payoff plan · `K` add card · `Y` backup · `?` list.
In dialogs: `Enter` saves, `Esc` closes, `Tab` cycles inside the dialog.

## Development

```
node tests/core.test.js     # unit tests for the calculation core
node tests/ui.test.js       # types into the real pages in headless Chrome and clicks every button
npx --yes eslint js         # catches undefined names and broken template strings
```

GitHub Actions runs all three on every push.

There is no build step: edit the files and reload. When changing assets, bump the `?v=` query on the `<script>` / `<link>` tags in `index.html` to avoid stale browser caches.

## Roadmap

- Spending categories and monthly budget analysis
