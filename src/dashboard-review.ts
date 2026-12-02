import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RecurringExpenseDecision, TransactionAiSuggestionRecord } from "./types.js";
import type { SpendingLine } from "./dashboard-spending.js";
import { isCrossIntermediaryAlias } from "./paypal-memo.js";

export const REVIEW_TAXONOMY: RecurringExpenseDecision[] = [
  "GRUNDBEDARF",
  "GESTALTBAR",
  "VERMEIDBAR",
  "UNKLAR",
  "KEIN_KANDIDAT"
];

export interface ReviewCategory {
  key: string;
  id: string;
  name: string;
  group: string;
  isIncome: boolean;
}

export interface MerchantAlias {
  fromKey: string;
  toLabel: string;
}

export interface DashboardReview {
  generatedAt: string;
  taxonomy: RecurringExpenseDecision[];
  window: {
    months: number;
    startDate: string;
    endDate: string;
    currentMonth?: string;
    currentStartDate?: string;
    currentEndDate?: string;
  };
  counts: {
    uncategorized: number;
    uncategorizedExpenses: number;
    uncategorizedIncome: number;
    suggestedHigh?: number;
    aiSuggested?: number;
    aiAutoAppliedRecent?: number;
    recurringOpen: number;
    optimizationsOpen: number;
    open: number;
  };
  uncategorized: SpendingLine[];
  uncategorizedExpenses: SpendingLine[];
  uncategorizedIncome: SpendingLine[];
  categories: ReviewCategory[];
}

export interface DashboardReviewInput {
  generatedAt: string;
  uncategorized: SpendingLine[];
  recurringOpen: number;
  optimizationsOpen: number;
  categories: ReviewCategory[];
  taxonomy?: RecurringExpenseDecision[];
  window?: {
    months: number;
    startDate: string;
    endDate: string;
    currentMonth?: string;
    currentStartDate?: string;
    currentEndDate?: string;
  };
}

export function parseSpendingLineId(lineId: string): { parentId: string; transactionId: string } {
  const trimmed = String(lineId ?? "").trim();
  if (!trimmed) throw new Error("Buchung fehlt");
  const separator = trimmed.indexOf(":");
  if (separator <= 0 || separator === trimmed.length - 1) {
    return { parentId: trimmed, transactionId: trimmed };
  }
  return {
    parentId: trimmed.slice(0, separator),
    transactionId: trimmed.slice(separator + 1)
  };
}

export function resolveReviewCategory(
  catalog: Array<Pick<ReviewCategory, "key" | "id">>,
  categoryKey?: string
): Pick<ReviewCategory, "key" | "id"> | undefined {
  const key = String(categoryKey ?? "").trim();
  if (!key) return undefined;
  const match = catalog.find((item) => item.key === key);
  if (!match) throw new Error("Kategorie nicht gefunden");
  return match;
}

export function applyMerchantAliases(
  lines: SpendingLine[],
  aliases: MerchantAlias[]
): SpendingLine[] {
  const map = new Map(aliases.map((alias) => [alias.fromKey, alias.toLabel]));
  return lines.map((item) => {
    const toLabel = map.get(item.merchantKey);
    if (!toLabel) return item;
    if (isCrossIntermediaryAlias(item.displayMerchant || item.merchant, toLabel)) {
      return item;
    }
    return { ...item, merchant: toLabel };
  });
}

export function mergeAiSuggestions(
  lines: SpendingLine[],
  aiRecords: TransactionAiSuggestionRecord[]
): SpendingLine[] {
  if (aiRecords.length === 0) return lines;
  const byLine = new Map(aiRecords.map((rec) => [rec.lineId, rec]));
  return lines.map((line) => {
    const ai = byLine.get(line.id);
    if (!ai) return line;
    const aiReview = {
      categoryKey: ai.categoryKey,
      categoryLabel: ai.categoryLabel,
      payeeSuggestion: ai.payeeSuggestion,
      confidence: ai.confidence,
      confidenceLevel: ai.confidenceLevel,
      reason: ai.reason,
      model: ai.model,
      status: ai.status,
      analyzedAt: ai.analyzedAt
    };
    const keepExisting = line.suggestion && line.suggestion.confidence === "high" && line.suggestion.source !== "ai";
    const nextSuggestedPayee = line.suggestedPayee || ai.payeeSuggestion || undefined;
    if (keepExisting || !ai.categoryKey || !ai.categoryLabel) {
      return { ...line, suggestedPayee: nextSuggestedPayee, aiReview };
    }
    return {
      ...line,
      suggestedPayee: nextSuggestedPayee,
      aiReview,
      suggestion: {
        categoryKey: ai.categoryKey,
        categoryLabel: ai.categoryLabel,
        confidence: ai.confidenceLevel,
        confidenceScore: ai.confidence,
        matchCount: 1,
        totalCount: 1,
        source: "ai",
        reason: ai.reason,
        model: ai.model
      }
    };
  });
}

export function buildDashboardReview(input: DashboardReviewInput & { aiAutoAppliedRecent?: number }): DashboardReview {
  const taxonomy = input.taxonomy ?? REVIEW_TAXONOMY;
  const uncategorized = input.uncategorized.filter((item) => !item.categorized);
  const uncategorizedExpenses = uncategorized.filter((item) => item.direction !== "income");
  const uncategorizedIncome = uncategorized.filter((item) => item.direction === "income");
  const suggestedHigh = uncategorized.filter((item) => item.suggestion?.confidence === "high").length;
  const aiSuggested = uncategorized.filter((item) => item.suggestion?.source === "ai" && item.suggestion.confidence !== "low").length;
  return {
    generatedAt: input.generatedAt,
    taxonomy,
    window: input.window ?? { months: 1, startDate: "", endDate: "" },
    counts: {
      uncategorized: uncategorized.length,
      uncategorizedExpenses: uncategorizedExpenses.length,
      uncategorizedIncome: uncategorizedIncome.length,
      suggestedHigh,
      aiSuggested,
      aiAutoAppliedRecent: input.aiAutoAppliedRecent ?? 0,
      recurringOpen: input.recurringOpen,
      optimizationsOpen: input.optimizationsOpen,
      open: uncategorized.length + input.recurringOpen + input.optimizationsOpen
    },
    uncategorized,
    uncategorizedExpenses,
    uncategorizedIncome,
    categories: input.categories
  };
}

export interface ActualReviewApi {
  init(options: { dataDir: string; serverURL: string; password: string }): Promise<unknown>;
  downloadBudget(id: string): Promise<void>;
  getPayees(): Promise<Array<{ id: string; name: string }>>;
  createPayee(payee: { name: string }): Promise<string>;
  updateTransaction(id: string, fields: { category?: string | null; payee?: string }): Promise<unknown>;
  batchBudgetUpdates?(callback: () => Promise<void>): Promise<void>;
  sync(): Promise<unknown>;
  shutdown(): Promise<void>;
}

async function syncWithRetry(api: Pick<ActualReviewApi, "sync">): Promise<void> {
  try {
    await api.sync();
  } catch (error) {
    const message = error instanceof Error ? `${error.message} ${String((error as { reason?: unknown }).reason ?? "")}` : String(error);
    if (!/network-failure|fetch failed|other side closed|socket|econnreset/i.test(message)) {
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    await api.sync();
  }
}

export async function updateActualReviewTransaction(options: {
  lineId: string;
  categoryId?: string | null;
  payeeName?: string;
  serverURL: string;
  budgetId: string;
  password: string;
  dataDir?: string;
  loadApi: () => Promise<ActualReviewApi>;
}): Promise<{ transactionId: string; payeeId: string | null }> {
  const { transactionId } = parseSpendingLineId(options.lineId);
  const payeeName = options.payeeName?.trim().slice(0, 80) || "";
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "finance-review-actual-"));
  const ownedDir = !options.dataDir;
  const api = await options.loadApi();
  let initialized = false;
  try {
    await api.init({
      dataDir,
      serverURL: options.serverURL,
      password: options.password
    });
    initialized = true;
    await api.downloadBudget(options.budgetId);
    let payeeId: string | null = null;
    if (payeeName) {
      const existing = (await api.getPayees())
        .find((payee) => payee.name.localeCompare(payeeName, "de", { sensitivity: "accent" }) === 0);
      payeeId = existing?.id ?? await api.createPayee({ name: payeeName });
    }
    await api.updateTransaction(transactionId, {
      ...(options.categoryId !== undefined ? { category: options.categoryId } : {}),
      ...(payeeId ? { payee: payeeId } : {})
    });
    await syncWithRetry(api);
    return { transactionId, payeeId };
  } finally {
    if (initialized) await api.shutdown().catch(() => undefined);
    if (ownedDir) rmSync(dataDir, { recursive: true, force: true });
  }
}

export async function updateActualReviewTransactionsBatch(options: {
  items: Array<{
    lineId: string;
    categoryId?: string | null;
    payeeName?: string;
  }>;
  serverURL: string;
  budgetId: string;
  password: string;
  dataDir?: string;
  loadApi: () => Promise<ActualReviewApi>;
}): Promise<{ updated: number }> {
  if (options.items.length === 0) return { updated: 0 };
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "finance-review-batch-actual-"));
  const ownedDir = !options.dataDir;
  const api = await options.loadApi();
  let initialized = false;
  try {
    await api.init({
      dataDir,
      serverURL: options.serverURL,
      password: options.password
    });
    initialized = true;
    await api.downloadBudget(options.budgetId);
    const payees = await api.getPayees();
    const resolvePayeeId = async (rawName?: string): Promise<string | null> => {
      const name = rawName?.trim().slice(0, 80) || "";
      if (!name) return null;
      const existing = payees.find(
        (payee) => payee.name.localeCompare(name, "de", { sensitivity: "accent" }) === 0
      );
      if (existing) return existing.id;
      const createdId = await api.createPayee({ name });
      payees.push({ id: createdId, name });
      return createdId;
    };
    let updated = 0;
    const applyAll = async () => {
      for (const item of options.items) {
        const { transactionId } = parseSpendingLineId(item.lineId);
        const payeeId = await resolvePayeeId(item.payeeName);
        if (item.categoryId === undefined && !payeeId) continue;
        await api.updateTransaction(transactionId, {
          ...(item.categoryId !== undefined ? { category: item.categoryId } : {}),
          ...(payeeId ? { payee: payeeId } : {})
        });
        updated += 1;
      }
    };
    if (typeof api.batchBudgetUpdates === "function") {
      await api.batchBudgetUpdates(applyAll);
    } else {
      await applyAll();
    }
    if (updated > 0) await syncWithRetry(api);
    return { updated };
  } finally {
    if (initialized) await api.shutdown().catch(() => undefined);
    if (ownedDir) rmSync(dataDir, { recursive: true, force: true });
  }
}
