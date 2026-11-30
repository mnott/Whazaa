/**
 * Voice-note mirroring for chats with a hub `transcribe` subscription:
 * "📝 <Speaker> said: <transcript>" goes back to the same chat.
 */

import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";

import { downloadMediaMessage, proto } from "@whiskeysockets/baileys";
import type makeWASocket from "@whiskeysockets/baileys";
import pino from "pino";

import { WHISPER_BIN, WHISPER_MODEL } from "aibroker";
import { log } from "./log.js";

/** Minimal socket surface needed to re-request expired media. */
export interface MediaSock {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  updateMediaMessage: (msg: any) => Promise<any>;
}

const execFileAsync = promisify(execFile);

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
  const txtPath = join(tmpdir(), `${audioBase}.txt`);
  const sidecars = [
    audioFile, txtPath,
    join(tmpdir(), `${audioBase}.json`), join(tmpdir(), `${audioBase}.vtt`),
    join(tmpdir(), `${audioBase}.srt`), join(tmpdir(), `${audioBase}.tsv`),
    `${audioFile.replace(/\.[^.]+$/, "")}.txt`,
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
    log(`transcribe_last: audio saved (${buffer.length} bytes), running Whisper (${WHISPER_BIN}, model=${WHISPER_MODEL})...`);

    const whisper = await execFileAsync(
      WHISPER_BIN,
      [audioFile, "--model", WHISPER_MODEL, "--output_format", "txt", "--output_dir", tmpdir(), "--verbose", "False"],
      {
        timeout: 120_000,
        env: {
          ...process.env,
          PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || "/usr/bin:/bin"}`,
        },
      },
    ).catch((err: unknown) => {
      const e = err as { code?: number | string; stderr?: string; message?: string };
      throw new Error(`Whisper failed (exit ${e.code ?? "?"}): ${(e.stderr ?? "").trim().slice(0, 300) || e.message || String(err)}`);
    });
    // openai-whisper exits 0 even when it skips the file (e.g. ffmpeg cannot
    // decode the downloaded blob) — the skip reason lands in stdout.
    const stdout = whisper.stdout ?? "";
    if (stdout.includes("Skipping")) {
      throw new Error(`Whisper could not decode the downloaded audio: ${stdout.slice(0, 300)}`);
    }

    // openai-whisper names its output by the audio basename; match the same
    // rule instead of guessing (covers hyphenated bases too).
    const whisperBase = audioFile.replace(/\.[^.]+$/, "");
    const txtAlt = `${whisperBase}.txt`;
    const txtFinal = existsSync(txtPath) ? txtPath : existsSync(txtAlt) ? txtAlt : null;
    if (!txtFinal) {
      throw new Error(`Whisper produced no output at ${txtPath}`);
    }
    const transcript = readFileSync(txtFinal, "utf-8").replace(LABEL, "").trim().slice(0, MAX_CHARS);
    if (!transcript) throw new Error("empty transcript");
    return `${label}: ${transcript}`;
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
 * @returns one entry per transcribed message.
 */
export async function transcribeLastVoiceNotes(
  msgs: proto.IWebMessageInfo[],
  chatJid: string,
  sock: MediaSock,
  speakerFor: (msg: proto.IWebMessageInfo) => string | Promise<string>,
  send: (chatJid: string, text: string) => Promise<unknown>,
  mirror = true,
  transcribe: (msg: proto.IWebMessageInfo, sock: MediaSock) => Promise<string> = transcribeStoredVoiceMessage,
): Promise<{ transcript: string; speaker: string }[]> {
  const results: { transcript: string; speaker: string }[] = [];
  for (const msg of msgs) {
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
  }
  return results;
}
