import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseNamedScenario, type NamedScenario } from "./named-scenarios.js";
import type { LifeEvent } from "./life-events.js";
import type {
  NormalizedActivity,
  NormalizedBalance,
  NormalizedHolding,
  NormalizedTransaction,
  ImportBundle,
  RecurringExpenseDecision,
  RecurringExpenseDecisionRecord,
  RecurringExpenseOptimizationPriority,
  RecurringExpenseOptimizationRecord,
  RecurringExpenseOptimizationStatus,
  SyncState,
  NewsletterAnalysis,
  AmazonOrderRecord,
  TransactionAiSuggestionRecord,
  TransactionAiSuggestionStatus
} from "./types.js";
import type { ConfirmedPensionRevision } from "./pension-revisions.js";
import { migrateSchema } from "./schema-migrations.js";
import { depotEconomicActivityId, legacyNonrefActivityId } from "./depot-identity.js";
import type { FireAssumptions } from "./fire-assumptions.js";
import type { PensionPreviewSummary } from "./pension-document-types.js";
import type { ConfirmedSutorRevision, StoredSutorPreview, SutorPreviousStand } from "./sutor-document-types.js";

export class FinanceDatabase {
  readonly db: DatabaseSync;
  private savepointSequence = 0;

  atomic<T>(operation: () => T): T {
    const name = `finance_bundle_${++this.savepointSequence}`;
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const result = operation();
      this.db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
      throw error;
    }
  }

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    migrateSchema(this.db, [
      { version: 1, name: "baseline-0.49", up: () => this.migrate() },
      { version: 2, name: "dkb-nonref-depot-identity", up: () => this.migrateNonrefDepotIdentity() },
      { version: 3, name: "transaction-ai-suggestions", up: () => this.migrateTransactionAiSuggestions() },
      { version: 4, name: "amazon-orders", up: () => this.migrateAmazonOrders() }
    ]);
  }

  private migrateAmazonOrders(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS amazon_orders (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        order_date TEXT NOT NULL,
        amount_minor INTEGER NOT NULL,
        currency TEXT NOT NULL DEFAULT 'EUR',
        items_json TEXT NOT NULL,
        summary TEXT NOT NULL,
        source TEXT NOT NULL,
        source_ref TEXT,
        imported_at TEXT NOT NULL,
        UNIQUE(order_id, amount_minor, order_date)
      );
      CREATE INDEX IF NOT EXISTS idx_amazon_orders_date
        ON amazon_orders(order_date DESC);
      CREATE INDEX IF NOT EXISTS idx_amazon_orders_source_ref
        ON amazon_orders(source_ref);
    `);
  }

  private migrateTransactionAiSuggestions(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS transaction_ai_suggestions (
        line_id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        category_key TEXT,
        category_label TEXT,
        payee_suggestion TEXT,
        confidence INTEGER NOT NULL,
        confidence_level TEXT NOT NULL,
        reason TEXT NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        analyzed_at TEXT NOT NULL,
        auto_applied_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tx_ai_status
        ON transaction_ai_suggestions(status, analyzed_at DESC);
    `);
  }

  /**
   * Up to 0.55.1 the DKB `RELA//NONREF` placeholder was hashed as if it were a
   * bank reference, so every depot turnover of one ISIN shared one identity.
   * Re-key those rows to the economic identity the connector now emits.
   */
  private migrateNonrefDepotIdentity(): void {
    const rows = this.db.prepare(`
      SELECT id, source_id, source_activity_id, account_id, occurred_at, type, symbol,
        quantity_atomic, atomic_decimals, amount_minor, currency
      FROM investment_activities
      WHERE type IN ('DEPOT_RECE', 'DEPOT_DELI') AND source_activity_id IS NOT NULL
        AND symbol IS NOT NULL AND quantity_atomic IS NOT NULL AND atomic_decimals IS NOT NULL
      ORDER BY id
    `).all() as Array<{ id: number; source_id: string; source_activity_id: string; account_id: string;
      occurred_at: string; type: string; symbol: string; quantity_atomic: string; atomic_decimals: number;
      amount_minor: number | bigint | null; currency: string | null }>;
    const update = this.db.prepare("UPDATE investment_activities SET source_activity_id=?, identity_key=? WHERE id=?");
    for (const row of rows) {
      if (row.source_activity_id !== legacyNonrefActivityId(row.account_id, row.symbol)) continue;
      const id = depotEconomicActivityId({ accountId: row.account_id, symbol: row.symbol, type: row.type,
        occurredAt: row.occurred_at, quantityAtomic: row.quantity_atomic, atomicDecimals: row.atomic_decimals,
        amountMinor: row.amount_minor, currency: row.currency }, 0);
      update.run(id, `${row.source_id}:id:${id}`, row.id);
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'DISABLED',
        message TEXT,
        last_attempt_at TEXT,
        last_success_at TEXT,
        next_due_at TEXT
      );
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        external_id TEXT NOT NULL,
        name TEXT,
        type TEXT,
        currency TEXT,
        owner TEXT,
        UNIQUE(source_id, external_id)
      );
      CREATE TABLE IF NOT EXISTS raw_objects (
        hash TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        media_type TEXT NOT NULL,
        relative_path TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS transactions (
        id INTEGER PRIMARY KEY,
        source_id TEXT NOT NULL,
        source_transaction_id TEXT,
        account_id TEXT NOT NULL,
        booked_at TEXT NOT NULL,
        value_at TEXT,
        amount_minor INTEGER NOT NULL,
        currency TEXT NOT NULL,
        payee TEXT,
        memo TEXT,
        category TEXT,
        owner TEXT,
        counterparty_iban TEXT,
        internal_transfer_id TEXT,
        raw_hash TEXT NOT NULL,
        identity_key TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS balances (
        id INTEGER PRIMARY KEY,
        source_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        amount_minor INTEGER NOT NULL,
        currency TEXT NOT NULL,
        owner TEXT,
        raw_hash TEXT NOT NULL,
        UNIQUE(source_id, account_id, captured_at, raw_hash)
      );
      CREATE TABLE IF NOT EXISTS holdings (
        id INTEGER PRIMARY KEY,
        source_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        symbol TEXT NOT NULL,
        name TEXT,
        quantity_atomic TEXT NOT NULL,
        atomic_decimals INTEGER NOT NULL,
        price_minor INTEGER,
        currency TEXT,
        owner TEXT,
        raw_hash TEXT NOT NULL,
        UNIQUE(source_id, account_id, captured_at, symbol, raw_hash)
      );
      CREATE TABLE IF NOT EXISTS investment_activities (
        id INTEGER PRIMARY KEY,
        source_id TEXT NOT NULL,
        source_activity_id TEXT,
        account_id TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        type TEXT NOT NULL,
        symbol TEXT,
        quantity_atomic TEXT,
        atomic_decimals INTEGER,
        amount_minor INTEGER,
        currency TEXT,
        fee_minor INTEGER,
        note TEXT,
        raw_hash TEXT NOT NULL,
        identity_key TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS sync_runs (
        id INTEGER PRIMARY KEY,
        source_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        state TEXT NOT NULL,
        message TEXT,
        counts_json TEXT
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recurring_expense_decisions (
        candidate_key TEXT PRIMARY KEY,
        decision TEXT NOT NULL CHECK(decision IN (
          'GRUNDBEDARF', 'GESTALTBAR', 'VERMEIDBAR', 'UNKLAR', 'KEIN_KANDIDAT'
        )),
        evidence_hash TEXT NOT NULL,
        fingerprint_version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recurring_expense_optimizations (
        candidate_key TEXT PRIMARY KEY,
        evidence_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN (
          'PRUEFEN', 'GEPLANT', 'GEKUENDIGT', 'BEIBEHALTEN'
        )),
        effective_date TEXT,
        expected_annual_savings_minor INTEGER CHECK(
          expected_annual_savings_minor IS NULL OR expected_annual_savings_minor >= 0
        ),
        priority TEXT CHECK(priority IS NULL OR priority IN ('HOCH', 'MITTEL', 'NIEDRIG')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS merchant_aliases (
        from_key TEXT PRIMARY KEY,
        to_label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS merchant_rules (
        pattern TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS named_scenarios (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS life_events (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        start_month TEXT NOT NULL,
        monthly_change_minor INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS month_closes (
        month TEXT PRIMARY KEY,
        note TEXT NOT NULL,
        closed_at TEXT NOT NULL,
        snapshot_json TEXT,
        checklist_json TEXT
      );
      CREATE TABLE IF NOT EXISTS asset_market_snapshots (
        valuation_date TEXT NOT NULL,
        source_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        amount_minor INTEGER NOT NULL,
        currency TEXT NOT NULL CHECK(currency='EUR'),
        provider TEXT NOT NULL CHECK(provider='Ghostfolio'),
        PRIMARY KEY(valuation_date, source_id, account_id)
      );
      CREATE TABLE IF NOT EXISTS newsletter_analyses (
        message_id TEXT PRIMARY KEY,
        inbox_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        subject TEXT NOT NULL,
        received_at TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        model TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('UNREVIEWED', 'REVIEWED', 'DISMISSED')),
        analyzed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pension_document_receipts (
        id TEXT PRIMARY KEY,
        document_hash TEXT NOT NULL UNIQUE,
        media_type TEXT NOT NULL,
        page_count INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        received_at TEXT NOT NULL,
        extraction_version TEXT NOT NULL,
        retention_mode TEXT NOT NULL CHECK(retention_mode='derived-only'),
        security_status TEXT NOT NULL CHECK(security_status='PASSED')
      );
      CREATE TABLE IF NOT EXISTS pension_revisions (
        revision_id TEXT PRIMARY KEY,
        receipt_id TEXT NOT NULL UNIQUE REFERENCES pension_document_receipts(id),
        confirmed_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status='USER_CONFIRMED'),
        fields_json TEXT NOT NULL,
        assumptions_json TEXT NOT NULL,
        impact_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pension_audit_events (
        id INTEGER PRIMARY KEY,
        revision_id TEXT NOT NULL REFERENCES pension_revisions(revision_id),
        event TEXT NOT NULL CHECK(event='USER_CONFIRMED'),
        occurred_at TEXT NOT NULL,
        extraction_version TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sutor_document_receipts (
        id TEXT PRIMARY KEY,
        document_hash TEXT NOT NULL UNIQUE,
        media_type TEXT NOT NULL CHECK(media_type='application/pdf'),
        page_count INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        received_at TEXT NOT NULL,
        extraction_version TEXT NOT NULL,
        retention_mode TEXT NOT NULL CHECK(retention_mode='derived-only'),
        security_status TEXT NOT NULL CHECK(security_status='PASSED')
      );
      CREATE TABLE IF NOT EXISTS sutor_revisions (
        revision_id TEXT PRIMARY KEY,
        receipt_id TEXT NOT NULL UNIQUE REFERENCES sutor_document_receipts(id),
        statement_date TEXT NOT NULL UNIQUE,
        confirmed_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status='USER_CONFIRMED'),
        derived_json TEXT NOT NULL,
        provenance_json TEXT NOT NULL,
        before_after_json TEXT NOT NULL,
        reconciliation_status TEXT NOT NULL CHECK(reconciliation_status IN ('SYNCED','PENDING'))
      );
      CREATE TABLE IF NOT EXISTS sutor_audit_events (
        id INTEGER PRIMARY KEY,
        revision_id TEXT NOT NULL REFERENCES sutor_revisions(revision_id),
        event TEXT NOT NULL CHECK(event='USER_CONFIRMED'),
        occurred_at TEXT NOT NULL,
        extraction_version TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_newsletter_analyses_content_hash
        ON newsletter_analyses(content_hash);
      CREATE INDEX IF NOT EXISTS idx_transactions_account_date
        ON transactions(account_id, booked_at);
      CREATE INDEX IF NOT EXISTS idx_balances_account_date
        ON balances(account_id, captured_at);
      CREATE INDEX IF NOT EXISTS idx_asset_market_snapshots_account_date
        ON asset_market_snapshots(source_id, account_id, valuation_date);
    `);
    const holdingColumns = new Set(
      (this.db.prepare("PRAGMA table_info(holdings)").all() as Array<{ name: string }>)
        .map((column) => column.name)
    );
    const additions: Array<[string, string]> = [
      ["price_atomic", "TEXT"],
      ["price_decimals", "INTEGER"],
      ["price_currency", "TEXT"],
      ["market_value_minor", "INTEGER"],
      ["market_value_currency", "TEXT"]
    ];
    for (const [name, type] of additions) {
      if (!holdingColumns.has(name)) {
        this.db.exec(`ALTER TABLE holdings ADD COLUMN ${name} ${type}`);
      }
    }
    const monthCloseColumns = new Set(
      (this.db.prepare("PRAGMA table_info(month_closes)").all() as Array<{ name: string }>)
        .map((column) => column.name)
    );
    if (!monthCloseColumns.has("snapshot_json")) {
      this.db.exec("ALTER TABLE month_closes ADD COLUMN snapshot_json TEXT");
    }
    if (!monthCloseColumns.has("checklist_json")) {
      this.db.exec("ALTER TABLE month_closes ADD COLUMN checklist_json TEXT");
    }
  }

  pensionRevisionByHash(documentHash: string): { revisionId: string; confirmedAt: string } | null {
    const row = this.db.prepare(`
      SELECT r.revision_id AS revision_id, r.confirmed_at AS confirmed_at
      FROM pension_revisions r
      JOIN pension_document_receipts d ON d.id=r.receipt_id
      WHERE d.document_hash=? LIMIT 1
    `).get(documentHash) as { revision_id: string; confirmed_at: string } | undefined;
    return row ? { revisionId: row.revision_id, confirmedAt: row.confirmed_at } : null;
  }

  activePensionFireAssumptions(): FireAssumptions | null {
    const row = this.db.prepare(`
      SELECT assumptions_json FROM pension_revisions
      WHERE status='USER_CONFIRMED' ORDER BY confirmed_at DESC, revision_id DESC LIMIT 1
    `).get() as { assumptions_json: string } | undefined;
    return row ? JSON.parse(row.assumptions_json) as FireAssumptions : null;
  }

  listPensionRevisions(): ConfirmedPensionRevision[] {
    const rows = this.db.prepare(`
      SELECT r.revision_id, d.document_hash, r.confirmed_at, d.extraction_version,
             r.fields_json, r.assumptions_json, r.impact_json, r.status
      FROM pension_revisions r JOIN pension_document_receipts d ON d.id=r.receipt_id
      ORDER BY r.confirmed_at DESC, r.revision_id DESC
    `).all() as Array<{
      revision_id: string; document_hash: string; confirmed_at: string; extraction_version: string;
      fields_json: string; assumptions_json: string; impact_json: string; status: "USER_CONFIRMED";
    }>;
    return rows.map((row) => ({
      revisionId: row.revision_id,
      documentHash: row.document_hash,
      confirmedAt: row.confirmed_at,
      extractionVersion: row.extraction_version,
      fields: JSON.parse(row.fields_json),
      assumptions: JSON.parse(row.assumptions_json),
      impact: JSON.parse(row.impact_json),
      status: row.status
    }));
  }

  confirmPensionRevision(preview: PensionPreviewSummary, revision: ConfirmedPensionRevision): {
    revision: ConfirmedPensionRevision;
    created: boolean;
  } {
    const existing = this.pensionRevisionByHash(preview.documentHash);
    if (existing) {
      const revisionRow = this.listPensionRevisions().find((item) => item.revisionId === existing.revisionId)!;
      return { revision: revisionRow, created: false };
    }
    const receiptId = `pension-receipt-${revision.revisionId.slice(-36)}`;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`
        INSERT INTO pension_document_receipts(
          id, document_hash, media_type, page_count, size_bytes, received_at,
          extraction_version, retention_mode, security_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'derived-only', 'PASSED')
      `).run(
        receiptId, preview.documentHash, preview.mediaType, preview.pageCount,
        preview.sizeBytes, preview.createdAt, preview.extractionVersion
      );
      this.db.prepare(`
        INSERT INTO pension_revisions(
          revision_id, receipt_id, confirmed_at, status, fields_json, assumptions_json, impact_json
        ) VALUES (?, ?, ?, 'USER_CONFIRMED', ?, ?, ?)
      `).run(
        revision.revisionId, receiptId, revision.confirmedAt,
        JSON.stringify(revision.fields), JSON.stringify(revision.assumptions), JSON.stringify(revision.impact)
      );
      this.db.prepare(`
        INSERT INTO pension_audit_events(revision_id, event, occurred_at, extraction_version)
        VALUES (?, 'USER_CONFIRMED', ?, ?)
      `).run(revision.revisionId, revision.confirmedAt, revision.extractionVersion);
      this.db.exec("COMMIT");
      return { revision, created: true };
    } catch (error) {
      this.db.exec("ROLLBACK");
      const raced = this.pensionRevisionByHash(preview.documentHash);
      if (raced) {
        const revisionRow = this.listPensionRevisions().find((item) => item.revisionId === raced.revisionId)!;
        return { revision: revisionRow, created: false };
      }
      throw error;
    }
  }

  sutorRevisionByHash(documentHash: string): { revisionId: string; confirmedAt: string } | null {
    const row = this.db.prepare(`
      SELECT r.revision_id, r.confirmed_at
      FROM sutor_revisions r JOIN sutor_document_receipts d ON d.id=r.receipt_id
      WHERE d.document_hash=? LIMIT 1
    `).get(documentHash) as { revision_id: string; confirmed_at: string } | undefined;
    return row ? { revisionId: row.revision_id, confirmedAt: row.confirmed_at } : null;
  }

  latestSutorStand(sourceId: string, accountId: string): SutorPreviousStand | null {
    const row = this.db.prepare(`
      SELECT captured_at, amount_minor FROM balances
      WHERE source_id=? AND account_id=?
      ORDER BY captured_at DESC LIMIT 1
    `).get(sourceId, accountId) as { captured_at: string; amount_minor: number | bigint } | undefined;
    return row ? {
      statementDate: row.captured_at.slice(0, 10),
      contractValueMinor: String(row.amount_minor)
    } : null;
  }

  listSutorRevisions(): ConfirmedSutorRevision[] {
    const rows = this.db.prepare(`
      SELECT r.revision_id, d.document_hash, r.confirmed_at, d.extraction_version,
             r.statement_date, r.derived_json, r.provenance_json,
             r.before_after_json, r.reconciliation_status, r.status
      FROM sutor_revisions r JOIN sutor_document_receipts d ON d.id=r.receipt_id
      ORDER BY r.statement_date DESC, r.confirmed_at DESC
    `).all() as Array<Record<string, string>>;
    return rows.map((row) => {
      const derived = JSON.parse(row.derived_json) as Pick<ConfirmedSutorRevision,
        "documentType" | "positionCount" | "totalMarketValueMinor" | "cashMinor" | "contractValueMinor">;
      const beforeAfter = JSON.parse(row.before_after_json) as Pick<ConfirmedSutorRevision, "previous" | "deltaMinor">;
      return {
        revisionId: row.revision_id,
        documentHash: row.document_hash,
        confirmedAt: row.confirmed_at,
        extractionVersion: row.extraction_version,
        statementDate: row.statement_date,
        ...derived,
        ...beforeAfter,
        provenance: JSON.parse(row.provenance_json),
        reconciliation: row.reconciliation_status as "SYNCED" | "PENDING",
        status: row.status as "USER_CONFIRMED"
      };
    });
  }

  confirmSutorRevision(preview: StoredSutorPreview, revision: ConfirmedSutorRevision): {
    revision: ConfirmedSutorRevision;
    created: boolean;
  } {
    const byHash = this.sutorRevisionByHash(preview.documentHash);
    if (byHash) {
      return { revision: this.listSutorRevisions().find((item) => item.revisionId === byHash.revisionId)!, created: false };
    }
    const sameDate = this.listSutorRevisions().find((item) => item.statementDate === revision.statementDate);
    if (sameDate) {
      if (sameDate.contractValueMinor === revision.contractValueMinor
        && sameDate.positionCount === revision.positionCount) return { revision: sameDate, created: false };
      throw new Error("SUTOR_SAME_DATE_CONFLICT");
    }
    const receiptId = `sutor-receipt-${revision.revisionId.slice(-36)}`;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`
        INSERT INTO sutor_document_receipts(
          id, document_hash, media_type, page_count, size_bytes, received_at,
          extraction_version, retention_mode, security_status
        ) VALUES (?, ?, 'application/pdf', ?, ?, ?, ?, 'derived-only', 'PASSED')
      `).run(receiptId, preview.documentHash, preview.pageCount, preview.sizeBytes,
        preview.createdAt, preview.extractionVersion);
      this.db.prepare(`
        INSERT INTO sutor_revisions(
          revision_id, receipt_id, statement_date, confirmed_at, status,
          derived_json, provenance_json, before_after_json, reconciliation_status
        ) VALUES (?, ?, ?, ?, 'USER_CONFIRMED', ?, ?, ?, ?)
      `).run(
        revision.revisionId, receiptId, revision.statementDate, revision.confirmedAt,
        JSON.stringify({
          documentType: revision.documentType,
          positionCount: revision.positionCount,
          totalMarketValueMinor: revision.totalMarketValueMinor,
          cashMinor: revision.cashMinor,
          contractValueMinor: revision.contractValueMinor
        }),
        JSON.stringify(revision.provenance),
        JSON.stringify({ previous: revision.previous, deltaMinor: revision.deltaMinor }),
        revision.reconciliation
      );
      this.db.prepare(`
        INSERT INTO sutor_audit_events(revision_id,event,occurred_at,extraction_version)
        VALUES (?,'USER_CONFIRMED',?,?)
      `).run(revision.revisionId, revision.confirmedAt, revision.extractionVersion);
      this.db.exec("COMMIT");
      return { revision, created: true };
    } catch (error) {
      this.db.exec("ROLLBACK");
      const raced = this.sutorRevisionByHash(preview.documentHash);
      if (raced) return {
        revision: this.listSutorRevisions().find((item) => item.revisionId === raced.revisionId)!,
        created: false
      };
      throw error;
    }
  }

  hasNewsletterAnalysis(messageId: string, contentHash: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM newsletter_analyses
      WHERE message_id = ? OR content_hash = ? LIMIT 1
    `).get(messageId, contentHash));
  }

  saveNewsletterAnalysis(analysis: NewsletterAnalysis): NewsletterAnalysis {
    this.db.prepare(`
      INSERT INTO newsletter_analyses(
        message_id, inbox_id, sender, subject, received_at, content_hash,
        model, payload_json, state, analyzed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET
        inbox_id=excluded.inbox_id,
        sender=excluded.sender,
        subject=excluded.subject,
        received_at=excluded.received_at,
        content_hash=excluded.content_hash,
        model=excluded.model,
        payload_json=excluded.payload_json,
        state=excluded.state,
        analyzed_at=excluded.analyzed_at
    `).run(
      analysis.messageId,
      analysis.inboxId,
      analysis.sender,
      analysis.subject,
      analysis.receivedAt,
      analysis.contentHash,
      analysis.model,
      JSON.stringify(analysis),
      analysis.state,
      analysis.analyzedAt
    );
    return analysis;
  }

  listNewsletterAnalyses(limit = 100): NewsletterAnalysis[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.db.prepare(`
      SELECT payload_json FROM newsletter_analyses
      ORDER BY received_at DESC, analyzed_at DESC LIMIT ?
    `).all(safeLimit) as Array<{ payload_json: string }>;
    return rows.map((row) => JSON.parse(row.payload_json) as NewsletterAnalysis);
  }

  updateNewsletterAnalysisState(messageId: string, state: "UNREVIEWED" | "REVIEWED" | "DISMISSED"): NewsletterAnalysis | null {
    const row = this.db.prepare("SELECT payload_json FROM newsletter_analyses WHERE message_id = ?")
      .get(messageId) as { payload_json: string } | undefined;
    if (!row) return null;
    const analysis = JSON.parse(row.payload_json) as NewsletterAnalysis;
    const updated = { ...analysis, state };
    this.db.prepare("UPDATE newsletter_analyses SET state = ?, payload_json = ? WHERE message_id = ?")
      .run(state, JSON.stringify(updated), messageId);
    return updated;
  }

  dismissStaleNewsletterAnalyses(olderThanIso: string): number {
    const rows = this.db.prepare(`
      SELECT message_id, payload_json FROM newsletter_analyses
      WHERE state = 'UNREVIEWED' AND received_at < ?
    `).all(olderThanIso) as Array<{ message_id: string; payload_json: string }>;
    if (rows.length === 0) return 0;
    const stmt = this.db.prepare("UPDATE newsletter_analyses SET state = 'DISMISSED', payload_json = ? WHERE message_id = ?");
    for (const row of rows) {
      const parsed = JSON.parse(row.payload_json) as NewsletterAnalysis;
      stmt.run(JSON.stringify({ ...parsed, state: "DISMISSED" }), row.message_id);
    }
    return rows.length;
  }

  hasDepotSettlementBookingSince(sinceIso: string | null | undefined): boolean {
    const cutoffDate = sinceIso ? String(sinceIso).slice(0, 10) : "1970-01-01";
    const rows = this.db.prepare(`
      SELECT payee, memo FROM transactions
      WHERE booked_at >= ?
      ORDER BY booked_at DESC LIMIT 500
    `).all(cutoffDate) as Array<{ payee: string | null; memo: string | null }>;
    const pattern = /\b(?:wertpapier|wp-?abrechnung|wp-?kauf|wp-?verkauf|sparplan|depot|dividende|ausschuettung|ausschüttung|etf|fonds)\b/i;
    return rows.some((row) => pattern.test(`${row.payee ?? ""} ${row.memo ?? ""}`));
  }

  assetAccountSources(): Map<string, string> {
    const rows = this.db.prepare(`
      SELECT account_id, min(source_id) AS source_id
      FROM (
        SELECT account_id, source_id FROM balances
        UNION ALL
        SELECT account_id, source_id FROM holdings
      )
      GROUP BY account_id
    `).all() as Array<{ account_id: string; source_id: string }>;
    return new Map(rows.map((row) => [row.account_id, row.source_id]));
  }

  upsertAssetMarketSnapshots(items: Array<{
    valuationDate: string;
    sourceId: string;
    accountId: string;
    capturedAt: string;
    amountMinor: number;
  }>): number {
    const stmt = this.db.prepare(`
      INSERT INTO asset_market_snapshots(
        valuation_date, source_id, account_id, captured_at, amount_minor, currency, provider
      ) VALUES (?, ?, ?, ?, ?, 'EUR', 'Ghostfolio')
      ON CONFLICT(valuation_date, source_id, account_id) DO UPDATE SET
        captured_at=excluded.captured_at,
        amount_minor=excluded.amount_minor
    `);
    let changed = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const item of items) {
        const result = stmt.run(
          item.valuationDate,
          item.sourceId,
          item.accountId,
          item.capturedAt,
          item.amountMinor
        );
        changed += Number(result.changes);
      }
      this.db.exec("COMMIT");
      return changed;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  latestAssetMarketSnapshotDate(): string | undefined {
    const row = this.db.prepare(`
      SELECT max(valuation_date) AS valuation_date FROM asset_market_snapshots
    `).get() as { valuation_date?: string | null } | undefined;
    return row?.valuation_date ?? undefined;
  }

  registerSource(id: string, kind: string, enabled: boolean): void {
    this.db.prepare(`
      INSERT INTO sources(id, kind, enabled, state)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, enabled=excluded.enabled
    `).run(id, kind, enabled ? 1 : 0, enabled ? "READY" : "DISABLED");
  }

  beginRun(sourceId: string): number {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE sources SET state='RUNNING', last_attempt_at=?, message=NULL WHERE id=?
    `).run(now, sourceId);
    return Number(this.db.prepare(`
      INSERT INTO sync_runs(source_id, started_at, state) VALUES (?, ?, 'RUNNING')
    `).run(sourceId, now).lastInsertRowid);
  }

  finishRun(
    runId: number,
    sourceId: string,
    state: SyncState,
    message: string,
    counts: Record<string, number> = {}
  ): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE sync_runs SET finished_at=?, state=?, message=?, counts_json=? WHERE id=?
    `).run(now, state, message, JSON.stringify(counts), runId);
    this.db.prepare(`
      UPDATE sources SET state=?, message=?,
        last_success_at=CASE WHEN ?='SUCCESS' THEN ? ELSE last_success_at END
      WHERE id=?
    `).run(state, message, state, now, sourceId);
  }

  recordRaw(hash: string, sourceId: string, mediaType: string, relativePath: string): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO raw_objects(hash, source_id, fetched_at, media_type, relative_path)
      VALUES (?, ?, ?, ?, ?)
    `).run(hash, sourceId, new Date().toISOString(), mediaType, relativePath);
  }

  importTransactions(items: NormalizedTransaction[]): number {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO transactions(
        source_id, source_transaction_id, account_id, booked_at, value_at,
        amount_minor, currency, payee, memo, category, owner, counterparty_iban,
        internal_transfer_id, raw_hash, identity_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let inserted = 0;
    this.db.exec("SAVEPOINT import_transactions");
    try {
      for (const item of items) {
        const identity = item.sourceTransactionId
          ? `${item.sourceId}:id:${item.sourceTransactionId}`
          : `${item.sourceId}:hash:${item.rawHash}:${item.accountId}:${item.bookedAt}:${item.amountMinor}`;
        const result = stmt.run(
          item.sourceId, item.sourceTransactionId ?? null, item.accountId,
          item.bookedAt, item.valueAt ?? null, item.amountMinor, item.currency,
          item.payee ?? null, item.memo ?? null, item.category ?? null,
          item.owner ?? null, item.counterpartyIban ?? null,
          item.internalTransferId ?? null, item.rawHash, identity
        );
        inserted += Number(result.changes);
      }
      this.db.exec("RELEASE import_transactions");
      return inserted;
    } catch (error) {
      this.db.exec("ROLLBACK TO import_transactions; RELEASE import_transactions");
      throw error;
    }
  }

  importBalances(items: NormalizedBalance[]): number {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO balances(
        source_id, account_id, captured_at, amount_minor, currency, owner, raw_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id, account_id, captured_at, raw_hash) DO UPDATE SET
        amount_minor=excluded.amount_minor,
        currency=excluded.currency,
        owner=excluded.owner
    `);
    let inserted = 0;
    for (const item of items) {
      inserted += Number(stmt.run(
        item.sourceId, item.accountId, item.capturedAt, item.amountMinor,
        item.currency, item.owner ?? null, item.rawHash
      ).changes);
    }
    return inserted;
  }

  importHoldings(items: NormalizedHolding[]): number {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO holdings(
        source_id, account_id, captured_at, symbol, name, quantity_atomic,
        atomic_decimals, price_minor, currency, price_atomic, price_decimals,
        price_currency, market_value_minor, market_value_currency, owner, raw_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let inserted = 0;
    for (const item of items) {
      inserted += Number(stmt.run(
        item.sourceId, item.accountId, item.capturedAt, item.symbol,
        item.name ?? null, item.quantityAtomic, item.atomicDecimals,
        item.priceMinor ?? null, item.currency ?? null,
        item.priceAtomic ?? null, item.priceDecimals ?? null,
        item.priceCurrency ?? null, item.marketValueMinor ?? null,
        item.marketValueCurrency ?? null, item.owner ?? null, item.rawHash
      ).changes);
    }
    return inserted;
  }

  importActivities(items: NormalizedActivity[]): number {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO investment_activities(
        source_id, source_activity_id, account_id, occurred_at, type, symbol,
        quantity_atomic, atomic_decimals, amount_minor, currency, fee_minor,
        note, raw_hash, identity_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let inserted = 0;
    for (const item of items) {
      const identity = item.sourceActivityId
        ? `${item.sourceId}:id:${item.sourceActivityId}`
        : `${item.sourceId}:hash:${item.rawHash}:${item.accountId}:${item.occurredAt}:${item.type}`;
      if (item.type === 'DEPOT_RECE' || item.type === 'DEPOT_DELI') {
        const existing = this.db.prepare('SELECT account_id, occurred_at, type, symbol, quantity_atomic, atomic_decimals, amount_minor, currency FROM investment_activities WHERE identity_key=?').get(identity);
        if (existing && (existing.account_id !== item.accountId || existing.occurred_at !== item.occurredAt
          || existing.type !== item.type || existing.symbol !== item.symbol
          || existing.quantity_atomic !== item.quantityAtomic || existing.atomic_decimals !== item.atomicDecimals
          || (existing.amount_minor === null ? null : String(existing.amount_minor)) !== (item.amountMinor === undefined ? null : String(item.amountMinor))
          || existing.currency !== (item.currency ?? null))) {
          throw new Error('Widersprüchlicher Depotumsatz mit bestehender Bankreferenz; Prüfung erforderlich');
        }
      }
      inserted += Number(stmt.run(
        item.sourceId, item.sourceActivityId ?? null, item.accountId,
        item.occurredAt, item.type, item.symbol ?? null,
        item.quantityAtomic ?? null, item.atomicDecimals ?? null,
        item.amountMinor ?? null, item.currency ?? null, item.feeMinor ?? null,
        item.note ?? null, item.rawHash, identity
      ).changes);
    }
    return inserted;
  }

  manualSnapshotState(
    sourceId: string,
    bundle: ImportBundle
  ): "new" | "equivalent" | "conflict" {
    const balance = bundle.balances?.[0];
    if (!balance) throw new Error("Manueller Snapshot enthält keinen Gesamtwert");
    const holdings = bundle.holdings ?? [];
    const existingBalances = this.db.prepare(`
      SELECT amount_minor, currency, owner
      FROM balances
      WHERE source_id=? AND account_id=? AND captured_at=?
    `).all(sourceId, balance.accountId, balance.capturedAt) as Array<{
      amount_minor: number | bigint;
      currency: string;
      owner: string | null;
    }>;
    const existingHoldings = this.db.prepare(`
      SELECT symbol, name, quantity_atomic, atomic_decimals, price_minor,
        currency, price_atomic, price_decimals, price_currency,
        market_value_minor, market_value_currency, owner
      FROM holdings
      WHERE source_id=? AND account_id=? AND captured_at=?
    `).all(sourceId, balance.accountId, balance.capturedAt) as Array<
      Record<string, string | number | bigint | null>
    >;
    if (existingBalances.length === 0 && existingHoldings.length === 0) return "new";

    const same = (
      left: string | number | bigint | null | undefined,
      right: string | number | bigint | null | undefined
    ) => String(left ?? "") === String(right ?? "");
    const balanceMatches = existingBalances.some((row) =>
      same(row.amount_minor, balance.amountMinor)
      && row.currency === balance.currency
      && same(row.owner, balance.owner)
    );
    const symbols = new Set(holdings.map((holding) => holding.symbol));
    const existingSymbols = new Set(
      existingHoldings.map((holding) => String(holding.symbol))
    );
    const holdingsMatch = symbols.size === existingSymbols.size
      && [...symbols].every((symbol) => existingSymbols.has(symbol))
      && holdings.every((holding) => existingHoldings.some((row) =>
        row.symbol === holding.symbol
        && same(row.name, holding.name)
        && same(row.quantity_atomic, holding.quantityAtomic)
        && same(row.atomic_decimals, holding.atomicDecimals)
        && same(row.price_minor, holding.priceMinor)
        && same(row.currency, holding.currency)
        && same(row.price_atomic, holding.priceAtomic)
        && same(row.price_decimals, holding.priceDecimals)
        && same(row.price_currency, holding.priceCurrency)
        && same(row.market_value_minor, holding.marketValueMinor)
        && same(row.market_value_currency, holding.marketValueCurrency)
        && same(row.owner, holding.owner)
      ));
    return balanceMatches && holdingsMatch ? "equivalent" : "conflict";
  }

  listSources(): Record<string, unknown>[] {
    return this.db.prepare(`
      SELECT id, kind, enabled, state, message, last_attempt_at, last_success_at, next_due_at
      FROM sources ORDER BY id
    `).all() as Record<string, unknown>[];
  }

  latestBalanceCapturedAt(sourceId: string): string | undefined {
    const row = this.db.prepare(`
      SELECT max(captured_at) AS captured_at FROM balances WHERE source_id=?
    `).get(sourceId) as { captured_at: string | null } | undefined;
    return row?.captured_at ?? undefined;
  }

  query(sql: string): Record<string, unknown>[] {
    return this.db.prepare(sql).all() as Record<string, unknown>[];
  }

  getSetting(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM settings WHERE key=?").get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare(`
      INSERT INTO settings(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `).run(key, value);
  }

  listRecurringExpenseDecisions(): RecurringExpenseDecisionRecord[] {
    const rows = this.db.prepare(`
      SELECT candidate_key, decision, evidence_hash, fingerprint_version,
        created_at, updated_at
      FROM recurring_expense_decisions
      ORDER BY candidate_key
    `).all() as Array<{
      candidate_key: string;
      decision: RecurringExpenseDecision;
      evidence_hash: string;
      fingerprint_version: number;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      candidateKey: row.candidate_key,
      decision: row.decision,
      evidenceHash: row.evidence_hash,
      fingerprintVersion: row.fingerprint_version,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  }

  setRecurringExpenseDecision(
    candidateKey: string,
    decision: RecurringExpenseDecision,
    evidenceHash: string,
    fingerprintVersion = 1,
    now = new Date()
  ): RecurringExpenseDecisionRecord {
    const timestamp = now.toISOString();
    this.db.prepare(`
      INSERT INTO recurring_expense_decisions(
        candidate_key, decision, evidence_hash, fingerprint_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(candidate_key) DO UPDATE SET
        decision=excluded.decision,
        evidence_hash=excluded.evidence_hash,
        fingerprint_version=excluded.fingerprint_version,
        updated_at=excluded.updated_at
    `).run(candidateKey, decision, evidenceHash, fingerprintVersion, timestamp, timestamp);
    return this.listRecurringExpenseDecisions()
      .find((row) => row.candidateKey === candidateKey)!;
  }

  listRecurringExpenseOptimizations(): RecurringExpenseOptimizationRecord[] {
    const rows = this.db.prepare(`
      SELECT candidate_key, evidence_hash, status, effective_date,
        expected_annual_savings_minor, priority, created_at, updated_at
      FROM recurring_expense_optimizations
      ORDER BY candidate_key
    `).all() as Array<{
      candidate_key: string;
      evidence_hash: string;
      status: RecurringExpenseOptimizationStatus;
      effective_date: string | null;
      expected_annual_savings_minor: number | null;
      priority: RecurringExpenseOptimizationPriority | null;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      candidateKey: row.candidate_key,
      evidenceHash: row.evidence_hash,
      status: row.status,
      effectiveDate: row.effective_date,
      expectedAnnualSavingsMinor: row.expected_annual_savings_minor,
      priority: row.priority,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  }

  setRecurringExpenseOptimization(
    candidateKey: string,
    evidenceHash: string,
    status: RecurringExpenseOptimizationStatus,
    effectiveDate: string | null,
    expectedAnnualSavingsMinor: number | null,
    priority: RecurringExpenseOptimizationPriority | null,
    now = new Date()
  ): RecurringExpenseOptimizationRecord {
    const timestamp = now.toISOString();
    this.db.prepare(`
      INSERT INTO recurring_expense_optimizations(
        candidate_key, evidence_hash, status, effective_date,
        expected_annual_savings_minor, priority, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(candidate_key) DO UPDATE SET
        evidence_hash=excluded.evidence_hash,
        status=excluded.status,
        effective_date=excluded.effective_date,
        expected_annual_savings_minor=excluded.expected_annual_savings_minor,
        priority=excluded.priority,
        updated_at=excluded.updated_at
    `).run(
      candidateKey,
      evidenceHash,
      status,
      effectiveDate,
      expectedAnnualSavingsMinor,
      priority,
      timestamp,
      timestamp
    );
    return this.listRecurringExpenseOptimizations()
      .find((row) => row.candidateKey === candidateKey)!;
  }

  listMerchantAliases(): Array<{ fromKey: string; toLabel: string; createdAt: string; updatedAt: string }> {
    const rows = this.db.prepare(`
      SELECT from_key, to_label, created_at, updated_at
      FROM merchant_aliases
      ORDER BY to_label, from_key
    `).all() as Array<{
      from_key: string;
      to_label: string;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      fromKey: row.from_key,
      toLabel: row.to_label,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  }

  setMerchantAlias(fromKey: string, toLabel: string, now = new Date()): { fromKey: string; toLabel: string } {
    const timestamp = now.toISOString();
    this.db.prepare(`
      INSERT INTO merchant_aliases(from_key, to_label, created_at, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(from_key) DO UPDATE SET
        to_label=excluded.to_label,
        updated_at=excluded.updated_at
    `).run(fromKey, toLabel, timestamp, timestamp);
    return { fromKey, toLabel };
  }

  listMerchantRules(): Array<{ pattern: string; label: string }> {
    const rows = this.db.prepare(`
      SELECT pattern, label
      FROM merchant_rules
      ORDER BY label, pattern
    `).all() as Array<{ pattern: string; label: string }>;
    return rows;
  }

  setMerchantRule(pattern: string, label: string, now = new Date()): { pattern: string; label: string } {
    const timestamp = now.toISOString();
    this.db.prepare(`
      INSERT INTO merchant_rules(pattern, label, created_at, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(pattern) DO UPDATE SET
        label=excluded.label,
        updated_at=excluded.updated_at
    `).run(pattern, label, timestamp, timestamp);
    return { pattern, label };
  }

  deleteMerchantRule(pattern: string): boolean {
    return this.db.prepare(`DELETE FROM merchant_rules WHERE pattern = ?`).run(pattern).changes > 0;
  }

  listLifeEvents(): LifeEvent[] {
    return this.db.prepare(`
      SELECT id, name, start_month AS startMonth, monthly_change_minor AS monthlyChangeMinor, created_at AS createdAt
      FROM life_events ORDER BY start_month, name
    `).all() as unknown as LifeEvent[];
  }

  saveLifeEvent(event: LifeEvent): LifeEvent {
    this.db.prepare(`
      INSERT INTO life_events(id, name, start_month, monthly_change_minor, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name,
        start_month=excluded.start_month,
        monthly_change_minor=excluded.monthly_change_minor
    `).run(event.id, event.name, event.startMonth, event.monthlyChangeMinor, event.createdAt);
    return event;
  }

  deleteLifeEvent(id: string): boolean {
    return this.db.prepare(`DELETE FROM life_events WHERE id = ?`).run(id).changes > 0;
  }

  listMonthCloses(): Array<{
    month: string;
    note: string;
    closedAt: string;
    snapshot: Record<string, number> | null;
    checklist: { payrollReviewed: boolean; cardReviewed: boolean } | null;
  }> {
    const rows = this.db.prepare(`
      SELECT month, note, closed_at AS closedAt, snapshot_json AS snapshotJson,
        checklist_json AS checklistJson
      FROM month_closes ORDER BY month DESC
    `).all() as Array<{
      month: string;
      note: string;
      closedAt: string;
      snapshotJson: string | null;
      checklistJson: string | null;
    }>;
    return rows.map((row) => ({
      month: row.month,
      note: row.note,
      closedAt: row.closedAt,
      snapshot: row.snapshotJson ? JSON.parse(row.snapshotJson) as Record<string, number> : null,
      checklist: row.checklistJson ? JSON.parse(row.checklistJson) as { payrollReviewed: boolean; cardReviewed: boolean } : null
    }));
  }

  closeMonth(
    month: string,
    note: string,
    snapshot: Record<string, number>,
    checklist: { payrollReviewed: boolean; cardReviewed: boolean },
    now = new Date()
  ) {
    const closedAt = now.toISOString();
    this.db.prepare(`
      INSERT INTO month_closes(month, note, closed_at, snapshot_json, checklist_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(month) DO UPDATE SET note=excluded.note, closed_at=excluded.closed_at,
        snapshot_json=excluded.snapshot_json, checklist_json=excluded.checklist_json
    `).run(month, note.slice(0, 200), closedAt, JSON.stringify(snapshot), JSON.stringify(checklist));
    return { month, note: note.slice(0, 200), closedAt, snapshot, checklist };
  }

  listNamedScenarios(): NamedScenario[] {
    const rows = this.db.prepare(`
      SELECT payload FROM named_scenarios ORDER BY updated_at DESC, name
    `).all() as Array<{ payload: string }>;
    return rows.map((row) => parseNamedScenario(JSON.parse(row.payload)));
  }

  saveNamedScenario(scenario: NamedScenario): NamedScenario {
    this.db.prepare(`
      INSERT INTO named_scenarios(id, name, payload, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name,
        payload=excluded.payload,
        updated_at=excluded.updated_at
    `).run(scenario.id, scenario.name, JSON.stringify(scenario), scenario.createdAt, scenario.updatedAt);
    return scenario;
  }

  deleteNamedScenario(id: string): boolean {
    const result = this.db.prepare(`DELETE FROM named_scenarios WHERE id = ?`).run(id);
    return result.changes > 0;
  }

  saveTransactionAiSuggestion(record: TransactionAiSuggestionRecord): TransactionAiSuggestionRecord {
    this.db.prepare(`
      INSERT INTO transaction_ai_suggestions(
        line_id, fingerprint, category_key, category_label, payee_suggestion,
        confidence, confidence_level, reason, model, status,
        analyzed_at, auto_applied_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(line_id) DO UPDATE SET
        fingerprint=excluded.fingerprint,
        category_key=excluded.category_key,
        category_label=excluded.category_label,
        payee_suggestion=excluded.payee_suggestion,
        confidence=excluded.confidence,
        confidence_level=excluded.confidence_level,
        reason=excluded.reason,
        model=excluded.model,
        status=excluded.status,
        analyzed_at=excluded.analyzed_at,
        auto_applied_at=excluded.auto_applied_at,
        updated_at=excluded.updated_at
    `).run(
      record.lineId,
      record.fingerprint,
      record.categoryKey,
      record.categoryLabel,
      record.payeeSuggestion,
      Math.max(0, Math.min(100, Math.round(record.confidence))),
      record.confidenceLevel,
      record.reason.slice(0, 240),
      record.model.slice(0, 80),
      record.status,
      record.analyzedAt,
      record.autoAppliedAt,
      record.updatedAt
    );
    return record;
  }

  getTransactionAiSuggestion(lineId: string): TransactionAiSuggestionRecord | null {
    const row = this.db.prepare(`
      SELECT line_id AS lineId, fingerprint, category_key AS categoryKey,
        category_label AS categoryLabel, payee_suggestion AS payeeSuggestion,
        confidence, confidence_level AS confidenceLevel, reason, model, status,
        analyzed_at AS analyzedAt, auto_applied_at AS autoAppliedAt, updated_at AS updatedAt
      FROM transaction_ai_suggestions WHERE line_id = ?
    `).get(lineId) as TransactionAiSuggestionRecord | undefined;
    return row ?? null;
  }

  listTransactionAiSuggestions(options?: {
    statuses?: TransactionAiSuggestionStatus[];
    limit?: number;
  }): TransactionAiSuggestionRecord[] {
    const limit = Math.max(1, Math.min(2000, options?.limit ?? 500));
    const statuses = options?.statuses?.filter(Boolean) ?? [];
    if (statuses.length > 0) {
      const placeholders = statuses.map(() => "?").join(",");
      return this.db.prepare(`
        SELECT line_id AS lineId, fingerprint, category_key AS categoryKey,
          category_label AS categoryLabel, payee_suggestion AS payeeSuggestion,
          confidence, confidence_level AS confidenceLevel, reason, model, status,
          analyzed_at AS analyzedAt, auto_applied_at AS autoAppliedAt, updated_at AS updatedAt
        FROM transaction_ai_suggestions
        WHERE status IN (${placeholders})
        ORDER BY updated_at DESC
        LIMIT ?
      `).all(...statuses, limit) as unknown as TransactionAiSuggestionRecord[];
    }
    return this.db.prepare(`
      SELECT line_id AS lineId, fingerprint, category_key AS categoryKey,
        category_label AS categoryLabel, payee_suggestion AS payeeSuggestion,
        confidence, confidence_level AS confidenceLevel, reason, model, status,
        analyzed_at AS analyzedAt, auto_applied_at AS autoAppliedAt, updated_at AS updatedAt
      FROM transaction_ai_suggestions
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(limit) as unknown as TransactionAiSuggestionRecord[];
  }

  markTransactionAiSuggestionStatus(
    lineId: string,
    status: TransactionAiSuggestionStatus,
    autoAppliedAt?: string | null,
    now = new Date()
  ): boolean {
    const updatedAt = now.toISOString();
    const res = autoAppliedAt !== undefined
      ? this.db.prepare(`
          UPDATE transaction_ai_suggestions
          SET status = ?, auto_applied_at = ?, updated_at = ?
          WHERE line_id = ?
        `).run(status, autoAppliedAt, updatedAt, lineId)
      : this.db.prepare(`
          UPDATE transaction_ai_suggestions
          SET status = ?, updated_at = ?
          WHERE line_id = ?
        `).run(status, updatedAt, lineId);
    return res.changes > 0;
  }

  upsertAmazonOrders(orders: AmazonOrderRecord[]): { inserted: number; updated: number; total: number } {
    if (orders.length === 0) return { inserted: 0, updated: 0, total: this.countAmazonOrders() };
    let inserted = 0;
    let updated = 0;
    this.atomic(() => {
      const check = this.db.prepare(`
        SELECT id FROM amazon_orders WHERE order_id = ? AND amount_minor = ? AND order_date = ?
      `);
      const insert = this.db.prepare(`
        INSERT INTO amazon_orders(
          id, order_id, order_date, amount_minor, currency,
          items_json, summary, source, source_ref, imported_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(order_id, amount_minor, order_date) DO UPDATE SET
          items_json=CASE WHEN excluded.items_json != '[]' THEN excluded.items_json ELSE amazon_orders.items_json END,
          summary=CASE WHEN excluded.summary != 'Amazon-Bestellung' THEN excluded.summary ELSE amazon_orders.summary END,
          source=excluded.source,
          source_ref=COALESCE(excluded.source_ref, amazon_orders.source_ref),
          imported_at=excluded.imported_at
      `);
      for (const order of orders) {
        const exists = check.get(order.orderId, order.amountMinor, order.orderDate);
        insert.run(
          order.id,
          order.orderId,
          order.orderDate,
          Math.round(order.amountMinor),
          (order.currency || "EUR").toUpperCase().slice(0, 6),
          JSON.stringify(order.items.slice(0, 20)),
          order.summary.slice(0, 220),
          order.source,
          order.sourceRef ?? null,
          order.importedAt
        );
        if (exists) updated += 1;
        else inserted += 1;
      }
    });
    return { inserted, updated, total: this.countAmazonOrders() };
  }

  listAmazonOrders(options?: { sinceDate?: string; limit?: number }): AmazonOrderRecord[] {
    const limit = Math.max(1, Math.min(5000, options?.limit ?? 1500));
    const rows = options?.sinceDate
      ? this.db.prepare(`
          SELECT id, order_id AS orderId, order_date AS orderDate, amount_minor AS amountMinor,
            currency, items_json AS itemsJson, summary, source, source_ref AS sourceRef,
            imported_at AS importedAt
          FROM amazon_orders
          WHERE order_date >= ?
          ORDER BY order_date DESC
          LIMIT ?
        `).all(options.sinceDate, limit)
      : this.db.prepare(`
          SELECT id, order_id AS orderId, order_date AS orderDate, amount_minor AS amountMinor,
            currency, items_json AS itemsJson, summary, source, source_ref AS sourceRef,
            imported_at AS importedAt
          FROM amazon_orders
          ORDER BY order_date DESC
          LIMIT ?
        `).all(limit);
    return (rows as Array<{
      id: string; orderId: string; orderDate: string; amountMinor: number; currency: string;
      itemsJson: string; summary: string; source: AmazonOrderRecord["source"];
      sourceRef: string | null; importedAt: string;
    }>).map((row) => ({
      id: row.id,
      orderId: row.orderId,
      orderDate: row.orderDate,
      amountMinor: Number(row.amountMinor),
      currency: row.currency,
      items: (() => { try { const parsed = JSON.parse(row.itemsJson); return Array.isArray(parsed) ? parsed.map(String) : []; } catch { return []; } })(),
      summary: row.summary,
      source: row.source,
      sourceRef: row.sourceRef,
      importedAt: row.importedAt
    }));
  }

  countAmazonOrders(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM amazon_orders").get() as { count: number };
    return Number(row?.count ?? 0);
  }

  hasAmazonOrderSourceRef(sourceRef: string): boolean {
    const row = this.db.prepare("SELECT 1 AS found FROM amazon_orders WHERE source_ref = ? LIMIT 1").get(sourceRef) as { found?: number } | undefined;
    return Boolean(row?.found);
  }

  close(): void {
    this.db.close();
  }
}
