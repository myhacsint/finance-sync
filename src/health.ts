import { existsSync, readFileSync, statfsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "./types.js";
import type { FinanceDatabase } from "./database.js";
import { paths } from "./config.js";
import { sourceIsStale } from "./source-freshness.js";
import { dkbDepotLabel } from "./connectors/dkb-fints.js";

export interface HealthReport {
  status: "ok" | "warning" | "critical";
  database: "ok";
  sources: number;
  warnings: string[];
  critical: string[];
  freeBytes: number;
  backup: {
    status: "ok" | "warning" | "critical";
    lastSuccessAt?: string;
    v2LastSuccessAt?: string;
  };
  dataQuality?: {
    unreviewedNewsletters: number;
    staleUnreviewedNewsletters: number;
  };
  archive: {
    status: "ok" | "warning" | "critical";
    freeBytes: number;
    totalBytes: number;
  };
  time: string;
}

export function buildHealth(db: FinanceDatabase, config: AppConfig): HealthReport {
  const rows = db.listSources();
  const warnings: string[] = [];
  const critical: string[] = [];
  const now = Date.now();
  const parserWorkDir = process.env.FINANCE_PARSER_WORK_DIR;
  if (!parserWorkDir) {
    warnings.push("Isolierte Dokumenterkennung ist nicht konfiguriert; FINANCE_PARSER_WORK_DIR setzen");
  } else {
    try {
      if (now - statSync(join(parserWorkDir, ".queue", "heartbeat")).mtimeMs > 90_000) throw new Error();
    } catch {
      warnings.push("Isolierte Dokumenterkennung nicht verfügbar; Dokument-Worker in Unraid prüfen");
    }
  }
  for (const row of rows) {
    if (!row.enabled) continue;
    if (row.state === "ERROR") critical.push(`${row.id}: ${row.message ?? "Fehler"}`);
    const source = config.sources.find((item) => item.id === row.id);
    const publish = db.getSetting(`publish:${row.id}`);
    if (publish) {
      const receipt = JSON.parse(publish);
      if (receipt.state !== "SUCCESS") warnings.push("Eine importierte Quelle ist noch nicht vollständig an ihre Zielsysteme zugestellt");
    }
    if (source?.kind !== "dkb-fints" && sourceIsStale(source, row.last_success_at as string | null, new Date(now))) {
      warnings.push("Eine automatische Quelle hat keinen ausreichend aktuellen Datenstand");
    }
    if (source?.kind === "dkb-fints") {
      const basis = row.last_success_at ?? row.last_attempt_at;
      if (basis) {
        const days = (now - new Date(String(basis)).getTime()) / 86_400_000;
        if (days >= 10) critical.push(`${row.id}: seit ${Math.floor(days)} Tagen kein Erfolg`);
        else if (days >= 7) warnings.push(`${row.id}: seit ${Math.floor(days)} Tagen kein Erfolg`);
      }
      // The bank serves 90 days of turnovers; the archive only gets a gap after that.
      const turnoverState = db.getSetting(`dkb-fints:${row.id}:turnover-warning`);
      if (turnoverState) {
        let entries: Array<{ accountId?: unknown; since?: unknown; message?: unknown }> = [];
        try {
          const parsed = JSON.parse(turnoverState) as { accounts?: typeof entries } | null;
          if (Array.isArray(parsed?.accounts)) entries = parsed.accounts;
        } catch {
          // unreadable state is ignored
        }
        for (const entry of entries) {
          if (!entry || typeof entry !== "object") continue;
          const since = Date.parse(String(entry.since ?? ""));
          if (!Number.isFinite(since)) continue;
          const label = dkbDepotLabel(source, String(entry.accountId ?? ""));
          const days = Math.floor((now - since) / 86_400_000);
          if (days >= 60) critical.push(`${row.id}: Depotumsätze für Depot ${label} seit ${days} Tagen nicht abrufbar; Lücke ab 90 Tagen`);
          else warnings.push(`${row.id}: Depotumsätze für Depot ${label} seit ${new Date(since).toISOString().slice(0, 10)} nicht abrufbar (${String(entry.message ?? "")})`);
        }
      }
    }
    const expiry = db.getSetting(`enable-banking:${row.id}:consent-expires`)
      ?? source?.settings?.consentExpiresAt;
    if (typeof expiry === "string") {
      const days = (new Date(expiry).getTime() - now) / 86_400_000;
      if (days <= 3) critical.push(`${row.id}: PSD2-Zustimmung läuft in ${Math.ceil(days)} Tagen ab`);
      else if (days <= 14) warnings.push(`${row.id}: PSD2-Zustimmung läuft in ${Math.ceil(days)} Tagen ab`);
    }
  }
  const backupMarker = join(paths.backup, "last-success");
  let backupStatus: HealthReport["backup"]["status"] = "ok";
  let backupLastSuccessAt: string | undefined;
  if (!existsSync(backupMarker)) {
    warnings.push("Noch kein erfolgreicher Finance-Hub-Backup-Lauf sichtbar");
    backupStatus = "warning";
  } else {
    const backupMtime = statSync(backupMarker).mtimeMs;
    backupLastSuccessAt = new Date(backupMtime).toISOString();
    const backupDays = (now - backupMtime) / 86_400_000;
    if (backupDays > 2) {
      critical.push(`Letztes Backup ist ${Math.floor(backupDays)} Tage alt`);
      backupStatus = "critical";
    } else if (backupDays > 1.25) {
      warnings.push("Letztes Backup ist älter als 30 Stunden");
      backupStatus = "warning";
    }
  }
  const v2Marker = join(paths.backup, "v2", "last-local-success.json");
  let v2LastSuccessAt: string | undefined;
  if (existsSync(v2Marker)) {
    try {
      const v2 = JSON.parse(readFileSync(v2Marker, "utf8")) as { completed_utc?: string; result?: string };
      if (typeof v2.completed_utc === "string") {
        v2LastSuccessAt = v2.completed_utc;
        const v2Ms = Date.parse(v2.completed_utc);
        const v2Days = Number.isFinite(v2Ms) ? (now - v2Ms) / 86_400_000 : Number.POSITIVE_INFINITY;
        if (v2.result && v2.result !== "PASS") {
          critical.push(`Finance-Hub v2-Backup meldet Status ${String(v2.result)}`);
          backupStatus = "critical";
        } else if (v2Days > 2) {
          critical.push(`Letztes v2-Backup ist ${Math.floor(v2Days)} Tage alt`);
          backupStatus = "critical";
        } else if (v2Days > 1.25) {
          warnings.push("Letztes v2-Backup ist älter als 30 Stunden");
          if (backupStatus === "ok") backupStatus = "warning";
        }
      }
    } catch {
      warnings.push("Finance-Hub v2-Backup-Marker ist nicht lesbar");
      if (backupStatus === "ok") backupStatus = "warning";
    }
  }
  const adjustments = config.analysis?.expenseStructure?.adjustments ?? [];
  if (adjustments.length > 0) {
    const currentYear = Number(new Intl.DateTimeFormat("en-CA", {
      timeZone: config.timezone || "Europe/Berlin",
      year: "numeric"
    }).format(new Date(now)));
    const coversCurrent = adjustments.some((adj) => {
      if (Number.isInteger(adj.year)) return adj.year === currentYear;
      if (Number.isInteger(adj.validFromYear) || Number.isInteger(adj.validToYear)) {
        return (adj.validFromYear === undefined || currentYear >= adj.validFromYear)
          && (adj.validToYear === undefined || currentYear <= adj.validToYear);
      }
      return false;
    });
    if (!coversCurrent) {
      warnings.push(`Ausgabenstruktur-Zusatzwerte decken das laufende Jahr ${currentYear} nicht ab`);
    }
  }
  let dataQuality: HealthReport["dataQuality"];
  const sqlite = (db as { db?: { prepare?: (sql: string) => { get: (...args: unknown[]) => Record<string, unknown> | undefined } } }).db;
  if (sqlite && typeof sqlite.prepare === "function") {
    try {
      const cutoff = new Date(now - 14 * 86_400_000).toISOString();
      const row = sqlite.prepare(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN received_at < ? THEN 1 ELSE 0 END) AS stale
         FROM newsletter_analyses WHERE state = 'UNREVIEWED'`
      ).get(cutoff);
      dataQuality = {
        unreviewedNewsletters: Number(row?.total ?? 0),
        staleUnreviewedNewsletters: Number(row?.stale ?? 0)
      };
    } catch {
      // Optional informational metric
    }
  }
  const fs = statfsSync(paths.archive);
  const freeBytes = Number(fs.bavail) * Number(fs.bsize);
  const totalBytes = Number(fs.blocks) * Number(fs.bsize);
  let archiveStatus: HealthReport["archive"]["status"] = "ok";
  if (freeBytes < 10 * 1024 ** 3 || freeBytes / totalBytes < 0.05) {
    critical.push("Kritisch wenig freier Speicher im Finanzarchiv");
    archiveStatus = "critical";
  } else if (freeBytes / totalBytes < 0.1) {
    warnings.push("Weniger als 10 Prozent freier Speicher im Finanzarchiv");
    archiveStatus = "warning";
  }
  return {
    status: critical.length ? "critical" : warnings.length ? "warning" : "ok",
    database: "ok",
    sources: rows.length,
    warnings,
    critical,
    freeBytes,
    backup: {
      status: backupStatus,
      lastSuccessAt: backupLastSuccessAt,
      ...(v2LastSuccessAt ? { v2LastSuccessAt } : {})
    },
    ...(dataQuality ? { dataQuality } : {}),
    archive: {
      status: archiveStatus,
      freeBytes,
      totalBytes
    },
    time: new Date().toISOString()
  };
}
