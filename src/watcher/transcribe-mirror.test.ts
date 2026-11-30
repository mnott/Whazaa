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
