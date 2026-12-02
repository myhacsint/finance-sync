import type {
  AppConfig,
  ImportBundle,
  RecurringExpenseDecision,
  RecurringExpenseOptimizationPriority,
  RecurringExpenseOptimizationStatus,
  SourceConfig,
  SyncResult
} from "./types.js";
import type { FinanceDatabase } from "./database.js";
import { join } from "node:path";
import { paths, readSecret } from "./config.js";
import { closeActualReadSession, markActualReadSessionDirty } from "./actual-session.js";
import { archiveRaw } from "./archive.js";
import { snapshotSqlite } from "./backup.js";
import { fetchSolana } from "./connectors/solana.js";
import { fetchEnableBanking } from "./connectors/enable-banking.js";
import { fetchDkbCsv } from "./connectors/dkb-csv.js";
import {
  completeAuthorization,
  startAuthorization
} from "./connectors/enable-banking.js";
import { preflightInteractiveSource } from "./connectors/status-only.js";
import {
  continueDkbFints,
  dkbAccountIds,
  dkbDepotLabel,
  fetchDkbFints,
  preflightDkbFints,
  type DkbFintsOutcome,
  type DkbTurnoverWarning,
  type DkbFintsRunner
} from "./connectors/dkb-fints.js";
import { importBundle } from "./importer.js";
import { PublishJournal } from "./publish-journal.js";
import { buildMonthCheck, monthCheckPeriod } from "./dashboard-month-check.js";
import { readMonthEvidence } from "./month-check-evidence.js";
import { exportAll } from "./exporter.js";
import { reconcileOverviewHistory } from "./overview-history.js";
import { pushToActual } from "./sinks/actual.js";
import {
  pushToGhostfolio,
  reconcileGhostfolioHoldings
} from "./sinks/ghostfolio.js";
import { manualSnapshotBundle, type ManualSnapshot } from "./connectors/manual.js";
import {
  findInternalTransferPairs,
  markInternalTransfers
} from "./reconcile.js";
import { linkActualTransfers } from "./sinks/actual-transfers.js";
import {
  buildDashboardOverview,
  readActualOverview,
  type DashboardOverview
} from "./dashboard-overview.js";
import {
  buildDashboardSpending,
  readActualSpendingRange,
  readActualSpendingMonth,
  reviewWindowSelection,
  spendingPeriodSelection,
  type ActualSpendingRangeSnapshot,
  type ActualSpendingMonthSnapshot,
  type DashboardSpending,
  type SpendingPeriodRequest,
  type SpendingQuery
} from "./dashboard-spending.js";
import {
  analysesRange,
  analysesSelection,
  buildDashboardAnalyses,
  type DashboardAnalyses
} from "./dashboard-analyses.js";
import {
  buildDashboardRecurringExpenseDetail,
  buildDashboardRecurringExpenses,
  buildDashboardRecurringExpenseOptimizations,
  recurringExpenseRange,
  recurringFingerprintVersion,
  type DashboardRecurringExpenseDetail,
  type DashboardRecurringExpenses,
  type DashboardRecurringExpenseOptimizations,
  type RecurringExpenseQuery
} from "./dashboard-recurring-expenses.js";
import {
  buildDashboardAssets,
  readGhostfolioAssets,
  type DashboardAssets
} from "./dashboard-assets.js";
import {
  buildDashboardCryptoAnalysis,
  computeLiveSolanaRewards,
  type DashboardCryptoAnalysis
} from "./dashboard-crypto-analysis.js";
import {
  configuredPhysicalAssets,
  fetchLiveGoldSpotEur,
  type LiveGoldSpotQuote
} from "./physical-assets.js";
import {
  archiveGhostfolioMarketSnapshot,
  marketSnapshotDate
} from "./market-snapshots.js";
import {
  buildDashboardSavingsBaseline,
  readActualSavingsCashflow,
  type DashboardSavingsBaseline
} from "./dashboard-savings-baseline.js";
import {
  buildDashboardDecisionLab,
  type DashboardDecisionLab,
  type DecisionLabRequest
} from "./dashboard-decision-lab.js";
import {
  applyMerchantAliases,
  buildDashboardReview,
  mergeAiSuggestions,
  resolveReviewCategory,
  updateActualReviewTransaction,
  updateActualReviewTransactionsBatch,
  type DashboardReview
} from "./dashboard-review.js";
import { canPersistMerchantAlias, isCrossIntermediaryAlias } from "./paypal-memo.js";
import {
  matchAmazonOrdersToSpendingLines,
  parseAmazonOrdersCsv,
  parseAmazonOrdersJson
} from "./amazon-orders.js";
import { resolveFireAssumptions, type FireAssumptions } from "./fire-assumptions.js";
import type { PensionPreviewSummary } from "./pension-document-types.js";
import {
  createConfirmedPensionRevision,
  pensionAssumptionsFromFields,
  pensionImpact
} from "./pension-revisions.js";
import type { StoredSutorPreview } from "./sutor-document-types.js";
import { createConfirmedSutorRevision } from "./sutor-revisions.js";
import { createNamedScenario } from "./named-scenarios.js";
import { createLifeEvent } from "./life-events.js";
import { compareNamedScenarios } from "./scenario-compare.js";
import { previewMilesMoreWithActual, importMilesMoreStatement } from "./miles-more-import.js";
import { ReadCache } from "./read-cache.js";
import { readPaymentPaths } from "./payment-paths.js";
import { DEFAULT_MERCHANT_RULES, merchantRuleBook } from "./merchant-rules.js";
import {
  readDashboardWealthHistory,
  type DashboardWealthHistory
} from "./dashboard-wealth-history.js";
import type { NewsletterAnalysis } from "./types.js";
import { buildCouncilInvestmentSnapshot, type ZoneProximitySignal } from "./council-investment.js";
import { buildHealth } from "./health.js";

export class FinanceServiceError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export class FinanceService {
  private running = new Set<string>();
  private actualTail: Promise<void> = Promise.resolve();
  private reconcileTail: Promise<void> = Promise.resolve();
  private overviewCache = new Map<string, { expiresAt: number; value: DashboardOverview }>();
  private overviewLoading = new Map<string, Promise<DashboardOverview>>();
  private spendingCache = new Map<string, { expiresAt: number; value: ActualSpendingMonthSnapshot }>();
  private spendingLoading = new Map<string, Promise<ActualSpendingMonthSnapshot>>();
  private reviewCache = new Map<string, { expiresAt: number; value: ActualSpendingRangeSnapshot }>();
  private reviewLoading = new Map<string, Promise<ActualSpendingRangeSnapshot>>();
  private analysesCache = new Map<string, { expiresAt: number; value: DashboardAnalyses }>();
  private analysesLoading = new Map<string, Promise<DashboardAnalyses>>();
  private savingsBaselineCache?: { expiresAt: number; value: DashboardSavingsBaseline };
  private savingsBaselineLoading?: Promise<DashboardSavingsBaseline>;
  private savingsHistoryCache?: { expiresAt: number; value: DashboardSavingsBaseline };
  private savingsHistoryLoading?: Promise<DashboardSavingsBaseline>;
  private recurringCache?: { expiresAt: number; value: ActualSpendingRangeSnapshot };
  private recurringLoading?: Promise<ActualSpendingRangeSnapshot>;
  private assetsCache?: { expiresAt: number; value: DashboardAssets };
  private assetsLoading?: Promise<DashboardAssets>;
  private liveGoldSpotCache?: { expiresAt: number; value?: LiveGoldSpotQuote };
  private wealthHistoryCache?: { expiresAt: number; value: DashboardWealthHistory };
  private wealthHistoryLoading?: Promise<DashboardWealthHistory>;
  private marketArchiveLoading?: Promise<void>;
  private marketArchiveLastFailureAt = 0;
  private newsletterPriceCache?: { expiresAt: number; value: Array<{ symbol: string; name: string; priceMinor: number; currency: string; capturedAt?: string; source?: string }> };

  /** Test seam: replaces the Python FinTS helper. */
  dkbRunner?: DkbFintsRunner;
  /** Minimum gap between two bank contacts for one open decoupled approval. */
  dkbMinPollIntervalMs = DKB_MIN_POLL_INTERVAL_MS;

  constructor(readonly db: FinanceDatabase, readonly config: AppConfig) {
    for (const source of config.sources) {
      db.registerSource(source.id, source.kind, source.enabled);
    }
    exportAll(db, paths.archive);
  }

  getSource(id: string): SourceConfig | undefined {
    return this.config.sources.find((source) => source.id === id);
  }

  async getNewsletterAnalyses(limit = 100): Promise<{
    generatedAt: string;
    state: "empty" | "ready";
    items: NewsletterAnalysis[];
    prices: Array<{ symbol: string; name: string; priceMinor: number; currency: string; capturedAt?: string }>;
    signalsByKey: Record<string, { priceSignal: ZoneProximitySignal | null; stale: boolean }>;
    activeSignalsCount: number;
  }> {
    const items = this.db.listNewsletterAnalyses(limit);
    let prices: Array<{ symbol: string; name: string; priceMinor: number; currency: string; capturedAt?: string; source?: string }> = [];
    if (this.config.ghostfolio) {
      try {
        const snapshot = await readGhostfolioAssets(this.config.ghostfolio, {
          holdingAccountIds: Object.keys(this.config.ghostfolio.accountMap)
        });
        prices = Object.values(snapshot.holdingsByAccount ?? {}).flat().map((holding) => ({
          symbol: holding.symbol,
          name: holding.label,
          priceMinor: holding.marketPriceMinor,
          currency: holding.currency,
          capturedAt: snapshot.capturedAt,
          source: "Ghostfolio"
        }));
        if (!this.newsletterPriceCache || this.newsletterPriceCache.expiresAt < Date.now()) {
          const { readGhostfolioNewsletterQuotes } = await import("./newsletter-quotes.js");
          const quotes = await readGhostfolioNewsletterQuotes(this.config.ghostfolio, items);
          this.newsletterPriceCache = { expiresAt: Date.now() + 15 * 60_000, value: quotes };
        }
        prices.push(...this.newsletterPriceCache.value);
      } catch {
        // The analysis remains usable when optional live quote context is unavailable.
      }
    }
    const generatedAt = new Date().toISOString();
    const council = buildCouncilInvestmentSnapshot({
      generatedAt,
      state: items.length === 0 ? "empty" : "ready",
      items,
      prices
    });
    const signalsByKey: Record<string, { priceSignal: ZoneProximitySignal | null; stale: boolean }> = {};
    for (const group of council.instrumentGroups) {
      signalsByKey[group.instrumentKey] = {
        priceSignal: group.priceSignal ?? null,
        stale: Boolean(group.stale)
      };
    }
    return {
      generatedAt,
      state: items.length === 0 ? "empty" : "ready",
      items,
      prices,
      signalsByKey,
      activeSignalsCount: council.counts.activeSignals ?? 0
    };
  }

  async getDashboardBadges(includeReview = false): Promise<{
    healthStatus: "ok" | "warning" | "critical";
    healthWarnings: number;
    healthCritical: number;
    reviewUncategorized: number | null;
    reviewSuggestedHigh: number | null;
    reviewAiSuggested: number;
    reviewAiAutoApplied: number;
    staleNewsletters: number;
  }> {
    const health = buildHealth(this.db, this.config);
    let reviewUncategorized: number | null = null;
    let reviewSuggestedHigh: number | null = null;
    const aiRows = typeof this.db.listTransactionAiSuggestions === "function"
      ? this.db.listTransactionAiSuggestions({ limit: 500 })
      : [];
    let reviewAiSuggested = aiRows.filter((row) => row.status === "pending" && row.categoryKey && row.confidenceLevel !== "low").length;
    const reviewAiAutoApplied = aiRows.filter((row) => row.status === "auto_applied").length;
    if (this.config.actual?.enabled) {
      const window = reviewWindowSelection(new Date(), this.config.timezone, 6);
      const cacheKey = `${window.startDate}:${window.currentEndDate}`;
      const cached = this.reviewCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        const merged = mergeAiSuggestions(cached.value.lines, aiRows.filter((row) => row.status === "pending"));
        reviewUncategorized = merged.filter((line) => !line.categorized).length;
        reviewSuggestedHigh = merged.filter((line) => !line.categorized && line.suggestion?.confidence === "high").length;
        reviewAiSuggested = merged.filter((line) => !line.categorized && line.suggestion?.source === "ai" && line.suggestion.confidence !== "low").length;
      } else if (includeReview) {
        try {
          const review = await this.getDashboardReview(false, 6);
          reviewUncategorized = review.counts.uncategorized;
          reviewSuggestedHigh = review.counts.suggestedHigh ?? 0;
          reviewAiSuggested = review.counts.aiSuggested ?? 0;
        } catch {
          // Non-fatal badge hint
        }
      }
    }
    return {
      healthStatus: health.status,
      healthWarnings: health.warnings.length,
      healthCritical: health.critical.length,
      reviewUncategorized,
      reviewSuggestedHigh,
      reviewAiSuggested,
      reviewAiAutoApplied,
      staleNewsletters: health.dataQuality?.staleUnreviewedNewsletters ?? 0
    };
  }

  updateNewsletterAnalysisState(messageId: string, state: "UNREVIEWED" | "REVIEWED" | "DISMISSED"): NewsletterAnalysis {
    const updated = this.db.updateNewsletterAnalysisState(messageId, state);
    if (!updated) throw new FinanceServiceError("Newsletter-Auswertung nicht gefunden", 404);
    return updated;
  }

  archiveStaleNewsletters(maxAgeDays = 14): { dismissed: number; cutoff: string } {
    const safeDays = Math.max(1, Math.min(365, Math.trunc(maxAgeDays)));
    const cutoff = new Date(Date.now() - safeDays * 86_400_000).toISOString();
    const dismissed = this.db.dismissStaleNewsletterAnalyses(cutoff);
    return { dismissed, cutoff };
  }

  private async withActual<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.actualTail;
    this.actualTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async withActualExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return this.withActual(async () => {
      await closeActualReadSession();
      try {
        return await operation();
      } finally {
        markActualReadSessionDirty();
      }
    });
  }

  private async withReconcile<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.reconcileTail;
    this.reconcileTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  async getDashboardOverview(
    force = false,
    range: { months: number; offset: number; spendingOffset: number } = {
      months: 4,
      offset: 0,
      spendingOffset: 0
    }
  ): Promise<DashboardOverview> {
    const now = Date.now();
    const cacheKey = `${range.months}:${range.offset}:${range.spendingOffset}`;
    const cached = this.overviewCache.get(cacheKey);
    if (!force && cached && cached.expiresAt > now) {
      return cached.value;
    }
    const pending = this.overviewLoading.get(cacheKey);
    if (pending) return pending;
    const load = async (): Promise<DashboardOverview> => {
      const generatedAt = new Date();
      const [actual, wealth] = await Promise.allSettled([
        this.config.actual?.enabled
          ? this.withActual(() => readActualOverview(
              this.config.actual!,
              this.config.timezone,
              generatedAt,
              {
                months: range.months,
                offset: range.offset,
                spendingOffset: range.spendingOffset
              }
            ))
          : Promise.reject(new Error("Actual ist deaktiviert")),
        this.getDashboardAssets(force)
      ]);
      const generatedForOverview = wealth.status === "fulfilled"
        ? new Date(wealth.value.generatedAt)
        : generatedAt;
      const computed = buildDashboardOverview(
        this.db,
        this.config,
        actual,
        { status: "rejected", reason: new Error("Vermögensansicht nicht verfügbar") },
        generatedForOverview,
        undefined,
        wealth.status === "fulfilled" ? wealth.value : undefined
      );
      const history = await this.getDashboardWealthHistory(force).catch(() => undefined);
      const value = reconcileOverviewHistory(computed, history);
      this.overviewCache.set(cacheKey, {
        expiresAt: Date.now() + 5 * 60_000,
        value
      });
      return value;
    };
    const loading = load();
    this.overviewLoading.set(cacheKey, loading);
    try {
      return await loading;
    } finally {
      this.overviewLoading.delete(cacheKey);
    }
  }

  async getDashboardWealthHistory(force = false): Promise<DashboardWealthHistory> {
    if (!force && this.wealthHistoryCache && this.wealthHistoryCache.expiresAt > Date.now()) {
      return this.wealthHistoryCache.value;
    }
    if (this.wealthHistoryLoading) return this.wealthHistoryLoading;
    const load = (async () => {
      // Match the asset API's bank-only liquidity basis, not virtual clearing
      // accounts or off-budget pension accounts in Actual.
      const bankSources = new Set(this.config.sources.filter(source => source.enabled && source.kind === "enable-banking").map(source => source.id));
      const bankAccounts = this.db.query("SELECT DISTINCT source_id,account_id FROM balances")
        .filter(row => bankSources.has(String(row.source_id)));
      const mapped = bankAccounts.map(row => this.config.actual?.accountMap[String(row.account_id)]);
      if (!mapped.length || mapped.some(id => !id)) throw new Error("Historische Girokontenbasis ist nicht vollständig zugeordnet");
      const [history, assets] = await Promise.all([
        this.withActual(() => readDashboardWealthHistory(this.config, new Date(), {cashAccountIds:mapped as string[]})), this.getDashboardAssets(force)
      ]);
      if (assets.totalMinor === null) return history;
      const date = new Intl.DateTimeFormat("en-CA", { timeZone: this.config.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(assets.generatedAt));
      const cashMinor = assets.areas.find(group => group.key === "cash")?.amountMinor;
      if (cashMinor == null) return history;
      const point = { date, cashMinor, investmentsMinor: assets.totalMinor - cashMinor, totalMinor: assets.totalMinor, quality: assets.state === "current" ? "measured" as const : "partial" as const };
      return { ...history, points: [...history.points.filter(p => p.date < date), point] };
    })();
    this.wealthHistoryLoading = load;
    try {
      const value = await load;
      this.wealthHistoryCache = { expiresAt: Date.now() + 15 * 60_000, value };
      return value;
    } finally {
      this.wealthHistoryLoading = undefined;
    }
  }

  async getDashboardSpending(
    force = false,
    request: SpendingQuery & SpendingPeriodRequest = {}
  ): Promise<DashboardSpending> {
    if (!this.config.actual?.enabled) throw new Error("Actual ist deaktiviert");
    const period = spendingPeriodSelection(new Date(), this.config.timezone, request);
    const cacheKey = period.key;
    const now = Date.now();
    let snapshot = this.spendingCache.get(cacheKey);
    if (force || !snapshot || snapshot.expiresAt <= now) {
      let loading = this.spendingLoading.get(cacheKey);
      if (!loading) {
        loading = this.withActual(() => readActualSpendingMonth(
          this.config.actual!,
          this.config.timezone,
          request.month,
          new Date(),
          { period: request }
        ));
        this.spendingLoading.set(cacheKey, loading);
      }
      try {
        const value = await loading;
        snapshot = { expiresAt: Date.now() + 5 * 60_000, value };
        this.spendingCache.set(cacheKey, snapshot);
      } finally {
        this.spendingLoading.delete(cacheKey);
      }
    }
    return buildDashboardSpending(snapshot.value, request, this.db.listMerchantRules());
  }

  private async getLiveGoldSpot(force = false): Promise<LiveGoldSpotQuote | undefined> {
    if (configuredPhysicalAssets(this.config).length === 0) return undefined;
    const now = Date.now();
    if (!force && this.liveGoldSpotCache && this.liveGoldSpotCache.expiresAt > now) {
      return this.liveGoldSpotCache.value;
    }
    const quote = await fetchLiveGoldSpotEur(this.config.ghostfolio).catch(() => undefined);
    this.liveGoldSpotCache = {
      expiresAt: Date.now() + (quote ? 30 * 60_000 : 5 * 60_000),
      value: quote
    };
    return quote;
  }

  async getDashboardAssets(force = false): Promise<DashboardAssets> {
    const now = Date.now();
    if (force) this.overviewCache.clear();
    if (!force && this.assetsCache && this.assetsCache.expiresAt > now) {
      return this.assetsCache.value;
    }
    if (this.assetsLoading) return this.assetsLoading;
    const load = async (): Promise<DashboardAssets> => {
      const generatedAt = new Date();
      const [market, liveGoldSpot] = await Promise.all([
        Promise.allSettled([
          this.config.ghostfolio && Object.keys(this.config.ghostfolio.accountMap).length > 0
            ? readGhostfolioAssets(this.config.ghostfolio, {
                holdingAccountIds: this.config.sources
                  .filter((source) => source.enabled && source.kind === "dkb-fints")
                  .flatMap((source) => dkbAccountIds(source))
              })
            : Promise.reject(new Error("Ghostfolio ist deaktiviert"))
        ]),
        this.getLiveGoldSpot(force)
      ]);
      const value = buildDashboardAssets(this.db, this.config, market[0], generatedAt, { liveGoldSpot });
      this.assetsCache = { expiresAt: Date.now() + 5 * 60_000, value };
      return value;
    };
    this.assetsLoading = load();
    try {
      return await this.assetsLoading;
    } finally {
      this.assetsLoading = undefined;
    }
  }

  async getDashboardAnalyses(
    force = false,
    request: { periodYear?: number; comparisonYear?: number } = {}
  ): Promise<DashboardAnalyses> {
    if (!this.config.actual?.enabled) throw new Error("Actual ist deaktiviert");
    const selected = analysesSelection(
      this.config,
      new Date(),
      request.periodYear,
      request.comparisonYear
    );
    const cacheKey = `${selected.periodYear}:${selected.comparisonYear}`;
    const cached = this.analysesCache.get(cacheKey);
    if (!force && cached && cached.expiresAt > Date.now()) return cached.value;
    const pending = this.analysesLoading.get(cacheKey);
    if (pending) return pending;
    const load = async (): Promise<DashboardAnalyses> => {
      const generatedAt = new Date();
      const currentYear = Number(new Intl.DateTimeFormat("en-CA", {
        timeZone: this.config.timezone,
        year: "numeric"
      }).format(generatedAt));
      const range = analysesRange(selected, currentYear);
      const snapshot = await this.withActual(() => readActualSpendingRange(
        this.config.actual!,
        range.startDate,
        range.endDate,
        generatedAt
      ));
      const value = buildDashboardAnalyses(
        snapshot,
        this.config,
        selected.periodYear,
        selected.comparisonYear,
        generatedAt
      );
      this.analysesCache.set(cacheKey, { expiresAt: Date.now() + 5 * 60_000, value });
      return value;
    };
    const loading = load();
    this.analysesLoading.set(cacheKey, loading);
    try {
      return await loading;
    } finally {
      this.analysesLoading.delete(cacheKey);
    }
  }

  async getDashboardSavingsBaseline(force = false): Promise<DashboardSavingsBaseline> {
    if (!this.config.actual?.enabled) throw new Error("Actual ist deaktiviert");
    if (!force && this.savingsBaselineCache
      && this.savingsBaselineCache.expiresAt > Date.now()) {
      return this.savingsBaselineCache.value;
    }
    if (this.savingsBaselineLoading) return this.savingsBaselineLoading;
    const load = async (): Promise<DashboardSavingsBaseline> => {
      const generatedAt = new Date();
      const snapshot = await this.withActual(() => readActualSavingsCashflow(
        this.config.actual!,
        this.config.timezone,
        generatedAt
      ));
      const value = buildDashboardSavingsBaseline(snapshot, this.config, generatedAt);
      this.savingsBaselineCache = { expiresAt: Date.now() + 5 * 60_000, value };
      return value;
    };
    this.savingsBaselineLoading = load();
    try {
      return await this.savingsBaselineLoading;
    } finally {
      this.savingsBaselineLoading = undefined;
    }
  }

  async getDashboardDecisionLab(
    force = false,
    request: DecisionLabRequest = {},
    fireAssumptionsOverride?: FireAssumptions
  ): Promise<DashboardDecisionLab> {
    if (!this.config.actual?.enabled) throw new Error("Actual ist deaktiviert");
    const loadHistory = async (): Promise<DashboardSavingsBaseline> => {
      if (!force && this.savingsHistoryCache
        && this.savingsHistoryCache.expiresAt > Date.now()) {
        return this.savingsHistoryCache.value;
      }
      if (this.savingsHistoryLoading) return this.savingsHistoryLoading;
      const loading = (async () => {
        const generatedAt = new Date();
        const snapshot = await this.withActual(() => readActualSavingsCashflow(
          this.config.actual!,
          this.config.timezone,
          generatedAt,
          { months: 25, includeCurrentMonth: true }
        ));
        const value = buildDashboardSavingsBaseline(snapshot, this.config, generatedAt, 25, true);
        this.savingsHistoryCache = { expiresAt: Date.now() + 5 * 60_000, value };
        return value;
      })();
      this.savingsHistoryLoading = loading;
      try {
        return await loading;
      } finally {
        this.savingsHistoryLoading = undefined;
      }
    };
    const currentYear = Number(new Intl.DateTimeFormat("en-CA", {
      timeZone: this.config.timezone,
      year: "numeric"
    }).format(new Date()));
    const [assets, cashflow, recurring, analyses] = await Promise.all([
      this.getDashboardAssets(force),
      loadHistory(),
      this.getRecurringSnapshot(force, true),
      this.getDashboardAnalyses(force, {
        periodYear: currentYear,
        comparisonYear: currentYear - 1
      })
    ]);
    const optimizations = buildDashboardRecurringExpenseOptimizations(
      recurring.snapshot,
      this.db.listRecurringExpenseDecisions(),
      this.db.listRecurringExpenseOptimizations(),
      { stale: recurring.stale }
    );
    return buildDashboardDecisionLab(
      assets,
      cashflow,
      optimizations,
      analyses,
      request,
      new Date(),
      fireAssumptionsOverride ?? this.effectiveFireAssumptions(),
      this.db.listMerchantRules(),
      this.config.analysis?.savingsBaseline?.employeeStockBenefitMonthlyMinor ?? 0,
      this.db.listLifeEvents()
    );
  }

  effectiveFireAssumptions(): FireAssumptions {
    return resolveFireAssumptions({
      ...this.config.analysis?.fire,
      ...this.db.activePensionFireAssumptions()
    });
  }

  listPensionRevisions() {
    return this.db.listPensionRevisions().map((revision) => ({
      revisionId: revision.revisionId,
      confirmedAt: revision.confirmedAt,
      extractionVersion: revision.extractionVersion,
      status: revision.status,
      fields: revision.fields,
      impact: revision.impact
    }));
  }

  async previewPensionFire(preview: PensionPreviewSummary) {
    if (!preview.canPreview) throw new FinanceServiceError("Bitte alle markierten Werte zuerst prüfen", 409);
    const currentAssumptions = this.effectiveFireAssumptions();
    const proposedAssumptions = pensionAssumptionsFromFields(preview.fields, currentAssumptions);
    const request: DecisionLabRequest = { fireTargetAge: 60 };
    const [previousModel, proposedModel] = await Promise.all([
      this.getDashboardDecisionLab(false, request, currentAssumptions),
      this.getDashboardDecisionLab(false, request, proposedAssumptions)
    ]);
    const impact = pensionImpact(
      previousModel.fire.targetAge,
      {
        exitAge: previousModel.fire.central.currentExitAge,
        requiredCapitalAtTargetMinor: previousModel.fire.central.targetCapitalGoal.requiredCapitalMinor,
        assumptions: currentAssumptions
      },
      {
        exitAge: proposedModel.fire.central.currentExitAge,
        requiredCapitalAtTargetMinor: proposedModel.fire.central.targetCapitalGoal.requiredCapitalMinor,
        assumptions: proposedAssumptions
      }
    );
    return { impact, assumptions: proposedAssumptions };
  }

  async confirmPensionPreview(preview: PensionPreviewSummary) {
    if (!preview.canConfirm) throw new FinanceServiceError("Explizite Prüfung fehlt", 409);
    const { impact, assumptions } = await this.previewPensionFire(preview);
    const revision = createConfirmedPensionRevision(preview, assumptions, impact);
    return this.db.confirmPensionRevision(preview, revision);
  }

  getSutorSource(): SourceConfig | null {
    return this.config.sources.find((source) => {
      const workflow = source.settings?.manualWorkflow as { provider?: string } | undefined;
      return source.enabled && source.kind === "manual" && workflow?.provider === "sutor";
    }) ?? null;
  }

  listSutorRevisions() {
    return this.db.listSutorRevisions().map((revision) => ({
      revisionId: revision.revisionId,
      confirmedAt: revision.confirmedAt,
      extractionVersion: revision.extractionVersion,
      statementDate: revision.statementDate,
      documentType: revision.documentType,
      positionCount: revision.positionCount,
      totalMarketValueMinor: revision.totalMarketValueMinor,
      cashMinor: revision.cashMinor,
      contractValueMinor: revision.contractValueMinor,
      previous: revision.previous,
      deltaMinor: revision.deltaMinor,
      reconciliation: revision.reconciliation,
      status: revision.status
    }));
  }

  async confirmSutorPreview(preview: StoredSutorPreview) {
    if (!preview.canConfirm) throw new FinanceServiceError("Bitte alle markierten Sutor-Werte zuerst prüfen", 409);
    const source = this.getSource(preview.source.id);
    if (!source || source.kind !== "manual") throw new FinanceServiceError("Sutor-Quelle nicht gefunden", 404);
    if (this.running.has(source.id)) throw new FinanceServiceError("Für Sutor läuft bereits ein Vorgang", 409);
    const existing = this.db.sutorRevisionByHash(preview.documentHash);
    if (existing) {
      return {
        revision: this.db.listSutorRevisions().find((item) => item.revisionId === existing.revisionId),
        created: false,
        snapshotState: "equivalent" as const,
        message: "Dieser Sutor-Auszug wurde bereits bestätigt"
      };
    }
    this.running.add(source.id);
    const runId = this.db.beginRun(source.id);
    try {
      const bundle = manualSnapshotBundle(source, preview.snapshot);
      const snapshotState = this.db.manualSnapshotState(source.id, bundle);
      if (snapshotState === "conflict") throw new Error("SUTOR_SAME_DATE_CONFLICT");
      if (snapshotState === "equivalent") {
        this.db.finishRun(runId, source.id, "SUCCESS", "Sutor-Stand bereits vorhanden", { balances: 0, holdings: 0 });
        return {
          revision: null,
          created: false,
          snapshotState,
          message: "Dieser Sutor-Stand ist bereits vollständig vorhanden"
        };
      }
      const mappingReady = Boolean(
        this.config.ghostfolio?.enabled
        && this.config.ghostfolio.accountMap[preview.snapshot.accountId]
        && (preview.snapshot.holdings ?? []).every((holding) => this.config.ghostfolio?.holdingMap?.[holding.symbol])
      );
      if (!mappingReady) throw new Error("SUTOR_MAPPING_REQUIRED");

      // Reconcile first: if Ghostfolio is unavailable, no Sutor source value or
      // confirmation audit is persisted. Retrying remains safe and idempotent.
      const ghostfolioHoldings = await reconcileGhostfolioHoldings(
        this.config.ghostfolio!,
        bundle.holdings ?? [],
        "Confirmed Sutor Riester position adjustment by FinanceSync; not tax cost basis"
      );
      const backupName = `finance-before-sutor-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`;
      snapshotSqlite(this.db, join(paths.archive, "normalized", "snapshots", backupName));
      const counts = importBundle(this.db, paths.archive, source.id, bundle);
      counts.ghostfolioHoldings = ghostfolioHoldings;
      const revision = createConfirmedSutorRevision(preview, "SYNCED");
      const confirmed = this.db.confirmSutorRevision(preview, revision);
      exportAll(this.db, paths.archive);
      const message = `Bestätigter Sutor-Stand übernommen; ${counts.balances} Gesamtwert und ${counts.holdings} Positionen neu`;
      this.db.finishRun(runId, source.id, "SUCCESS", message, counts);
      return { ...confirmed, snapshotState, message, counts };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.db.finishRun(runId, source.id, "ERROR", message);
      if (message === "SUTOR_SAME_DATE_CONFLICT") {
        throw new FinanceServiceError("Zu diesem Sutor-Stichtag gibt es bereits einen abweichenden Stand", 409);
      }
      if (message === "SUTOR_MAPPING_REQUIRED") {
        throw new FinanceServiceError("Mindestens eine ISIN benötigt zuerst eine bestätigte Ghostfolio-Zuordnung", 409);
      }
      throw new FinanceServiceError("Der Sutor-Stand konnte nicht vollständig übernommen werden; es wurden keine Sutor-Werte bestätigt", 503);
    } finally {
      this.running.delete(source.id);
    }
  }

  getDashboardCryptoAnalysis(): DashboardCryptoAnalysis {
    try {
      const live = computeLiveSolanaRewards(this.db, this.config);
      return buildDashboardCryptoAnalysis(this.config, new Date(), live);
    } catch (error) {
      throw new FinanceServiceError(
        error instanceof Error ? error.message : "Kryptoanalyse ist nicht verfügbar",
        503
      );
    }
  }

  private async getRecurringSnapshot(
    force = false,
    allowStale = true
  ): Promise<{ snapshot: ActualSpendingRangeSnapshot; stale: boolean }> {
    if (!this.config.actual?.enabled) throw new FinanceServiceError("Actual ist deaktiviert", 503);
    const now = new Date();
    if (!force && this.recurringCache && this.recurringCache.expiresAt > now.getTime()) {
      return { snapshot: this.recurringCache.value, stale: false };
    }
    let loading = this.recurringLoading;
    if (!loading) {
      const range = recurringExpenseRange(now, this.config.timezone);
      loading = this.withActual(() => readActualSpendingRange(
        this.config.actual!,
        range.startDate,
        range.endDate,
        now
      ));
      this.recurringLoading = loading;
    }
    try {
      const snapshot = await loading;
      this.recurringCache = { expiresAt: Date.now() + 5 * 60_000, value: snapshot };
      return { snapshot, stale: false };
    } catch (error) {
      if (allowStale && this.recurringCache) {
        return { snapshot: this.recurringCache.value, stale: true };
      }
      throw error;
    } finally {
      if (this.recurringLoading === loading) this.recurringLoading = undefined;
    }
  }

  async getDashboardRecurringExpenses(
    force = false,
    query: RecurringExpenseQuery = {}
  ): Promise<DashboardRecurringExpenses> {
    const { snapshot, stale } = await this.getRecurringSnapshot(force, true);
    return buildDashboardRecurringExpenses(
      snapshot,
      this.db.listRecurringExpenseDecisions(),
      query,
      { stale }
    );
  }

  async getDashboardRecurringExpenseDetail(
    candidateKey: string,
    force = false
  ): Promise<DashboardRecurringExpenseDetail> {
    const { snapshot, stale } = await this.getRecurringSnapshot(force, true);
    const detail = buildDashboardRecurringExpenseDetail(
      snapshot,
      this.db.listRecurringExpenseDecisions(),
      candidateKey,
      { stale }
    );
    if (!detail) throw new FinanceServiceError("Kandidat nicht gefunden", 404);
    return detail;
  }

  async getDashboardRecurringExpenseOptimizations(
    force = false
  ): Promise<DashboardRecurringExpenseOptimizations> {
    const { snapshot, stale } = await this.getRecurringSnapshot(force, true);
    return buildDashboardRecurringExpenseOptimizations(
      snapshot,
      this.db.listRecurringExpenseDecisions(),
      this.db.listRecurringExpenseOptimizations(),
      { stale }
    );
  }

  async setRecurringExpenseDecision(
    candidateKey: string,
    decision: RecurringExpenseDecision,
    expectedEvidenceHash: string
  ): Promise<DashboardRecurringExpenseDetail> {
    const allowed = new Set<RecurringExpenseDecision>([
      "GRUNDBEDARF", "GESTALTBAR", "VERMEIDBAR", "UNKLAR", "KEIN_KANDIDAT"
    ]);
    if (!allowed.has(decision)) throw new FinanceServiceError("Ungültige Entscheidung", 400);
    if (!/^evidence-[a-f0-9]{20}$/.test(expectedEvidenceHash)) {
      throw new FinanceServiceError("Ungültiger Beleg-Fingerprint", 400);
    }
    const { snapshot, stale } = await this.getRecurringSnapshot(false, false);
    if (stale) throw new FinanceServiceError("Entscheidungen benötigen aktuelle Actual-Daten", 503);
    const current = buildDashboardRecurringExpenseDetail(
      snapshot,
      this.db.listRecurringExpenseDecisions(),
      candidateKey
    );
    if (!current) throw new FinanceServiceError("Kandidat nicht gefunden", 404);
    if (current.candidate.evidence.evidenceHash !== expectedEvidenceHash) {
      throw new FinanceServiceError(
        "Die Beleglage hat sich geändert. Bitte Kandidat erneut laden.",
        409
      );
    }
    this.db.setRecurringExpenseDecision(
      candidateKey,
      decision,
      expectedEvidenceHash,
      recurringFingerprintVersion()
    );
    return buildDashboardRecurringExpenseDetail(
      snapshot,
      this.db.listRecurringExpenseDecisions(),
      candidateKey
    )!;
  }

  async setRecurringExpenseOptimization(
    candidateKey: string,
    payload: {
      status: RecurringExpenseOptimizationStatus;
      effectiveDate: string | null;
      expectedAnnualSavingsMinor: number | null;
      priority: RecurringExpenseOptimizationPriority | null;
      expectedEvidenceHash: string;
    }
  ): Promise<DashboardRecurringExpenseOptimizations> {
    const statuses = new Set<RecurringExpenseOptimizationStatus>([
      "PRUEFEN", "GEPLANT", "GEKUENDIGT", "BEIBEHALTEN"
    ]);
    const priorities = new Set<RecurringExpenseOptimizationPriority>([
      "HOCH", "MITTEL", "NIEDRIG"
    ]);
    if (!statuses.has(payload.status)) throw new FinanceServiceError("Ungültiger Maßnahmenstatus", 400);
    if (payload.priority !== null && !priorities.has(payload.priority)) {
      throw new FinanceServiceError("Ungültige Priorität", 400);
    }
    if (payload.effectiveDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(payload.effectiveDate)) {
      throw new FinanceServiceError("Ungültiges Enddatum", 400);
    }
    if (payload.expectedAnnualSavingsMinor !== null && (
      !Number.isSafeInteger(payload.expectedAnnualSavingsMinor)
      || payload.expectedAnnualSavingsMinor < 0
      || payload.expectedAnnualSavingsMinor > 100_000_000
    )) {
      throw new FinanceServiceError("Ungültige jährliche Entlastung", 400);
    }
    if (!/^evidence-[a-f0-9]{20}$/.test(payload.expectedEvidenceHash)) {
      throw new FinanceServiceError("Ungültiger Beleg-Fingerprint", 400);
    }
    const { snapshot, stale } = await this.getRecurringSnapshot(false, false);
    if (stale) throw new FinanceServiceError("Maßnahmen benötigen aktuelle Actual-Daten", 503);
    const current = buildDashboardRecurringExpenseDetail(
      snapshot,
      this.db.listRecurringExpenseDecisions(),
      candidateKey
    );
    if (!current) throw new FinanceServiceError("Kandidat nicht gefunden", 404);
    if (current.candidate.evidence.evidenceHash !== payload.expectedEvidenceHash) {
      throw new FinanceServiceError("Die Beleglage hat sich geändert. Bitte Liste neu laden.", 409);
    }
    if (current.candidate.classification.confidence !== "nutzerbestaetigt"
      || current.candidate.classification.value === "GRUNDBEDARF") {
      throw new FinanceServiceError("Nur bestätigte optimierbare Ausgaben können geplant werden", 409);
    }
    this.db.setRecurringExpenseOptimization(
      candidateKey,
      payload.expectedEvidenceHash,
      payload.status,
      payload.effectiveDate,
      payload.expectedAnnualSavingsMinor,
      payload.priority
    );
    return buildDashboardRecurringExpenseOptimizations(
      snapshot,
      this.db.listRecurringExpenseDecisions(),
      this.db.listRecurringExpenseOptimizations()
    );
  }

  private invalidateReviewCaches(): void {
    this.paymentPathCache.clear();
    this.monthCheckCache.clear();
    this.spendingCache.clear();
    this.reviewCache.clear();
    this.recurringCache = undefined;
    this.analysesCache.clear();
    this.savingsBaselineCache = undefined;
    this.savingsHistoryCache = undefined;
  }

  private monthCheckLoading = new Map<string, Promise<ReturnType<typeof buildMonthCheck>>>();
  private paymentPathCache=new ReadCache<Awaited<ReturnType<typeof readPaymentPaths>>>(60_000,1);
  private paymentPathLoading?:Promise<Awaited<ReturnType<typeof readPaymentPaths>>>;
  async getPaymentPaths(force=false){
    if(!this.config.actual?.enabled)throw new FinanceServiceError('Actual ist deaktiviert',400);
    const password=readSecret('actual-password');if(!password)throw new FinanceServiceError('Actual-Zugang fehlt',503);
    const cached=!force?this.paymentPathCache.get('paths','actual'):undefined;if(cached)return cached;
    if(this.paymentPathLoading)return this.paymentPathLoading;
    this.paymentPathLoading=this.withActual(()=>readPaymentPaths({serverURL:this.config.actual!.serverUrl,budgetId:this.config.actual!.budgetId,password,dataDir:this.config.actual!.dataDir}));
    try{const value=await this.paymentPathLoading;this.paymentPathCache.set('paths','actual',value);return value;}
    catch{throw new FinanceServiceError('Zahlungswege konnten nicht gelesen werden. Bitte später erneut versuchen.',503);}
    finally{this.paymentPathLoading=undefined;}
  }
  private monthCheckCache = new ReadCache<ReturnType<typeof buildMonthCheck> & {actualState:string}>(60_000,12);

  async getDashboardMonthCheck(month?: string, force = false) {
    const now = new Date();
    let period: ReturnType<typeof monthCheckPeriod>;
    try { period = monthCheckPeriod(month, now); }
    catch { throw new FinanceServiceError("Bitte einen abgeschlossenen Monat ab Januar 2000 auswählen.", 400); }
    const epoch = () => JSON.stringify([this.db.query("PRAGMA data_version"), this.db.query("SELECT (SELECT total_changes()) AS changes,(SELECT COUNT(*) FROM transactions) AS tx,(SELECT COUNT(*) FROM balances) AS balances")]);
    const before=epoch();
    const cached=!force ? this.monthCheckCache.get(period.month,before) : undefined;
    if(cached)return {...cached,readCache:{hit:true,ttlSeconds:60}};
    const existing = this.monthCheckLoading.get(period.month);
    if (existing) return existing;
    if (this.monthCheckLoading.size >= 2) throw new FinanceServiceError("Es laufen bereits Monatsprüfungen. Bitte kurz warten und erneut versuchen.", 429);
    const loading = (async () => {
      // Capture the local archive/ledger epoch across the external read. Do not
      // present a source import that interleaved that read as a single snapshot.
      let actual: ActualSpendingRangeSnapshot | null = null;
      if (this.config.actual?.enabled) {
        try { actual = await this.withActual(() => readActualSpendingRange(this.config.actual!, period.startDate, period.endDate, now, {mode: "review", monthCheck: true})); }
        catch { /* Preserve independently available bank evidence; never leak API errors. */ }
      }
      const inputs = readMonthEvidence(this.db, this.config, paths.archive, period, actual);
      if (epoch() !== before) for (const input of inputs) {
        input.actualMovementMinor = null;
        input.uncategorized = null;
        input.issues.push("Die Quelldaten haben sich während der Prüfung verändert. Bitte erneut laden.");
      }
      const value={ ...buildMonthCheck(inputs, period, now), actualState: actual ? "current" : "error" };
      if(actual && epoch()===before)this.monthCheckCache.set(period.month,before,value);
      return {...value,readCache:{hit:false,ttlSeconds:60}};
    })();
    this.monthCheckLoading.set(period.month, loading);
    try { return await loading; } finally { this.monthCheckLoading.delete(period.month); }
  }

  async getDashboardReview(force = false, months = 6): Promise<DashboardReview & {
    recurring: DashboardRecurringExpenses;
    optimizations: DashboardRecurringExpenseOptimizations;
    aliases: Array<{ fromKey: string; toLabel: string }>;
    merchantRules: Array<{ pattern: string; label: string; deletable: boolean }>;
    monthCloses: ReturnType<FinanceDatabase["listMonthCloses"]>;
    aiAutoApplied: ReturnType<FinanceDatabase["listTransactionAiSuggestions"]>;
    amazonOrdersSummary: {
      totalOrders: number;
      matchedOpen: number;
    };
    reviewAiConfig: {
      enabled: boolean;
      autoApplyMinConfidence: number;
      autoApplyMaxAmountMinor: number;
    };
  }> {
    if (!this.config.actual?.enabled) throw new FinanceServiceError("Actual ist deaktiviert", 400);
    const window = reviewWindowSelection(new Date(), this.config.timezone, months);
    const cacheKey = `${window.startDate}:${window.currentEndDate}`;
    const now = Date.now();
    let snapshot = this.reviewCache.get(cacheKey);
    if (force || !snapshot || snapshot.expiresAt <= now) {
      let loading = this.reviewLoading.get(cacheKey);
      if (!loading) {
        loading = this.withActual(() => readActualSpendingRange(
          this.config.actual!,
          window.startDate,
          window.currentEndDate,
          new Date(),
          { mode: "review" }
        ));
        this.reviewLoading.set(cacheKey, loading);
      }
      try {
        const value = await loading;
        snapshot = { expiresAt: Date.now() + 5 * 60_000, value };
        this.reviewCache.set(cacheKey, snapshot);
      } finally {
        this.reviewLoading.delete(cacheKey);
      }
    }
    const aliases = this.db.listMerchantAliases();
    const pendingAi = typeof this.db.listTransactionAiSuggestions === "function"
      ? this.db.listTransactionAiSuggestions({ statuses: ["pending"], limit: 1000 })
      : [];
    const aiAutoApplied = typeof this.db.listTransactionAiSuggestions === "function"
      ? this.db.listTransactionAiSuggestions({ statuses: ["auto_applied"], limit: 25 })
      : [];
    const amazonOrders = typeof this.db.listAmazonOrders === "function"
      ? this.db.listAmazonOrders({ limit: 2500 })
      : [];
    const totalAmazonOrders = typeof this.db.countAmazonOrders === "function"
      ? this.db.countAmazonOrders()
      : amazonOrders.length;
    const uncategorized = matchAmazonOrdersToSpendingLines(
      mergeAiSuggestions(
        applyMerchantAliases(snapshot.value.lines, aliases),
        pendingAi
      ),
      amazonOrders
    );
    const matchedOpen = uncategorized.filter((line) => !line.categorized && Boolean(line.amazonMatch)).length;
    const recurring = await this.getDashboardRecurringExpenses(force, { review: "moeglich" });
    const optimizations = await this.getDashboardRecurringExpenseOptimizations(force);
    const optimizationsOpen = optimizations.items.filter((item) =>
      !item.optimization || item.optimization.status === "PRUEFEN" || item.optimization.stale
    ).length;
    return {
      ...buildDashboardReview({
        generatedAt: snapshot.value.generatedAt,
        uncategorized,
        aiAutoAppliedRecent: aiAutoApplied.length,
        recurringOpen: recurring.summary.possible,
        optimizationsOpen,
        window,
        categories: snapshot.value.catalog.map(({ key, name, group, isIncome }) => ({
          key, id: key, name, group, isIncome
        }))
      }),
      recurring,
      optimizations,
      aliases: aliases.map(({ fromKey, toLabel }) => ({ fromKey, toLabel })),
      merchantRules: this.listMerchantRuleBook(),
      monthCloses: this.db.listMonthCloses(),
      aiAutoApplied,
      amazonOrdersSummary: {
        totalOrders: totalAmazonOrders,
        matchedOpen
      },
      reviewAiConfig: {
        enabled: Boolean(this.config.reviewAi?.enabled),
        autoApplyMinConfidence: this.config.reviewAi?.autoApplyMinConfidence ?? 90,
        autoApplyMaxAmountMinor: this.config.reviewAi?.autoApplyMaxAmountMinor ?? 50_000
      }
    };
  }

  async applyReviewTransaction(payload: {
    lineId: string;
    categoryKey?: string;
    payeeName?: string;
    aliasTo?: string;
    months?: number;
  }): Promise<DashboardReview & {
    recurring: DashboardRecurringExpenses;
    optimizations: DashboardRecurringExpenseOptimizations;
    aliases: Array<{ fromKey: string; toLabel: string }>;
  }> {
    if (!this.config.actual?.enabled) throw new FinanceServiceError("Actual ist deaktiviert", 400);
    const review = await this.getDashboardReview(false, payload.months);
    const line = review.uncategorized.find((item) => item.id === payload.lineId)
      ?? [...this.reviewCache.values()].flatMap((entry) => entry.value.lines)
        .find((item) => item.id === payload.lineId);
    if (!line) throw new FinanceServiceError("Buchung nicht gefunden. Bitte Prüfen neu laden.", 404);
    let category: { id: string } | undefined;
    try {
      category = resolveReviewCategory(
        [...this.reviewCache.values()].flatMap((entry) => entry.value.catalog),
        payload.categoryKey
      );
    } catch {
      throw new FinanceServiceError("Kategorie nicht gefunden", 400);
    }
    const password = readSecret("actual-password");
    if (!password) throw new FinanceServiceError("Actual-Zugang ist nicht verfügbar", 503);
    const payeeName = payload.payeeName?.trim() || payload.aliasTo?.trim() || "";
    await this.withActualExclusive(() => updateActualReviewTransaction({
      lineId: payload.lineId,
      categoryId: category?.id,
      payeeName,
      serverURL: this.config.actual!.serverUrl,
      budgetId: this.config.actual!.budgetId,
      password,
      loadApi: async () => await import("@actual-app/api") as never
    }));
    const rawAlias = payload.aliasTo?.trim();
    if (
      rawAlias
      && canPersistMerchantAlias(line.displayMerchant || line.merchant, rawAlias, Boolean(line.suggestedPayee))
      && canPersistMerchantAlias(line.merchant, rawAlias, Boolean(line.suggestedPayee))
    ) {
      const alias = rawAlias.slice(0, 80);
      this.db.setMerchantAlias(line.merchantKey, alias);
      this.db.setMerchantRule(line.displayMerchant || line.merchant, alias);
    }
    if (typeof this.db.getTransactionAiSuggestion === "function") {
      const aiRow = this.db.getTransactionAiSuggestion(payload.lineId);
      if (aiRow) {
        const accepted = Boolean(payload.categoryKey && aiRow.categoryKey === payload.categoryKey);
        this.db.markTransactionAiSuggestionStatus(payload.lineId, accepted ? "accepted" : "rejected");
      }
    }
    this.invalidateReviewCaches();
    return this.getDashboardReview(true, payload.months);
  }

  async applyReviewTransactionsBatch(payload: {
    months?: number;
    items: Array<{
      lineId: string;
      categoryKey?: string;
      payeeName?: string;
      aliasTo?: string;
    }>;
  }): Promise<DashboardReview & {
    recurring: DashboardRecurringExpenses;
    optimizations: DashboardRecurringExpenseOptimizations;
    aliases: Array<{ fromKey: string; toLabel: string }>;
    batchApplied: number;
  }> {
    if (!this.config.actual?.enabled) throw new FinanceServiceError("Actual ist deaktiviert", 400);
    if (!Array.isArray(payload.items) || payload.items.length === 0) {
      throw new FinanceServiceError("Keine Buchungen für Sammelübernahme angegeben", 400);
    }
    if (payload.items.length > 200) {
      throw new FinanceServiceError("Maximal 200 Buchungen pro Sammelübernahme", 400);
    }
    const review = await this.getDashboardReview(false, payload.months);
    const allLines = new Map(
      [...this.reviewCache.values()].flatMap((entry) => entry.value.lines).map((item) => [item.id, item])
    );
    for (const item of review.uncategorized) allLines.set(item.id, item);
    const catalog = [...this.reviewCache.values()].flatMap((entry) => entry.value.catalog);
    const prepared: Array<{ lineId: string; categoryId?: string; payeeName?: string; line: typeof review.uncategorized[number]; aliasTo?: string }> = [];
    for (const entry of payload.items) {
      const lineId = String(entry.lineId ?? "").trim();
      const line = allLines.get(lineId);
      if (!line) continue;
      let category: { id: string } | undefined;
      try {
        category = resolveReviewCategory(catalog, entry.categoryKey);
      } catch {
        throw new FinanceServiceError("Kategorie nicht gefunden", 400);
      }
      const payeeName = entry.payeeName?.trim() || entry.aliasTo?.trim() || "";
      if (!category && !payeeName) continue;
      prepared.push({
        lineId,
        categoryId: category?.id,
        payeeName: payeeName || undefined,
        line,
        aliasTo: entry.aliasTo?.trim() || undefined
      });
    }
    if (prepared.length === 0) {
      throw new FinanceServiceError("Keine passenden offenen Buchungen gefunden. Bitte Prüfen neu laden.", 404);
    }
    const password = readSecret("actual-password");
    if (!password) throw new FinanceServiceError("Actual-Zugang ist nicht verfügbar", 503);
    const result = await this.withActualExclusive(() => updateActualReviewTransactionsBatch({
      items: prepared.map(({ lineId, categoryId, payeeName }) => ({ lineId, categoryId, payeeName })),
      serverURL: this.config.actual!.serverUrl,
      budgetId: this.config.actual!.budgetId,
      password,
      loadApi: async () => await import("@actual-app/api") as never
    }));
    for (const item of prepared) {
      if (
        item.aliasTo
        && item.aliasTo !== item.line.merchant
        && canPersistMerchantAlias(item.line.displayMerchant || item.line.merchant, item.aliasTo, Boolean(item.line.suggestedPayee))
        && canPersistMerchantAlias(item.line.merchant, item.aliasTo, Boolean(item.line.suggestedPayee))
      ) {
        const alias = item.aliasTo.slice(0, 80);
        this.db.setMerchantAlias(item.line.merchantKey, alias);
      }
      if (typeof this.db.getTransactionAiSuggestion === "function") {
        const aiRow = this.db.getTransactionAiSuggestion(item.lineId);
        if (aiRow && aiRow.status === "pending") {
          const accepted = Boolean(item.categoryId && aiRow.categoryKey === item.categoryId);
          this.db.markTransactionAiSuggestionStatus(item.lineId, accepted ? "accepted" : "rejected");
        }
      }
    }
    this.invalidateReviewCaches();
    const fresh = await this.getDashboardReview(true, payload.months);
    return { ...fresh, batchApplied: result.updated };
  }

  getAmazonOrdersOverview(): {
    total: number;
    bySource: Record<string, number>;
    recent: ReturnType<FinanceDatabase["listAmazonOrders"]>;
  } {
    const recent = this.db.listAmazonOrders({ limit: 50 });
    const all = this.db.listAmazonOrders({ limit: 2500 });
    const bySource: Record<string, number> = { csv: 0, json: 0, email: 0 };
    for (const o of all) bySource[o.source] = (bySource[o.source] ?? 0) + 1;
    return { total: this.db.countAmazonOrders(), bySource, recent };
  }

  importAmazonOrdersPayload(payload: {
    content: string;
    format?: "auto" | "csv" | "json";
    filename?: string;
  }): { parsed: number; inserted: number; updated: number; total: number } {
    const text = String(payload.content ?? "").trim();
    if (!text) throw new FinanceServiceError("Import-Datei ist leer", 400);
    const fmt = payload.format && payload.format !== "auto"
      ? payload.format
      : (text.startsWith("[") || text.startsWith("{") || /\.json$/i.test(payload.filename ?? "") ? "json" : "csv");
    let orders;
    try {
      orders = fmt === "json"
        ? parseAmazonOrdersJson(text, { sourceRef: payload.filename?.slice(0, 120) || "manual-json" })
        : parseAmazonOrdersCsv(text, { sourceRef: payload.filename?.slice(0, 120) || "manual-csv" });
    } catch (error) {
      throw new FinanceServiceError(
        error instanceof Error ? error.message : "Amazon-Export konnte nicht gelesen werden",
        400
      );
    }
    if (orders.length === 0) {
      throw new FinanceServiceError("Keine gültigen Amazon-Bestellungen in der Datei gefunden", 400);
    }
    const result = this.db.upsertAmazonOrders(orders);
    this.invalidateReviewCaches();
    return { parsed: orders.length, ...result };
  }

  async applyMerchantAlias(fromKey: string, toLabel: string): Promise<{ fromKey: string; toLabel: string }> {
    if (!/^merchant-[a-f0-9]{16}$/.test(fromKey)) {
      throw new FinanceServiceError("Ungültiger Händlerschlüssel", 400);
    }
    const label = toLabel.trim().slice(0, 80);
    if (!label) throw new FinanceServiceError("Händlername fehlt", 400);
    const saved = this.db.setMerchantAlias(fromKey, label);
    this.invalidateReviewCaches();
    return saved;
  }

  listNamedScenarios() {
    return this.db.listNamedScenarios();
  }

  saveNamedScenario(name: string, request: DecisionLabRequest) {
    try {
      return this.db.saveNamedScenario(createNamedScenario(name, request));
    } catch (error) {
      throw new FinanceServiceError(error instanceof Error ? error.message : "Szenario ungültig", 400);
    }
  }

  deleteNamedScenario(id: string) {
    if (!/^scenario-[a-f0-9]{16}$/.test(id)) throw new FinanceServiceError("Szenario nicht gefunden", 404);
    if (!this.db.deleteNamedScenario(id)) throw new FinanceServiceError("Szenario nicht gefunden", 404);
    return { id };
  }

  listMerchantRuleBook() {
    const persisted = this.db.listMerchantRules();
    return merchantRuleBook(DEFAULT_MERCHANT_RULES, persisted);
  }

  saveMerchantRule(pattern: string, label: string) {
    const cleanPattern = pattern.trim().slice(0, 80);
    const cleanLabel = label.trim().slice(0, 80);
    if (isCrossIntermediaryAlias(cleanPattern, cleanLabel)) {
      throw new FinanceServiceError(
        "Zahlungsdienstleister (z. B. PayPal, Amazon) dürfen nicht global auf einen einzelnen Händler umgeleitet werden.",
        400
      );
    }
    const saved = this.db.setMerchantRule(cleanPattern, cleanLabel);
    this.invalidateReviewCaches();
    return saved;
  }

  deleteMerchantRule(pattern: string) {
    if (!this.db.deleteMerchantRule(pattern)) throw new FinanceServiceError("Regel nicht gefunden", 404);
    this.invalidateReviewCaches();
    return { pattern };
  }

  listLifeEvents() {
    return this.db.listLifeEvents();
  }

  saveLifeEvent(name: string, startMonth: string, monthlyChangeMinor: number) {
    try {
      return this.db.saveLifeEvent(createLifeEvent(name, startMonth, monthlyChangeMinor));
    } catch (error) {
      throw new FinanceServiceError(error instanceof Error ? error.message : "Ereignis ungültig", 400);
    }
  }

  deleteLifeEvent(id: string) {
    if (!this.db.deleteLifeEvent(id)) throw new FinanceServiceError("Ereignis nicht gefunden", 404);
    return { id };
  }

  listMonthCloses() {
    return this.db.listMonthCloses();
  }

  async closeReviewMonth(
    month: string,
    note = "",
    checklist: { payrollReviewed?: boolean; cardReviewed?: boolean } = {}
  ) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new FinanceServiceError("Monat ungültig", 400);
    if (!checklist.payrollReviewed || !checklist.cardReviewed) {
      throw new FinanceServiceError("Bitte Gehaltszuordnung und Kreditkartenstand vor dem Abschluss bestätigen", 400);
    }
    const baseline = await this.getDashboardSavingsBaseline(true);
    const actual = baseline.months.find((item) => item.month === month);
    if (!actual) throw new FinanceServiceError("Monat liegt außerhalb der verfügbaren Sparratenbasis", 400);
    const [year, monthNumber] = month.split("-").map(Number);
    const endDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
    const reviewSnapshot = await this.withActual(() => readActualSpendingRange(
      this.config.actual!,
      `${month}-01`,
      `${month}-${String(endDay).padStart(2, "0")}`,
      new Date(),
      { mode: "review" }
    ));
    const model = await this.getDashboardDecisionLab(false, { trendBasis: "current-year" });
    const expected = model.basis.selectedTrend;
    const actualIncomeMinor = actual.payrollRegularMinor + actual.payrollVariableMinor
      + actual.secondIncomeRegularMinor + actual.secondIncomeVariableMinor
      + actual.otherIncomeRegularMinor + actual.otherIncomeVariableMinor;
    const actualExpensesMinor = actual.consumptionMinor;
    const snapshot = {
      actualIncomeMinor,
      actualExpensesMinor,
      actualNetMinor: actualIncomeMinor - actualExpensesMinor,
      expectedIncomeMinor: expected.monthlyIncomeMinor ?? 0,
      expectedExpensesMinor: expected.monthlyExpensesMinor ?? 0,
      expectedNetMinor: expected.averageMonthlyNetMinor ?? 0,
      committedOutflowMinor: actual.committedOutflowMinor,
      investmentOutflowMinor: actual.investmentOutflowMinor,
      unreviewedIncomeMinor: actual.unreviewedIncomeMinor,
      uncategorizedBookings: reviewSnapshot.lines.length
    };
    return this.db.closeMonth(month, note, snapshot, {
      payrollReviewed: true,
      cardReviewed: true
    });
  }

  async compareScenarios(leftId: string, rightId: string) {
    const left = this.db.listNamedScenarios().find((item) => item.id === leftId);
    const right = this.db.listNamedScenarios().find((item) => item.id === rightId);
    if (!left || !right) throw new FinanceServiceError("Szenario nicht gefunden", 404);
    const basic = compareNamedScenarios(left, right);
    const [leftModel, rightModel] = await Promise.all([
      this.getDashboardDecisionLab(false, left.inputs),
      this.getDashboardDecisionLab(false, right.inputs)
    ]);
    const outcome = (model: Awaited<ReturnType<FinanceService["getDashboardDecisionLab"]>>) => ({
      exitAge: model.fire.central.scenarioExitAge,
      projectedCapitalAtTargetMinor: model.fire.central.targetCapitalGoal.projectedCapitalMinor,
      requiredCapitalAtTargetMinor: model.fire.central.targetCapitalGoal.requiredCapitalMinor,
      capitalGapAtTargetMinor: model.fire.central.targetCapitalGoal.differenceMinor,
      annualGapToTargetMinor: model.fire.central.annualGapToTargetMinor,
      trajectoryAfter20YearsMinor: model.series.at(-1)?.scenarioMinor ?? null
    });
    const leftOutcome = outcome(leftModel);
    const rightOutcome = outcome(rightModel);
    const delta = (rightValue: number | null, leftValue: number | null) =>
      rightValue === null || leftValue === null ? null : rightValue - leftValue;
    return {
      ...basic,
      outcomes: { left: leftOutcome, right: rightOutcome },
      outcomeDelta: {
        exitAge: delta(rightOutcome.exitAge, leftOutcome.exitAge),
        projectedCapitalAtTargetMinor: delta(rightOutcome.projectedCapitalAtTargetMinor, leftOutcome.projectedCapitalAtTargetMinor),
        requiredCapitalAtTargetMinor: delta(rightOutcome.requiredCapitalAtTargetMinor, leftOutcome.requiredCapitalAtTargetMinor),
        capitalGapAtTargetMinor: delta(rightOutcome.capitalGapAtTargetMinor, leftOutcome.capitalGapAtTargetMinor),
        annualGapToTargetMinor: delta(rightOutcome.annualGapToTargetMinor, leftOutcome.annualGapToTargetMinor),
        trajectoryAfter20YearsMinor: delta(rightOutcome.trajectoryAfter20YearsMinor, leftOutcome.trajectoryAfter20YearsMinor)
      }
    };
  }

  async previewMilesMoreStatement(text: string, statementDate: string) {
    if (!this.config.actual?.enabled) throw new FinanceServiceError("Actual ist deaktiviert", 400);
    const password = readSecret("actual-password");
    if (!password) throw new FinanceServiceError("Actual-Zugang ist nicht verfügbar", 503);
    try {
      return await this.withActualExclusive(() => previewMilesMoreWithActual({
        text,
        statementDate,
        serverURL: this.config.actual!.serverUrl,
        budgetId: this.config.actual!.budgetId,
        password,
        loadApi: async () => await import("@actual-app/api") as never
      }));
    } catch (error) {
      throw new FinanceServiceError(error instanceof Error ? error.message : "Abrechnung ungültig", 400);
    }
  }

  async importMilesMoreStatement(text: string, statementDate: string, settlementKey?: string, parsedStatement?: import('./miles-more-statement.js').MilesMoreStatement) {
    if (!this.config.actual?.enabled) throw new FinanceServiceError("Actual ist deaktiviert", 400);
    const password = readSecret("actual-password");
    if (!password) throw new FinanceServiceError("Actual-Zugang ist nicht verfügbar", 503);
    try {
      const result = await this.withActualExclusive(() => importMilesMoreStatement({
        text,
        statementDate,
        settlementKey,
        parsedStatement,
        serverURL: this.config.actual!.serverUrl,
        budgetId: this.config.actual!.budgetId,
        password,
        loadApi: async () => await import("@actual-app/api") as never
      }));
      this.invalidateReviewCaches();
      return result;
    } catch (error) {
      throw new FinanceServiceError(error instanceof Error ? error.message : "Import fehlgeschlagen", 400);
    }
  }

  private async importSourceBundle(
    source: SourceConfig,
    bundle: ImportBundle
  ): Promise<Record<string, number>> {
    let journal!: PublishJournal;
    const counts = this.db.atomic(() => {
      const result = importBundle(this.db, paths.archive, source.id, bundle);
      journal = new PublishJournal(this.db, source.id, bundle);
      return result;
    });
    if (this.config.actual?.enabled) {
      counts.actual = await journal.stage("actual", () => this.withActualExclusive(() =>
        pushToActual(this.config.actual!, bundle.transactions ?? [])
      ));
    }
    const publishDkbHoldings = source.kind !== "dkb-fints"
      || source.settings?.publishToGhostfolio === true;
    if (this.config.ghostfolio?.enabled && publishDkbHoldings) {
      counts.ghostfolio = await journal.stage("ghostfolio-activities", () => pushToGhostfolio(
        this.config.ghostfolio!,
        source.kind === "dkb-fints" ? [] : bundle.activities ?? []
      ));
      const capturedAtByAccount = new Map<string, string>();
      for (const item of [...(bundle.holdings ?? []), ...(bundle.balances ?? [])]) {
        const current = capturedAtByAccount.get(item.accountId);
        if (!current || item.capturedAt > current) {
          capturedAtByAccount.set(item.accountId, item.capturedAt);
        }
      }
      const dkbFallbackCapturedAt = [...capturedAtByAccount.values()]
        .sort()
        .at(-1) ?? new Date().toISOString();
      counts.ghostfolioHoldings = await journal.stage("ghostfolio-holdings", () => reconcileGhostfolioHoldings(
        this.config.ghostfolio!,
        bundle.holdings ?? [],
        source.kind === "dkb-fints"
          ? "Reconstructed DKB position adjustment by FinanceSync; not tax cost basis"
          : "Reconstructed wallet position adjustment by FinanceSync; not tax cost basis",
        source.kind === "dkb-fints"
          ? dkbAccountIds(source).map((accountId) => ({
              accountId,
              capturedAt: capturedAtByAccount.get(accountId) ?? dkbFallbackCapturedAt
            }))
          : []
      ));
    }
    if ((bundle.transactions?.length ?? 0) > 0) {
      const reconciled = await this.reconcileInternalTransfers();
      counts.transfers = reconciled.counts?.transfers ?? 0;
    }
    await journal.stage("exports", async () => exportAll(this.db, paths.archive));
    journal.complete();
    return counts;
  }

  /** Persist per-depot turnover failures; `since` survives while a depot keeps failing. */
  private recordDkbTurnoverWarnings(
    source: SourceConfig, warnings: DkbTurnoverWarning[] | undefined
  ): string | undefined {
    const key = `dkb-fints:${source.id}:turnover-warning`;
    if (!warnings?.length) {
      this.db.setSetting(key, "");
      return undefined;
    }
    let previous: Array<{ accountId?: string; since?: string }> = [];
    try {
      const parsed = JSON.parse(this.db.getSetting(key) || "{}") as { accounts?: typeof previous };
      if (Array.isArray(parsed.accounts)) previous = parsed.accounts;
    } catch {
      // unreadable old state: treat every depot as newly failing
    }
    const now = new Date().toISOString();
    const accounts = warnings.map((warning) => {
      const since = previous.find((item) => item.accountId === warning.accountId)?.since;
      return {
        accountId: warning.accountId,
        since: since && Number.isFinite(Date.parse(since)) ? since : now,
        lastAt: now,
        message: warning.message
      };
    });
    this.db.setSetting(key, JSON.stringify({ accounts }));
    return warnings
      .map((warning) => `Depotumsätze für Depot ${dkbDepotLabel(source, warning.accountId)} nicht abrufbar: ${warning.message}`)
      .join("; ");
  }

  private clearDkbContinuation(id: string, alsoClient = false): void {
    this.db.setSetting(`dkb-fints:${id}:continuation`, "");
    this.db.setSetting(`dkb-fints:${id}:continuation-at`, "");
    if (alsoClient) this.db.setSetting(`dkb-fints:${id}:client`, "");
  }

  /**
   * "open": usable approval; "stale": older than the limit (discarded);
   * "none": nothing stored. Legacy state without timestamp is adopted, not dropped.
   */
  private dkbContinuationStatus(id: string): { status: "open"; stored: string } | { status: "stale" | "none" } {
    const stored = this.db.getSetting(`dkb-fints:${id}:continuation`);
    if (!stored) return { status: "none" };
    const raw = this.db.getSetting(`dkb-fints:${id}:continuation-at`);
    if (!raw) {
      this.db.setSetting(`dkb-fints:${id}:continuation-at`, new Date().toISOString());
      return { status: "open", stored };
    }
    const at = Date.parse(raw);
    if (!Number.isFinite(at) || Date.now() - at > DKB_APPROVAL_MAX_AGE_MS) {
      console.warn(`dkb-fints ${id}: veralteter Fortsetzungszustand verworfen`);
      this.clearDkbContinuation(id);
      return { status: "stale" };
    }
    return { status: "open", stored };
  }

  private storeDkbOutcome(id: string, outcome: DkbFintsOutcome): void {
    if (outcome.state === "WAITING_FOR_USER") {
      this.db.setSetting(`dkb-fints:${id}:continuation`, JSON.stringify(outcome.continuation));
      this.db.setSetting(`dkb-fints:${id}:continuation-at`, new Date().toISOString());
    } else if (outcome.clientData) {
      this.db.setSetting(`dkb-fints:${id}:client`, outcome.clientData);
      this.clearDkbContinuation(id);
    }
  }

  async reconcileInternalTransfers(): Promise<SyncResult> {
    return this.withReconcile<SyncResult>(async () => {
      const owners = Array.from(new Set(
        this.config.sources.flatMap((source) => source.owners ?? [])
      ));
      const pairs = findInternalTransferPairs(this.db, owners);
      if (pairs.length === 0) {
        return {
          state: "SUCCESS",
          message: "Keine neuen eindeutigen internen Überträge",
          counts: { transfers: 0, actualTransfers: 0 }
        };
      }
      let actual = 0;
      if (this.config.actual?.enabled) {
        const actualPairs = pairs.filter((pair) =>
          this.config.actual!.accountMap[pair.left.accountId]
          && this.config.actual!.accountMap[pair.right.accountId]
        );
        actual = await this.withActualExclusive(() =>
          linkActualTransfers(this.config.actual!, actualPairs)
        );
      }
      const transfers = markInternalTransfers(this.db, pairs);
      exportAll(this.db, paths.archive);
      return {
        state: "SUCCESS",
        message: `${transfers} eindeutige interne Überträge verknüpft`,
        counts: { transfers, actualTransfers: actual }
      };
    });
  }

  async sync(id: string): Promise<SyncResult> {
    const source = this.getSource(id);
    if (!source) return { state: "ERROR", message: "Unbekannte Quelle" };
    if (!source.enabled) return { state: "DISABLED", message: "Quelle ist deaktiviert" };
    if (this.running.has(id)) return { state: "RUNNING", message: "Abruf läuft bereits" };
    if (source.kind === "dkb-fints") {
      const open = this.dkbContinuationStatus(id);
      if (open.status === "open") {
        // Never start a second dialog while an app approval is open: that would
        // invalidate the pending dialog ID (FinTS 9010). Resume the existing one.
        return this.continueDkbFints(id);
      }
      if (open.status === "stale") {
        // Do not silently open a new dialog (and a new app request) after discarding.
        return {
          state: "ERROR",
          message: "Veraltete DKB-Freigabe verworfen; bitte den Abruf bewusst neu starten"
        };
      }
    }
    this.running.add(id);
    const runId = this.db.beginRun(id);
    try {
      let bundle: ImportBundle;
      let dkbWarnings: DkbTurnoverWarning[] | undefined;
      if (source.kind === "solana") {
        bundle = await fetchSolana(source);
      } else if (source.kind === "dkb-csv") {
        bundle = fetchDkbCsv(source, paths.inbox);
      } else if (source.kind === "enable-banking") {
        bundle = await fetchEnableBanking(
          source,
          this.db.getSetting(`enable-banking:${source.id}:session`)
        );
      } else if (source.kind === "dkb-fints") {
        const outcome = await fetchDkbFints(
          source,
          this.db.getSetting(`dkb-fints:${source.id}:client`),
          this.dkbRunner
        );
        this.storeDkbOutcome(source.id, outcome);
        if (outcome.state === "WAITING_FOR_USER") {
          this.db.finishRun(runId, id, outcome.state, outcome.message);
          return {
            state: outcome.state,
            message: outcome.message,
            challenge: outcome.challenge,
            decoupled: outcome.decoupled
          };
        }
        bundle = outcome.bundle;
        dkbWarnings = outcome.turnoverWarnings;
      } else if (source.kind === "comdirect") {
        const result = preflightInteractiveSource(source);
        this.db.finishRun(runId, id, result.state, result.message);
        return result;
      } else {
        const result: SyncResult = {
          state: "WAITING_FOR_USER",
          message: "Werteingabe oder neues Dokument erforderlich"
        };
        this.db.finishRun(runId, id, result.state, result.message);
        return result;
      }
      const counts = await this.importSourceBundle(source, bundle);
      if (source.kind === "dkb-fints") {
        const clause = this.recordDkbTurnoverWarnings(source, dkbWarnings);
        if (clause) {
          const message = `Depotbestände gespeichert (${counts.holdings ?? 0} neu); ${clause}`;
          this.db.finishRun(runId, id, "SUCCESS", message, counts);
          return { state: "SUCCESS", message, counts };
        }
      }
      const message = `Abruf erfolgreich; ${Object.values(counts).reduce((a, b) => a + b, 0)} neue Datensätze`;
      this.db.finishRun(runId, id, "SUCCESS", message, counts);
      return { state: "SUCCESS", message, counts };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const waiting = requiresUserAction(message);
      const state = waiting ? "WAITING_FOR_USER" : "ERROR";
      if (source.kind === "dkb-fints") {
        console.error(`dkb-fints ${id}: Abruf fehlgeschlagen: ${message}`);
        if (/\b9010\b/.test(message)) this.clearDkbContinuation(id, true);
      }
      this.db.finishRun(runId, id, state, message);
      return { state, message };
    } finally {
      this.running.delete(id);
    }
  }

  async preflightDkbFints(id: string): Promise<SyncResult> {
    const source = this.getSource(id);
    if (!source || source.kind !== "dkb-fints") {
      return { state: "ERROR", message: "DKB-FinTS-Quelle nicht gefunden" };
    }
    return preflightDkbFints(source);
  }

  async continueDkbFints(id: string, tan?: string): Promise<SyncResult> {
    const source = this.getSource(id);
    if (!source || source.kind !== "dkb-fints") {
      return { state: "ERROR", message: "DKB-FinTS-Quelle nicht gefunden" };
    }
    if (!source.enabled) return { state: "DISABLED", message: "Quelle ist deaktiviert" };
    if (this.running.has(id)) return { state: "RUNNING", message: "Abruf läuft bereits" };
    const open = this.dkbContinuationStatus(id);
    if (open.status !== "open") return { state: "ERROR", message: "Keine offene DKB-Freigabe vorhanden" };
    const stored = open.stored;
    if (!tan) {
      const lastContact = Date.parse(this.db.getSetting(`dkb-fints:${id}:continuation-at`) ?? "");
      if (Number.isFinite(lastContact) && Date.now() - lastContact < this.dkbMinPollIntervalMs) {
        // Too early to poll again: keep the stored dialog untouched, no bank call.
        const parsed = JSON.parse(stored) as { decoupled?: unknown };
        return {
          state: "WAITING_FOR_USER",
          message: "DKB-Freigabe erforderlich",
          decoupled: Boolean(parsed.decoupled)
        };
      }
    }
    this.running.add(id);
    const runId = this.db.beginRun(id);
    try {
      const outcome = await continueDkbFints(
        source,
        JSON.parse(stored) as Record<string, unknown>,
        tan,
        this.dkbRunner
      );
      this.storeDkbOutcome(id, outcome);
      if (outcome.state === "WAITING_FOR_USER") {
        this.db.finishRun(runId, id, outcome.state, outcome.message);
        return {
          state: outcome.state,
          message: outcome.message,
          challenge: outcome.challenge,
          decoupled: outcome.decoupled
        };
      }
      const counts = await this.importSourceBundle(source, outcome.bundle);
      const clause = this.recordDkbTurnoverWarnings(source, outcome.turnoverWarnings);
      if (clause) {
        const message = `Depotbestände gespeichert (${counts.holdings ?? 0} neu); ${clause}`;
        this.db.finishRun(runId, id, "SUCCESS", message, counts);
        return { state: "SUCCESS", message, counts };
      }
      const message = `DKB-FinTS-Abruf erfolgreich; ${counts.holdings ?? 0} neue Positionen`;
      this.db.finishRun(runId, id, "SUCCESS", message, counts);
      return { state: "SUCCESS", message, counts };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const waiting = requiresUserAction(message);
      const state = waiting ? "WAITING_FOR_USER" : "ERROR";
      // A failed continue leaves a dead dialog behind; drop it so the next
      // sync starts clean (9010 additionally invalidates the cached client state).
      this.clearDkbContinuation(id, /\b9010\b/.test(message));
      console.error(`dkb-fints ${id}: Fortsetzung fehlgeschlagen, Zustand verworfen: ${message}`);
      this.db.finishRun(runId, id, state, message);
      return { state, message };
    } finally {
      this.running.delete(id);
    }
  }

  async importConfirmedManualSnapshot(
    id: string,
    snapshot: ManualSnapshot
  ): Promise<SyncResult & { snapshotState?: "new" | "equivalent" }> {
    const source = this.getSource(id);
    if (!source || source.kind !== "manual") {
      return { state: "ERROR", message: "Manuelle Quelle nicht gefunden" };
    }
    const workflow = source.settings?.manualWorkflow as { provider?: unknown } | undefined;
    if (workflow?.provider === "sutor") {
      return {
        state: "ERROR",
        message: "Sutor Riester wird ausschließlich über den bestätigten PDF-Import aktualisiert"
      };
    }
    if (this.running.has(id)) {
      return { state: "RUNNING", message: "Für diese Quelle läuft bereits ein Vorgang" };
    }
    this.running.add(id);
    const runId = this.db.beginRun(id);
    try {
      const bundle = manualSnapshotBundle(source, snapshot);
      const snapshotState = this.db.manualSnapshotState(id, bundle);
      if (snapshotState === "conflict") {
        throw new Error(
          "Für dieses Stichtagsdatum existiert bereits ein abweichender Stand"
        );
      }
      const backupName = `finance-before-manual-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`;
      snapshotSqlite(this.db, join(paths.archive, "normalized", "snapshots", backupName));
      let counts: Record<string, number>;
      if (snapshotState === "equivalent") {
        archiveRaw(this.db, paths.archive, id, bundle.raw, bundle.rawMediaType);
        counts = { transactions: 0, balances: 0, holdings: 0, activities: 0 };
      } else {
        counts = importBundle(this.db, paths.archive, id, bundle);
      }
      if (this.config.ghostfolio?.enabled) {
        counts.ghostfolioHoldings = await reconcileGhostfolioHoldings(
          this.config.ghostfolio,
          bundle.holdings ?? [],
          "Reconstructed confirmed pension position adjustment by FinanceSync; not tax cost basis"
        );
      }
      exportAll(this.db, paths.archive);
      const message = snapshotState === "equivalent"
        ? `Stand war bereits vorhanden; Ghostfolio-Abgleich abgeschlossen`
        : `Bestätigter Stand übernommen; ${counts.balances} Gesamtwert und ${counts.holdings} Positionen neu`;
      this.db.finishRun(runId, id, "SUCCESS", message, counts);
      return { state: "SUCCESS", message, counts, snapshotState };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.db.finishRun(runId, id, "ERROR", message);
      return { state: "ERROR", message };
    } finally {
      this.running.delete(id);
    }
  }

  startScheduler(): NodeJS.Timeout {
    const tick = async () => {
      const now = new Date();
      const statusById = new Map(
        this.db.listSources().map((row) => [String(row.id), row])
      );
      for (const source of this.config.sources) {
        if (!source.enabled || this.running.has(source.id)) continue;
        if (shouldScheduleSourceSync(source, statusById.get(source.id), this.db, now, this.config.timezone)) {
          void this.sync(source.id);
        }
      }
      void this.archiveDailyMarketValues();
    };
    void tick();
    return setInterval(() => void tick(), 60_000);
  }

  private async archiveDailyMarketValues(): Promise<void> {
    if (!this.config.ghostfolio?.enabled
      || Object.keys(this.config.ghostfolio.accountMap).length === 0) return;
    const today = marketSnapshotDate(new Date(), this.config.timezone);
    if (this.db.latestAssetMarketSnapshotDate() === today) return;
    if (this.marketArchiveLoading) return this.marketArchiveLoading;
    if (Date.now() - this.marketArchiveLastFailureAt < 15 * 60_000) return;
    const load = async (): Promise<void> => {
      try {
        const snapshot = await readGhostfolioAssets(this.config.ghostfolio!);
        const result = archiveGhostfolioMarketSnapshot(
          this.db,
          snapshot,
          this.config.timezone,
          new Date(),
          Object.keys(this.config.ghostfolio!.accountMap)
        );
        this.db.setSetting("ghostfolio-market-archive:last-success", result.valuationDate);
        this.db.setSetting("ghostfolio-market-archive:last-error", "");
      } catch (error) {
        this.marketArchiveLastFailureAt = Date.now();
        this.db.setSetting(
          "ghostfolio-market-archive:last-error",
          error instanceof Error ? error.message.slice(0, 240) : "Unbekannter Fehler"
        );
      }
    };
    this.marketArchiveLoading = load();
    try {
      await this.marketArchiveLoading;
    } finally {
      this.marketArchiveLoading = undefined;
    }
  }

  async startEnableBanking(id: string): Promise<{ url: string }> {
    const source = this.getSource(id);
    if (!source || source.kind !== "enable-banking") {
      throw new Error("Enable-Banking-Quelle nicht gefunden");
    }
    if (!this.config.publicBaseUrl) throw new Error("publicBaseUrl fehlt");
    const redirectUrl = new URL("/callbacks/enable-banking", this.config.publicBaseUrl);
    const auth = await startAuthorization(source, redirectUrl.toString());
    this.db.setSetting(`enable-banking:${id}:state`, auth.state);
    this.db.setSetting(`enable-banking:${id}:consent-expires`, auth.validUntil);
    return { url: auth.url };
  }

  async completeEnableBanking(code: string, state: string): Promise<string> {
    const matched = this.config.sources.find(
      (item) => item.kind === "enable-banking"
        && this.db.getSetting(`enable-banking:${item.id}:state`) === state
    );
    const id = matched?.id ?? "";
    const source = this.getSource(id);
    if (!source || source.kind !== "enable-banking") {
      throw new Error("Ungültiger OAuth-State");
    }
    const expected = this.db.getSetting(`enable-banking:${id}:state`);
    if (!expected || expected !== state) throw new Error("Ungültiger OAuth-State");
    const completed = await completeAuthorization(source, code);
    this.db.setSetting(`enable-banking:${id}:session`, completed.sessionId);
    this.db.setSetting(`enable-banking:${id}:state`, "");
    return id;
  }
}

const DKB_APPROVAL_MAX_AGE_MS = 15 * 60_000;
// DKB invalidates the paused dialog (FinTS 9010) when the decoupled approval is
// polled every few seconds; 15 s polls are accepted. Faster UI polls are
// answered locally without touching the bank.
const DKB_MIN_POLL_INTERVAL_MS = 15_000;

export function shouldScheduleSourceSync(
  source: SourceConfig,
  row: { last_attempt_at?: unknown; last_success_at?: unknown } | undefined,
  db: Pick<FinanceDatabase, "hasDepotSettlementBookingSince">,
  now = new Date(),
  timezone = "Europe/Berlin"
): boolean {
  if (!source.enabled) return false;
  // Manual PDF/snapshot sources never need background polling runs.
  if (source.kind === "manual") return false;
  const nowMs = now.getTime();
  const lastAttemptMs = row?.last_attempt_at ? Date.parse(String(row.last_attempt_at)) : Number.NaN;
  const hours = source.scheduleHours ?? (source.kind === "solana" ? 6 : 24);
  if (Number.isFinite(lastAttemptMs) && nowMs - lastAttemptMs < hours * 3_600_000) {
    return false;
  }
  if (source.kind === "dkb-fints" && source.settings?.scheduleMode === "settlement-triggered") {
    const lastSuccessRaw = row?.last_success_at ? String(row.last_success_at) : undefined;
    const lastSuccessMs = lastSuccessRaw ? Date.parse(lastSuccessRaw) : Number.NaN;
    const fallbackDays = Number.isFinite(Number(source.settings.fallbackDays))
      ? Math.max(1, Math.min(30, Number(source.settings.fallbackDays)))
      : 6;
    if (!Number.isFinite(lastSuccessMs) || nowMs - lastSuccessMs >= fallbackDays * 86_400_000) {
      return true;
    }
    const localParts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(now);
    const todayIso = `${localParts.find((p) => p.type === "year")?.value}-${localParts.find((p) => p.type === "month")?.value}-${localParts.find((p) => p.type === "day")?.value}`;
    const dayOfMonth = Number(localParts.find((p) => p.type === "day")?.value);
    const daysOfMonth = Array.isArray(source.settings.scheduleDaysOfMonth)
      ? source.settings.scheduleDaysOfMonth.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 31)
      : [];
    if (daysOfMonth.includes(dayOfMonth) && (!lastSuccessRaw || !lastSuccessRaw.startsWith(todayIso))) {
      return true;
    }
    return db.hasDepotSettlementBookingSince(lastSuccessRaw);
  }
  return true;
}

export function requiresUserAction(message: string): boolean {
  // A concrete FinTS bank error is an error, even if its text mentions "Freigabe".
  if (/FinTS[ -](?:Rückgabecode:?\s*)?[^\]]*\b9\d{3}\b/.test(message)) return false;
  return /Secret|Zustimmung|Freigabe|fehlt|(?:^|\W)(?:TAN|SCA)(?:\W|$)/i.test(message);
}
