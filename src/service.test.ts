import assert from "node:assert/strict";
import test from "node:test";
import { requiresUserAction, shouldScheduleSourceSync } from "./service.js";

test("Bestandsfehler wird nicht als offene TAN-Anfrage klassifiziert", () => {
  assert.equal(requiresUserAction("Ungültige Dezimalzahl im DKB-Depotbestand"), false);
  assert.equal(requiresUserAction("DKB-Freigabe erforderlich"), true);
  assert.equal(requiresUserAction("TAN ist noch ausstehend"), true);
});

test("konkrete FinTS-Bankfehler sind Fehler, kein Warten auf Freigabe", () => {
  assert.equal(requiresUserAction("FinTSClientError: FinTS 9010: offene DKB-Freigabe ungültig"), false);
  assert.equal(requiresUserAction("X [FinTS-Rückgabecode: 9050, 9010] Freigabe"), false);
});

test("Scheduler überspringt manuelle Quellen und nutzt settlement-triggered Modus für DKB-FinTS", () => {
  const noSettlement = { hasDepotSettlementBookingSince: () => false };
  const withSettlement = { hasDepotSettlementBookingSince: () => true };
  const now = new Date("2026-12-03T10:00:00Z");

  assert.equal(
    shouldScheduleSourceSync({ id: "sutor", kind: "manual", enabled: true }, undefined, noSettlement, now),
    false
  );

  const dkb = {
    id: "dkb-depots",
    kind: "dkb-fints" as const,
    enabled: true,
    scheduleHours: 24,
    settings: { scheduleMode: "settlement-triggered", fallbackDays: 6, scheduleDaysOfMonth: [6, 21] }
  };
  // Recent success (2 days ago), no settlement, not day 6/21 -> skip TAN push!
  assert.equal(
    shouldScheduleSourceSync(dkb, { last_attempt_at: "2026-12-01T10:00:00Z", last_success_at: "2026-12-01T10:00:00Z" }, noSettlement, now),
    false
  );
  // Settlement detected on bank account -> trigger!
  assert.equal(
    shouldScheduleSourceSync(dkb, { last_attempt_at: "2026-12-01T10:00:00Z", last_success_at: "2026-12-01T10:00:00Z" }, withSettlement, now),
    true
  );
  // Sparplan day (Dec 6) -> trigger!
  assert.equal(
    shouldScheduleSourceSync(dkb, { last_attempt_at: "2026-12-04T10:00:00Z", last_success_at: "2026-12-04T10:00:00Z" }, noSettlement, new Date("2026-12-06T10:00:00Z")),
    true
  );
  // Fallback after 6 days -> trigger so /health stays green!
  assert.equal(
    shouldScheduleSourceSync(dkb, { last_attempt_at: "2026-11-26T10:00:00Z", last_success_at: "2026-11-26T10:00:00Z" }, noSettlement, now),
    true
  );
});
