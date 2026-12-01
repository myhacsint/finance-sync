import test from "node:test";
import assert from "node:assert/strict";
import { extractPaypalMerchant, isOpaquePaymentIntermediary } from "./paypal-memo.js";

test("extracts merchant names from real DKB/Comdirect PayPal SEPA memos", () => {
  assert.equal(
    extractPaypalMerchant(
      "Paypal Europe S.A.R.L. Et Cie S.C.A",
      "1054647555437/PP.6867.PP/. OpenAI Ireland Limited, Ihr Einkauf bei OpenAI Ireland Limited"
    ),
    "OpenAI Ireland Limited"
  );
  assert.equal(
    extractPaypalMerchant(
      "Paypal Europe S.A.R.L. Et Cie S.C.A",
      "1054766365483/PP.6867.PP/. Google Payment Ireland Ltd., Ihr Einkauf bei Google Payment Ireland Ltd."
    ),
    "Google Payment Ireland Ltd"
  );
  assert.equal(
    extractPaypalMerchant(
      "Paypal Europe S.A.R.L. Et Cie S.C.A",
      "1054544837303/. iHerb Netherlands BV, Ihr Einkauf bei iHerb Netherlands BV"
    ),
    "iHerb Netherlands BV"
  );
  assert.equal(
    extractPaypalMerchant(
      "PayPal",
      "1054662597537/PP.6867.PP/. Hopf-Klinkmuller Capital Management GmbH.Co. KG, Ihr Einkauf bei Hopf-Klinkmuller Capital Management GmbH.Co. KG"
    ),
    "Hopf-Klinkmuller Capital Management GmbH.Co. KG"
  );
});

test("returns null for empty P2P PayPal memos or non-PayPal payees", () => {
  assert.equal(
    extractPaypalMerchant(
      "Paypal Europe S.A.R.L. Et Cie S.C.A",
      "1054748096172/PP.6867.PP/. , Ihr Einkauf bei"
    ),
    null
  );
  assert.equal(
    extractPaypalMerchant(
      "REWE Markt",
      "1054647555437/PP.6867.PP/. OpenAI Ireland Limited, Ihr Einkauf bei OpenAI Ireland Limited"
    ),
    null
  );
  assert.equal(extractPaypalMerchant("PayPal", ""), null);
});

test("identifies opaque payment intermediaries so auto-suggestions do not guess generic categories", () => {
  assert.equal(isOpaquePaymentIntermediary("Paypal Europe S.A.R.L. Et Cie S.C.A"), true);
  assert.equal(isOpaquePaymentIntermediary("Amazon Payments Europe S.C.A."), true);
  assert.equal(isOpaquePaymentIntermediary("Private Gegenpartei"), true);
  assert.equal(isOpaquePaymentIntermediary("OpenAI Ireland Limited"), false);
  assert.equal(isOpaquePaymentIntermediary("SAP SE"), false);
});
