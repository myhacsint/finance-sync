# Changelog

## 0.61.0 - 2026-12-02

- Upgraded `#/overview` to a modern 4-column Hero KPI strip, standalone gradient-filled Wealth History chart with Y-axis `T€` labels, delta percentage pill and segmented timeframe pills, plus a multi-color segmented Allocation bar and refined Cashflow bars.
- Added deterministic FIRE Insights (`fire.insights` in `src/dashboard-fire.ts`) and a full visual FIRE Insights Cockpit in `#/decision-lab`: interactive Capital-vs.-Threshold intersection SVG chart, Expense-Drift Reality Check (normalized vs. live-projected spending), ranked Stellhebel sensitivity matrix (showing exact years gained & capital impact), and an Age Ladder (`55..62`).
- Added visual price-zone position bars to Investment Cockpit rows showing live price relative to entry and target zones.

## 0.60.1 - 2026-12-02

- Extract Amazon order IDs (`NNN-NNNNNNN-NNNNNNN`) from raw Actual Budget notes before numeric masking (`src/dashboard-spending.ts`), enabling exact `order-id` matching even across split shipments and partial bank debits.
- Expanded `parseAmazonOrdersCsv` column detection (`items`, `description`, `item description`, `item titles`, semicolon/newline multi-item cells) and preserved non-empty item lists on conflict upserts.

## 0.60.0 - 2026-12-01

- Added local Amazon order matcher (SQLite v4 `amazon_orders`, `src/amazon-orders.ts`) supporting official Amazon GDPR `Retail.OrderHistory.*.csv`, `alexdlaird/amazon-orders` JSON exports, and deterministic passive AgentMail order-confirmation parsing (`src/amazon-email-worker.ts`).
- Matched unambiguous Amazon orders unlock concrete product titles in `#/review` (with Detail-Drawer + CSV/JSON upload box) and automatically feed into the Codex AI transaction classifier (`src/codex-transaction-classifier.ts`), while unmatched or ambiguous Amazon bookings remain strictly capped at manual review.

## 0.59.3 - 2026-12-01

- Wrapped Actual Budget batch review writes in `batchBudgetUpdates` (drastically faster bulk categorization) and added an automatic retry on `api.sync()` for transient keep-alive socket resets (`network-failure`).
- Reconciled `reviewAiSuggested` badge counts against live uncategorized review lines.

## 0.59.2 - 2026-12-01

- Fixed mobile `white-space: nowrap` override on `.overview-action-strip` descriptions so `#/overview` stays zero-overflow on narrow viewports.

## 0.59.1 - 2026-12-01

- Fixed mobile horizontal overflow (`scrollWidth`) on `#/overview` action strip and allocation rows.

## 0.59.0 - 2026-12-01

- Redesigned navigation with 3 semantic desktop sidebar groups (`Fokus`, `Geld & Portfolio`, `Strategie & Betrieb`), promoting `Cashflow`, `Monatsabschluss`, and `Investments` to first-class navigation items with full mobile/tablet coverage.
- Made `Kompakt` the default UI density (toggleable with `Standard`) and added a persistent `Dunkel / Hell / System` theme switcher (`assets/shell-enhancements.js`).
- Added an accessible Slide-Over Detail-Drawer (`window.FinanceDrawer`) for Investment Cockpit theses/signals, Overview wealth classes, and AI booking reasoning, plus a `⌘K` / `Strg+K` Quick-Jump Command Palette (`window.FinanceCmdk`).
- Added a guided 4-step **5-Minuten-Monatsabschluss** flow (`#/month-close`, `assets/month-close.js`) combining source freshness, batch categorization, reconciliation, and month close persistence.
- Added AI-assisted transaction classification (`src/codex-transaction-classifier.ts`, `src/review-ai-worker.ts`, SQLite v3 `transaction_ai_suggestions`) with privacy sanitization, hard opaque-intermediary guardrails (Amazon / empty PayPal / Private never auto-applied), configurable high-confidence auto-apply (`config.reviewAi`), `KI-Vorschläge` filter pill, Backlog merchant-group batch assignment, and an auto-applied audit panel in `#/review`.

## 0.58.2 - 2026-12-01

- Updated transitive `ws` dependency to address GHSA-37g9-w4hg-h9qr.

## 0.58.1 - 2026-12-01

- Fixed `latestBadges` initialization order before initial `renderNavigation()` call in `assets/app.js`.

## 0.58.0 - 2026-12-01

- Fixed two CSP-blocked inline event handlers (`onsearch`/`onblur` on Investment Cockpit search and `onblur` on DRV pension editor) by migrating them to delegated `data-fh-input` / `data-fh-blur` actions (`assets/ui-actions.js`).
- Styled Investment Cockpit and Review search inputs consistently with the dark theme and fixed mobile Investment Cockpit rows to display current price and target zone directly.
- Investment Cockpit now displays live price-zone signal badges (`In Einstiegszone`, `In Zielzone`, etc.), includes an **„Aktive Signale“** filter toggle, prioritizes active hits above stale (>14d) entries, and pairs with an explicit top tab bar (`Ausgabenstruktur · Investment-Cockpit · Krypto & Steuer`) across `#/analyses`.
- Review (`#/review`) adds filter pills (`Alle`, `Sichere Vorschläge`, `PayPal`, `Amazon`, `Ohne Vorschlag`), live search, and scroll-position preservation on single saves.
- Overview shows a non-blocking action card for pending uncategorized bookings and sidebar badges (`GET /api/dashboard/badges`), while Wealth History and Decision Lab charts gain interactive hover/tap tooltips.
- Viewer mode (`body[data-role="viewer"]`) now hides mutating controls cleanly instead of showing buttons that return 403.

## 0.57.0 - 2026-12-01

- Physical gold assets (`physicalAssets`) are now dynamically valued via live XAU/EUR spot prices (`GC=F` / `EURUSD=X` via Ghostfolio with Yahoo Finance fallback, cached 30 minutes) and gracefully fall back to the latest documented valuation when offline.
- Crypto origin & tax analysis (`dashboard-crypto-analysis`) now dynamically advances Solana staking rewards and §22 EStG yearly reward inflows from on-chain `holdings` deltas × daily `asset_market_snapshots` EUR spot rates, automatically pausing if post-baseline SOL trade/transfer activities occur.
- Manual pension positions (`sutor-riester`, `alte-leipziger`) now automatically roll forward verified bank Sparplan contributions booked after the last confirmed PDF/snapshot date, transparently labeled as `[SCHÄTZUNG]` and resetting cleanly to zero upon new snapshot confirmation.

## 0.56.0 - 2026-12-01

- Expense structure adjustments now support `validFromYear`/`validToYear` series (preventing silent 2027 drop-off for recurring adjustments such as company car and health subsidy).
- Savings baseline supports optional `manualForwardedIncomeAutoAssign` (`booking-month` / `previous-month`) while preserving explicit per-booking overrides.
- PayPal SEPA memo parser (`src/paypal-memo.ts`) extracts underlying merchants on Actual import and in `#/review` without browser scraping.
- Review tab (`#/review`) now provides conservative historical + PayPal-memo category suggestions and 1-click batch apply (`PUT /api/dashboard/review/transactions/batch`), while keeping opaque intermediaries (Amazon, PayPal P2P) untouched.
- Actual Budget read endpoints now share a persistent warm read session (`src/actual-session.ts`) with incremental sync and automatic teardown before exclusive writes, eliminating repeated cold `/tmp` budget reloads.
- Scheduler skips unnecessary background polling of `manual` sources and supports `scheduleMode: "settlement-triggered"` for `dkb-fints` (triggering on detected depot/Sparplan bookings, configured days of month, or fallback interval).
- Investment Cockpit adds zone-proximity price signals (`evaluateZoneProximity`), staleness detection (> 14d), and 1-click archiving of stale unreviewed newsletters (`POST /api/dashboard/investment-newsletters/archive-stale`).
- `/health` now validates `v2` backup marker freshness (when present), warns when fixed-year expense adjustments miss the current year, and reports informational newsletter backlog counts.

## 0.55.16 - 2026-11-23

- DKB depot turnovers: fixed `AttributeError: 'FinTS3Segment' object has no attribute 'transactions'`, seen mostly right after a DKB app approval. The HIWDU response class was defined inside a function; python-fints finds response classes only through weak references, so once the garbage collector ran, the bank's answer was parsed as a bare segment. The segment classes are now kept alive at module level.
- CI installs python-fints so the regression test runs instead of skipping.

## 0.55.15 - 2026-11-20

Based on 0.55.14.

- DKB depot turnover (HKWDU) failure is a per-depot warning: the run finishes as SUCCESS, `/health` reports `warning` (critical after 60 days), and the other depots are still fetched.
- The bank's own status text (9010) is shown, with long digit runs masked and capped at 80 characters.
- Depot labels in messages show only the last three digits.

## 0.55.14 - 2026-11-20

Based on 0.55.13. Does not include the 0.55.12 autocontinue or the trace commit 5dc1d2d.

- DKB HKWDU turnover period reverted from 14 days (0.55.13 diagnostic) to 90 days.
- UI "Jetzt abrufen": result is shown after the refresh (refresh no longer clears it) and scrolled into view.
- Failed syncs (HTTP 500 with `{state,message}`) now show the server message instead of "Internal Server Error".
