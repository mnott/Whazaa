/**
 * Shared speech-to-text for voice notes: the AIBroker hub verb `stt_transcribe`
 * (whisper-server, language-restricted) first, python `whisper` CLI as fallback.
 * Transcripts that are no-speech or in a language outside the allowed set are
 * dropped (empty string) so they are never mirrored.
 */

import { readFileSync, unlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";

import { WHISPER_BIN, WHISPER_MODEL } from "aibroker";
import { log } from "./log.js";

const execFileAsync = promisify(execFile);

type HubCall = (verb: string, params: Record<string, unknown>) => Promise<unknown>;

let sttHub: { call_raw: (m: string, p: Record<string, unknown>) => Promise<unknown> } | null = null;

/** Register the hub client used for `stt_transcribe` (called where the watcher creates it). */
export function setSttHub(client: typeof sttHub): void {
  sttHub = client;
}

export interface WhisperResult {
  text: string;
  lang: string | null;
}

export interface SttDeps {
  hubCall?: HubCall;
  /** Fallback runner; receives the allowed languages. */
  runWhisper?: (path: string, langs: string[]) => Promise<WhisperResult | string>;
}

export function allowedLanguages(): string[] {
  const raw = process.env.AIBROKER_STT_LANGS || "de,en,fr,pl";
  return raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

const defaultHubCall: HubCall = (verb, params) => {
  if (!sttHub) return Promise.reject(new Error("hub not connected"));
  return sttHub.call_raw(verb, params);
};

/** python `whisper` CLI fallback: JSON output, language parsed from the result. */
export async function runWhisperCli(path: string, langs: string[]): Promise<WhisperResult> {
  const base = basename(path).replace(/\.[^.]+$/, "");
  const outDir = tmpdir();
  const jsonPath = join(outDir, `${base}.json`);
  const args = [path, "--model", WHISPER_MODEL, "--output_format", "json", "--output_dir", outDir, "--verbose", "False"];
  if (langs.length === 1) args.push("--language", langs[0]);
  try {
    const res = await execFileAsync(WHISPER_BIN, args, {
      timeout: 120_000,
      env: { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || "/usr/bin:/bin"}` },
    }).catch((err: unknown) => {
      const e = err as { code?: number | string; stderr?: string; message?: string };
      throw new Error(`Whisper failed (exit ${e.code ?? "?"}): ${(e.stderr ?? "").trim().slice(0, 300) || e.message || String(err)}`);
    });
    // openai-whisper exits 0 even when it skips an undecodable file.
    if ((res.stdout ?? "").includes("Skipping")) {
      throw new Error(`Whisper could not decode the audio: ${res.stdout.slice(0, 300)}`);
    }
    if (!existsSync(jsonPath)) throw new Error(`Whisper produced no output at ${jsonPath}`);
    const j = JSON.parse(readFileSync(jsonPath, "utf-8")) as { text?: string; language?: string };
    return { text: (j.text ?? "").trim(), lang: j.language ? j.language.toLowerCase() : langs.length === 1 ? langs[0] : null };
  } finally {
    for (const ext of ["json", "txt", "vtt", "srt", "tsv"]) {
      try { unlinkSync(join(outDir, `${base}.${ext}`)); } catch { /* ignore */ }
    }
  }
}

/**
 * Transcribe an audio file. Returns "" when the audio is no-speech or in a
 * language outside the allowed set. Throws only if hub and fallback both fail.
 */
export async function transcribeAudioFile(path: string, deps: SttDeps = {}): Promise<string> {
  const hubCall = deps.hubCall ?? defaultHubCall;
  const runWhisper = deps.runWhisper ?? runWhisperCli;

  try {
    const r = (await hubCall("stt_transcribe", { path })) as {
      text?: string; lang?: string | null; noSpeech?: boolean; allowed?: string[];
    };
    if (!r || typeof r.text !== "string") throw new Error("malformed stt_transcribe result");
    const allowed = (r.allowed ?? []).map((s) => s.toLowerCase());
    if (r.noSpeech) { log("STT: no speech, dropped"); return ""; }
    if (r.lang && allowed.length > 0 && !allowed.includes(r.lang.toLowerCase())) {
      log(`STT: language ${r.lang} not in [${allowed.join(",")}], dropped`);
      return "";
    }
    return r.text.trim();
  } catch (err) {
    log(`STT hub failed (${err instanceof Error ? err.message : String(err)}), falling back to whisper CLI`);
  }

  const langs = allowedLanguages();
  const out = await runWhisper(path, langs);
  const res: WhisperResult = typeof out === "string" ? { text: out, lang: null } : out;
  if (res.lang && !langs.includes(res.lang.toLowerCase())) {
    log(`STT fallback: language ${res.lang} not in [${langs.join(",")}], dropped`);
    return "";
  }
  return res.text.trim();
}
