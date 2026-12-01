import { pathToFileURL } from "node:url";
import { loadConfig, paths, readSecret } from "./config.js";
import { FinanceDatabase } from "./database.js";
import {
  buildTransactionFingerprint,
  classifyTransactionsWithCodex,
  shouldAutoApplyAiSuggestion,
  type ClassifiableCategory,
  type ClassifiableTransaction
} from "./codex-transaction-classifier.js";
import { readActualSpendingRange, reviewWindowSelection } from "./dashboard-spending.js";
import { updateActualReviewTransactionsBatch } from "./dashboard-review.js";
import { matchAmazonOrdersToSpendingLines } from "./amazon-orders.js";

export interface ReviewAiWorkerOptions {
  months?: number;
  dryRun?: boolean;
  force?: boolean;
  includeSuggested?: boolean;
  autoApply?: boolean;
  hubUrl?: string;
  model?: string;
  fallbackModel?: string;
  reasoningEffort?: string;
  limit?: number;
}

export interface ReviewAiWorkerSummary {
  inspected: number;
  skippedExisting: number;
  skippedHistoryHigh: number;
  analyzed: number;
  highConfidence: number;
  mediumConfidence: number;
  lowConfidence: number;
  autoApplied: number;
  dryRun: boolean;
}

interface ReviewFetchResult {
  uncategorized: Array<ClassifiableTransaction & {
    suggestion?: { confidence?: string; source?: string };
  }>;
  categories: ClassifiableCategory[];
}

async function fetchReviewFromHub(
  hubUrl: string,
  token: string,
  months: number
): Promise<ReviewFetchResult> {
  const url = `${hubUrl.replace(/\/$/, "")}/api/dashboard/review?months=${months}&refresh=1`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) throw new Error(`FinanceSync Review-Abruf fehlgeschlagen (HTTP ${res.status})`);
  const data = await res.json() as {
    uncategorized?: Array<{
      id: string;
      date: string;
      merchant: string;
      displayMerchant?: string;
      notes?: string;
      amountMinor: number;
      direction?: "expense" | "income";
      accountLabel?: string;
      suggestion?: { confidence?: string; source?: string };
      amazonMatch?: { orderId: string; summary: string; items: string[]; ambiguous: boolean };
    }>;
    categories?: ClassifiableCategory[];
  };
  return {
    uncategorized: (data.uncategorized ?? []).map((item) => ({
      lineId: item.id,
      date: item.date,
      merchant: item.merchant,
      displayMerchant: item.displayMerchant,
      notes: item.notes ?? "",
      amountMinor: item.amountMinor,
      direction: item.direction === "income" ? "income" : "expense",
      accountLabel: item.accountLabel,
      suggestion: item.suggestion,
      amazonMatch: item.amazonMatch
    })),
    categories: data.categories ?? []
  };
}

async function applyBatchViaHub(
  hubUrl: string,
  token: string,
  items: Array<{ lineId: string; categoryKey: string; payeeName?: string }>
): Promise<number> {
  const url = `${hubUrl.replace(/\/$/, "")}/api/dashboard/review/transactions/batch`;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ items })
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`FinanceSync Auto-Apply fehlgeschlagen (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  const data = await res.json() as { batchApplied?: number };
  return Number(data.batchApplied ?? items.length);
}

export async function runReviewAiWorker(
  options: ReviewAiWorkerOptions = {}
): Promise<ReviewAiWorkerSummary> {
  const config = loadConfig();
  const months = Math.max(1, Math.min(36, options.months ?? Number(process.env.REVIEW_AI_MONTHS ?? 24)));
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const includeSuggested = Boolean(options.includeSuggested);
  const limit = Math.max(1, Math.min(500, options.limit ?? Number(process.env.REVIEW_AI_LIMIT ?? 200)));
  const hubUrl = options.hubUrl ?? process.env.FINANCE_HUB_URL ?? "http://FinanceSync:8080";
  const adminToken = readSecret("admin-token");

  const db = new FinanceDatabase(`${paths.data}/finance.sqlite`);
  try {
    let reviewData: ReviewFetchResult;
    let viaHub = false;
    if (adminToken) {
      try {
        reviewData = await fetchReviewFromHub(hubUrl, adminToken, months);
        viaHub = true;
      } catch {
        reviewData = await fetchDirectFromActual(config, months, db);
      }
    } else {
      reviewData = await fetchDirectFromActual(config, months, db);
    }

    const pending: ClassifiableTransaction[] = [];
    let skippedExisting = 0;
    let skippedHistoryHigh = 0;

    for (const tx of reviewData.uncategorized) {
      if (
        !includeSuggested
        && tx.suggestion?.confidence === "high"
        && tx.suggestion?.source !== "ai"
      ) {
        skippedHistoryHigh += 1;
        continue;
      }
      const fp = buildTransactionFingerprint(tx);
      const existing = db.getTransactionAiSuggestion(tx.lineId);
      if (!force && existing && existing.fingerprint === fp) {
        skippedExisting += 1;
        continue;
      }
      pending.push(tx);
      if (pending.length >= limit) break;
    }

    const classified = await classifyTransactionsWithCodex(pending, reviewData.categories, {
      primaryModel: options.model ?? config.reviewAi?.model ?? process.env.INVESTMENT_MODEL,
      fallbackModel: options.fallbackModel ?? config.reviewAi?.fallbackModel ?? process.env.INVESTMENT_FALLBACK_MODEL,
      reasoningEffort: options.reasoningEffort ?? config.reviewAi?.reasoningEffort ?? process.env.INVESTMENT_REASONING_EFFORT ?? "medium"
    });

    const txById = new Map(pending.map((tx) => [tx.lineId, tx]));
    let highConfidence = 0;
    let mediumConfidence = 0;
    let lowConfidence = 0;

    const autoApplyPolicy = {
      ...config.reviewAi,
      enabled: options.autoApply ?? Boolean(config.reviewAi?.enabled)
    };
    const autoCandidates: Array<{ lineId: string; categoryKey: string; payeeName?: string }> = [];

    for (const record of classified) {
      db.saveTransactionAiSuggestion(record);
      if (record.confidenceLevel === "high") highConfidence += 1;
      else if (record.confidenceLevel === "medium") mediumConfidence += 1;
      else lowConfidence += 1;

      const tx = txById.get(record.lineId);
      if (!dryRun && tx && shouldAutoApplyAiSuggestion(record, tx, autoApplyPolicy) && record.categoryKey) {
        autoCandidates.push({
          lineId: record.lineId,
          categoryKey: record.categoryKey,
          payeeName: record.payeeSuggestion ?? undefined
        });
      }
    }

    let autoApplied = 0;
    if (!dryRun && autoCandidates.length > 0) {
      const nowIso = new Date().toISOString();
      if (viaHub && adminToken) {
        autoApplied = await applyBatchViaHub(hubUrl, adminToken, autoCandidates);
      } else if (config.actual?.enabled) {
        const password = readSecret("actual-password");
        if (!password) throw new Error("Actual-Passwort für Auto-Apply fehlt");
        const catalogMap = new Map(reviewData.categories.map((c) => [c.key, c]));
        const batchRes = await updateActualReviewTransactionsBatch({
          items: autoCandidates.map((item) => ({
            lineId: item.lineId,
            categoryId: catalogMap.get(item.categoryKey)?.key,
            payeeName: item.payeeName
          })),
          serverURL: config.actual.serverUrl,
          budgetId: config.actual.budgetId,
          password,
          loadApi: async () => await import("@actual-app/api") as never
        });
        autoApplied = batchRes.updated;
      }
      for (const item of autoCandidates) {
        db.markTransactionAiSuggestionStatus(item.lineId, "auto_applied", nowIso);
      }
    }

    return {
      inspected: reviewData.uncategorized.length,
      skippedExisting,
      skippedHistoryHigh,
      analyzed: classified.length,
      highConfidence,
      mediumConfidence,
      lowConfidence,
      autoApplied,
      dryRun
    };
  } finally {
    db.close();
  }
}

async function fetchDirectFromActual(
  config: ReturnType<typeof loadConfig>,
  months: number,
  db: FinanceDatabase
): Promise<ReviewFetchResult> {
  if (!config.actual?.enabled) throw new Error("Actual ist deaktiviert");
  const window = reviewWindowSelection(new Date(), config.timezone, months);
  const range = await readActualSpendingRange(
    config.actual,
    window.startDate,
    window.currentEndDate,
    new Date(),
    { mode: "review" }
  );
  const matched = matchAmazonOrdersToSpendingLines(
    range.lines.filter((l) => !l.categorized),
    db.listAmazonOrders({ limit: 2500 })
  );
  return {
    uncategorized: matched.map((item) => ({
      lineId: item.id,
      date: item.date,
      merchant: item.merchant,
      displayMerchant: item.displayMerchant,
      notes: item.notes,
      amountMinor: item.amountMinor,
      direction: item.direction === "income" ? "income" : "expense",
      accountLabel: item.accountLabel,
      suggestion: item.suggestion,
      amazonMatch: item.amazonMatch
    })),
    categories: range.catalog.map(({ key, name, group, isIncome }) => ({
      key, name, group, isIncome
    }))
  };
}

function parseCliArgs(argv: string[]): ReviewAiWorkerOptions {
  const opts: ReviewAiWorkerOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--force") opts.force = true;
    else if (arg === "--include-suggested") opts.includeSuggested = true;
    else if (arg === "--auto-apply") opts.autoApply = true;
    else if (arg === "--no-auto-apply") opts.autoApply = false;
    else if (arg === "--months" && argv[i + 1]) { opts.months = Number(argv[++i]); }
    else if (arg === "--limit" && argv[i + 1]) { opts.limit = Number(argv[++i]); }
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runReviewAiWorker(parseCliArgs(process.argv.slice(2)))
    .then((summary) => {
      console.log(JSON.stringify({ ok: true, ...summary }));
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
