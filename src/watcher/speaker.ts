/**
 * speaker.ts — one speaker-name resolver for every transcript mirror
 * (the live mirror path and transcribe_last).
 *
 * Resolution order for a message's sender:
 *  1. `pushName` as carried by the message.
 *  2. The contact store name / notify for the participant — a LID participant
 *     is mapped to its phone JID via Baileys' LID mapping when available,
 *     and via the contact store's own `lid` field otherwise.
 *  3. The phone number in `+<digits>` form (when the sender is a phone JID).
 *  4. "Someone" — never a raw `<digits>@lid` id.
 */

import type { Contact } from "@whiskeysockets/baileys";
import type { proto } from "@whiskeysockets/baileys";

import { contactStore } from "./state.js";

export const UNKNOWN_SPEAKER = "Someone";

const stripDevice = (jid: string): string => jid.replace(/:\d+@/, "@");

/** Loose surface of Baileys' LID mapping store (socket.signalRepository.lidMapping). */
export interface LidMappingLike {
  getPNForLID(lid: string): Promise<string | null>;
}

export interface SpeakerResolverDeps {
  /** Baileys LID mapping (socket.signalRepository.lidMapping), if a socket is live. */
  lidMapping?: LidMappingLike | null;
}

/** Contact-store entry for a sender JID (phone or LID form), or null. */
function contactFor(jid: string): Contact | null {
  const direct = contactStore.get(jid);
  if (direct) return direct;
  for (const c of contactStore.values()) {
    if (c.lid && stripDevice(c.lid) === stripDevice(jid)) return c;
  }
  return null;
}

/**
 * Resolve a message's speaker to a display name. Never returns a raw
 * `<digits>@lid` id; falls back to "Someone" when nothing resolves.
 */
export async function resolveSpeakerName(
  msg: proto.IWebMessageInfo,
  deps: SpeakerResolverDeps = {},
): Promise<string> {
  const push = msg.pushName?.trim();
  if (push) return push;

  const sender = msg.key?.participant ?? msg.key?.remoteJid ?? "";
  const jid = sender ? stripDevice(sender) : "";

  // LID participant -> phone JID via Baileys' lid mapping when available.
  let lookupJid = jid;
  if (jid.endsWith("@lid") && deps.lidMapping) {
    try {
      const pn = await deps.lidMapping.getPNForLID(jid);
      if (pn) lookupJid = stripDevice(pn);
    } catch {
      // mapping unavailable — fall through to contact-store lookup
    }
  }

  const contact = contactFor(lookupJid) ?? (lookupJid !== jid ? contactFor(jid) : null);
  const name = contact?.name ?? contact?.notify;
  if (name?.trim()) return name.trim();

  // Phone-number form only for phone JIDs — never for a bare LID.
  const digits = jid.split("@")[0]?.split(":")[0] ?? "";
  if (jid.endsWith("@s.whatsapp.net") && /^\d+$/.test(digits)) return `+${digits}`;

  return UNKNOWN_SPEAKER;
}
