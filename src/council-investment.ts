import { createHash } from "node:crypto";
import { normalizeNewsletterInstrument, resolveNewsletterInstrument } from "./newsletter-instruments.js";
import type { NewsletterAnalysis } from "./types.js";

type NewsletterPrice = {
  symbol: string;
  name: string;
  priceMinor: number;
  currency: string;
  capturedAt?: string;
  source?: string;
};

export interface ZoneProximitySignal {
  kind: "in-entry" | "near-entry" | "in-target" | "near-target" | "near-invalidation";
  distancePercent: number;
  label: string;
}

function parseZoneBounds(text: string | null | undefined): [number, number] | null {
  if (!text) return null;
  const cleaned = String(text)
    .replace(/±\s*\d+(?:[.,]\d+)?\s*%/g, "")
    .replace(/\b\d+(?:[.,]\d+)?\s*%/g, "");
  const matches = [...cleaned.matchAll(/\b(\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)?)\b/g)];
  const values: number[] = [];
  for (const m of matches) {
    let raw = m[1];
    // German thousands separator (e.g. 1.250 or 10.500,50) vs decimal comma (42,63)
    if (/\.\d{3}(?:\D|$)/.test(raw) && !raw.includes(",")) {
      raw = raw.replace(/\./g, "");
    } else if (raw.includes(".") && raw.includes(",")) {
      raw = raw.replace(/\./g, "").replace(",", ".");
    } else if (raw.includes(",")) {
      raw = raw.replace(",", ".");
    }
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0 && n < 10_000_000) values.push(n);
  }
  if (values.length === 0) return null;
  if (values.length === 1) return [values[0], values[0]];
  const low = Math.min(values[0], values[1]);
  const high = Math.max(values[0], values[1]);
  // Guard against wildly unrelated numbers like "Zone 1 bei 105" where "1" was matched first
  if (high > low * 5 && low <= 10) return [high, high];
  return [low, high];
}

export function evaluateZoneProximity(
  priceMinor: number | null | undefined,
  entryZone: string | null | undefined,
  targetZone: string | null | undefined,
  invalidation: string | null | undefined
): ZoneProximitySignal | null {
  if (!Number.isFinite(priceMinor) || !priceMinor || priceMinor <= 0) return null;
  const current = priceMinor / 100;
  const check = (
    zone: string | null | undefined,
    inKind: ZoneProximitySignal["kind"],
    nearKind: ZoneProximitySignal["kind"],
    name: string
  ): ZoneProximitySignal | null => {
    const bounds = parseZoneBounds(zone);
    if (!bounds) return null;
    const [low, high] = bounds;
    if (current >= low && current <= high) {
      return { kind: inKind, distancePercent: 0, label: `In ${name}` };
    }
    const nearest = current < low ? low : high;
    const dist = Math.round(Math.abs(current - nearest) / nearest * 1000) / 10;
    if (dist <= 5) {
      const dir = current < low ? "unter" : "über";
      return { kind: nearKind, distancePercent: dist, label: `${dist.toFixed(1).replace(".", ",")} % ${dir} ${name}` };
    }
    return null;
  };
  return check(entryZone, "in-entry", "near-entry", "Einstiegszone")
    ?? check(targetZone, "in-target", "near-target", "Zielzone")
    ?? check(invalidation, "near-invalidation", "near-invalidation", "Invalidierung");
}

export function buildCouncilInvestmentSnapshot(input: {
  generatedAt: string;
  state: "empty" | "ready";
  items: NewsletterAnalysis[];
  prices: NewsletterPrice[];
}) {
  const analyses = input.items.map((item) => ({
    source: item.source ?? "Newsletter",
    subject: item.subject,
    receivedAt: item.receivedAt,
    analyzedAt: item.analyzedAt,
    reviewState: item.state,
    summary: item.summary,
    theses: item.theses,
    uncertainties: item.uncertainties
  }));
  const prices = input.prices.map((price) => ({
    instrumentKey: price.symbol,
    name: price.name,
    priceMinor: price.priceMinor,
    currency: price.currency,
    capturedAt: price.capturedAt ?? null,
    source: price.source ?? "Ghostfolio"
  }));
  const pricesByKey = new Map(prices.flatMap((price) => [
    [normalizeNewsletterInstrument(price.instrumentKey), price] as const,
    [normalizeNewsletterInstrument(price.name), price] as const
  ]));
  const groups = new Map<string, {
    instrumentKey: string;
    instrument: string;
    ticker: string | null;
    assetClass: string;
    sources: Set<string>;
    analyses: typeof analyses;
    theses: NewsletterAnalysis["theses"];
    entries: Array<{ analysis: (typeof analyses)[number]; thesis: NewsletterAnalysis["theses"][number] }>;
  }>();
  const tickerByInstrumentName = new Map<string, string>();
  for (const analysis of analyses) for (const thesis of analysis.theses) {
    const resolved = resolveNewsletterInstrument(thesis.instrument, thesis.ticker);
    if (resolved.ticker) tickerByInstrumentName.set(normalizeNewsletterInstrument(thesis.instrument), resolved.ticker);
  }
  for (const analysis of analyses) for (const thesis of analysis.theses) {
    const resolved = resolveNewsletterInstrument(thesis.instrument, thesis.ticker);
    const ticker = resolved.ticker ?? tickerByInstrumentName.get(normalizeNewsletterInstrument(thesis.instrument)) ?? null;
    const instrumentKey = String(ticker || thesis.instrument).trim().toLocaleUpperCase("de-DE");
    const group = groups.get(instrumentKey) ?? {
      instrumentKey,
      instrument: thesis.instrument,
      ticker,
      assetClass: thesis.assetClass,
      sources: new Set<string>(),
      analyses: [],
      theses: [],
      entries: []
    };
    group.sources.add(analysis.source);
    group.analyses.push(analysis);
    group.theses.push(thesis);
    group.entries.push({ analysis, thesis });
    groups.set(instrumentKey, group);
  }
  const instrumentGroups = [...groups.values()].map((group) => {
    const entries = [...group.entries].sort((a, b) => b.analysis.receivedAt.localeCompare(a.analysis.receivedAt));
    const groupAnalyses = [...new Map(group.analyses.map((analysis) => [`${analysis.source}:${analysis.receivedAt}:${analysis.subject}`, analysis])).values()]
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
    const latestAnalysis = groupAnalyses[0];
    const latestThesis = entries[0]?.thesis;
    const price = pricesByKey.get(normalizeNewsletterInstrument(group.ticker))
      ?? pricesByKey.get(normalizeNewsletterInstrument(group.instrument))
      ?? null;
    const generatedMs = Date.parse(input.generatedAt);
    const latestMs = Date.parse(String(latestAnalysis?.receivedAt ?? ""));
    const stale = Number.isFinite(generatedMs) && Number.isFinite(latestMs)
      ? (generatedMs - latestMs) > 14 * 86_400_000
      : false;
    const priceSignal = evaluateZoneProximity(
      price?.priceMinor,
      latestThesis?.entryZone,
      latestThesis?.targetZone,
      latestThesis?.invalidation
    );
    return {
      instrumentKey: group.instrumentKey,
      instrument: group.instrument,
      ticker: group.ticker,
      assetClass: group.assetClass,
      sources: [...group.sources].sort(),
      supportedBy: groupAnalyses.length,
      latestAt: latestAnalysis?.receivedAt ?? null,
      stale,
      priceSignal,
      reviewState: groupAnalyses.every((item) => item.reviewState === "REVIEWED")
        ? "REVIEWED"
        : groupAnalyses.every((item) => item.reviewState === "DISMISSED") ? "DISMISSED" : "UNREVIEWED",
      synthesis: latestAnalysis?.summary ?? "",
      stance: latestThesis?.stance ?? null,
      horizon: latestThesis?.horizon ?? null,
      currentPrice: price,
      targetZone: latestThesis?.targetZone ?? null,
      entryZone: latestThesis?.entryZone ?? null,
      invalidation: latestThesis?.invalidation ?? null,
      catalysts: [...new Set(group.theses.flatMap((thesis) => thesis.catalysts))],
      risks: [...new Set(group.theses.flatMap((thesis) => thesis.risks))],
      uncertainties: [...new Set(groupAnalyses.flatMap((analysis) => analysis.uncertainties))],
      evidence: entries.flatMap(({ analysis, thesis }) => thesis.evidence.map((text) => ({
        source: analysis.source,
        subject: analysis.subject,
        receivedAt: analysis.receivedAt,
        text
      }))),
      analyses: groupAnalyses,
      theses: group.theses
    };
  }).sort((a, b) => String(b.latestAt).localeCompare(String(a.latestAt)));
  const content = { instrumentGroups, analyses, prices };
  const snapshotId = createHash("sha256").update(JSON.stringify(content)).digest("hex").slice(0, 24);
  return {
    schemaVersion: "1.0",
    snapshotId,
    generatedAt: input.generatedAt,
    state: input.state,
    scope: "newsletter-investment-cockpit",
    notice: "KI-extrahierte Newsletterdaten. Keine Anlageberatung und keine automatische Handelsfreigabe.",
    counts: {
      analyses: analyses.length,
      theses: analyses.reduce((sum, item) => sum + item.theses.length, 0),
      prices: prices.length,
      activeSignals: instrumentGroups.filter((group) => !group.stale && Boolean(group.priceSignal)).length
    },
    instrumentGroups,
    analyses,
    prices
  };
}
