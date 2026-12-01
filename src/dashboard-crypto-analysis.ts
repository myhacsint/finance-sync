import type { FinanceDatabase } from "./database.js";
import type {
  AppConfig,
  CryptoEvidenceStatus,
  CryptoPositionAnalysisConfig
} from "./types.js";

const SOL_DECIMALS = 9;
const REWARD_TAX_THRESHOLD_EUR_MINOR = 25_600;

export interface CryptoLiveRewardContext {
  latestCapturedAt: string;
  extraRewardsAtomic: number;
  extraRewardsByYearEurMinor: Record<number, number>;
  blockedByActivity?: boolean;
}

export function computeLiveSolanaRewards(
  db: FinanceDatabase,
  config: AppConfig
): CryptoLiveRewardContext | undefined {
  const source = config.analysis?.cryptoPosition;
  if (!source || !source.capturedAt) return undefined;
  const baselineAt = source.capturedAt;
  const baselineAtomic = Number(source.holdings.liquidSolAtomic)
    + Number(source.holdings.delegatedSolAtomic)
    + Number(source.holdings.undelegatedStakeSolAtomic)
    + Number(source.holdings.rentReserveSolAtomic)
    + Number(source.holdings.inactiveStakeSolAtomic);
  if (!Number.isSafeInteger(baselineAtomic) || baselineAtomic <= 0) return undefined;

  const activityRows = db.db.prepare(`
    SELECT COUNT(*) AS cnt FROM investment_activities
    WHERE source_id = 'solana' AND occurred_at > ?
  `).get(baselineAt) as { cnt?: number } | undefined;
  if (Number(activityRows?.cnt ?? 0) > 0) {
    return {
      latestCapturedAt: baselineAt,
      extraRewardsAtomic: 0,
      extraRewardsByYearEurMinor: {},
      blockedByActivity: true
    };
  }

  const holdingRows = db.db.prepare(`
    SELECT captured_at, SUM(CAST(quantity_atomic AS INTEGER)) AS total_atomic
    FROM holdings
    WHERE source_id = 'solana' AND symbol IN ('SOL', 'SOL-STAKED') AND captured_at > ?
    GROUP BY captured_at
    ORDER BY captured_at ASC
  `).all(baselineAt) as Array<{ captured_at: string; total_atomic: number }>;
  if (holdingRows.length === 0) return undefined;

  const marketRows = db.db.prepare(`
    SELECT valuation_date, amount_minor
    FROM asset_market_snapshots
    WHERE source_id = 'solana' AND currency = 'EUR'
    ORDER BY valuation_date ASC
  `).all() as Array<{ valuation_date: string; amount_minor: number }>;

  const eurMinorOnOrBefore = (date: string): number | undefined => {
    let found: number | undefined;
    for (const row of marketRows) {
      if (row.valuation_date > date) break;
      found = Number(row.amount_minor);
    }
    return found ?? (marketRows[0] ? Number(marketRows[0].amount_minor) : undefined);
  };

  let previousAtomic = baselineAtomic;
  let extraRewardsAtomic = 0;
  const extraRewardsByYearEurMinor: Record<number, number> = {};
  let latestCapturedAt = baselineAt;

  for (const row of holdingRows) {
    const totalAtomic = Number(row.total_atomic);
    if (!Number.isSafeInteger(totalAtomic) || totalAtomic <= 0) continue;
    latestCapturedAt = row.captured_at;
    const delta = totalAtomic - previousAtomic;
    if (delta > 0) {
      extraRewardsAtomic += delta;
      const date = row.captured_at.slice(0, 10);
      const year = Number(date.slice(0, 4));
      const totalValueEurMinor = eurMinorOnOrBefore(date);
      if (Number.isFinite(totalValueEurMinor) && totalValueEurMinor! > 0 && Number.isInteger(year)) {
        const deltaEurMinor = Math.round(totalValueEurMinor! * (delta / totalAtomic));
        extraRewardsByYearEurMinor[year] = (extraRewardsByYearEurMinor[year] ?? 0) + deltaEurMinor;
      }
      previousAtomic = totalAtomic;
    }
  }

  return {
    latestCapturedAt,
    extraRewardsAtomic,
    extraRewardsByYearEurMinor
  };
}

function atomicToNumber(value: string): number {
  if (!/^\d+$/.test(value)) throw new Error("Ungültige SOL-Menge in der Kryptoanalyse");
  const atomic = Number(value);
  if (!Number.isSafeInteger(atomic)) throw new Error("SOL-Menge überschreitet den sicheren Zahlenbereich");
  return atomic / 10 ** SOL_DECIMALS;
}

function rounded(value: number, decimals = 6): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export interface DashboardCryptoAnalysis {
  generatedAt: string;
  capturedAt: string;
  state: "reconstructed";
  source: "FinanceSync-Rekonstruktion";
  selection: { view: "crypto-origin-tax"; scopeStartYear: number };
  holdings: {
    liquidSol: number;
    delegatedSol: number;
    undelegatedStakeSol: number;
    rentReserveSol: number;
    inactiveStakeSol: number;
    stakeTotalSol: number;
    rewardsSol: number;
    acquiredOrConvertedSol: number;
    totalSol: number;
    rewardsPercent: number;
  };
  transition: {
    occurredAt: string;
    inputEth: number;
    outputSol: number;
    valueEurMinor: number;
    valueUsdMinor: number;
    conversionBasisEurPerSol: number;
    conversionBasisUsdPerSol: number;
    confidence: CryptoEvidenceStatus;
  };
  investment: {
    method: "economic-average-cost";
    currentPositionBasisEurMinor: number;
    currentPositionBasisUsdMinor: number;
    effectiveBasisEurPerSol: number;
    effectiveBasisUsdPerSol: number;
    breakEvenEurPerSol: number;
    grossFiatContributionsEurMinor: number;
    grossFiatContributionsUsdMinor: number;
    fiatWithdrawalsEurMinor: number;
    fiatWithdrawalsUsdMinor: number;
    netFiatCapitalEurMinor: number;
    netFiatCapitalUsdMinor: number;
    netFiatPerCurrentSolEur: number;
    positiveOwnCapitalAtRiskEurMinor: number;
  };
  taxYears: CryptoPositionAnalysisConfig["taxYears"];
  evidence: CryptoPositionAnalysisConfig["evidence"];
  warnings: string[];
  basis: string[];
}

function formatGermanDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : iso;
}

export function buildDashboardCryptoAnalysis(
  config: AppConfig,
  now = new Date(),
  live?: CryptoLiveRewardContext
): DashboardCryptoAnalysis {
  const source = config.analysis?.cryptoPosition;
  if (!source) throw new Error("Kryptoanalyse ist nicht konfiguriert");
  if (!Number.isFinite(new Date(source.capturedAt).getTime())) {
    throw new Error("Ungültiger Datenstand der Kryptoanalyse");
  }
  const extraRewardsSol = live && !live.blockedByActivity && live.extraRewardsAtomic > 0
    ? live.extraRewardsAtomic / 10 ** SOL_DECIMALS
    : 0;
  const liquidSol = atomicToNumber(source.holdings.liquidSolAtomic);
  const delegatedSol = atomicToNumber(source.holdings.delegatedSolAtomic) + extraRewardsSol;
  const undelegatedStakeSol = atomicToNumber(source.holdings.undelegatedStakeSolAtomic);
  const rentReserveSol = atomicToNumber(source.holdings.rentReserveSolAtomic);
  const inactiveStakeSol = atomicToNumber(source.holdings.inactiveStakeSolAtomic);
  const rewardsSol = atomicToNumber(source.holdings.rewardsSolAtomic) + extraRewardsSol;
  const stakeTotalSol = delegatedSol + undelegatedStakeSol + rentReserveSol + inactiveStakeSol;
  const totalSol = liquidSol + stakeTotalSol;
  const acquiredOrConvertedSol = totalSol - rewardsSol;
  if (totalSol <= 0 || acquiredOrConvertedSol < 0) {
    throw new Error("Kryptoanalyse enthält widersprüchliche Bestandsmengen");
  }
  const outputSol = atomicToNumber(source.transition.outputSolAtomic);
  if (outputSol <= 0) throw new Error("Kryptoanalyse enthält keinen SOL-Output");
  const transitionEur = source.transition.valueEurMinor / 100;
  const transitionUsd = source.transition.valueUsdMinor / 100;
  const positionBasisEur = source.capital.currentPositionBasisEurMinor / 100;
  const positionBasisUsd = source.capital.currentPositionBasisUsdMinor / 100;
  const hasLiveRewards = Boolean(live && !live.blockedByActivity && live.extraRewardsAtomic > 0);
  const effectiveCapturedAt = hasLiveRewards ? live!.latestCapturedAt : source.capturedAt;

  const taxYearMap = new Map(source.taxYears.map((item) => [item.year, { ...item }]));
  if (hasLiveRewards) {
    const liveDateLabel = `bis ${formatGermanDate(live!.latestCapturedAt)} (live)`;
    for (const [yearKey, addedEurMinor] of Object.entries(live!.extraRewardsByYearEurMinor)) {
      const year = Number(yearKey);
      if (!Number.isInteger(year) || addedEurMinor <= 0) continue;
      const existing = taxYearMap.get(year);
      if (existing) {
        const updatedMinor = (existing.referenceMinor ?? 0) + addedEurMinor;
        taxYearMap.set(year, {
          ...existing,
          referenceMinor: updatedMinor,
          referenceLabel: liveDateLabel,
          status: updatedMinor >= REWARD_TAX_THRESHOLD_EUR_MINOR ? "future-filing" : existing.status,
          title: updatedMinor >= REWARD_TAX_THRESHOLD_EUR_MINOR ? "Reward-Freigrenze überschritten" : existing.title,
          estimate: true
        });
      } else {
        const above = addedEurMinor >= REWARD_TAX_THRESHOLD_EUR_MINOR;
        taxYearMap.set(year, {
          year,
          status: above ? "future-filing" : "below-threshold",
          title: above ? "Reward-Freigrenze überschritten" : "Rewards unter 256 €",
          detail: above
            ? "Fortgeschriebener Staking-Reward-Zuflusswert überschreitet die §22-Freigrenze."
            : "Bisheriger fortgeschriebener Staking-Reward-Zuflusswert liegt unter der §22-Freigrenze von 256 €.",
          confidence: "Sehr wahrscheinlich",
          referenceMinor: addedEurMinor,
          referenceLabel: liveDateLabel,
          estimate: true
        });
      }
    }
  }
  const taxYears = [...taxYearMap.values()].sort((left, right) => left.year - right.year);
  const warnings = [
    "Investmentbasis und steuerliche Anschaffungskosten sind getrennte Rechenwerke.",
    "Die Steuerzeitleiste ist eine Prüfspur und keine Berechnung der Steuerschuld."
  ];
  if (live?.blockedByActivity) {
    warnings.push("Nach dem Rekonstruktionsstand wurden Solana-Transaktionen erkannt; automatische Reward-Fortschreibung pausiert.");
  }
  const basis = [
    "Bestand und Rewards: Solana-Rekonstruktion einschließlich Stake-Accounts",
    "Fiat-Cashflows und Handelshistorie: lokale Exporte",
    "Kurswerte zum Transaktionszeitpunkt sind mit [SCHÄTZUNG] gekennzeichnet"
  ];
  if (hasLiveRewards) {
    basis.push(`Staking-Rewards seit ${formatGermanDate(source.capturedAt)} live aus On-Chain-Bestandszuwächsen und Tageskursen fortgeschrieben (+${rounded(extraRewardsSol, 4)} SOL)`);
  }
  return {
    generatedAt: now.toISOString(),
    capturedAt: effectiveCapturedAt,
    state: "reconstructed",
    source: "FinanceSync-Rekonstruktion",
    selection: { view: "crypto-origin-tax", scopeStartYear: source.scopeStartYear },
    holdings: {
      liquidSol: rounded(liquidSol, 9),
      delegatedSol: rounded(delegatedSol, 9),
      undelegatedStakeSol: rounded(undelegatedStakeSol, 9),
      rentReserveSol: rounded(rentReserveSol, 9),
      inactiveStakeSol: rounded(inactiveStakeSol, 9),
      stakeTotalSol: rounded(stakeTotalSol, 9),
      rewardsSol: rounded(rewardsSol, 9),
      acquiredOrConvertedSol: rounded(acquiredOrConvertedSol, 9),
      totalSol: rounded(totalSol, 9),
      rewardsPercent: rounded(rewardsSol / totalSol * 100, 4)
    },
    transition: {
      occurredAt: source.transition.occurredAt,
      inputEth: source.transition.inputEth,
      outputSol: rounded(outputSol, 9),
      valueEurMinor: source.transition.valueEurMinor,
      valueUsdMinor: source.transition.valueUsdMinor,
      conversionBasisEurPerSol: rounded(transitionEur / outputSol),
      conversionBasisUsdPerSol: rounded(transitionUsd / outputSol),
      confidence: source.transition.confidence
    },
    investment: {
      method: "economic-average-cost",
      currentPositionBasisEurMinor: source.capital.currentPositionBasisEurMinor,
      currentPositionBasisUsdMinor: source.capital.currentPositionBasisUsdMinor,
      effectiveBasisEurPerSol: rounded(positionBasisEur / totalSol),
      effectiveBasisUsdPerSol: rounded(positionBasisUsd / totalSol),
      breakEvenEurPerSol: rounded(positionBasisEur / totalSol),
      grossFiatContributionsEurMinor: source.capital.grossFiatContributionsEurMinor,
      grossFiatContributionsUsdMinor: source.capital.grossFiatContributionsUsdMinor,
      fiatWithdrawalsEurMinor: source.capital.fiatWithdrawalsEurMinor,
      fiatWithdrawalsUsdMinor: source.capital.fiatWithdrawalsUsdMinor,
      netFiatCapitalEurMinor: source.capital.netFiatCapitalEurMinor,
      netFiatCapitalUsdMinor: source.capital.netFiatCapitalUsdMinor,
      netFiatPerCurrentSolEur: rounded(source.capital.netFiatCapitalEurMinor / 100 / totalSol),
      positiveOwnCapitalAtRiskEurMinor: Math.max(0, source.capital.netFiatCapitalEurMinor)
    },
    taxYears,
    evidence: source.evidence,
    warnings,
    basis
  };
}
