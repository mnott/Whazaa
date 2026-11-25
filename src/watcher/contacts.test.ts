import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveRecipient, trackContact } from "./contacts.js";

test("unknown name throws instead of fabricating a JID", () => {
  assert.throws(() => resolveRecipient("Nobody Example"), /Unknown WhatsApp recipient "Nobody Example": no contact matches/);
});

test("phone numbers and JIDs resolve unchanged", () => {
  assert.equal(resolveRecipient("+41790000000"), "41790000000@s.whatsapp.net");
  assert.equal(resolveRecipient("41790000000@s.whatsapp.net"), "41790000000@s.whatsapp.net");
});

test("known contact name resolves", () => {
  trackContact("41791111111@s.whatsapp.net", "Alex Placeholder", 1);
  assert.equal(resolveRecipient("alex placeholder"), "41791111111@s.whatsapp.net");
});
