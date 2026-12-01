import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig, SavingsIncomeTreatment } from "./types.js";

const savingsIncomeTreatments = new Set([
  "REGULAR", "VARIABLE", "REIMBURSEMENT", "PASSTHROUGH",
  "INVESTMENT_RETURN", "INTERNAL_TRANSFER"
]);

function savingsIncomeRules(
  value: Record<string, unknown> | undefined,
  keyPattern: RegExp
): Record<string, SavingsIncomeTreatment> {
  return Object.fromEntries(
    Object.entries(value ?? {}).filter(([key, treatment]) =>
      keyPattern.test(key) && savingsIncomeTreatments.has(String(treatment))
    )
  ) as Record<string, SavingsIncomeTreatment>;
}

export const paths = {
  data: process.env.FINANCE_DATA_DIR ?? "/app/data",
  archive: process.env.FINANCE_ARCHIVE_DIR ?? "/archive",
  inbox: process.env.FINANCE_INBOX_DIR ?? "/inbox",
  secrets: process.env.FINANCE_SECRETS_DIR ?? "/run/secrets",
  backup: process.env.FINANCE_BACKUP_DIR ?? "/backup"
};

const defaultConfig: AppConfig = {
  port: Number(process.env.PORT ?? 8080),
  timezone: process.env.TZ ?? "Europe/Berlin",
  sources: [],
  actual: {
    enabled: false,
    serverUrl: "http://ActualServer:5006",
    budgetId: "",
    dataDir: join(paths.data, "actual-cache"),
    accountMap: {}
  },
  ghostfolio: {
    enabled: false,
    serverUrl: "http://Ghostfolio:3333",
    accountMap: {}
  }
};

export function loadConfig(): AppConfig {
  const configPath = process.env.FINANCE_CONFIG ?? join(paths.data, "config.json");
  if (!existsSync(configPath)) return defaultConfig;
  const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Partial<AppConfig>;
  return {
    ...defaultConfig,
    ...parsed,
    actual: parsed.actual ? { ...defaultConfig.actual!, ...parsed.actual } : defaultConfig.actual,
    ghostfolio: parsed.ghostfolio
      ? { ...defaultConfig.ghostfolio!, ...parsed.ghostfolio }
      : defaultConfig.ghostfolio,
    analysis: parsed.analysis ? {
      ...parsed.analysis,
      savingsBaseline: parsed.analysis.savingsBaseline
        ? {
            manualForwardedIncomeMerchantKeys:
              parsed.analysis.savingsBaseline.manualForwardedIncomeMerchantKeys
                ?.filter((key) => /^merchant-[a-f0-9]{16}$/.test(key)),
            manualForwardedIncomeAssignments: Object.fromEntries(
              Object.entries(
                parsed.analysis.savingsBaseline.manualForwardedIncomeAssignments ?? {}
              ).filter(([key, month]) =>
                /^booking-[a-f0-9]{20}$/.test(key)
                  && /^\d{4}-(0[1-9]|1[0-2])$/.test(String(month))
              )
            ),
            manualForwardedIncomeAutoAssign:
              parsed.analysis.savingsBaseline.manualForwardedIncomeAutoAssign === "booking-month"
                || parsed.analysis.savingsBaseline.manualForwardedIncomeAutoAssign === "previous-month"
                ? parsed.analysis.savingsBaseline.manualForwardedIncomeAutoAssign
                : undefined,
            incomeMerchantRules: savingsIncomeRules(
              parsed.analysis.savingsBaseline.incomeMerchantRules,
              /^merchant-[a-f0-9]{16}$/
            ),
            incomeBookingRules: savingsIncomeRules(
              parsed.analysis.savingsBaseline.incomeBookingRules,
              /^booking-[a-f0-9]{20}$/
            ),
            committedOutflowBookingKeys:
              parsed.analysis.savingsBaseline.committedOutflowBookingKeys
                ?.filter((key) => /^booking-[a-f0-9]{20}$/.test(key)),
            pendingCreditCardBalances:
              parsed.analysis.savingsBaseline.pendingCreditCardBalances
                ?.filter((item) =>
                  /^[a-z0-9-]{3,40}$/.test(item.id)
                    && item.label.length >= 2 && item.label.length <= 80
                    && Number.isSafeInteger(item.amountMinor)
                    && item.amountMinor >= 0 && item.amountMinor <= 10_000_000
                    && /^\d{4}-\d{2}-\d{2}$/.test(item.capturedAt)
                    && item.source.length >= 2 && item.source.length <= 120
                )
          }
        : undefined,
      expenseStructure: parsed.analysis.expenseStructure
        ? { ...parsed.analysis.expenseStructure }
        : undefined,
      cryptoPosition: parsed.analysis.cryptoPosition
        ? { ...parsed.analysis.cryptoPosition }
        : undefined,
      fire: parsed.analysis.fire ? { ...parsed.analysis.fire } : undefined
    } : undefined,
    sources: parsed.sources ?? [],
    physicalAssets: parsed.physicalAssets ?? [],
    reviewAi: parsed.reviewAi ? {
      enabled: Boolean(parsed.reviewAi.enabled),
      autoApplyMinConfidence: Number.isFinite(parsed.reviewAi.autoApplyMinConfidence)
        ? Math.max(70, Math.min(100, Math.round(Number(parsed.reviewAi.autoApplyMinConfidence))))
        : 90,
      autoApplyMaxAmountMinor: Number.isFinite(parsed.reviewAi.autoApplyMaxAmountMinor)
        ? Math.max(100, Math.min(10_000_000, Math.round(Number(parsed.reviewAi.autoApplyMaxAmountMinor))))
        : 50_000,
      model: parsed.reviewAi.model?.trim() || undefined,
      fallbackModel: parsed.reviewAi.fallbackModel?.trim() || undefined,
      reasoningEffort: parsed.reviewAi.reasoningEffort?.trim() || undefined
    } : undefined
  };
}

export function readSecret(name: string): string | undefined {
  const file = join(paths.secrets, name);
  if (!existsSync(file)) return undefined;
  const value = readFileSync(file, "utf8").trim();
  return value || undefined;
}
