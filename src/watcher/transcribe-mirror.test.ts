import { test } from "node:test";
import assert from "node:assert/strict";
import { proto } from "@whiskeysockets/baileys";
import { transcribeLastVoiceNotes } from "./transcribe-mirror.js";

const fakeTranscribe = async (): Promise<string> => "[Voice note]: hello there";

function fakeAudioMsg(id: string, ts: number): proto.IWebMessageInfo {
  return {
    key: { remoteJid: "alice@s.whatsapp.net", id, fromMe: false },
    messageTimestamp: ts,
    message: { audioMessage: { seconds: 3, ptt: true } },
  } as unknown as proto.IWebMessageInfo;
}

const sock = { updateMediaMessage: async () => ({}) };

test("mirror=false returns the transcript without posting it back into the chat", async () => {
  const sends: string[] = [];
  const results = await transcribeLastVoiceNotes(
    [fakeAudioMsg("m1", 100)],
    "alice@s.whatsapp.net",
    sock,
    () => "Alex Placeholder",
    async (_jid: string, text: string) => { sends.push(text); return null; },
    false,
    fakeTranscribe,
  );
  assert.equal(sends.length, 0, "send must never be called when mirror=false");
  assert.equal(results.length, 1);
  assert.equal(results[0].transcript, "hello there");
  assert.equal(results[0].speaker, "Alex Placeholder");
});

test("default (mirror omitted) posts the transcript once", async () => {
  const sends: string[] = [];
  const results = await transcribeLastVoiceNotes(
    [fakeAudioMsg("m1", 100)],
    "alice@s.whatsapp.net",
    sock,
    () => "Alex Placeholder",
    async (_jid: string, text: string) => { sends.push(text); return null; },
    undefined,
    fakeTranscribe,
  );
  assert.equal(sends.length, 1, "send must be called once with the default mirror=true");
  assert.match(sends[0], /^📝 Alex Placeholder said: hello there$/);
  assert.equal(results.length, 1);
  assert.equal(results[0].transcript, "hello there");
});

test("explicit mirror=true posts the transcript once", async () => {
  const sends: string[] = [];
  await transcribeLastVoiceNotes(
    [fakeAudioMsg("m1", 100)],
    "alice@s.whatsapp.net",
    sock,
    () => "Alex Placeholder",
    async (_jid: string, text: string) => { sends.push(text); return null; },
    true,
    fakeTranscribe,
  );
  assert.equal(sends.length, 1);
  assert.match(sends[0], /^📝 Alex Placeholder said: hello there$/);
});

test("explicit mirror=false returns the transcript without posting", async () => {
  const sends: string[] = [];
  const results = await transcribeLastVoiceNotes(
    [fakeAudioMsg("m1", 100)],
    "alice@s.whatsapp.net",
    sock,
    () => "Alex Placeholder",
    async (_jid: string, text: string) => { sends.push(text); return null; },
    false,
    fakeTranscribe,
  );
  assert.equal(sends.length, 0);
  assert.equal(results.length, 1);
  assert.equal(results[0].transcript, "hello there");
});

// ── STT routing ──
import { transcribeAudioFile } from "./stt.js";

test("hub stt_transcribe is called with the path and its text is mirrored", async () => {
  const calls: unknown[][] = [];
  const hubCall = async (verb: string, params: Record<string, unknown>) => {
    calls.push([verb, params]);
    return { text: "hallo welt", lang: "de", langProb: 0.9, noSpeech: false, allowed: ["de", "en"], backend: "ws", elapsedMs: 5 };
  };
  const sends: string[] = [];
  const results = await transcribeLastVoiceNotes(
    [fakeAudioMsg("m1", 100)], "alice@s.whatsapp.net", sock, () => "Alex",
    async (_j: string, t: string) => { sends.push(t); return null; }, true,
    async () => `[Voice note]: ${await transcribeAudioFile("/tmp/a.ogg", { hubCall })}`,
  );
  assert.deepEqual(calls, [["stt_transcribe", { path: "/tmp/a.ogg" }]]);
  assert.equal(sends[0], "📝 Alex said: hallo welt");
  assert.equal(results.length, 1);
});

test("hub failure falls back to whisper runner with allowed langs; out-of-set dropped", async () => {
  const hubCall = async () => { throw new Error("unknown verb"); };
  let got: string[] = [];
  const ok = await transcribeAudioFile("/tmp/a.ogg", {
    hubCall, runWhisper: async (_p, langs) => { got = langs; return { text: "bonjour", lang: "fr" }; },
  });
  assert.equal(ok, "bonjour");
  assert.ok(got.includes("de") && got.includes("en"));
  const dropped = await transcribeAudioFile("/tmp/a.ogg", {
    hubCall, runWhisper: async () => ({ text: "hola", lang: "es" }),
  });
  assert.equal(dropped, "");
});

test("hub noSpeech / out-of-set language yields empty and nothing is mirrored", async () => {
  const mk = (r: Record<string, unknown>) => async () => r;
  const base = { text: "xyz", langProb: 0.5, backend: "ws", elapsedMs: 1, allowed: ["de", "en"] };
  assert.equal(await transcribeAudioFile("/p", { hubCall: mk({ ...base, lang: "de", noSpeech: true }) }), "");
  assert.equal(await transcribeAudioFile("/p", { hubCall: mk({ ...base, lang: "is", noSpeech: false }) }), "");
  const sends: string[] = [];
  const res = await transcribeLastVoiceNotes(
    [fakeAudioMsg("m1", 100)], "alice@s.whatsapp.net", sock, () => "Alex",
    async (_j: string, t: string) => { sends.push(t); return null; }, true,
    async () => `[Voice note]: ${await transcribeAudioFile("/p", { hubCall: mk({ ...base, lang: "is", noSpeech: false }) })}`,
  );
  assert.equal(sends.length, 0);
  assert.equal(res.length, 0);
});

test("one failing message does not fail the rest; all failing throws", async () => {
  const sends: string[] = [];
  const send = async (_j: string, t: string) => { sends.push(t); return null; };
  const msgs = [fakeAudioMsg("m1", 300), fakeAudioMsg("m2", 200)];
  const res = await transcribeLastVoiceNotes(msgs, "a@s.whatsapp.net", sock, () => "Alex", send, true,
    async (m) => { if (m.key?.id === "m1") throw new Error("boom"); return "[Voice note]: ok"; });
  assert.equal(res.length, 1);
  assert.equal(res.skipped, 1);
  await assert.rejects(
    transcribeLastVoiceNotes(msgs, "a@s.whatsapp.net", sock, () => "Alex", send, true,
      async () => { throw new Error("media can no longer be downloaded"); }),
    /no longer be downloaded/,
  );
});

test("time budget skips remaining messages", async () => {
  let t = 0;
  const msgs = [fakeAudioMsg("m1", 3), fakeAudioMsg("m2", 2), fakeAudioMsg("m3", 1)];
  const res = await transcribeLastVoiceNotes(msgs, "a@s.whatsapp.net", sock, () => "Alex", async () => null, false,
    async () => { t += 50; return "[Voice note]: hi"; }, 80, () => t);
  assert.equal(res.length, 2);
  assert.equal(res.skipped, 1);
});
