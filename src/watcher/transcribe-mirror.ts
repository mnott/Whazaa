/**
 * Voice-note mirroring for chats with a hub `transcribe` subscription:
 * "📝 <Speaker> said: <transcript>" goes back to the same chat.
 */

import { log } from "./log.js";

export const MIRROR_PREFIX = "📝 ";
const MAX_CHARS = 4000;

/** The hub's whatsapp_inbound answer. */
export interface InboundVerdict {
  kind: string;
  transcribe: boolean;
  speaker: string;
}

export interface MirrorDeps {
  /** Download + Whisper; resolves to the transcript (possibly with a "[Voice note]: " label) or null. */
  transcribe: () => Promise<string | null>;
  send: (chatJid: string, text: string) => Promise<unknown>;
}

const LABEL = /^\[(Voice note|Audio)\]:\s*/;

/** Mirror one voice note if the hub asked for it. Never throws. */
export async function mirrorVoiceNote(
  verdict: InboundVerdict,
  chatJid: string,
  text: string,
  seconds: number,
  deps: MirrorDeps,
): Promise<boolean> {
  if (!verdict.transcribe) return false;
  if (text.startsWith(MIRROR_PREFIX)) return false;
  try {
    const raw = await deps.transcribe();
    const transcript = (raw ?? "").replace(LABEL, "").trim().slice(0, MAX_CHARS);
    if (!transcript) {
      log(`Transcribe mirror: no transcript for ${chatJid}, nothing sent`);
      return false;
    }
    await deps.send(chatJid, `${MIRROR_PREFIX}${verdict.speaker} said: ${transcript}`);
    log(`Transcribe mirror: chat=${chatJid} speaker=${verdict.speaker} seconds=${seconds} chars=${transcript.length}`);
    return true;
  } catch (err) {
    log(`Transcribe mirror failed for ${chatJid}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
