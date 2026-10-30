/**
 * baileys.ts — WhatsApp/Baileys connection lifecycle management
 *
 * This module owns the single persistent WhatsApp connection for the watcher
 * process.  It is the only place that calls `makeWASocket` — all other watcher
 * modules interact with the socket through the shared `watcherSock` reference
 * held in `state.ts`.
 *
 * Responsibilities
 * ----------------
 * - Opening the Baileys WebSocket connection and supplying auth credentials.
 * - Registering all `sock.ev.on(…)` event handlers:
 *     - `messaging-history.set`  — bulk-loads chats, contacts, and messages on
 *                                  connect and on on-demand history fetches.
 *     - `chats.upsert/update/delete` — keeps `chatStore` current in real time.
 *     - `contacts.upsert/update`     — keeps `contactStore` current.
 *     - `creds.update`               — persists auth credentials after changes.
 *     - `connection.update`          — manages the connected/disconnected state,
 *                                     QR display, and automatic reconnection.
 *     - `messages.upsert`            — routes incoming messages:
 *         - Self-chat text  → `onMessage` callback → iTerm2 delivery
 *         - Self-chat image → download to temp file, then `onMessage`
 *         - Self-chat audio → transcribe via Whisper, then `onMessage`
 *         - Non-self text   → contact directory + per-contact queue
 *         - Non-self audio  → transcribe, then per-contact queue
 * - Implementing exponential-backoff reconnection (1 s → 60 s cap).
 * - Exposing `cleanup()` for graceful shutdown and `triggerLogin()` to
 *   initiate a fresh QR-pairing flow without restarting the process.
 *
 * Dependencies: state, persistence, typing, contacts, media, auth, types
 */

import { randomUUID } from "node:crypto";

import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  proto,
} from "@whiskeysockets/baileys";
import type { Chat, Contact } from "@whiskeysockets/baileys";
import pino from "pino";

import { resolveAuthDir, printQR } from "../auth.js";

import {
  chatStore,
  contactStore,
  messageStore,
  setWatcherSock,
  watcherStatus,
  setWatcherStatus,
  sentMessageIds,
  enqueueContactMessage,
  adapterStats,
  noteSelfChatJid,
} from "./state.js";
import { loadStoreCache, saveStoreCache } from "./persistence.js";
import { stopTypingIndicator } from "./typing.js";
import { trackContact } from "./contacts.js";
import { downloadImageToTemp, downloadAudioAndTranscribe, downloadDocumentToDownloads } from "./media.js";
import { log } from "./log.js";
import { mirrorVoiceNote, MIRROR_PREFIX, type InboundVerdict } from "./transcribe-mirror.js";
import { resolveSpeakerName } from "./speaker.js";
import type { WatcherConnStatus } from "./types.js";

/**
 * Establish the WhatsApp connection and register all event handlers.
 *
 * This is the watcher's primary entry point for WhatsApp connectivity.  It
 * must be called exactly once per process lifetime; reconnections are handled
 * internally.
 *
 * The function:
 * 1. Loads persisted auth credentials from `resolveAuthDir()`.
 * 2. Loads the chat/contact/message store cache from disk.
 * 3. Calls `openSocket()` which creates the Baileys socket and registers
 *    all `sock.ev.on(…)` handlers described in the module doc.
 * 4. If the initial connection fails, schedules a reconnect attempt.
 * 5. Returns control immediately — the socket runs asynchronously.
 *
 * @param onMessage - Callback invoked for every actionable message arriving in
 *   the user's self-chat (Saved Messages).  Receives the message body text,
 *   the Baileys message ID (used for self-echo suppression), and the message
 *   timestamp in milliseconds since epoch.  For image messages the `body` is a
 *   filesystem path to the downloaded temp file (plus optional caption); for
 *   audio/voice messages it is the Whisper transcript.
 *
 * @returns A promise that resolves to an object with two methods:
 *   - `cleanup()` — stops reconnect timers and closes the socket cleanly;
 *     called on SIGINT/SIGTERM.
 *   - `triggerLogin()` — tears down the current socket, resets all connection
 *     state, and opens a fresh socket to display a new QR code.  Used by the
 *     `login` IPC method so the user can re-pair without restarting the watcher.
 */
/** What the adapter reads off one upsert event; sent to the hub's whatsapp_inbound. */
export interface InboundInfo {
  chatJid: string;
  fromMe: boolean;
  senderJid?: string;
  senderName?: string;
  groupName?: string;
  text: string;
  designatedChats: string[];
  /** Message carries a voice note / audio. */
  audio: boolean;
  /** Baileys upsert type "notify" (a live message), false for history sync. */
  live: boolean;
  /** Message timestamp, epoch ms. */
  timestamp: number;
}

/** The hub's verdict: kind "operator" | "external" | "ignore", plus the transcribe-subscription answer. */
export type InboundClassifier = (m: InboundInfo) => Promise<InboundVerdict>;

export async function connectWatcher(
  onMessage: (body: string, msgId: string, timestamp: number) => void,
  classify: InboundClassifier = async () => ({ kind: "ignore", transcribe: false, speaker: "" })
): Promise<{
  cleanup: () => void;
  triggerLogin: () => Promise<void>;
}> {
  const logger = pino({ level: "silent" });
  const authDir = resolveAuthDir();

  // Load persisted chat/contact store so data survives watcher restarts
  loadStoreCache();

  const connStatus: WatcherConnStatus = {
    connected: false,
    phoneNumber: null,
    selfJid: null,
    selfLid: null,
  };

  let sock: ReturnType<typeof makeWASocket> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempts = 0;
  let connectionReplacedCount = 0;
  let permanentlyLoggedOut = false;
  let stopped = false;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;

  const MAX_RECONNECT_DELAY_MS = 60_000;
  const VERSION_FETCH_TIMEOUT_MS = 20_000;

  // The reconnect loop can wedge silently: if the reconnect timer fires and the
  // work inside openSocket() never settles (a hung version fetch, a half-open
  // socket that emits neither "open" nor "close"), nothing schedules another
  // attempt and nothing is logged. The process stays alive and reports
  // "reconnecting" forever — observed once for ~40 hours.
  //
  // The watchdog is the backstop: if we do not reach "open" within this window,
  // exit non-zero and let launchd respawn a clean process. Set
  // WHAZAA_WATCHDOG_MS=0 to disable.
  const WATCHDOG_MS = (() => {
    const raw = process.env.WHAZAA_WATCHDOG_MS;
    if (raw === undefined) return 5 * 60_000;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 5 * 60_000;
  })();

  function disarmWatchdog(): void {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  }

  /**
   * Arm the disconnected-state watchdog.
   *
   * No-op while shutting down, while a QR pairing is in flight, or after a
   * permanent logout — those states are legitimately not-connected and a
   * respawn would not help (and would crash-loop).
   */
  function armWatchdog(): void {
    if (WATCHDOG_MS === 0 || stopped || permanentlyLoggedOut) return;
    disarmWatchdog();

    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      if (stopped || permanentlyLoggedOut || watcherStatus.awaitingQR) return;
      if (watcherStatus.connected) return;

      log(
        `WATCHDOG: still not connected ${WATCHDOG_MS / 1_000}s after losing the connection ` +
        `(${reconnectAttempts} reconnect attempts, pending timer: ${reconnectTimer !== null}). ` +
        "Exiting so launchd respawns a clean watcher."
      );
      process.exit(1);
    }, WATCHDOG_MS);

    // Never hold the event loop open just for the watchdog.
    watchdogTimer.unref?.();
  }

  /**
   * Schedule a reconnection attempt using exponential backoff.
   *
   * Delays follow the series 1 s, 2 s, 4 s, 8 s, … capped at 60 s.
   * No-op when the process is shutting down, the session is permanently
   * logged out, or a reconnect is already pending.
   */
  function scheduleReconnect(): void {
    if (stopped || permanentlyLoggedOut || reconnectTimer) return;

    reconnectAttempts++;
    const delay = Math.min(
      1_000 * Math.pow(2, reconnectAttempts - 1),
      MAX_RECONNECT_DELAY_MS
    );

    log(`WhatsApp reconnecting in ${delay / 1_000}s (attempt ${reconnectAttempts})...`);

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!stopped) {
        openSocket().catch((err) => {
          // A failed attempt must not end the loop — without this the watcher
          // logs one error and then sits disconnected forever.
          log(`Reconnect error: ${err}`);
          scheduleReconnect();
        });
      }
    }, delay);
  }

  /**
   * Create a new Baileys WebSocket and attach all event handlers.
   *
   * This function is called once on startup and again after each
   * `scheduleReconnect` delay fires.  Each invocation completely replaces
   * the previous socket; the module-level `watcherSock` reference is updated
   * via `setWatcherSock()` so IPC handlers always see the current socket.
   *
   * Key socket options:
   * - `syncFullHistory: false` — only sync recent history to avoid long delays.
   * - `markOnlineOnConnect: false` — do not show "online" presence on connect.
   * - `shouldSyncHistoryMessage` — accept RECENT, PUSH_NAME, INITIAL_BOOTSTRAP,
   *   and ON_DEMAND sync types so history fetches work correctly.
   */
  async function openSocket(): Promise<void> {
    const { state: authState, saveCreds } = await useMultiFileAuthState(authDir);

    // fetchLatestBaileysVersion() is an unbounded network call. If it hangs,
    // openSocket() never settles and the reconnect loop dies silently — so cap
    // it and fall back to the version bundled with Baileys.
    const version = await Promise.race([
      fetchLatestBaileysVersion().then(({ version: v }) => v),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), VERSION_FETCH_TIMEOUT_MS)),
    ]).catch(() => undefined);

    if (!version) {
      log("Could not fetch latest WhatsApp version in time — using bundled version.");
    }

    sock = makeWASocket({
      auth: {
        creds: authState.creds,
        keys: makeCacheableSignalKeyStore(authState.keys, logger),
      },
      ...(version ? { version } : {}),
      browser: ["Whazaa", "cli", "0.1.0"],
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      logger,
      // Accept RECENT, PUSH_NAME, INITIAL_BOOTSTRAP, and ON_DEMAND history so
      // chatStore and contactStore populate on connect, and on-demand history
      // fetches (fetchMessageHistory) receive their responses.
      shouldSyncHistoryMessage: (msg) => {
        const t = msg.syncType;
        const { HistorySyncType } = proto.HistorySync;
        return (
          t === HistorySyncType.RECENT ||
          t === HistorySyncType.PUSH_NAME ||
          t === HistorySyncType.INITIAL_BOOTSTRAP ||
          t === HistorySyncType.ON_DEMAND
        );
      },
    });

    // Expose socket and status to module scope for IPC handlers
    setWatcherSock(sock);

    // --- Populate chatStore and contactStore from initial history sync -------
    sock.ev.on("messaging-history.set", ({ chats, contacts, messages, syncType }) => {
      for (const chat of chats) {
        if (chat.id) {
          chatStore.set(chat.id, chat);
        }
      }
      for (const contact of contacts) {
        if (contact.id) {
          contactStore.set(contact.id, contact);
        }
      }

      // Store messages in messageStore keyed by JID (used as history anchors)
      if (messages && messages.length > 0) {
        for (const msg of messages) {
          const jid = msg.key?.remoteJid;
          if (!jid) continue;
          if (!messageStore.has(jid)) messageStore.set(jid, []);
          const arr = messageStore.get(jid)!;
          if (!arr.some((m) => m.key?.id === msg.key?.id)) {
            arr.push(msg);
          }
        }
        log(`messaging-history.set: stored ${messages.length} messages across ${messageStore.size} JIDs (syncType=${syncType})`);
      }

      log(`messaging-history.set: ${chats.length} chats, ${contacts.length} contacts — store: ${chatStore.size} chats, ${contactStore.size} contacts`);
      saveStoreCache();
    });

    // --- Populate chatStore from WhatsApp sync events -----------------------
    sock.ev.on("chats.upsert", (chats) => {
      for (const chat of chats) {
        if (chat.id) {
          chatStore.set(chat.id, chat);
        }
      }
      log(`chats.upsert: ${chats.length} chats — store now has ${chatStore.size}`);
      saveStoreCache();
    });

    sock.ev.on("chats.update", (updates) => {
      for (const update of updates) {
        if (!update.id) continue;
        const existing = chatStore.get(update.id);
        if (existing) {
          Object.assign(existing, update);
        } else {
          // Received update for a chat we haven't seen yet — store it as-is
          chatStore.set(update.id, update as Chat);
        }
      }
    });

    sock.ev.on("chats.delete", (jids) => {
      for (const jid of jids) {
        chatStore.delete(jid);
      }
    });

    // --- Populate contactStore from WhatsApp sync events --------------------
    sock.ev.on("contacts.upsert", (contacts) => {
      for (const contact of contacts) {
        if (contact.id) {
          contactStore.set(contact.id, contact);
        }
      }
      saveStoreCache();
    });

    sock.ev.on("contacts.update", (updates) => {
      for (const update of updates) {
        if (!update.id) continue;
        const existing = contactStore.get(update.id);
        if (existing) {
          Object.assign(existing, update);
        } else {
          contactStore.set(update.id, update as Contact);
        }
      }
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        watcherStatus.awaitingQR = true;
        // Print QR to stderr — the watcher owns the terminal
        printQR(qr);
      }

      if (connection === "open") {
        watcherStatus.awaitingQR = false;
        watcherStatus.connected = true;
        connStatus.connected = true;
        reconnectAttempts = 0;
        connectionReplacedCount = 0;
        disarmWatchdog();

        const jid = sock?.user?.id ?? null;
        if (jid) {
          const number = jid.split(":")[0].split("@")[0];
          connStatus.phoneNumber = number;
          connStatus.selfJid = `${number}@s.whatsapp.net`;
          watcherStatus.phoneNumber = number;
          watcherStatus.selfJid = `${number}@s.whatsapp.net`;
        }
        const lid = (sock?.user as unknown as Record<string, unknown>)?.lid as string | undefined;
        if (lid) {
          connStatus.selfLid = lid;
          watcherStatus.selfLid = lid;
        }

        const isReconnect = reconnectAttempts > 0;
        log(`WhatsApp ${isReconnect ? "reconnected" : "connected"}. Phone: +${watcherStatus.phoneNumber ?? "unknown"}`);

        // Send a confirmation to WhatsApp so remote users know what happened.
        import("./send.js").then(({ watcherSendMessage }) => {
          const msg = isReconnect
            ? "Whazaa reconnected (WhatsApp dropped the connection)."
            : "Whazaa watcher started.";
          watcherSendMessage(msg, undefined, { broadcast: false }).catch(() => {});
        }).catch(() => {});
      }

      if (connection === "close") {
        watcherStatus.connected = false;
        connStatus.connected = false;
        stopTypingIndicator();
        setWatcherSock(null);
        sock = null;
        armWatchdog();

        const statusCode =
          (lastDisconnect?.error as { output?: { statusCode?: number } })?.output
            ?.statusCode;

        if (statusCode === DisconnectReason.loggedOut) {
          permanentlyLoggedOut = true;
          disarmWatchdog(); // a respawn cannot fix this — re-pairing is manual
          log("Logged out (401). Run 'npx whazaa setup' to re-pair.");
          return;
        }

        if (statusCode === DisconnectReason.connectionReplaced) {
          connectionReplacedCount++;
          if (connectionReplacedCount >= 3) {
            // Deliberate give-up, already logged loudly — respawning would just
            // resume fighting the other instance for the session.
            disarmWatchdog();
            log(
              "Connection replaced (440) 3 times — another instance holds the session. " +
              "Stopping reconnection. Use whatsapp_restart to recover."
            );
            return;
          }
          if (!stopped) {
            log(
              `Connection replaced (440) by another instance (${connectionReplacedCount}/3). ` +
              "Retrying with longer backoff..."
            );
            reconnectAttempts = Math.max(reconnectAttempts, 4); // at least 16s
            scheduleReconnect();
          }
          return;
        }

        if (!stopped) {
          const errMsg = lastDisconnect?.error?.message ?? "unknown";
          log(`Connection closed (code=${statusCode ?? "?"}, reason=${errMsg}). Will reconnect...`);
          scheduleReconnect();
        }
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (!connStatus.selfJid && !connStatus.selfLid && !connStatus.phoneNumber) return;

      const stripDevice = (jid: string) => jid.replace(/:\d+@/, "@");
      const selfLid = connStatus.selfLid ? stripDevice(connStatus.selfLid) : null;

      for (const msg of messages) {
        const remoteJid = msg.key?.remoteJid;

        // Store all messages in messageStore regardless of body content
        // (needed as history anchors for fetchMessageHistory)
        if (remoteJid) {
          const jidNorm = stripDevice(remoteJid);
          if (!messageStore.has(jidNorm)) messageStore.set(jidNorm, []);
          const arr = messageStore.get(jidNorm)!;
          if (!arr.some((m) => m.key?.id === msg.key?.id)) {
            arr.push(msg);
            saveStoreCache();
          }
        }

        const body =
          msg.message?.conversation ??
          msg.message?.extendedTextMessage?.text ??
          null;

        // Detect image (or sticker) messages — these have no text body
        const isImage =
          !body &&
          (msg.message?.imageMessage != null || msg.message?.stickerMessage != null);

        // Detect audio/voice note messages — these have no text body
        const isAudio = !body && msg.message?.audioMessage != null;

        // Detect document or video messages — files sent via WhatsApp
        const isDocument =
          !body && !isImage && !isAudio &&
          (msg.message?.documentMessage != null || msg.message?.videoMessage != null);

        if (!body && !isImage && !isAudio && !isDocument) continue;
        if (!remoteJid) continue;

        const remoteJidNorm = stripDevice(remoteJid);
        const isSelfChat =
          (connStatus.selfJid && remoteJidNorm === stripDevice(connStatus.selfJid)) ||
          (selfLid && remoteJidNorm === selfLid) ||
          (connStatus.phoneNumber && remoteJid.startsWith(connStatus.phoneNumber));

        const msgId = msg.key?.id ?? randomUUID();
        const timestamp = Number(msg.messageTimestamp) * 1_000;

        // Skip self-echo (messages sent by this watcher process)
        if (msgId && sentMessageIds.has(msgId)) {
          sentMessageIds.delete(msgId);
          continue;
        }

        // Ask the hub what this message is. Only kind=operator may be typed.
        const isGroup = remoteJidNorm.endsWith("@g.us");
        const audioMsg0 = isAudio ? msg.message!.audioMessage! : null;
        const info: InboundInfo = {
          chatJid: remoteJidNorm,
          fromMe: msg.key?.fromMe === true,
          senderJid: isGroup ? (msg.key?.participant ? stripDevice(msg.key.participant) : undefined) : undefined,
          senderName: msg.pushName || undefined,
          groupName: isGroup ? (chatStore.get(remoteJid)?.name ?? chatStore.get(remoteJidNorm)?.name ?? undefined) : undefined,
          text: body ?? (isImage ? "[image]" : isAudio ? "[voice note]" : "[file]"),
          designatedChats: [
            ...(connStatus.selfJid ? [stripDevice(connStatus.selfJid)] : []),
            ...(selfLid ? [selfLid] : []),
            ...(isSelfChat ? [remoteJidNorm] : []),
          ],
          audio: isAudio,
          live: type === "notify",
          timestamp,
        };
        let verdictFull: InboundVerdict = { kind: "ignore", transcribe: false, speaker: "" };
        try {
          verdictFull = await classify(info);
        } catch (err) {
          log(`whatsapp_inbound failed for ${remoteJidNorm}: ${err instanceof Error ? err.message : String(err)} — not delivered as operator input`);
        }
        const verdict = verdictFull.kind;

        // Voice note in a chat with a transcribe subscription: mirror the transcript back.
        if (isAudio && verdictFull.transcribe && !info.text.startsWith(MIRROR_PREFIX)) {
          const sockRef = sock;
          if (sockRef) {
            const seconds = audioMsg0?.seconds ?? 0;
            const isPtt = audioMsg0?.ptt === true;
            // Name the speaker locally (pushName > contact store > phone number),
            // never a raw "@lid" id; the hub's speaker is only a fallback.
            const speaker = await resolveSpeakerName(msg, {
              lidMapping: sockRef.signalRepository?.lidMapping ?? null,
            });
            const verdictForMirror: InboundVerdict = {
              ...verdictFull,
              speaker: speaker || verdictFull.speaker || "Someone",
            };
            void mirrorVoiceNote(verdictForMirror, remoteJidNorm, info.text, seconds, {
              transcribe: () => downloadAudioAndTranscribe(msg, sockRef, seconds, isPtt),
              send: async (jid, text) => {
                const { watcherSendMessage } = await import("./send.js");
                return watcherSendMessage(text, jid, { broadcast: false });
              },
            });
          }
        }

        const isOperator = verdict === "operator" && !!isSelfChat;
        if (isSelfChat && !isOperator) {
          log(`Self-chat message not delivered as operator input (hub verdict: ${verdict})`);
          continue;
        }

        if (isOperator) {
          noteSelfChatJid(remoteJid);
          if (isImage) {
            // Download image to temp file, then deliver path (+ optional caption) to iTerm2
            const caption =
              msg.message?.imageMessage?.caption ??
              null;
            // Capture sock reference at this point for the async download
            const sockRef = sock;
            if (sockRef) {
              downloadImageToTemp(msg, sockRef).then((filePath) => {
                if (!filePath) return;
                adapterStats.messagesReceived++;
                adapterStats.lastMessageAt = Date.now();
                // Deliver image path first, then caption as a separate message
                if (caption) {
                  onMessage(`${filePath} ${caption}`, msgId, timestamp);
                } else {
                  onMessage(filePath, msgId, timestamp);
                }
              }).catch((err) => {
                log(`Image delivery error: ${err}`);
                adapterStats.errors++;
              });
            }
          } else if (isAudio) {
            // Download audio, transcribe with Whisper, deliver transcript to iTerm2
            const audioMsg = msg.message!.audioMessage!;
            const duration = audioMsg.seconds ?? 0;
            const isPtt = audioMsg.ptt === true;
            const sockRef = sock;
            if (sockRef) {
              downloadAudioAndTranscribe(msg, sockRef, duration, isPtt).then((result) => {
                if (!result) return;
                adapterStats.messagesReceived++;
                adapterStats.lastMessageAt = Date.now();
                onMessage(result, msgId, timestamp);
              }).catch((err) => {
                log(`Audio delivery error: ${err}`);
                adapterStats.errors++;
              });
            }
          } else if (isDocument) {
            // Download document/video to ~/Downloads, deliver path to iTerm2
            const sockRef = sock;
            if (sockRef) {
              downloadDocumentToDownloads(msg, sockRef).then((result) => {
                if (!result) return;
                adapterStats.messagesReceived++;
                adapterStats.lastMessageAt = Date.now();
                const parts = [`[File]: ${result.path}`];
                if (result.caption) parts.push(result.caption);
                onMessage(parts.join(" "), msgId, timestamp);
              }).catch((err) => {
                log(`Document delivery error: ${err}`);
                adapterStats.errors++;
              });
            }
          } else {
            // Existing behaviour: deliver to iTerm2 and MCP client queue
            adapterStats.messagesReceived++;
            adapterStats.lastMessageAt = Date.now();
            onMessage(body!, msgId, timestamp);
          }
        } else {
          // Not operator input: local per-contact queue only (whatsapp_receive); never typed.
          // Store in per-contact queue and update directory
          const senderName =
            (msg.pushName ?? null) ||
            (msg.key?.participant
              ? null
              : null);
          trackContact(remoteJidNorm, senderName, timestamp);
          if (body) {
            adapterStats.messagesReceived++;
            adapterStats.lastMessageAt = Date.now();
            enqueueContactMessage(remoteJidNorm, body, timestamp);
            log(`Incoming from ${remoteJidNorm}${senderName ? ` (${senderName})` : ""}: ${body.slice(0, 60)}`);
          } else if (isAudio) {
            // Transcribe non-self-chat voice notes and enqueue for whatsapp_receive
            const audioMsg = msg.message!.audioMessage!;
            const duration = audioMsg.seconds ?? 0;
            const isPtt = audioMsg.ptt === true;
            const sockRef = sock;
            if (sockRef) {
              downloadAudioAndTranscribe(msg, sockRef, duration, isPtt).then((transcript) => {
                if (!transcript) return;
                adapterStats.messagesReceived++;
                adapterStats.lastMessageAt = Date.now();
                enqueueContactMessage(remoteJidNorm, transcript, timestamp);
                log(`Transcribed audio from ${remoteJidNorm}${senderName ? ` (${senderName})` : ""}: ${transcript.slice(0, 60)}`);
              }).catch((err) => {
                log(`Non-self audio transcription error: ${err}`);
                adapterStats.errors++;
              });
            } else {
              log(`Incoming audio from ${remoteJidNorm}${senderName ? ` (${senderName})` : ""} (no sock, skipping transcription)`);
            }
          } else if (isDocument) {
            const sockRef = sock;
            if (sockRef) {
              downloadDocumentToDownloads(msg, sockRef).then((result) => {
                if (!result) return;
                adapterStats.messagesReceived++;
                adapterStats.lastMessageAt = Date.now();
                const parts = [`[File]: ${result.path}`];
                if (result.caption) parts.push(result.caption);
                enqueueContactMessage(remoteJidNorm, parts.join(" "), timestamp);
                log(`Document from ${remoteJidNorm}${senderName ? ` (${senderName})` : ""}: ${result.fileName}`);
              }).catch((err) => {
                log(`Non-self document download error: ${err}`);
                adapterStats.errors++;
              });
            }
          } else {
            log(`Incoming image from ${remoteJidNorm}${senderName ? ` (${senderName})` : ""} (not forwarded to iTerm2)`);
          }
        }
      }
    });
  }

  await openSocket().catch((err) => {
    log(`Initial connect error: ${err}`);
    scheduleReconnect();
  });

  /**
   * Initiate a fresh QR-pairing flow without restarting the watcher process.
   *
   * Tears down the current socket (if any), resets all connection state flags,
   * and calls `openSocket()` so a new QR code is printed to the terminal.
   * Exposed in the returned object so the IPC `login` command can invoke it.
   */
  async function triggerLogin(): Promise<void> {
    permanentlyLoggedOut = false;
    reconnectAttempts = 0;
    connectionReplacedCount = 0;

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (sock) {
      try {
        sock.end(undefined);
      } catch {
        // ignore
      }
      sock = null;
      setWatcherSock(null);
    }

    setWatcherStatus({
      connected: false,
      phoneNumber: null,
      selfJid: null,
      selfLid: null,
      awaitingQR: false,
    });
    Object.assign(connStatus, {
      connected: false,
      phoneNumber: null,
      selfJid: null,
      selfLid: null,
    });

    await openSocket();
  }

  /**
   * Perform a graceful shutdown of the WhatsApp connection.
   *
   * Sets the `stopped` flag so `scheduleReconnect` becomes a no-op, cancels
   * any pending reconnect timer, and closes the Baileys socket.  Called by the
   * watcher's SIGINT/SIGTERM handler to ensure clean teardown.
   */
  function cleanup(): void {
    stopped = true;
    disarmWatchdog();

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (sock) {
      try {
        sock.end(undefined);
      } catch {
        // ignore
      }
      sock = null;
      setWatcherSock(null);
    }
  }

  return { cleanup, triggerLogin };
}
