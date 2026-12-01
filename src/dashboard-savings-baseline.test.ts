import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDashboardSavingsBaseline,
  payrollEconomicMonth,
  readActualSavingsCashflow,
  savingsMerchantKey,
  type SavingsCashflowLine,
  type SavingsCashflowSnapshot
} from "./dashboard-savings-baseline.js";
import type { AppConfig } from "./types.js";

const manualKey = "merchant-1234567890abcdef";
const config: AppConfig = {
  port: 8080,
  timezone: "Europe/Berlin",
  sources: [],
  analysis: {
    savingsBaseline: { manualForwardedIncomeMerchantKeys: [manualKey] }
  }
};

function line(overrides: Partial<SavingsCashflowLine>): SavingsCashflowLine {
  return {
    bookingKey: "booking-aaaaaaaaaaaaaaaaaaaa",
    date: "2026-07-01",
    amountMinor: 0,
    categoryIsIncome: false,
    merchantKey: "merchant-aaaaaaaaaaaaaaaa",
    purpose: "",
    transfer: false,
    startingBalance: false,
    ...overrides
  };
}

function snapshot(lines: SavingsCashflowLine[]): SavingsCashflowSnapshot {
  return {
    startDate: "2025-08-01",
    endDate: "2026-07-31",
    generatedAt: "2026-08-22T10:00:00.000Z",
    lines
  };
}

test("Payroll-Zweck ordnet nach Leistungsmonat zu, ohne Personalnummer auszugeben", () => {
  assert.equal(
    payrollEconomicMonth("PAYROLL 123456 /202607"),
    "2026-07"
  );
  const result = buildDashboardSavingsBaseline(snapshot([
    line({
      date: "2026-07-30",
      amountMinor: 458_724,
      purpose: "PAYROLL 123456 /202607"
    })
  ]), config, new Date("2026-08-22T10:00:00.000Z"));
  assert.equal(result.months.find((month) => month.month === "2026-07")?.payrollRegularMinor, 458_724);
  assert.doesNotMatch(JSON.stringify(result), /123456/);
});

test("Arbeitgeber-Einmalzahlung bleibt vom regelmäßigen Gehalt getrennt", () => {
  const result = buildDashboardSavingsBaseline(snapshot([
    line({ date: "2026-01-29", amountMinor: 460_000, purpose: "PAYROLL x /202601" }),
    line({ date: "2026-02-26", amountMinor: 470_000, purpose: "PAYROLL x /202602" }),
    line({ date: "2026-03-30", amountMinor: 1_600_000, purpose: "PAYROLL x /202603" })
  ]), config, new Date("2026-08-22T10:00:00.000Z"));
  assert.equal(result.payroll.regularMonthlyMinor, 470_000);
  assert.equal(result.months.find((month) => month.month === "2026-03")?.payrollRegularMinor, 470_000);
  assert.equal(result.payroll.variableAnnualMinor, 1_130_000);
});

test("offener Kreditkartenstand wird nur im laufenden Monat vorläufig ergänzt", () => {
  const pendingConfig: AppConfig = {
    ...config,
    analysis: {
      savingsBaseline: {
        ...config.analysis?.savingsBaseline,
        pendingCreditCardBalances: [{
          id: "miles-more",
          label: "Miles & More Kreditkarte",
          amountMinor: 34_781,
          capturedAt: "2026-08-22",
          source: "Kreditkarten-Banking"
        }]
      }
    }
  };
  const result = buildDashboardSavingsBaseline(
    snapshot([]),
    pendingConfig,
    new Date("2026-08-22T10:00:00.000Z"),
    12,
    true
  );
  assert.equal(result.months.at(-1)?.month, "2026-08");
  assert.equal(result.months.at(-1)?.pendingCardExpenseMinor, 34_781);
  assert.equal(result.pendingCreditCardBalances?.totalMinor, 34_781);
  assert.equal(result.months.at(-2)?.pendingCardExpenseMinor, 0);
});

test("manuell weitergeleitetes Zweitgehalt bleibt bis zur Monatszuordnung ausgeschlossen", () => {
  const result = buildDashboardSavingsBaseline(snapshot([
    line({
      date: "2026-05-29",
      amountMinor: 210_000,
      categoryLabel: "Sonstige Einnahmen",
      categoryIsIncome: true,
      merchantKey: manualKey
    }),
    line({
      date: "2026-07-02",
      amountMinor: 210_000,
      categoryLabel: "Sonstige Einnahmen",
      categoryIsIncome: true,
      merchantKey: manualKey
    })
  ]), config, new Date("2026-08-22T10:00:00.000Z"));
  assert.equal(result.state, "partial");
  assert.deepEqual(result.manualForwardedIncome, {
    status: "needs-assignment",
    occurrences: 2,
    assignedOccurrences: 0,
    unassignedOccurrences: 2,
    amountMinor: 420_000,
    unassignedAmountMinor: 420_000,
    regularMonthlyMinor: null,
    variableAnnualMinor: 0,
    estimate: true
  });
  assert.equal(result.otherIncome.unreviewedMinor, 0);
  assert.equal(result.savingsCapacityMonthlyMinor, null);
});

test("bestätigte Wirtschaftsmonate ordnen das zweite Gehalt ohne Buchungsverschiebung zu", () => {
  const assignedConfig: AppConfig = {
    ...config,
    analysis: {
      savingsBaseline: {
        manualForwardedIncomeMerchantKeys: [manualKey],
        manualForwardedIncomeAssignments: {
          "booking-11111111111111111111": "2026-01",
          "booking-22222222222222222222": "2026-02",
          "booking-33333333333333333333": "2026-03"
        }
      }
    }
  };
  const result = buildDashboardSavingsBaseline(snapshot([
    line({ bookingKey: "booking-11111111111111111111", date: "2025-12-30", amountMinor: 120_000, categoryIsIncome: true, merchantKey: manualKey }),
    line({ bookingKey: "booking-22222222222222222222", date: "2026-02-03", amountMinor: 120_000, categoryIsIncome: true, merchantKey: manualKey }),
    line({ bookingKey: "booking-33333333333333333333", date: "2026-03-31", amountMinor: 440_000, categoryIsIncome: true, merchantKey: manualKey })
  ]), assignedConfig, new Date("2026-08-22T10:00:00.000Z"));
  assert.equal(result.manualForwardedIncome.status, "assigned");
  assert.equal(result.manualForwardedIncome.unassignedOccurrences, 0);
  assert.equal(result.manualForwardedIncome.regularMonthlyMinor, 120_000);
  assert.equal(result.manualForwardedIncome.variableAnnualMinor, 320_000);
  assert.equal(result.months.find((month) => month.month === "2026-01")?.secondIncomeRegularMinor, 120_000);
  assert.equal(result.months.find((month) => month.month === "2026-03")?.secondIncomeVariableMinor, 320_000);
});

test("interne Überträge und Sparen werden nicht als Konsum oder Einkommen gezählt", () => {
  const result = buildDashboardSavingsBaseline(snapshot([
    line({
      amountMinor: 500_000,
      categoryLabel: "Gehalt",
      categoryIsIncome: true,
      transfer: true
    }),
    line({ amountMinor: -100_000, categoryLabel: "Sparen & Investieren" }),
    line({ amountMinor: -80_000, categoryLabel: "Lebensmittel" })
  ]), config, new Date("2026-08-22T10:00:00.000Z"));
  assert.equal(result.otherIncome.unreviewedMinor, 0);
  assert.equal(result.months.find((month) => month.month === "2026-07")?.consumptionMinor, 80_000);
  assert.equal(result.months.find((month) => month.month === "2026-07")?.investmentOutflowMinor, 100_000);
});

test("sonstige Einnahmeregeln trennen laufend, variabel, Erstattung und Durchlauf", () => {
  const rulesConfig: AppConfig = {
    ...config,
    analysis: {
      savingsBaseline: {
        committedOutflowBookingKeys: ["booking-77777777777777777777"],
        incomeMerchantRules: {
          "merchant-1111111111111111": "REGULAR",
          "merchant-2222222222222222": "VARIABLE",
          "merchant-3333333333333333": "REIMBURSEMENT",
          "merchant-4444444444444444": "PASSTHROUGH",
          "merchant-5555555555555555": "INVESTMENT_RETURN",
          "merchant-6666666666666666": "INTERNAL_TRANSFER"
        }
      }
    }
  };
  const result = buildDashboardSavingsBaseline(snapshot([
    line({ amountMinor: 51_800, categoryIsIncome: true, merchantKey: "merchant-1111111111111111" }),
    line({ amountMinor: 1_000_000, categoryIsIncome: true, merchantKey: "merchant-2222222222222222" }),
    line({ amountMinor: 20_000, categoryIsIncome: true, merchantKey: "merchant-3333333333333333" }),
    line({ amountMinor: 10_000, categoryIsIncome: true, merchantKey: "merchant-4444444444444444" }),
    line({ amountMinor: 3_500, categoryIsIncome: true, merchantKey: "merchant-5555555555555555" }),
    line({ amountMinor: 120_000, categoryIsIncome: true, merchantKey: "merchant-6666666666666666" }),
    line({
      bookingKey: "booking-77777777777777777777",
      amountMinor: -40_000,
      categoryLabel: "Sparen & Investieren"
    }),
    line({ amountMinor: -80_000, categoryLabel: "Lebensmittel" })
  ]), rulesConfig, new Date("2026-08-22T10:00:00.000Z"));
  assert.equal(result.state, "current");
  assert.equal(result.otherIncome.regularAnnualMinor, 51_800);
  assert.equal(result.otherIncome.variableAnnualMinor, 1_000_000);
  assert.equal(result.otherIncome.reimbursementsAnnualMinor, 20_000);
  assert.equal(result.otherIncome.passThroughAnnualMinor, 10_000);
  assert.equal(result.otherIncome.investmentReturnAnnualMinor, 3_500);
  assert.equal(result.otherIncome.internalTransferAnnualMinor, 120_000);
  assert.equal(result.committedOutflow.grossAnnualMinor, 40_000);
  assert.equal(result.committedOutflow.earmarkedFundingAnnualMinor, 10_000);
  assert.equal(result.committedOutflow.householdContributionAnnualMinor, 30_000);
  assert.equal(result.months.find((month) => month.month === "2026-07")?.consumptionMinor, 60_000);
  assert.equal(result.months.find((month) => month.month === "2026-07")?.investmentOutflowMinor, 0);
});

test("Actual-Leser bildet nur pseudonyme Gegenparteischlüssel und erkennt Transfers", async () => {
  const result = await readActualSavingsCashflow(
    {
      enabled: true,
      serverUrl: "http://actual.invalid",
      budgetId: "budget",
      dataDir: "/tmp/unused",
      accountMap: {}
    },
    "Europe/Berlin",
    new Date("2026-08-22T10:00:00.000Z"),
    {
      password: "test",
      loadApi: async () => ({
        async init() {},
        async downloadBudget() {},
        async getAccounts() {
          return [{ id: "account-onbudget" }, { id: "account-offbudget", offbudget: true }];
        },
        async getCategories() {
          return [{ id: "income", name: "Gehalt", is_income: true }];
        },
        async getPayees() {
          return [
            { id: "private-payee" },
            { id: "transfer-payee", transfer_acct: "other-account" }
          ];
        },
        async getTransactions(accountId) {
          assert.equal(accountId, "account-onbudget");
          return [
            {
              id: "income-1",
              date: "2026-07-30",
              amount: 458_724,
              payee: "private-payee",
              category: "income",
              notes: "PAYROLL 123456 /202607"
            },
            {
              id: "transfer-1",
              date: "2026-07-30",
              amount: 210_000,
              payee: "transfer-payee"
            }
          ];
        },
        async shutdown() {}
      })
    }
  );
  assert.equal(result.lines.length, 2);
  assert.equal(result.lines[0].merchantKey, savingsMerchantKey("private-payee"));
  assert.equal(result.lines[1].transfer, true);
  assert.doesNotMatch(JSON.stringify(result.lines.map(({ purpose: _purpose, ...line }) => line)), /private-payee|123456/);
});

test("manualForwardedIncomeAutoAssign weist neue Monate automatisch zu und respektiert explizite Overrides", () => {
  const manualKey = savingsMerchantKey("ilona");
  const cfg: AppConfig = {
    port: 8080,
    timezone: "Europe/Berlin",
    sources: [],
    analysis: {
      savingsBaseline: {
        manualForwardedIncomeMerchantKeys: [manualKey],
        manualForwardedIncomeAssignments: {
          "booking-00000000000000000001": "2026-07"
        },
        manualForwardedIncomeAutoAssign: "booking-month"
      }
    }
  };
  const result = buildDashboardSavingsBaseline(
    {
      startDate: "2026-06-01",
      endDate: "2026-09-30",
      generatedAt: "2026-10-05T08:00:00Z",
      lines: [
        {
          bookingKey: "booking-00000000000000000001",
          date: "2026-08-01",
          amountMinor: 200_000,
          categoryLabel: "Gehalt",
          categoryIsIncome: true,
          merchantKey: manualKey,
          purpose: "Haushalt",
          transfer: false,
          startingBalance: false
        },
        {
          bookingKey: "booking-00000000000000000002",
          date: "2026-09-02",
          amountMinor: 200_000,
          categoryLabel: "Gehalt",
          categoryIsIncome: true,
          merchantKey: manualKey,
          purpose: "Haushalt",
          transfer: false,
          startingBalance: false
        }
      ]
    },
    cfg,
    new Date("2026-10-05T08:00:00Z"),
    4
  );
  assert.equal(result.manualForwardedIncome.status, "assigned");
  assert.equal(result.manualForwardedIncome.unassignedOccurrences, 0);
  assert.equal(result.months.find((m) => m.month === "2026-07")?.secondIncomeRegularMinor, 200_000);
  assert.equal(result.months.find((m) => m.month === "2026-09")?.secondIncomeRegularMinor, 200_000);
});
