import { createHash } from "node:crypto";
import type { AmazonOrderRecord, AmazonOrderSource } from "./types.js";
import type { SpendingLine } from "./dashboard-spending.js";

const AMAZON_ORDER_ID_PATTERN = /\b(\d{3}-\d{7}-\d{7})\b/;
const AMAZON_MERCHANT_PATTERN = /\b(?:amazon|amzn)\b/i;

export interface AmazonOrderMatch {
  orderId: string;
  orderDate: string;
  summary: string;
  items: string[];
  matchKind: "order-id" | "amount-date";
  ambiguous: boolean;
  source: AmazonOrderSource;
}

function stableOrderRecordId(orderId: string, amountMinor: number, orderDate: string): string {
  const hash = createHash("sha256")
    .update(`${orderId}|${amountMinor}|${orderDate}`)
    .digest("hex")
    .slice(0, 16);
  return `amz-${hash}`;
}

export function cleanAmazonItemTitle(raw: string): string {
  const cleaned = String(raw ?? "")
    .replace(/\s+/g, " ")
    .replace(/^["'•*-]+\s*/, "")
    .replace(/["']+$/, "")
    .trim();
  if (cleaned.length <= 96) return cleaned;
  return `${cleaned.slice(0, 93).trimEnd()}…`;
}

export function summarizeAmazonItems(items: string[]): string {
  const unique = [...new Set(items.map(cleanAmazonItemTitle).filter(Boolean))];
  if (unique.length === 0) return "Amazon-Bestellung";
  if (unique.length === 1) return unique[0];
  if (unique.length === 2) return `${unique[0]} + ${unique[1]}`.slice(0, 180);
  return `${unique[0]} (+${unique.length - 1} weitere Artikel)`.slice(0, 180);
}

function parseMoneyMinor(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.round(raw * 100);
  }
  const text = String(raw ?? "")
    .replace(/\u00a0/g, " ")
    .replace(/(?:EUR|€|USD|\$|GBP|£)/gi, "")
    .trim();
  if (!text || /^not applicable$/i.test(text) || /^n\/a$/i.test(text)) return null;
  const cleaned = text.replace(/[^\d.,-]/g, "");
  if (!cleaned) return null;
  const lastComma = cleaned.lastIndexOf(",");
  const lastDot = cleaned.lastIndexOf(".");
  let normalized: string;
  if (lastComma > lastDot) {
    normalized = cleaned.replace(/\./g, "").replace(",", ".");
  } else if (lastDot > lastComma) {
    normalized = cleaned.replace(/,/g, "");
  } else {
    normalized = cleaned;
  }
  const num = Number(normalized);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100);
}

function parseOrderDateIso(raw: unknown): string | null {
  const text = String(raw ?? "").trim();
  if (!text || /^not applicable$/i.test(text)) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const de = /^(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(text);
  if (de) return `${de[3]}-${de[2].padStart(2, "0")}-${de[1].padStart(2, "0")}`;
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(text);
  if (us) return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return null;
}

function parseCsvRows(content: string): string[][] {
  const text = content.replace(/^\uFEFF/, "");
  // Detect delimiter from header line (; vs ,)
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const commaCount = (firstLine.match(/,/g) ?? []).length;
  const semiCount = (firstLine.match(/;/g) ?? []).length;
  const delimiter = semiCount > commaCount ? ";" : ",";

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\r") {
      continue;
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) rows.push(row);
  return rows;
}

function findHeaderIndex(headers: string[], candidates: string[]): number {
  const normalized = headers.map((h) => h.trim().toLocaleLowerCase("de-DE").replace(/[\s_-]+/g, ""));
  for (const cand of candidates) {
    const target = cand.toLocaleLowerCase("de-DE").replace(/[\s_-]+/g, "");
    const idx = normalized.indexOf(target);
    if (idx >= 0) return idx;
  }
  return -1;
}

/**
 * Parses official Amazon GDPR "Retail.OrderHistory.*.csv" as well as common
 * German/English order CSV exports. Groups rows by Order ID (and split shipments
 * when distinct shipment dates exist) so both full-order and partial-shipment
 * bank debits match cleanly.
 */
export function parseAmazonOrdersCsv(
  content: string,
  options: { sourceRef?: string | null; now?: Date } = {}
): AmazonOrderRecord[] {
  const rows = parseCsvRows(content);
  if (rows.length < 2) return [];
  const headers = rows[0];
  const idxOrderId = findHeaderIndex(headers, ["Order ID", "Order Number", "Bestellnummer", "order_number", "orderId"]);
  const idxOrderDate = findHeaderIndex(headers, ["Order Date", "Bestelldatum", "Order Placed Date", "order_placed_date", "Date", "Datum"]);
  const idxShipDate = findHeaderIndex(headers, ["Ship Date", "Shipment Date", "Versanddatum"]);
  const idxTotalOwed = findHeaderIndex(headers, ["Total Owed", "Grand Total", "Gesamtbetrag", "Endsumme", "Total", "Item Total", "Betrag", "grand_total", "Price"]);
  const idxUnitPrice = findHeaderIndex(headers, ["Unit Price", "Item Subtotal", "Einzelpreis", "Price"]);
  const idxUnitTax = findHeaderIndex(headers, ["Unit Price Tax", "Item Subtotal Tax", "Steuer"]);
  const idxShipping = findHeaderIndex(headers, ["Shipping Charge", "Versandkosten"]);
  const idxDiscount = findHeaderIndex(headers, ["Total Discounts", "Rabatt"]);
  const idxProduct = findHeaderIndex(headers, [
    "Product Name", "Item Description", "Product Description", "Item Titles",
    "Description", "Title", "Artikelname", "Artikelbeschreibung", "Produktname",
    "Bezeichnung", "Item Name", "Artikel", "Produkt", "Items", "Item(s)"
  ]);
  const idxCurrency = findHeaderIndex(headers, ["Currency", "Währung"]);
  const idxStatus = findHeaderIndex(headers, ["Order Status", "Status", "Bestellstatus"]);

  if (idxOrderId < 0 || idxOrderDate < 0) {
    throw new Error("CSV enthält keine erkannten Amazon-Spalten (Order ID / Order Date).");
  }

  interface GroupedOrder {
    orderId: string;
    orderDate: string;
    currency: string;
    totalMinor: number;
    items: string[];
    shipBuckets: Map<string, { shipDate: string; amountMinor: number; items: string[] }>;
  }

  const byOrder = new Map<string, GroupedOrder>();
  const importedAt = (options.now ?? new Date()).toISOString();

  for (let i = 1; i < rows.length; i += 1) {
    const r = rows[i];
    const orderId = (r[idxOrderId] ?? "").trim();
    if (!orderId) continue;
    const status = idxStatus >= 0 ? (r[idxStatus] ?? "").trim() : "";
    if (/cancelled|storniert/i.test(status)) continue;

    const orderDate = parseOrderDateIso(r[idxOrderDate]);
    if (!orderDate) continue;

    const shipDate = idxShipDate >= 0 ? parseOrderDateIso(r[idxShipDate]) : null;
    const currency = (idxCurrency >= 0 ? (r[idxCurrency] ?? "").trim() : "") || "EUR";
    const rawProductCell = idxProduct >= 0 ? String(r[idxProduct] ?? "") : "";
    const products = rawProductCell
      .split(/[;\r\n]+/)
      .map(cleanAmazonItemTitle)
      .filter((title) => title.length >= 2 && !/^\d+$/.test(title));

    let rowMinor = idxTotalOwed >= 0 ? parseMoneyMinor(r[idxTotalOwed]) : null;
    if (rowMinor === null && idxUnitPrice >= 0) {
      const unit = parseMoneyMinor(r[idxUnitPrice]) ?? 0;
      const tax = idxUnitTax >= 0 ? (parseMoneyMinor(r[idxUnitTax]) ?? 0) : 0;
      const ship = idxShipping >= 0 ? (parseMoneyMinor(r[idxShipping]) ?? 0) : 0;
      const disc = idxDiscount >= 0 ? (parseMoneyMinor(r[idxDiscount]) ?? 0) : 0;
      rowMinor = unit + tax + ship + disc;
    }
    if (rowMinor === null || rowMinor <= 0) continue;

    const group: GroupedOrder = byOrder.get(orderId) ?? {
      orderId,
      orderDate,
      currency,
      totalMinor: 0,
      items: [] as string[],
      shipBuckets: new Map()
    };
    group.totalMinor += rowMinor;
    for (const p of products) group.items.push(p);

    const bucketKey = shipDate || orderDate;
    const bucket = group.shipBuckets.get(bucketKey) ?? { shipDate: bucketKey, amountMinor: 0, items: [] };
    bucket.amountMinor += rowMinor;
    for (const p of products) bucket.items.push(p);
    group.shipBuckets.set(bucketKey, bucket);

    byOrder.set(orderId, group);
  }

  const results: AmazonOrderRecord[] = [];
  for (const group of byOrder.values()) {
    const summary = summarizeAmazonItems(group.items);
    results.push({
      id: stableOrderRecordId(group.orderId, group.totalMinor, group.orderDate),
      orderId: group.orderId,
      orderDate: group.orderDate,
      amountMinor: group.totalMinor,
      currency: group.currency,
      items: [...new Set(group.items)].slice(0, 20),
      summary,
      source: "csv",
      sourceRef: options.sourceRef ?? null,
      importedAt
    });
    // Also record split-shipment amounts if an order shipped across multiple dates
    if (group.shipBuckets.size > 1) {
      for (const bucket of group.shipBuckets.values()) {
        if (bucket.amountMinor <= 0 || bucket.amountMinor === group.totalMinor) continue;
        results.push({
          id: stableOrderRecordId(group.orderId, bucket.amountMinor, bucket.shipDate),
          orderId: group.orderId,
          orderDate: bucket.shipDate,
          amountMinor: bucket.amountMinor,
          currency: group.currency,
          items: [...new Set(bucket.items)].slice(0, 20),
          summary: summarizeAmazonItems(bucket.items),
          source: "csv",
          sourceRef: options.sourceRef ?? null,
          importedAt
        });
      }
    }
  }
  return results;
}

/**
 * Parses JSON exports from either alexdlaird/amazon-orders or generic arrays.
 */
export function parseAmazonOrdersJson(
  content: string,
  options: { sourceRef?: string | null; now?: Date } = {}
): AmazonOrderRecord[] {
  const parsed = JSON.parse(content) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === "object" && Array.isArray((parsed as { orders?: unknown[] }).orders)
        ? (parsed as { orders: unknown[] }).orders
        : null);
  if (!list) throw new Error("JSON muss ein Array oder ein Objekt mit 'orders'-Array enthalten.");

  const importedAt = (options.now ?? new Date()).toISOString();
  const records: AmazonOrderRecord[] = [];

  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const orderId = String(obj.orderId ?? obj.order_number ?? obj.orderNumber ?? obj.id ?? "").trim();
    const orderDate = parseOrderDateIso(obj.orderDate ?? obj.order_placed_date ?? obj.date ?? obj.placedDate);
    let amountMinor: number | null = null;
    if (typeof obj.amountMinor === "number" && Number.isFinite(obj.amountMinor)) {
      amountMinor = Math.round(obj.amountMinor);
    } else {
      amountMinor = parseMoneyMinor(obj.grand_total ?? obj.grandTotal ?? obj.totalEur ?? obj.total ?? obj.amount);
    }
    if (!orderId || !orderDate || amountMinor === null || amountMinor <= 0) continue;

    const rawItems = Array.isArray(obj.items) ? obj.items : [];
    const items = rawItems
      .map((item) => {
        if (typeof item === "string") return cleanAmazonItemTitle(item);
        if (item && typeof item === "object") {
          const iObj = item as Record<string, unknown>;
          return cleanAmazonItemTitle(String(iObj.title ?? iObj.name ?? iObj.productName ?? ""));
        }
        return "";
      })
      .filter(Boolean);
    const summary = typeof obj.summary === "string" && obj.summary.trim()
      ? cleanAmazonItemTitle(obj.summary)
      : summarizeAmazonItems(items);
    const currency = String(obj.currency ?? "EUR").trim().toUpperCase() || "EUR";

    records.push({
      id: stableOrderRecordId(orderId, amountMinor, orderDate),
      orderId,
      orderDate,
      amountMinor,
      currency,
      items: [...new Set(items)].slice(0, 20),
      summary,
      source: "json",
      sourceRef: options.sourceRef ?? null,
      importedAt
    });
  }
  return records;
}

/**
 * Deterministically parses German or English Amazon order/shipment confirmation emails.
 * Returns null if the email is not an Amazon order email or lacks order ID / total amount.
 */
export function parseAmazonOrderEmail(input: {
  messageId: string;
  sender: string;
  subject: string;
  receivedAt: string;
  text: string;
  now?: Date;
}): AmazonOrderRecord | null {
  const combinedHead = `${input.sender} ${input.subject}`;
  if (!/amazon/i.test(combinedHead) && !/amazon\.de/i.test(input.text)) return null;

  const orderIdMatch = AMAZON_ORDER_ID_PATTERN.exec(`${input.subject}\n${input.text}`);
  if (!orderIdMatch?.[1]) return null;
  const orderId = orderIdMatch[1];

  const totalPatterns = [
    /(?:Gesamtbetrag|Bestellsumme|Endsumme|Gesamtsumme|Rechnungsbetrag|Order Total|Grand Total)\s*:?\s*(?:EUR|€)?\s*([\d.,]+)\s*(?:€|EUR)?/i,
    /(?:Summe|Total)\s*:?\s*(?:EUR|€)\s*([\d.,]+)/i
  ];
  let amountMinor: number | null = null;
  for (const pat of totalPatterns) {
    const m = pat.exec(input.text);
    if (m?.[1]) {
      const parsed = parseMoneyMinor(m[1]);
      if (parsed !== null && parsed > 0) {
        amountMinor = parsed;
        break;
      }
    }
  }
  if (amountMinor === null || amountMinor <= 0) return null;

  const dateFromBody = /(?:Bestellt am|Bestelldatum|Ordered on)\s*:?\s*(\d{1,2}\.\d{1,2}\.\d{4}|\d{4}-\d{2}-\d{2})/i.exec(input.text)?.[1];
  const orderDate = parseOrderDateIso(dateFromBody) ?? parseOrderDateIso(input.receivedAt) ?? new Date().toISOString().slice(0, 10);

  // Extract item titles from subject ("Ihre Amazon.de-Bestellung von "XYZ"") or body lines
  const items: string[] = [];
  const subjQuoted = /["„»]([^"“«]{4,120})["“«]/.exec(input.subject);
  if (subjQuoted?.[1]) items.push(cleanAmazonItemTitle(subjQuoted[1]));

  const lines = input.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    // Pattern: "1 x <Product>" or "Artikel: <Product>"
    const qtyMatch = /^\d+\s*[x×]\s+(.{4,140})$/i.exec(line);
    if (qtyMatch?.[1] && !/^(?:EUR|€|\d)/i.test(qtyMatch[1])) {
      items.push(cleanAmazonItemTitle(qtyMatch[1]));
      continue;
    }
    // Pattern: line followed by "Verkauft von:" / "Sold by:" / "Zustand:"
    if (
      i + 1 < lines.length
      && /^(?:Verkauft von|Sold by|Zustand|Condition|Menge|Qty)/i.test(lines[i + 1])
      && line.length >= 6 && line.length <= 150
      && !/^(?:Bestell|Order|Liefer|Versand|Zwischensumme|Gesamt|EUR|€|http)/i.test(line)
    ) {
      items.push(cleanAmazonItemTitle(line));
    }
  }

  const deduped = [...new Set(items)].slice(0, 12);
  const importedAt = (input.now ?? new Date()).toISOString();

  return {
    id: stableOrderRecordId(orderId, amountMinor, orderDate),
    orderId,
    orderDate,
    amountMinor,
    currency: "EUR",
    items: deduped,
    summary: summarizeAmazonItems(deduped),
    source: "email",
    sourceRef: input.messageId,
    importedAt
  };
}

export function isAmazonSpendingLine(line: Pick<SpendingLine, "merchant" | "displayMerchant" | "notes">): boolean {
  const text = `${line.displayMerchant ?? ""} ${line.merchant ?? ""} ${line.notes ?? ""}`;
  return AMAZON_MERCHANT_PATTERN.test(text);
}

function dayDiff(dateA: string, dateB: string): number {
  const msA = Date.parse(`${dateA.slice(0, 10)}T00:00:00Z`);
  const msB = Date.parse(`${dateB.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return 9999;
  return Math.round((msA - msB) / 86_400_000);
}

/**
 * Matches imported Amazon orders against Amazon spending lines using:
 * 1) Exact Amazon order ID in bank memo/notes (unambiguous), or
 * 2) Exact cent amount within [-2, +10] days of order date (marking duplicates as ambiguous).
 */
export function matchAmazonOrdersToSpendingLines(
  lines: SpendingLine[],
  orders: AmazonOrderRecord[]
): SpendingLine[] {
  if (orders.length === 0 || lines.length === 0) return lines;
  const byOrderId = new Map<string, AmazonOrderRecord[]>();
  const byAmount = new Map<number, AmazonOrderRecord[]>();
  for (const order of orders) {
    const idList = byOrderId.get(order.orderId) ?? [];
    idList.push(order);
    byOrderId.set(order.orderId, idList);

    const amtList = byAmount.get(order.amountMinor) ?? [];
    amtList.push(order);
    byAmount.set(order.amountMinor, amtList);
  }

  return lines.map((line) => {
    if (!isAmazonSpendingLine(line)) return line;
    const absMinor = Math.abs(Math.round(line.amountMinor));
    const memoOrderId = line.amazonOrderId ?? AMAZON_ORDER_ID_PATTERN.exec(line.notes ?? "")?.[1];

    if (memoOrderId) {
      const idMatches = byOrderId.get(memoOrderId);
      if (idMatches && idMatches.length > 0) {
        const exactAmt = idMatches.find((o) => o.amountMinor === absMinor && o.items.length > 0)
          ?? idMatches.find((o) => o.amountMinor === absMinor);
        const best = exactAmt ?? idMatches.find((o) => o.items.length > 0) ?? idMatches[0];
        return {
          ...line,
          amazonMatch: {
            orderId: best.orderId,
            orderDate: best.orderDate,
            summary: best.summary,
            items: best.items,
            matchKind: "order-id",
            ambiguous: false,
            source: best.source
          }
        };
      }
    }

    const candidates = (byAmount.get(absMinor) ?? [])
      .map((order) => ({ order, deltaDays: dayDiff(line.date, order.orderDate) }))
      .filter(({ deltaDays }) => deltaDays >= -2 && deltaDays <= 10)
      .sort((a, b) => Math.abs(a.deltaDays) - Math.abs(b.deltaDays));

    if (candidates.length === 0) return line;
    const distinctOrders = new Set(candidates.map((c) => c.order.orderId));
    const best = candidates[0].order;
    const ambiguous = distinctOrders.size > 1;

    return {
      ...line,
      amazonMatch: {
        orderId: best.orderId,
        orderDate: best.orderDate,
        summary: best.summary,
        items: best.items,
        matchKind: "amount-date",
        ambiguous,
        source: best.source
      }
    };
  });
}
