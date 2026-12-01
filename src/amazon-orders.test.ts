import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  matchAmazonOrdersToSpendingLines,
  parseAmazonOrderEmail,
  parseAmazonOrdersCsv,
  parseAmazonOrdersJson
} from "./amazon-orders.js";
import {
  buildTransactionFingerprint,
  enforceClassificationGuardrails,
  shouldAutoApplyAiSuggestion,
  type ClassifiableCategory,
  type ClassifiableTransaction
} from "./codex-transaction-classifier.js";
import { FinanceDatabase } from "./database.js";
import type { SpendingLine } from "./dashboard-spending.js";

test("parseAmazonOrdersCsv verarbeitet DSGVO-Export inkl. Teillieferungen und stornierte Zeilen", () => {
  const csv = [
    "Website,Order ID,Order Date,Ship Date,Currency,Total Owed,Product Name,Order Status",
    "Amazon.de,304-1111111-2222222,2026-11-10T09:15:00Z,2026-11-11T10:00:00Z,EUR,19.95,Testartikel Alpha,Closed",
    "Amazon.de,304-1111111-2222222,2026-11-10T09:15:00Z,2026-11-13T10:00:00Z,EUR,25.00,Testartikel Beta,Closed",
    "Amazon.de,304-9999999-8888888,2026-11-12T10:00:00Z,,EUR,12.00,Storniertes Produkt,Cancelled"
  ].join("\n");

  const records = parseAmazonOrdersCsv(csv, { sourceRef: "orders.csv" });
  assert.equal(records.length, 3);
  const full = records.find((r) => r.amountMinor === 4495);
  assert.ok(full);
  assert.equal(full.orderId, "304-1111111-2222222");
  assert.equal(full.items.length, 2);
  assert.ok(records.some((r) => r.amountMinor === 1995 && r.orderDate === "2026-11-11"));
  assert.ok(records.some((r) => r.amountMinor === 2500 && r.orderDate === "2026-11-13"));
});

test("parseAmazonOrdersJson liest sowohl amazon-orders-Format als auch generische Arrays", () => {
  const json = JSON.stringify([
    {
      order_number: "305-2222222-3333333",
      order_placed_date: "2026-11-18",
      grand_total: "39,95",
      items: [{ title: "Testprodukt Eins" }]
    }
  ]);
  const records = parseAmazonOrdersJson(json);
  assert.equal(records.length, 1);
  assert.equal(records[0].orderId, "305-2222222-3333333");
  assert.equal(records[0].amountMinor, 3995);
  assert.equal(records[0].summary, "Testprodukt Eins");
});

test("parseAmazonOrderEmail extrahiert Bestellnummer, Betrag und Artikel deterministisch", () => {
  const parsed = parseAmazonOrderEmail({
    messageId: "msg-1",
    sender: "auto-confirm@amazon.de",
    subject: 'Bestellung 306-4444444-5555555 bestätigt',
    receivedAt: "2026-11-22T12:00:00Z",
    text: [
      "Bestellt am: 22.11.2026",
      "Bestellnummer: 306-4444444-5555555",
      "1 x Werkstatt-Bit-Set 32-teilig",
      "Gesamtbetrag: EUR 29,90"
    ].join("\n")
  });
  assert.ok(parsed);
  assert.equal(parsed.orderId, "306-4444444-5555555");
  assert.equal(parsed.amountMinor, 2990);
  assert.equal(parsed.orderDate, "2026-11-22");
  assert.equal(parsed.summary, "Werkstatt-Bit-Set 32-teilig");
  assert.equal(parsed.source, "email");
});

test("Matcher verknüpft Amazon-Buchungen und schaltet eindeutige Treffer für KI-Konfidenz frei", () => {
  const orders = parseAmazonOrdersJson(JSON.stringify([
    { orderId: "307-1234567-1234567", orderDate: "2026-11-15", amountMinor: 4990, items: ["Werkzeugkoffer Profi"] },
    { orderId: "307-7654321-1111111", orderDate: "2026-11-15", amountMinor: 1500, items: ["Artikel A"] },
    { orderId: "307-7654321-2222222", orderDate: "2026-11-16", amountMinor: 1500, items: ["Artikel B"] }
  ]));

  const lines: SpendingLine[] = [
    {
      id: "l-unique",
      date: "2026-11-17",
      merchantKey: "m-amz",
      merchant: "Amazon Eu S.A R.L.",
      notes: "AMZN Mktp DE",
      accountKey: "acc-1",
      accountLabel: "DKB Giro",
      categoryKey: "uncategorized",
      categoryLabel: "Ohne Kategorie",
      categorized: false,
      amountMinor: 4990,
      direction: "expense"
    },
    {
      id: "l-ambig",
      date: "2026-11-17",
      merchantKey: "m-amz",
      merchant: "Amazon Payments Europe",
      notes: "AMZN",
      accountKey: "acc-1",
      accountLabel: "DKB Giro",
      categoryKey: "uncategorized",
      categoryLabel: "Ohne Kategorie",
      categorized: false,
      amountMinor: 1500,
      direction: "expense"
    }
  ];

  const matched = matchAmazonOrdersToSpendingLines(lines, orders);
  assert.equal(matched[0].amazonMatch?.orderId, "307-1234567-1234567");
  assert.equal(matched[0].amazonMatch?.ambiguous, false);
  assert.equal(matched[1].amazonMatch?.ambiguous, true);

  const cats = new Map<string, ClassifiableCategory>([
    ["cat-home", { key: "cat-home", name: "Haus & Werkzeug", group: "Wohnen", isIncome: false }]
  ]);
  const txUnique: ClassifiableTransaction = {
    lineId: "l-unique",
    date: "2026-11-17",
    merchant: "Amazon Eu S.A R.L.",
    notes: "AMZN Mktp DE",
    amountMinor: 4990,
    direction: "expense",
    amazonMatch: matched[0].amazonMatch
  };
  const txBefore = { ...txUnique, amazonMatch: undefined };
  assert.notEqual(buildTransactionFingerprint(txBefore), buildTransactionFingerprint(txUnique));

  const aiHigh = enforceClassificationGuardrails(
    txUnique,
    { lineId: "l-unique", categoryKey: "cat-home", payeeSuggestion: null, confidence: 93, reason: "Werkzeugkoffer erkannt" },
    cats,
    "gpt-5.6-terra"
  );
  assert.equal(aiHigh.confidenceLevel, "high");
  assert.equal(shouldAutoApplyAiSuggestion(aiHigh, txUnique, { enabled: true, autoApplyMinConfidence: 90 }), true);

  // Ambiguous match remains safely capped at low
  const txAmbig: ClassifiableTransaction = {
    lineId: "l-ambig",
    date: "2026-11-17",
    merchant: "Amazon Payments Europe",
    notes: "AMZN",
    amountMinor: 1500,
    direction: "expense",
    amazonMatch: matched[1].amazonMatch
  };
  const aiAmbig = enforceClassificationGuardrails(
    txAmbig,
    { lineId: "l-ambig", categoryKey: "cat-home", payeeSuggestion: null, confidence: 95, reason: "Test" },
    cats,
    "gpt-5.6-terra"
  );
  assert.equal(aiAmbig.confidenceLevel, "low");
  assert.equal(shouldAutoApplyAiSuggestion(aiAmbig, txAmbig, { enabled: true, autoApplyMinConfidence: 90 }), false);
});

test("DB v4 speichert Amazon-Bestellungen idempotent inkl. sourceRef-Prüfung", () => {
  const dir = mkdtempSync(join(tmpdir(), "finance-amz-db-"));
  try {
    const db = new FinanceDatabase(join(dir, "finance.sqlite"));
    const orders = parseAmazonOrdersJson(
      JSON.stringify([{ orderId: "308-1111111-2222222", orderDate: "2026-11-25", amountMinor: 1999, items: ["USB-C Kabel"] }]),
      { sourceRef: "mail-msg-42" }
    );
    const first = db.upsertAmazonOrders(orders);
    assert.equal(first.inserted, 1);
    assert.equal(first.updated, 0);
    assert.equal(db.hasAmazonOrderSourceRef("mail-msg-42"), true);
    const second = db.upsertAmazonOrders(orders);
    assert.equal(second.inserted, 0);
    assert.equal(second.updated, 1);
    assert.equal(db.countAmazonOrders(), 1);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("amazonOrderId vor Maskierung matcht auch Teilabbuchungen exakt und erkennt items/description-Spalten", () => {
  const csv = [
    "order id,items,date,total",
    '305-4311699-5733937,"Testartikel Eins; Testartikel Zwei",2026-11-23,29.27'
  ].join("\n");
  const orders = parseAmazonOrdersCsv(csv);
  assert.equal(orders.length, 1);
  assert.deepEqual(orders[0].items, ["Testartikel Eins", "Testartikel Zwei"]);

  const splitLine: SpendingLine = {
    id: "l-split",
    date: "2026-11-25",
    merchantKey: "m-amz",
    merchant: "Amazon Payments Europe",
    notes: "305-••••-•••• AMZN Mktp DE",
    amazonOrderId: "305-4311699-5733937",
    accountKey: "acc-1",
    accountLabel: "DKB Giro",
    categoryKey: "uncategorized",
    categoryLabel: "Ohne Kategorie",
    categorized: false,
    amountMinor: 2299,
    direction: "expense"
  };
  const matched = matchAmazonOrdersToSpendingLines([splitLine], orders);
  assert.equal(matched[0].amazonMatch?.matchKind, "order-id");
  assert.equal(matched[0].amazonMatch?.ambiguous, false);
  assert.equal(matched[0].amazonMatch?.summary, "Testartikel Eins + Testartikel Zwei");
});
