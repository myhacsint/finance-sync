import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildTransactionFingerprint,
  enforceClassificationGuardrails,
  sanitizeTextForAi,
  shouldAutoApplyAiSuggestion,
  type ClassifiableCategory,
  type ClassifiableTransaction
} from "./codex-transaction-classifier.js";
import { FinanceDatabase } from "./database.js";
import { buildDashboardReview, mergeAiSuggestions } from "./dashboard-review.js";

const categories: ClassifiableCategory[] = [
  { key: "cat-health", name: "Gesundheit & Arzt", group: "Lebenshaltung", isIncome: false },
  { key: "cat-food", name: "Lebensmittel", group: "Lebenshaltung", isIncome: false },
  { key: "cat-shop", name: "Shopping", group: "Freizeit", isIncome: false },
  { key: "cat-salary", name: "Gehalt", group: "Einnahmen", isIncome: true }
];
const catMap = new Map(categories.map((c) => [c.key, c]));

test("sanitizeTextForAi entfernt IBANs, E-Mails und lange Ziffernfolgen", () => {
  const out = sanitizeTextForAi("Überweisung DE89370400440532013000 Ref 1054647555437 test@example.org REWE");
  assert.doesNotMatch(out, /DE893704/);
  assert.doesNotMatch(out, /1054647555437/);
  assert.doesNotMatch(out, /test@example\.org/);
  assert.match(out, /REWE/);
});

test("KI-Guardrails deckeln opake Händler (Amazon, leeres PayPal, Privat) hart auf low", () => {
  const amazonTx: ClassifiableTransaction = {
    lineId: "tx-amz",
    date: "2026-11-20",
    merchant: "Amazon Eu S.A R.L., Niederlassung Deutschland",
    notes: "AMZN Mktp DE",
    amountMinor: 3995,
    direction: "expense"
  };
  const guarded = enforceClassificationGuardrails(
    amazonTx,
    { lineId: "tx-amz", categoryKey: "cat-shop", payeeSuggestion: "Amazon", confidence: 97, reason: "Amazon Einkauf" },
    catMap,
    "gpt-5.6-terra"
  );
  assert.ok(guarded.confidence <= 55);
  assert.equal(guarded.confidenceLevel, "low");
  assert.equal(shouldAutoApplyAiSuggestion(guarded, amazonTx, { enabled: true, autoApplyMinConfidence: 90 }), false);
});

test("PayPal mit extrahiertem Händler erreicht hohe Konfidenz und Auto-Apply-Freigabe", () => {
  const ppTx: ClassifiableTransaction = {
    lineId: "tx-pp-apo",
    date: "2026-11-21",
    merchant: "Paypal Europe S.A.R.L. Et Cie S.C.A",
    notes: "1054647555437/PP.6867.PP/. wir leben - Apotheken, Ihr Einkauf bei wir leben - Apotheken",
    amountMinor: 2450,
    direction: "expense"
  };
  const record = enforceClassificationGuardrails(
    ppTx,
    { lineId: "tx-pp-apo", categoryKey: "cat-health", payeeSuggestion: "wir leben - Apotheken", confidence: 95, reason: "Eindeutige Apotheke im PayPal-Memo" },
    catMap,
    "gpt-5.6-terra"
  );
  assert.equal(record.confidence, 95);
  assert.equal(record.confidenceLevel, "high");
  assert.equal(record.payeeSuggestion, "wir leben - Apotheken");
  assert.equal(shouldAutoApplyAiSuggestion(record, ppTx, { enabled: true, autoApplyMinConfidence: 90, autoApplyMaxAmountMinor: 50_000 }), true);
  // Amount over max limit must NOT auto-apply
  assert.equal(shouldAutoApplyAiSuggestion(record, { ...ppTx, amountMinor: 99_900 }, { enabled: true, autoApplyMinConfidence: 90, autoApplyMaxAmountMinor: 50_000 }), false);
});

test("KI-Guardrails verwerfen falsche Buchungsrichtung und unbekannte Kategorien", () => {
  const expTx: ClassifiableTransaction = {
    lineId: "tx-dir",
    date: "2026-11-22",
    merchant: "REWE Markt",
    notes: "",
    amountMinor: 4200,
    direction: "expense"
  };
  const mismatch = enforceClassificationGuardrails(
    expTx,
    { lineId: "tx-dir", categoryKey: "cat-salary", payeeSuggestion: null, confidence: 98, reason: "Test" },
    catMap,
    "gpt-5.6-terra"
  );
  assert.equal(mismatch.categoryKey, null);
  assert.equal(mismatch.confidence, 0);
  assert.equal(mismatch.confidenceLevel, "low");
});

test("DB v3 speichert KI-Vorschläge und mergeAiSuggestions respektiert historische High-Regeln", () => {
  const dir = mkdtempSync(join(tmpdir(), "finance-ai-db-"));
  try {
    const db = new FinanceDatabase(join(dir, "finance.sqlite"));
    const tx1: ClassifiableTransaction = {
      lineId: "line-1",
      date: "2026-11-10",
      merchant: "Universitätsklinikum Heidelberg",
      notes: "Rechnung",
      amountMinor: 12000,
      direction: "expense"
    };
    const rec = enforceClassificationGuardrails(
      tx1,
      { lineId: "line-1", categoryKey: "cat-health", payeeSuggestion: "Uniklinik Heidelberg", confidence: 86, reason: "Klinikrechnung" },
      catMap,
      "gpt-5.6-terra"
    );
    db.saveTransactionAiSuggestion(rec);
    const loaded = db.getTransactionAiSuggestion("line-1");
    assert.ok(loaded);
    assert.equal(loaded.fingerprint, buildTransactionFingerprint(tx1));
    assert.equal(loaded.confidenceLevel, "medium");

    const merged = mergeAiSuggestions(
      [
        {
          id: "line-1",
          date: "2026-11-10",
          merchantKey: "merchant-1",
          merchant: "Universitätsklinikum Heidelberg",
          notes: "Rechnung",
          accountKey: "acc-1",
          accountLabel: "DKB Giro",
          categoryKey: "uncategorized",
          categoryLabel: "Ohne Kategorie",
          categorized: false,
          amountMinor: 12000,
          direction: "expense"
        }
      ],
      db.listTransactionAiSuggestions({ statuses: ["pending"] })
    );
    const review = buildDashboardReview({
      generatedAt: "2026-12-01T20:00:00Z",
      uncategorized: merged,
      recurringOpen: 0,
      optimizationsOpen: 0,
      categories: categories.map((c) => ({ ...c, id: c.key }))
    });
    assert.equal(review.counts.aiSuggested, 1);
    assert.equal(review.uncategorized[0].suggestion?.source, "ai");
    assert.equal(review.uncategorized[0].suggestion?.confidenceScore, 86);

    assert.equal(db.markTransactionAiSuggestionStatus("line-1", "accepted"), true);
    assert.equal(db.getTransactionAiSuggestion("line-1")?.status, "accepted");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
