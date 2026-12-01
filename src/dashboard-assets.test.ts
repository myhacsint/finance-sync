import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FinanceDatabase } from "./database.js";
import type { AppConfig } from "./types.js";
import { buildDashboardAssets, readGhostfolioAssets } from "./dashboard-assets.js";

const config: AppConfig = {
  port: 8080,
  timezone: "Europe/Berlin",
  sources: [
    { id: "dkb-giro", kind: "enable-banking", enabled: true },
    { id: "comdirect-giro", kind: "enable-banking", enabled: true },
    { id: "dkb-depots", kind: "dkb-fints", enabled: true },
    { id: "solana", kind: "solana", enabled: true },
    { id: "sutor-riester", kind: "manual", enabled: true }
  ],
  ghostfolio: {
    enabled: true,
    serverUrl: "http://ghostfolio:3333",
    accountMap: {
      "depot-private": "gf-depot-private",
      "wallet": "gf-wallet",
      "riester": "gf-riester"
    }
  }
};

function database(): FinanceDatabase {
  const db = new FinanceDatabase(join(mkdtempSync(join(tmpdir(), "assets-db-")), "finance.sqlite"));
  for (const source of config.sources) {
    db.registerSource(source.id, source.kind, source.enabled);
    const run = db.beginRun(source.id);
    db.finishRun(run, source.id, source.kind === "manual" ? "WAITING_FOR_USER" : "SUCCESS", "ok");
  }
  db.importBalances([
    { sourceId: "dkb-giro", accountId: "cash-shared", capturedAt: "2026-08-11T08:00:00Z", amountMinor: 1_200_000n, currency: "EUR", owner: "Person A, Person B", rawHash: "cash-one" },
    { sourceId: "comdirect-giro", accountId: "cash-private", capturedAt: "2026-08-11T08:05:00Z", amountMinor: 600_000n, currency: "EUR", owner: "Person A", rawHash: "cash-two" },
    { sourceId: "dkb-depots", accountId: "depot-private", capturedAt: "2026-08-10T08:10:00Z", amountMinor: 3_400_000n, currency: "EUR", owner: "Person A", rawHash: "depot" },
    { sourceId: "solana", accountId: "wallet", capturedAt: "2026-08-11T08:15:00Z", amountMinor: 100n, currency: "LAMPORT", owner: "Person A", rawHash: "solana" },
    { sourceId: "sutor-riester", accountId: "riester", capturedAt: "2026-07-17T22:00:00Z", amountMinor: 7_200_000n, currency: "EUR", owner: "Person A", rawHash: "sutor" }
  ]);
  return db;
}

test("Vermögen wird ohne Kontonummern aus letzten Beständen und Ghostfolio aufgebaut", () => {
  const result = buildDashboardAssets(database(), config, {
    status: "fulfilled",
    value: {
      capturedAt: "2026-08-11T08:30:00Z",
      valuesByAccount: {
        "depot-private": 3_500_000,
        wallet: 1_400_000,
        riester: 7_300_000
      },
      holdingsByAccount: {
        "depot-private": [{
          label: "SAP SE",
          symbol: "SAP.DE",
          quantity: 100,
          marketPriceMinor: 35_000,
          valueMinor: 3_500_000,
          investmentMinor: 3_400_000,
          netPerformanceMinor: 100_000,
          netPerformancePercent: 2.94,
          grossPerformanceMinor: 120_000,
          dividendMinor: 20_000,
          currency: "EUR"
        }]
      }
    }
  }, new Date("2026-08-11T09:00:00Z"));
  assert.equal(result.state, "current");
  assert.equal(result.totalMinor, 14_000_000);
  assert.deepEqual(result.areas.map((area) => [area.key, area.amountMinor]), [
    ["cash", 1_800_000],
    ["depots", 3_500_000],
    ["pensions", 7_300_000],
    ["crypto", 1_400_000]
  ]);
  assert.deepEqual(result.positions.map((position) => position.label), [
    "comdirect Giro privat",
    "DKB Giro gemeinschaftlich",
    "DKB Depot privat",
    "Riester",
    "Solana & Staking"
  ]);
  assert.equal(result.positions.some((position) => /cash-shared|depot-private|wallet/.test(position.key)), false);
  assert.equal(result.summary.confirmed, 1);
  const depot = result.positions.find((position) => position.area === "depots");
  assert.equal(depot?.investmentMinor, 3_400_000);
  assert.equal(depot?.netPerformanceMinor, 100_000);
  assert.equal(depot?.netPerformancePercent, 100_000 / 3_400_000 * 100);
  assert.equal(depot?.grossPerformanceMinor, 120_000);
  assert.equal(depot?.dividendMinor, 20_000);
  const pension = result.positions.find((position) => position.area === "pensions");
  assert.equal(pension?.amountMinor, 7_300_000);
  assert.equal(pension?.basis, "Ghostfolio-Marktwert");
  assert.equal(pension?.capturedAt, "2026-08-11T08:30:00Z");
  assert.equal(pension?.confirmedAmountMinor, 7_200_000);
  assert.equal(pension?.confirmedAt, "2026-07-17T22:00:00Z");
  assert.equal(pension?.status, "current");
});

test("fehlende Ghostfolio-Werte lassen Liquidität sichtbar und Gesamtwert offen", () => {
  const result = buildDashboardAssets(database(), config, {
    status: "rejected",
    reason: new Error("offline")
  }, new Date("2026-08-11T09:00:00Z"));
  assert.equal(result.state, "partial");
  assert.equal(result.totalMinor, null);
  assert.equal(result.areas.find((area) => area.key === "cash")?.amountMinor, 1_800_000);
  assert.equal(result.areas.find((area) => area.key === "depots")?.amountMinor, null);
  assert.match(result.warnings.join(" "), /Gesamtwert/);
});

test("Ghostfolio-Konten werden auf FinanceSync-Konten abgebildet", async () => {
  const requests: string[] = [];
  const snapshot = await readGhostfolioAssets(config.ghostfolio!, {
    securityToken: "security-token",
    fetcher: async (input) => {
      const url = String(input);
      requests.push(url);
      return url.endsWith("/auth/anonymous")
        ? new Response(JSON.stringify({ authToken: "bearer" }), { status: 200 })
        : new Response(JSON.stringify({
            createdAt: "2026-08-11T08:30:00Z",
            accounts: {
              "gf-depot-private": { valueInBaseCurrency: 35000.129 },
              "gf-wallet": { valueInBaseCurrency: 14000 },
              "gf-riester": { valueInBaseCurrency: 73000 }
            }
          }), { status: 200 });
    }
  });
  assert.deepEqual(requests.map((url) => new URL(url).pathname), [
    "/api/v1/auth/anonymous",
    "/api/v1/portfolio/details"
  ]);
  assert.equal(snapshot.valuesByAccount["depot-private"], 3_500_013);
});

test("Ghostfolio-Einzelpositionen werden nur für angeforderte Depots geladen", async () => {
  const requests: string[] = [];
  const snapshot = await readGhostfolioAssets(config.ghostfolio!, {
    securityToken: "security-token",
    holdingAccountIds: ["depot-private"],
    fetcher: async (input) => {
      const url = new URL(String(input));
      requests.push(url.pathname + url.search);
      if (url.pathname.endsWith("/auth/anonymous")) {
        return new Response(JSON.stringify({ authToken: "bearer" }), { status: 200 });
      }
      if (url.searchParams.has("accounts")) {
        return new Response(JSON.stringify({
          holdings: {
            sap: {
              quantity: 34,
              marketPrice: 187.64,
              valueInBaseCurrency: 6379.76,
              investment: 5888.56,
              netPerformance: 368.84,
              netPerformancePercent: 0.06264,
              grossPerformance: 388.84,
              dividend: 35,
              assetProfile: { name: "SAP SE", symbol: "SAP.DE", currency: "EUR" }
            }
          }
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        createdAt: "2026-08-11T08:30:00Z",
        accounts: { "gf-depot-private": { valueInBaseCurrency: 6379.76 } }
      }), { status: 200 });
    }
  });
  assert.deepEqual(requests, [
    "/api/v1/auth/anonymous",
    "/api/v1/portfolio/details",
    "/api/v1/portfolio/details?accounts=gf-depot-private"
  ]);
  assert.deepEqual(snapshot.holdingsByAccount?.["depot-private"], [{
    label: "SAP SE",
    symbol: "SAP.DE",
    quantity: 34,
    marketPriceMinor: 18_764,
    valueMinor: 637_976,
    investmentMinor: 588_856,
    netPerformanceMinor: 36_884,
    netPerformancePercent: 36_884 / 588_856 * 100,
    grossPerformanceMinor: 38_884,
    dividendMinor: 3_500,
    currency: "EUR"
  }]);
});

test("physisches Gold wird separat und ohne Ghostfolio-Doppelzählung ausgewiesen", () => {
  const goldConfig: AppConfig = {
    ...config,
    physicalAssets: [{
      id: "gold-100g",
      label: "Goldbarren 100 g",
      kind: "gold",
      weightGrams: 100,
      fineness: 999.9,
      acquiredYear: 2015,
      acquisitionCostMinor: 350_000,
      acquisitionCostEstimated: true,
      valuations: [{
        date: "2026-08-22",
        amountMinor: 1_245_000,
        basis: "Händler-Ankaufspreis",
        source: "GOLD.DE Ankaufspreisvergleich",
        estimated: true
      }]
    }]
  };
  const result = buildDashboardAssets(database(), goldConfig, {
    status: "fulfilled",
    value: {
      capturedAt: "2026-08-22T08:30:00Z",
      valuesByAccount: {
        "depot-private": 3_500_000,
        wallet: 1_400_000,
        riester: 7_300_000
      }
    }
  }, new Date("2026-08-22T09:00:00Z"));
  assert.equal(result.totalMinor, 15_245_000);
  assert.deepEqual(result.areas.at(-1), {
    key: "precious-metals",
    label: "Edelmetalle",
    amountMinor: 1_245_000,
    percent: 8.17,
    positions: 1,
    status: "confirmed"
  });
  const gold = result.positions.find((position) => position.area === "precious-metals");
  assert.equal(gold?.basis, "Ankaufwert [SCHÄTZUNG]");
  assert.equal(gold?.acquisitionCostMinor, 350_000);
  assert.equal(gold?.valuationSource, "GOLD.DE Ankaufspreisvergleich");
  assert.match(gold?.detail ?? "", /100 g.*999,9/);
});

test("Vorsorge-Positionen schreiben Sparplan-Einzahlungen nach dem bestätigten Stichtag automatisch fort und nutzen Live-Gold", () => {
  const db = new FinanceDatabase(join(mkdtempSync(join(tmpdir(), "assets-pension-rollover-")), "finance.sqlite"));
  db.registerSource("sutor-riester", "manual", true);
  db.registerSource("dkb-giro", "enable-banking", true);
  db.importBalances([{
    sourceId: "sutor-riester",
    accountId: "sutor-riester-erik",
    capturedAt: "2026-07-27T23:59:59+02:00",
    amountMinor: 5_000_000n,
    currency: "EUR",
    rawHash: "r1"
  }]);
  db.importTransactions([
    {
      sourceId: "dkb-giro",
      sourceTransactionId: "tx-before",
      accountId: "giro-1",
      bookedAt: "2026-07-01",
      amountMinor: -11_042n,
      currency: "EUR",
      payee: "HAARDT,ERIK",
      memo: "SUTORBANK RAISIN-PENSION RIESTER",
      rawHash: "t1"
    },
    {
      sourceId: "dkb-giro",
      sourceTransactionId: "tx-after-1",
      accountId: "giro-1",
      bookedAt: "2026-08-03",
      amountMinor: -11_042n,
      currency: "EUR",
      payee: "HAARDT,ERIK",
      memo: "SUTORBANK RAISIN-PENSION RIESTER",
      rawHash: "t2"
    },
    {
      sourceId: "dkb-giro",
      sourceTransactionId: "tx-after-2",
      accountId: "giro-1",
      bookedAt: "2026-09-01",
      amountMinor: -11_042n,
      currency: "EUR",
      payee: "HAARDT,ERIK",
      memo: "SUTORBANK RAISIN-PENSION RIESTER",
      rawHash: "t3"
    }
  ]);
  const cfg: AppConfig = {
    port: 8080,
    timezone: "Europe/Berlin",
    sources: [{ id: "sutor-riester", kind: "manual", enabled: true }],
    physicalAssets: [{
      id: "gold-100g",
      label: "Goldbarren 100 g",
      kind: "gold",
      weightGrams: 100,
      fineness: 999.9,
      valuations: [{ date: "2026-08-22", amountMinor: 1_245_000, basis: "Ankauf", source: "GOLD.DE", estimated: true }]
    }]
  };
  const result = buildDashboardAssets(
    db,
    cfg,
    { status: "fulfilled", value: { capturedAt: "2026-12-01T10:00:00Z", valuesByAccount: { "sutor-riester-erik": 5_100_000 } } },
    new Date("2026-12-01T12:00:00Z"),
    {
      liveGoldSpot: {
        eurPerFineGram: 130,
        xauUsdPerOunce: 4450,
        eurUsd: 1.1,
        capturedAt: "2026-12-01T11:00:00Z",
        source: "Ghostfolio XAU/EUR (GC=F)"
      }
    }
  );
  const riester = result.positions.find((p) => p.area === "pensions");
  // 5_100_000 + 2 * 11_042 = 5_122_084 (July 1 payment excluded!)
  assert.equal(riester?.amountMinor, 5_122_084);
  assert.equal(riester?.interimContributionsCount, 2);
  assert.match(riester?.detail ?? "", /Sparplan-Einzahlungen \(2×\)/);

  const gold = result.positions.find((p) => p.area === "precious-metals");
  assert.equal(gold?.amountMinor, 1_299_870);
  assert.equal(gold?.basis, "Live-Goldkurs [SCHÄTZUNG]");
  assert.equal(gold?.status, "current");
});
