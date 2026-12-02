const PAYPAL_PAYEE_PATTERN = /\bpaypal\b/i;
const GENERIC_PAYPAL_LABEL = /^(?:paypal(?:\s+europe.*)?|pp|ihr einkauf bei.*|\d+)$/i;

function cleanCandidate(raw: string): string | null {
  const cleaned = raw
    .replace(/\b[A-Z]{2}\d{2}(?:\s?\d){11,30}\b/gi, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s.,;:/\\|-]+|[\s.,;:/\\|-]+$/g, "")
    .trim();
  if (cleaned.length < 2) return null;
  if (GENERIC_PAYPAL_LABEL.test(cleaned)) return null;
  if (/^[\d\s.,/-]+$/.test(cleaned)) return null;
  return cleaned.slice(0, 80);
}

/**
 * Extracts the underlying merchant name from German SEPA/DKB/Comdirect PayPal
 * bank memos such as:
 *   "1054647555437/PP.6867.PP/. OpenAI Ireland Limited, Ihr Einkauf bei OpenAI Ireland Limited"
 *   "1054544837303/. iHerb Netherlands BV, Ihr Einkauf bei iHerb Netherlands BV"
 * Returns null for non-PayPal transactions or P2P/empty PayPal memos.
 */
export function extractPaypalMerchant(
  payee: string | undefined | null,
  memo: string | undefined | null
): string | null {
  if (!payee || !memo) return null;
  if (!PAYPAL_PAYEE_PATTERN.test(payee)) return null;
  const text = String(memo).replace(/\s+/g, " ").trim();
  if (!text) return null;

  // Pattern 1: ".../PP.6867.PP/. <Merchant>, Ihr Einkauf bei ..." or ".../. <Merchant>, Ihr Einkauf bei ..."
  const beforeIhrEinkauf = /(?:PP\.\d+\.PP\/\.\s*|\/\.\s*)([^,;|]+?),\s*Ihr Einkauf bei\b/i.exec(text);
  if (beforeIhrEinkauf?.[1]) {
    const candidate = cleanCandidate(beforeIhrEinkauf[1]);
    if (candidate) return candidate;
  }

  // Pattern 2: "Ihr Einkauf bei <Merchant>" (fallback when prefix before comma was empty)
  const afterIhrEinkauf = /Ihr Einkauf bei\s+([^;|]+?)(?:\s*(?:\/|\||$))/i.exec(text);
  if (afterIhrEinkauf?.[1]) {
    const candidate = cleanCandidate(afterIhrEinkauf[1]);
    if (candidate) return candidate;
  }

  // Pattern 3: "PP.6867.PP/. <Merchant>" without "Ihr Einkauf bei"
  const afterPpMarker = /PP\.\d+\.PP\/?\.\s*([^,;|/]{2,80})/i.exec(text);
  if (afterPpMarker?.[1]) {
    const candidate = cleanCandidate(afterPpMarker[1]);
    if (candidate) return candidate;
  }

  return null;
}

const OPAQUE_INTERMEDIARY_FAMILIES: Array<{ family: string; pattern: RegExp }> = [
  { family: "paypal", pattern: /\bpaypal\b/ },
  { family: "amazon", pattern: /\b(?:amazon|amzn)\b/ },
  { family: "adyen", pattern: /\badyen\b/ },
  { family: "klarna", pattern: /\bklarna\b/ },
  { family: "stripe", pattern: /\bstripe\b/ },
  { family: "sumup", pattern: /\bsumup\b/ },
  { family: "mollie", pattern: /\bmollie\b/ },
  { family: "bargeld", pattern: /\bbargeld\b/ },
  { family: "private", pattern: /\bprivate gegenpartei\b/ },
  { family: "unknown", pattern: /\b(?:unbekannter händler|unbekannte einnahme)\b/ }
];

export function opaqueIntermediaryFamily(label: string | undefined | null): string | null {
  const normalized = String(label ?? "").trim().toLocaleLowerCase("de-DE");
  if (!normalized) return "unknown";
  for (const entry of OPAQUE_INTERMEDIARY_FAMILIES) {
    if (entry.pattern.test(normalized)) return entry.family;
  }
  return null;
}

export function isOpaquePaymentIntermediary(label: string | undefined | null): boolean {
  return opaqueIntermediaryFamily(label) !== null;
}

/**
 * True when an alias/rule tries to rename a shared payment intermediary
 * (e.g. "Paypal Europe S.A.R.L.") into an unrelated specific merchant (e.g. "smartdomo").
 * Normalizing an intermediary to its own canonical name ("Amazon EU SARL" -> "Amazon")
 * remains allowed.
 */
export function isCrossIntermediaryAlias(
  sourceLabel: string | undefined | null,
  targetLabel: string | undefined | null
): boolean {
  const sourceFamily = opaqueIntermediaryFamily(sourceLabel);
  if (!sourceFamily) return false;
  const targetFamily = opaqueIntermediaryFamily(targetLabel);
  return targetFamily !== sourceFamily;
}

/**
 * Determines whether saving a booking in the review dialog may persist a global
 * merchant alias/rule. Never persists global aliases for opaque payment intermediaries
 * or bookings with an extracted per-transaction payee suggestion.
 */
export function canPersistMerchantAlias(
  sourceLabel: string | undefined | null,
  targetLabel: string | undefined | null,
  hasSuggestedPayee = false
): boolean {
  if (!String(targetLabel ?? "").trim()) return false;
  if (hasSuggestedPayee) return false;
  if (isOpaquePaymentIntermediary(sourceLabel)) return false;
  return true;
}
