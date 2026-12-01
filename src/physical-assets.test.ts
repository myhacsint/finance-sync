import test from "node:test";
import assert from "node:assert/strict";
import { fetchLiveGoldSpotEur, livePhysicalAssetValuation } from "./physical-assets.js";
import type { PhysicalAssetConfig } from "./types.js";

const goldBar: PhysicalAssetConfig = {
  id: "gold-100g",
  label: "Goldbarren 100 g",
  kind: "gold",
  weightGrams: 100,
  fineness: 999.9,
  valuations: [{
    date: "2026-08-22",
    amountMinor: 1_245_000,
    basis: "Händler-Ankaufspreis",
    source: "GOLD.DE",
    estimated: true
  }]
};

test("livePhysicalAssetValuation berechnet Feingewicht × Live-Goldkurs und fällt ohne Quote sauber zurück", () => {
  const live = livePhysicalAssetValuation(goldBar, {
    eurPerFineGram: 130,
    xauUsdPerOunce: 4450,
    eurUsd: 1.1,
    capturedAt: "2026-12-01T10:00:00Z",
    source: "Ghostfolio XAU/EUR (GC=F)"
  });
  assert.equal(live?.amountMinor, 1_299_870);
  assert.equal(live?.basis, "Live-Goldkurs (XAU/EUR)");

  const fallback = livePhysicalAssetValuation(goldBar, undefined);
  assert.equal(fallback?.amountMinor, 1_245_000);
});

test("fetchLiveGoldSpotEur liest GC=F und EURUSD=X über Yahoo-Fallback", async () => {
  const fakeFetch = (async (input: string | URL) => {
    const url = String(input);
    const price = url.includes("GC%3DF") ? 3110.34768 : 1.0;
    return new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: price } }] } }), { status: 200 });
  }) as unknown as typeof fetch;

  const quote = await fetchLiveGoldSpotEur(undefined, { fetcher: fakeFetch, now: new Date("2026-12-01T12:00:00Z") });
  assert.ok(quote);
  assert.equal(Math.round(quote.eurPerFineGram), 100);
  assert.equal(quote.source, "Yahoo Finance XAU/EUR");
});
