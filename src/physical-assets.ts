import { readSecret } from "./config.js";
import type {
  AppConfig,
  PhysicalAssetConfig,
  PhysicalAssetValuationConfig
} from "./types.js";

const GRAMS_PER_TROY_OUNCE = 31.1034768;

export interface LiveGoldSpotQuote {
  eurPerFineGram: number;
  xauUsdPerOunce: number;
  eurUsd: number;
  capturedAt: string;
  source: string;
}

function validDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`));
}

function validValuation(value: PhysicalAssetValuationConfig): boolean {
  return validDate(value.date)
    && Number.isSafeInteger(value.amountMinor)
    && value.amountMinor > 0
    && Boolean(value.basis.trim())
    && Boolean(value.source.trim());
}

export function configuredPhysicalAssets(config: AppConfig): PhysicalAssetConfig[] {
  return (config.physicalAssets ?? []).filter((asset) =>
    Boolean(asset.id)
    && Boolean(asset.label)
    && asset.kind === "gold"
    && Number.isFinite(asset.weightGrams)
    && asset.weightGrams > 0
    && Number.isFinite(asset.fineness)
    && asset.fineness > 0
    && asset.fineness <= 1000
    && asset.valuations.some(validValuation)
  );
}

export function latestPhysicalAssetValuation(
  asset: PhysicalAssetConfig,
  onOrBefore?: string
): PhysicalAssetValuationConfig | undefined {
  return asset.valuations
    .filter((valuation) => validValuation(valuation) && (!onOrBefore || valuation.date <= onOrBefore))
    .sort((left, right) => right.date.localeCompare(left.date))[0];
}

export function livePhysicalAssetValuation(
  asset: PhysicalAssetConfig,
  spot: LiveGoldSpotQuote | undefined
): PhysicalAssetValuationConfig | undefined {
  if (!spot || !Number.isFinite(spot.eurPerFineGram) || spot.eurPerFineGram <= 0) {
    return latestPhysicalAssetValuation(asset);
  }
  const fineGrams = asset.weightGrams * (asset.fineness / 1000);
  const amountMinor = Math.round(fineGrams * spot.eurPerFineGram * 100);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    return latestPhysicalAssetValuation(asset);
  }
  return {
    date: spot.capturedAt.slice(0, 10),
    amountMinor,
    basis: "Live-Goldkurs (XAU/EUR)",
    source: spot.source,
    estimated: true
  };
}

export function physicalAssetsTotalMinor(
  config: AppConfig,
  onOrBefore?: string,
  liveGoldSpot?: LiveGoldSpotQuote
): number {
  const spotDate = liveGoldSpot?.capturedAt.slice(0, 10);
  return configuredPhysicalAssets(config).reduce((sum, asset) => {
    const useLive = Boolean(liveGoldSpot && (!onOrBefore || (spotDate && onOrBefore >= spotDate)));
    const valuation = useLive
      ? livePhysicalAssetValuation(asset, liveGoldSpot)
      : latestPhysicalAssetValuation(asset, onOrBefore);
    return sum + (valuation?.amountMinor ?? 0);
  }, 0);
}

async function fetchYahooClose(symbol: string, fetcher: typeof fetch): Promise<number | null> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
  const response = await fetcher(url, {
    headers: { "user-agent": "FinanceSync/1.0" },
    signal: AbortSignal.timeout(12_000)
  });
  if (!response.ok) return null;
  const payload = await response.json() as {
    chart?: { result?: Array<{ meta?: { regularMarketPrice?: number }; indicators?: { quote?: Array<{ close?: Array<number | null> }> } }> };
  };
  const result = payload.chart?.result?.[0];
  const metaPrice = result?.meta?.regularMarketPrice;
  if (Number.isFinite(metaPrice) && Number(metaPrice) > 0) return Number(metaPrice);
  const closes = result?.indicators?.quote?.[0]?.close ?? [];
  for (let i = closes.length - 1; i >= 0; i--) {
    if (Number.isFinite(closes[i]) && Number(closes[i]) > 0) return Number(closes[i]);
  }
  return null;
}

async function fetchGhostfolioSymbolPrice(
  serverUrl: string,
  authToken: string,
  symbol: string,
  fetcher: typeof fetch
): Promise<number | null> {
  const response = await fetcher(new URL(`/api/v1/symbol/YAHOO/${encodeURIComponent(symbol)}`, serverUrl), {
    headers: { authorization: `Bearer ${authToken}` },
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) return null;
  const payload = await response.json() as { marketPrice?: number };
  return Number.isFinite(payload.marketPrice) && Number(payload.marketPrice) > 0
    ? Number(payload.marketPrice)
    : null;
}

export async function fetchLiveGoldSpotEur(
  ghostfolioConfig?: AppConfig["ghostfolio"],
  options: { fetcher?: typeof fetch; securityToken?: string; now?: Date } = {}
): Promise<LiveGoldSpotQuote | undefined> {
  const fetcher = options.fetcher ?? fetch;
  const capturedAt = (options.now ?? new Date()).toISOString();
  let xauUsd: number | null = null;
  let eurUsd: number | null = null;
  let source = "Yahoo Finance XAU/EUR";

  if (ghostfolioConfig?.enabled) {
    try {
      const token = options.securityToken ?? readSecret("ghostfolio-security-token");
      if (token) {
        const authRes = await fetcher(new URL("/api/v1/auth/anonymous", ghostfolioConfig.serverUrl), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accessToken: token }),
          signal: AbortSignal.timeout(15_000)
        });
        if (authRes.ok) {
          const auth = await authRes.json() as { authToken?: string };
          if (auth.authToken) {
            const [gXau, gEur] = await Promise.all([
              fetchGhostfolioSymbolPrice(ghostfolioConfig.serverUrl, auth.authToken, "GC=F", fetcher),
              fetchGhostfolioSymbolPrice(ghostfolioConfig.serverUrl, auth.authToken, "EURUSD=X", fetcher)
            ]);
            if (gXau && gEur) {
              xauUsd = gXau;
              eurUsd = gEur;
              source = "Ghostfolio XAU/EUR (GC=F)";
            }
          }
        }
      }
    } catch {
      // Fall back to direct Yahoo Finance quote below
    }
  }

  if (!xauUsd || !eurUsd) {
    try {
      const [yXau, yEur] = await Promise.all([
        xauUsd ? Promise.resolve(xauUsd) : fetchYahooClose("GC=F", fetcher),
        eurUsd ? Promise.resolve(eurUsd) : fetchYahooClose("EURUSD=X", fetcher)
      ]);
      xauUsd = yXau;
      eurUsd = yEur;
    } catch {
      return undefined;
    }
  }

  if (!xauUsd || !eurUsd || xauUsd <= 0 || eurUsd <= 0) return undefined;
  const eurPerFineGram = (xauUsd / eurUsd) / GRAMS_PER_TROY_OUNCE;
  if (!Number.isFinite(eurPerFineGram) || eurPerFineGram <= 0) return undefined;
  return {
    eurPerFineGram,
    xauUsdPerOunce: xauUsd,
    eurUsd,
    capturedAt,
    source
  };
}
