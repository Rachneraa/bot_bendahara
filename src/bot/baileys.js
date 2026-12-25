import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  downloadMediaMessage,
  Browsers
} from '@whiskeysockets/baileys';
import pino from 'pino';
import path from 'path';
import fs from 'fs';
import { isUserAdmin, getCachedGroupMetadata } from './adminHandler.js';
import {
  handleCommand,
  hasActiveSession,
  handleInteractiveChoice,
  isTrackedLmsList,
  isTrackedLmsDoc,
  isAiThreadDoc,
  isSubstantiveMaterialQuestion,
  handleLmsNumberReply,
  handleMaterialQuestionReply
} from './commandHandler.js';
import { getSetting, setSetting } from '../services/messageService.js';
import { cleanPhoneNumber } from '../utils/formatter.js';

import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const AUTH_DIR = path.resolve(__dirname, '../../auth_info');
if (!fs.existsSync(AUTH_DIR)) {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
}

// Global state bot yang dapat diakses oleh Web Dashboard & Health Check
export const botState = {
  status: 'disconnected', // 'disconnected' | 'connecting' | 'waiting_code' | 'connected'
  step: 'idle',
  pairingCode: null,
  pairingCodeCreatedAt: null,
  botNumber: null,
  lastError: null,
  socket: null,
  qr: null,
  lastActivePing: null
};

export const recentMessageLogs = [];
export function addMessageLog(entry) {
  recentMessageLogs.unshift({
    time: new Date().toISOString(),
    ...entry
  });
  if (recentMessageLogs.length > 30) recentMessageLogs.pop();
}

let isInitializing = false;
let watchdogInterval = null;
let lastPingTime = 0;

/**
 * Hancurkan socket lama tanpa memicu event loop rekoneksi
 */
function destroySocket(sock, reason = 'Socket destroyed') {
  if (!sock) return;
  try {
    sock.ev?.removeAllListeners('connection.update');
    sock.ev?.removeAllListeners('creds.update');
    sock.ev?.removeAllListeners('messages.upsert');
  } catch (_) {}
  try { sock.ws?.terminate(); } catch (_) {}
  try { sock.end(new Error(reason)); } catch (_) {}
}

/**
 * Ekstrak teks pesan WhatsApp secara komprehensif,
 * mendukung ephemeral (pesan sementara), view-once, caption media, dan pesan biasa.
 */
export function extractMessageText(msg) {
  if (!msg || !msg.message) return '';
  const m = msg.message;
  const inner =
    m.ephemeralMessage?.message ||
    m.viewOnceMessage?.message ||
    m.viewOnceMessageV2?.message ||
    m.documentWithCaptionMessage?.message ||
    m;

  return (
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    inner.imageMessage?.caption ||
    inner.videoMessage?.caption ||
    inner.documentMessage?.caption ||
    m.conversation ||
    m.extendedTextMessage?.text ||
    ''
  );
}

export async function downloadImageFromMessage(msg) {
  if (!msg?.message) return null;
  const inner =
    msg.message.ephemeralMessage?.message ||
    msg.message.viewOnceMessage?.message ||
    msg.message.viewOnceMessageV2?.message ||
    msg.message.documentWithCaptionMessage?.message ||
    msg.message;

  const directImg = inner.imageMessage;
  const quoted = inner.extendedTextMessage?.contextInfo?.quotedMessage;
  const quotedImg = quoted?.imageMessage || quoted?.viewOnceMessage?.message?.imageMessage;

  if (!directImg && !quotedImg) return null;

  const targetMsg = directImg
    ? msg
    : { key: msg.key, message: { imageMessage: quotedImg } };
  const imgObj = directImg || quotedImg;

  const buffer = await downloadMediaMessage(targetMsg, 'buffer', {});
  if (!buffer || buffer.length === 0) return null;

  return {
    base64: buffer.toString('base64'),
    mimeType: imgObj.mimetype || 'image/jpeg',
    name: 'whatsapp_image.jpg'
  };
}

export async function downloadDocumentFromQuotedMessage(msg) {
  if (!msg?.message) return null;
  const inner =
    msg.message.ephemeralMessage?.message ||
    msg.message.documentWithCaptionMessage?.message ||
    msg.message;
  const quoted = inner.extendedTextMessage?.contextInfo?.quotedMessage;
  const docMsg = quoted?.documentMessage || quoted?.documentWithCaptionMessage?.message?.documentMessage;
  if (!docMsg) return null;

  const buffer = await downloadMediaMessage({ key: msg.key, message: { documentMessage: docMsg } }, 'buffer', {});
  if (!buffer || buffer.length === 0) return null;

  return {
    buffer,
    fileName: docMsg.fileName || docMsg.title || 'materi.pptx',
    mimetype: docMsg.mimetype || 'application/octet-stream',
    caption: docMsg.caption || ''
  };
}

/**
 * Memaksa pembersihan socket lama dan melakukan inisialisasi ulang
 */
export async function forceReconnect(reason = 'Manual/Watchdog Reconnect') {
  if (isInitializing) {
    console.log(`[WA] Inisialisasi sedang berlangsung, lewati forceReconnect (${reason})`);
    return botState.socket;
  }
  console.log(`[WA] 🔄 Memicu forceReconnect: ${reason}`);
  const oldSock = botState.socket;
  botState.socket = null;
  destroySocket(oldSock, reason);

  botState.status = 'disconnected';
  botState.step = 'disconnected';
  botState.lastError = reason;
  return await initBaileys();
}

/**
 * Cek apakah socket WebSocket Baileys benar-benar berstatus OPEN
 */
export function isSocketOpen(sock = botState.socket) {
  if (!sock || !sock.ws) return false;
  return sock.ws.isOpen === true || sock.ws.socket?.readyState === 1;
}

/**
 * Background Watchdog untuk mendeteksi TCP half-open (zombie connection)
 * Menjaga NAT router/cPanel tidak memutus idle socket selama berjam-jam
 */
function startWatchdog() {
  if (watchdogInterval) clearInterval(watchdogInterval);
  watchdogInterval = setInterval(async () => {
    try {
      if (process.env.ENABLE_WHATSAPP === 'false') return;

      const sock = botState.socket;
      if (!sock) return;

      if (botState.status === 'connected') {
        if (!isSocketOpen(sock)) {
          console.warn('[WATCHDOG] ⚠️ WebSocket tidak dalam status OPEN. Memaksa rekoneksi...');
          await forceReconnect('WebSocket state not OPEN');
          return;
        }

        // Catat waktu aktif. TCP keepalive sudah dijaga otomatis oleh WebSocket transport (keepAliveIntervalMs: 15_000)
        // Jangan panggil sendPresenceUpdate('available') di interval berkala karena akan memicu deteksi bot WhatsApp (Logout 401).
        botState.lastActivePing = new Date().toISOString();
      }
    } catch (err) {
      console.error('[WATCHDOG] Error watchdog:', err.message);
    }
  }, 30_000); // Evaluasi tiap 30 detik
}

const LOCK_FILE = path.join(AUTH_DIR, 'bot.pid');

export function acquireBotLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const existingPid = parseInt(fs.readFileSync(LOCK_FILE, 'utf-8').trim(), 10);
      if (existingPid && existingPid !== process.pid) {
        try {
          process.kill(existingPid, 0);
          console.warn(`[WA] ⚠️ Menghentikan proses worker lama PID: ${existingPid} untuk regenerasi sesi bersih.`);
          try {
            process.kill(existingPid, 'SIGKILL');
          } catch (_) {}
        } catch (_) {
          // Process lama sudah mati, boleh ambil alih lock
        }
      }
    }
    fs.writeFileSync(LOCK_FILE, String(process.pid));
    return true;
  } catch (err) {
    console.warn('[WA] Gagal mengunci bot.pid:', err.message);
    return true;
  }
}

export function releaseBotLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const existingPid = parseInt(fs.readFileSync(LOCK_FILE, 'utf-8').trim(), 10);
      if (existingPid === process.pid) {
        fs.unlinkSync(LOCK_FILE);
      }
    }
  } catch (_) {}
}

process.on('exit', releaseBotLock);
process.on('SIGINT', () => { releaseBotLock(); process.exit(0); });
process.on('SIGTERM', () => { releaseBotLock(); process.exit(0); });

export async function initBaileys() {
  if (isInitializing) {
    console.log('[WA] Inisialisasi Baileys sedang berlangsung...');
    return botState.socket;
  }

  if (!acquireBotLock()) {
    return null;
  }

  isInitializing = true;
  botState.step = 'starting';
  botState.status = 'connecting';

  // Bersihkan socket lama tanpa memicu listener rekoneksi ganda
  if (botState.socket) {
    const oldSock = botState.socket;
    botState.socket = null;
    destroySocket(oldSock, 'Replaced by initBaileys');
  }

  try {
    botState.step = 'loading_auth';
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    botState.step = 'fetching_version';
    let version = [2, 3000, 1049240009];
    try {
      const vPromise = typeof fetchLatestWaWebVersion === 'function' ? fetchLatestWaWebVersion() : fetchLatestBaileysVersion();
      const tPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000));
      const res = await Promise.race([vPromise, tPromise]);
      if (res && res.version) version = res.version;
    } catch (e) {
      console.warn('[WA] Menggunakan fallback WhatsApp Web version:', e.message);
    }

    console.log(`[WA] Menggunakan Baileys WhatsApp Web v${version.join('.')}`);
    botState.step = 'creating_socket';

    const logger = pino({ level: 'silent' });

    const sock = makeWASocket({
      version,
      logger,
      printQRInTerminal: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger)
      },
      browser: Browsers.ubuntu('Chrome'),
      generateHighQualityLinkPreview: true,
      syncFullHistory: false,
      keepAliveIntervalMs: 25_000,
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
      retryRequestDelayMs: 500
    });

    botState.socket = sock;
    botState.step = sock.authState.creds.registered ? 'waiting_connection_open' : 'unregistered';

    // Jalankan watchdog heartbeat
    startWatchdog();

    // Event Listener Kredensial
    sock.ev.on('creds.update', saveCreds);

    // Event Listener Koneksi
    sock.ev.on('connection.update', async (update) => {
      // Pastikan event ini hanya milik socket aktif saat ini
      if (botState.socket !== sock) {
        return;
      }

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        botState.qr = qr;
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        botState.status = 'disconnected';
        botState.step = 'disconnected';
        if (!botState.pairingCodeCreatedAt || Date.now() - botState.pairingCodeCreatedAt > 60_000) {
          botState.pairingCode = null;
          botState.pairingCodeCreatedAt = null;
        }
        botState.lastError = `Disconnected (code: ${statusCode}, reason: ${lastDisconnect?.error?.message || 'unknown'})`;
        console.log(`[WA] Koneksi terputus (status: ${statusCode}). Mencoba rekoneksi...`);

        // Mencoba reconnect secara berkala tanpa menghapus auth_info sembarangan
        // Kredensial hanya dihapus bersih jika admin sengaja menekan tombol 'Reset Sesi' di Web Dashboard
        setTimeout(() => {
          if (botState.status === 'disconnected') {
            initBaileys().catch(e => console.error('[WA] Reconnect error:', e.message));
          }
        }, 5000);
      } else if (connection === 'open') {
        botState.status = 'connected';
        botState.step = 'connected';
        botState.pairingCode = null;
        botState.pairingCodeCreatedAt = null;
        botState.lastError = null;
        botState.botNumber = sock.user?.id ? sock.user.id.split(':')[0] : 'Aktif';
        botState.lastActivePing = new Date().toISOString();
        lastPingTime = Date.now();
        console.log(`[WA] ✅ Bot berhasil terhubung! ID: ${sock.user?.id}`);
      }
    });

    // Event Listener Pesan Masuk
    sock.ev.on('messages.upsert', async (m) => {
      try {
        if (botState.socket !== sock) return;
        if (m.type !== 'notify' && m.type !== 'append') return;

        for (const msg of m.messages) {
          if (!msg.message || msg.key.fromMe) continue;

          // Ambil isi teks pesan secara komprehensif
          const rawText = extractMessageText(msg);

          const fromJid = msg.key.remoteJid;
          const isGroup = fromJid.endsWith('@g.us');
          const senderJid = isGroup ? (msg.key.participant || msg.participant) : fromJid;
          const senderNumber = cleanPhoneNumber(senderJid);

          const messageInfo = {
            rawText,
            fromJid,
            isGroup,
            groupJid: isGroup ? fromJid : null,
            senderJid,
            senderNumber,
            rawMsg: msg
          };

          const sessionKey = `${fromJid}_${senderNumber}`;
          const isPending = hasActiveSession(sessionKey);
          const trimmed = rawText.trim().toLowerCase();
          const isChoiceInput = /^(?:!bot\s+)?(\d+|batal|cancel|ya|y|simpan)$/i.test(trimmed);

          // Jika ada sesi konfirmasi nama aktif dan admin membalas pilihan (misal: 1, 2, batal)
          if (isPending && isChoiceInput) {
            const isAdmin = await isUserAdmin(sock, messageInfo);
            if (isAdmin) {
              await handleInteractiveChoice(sock, messageInfo, sessionKey);
              continue;
            }
          }

          // Jika user me-reply pesan daftar materi LMS dari bot dengan angka (misal: "1" atau "1, 3")
          const innerMsg =
            msg.message?.ephemeralMessage?.message ||
            msg.message?.viewOnceMessage?.message ||
            msg.message?.viewOnceMessageV2?.message ||
            msg.message?.documentWithCaptionMessage?.message ||
            msg.message;
          const replyContext =
            innerMsg?.extendedTextMessage?.contextInfo ||
            innerMsg?.imageMessage?.contextInfo ||
            innerMsg?.videoMessage?.contextInfo;
          const quotedStanzaId = replyContext?.stanzaId;
          const isNumberListReply = /^\d+(?:\s*[,\s]\s*\d+)*$/.test(trimmed);
          if (quotedStanzaId && isNumberListReply && isTrackedLmsList(quotedStanzaId)) {
            let isAdmin = false;
            try {
              isAdmin = await isUserAdmin(sock, messageInfo);
            } catch (_) {}
            await handleLmsNumberReply(sock, messageInfo, quotedStanzaId, isAdmin);
            continue;
          }

          // Jika user me-reply file PPTX/PDF, daftar materi, atau jawaban AI bot dengan pertanyaan/lanjutan (tanpa perlu !bot pan)
          if (quotedStanzaId && !trimmed.startsWith('!bot') && !trimmed.startsWith('!tampil')) {
            const quotedMsg = replyContext?.quotedMessage;
            const quotedDoc = quotedMsg?.documentMessage || quotedMsg?.documentWithCaptionMessage?.message?.documentMessage;
            const quotedText = quotedMsg?.conversation || quotedMsg?.extendedTextMessage?.text || '';

            const botNum = cleanPhoneNumber(sock?.user?.id || botState.botNumber || '');
            const botLid = cleanPhoneNumber(sock?.user?.lid || '');
            const quotedSender = cleanPhoneNumber(replyContext?.participant || '');
            const isFromBot = Boolean(!quotedSender || (botNum && quotedSender === botNum) || (botLid && quotedSender === botLid));

            const isBotDoc = Boolean(quotedDoc && isFromBot);
            const looksLikePriorAiAnswer = Boolean(
              isFromBot &&
              !quotedDoc &&
              quotedText.length > 80 &&
              !/^(⚠️|❌|🔒|⏳|💎|📦|📚 \*LMS UNIKOM)/.test(quotedText.trim()) &&
              !quotedText.includes('!bot kas') &&
              !quotedText.includes('!bot menu')
            );

            const isFollowUpThread = isAiThreadDoc(quotedStanzaId) || looksLikePriorAiAnswer;
            if (
              isSubstantiveMaterialQuestion(rawText, isFollowUpThread) &&
              (isTrackedLmsList(quotedStanzaId) || isTrackedLmsDoc(quotedStanzaId) || isBotDoc || looksLikePriorAiAnswer)
            ) {
              if (looksLikePriorAiAnswer && !isTrackedLmsDoc(quotedStanzaId)) {
                messageInfo.quotedBotText = quotedText;
              }
              await handleMaterialQuestionReply(sock, messageInfo, quotedStanzaId);
              continue;
            }
          }

          // Cek jika perintah diawali '!bor' (toleransi typo)
          if (trimmed.startsWith('!bor')) {
            // Lanjutkan proses sebagai perintah bot
          } else if (!trimmed.startsWith('!bot') && !trimmed.startsWith('!tampil')) {
            // Deteksi jika user mengetik perintah valid tetapi lupa menyertakan awalan '!bot'
            const knownMatch = trimmed.match(/^!(kas|jadwal|kuliah|tugas|ujian|minggu-tenang|minggutenang|sweat-week|sweatweek|spin|acak|notif|test|pan)\b/i);
            if (knownMatch) {
              const properCmd = `!bot ${rawText.trim().slice(1)}`;
              try {
                await sock.sendMessage(fromJid, {
                  text: `💡 *Perintah Membutuhkan Awalan !bot*\n\nGunakan kata \`!bot\` di depan perintah, contoh:\n👉 \`${properCmd}\``
                }, { quoted: msg });
              } catch (_) {}
            }
            continue;
          }

          // Verifikasi hak akses Admin (Admin Grup atau Whitelist)
          let isAdmin = false;
          try {
            isAdmin = await isUserAdmin(sock, messageInfo);
          } catch (authErr) {
            console.error('[AUTH ERROR]', authErr.message);
          }

          addMessageLog({
            fromJid,
            isGroup,
            senderJid,
            senderNumber,
            pushName: msg.pushName || null,
            rawText,
            isAdmin
          });

          // Eksekusi router perintah (perintah publik tetap berjalan, perintah admin diproteksi di router)
          await handleCommand(sock, messageInfo, isAdmin);
        }
      } catch (err) {
        console.error('[WA] Error saat memproses pesan:', err);
      }
    });

    return sock;
  } catch (error) {
    console.error('[WA] Gagal inisialisasi Baileys:', error);
    botState.status = 'disconnected';
    botState.lastError = error.message;
    return null;
  } finally {
    isInitializing = false;
  }
}

/**
 * Meminta pairing code baru berdasarkan nomor yang diinput dari Web Dashboard
 */
export async function requestPairingCodeManual(phoneNumber) {
  const cleaned = cleanPhoneNumber(phoneNumber);
  await setSetting('bot_phone_number', cleaned);

  if (!botState.socket || !isSocketOpen(botState.socket)) {
    console.log('[WA] Menginisialisasi socket bot untuk pairing...');
    await initBaileys();
    for (let i = 0; i < 20; i++) {
      if (botState.socket && isSocketOpen(botState.socket)) break;
      await new Promise(r => setTimeout(r, 400));
    }
  }

  if (!botState.socket) {
    throw new Error('Socket bot belum siap. Silakan tunggu beberapa detik dan coba lagi.');
  }

  console.log(`[WA] Meminta Pairing Code untuk nomor: ${cleaned}`);
  const code = await botState.socket.requestPairingCode(cleaned);
  botState.pairingCode = code;
  botState.pairingCodeCreatedAt = Date.now();
  botState.status = 'waiting_code';
  botState.botNumber = cleaned;
  return code;
}

/**
 * Reset total sesi WhatsApp (menghapus folder auth_info dan membuat socket segar)
 */
export async function resetAuthSession() {
  console.log('[WA] 🧹 Membersihkan sesi WhatsApp (auth_info)...');
  if (botState.socket) {
    const oldSock = botState.socket;
    botState.socket = null;
    destroySocket(oldSock, 'Manual session reset');
  }
  try {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    fs.mkdirSync(AUTH_DIR, { recursive: true });
  } catch (e) {
    console.error('[WA] Gagal hapus auth_info:', e.message);
  }
  botState.status = 'disconnected';
  botState.step = 'disconnected';
  botState.pairingCode = null;
  botState.lastError = 'Sesi telah direset. Silakan minta pairing code baru.';
  return await initBaileys();
}

/**
 * Mengirim pesan ke grup target dengan opsi mention seluruh anggota (@everyone)
 */
export async function sendGroupNotification(targetGroupJid, text, mentionAll = true) {
  if (!botState.socket || botState.status !== 'connected') {
    throw new Error('Bot belum terhubung ke WhatsApp.');
  }

  let mentions = [];
  if (mentionAll) {
    try {
      const metadata = await getCachedGroupMetadata(botState.socket, targetGroupJid);
      if (metadata && Array.isArray(metadata.participants)) {
        mentions = metadata.participants.map(p => p.id);
      }
    } catch (e) {
      console.warn('[WA] Gagal mengambil metadata grup untuk mention all:', e.message);
    }
  }

  const payload = mentions.length > 0 ? { text, mentions } : { text };
  return await botState.socket.sendMessage(targetGroupJid, payload);
}

/**
 * Mengirim pesan privat (DM) atau pesan ke grup target dengan validasi onWhatsApp untuk nomor pribadi
 * dan tanpa field mentions kosong agar terhindar dari error bad-request Baileys.
 */
export async function sendPrivateMessage(targetNumberOrJid, text) {
  if (!botState.socket || botState.status !== 'connected') {
    throw new Error('Bot belum terhubung ke WhatsApp.');
  }

  const raw = String(targetNumberOrJid || '').trim();
  if (!raw) {
    throw new Error('Target nomor atau grup WhatsApp kosong.');
  }

  if (raw.endsWith('@g.us')) {
    return await botState.socket.sendMessage(raw, { text });
  }

  const digits = cleanPhoneNumber(raw);
  if (!digits || digits.length < 8) {
    throw new Error(`Nomor WhatsApp tidak valid: ${raw}`);
  }

  let candidates = [`${digits}@s.whatsapp.net`];
  try {
    const waCheck = await botState.socket.onWhatsApp(digits);
    const match = Array.isArray(waCheck) ? waCheck[0] : null;
    if (match && match.exists === false) {
      throw new Error(`Nomor ${digits} tidak terdaftar di WhatsApp.`);
    }
    if (match && match.exists) {
      const list = [];
      if (match.lid) list.push(match.lid);
      if (match.jid) list.push(match.jid);
      if (list.length > 0) candidates = [...new Set(list)];
    }
  } catch (err) {
    if (err.message.includes('tidak terdaftar')) throw err;
    console.warn(`[WA] Peringatan onWhatsApp(${digits}):`, err.message);
  }

  let lastErr = null;
  for (const targetJid of candidates) {
    try {
      return await botState.socket.sendMessage(targetJid, { text });
    } catch (err) {
      lastErr = err;
      console.error(`[WA DM ERROR] Gagal kirim ke ${targetJid}:`, err?.message, err?.output?.payload || err?.data || '', err?.stack || '');
    }
  }

  throw lastErr || new Error(`Gagal mengirim pesan ke ${digits}`);
}

export async function getJoinedGroups() {
  if (!botState.socket || botState.status !== 'connected') {
    return [];
  }
  try {
    const groupsMap = await botState.socket.groupFetchAllParticipating();
    return Object.values(groupsMap || {})
      .map(g => ({ jid: g.id, name: g.subject || g.id }))
      .sort((a, b) => a.name.localeCompare(b.name, 'id'));
  } catch (err) {
    console.warn('[WA] Gagal mengambil daftar grup:', err.message);
    return [];
  }
}

export async function sendGroupDocument(targetGroupJid, buffer, { fileName = 'materi.bin', mimetype = 'application/octet-stream', caption = '' } = {}) {
  if (!botState.socket || botState.status !== 'connected') {
    throw new Error('Bot WhatsApp sedang tidak tersambung.');
  }
  if (!targetGroupJid) {
    throw new Error('Grup target WhatsApp belum dikonfigurasi.');
  }

  return await botState.socket.sendMessage(targetGroupJid, {
    document: buffer,
    fileName,
    mimetype,
    caption
  });
}

export default {
  botState,
  initBaileys,
  forceReconnect,
  requestPairingCodeManual,
  resetAuthSession,
  sendGroupNotification,
  sendPrivateMessage,
  getJoinedGroups,
  sendGroupDocument,
  extractMessageText,
  isSocketOpen,
  recentMessageLogs
};
