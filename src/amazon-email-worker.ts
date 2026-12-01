import { pathToFileURL } from "node:url";
import { AgentMailClient } from "agentmail";
import { loadConfig, paths, readSecret } from "./config.js";
import { FinanceDatabase } from "./database.js";
import { newsletterPlainText } from "./newsletter-content.js";
import { parseAmazonOrderEmail } from "./amazon-orders.js";
import type { AmazonOrderRecord } from "./types.js";

export interface AmazonEmailWorkerOptions {
  inboxId: string;
  days?: number;
  limit?: number;
}

export interface AmazonEmailWorkerSummary {
  inspected: number;
  skippedExisting: number;
  parsed: number;
  inserted: number;
  updated: number;
  totalOrders: number;
}

export async function runAmazonEmailWorker(
  options: AmazonEmailWorkerOptions
): Promise<AmazonEmailWorkerSummary> {
  const apiKey = readSecret("agentmail-api-key");
  if (!apiKey) throw new Error("Agent-Mail-Secret fehlt");

  const db = new FinanceDatabase(`${paths.data}/finance.sqlite`);
  const mail = new AgentMailClient({ apiKey });
  const days = Math.max(1, Math.min(365, options.days ?? 30));
  const limit = Math.max(1, Math.min(300, options.limit ?? 100));
  const after = new Date(Date.now() - days * 86_400_000);

  let inspected = 0;
  let skippedExisting = 0;
  const collected: AmazonOrderRecord[] = [];

  try {
    const listed = [];
    let pageToken: string | undefined;
    do {
      const page = await mail.inboxes.messages.search(options.inboxId, {
        q: "amazon",
        limit: Math.min(limit, 100),
        after,
        pageToken
      });
      listed.push(...page.messages);
      pageToken = page.nextPageToken;
    } while (pageToken && listed.length < limit);

    for (const item of listed) {
      inspected += 1;
      const messageId = String(item.messageId);
      if (db.hasAmazonOrderSourceRef(messageId)) {
        skippedExisting += 1;
        continue;
      }
      const full = await mail.inboxes.messages.get(options.inboxId, messageId);
      const text = newsletterPlainText(full);
      if (!text) continue;

      const parsed = parseAmazonOrderEmail({
        messageId,
        sender: String(full.from ?? item.from ?? ""),
        subject: String(full.subject ?? ""),
        receivedAt: new Date(full.timestamp).toISOString(),
        text
      });
      if (parsed) collected.push(parsed);
    }

    const upsert = db.upsertAmazonOrders(collected);
    return {
      inspected,
      skippedExisting,
      parsed: collected.length,
      inserted: upsert.inserted,
      updated: upsert.updated,
      totalOrders: upsert.total
    };
  } finally {
    db.close();
  }
}

function parseCliArgs(argv: string[]): { days?: number; limit?: number } {
  const out: { days?: number; limit?: number } = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--days" && argv[i + 1]) out.days = Number(argv[++i]);
    else if (argv[i] === "--limit" && argv[i + 1]) out.limit = Number(argv[++i]);
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadConfig();
  const inboxId = (process.env.AMAZON_MAIL_INBOX_ID ?? process.env.AGENTMAIL_INBOX_ID ?? "").trim();
  if (!inboxId) {
    console.error("AMAZON_MAIL_INBOX_ID / AGENTMAIL_INBOX_ID fehlt");
    process.exitCode = 1;
  } else {
    const cli = parseCliArgs(process.argv.slice(2));
    runAmazonEmailWorker({
      inboxId,
      days: cli.days ?? Number(process.env.AMAZON_MAIL_DAYS ?? 30),
      limit: cli.limit ?? Number(process.env.AMAZON_MAIL_LIMIT ?? 100)
    })
      .then((summary) => console.log(JSON.stringify({ ok: true, ...summary })))
      .catch((error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      });
  }
}
