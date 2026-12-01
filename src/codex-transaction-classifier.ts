import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { extractPaypalMerchant, isOpaquePaymentIntermediary } from "./paypal-memo.js";
import type { ReviewAiConfig, TransactionAiSuggestionRecord } from "./types.js";

export interface ClassifiableTransaction {
  lineId: string;
  date: string;
  merchant: string;
  displayMerchant?: string;
  notes: string;
  amountMinor: number;
  direction: "expense" | "income";
  accountLabel?: string;
  amazonMatch?: {
    orderId: string;
    summary: string;
    items: string[];
    ambiguous: boolean;
  };
}

export interface ClassifiableCategory {
  key: string;
  name: string;
  group: string;
  isIncome: boolean;
}

export interface RawAiClassification {
  lineId: string;
  categoryKey: string | null;
  payeeSuggestion: string | null;
  confidence: number;
  reason: string;
}

export interface CodexClassifierOptions {
  primaryModel?: string;
  fallbackModel?: string;
  reasoningEffort?: string;
  timeoutMs?: number;
  batchSize?: number;
}

export function sanitizeTextForAi(raw: string | undefined | null, maxLen = 160): string {
  const value = String(raw ?? "")
    .replace(/\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]){10,30}\b/gi, "[IBAN]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[EMAIL]")
    .replace(/\b\d{6,}\b/g, "••••")
    .replace(/\s+/g, " ")
    .trim();
  return value.slice(0, maxLen);
}

export function buildTransactionFingerprint(tx: ClassifiableTransaction): string {
  const payload = JSON.stringify([
    tx.merchant.trim().toLocaleLowerCase("de-DE"),
    (tx.displayMerchant ?? "").trim().toLocaleLowerCase("de-DE"),
    tx.notes.trim().slice(0, 180).toLocaleLowerCase("de-DE"),
    tx.amountMinor,
    tx.direction,
    tx.amazonMatch && !tx.amazonMatch.ambiguous ? tx.amazonMatch.summary.trim().toLocaleLowerCase("de-DE") : ""
  ]);
  return createHash("sha256").update(payload).digest("hex").slice(0, 24);
}

export function effectiveTransactionMerchant(tx: ClassifiableTransaction): string {
  if (tx.amazonMatch && !tx.amazonMatch.ambiguous && tx.amazonMatch.summary.trim()) {
    return tx.amazonMatch.summary.trim();
  }
  const paypal = extractPaypalMerchant(tx.merchant, tx.notes)
    ?? extractPaypalMerchant(tx.displayMerchant, tx.notes);
  if (paypal) return paypal;
  return tx.displayMerchant?.trim() || tx.merchant.trim();
}

export function enforceClassificationGuardrails(
  tx: ClassifiableTransaction,
  raw: RawAiClassification,
  categoriesByKey: Map<string, ClassifiableCategory>,
  model: string,
  now = new Date()
): TransactionAiSuggestionRecord {
  const fingerprint = buildTransactionFingerprint(tx);
  const timestamp = now.toISOString();
  const effectiveMerchant = effectiveTransactionMerchant(tx);
  const opaque = isOpaquePaymentIntermediary(effectiveMerchant);

  let categoryKey = raw.categoryKey ? String(raw.categoryKey).trim() : null;
  let category = categoryKey ? categoriesByKey.get(categoryKey) : undefined;
  let confidence = Number.isFinite(raw.confidence)
    ? Math.max(0, Math.min(100, Math.round(raw.confidence)))
    : 0;
  let reason = sanitizeTextForAi(raw.reason, 220) || "Keine eindeutige Zuordnung möglich.";

  if (!category) {
    categoryKey = null;
    confidence = 0;
  } else {
    const wantsIncome = tx.direction === "income";
    if (Boolean(category.isIncome) !== wantsIncome) {
      categoryKey = null;
      category = undefined;
      confidence = 0;
      reason = "Kategorie passt nicht zur Buchungsrichtung (Einnahme/Ausgabe).";
    }
  }

  if (opaque) {
    confidence = Math.min(confidence, 55);
    if (categoryKey && !/manuell|unklar|amazon|paypal|privat/i.test(reason)) {
      reason = `${reason} (Opaker Händler — manuelle Prüfung erforderlich.)`.slice(0, 220);
    }
  }

  const confidenceLevel: "high" | "medium" | "low" =
    !categoryKey || confidence < 65 ? "low"
      : confidence >= 90 ? "high"
      : "medium";

  const extractedPaypal = extractPaypalMerchant(tx.merchant, tx.notes)
    ?? extractPaypalMerchant(tx.displayMerchant, tx.notes);
  const payeeCandidate = extractedPaypal
    ?? (raw.payeeSuggestion ? sanitizeTextForAi(raw.payeeSuggestion, 80) : null);
  const payeeSuggestion = payeeCandidate && !isOpaquePaymentIntermediary(payeeCandidate)
    ? payeeCandidate
    : null;

  return {
    lineId: tx.lineId,
    fingerprint,
    categoryKey: category ? category.key : null,
    categoryLabel: category ? category.name : null,
    payeeSuggestion,
    confidence,
    confidenceLevel,
    reason,
    model,
    status: "pending",
    analyzedAt: timestamp,
    autoAppliedAt: null,
    updatedAt: timestamp
  };
}

export function shouldAutoApplyAiSuggestion(
  record: TransactionAiSuggestionRecord,
  tx: ClassifiableTransaction,
  config?: ReviewAiConfig
): boolean {
  if (!config?.enabled) return false;
  if (record.status !== "pending") return false;
  if (!record.categoryKey) return false;
  const minConfidence = config.autoApplyMinConfidence ?? 90;
  const maxAmountMinor = config.autoApplyMaxAmountMinor ?? 50_000;
  if (record.confidence < minConfidence) return false;
  if (record.confidenceLevel !== "high") return false;
  if (Math.abs(tx.amountMinor) > maxAmountMinor) return false;
  const effective = effectiveTransactionMerchant(tx);
  if (isOpaquePaymentIntermediary(effective)) return false;
  return true;
}

function classifierSchema(lineIds: string[]): object {
  return {
    type: "object",
    additionalProperties: false,
    required: ["classifications"],
    properties: {
      classifications: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["lineId", "categoryKey", "payeeSuggestion", "confidence", "reason"],
          properties: {
            lineId: { type: "string", enum: lineIds },
            categoryKey: { type: ["string", "null"] },
            payeeSuggestion: { type: ["string", "null"] },
            confidence: { type: "integer", minimum: 0, maximum: 100 },
            reason: { type: "string", minLength: 3, maxLength: 220 }
          }
        }
      }
    }
  };
}

function buildClassifierPrompt(
  items: ClassifiableTransaction[],
  categories: ClassifiableCategory[]
): string {
  const categoryLines = categories.map((c) =>
    `- ${c.key} | ${c.group} > ${c.name} (${c.isIncome ? "Einnahme" : "Ausgabe"})`
  );
  const txLines = items.map((tx) => {
    const eur = (tx.amountMinor / 100).toFixed(2);
    const extracted = effectiveTransactionMerchant(tx);
    return JSON.stringify({
      lineId: tx.lineId,
      date: tx.date,
      direction: tx.direction,
      amountEur: eur,
      merchant: sanitizeTextForAi(tx.merchant, 80),
      extractedMerchant: sanitizeTextForAi(extracted, 80),
      notes: sanitizeTextForAi(tx.notes, 140),
      ...(tx.amazonMatch && !tx.amazonMatch.ambiguous
        ? { amazonOrderItems: tx.amazonMatch.items.slice(0, 6).map((item) => sanitizeTextForAi(item, 96)) }
        : {})
    });
  });

  return [
    "Du bist ein konservativer deutscher Finanzbuchhaltungs-Klassifizierer.",
    "Ordne jede unklare Buchung GENAU EINER passenden categoryKey aus der folgenden Liste zu — oder null, wenn der Zweck nicht belastbar erkennbar ist.",
    "",
    "STRENGE REGELN:",
    "1. Verwende ausschließlich existierende categoryKey-Werte und beachte direction (Ausgabe vs. Einnahme).",
    "2. Konfidenz-Skala (0..100):",
    "   - 90..100 (HOCH — automatische Zuordnung möglich): Nur wenn Händler/Zweck völlig eindeutig ist (z. B. REWE/ALDI/Bäckerei -> Lebensmittel, Apotheke/Zahnarzt/Uniklinik/Labor -> Gesundheit, Deutsche Bahn/Tankstelle -> Mobilität, OpenAI/Grok/Spotify -> Software/Abos).",
    "   - 65..89 (MITTEL — Nutzer-Validierung): Plausible Kategorie, aber kleine Restunsicherheit (z. B. Drogerie, Hotel, Fachverlag, neue Online-Shops).",
    "   - 0..64 (NIEDRIG — unklar): Wenn der Zweck mehrdeutig oder nicht sichtbar ist (z. B. Amazon OHNE amazonOrderItems, PayPal ohne Händlernamen, Private Gegenpartei, Bargeldabhebung). Sind hingegen konkrete amazonOrderItems vorhanden, klassifiziere anhand der gekauften Artikel!",
    "3. payeeSuggestion: Optional ein kurzer, sauberer Händlername (max. 60 Zeichen), falls aus dem PayPal-Memo/Verwendungszweck klar erkennbar; sonst null.",
    "4. reason: Knapp auf Deutsch (1 kurzer Satz, max. 140 Zeichen), warum diese Kategorie/Konfidenz gewählt wurde.",
    "5. Gib für JEDE übergebene lineId genau einen Eintrag zurück.",
    "",
    "VERFÜGBARE KATEGORIEN:",
    ...categoryLines,
    "",
    "BUCHUNGEN:",
    ...txLines
  ].join("\n");
}

async function execCodexBatch(
  prompt: string,
  schema: object,
  model: string,
  reasoningEffort: string,
  timeoutMs: number
): Promise<{ classifications: RawAiClassification[] }> {
  const dir = await mkdtemp(join(tmpdir(), "finance-tx-ai-"));
  const schemaPath = join(dir, "schema.json");
  const outputPath = join(dir, "output.json");
  await writeFile(schemaPath, JSON.stringify(schema), { mode: 0o600 });
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("codex", [
        "-a", "never",
        "exec", "-m", model,
        "-c", `model_reasoning_effort="${reasoningEffort}"`,
        "--sandbox", "read-only",
        "--skip-git-repo-check",
        "--ephemeral",
        "--output-schema", schemaPath,
        "--output-last-message", outputPath,
        "-"
      ], { stdio: ["pipe", "ignore", "pipe"] });
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
      child.stderr.on("data", (chunk) => { stderr += String(chunk).slice(0, 4_000); });
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`Codex ${model} fehlgeschlagen (${code ?? "Signal"}): ${stderr.trim()}`));
      });
      child.stdin.end(prompt);
    });
    const parsed = JSON.parse(await readFile(outputPath, "utf8")) as {
      classifications?: RawAiClassification[];
    };
    if (!Array.isArray(parsed.classifications)) {
      throw new Error("Codex-Antwort enthält kein classifications-Array");
    }
    return { classifications: parsed.classifications };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function classifyTransactionsWithCodex(
  items: ClassifiableTransaction[],
  categories: ClassifiableCategory[],
  options: CodexClassifierOptions = {}
): Promise<TransactionAiSuggestionRecord[]> {
  if (items.length === 0) return [];
  const primaryModel = options.primaryModel ?? process.env.INVESTMENT_MODEL ?? "gpt-5.6-terra";
  const fallbackModel = options.fallbackModel ?? process.env.INVESTMENT_FALLBACK_MODEL ?? "gpt-5.6-sol";
  const reasoningEffort = options.reasoningEffort ?? process.env.INVESTMENT_REASONING_EFFORT ?? "medium";
  const timeoutMs = options.timeoutMs ?? 6 * 60_000;
  const batchSize = Math.max(1, Math.min(35, options.batchSize ?? 20));
  const categoriesByKey = new Map(categories.map((c) => [c.key, c]));
  const results: TransactionAiSuggestionRecord[] = [];

  for (let offset = 0; offset < items.length; offset += batchSize) {
    const batch = items.slice(offset, offset + batchSize);
    const prompt = buildClassifierPrompt(batch, categories);
    const schema = classifierSchema(batch.map((b) => b.lineId));
    let usedModel = primaryModel;
    let rawBatch: { classifications: RawAiClassification[] };
    try {
      rawBatch = await execCodexBatch(prompt, schema, primaryModel, reasoningEffort, timeoutMs);
    } catch (error) {
      if (fallbackModel === primaryModel) throw error;
      usedModel = fallbackModel;
      rawBatch = await execCodexBatch(prompt, schema, fallbackModel, reasoningEffort, timeoutMs);
    }
    const rawById = new Map(rawBatch.classifications.map((c) => [c.lineId, c]));
    for (const tx of batch) {
      const raw = rawById.get(tx.lineId) ?? {
        lineId: tx.lineId,
        categoryKey: null,
        payeeSuggestion: null,
        confidence: 0,
        reason: "Keine Klassifizierung vom Modell erhalten."
      };
      results.push(enforceClassificationGuardrails(tx, raw, categoriesByKey, usedModel));
    }
  }
  return results;
}
