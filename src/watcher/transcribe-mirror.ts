/**
 * Voice-note mirroring for chats with a hub `transcribe` subscription:
 * "📝 <Speaker> said: <transcript>" goes back to the same chat.
 */

import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { downloadMediaMessage, proto } from "@whiskeysockets/baileys";
import type makeWASocket from "@whiskeysockets/baileys";
import pino from "pino";

import { log } from "./log.js";
import { transcribeAudioFile } from "./stt.js";

/** Minimal socket surface needed to re-request expired media. */
export interface MediaSock {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  updateMediaMessage: (msg: any) => Promise<any>;
}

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

// ---------------------------------------------------------------------------
// On-demand transcription of voice notes already in a chat (transcribe_last)
// ---------------------------------------------------------------------------

/** Newest-first voice/audio messages in a stored history array, skipping our own mirrors. */
export function findVoiceMessages(
  msgs: proto.IWebMessageInfo[],
  count: number,
): proto.IWebMessageInfo[] {
  const ts = (m: proto.IWebMessageInfo): number => {
    const t = m.messageTimestamp;
    return typeof t === "number" ? t : Number(t ?? 0);
  };
  return msgs
    .filter((m) => {
      const audio = m.message?.audioMessage;
      if (!audio) return false;
      // Skip transcript mirrors we posted ourselves — never re-transcribe those.
      const caption = m.message?.extendedTextMessage?.text ?? "";
      return !caption.startsWith(MIRROR_PREFIX);
    })
    .sort((a, b) => ts(b) - ts(a))
    .slice(0, count);
}

/**
 * Download one voice message and transcribe it with Whisper (the same path as
 * `downloadAudioAndTranscribe`). Throws with a clear message when the media can
 * no longer be downloaded (expired media keys / 404) instead of posting garbage.
 */
export async function transcribeStoredVoiceMessage(
  msg: proto.IWebMessageInfo,
  sock: MediaSock,
): Promise<string> {
  const audio = msg.message?.audioMessage;
  if (!audio) throw new Error("message is not an audio message");

  const seconds = audio.seconds ?? 0;
  const isPtt = audio.ptt === true;
  const label = isPtt ? "[Voice note]" : "[Audio]";
  const audioBase = `whazaa-last-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const audioFile = join(tmpdir(), `${audioBase}.ogg`);
  const sidecars = [
    audioFile,
    ...["txt", "json", "vtt", "srt", "tsv"].map((e) => join(tmpdir(), `${audioBase}.${e}`)),
  ];

  try {
    let buffer: Buffer;
    try {
      buffer = await downloadMediaMessage(
        msg as Parameters<typeof downloadMediaMessage>[0],
        "buffer",
        {},
        {
          logger: pino({ level: "silent" }),
          reuploadRequest: sock.updateMediaMessage,
        },
      );
    } catch (err) {
      const msgText = err instanceof Error ? err.message : String(err);
      throw new Error(
        `media can no longer be downloaded (media keys likely expired — WhatsApp keeps voice-note keys only briefly): ${msgText}`,
      );
    }

    writeFileSync(audioFile, buffer);
    log(`transcribe_last: audio saved (${buffer.length} bytes), transcribing...`);
    const transcript = (await transcribeAudioFile(audioFile)).replace(LABEL, "").trim().slice(0, MAX_CHARS);
    // Empty = no speech / language outside the allowed set: caller drops it.
    return transcript ? `${label}: ${transcript}` : "";
  } finally {
    for (const f of sidecars) {
      try { unlinkSync(f); } catch { /* ignore */ }
    }
  }
}

/**
 * Transcribe the newest voice note(s) already present in a chat's stored
 * history and mirror each as "📝 <Speaker> said: <transcript>" back into that
 * chat via mirrorVoiceNote. Media download happens BEFORE anything is posted:
 * if the keys expired, this throws and nothing is sent.
 *
 * With `mirror = false` the transcript is returned but never posted back into
 * the chat — for reading a voice note privately (e.g. a 1:1).
 *
 * @param transcribe - Download + Whisper for one message; defaults to
 *   transcribeStoredVoiceMessage (injectable for tests).
 * Per-message failures are logged and skipped; it only throws (the first error)
 * when every message failed. Messages left after `budgetMs` are skipped.
 *
 * @returns one entry per transcribed message; `skipped` counts failed/over-budget ones.
 */
export async function transcribeLastVoiceNotes(
  msgs: proto.IWebMessageInfo[],
  chatJid: string,
  sock: MediaSock,
  speakerFor: (msg: proto.IWebMessageInfo) => string | Promise<string>,
  send: (chatJid: string, text: string) => Promise<unknown>,
  mirror = true,
  transcribe: (msg: proto.IWebMessageInfo, sock: MediaSock) => Promise<string> = transcribeStoredVoiceMessage,
  budgetMs = 80_000,
  now: () => number = Date.now,
): Promise<{ transcript: string; speaker: string }[] & { skipped?: number }> {
  const results: { transcript: string; speaker: string }[] & { skipped?: number } = [];
  const start = now();
  let failures = 0;
  let skipped = 0;
  let firstErr: unknown = null;
  for (const msg of msgs) {
    if (now() - start >= budgetMs) {
      skipped++;
      continue;
    }
    try {
      const raw = await transcribe(msg, sock);
      const transcript = raw.replace(LABEL, "").trim().slice(0, MAX_CHARS);
      if (!transcript) continue;
      const speaker = await speakerFor(msg);
      if (mirror) {
        const seconds = msg.message?.audioMessage?.seconds ?? 0;
        await mirrorVoiceNote(
          { kind: "external", transcribe: true, speaker },
          chatJid,
          "[voice note]",
          seconds,
          { transcribe: () => Promise.resolve(raw), send },
        );
      }
      results.push({ transcript, speaker });
    } catch (err) {
      failures++;
      skipped++;
      firstErr ??= err;
      log(`transcribe_last: message ${msg.key?.id ?? "?"} skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (results.length === 0 && failures > 0 && failures === msgs.length) throw firstErr;
  results.skipped = skipped;
  return results;
}
