import tls from 'node:tls';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { query } from '../../config/database.js';
import { getGdriveStatusForUi } from './gdriveService.js';

function getEncKey() {
  const secret = process.env.SESSION_SECRET || process.env.APP_KEY || 'chika-bot-unikom-secret-v1';
  return crypto.createHash('sha256').update(String(secret)).digest();
}

export function encryptSecret(plainText = '') {
  if (!plainText) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

export function decryptSecret(payload = '') {
  if (!payload || !payload.includes(':')) return '';
  try {
    const [ivHex, tagHex, encHex] = payload.split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncKey(), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const dec = Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]);
    return dec.toString('utf8');
  } catch (_) {
    return '';
  }
}

function decodeHtmlEntities(str = '') {
  return String(str || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function mergeCookies(jar, setCookieHeaders = []) {
  for (const raw of setCookieHeaders) {
    const firstPart = String(raw || '').split(';')[0];
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx > 0) {
      const k = firstPart.slice(0, eqIdx).trim();
      const v = firstPart.slice(eqIdx + 1).trim();
      if (v === 'deleted') jar.delete(k);
      else jar.set(k, v);
    }
  }
}

function formatCookieHeader(jar) {
  return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

function parseCookieString(cookieStr = '') {
  const jar = new Map();
  for (const part of String(cookieStr || '').split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx > 0) {
      jar.set(part.slice(0, eqIdx).trim(), part.slice(eqIdx + 1).trim());
    }
  }
  return jar;
}

async function fetchWithCookies(url, { method = 'GET', headers = {}, body, jar = new Map(), maxRedirects = 6, timeoutMs = 15000 } = {}) {
  let currentUrl = url;
  let currentMethod = method;
  let currentBody = body;

  for (let i = 0; i <= maxRedirects; i++) {
    const reqHeaders = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
      ...headers
    };
    const cookieHeader = formatCookieHeader(jar);
    if (cookieHeader) reqHeaders['Cookie'] = cookieHeader;

    const resp = await fetch(currentUrl, {
      method: currentMethod,
      headers: reqHeaders,
      body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : currentBody,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });

    const setCookies = typeof resp.headers.getSetCookie === 'function'
      ? resp.headers.getSetCookie()
      : (resp.headers.get('set-cookie') ? [resp.headers.get('set-cookie')] : []);
    mergeCookies(jar, setCookies);

    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc) return { resp, finalUrl: currentUrl, jar };
      currentUrl = new URL(loc, currentUrl).toString();
      if (resp.status === 301 || resp.status === 302 || resp.status === 303) {
        currentMethod = 'GET';
        currentBody = undefined;
      }
      continue;
    }

    return { resp, finalUrl: currentUrl, jar };
  }

  throw new Error('Terlalu banyak redirect dari server LMS.');
}

/**
 * Decode RFC 2047 MIME encoded header words (=?UTF-8?B?...?= / =?UTF-8?Q?...?=)
 */
export function decodeMimeHeader(raw = '') {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/\r?\n[ \t]+/g, ' ')
    .replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_, charset, enc, text) => {
      try {
        if (enc.toUpperCase() === 'B') {
          return Buffer.from(text, 'base64').toString('utf8');
        }
        const qBytes = text
          .replace(/_/g, ' ')
          .replace(/=([0-9A-Fa-f]{2})/g, (__, hex) => String.fromCharCode(parseInt(hex, 16)));
        return Buffer.from(qBytes, 'latin1').toString('utf8');
      } catch (_) {
        return text;
      }
    })
    .trim();
}

/**
 * Parse Moodle .ics (iCalendar) VEVENT blocks
 */
export function parseIcsEvents(icsText = '') {
  if (!icsText || typeof icsText !== 'string') return [];
  const unfolded = icsText.replace(/\r?\n[ \t]/g, '');
  const blocks = unfolded.split('BEGIN:VEVENT').slice(1);
  const events = [];

  for (const block of blocks) {
    const body = block.split('END:VEVENT')[0] || '';
    const getField = (name) => {
      const m = body.match(new RegExp(`^${name}(?:;[^:]*)?:(.*)$`, 'm'));
      return m ? m[1].trim() : '';
    };

    const uid = getField('UID') || getField('SUMMARY');
    const summary = getField('SUMMARY').replace(/\\n/g, ' ').replace(/\\,/g, ',');
    const dtStartRaw = getField('DTSTART');
    const course = getField('CATEGORIES').replace(/\\,/g, ',');
    const description = getField('DESCRIPTION').replace(/\\n/g, ' ').replace(/\\,/g, ',').slice(0, 180);

    const dm = dtStartRaw.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/);
    if (!dm || !summary) continue;

    let dueDate;
    if (dm[4]) {
      const iso = `${dm[1]}-${dm[2]}-${dm[3]}T${dm[4]}:${dm[5]}:${dm[6]}${dm[7] ? 'Z' : '+07:00'}`;
      dueDate = new Date(iso);
    } else {
      dueDate = new Date(`${dm[1]}-${dm[2]}-${dm[3]}T23:59:00+07:00`);
    }

    if (Number.isNaN(dueDate.getTime())) continue;
    events.push({
      id: uid,
      title: summary,
      course: course || 'LMS UNIKOM',
      dueDate: dueDate.toISOString(),
      description,
      url: ''
    });
  }

  return events.sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate));
}

/**
 * Tukar NIM & Password menjadi Moodle Mobile Web Service Token
 */
export async function loginMoodleForToken({ baseUrl = 'https://lms.unikom.ac.id', username, password }) {
  const cleanUrl = String(baseUrl || 'https://lms.unikom.ac.id').trim().replace(/\/+$/, '');
  if (!username || !password) {
    throw new Error('NIM dan Password LMS wajib diisi.');
  }

  const form = new URLSearchParams({
    username: String(username).trim(),
    password: String(password),
    service: 'moodle_mobile_app'
  });

  const resp = await fetch(`${cleanUrl}/login/token.php`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(12000)
  });

  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    throw new Error('Server LMS mengembalikan respons non-JSON (kemungkinan butuh SSO/CAPTCHA atau akses API ditutup). Gunakan Calendar Export URL (.ics) sebagai alternatif.');
  }

  if (data.error || !data.token) {
    if (data.errorcode === 'servicenotavailable' || /web service is not available/i.test(data.error || '')) {
      throw new Error('Server LMS UNIKOM menonaktifkan fitur Moodle Mobile Web Service. Kosongkan NIM & Password, lalu gunakan URL Kalender .ics LMS dari menu Calendar -> Export calendar di LMS.');
    }
    throw new Error(data.error || 'Login LMS gagal: token tidak dikembalikan.');
  }

  // Ambil info user & site
  const infoUrl = `${cleanUrl}/webservice/rest/server.php?wstoken=${encodeURIComponent(data.token)}&wsfunction=core_webservice_get_site_info&moodlewsrestformat=json`;
  const infoRes = await fetch(infoUrl, { signal: AbortSignal.timeout(10000) });
  const info = await infoRes.json();

  return {
    baseUrl: cleanUrl,
    token: data.token,
    userId: info?.userid || '',
    fullName: info?.fullname || username
  };
}

export async function fetchUpcomingLmsEvents(messageService) {
  const baseUrl = (await messageService.getSetting('lms_base_url', 'https://lms.unikom.ac.id')).replace(/\/+$/, '');
  const token = (await messageService.getSetting('lms_token', '')).trim();
  const icsUrl = (await messageService.getSetting('lms_ics_url', '')).trim();
  const fullName = (await messageService.getSetting('lms_fullname', '')).trim();

  if (token) {
    const url = `${baseUrl}/webservice/rest/server.php?wstoken=${encodeURIComponent(token)}&wsfunction=core_calendar_get_calendar_upcoming_view&moodlewsrestformat=json`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
    const data = await resp.json();
    if (data?.exception) {
      throw new Error(data.message || 'Token LMS tidak valid atau kedaluwarsa.');
    }

    const rawEvents = Array.isArray(data?.events) ? data.events : [];
    const events = rawEvents.map(ev => ({
      id: String(ev.id),
      title: ev.name || 'Kegiatan LMS',
      course: ev.course?.fullname || ev.course?.shortname || 'LMS UNIKOM',
      dueDate: new Date((ev.timesort || ev.timestart || 0) * 1000).toISOString(),
      description: String(ev.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180),
      url: ev.url || ''
    }));

    return { connected: true, source: 'token', fullName, events };
  }

  if (icsUrl) {
    const resp = await fetch(icsUrl, { signal: AbortSignal.timeout(10000) });
    if (!resp.ok) throw new Error(`Gagal mengambil kalender ICS (${resp.status})`);
    const icsText = await resp.text();
    const now = Date.now() - 24 * 60 * 60 * 1000;
    const events = parseIcsEvents(icsText).filter(e => new Date(e.dueDate).getTime() >= now);
    return { connected: true, source: 'ics', fullName: fullName || 'Kalender ICS', events };
  }

  return { connected: false, source: null, fullName: '', events: [] };
}

export const DEFAULT_GMAIL_FILTER_KEYWORDS = 'unikom,tugas,kuliah,ujian,uts,uas,dosen,jadwal,nilai';
export const DEFAULT_GMAIL_EXCLUDE_KEYWORDS = [
  'konfirmasi perkuliahan',
  'lms-noreply@info.unikom.ac.id',
  '[lms unikom auto email]',
  'submission confirmation',
  'you have submitted',
  'aduan',
  'sosialisasi',
  'wi-fi',
  'forms-receipts-noreply@google.com'
].join(',');

/**
 * Lightweight zero-dependency TLS IMAP client for Gmail
 * Mendukung 2-tahap fetch: header dulu -> filter -> ambil body (BODY.PEEK) hanya untuk email yang lolos.
 */
function runImapSession(user, password, commandBuilder) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: 'imap.gmail.com',
      port: 993,
      servername: 'imap.gmail.com'
    });

    let rawBuf = Buffer.alloc(0);
    let state = 'GREETING';
    let currentTag = '';
    const results = {};
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Koneksi IMAP Gmail timeout (18 detik).'));
    }, 18000);

    function cleanup(err, val) {
      clearTimeout(timer);
      try { socket.end(); } catch (_) {}
      if (err) reject(err);
      else resolve(val);
    }

    function send(tag, cmd) {
      currentTag = tag;
      rawBuf = Buffer.alloc(0);
      socket.write(`${tag} ${cmd}\r\n`);
    }

    const esc = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

    socket.on('error', (err) => cleanup(err));

    socket.on('data', (chunk) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      const bufferStr = rawBuf.toString('utf8');

      if (state === 'GREETING') {
        if (bufferStr.includes('\r\n')) {
          if (!bufferStr.startsWith('* OK')) {
            return cleanup(new Error('Server IMAP Gmail tidak merespons OK.'));
          }
          state = 'LOGIN';
          send('A1', `LOGIN ${esc(user)} ${esc(password)}`);
        }
        return;
      }

      const okRegex = new RegExp(`(?:^|\\r\\n)${currentTag} (OK|NO|BAD)([^\\r\\n]*)\\r\\n`);
      const match = bufferStr.match(okRegex);
      if (!match) return;

      const status = match[1];
      const msg = match[2] ? match[2].trim() : '';
      if (status !== 'OK') {
        return cleanup(new Error(`IMAP ${state} gagal: ${msg || status}`));
      }

      if (state === 'LOGIN') {
        state = 'EXAMINE';
        send('A2', 'EXAMINE INBOX');
      } else if (state === 'EXAMINE') {
        state = 'SEARCH';
        send('A3', commandBuilder.searchCmd);
      } else if (state === 'SEARCH') {
        const searchLine = bufferStr.split('\r\n').find(l => l.startsWith('* SEARCH')) || '';
        const uids = searchLine.replace('* SEARCH', '').trim().split(/\s+/).filter(Boolean);
        results.uids = uids;
        const targetUids = uids.slice(-(commandBuilder.limit || 20));
        if (targetUids.length === 0) {
          results.rawFetchBuf = Buffer.alloc(0);
          results.rawBodyBuf = Buffer.alloc(0);
          return cleanup(null, results);
        }
        state = 'FETCH_HEADERS';
        send('A4', `UID FETCH ${targetUids.join(',')} (UID BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])`);
      } else if (state === 'FETCH_HEADERS') {
        results.rawFetchBuf = rawBuf;
        const filteredUids = typeof commandBuilder.pickBodyUids === 'function'
          ? commandBuilder.pickBodyUids(rawBuf)
          : [];
        if (!filteredUids || filteredUids.length === 0) {
          results.rawBodyBuf = Buffer.alloc(0);
          state = 'LOGOUT';
          send('A5', 'LOGOUT');
          return cleanup(null, results);
        }
        state = 'FETCH_BODIES';
        send('A5', `UID FETCH ${filteredUids.join(',')} (UID BODY.PEEK[HEADER.FIELDS (CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] BODY.PEEK[TEXT]<0.32768>)`);
      } else if (state === 'FETCH_BODIES') {
        results.rawBodyBuf = rawBuf;
        state = 'LOGOUT';
        send('A6', 'LOGOUT');
        cleanup(null, results);
      }
    });
  });
}

function extractImapFetchItems(rawBuf) {
  if (!rawBuf || rawBuf.length === 0) return [];
  const items = [];
  let pos = 0;

  while (pos < rawBuf.length) {
    const fetchIdx = rawBuf.indexOf('* ', pos);
    if (fetchIdx === -1) break;
    const lineEnd = rawBuf.indexOf('\r\n', fetchIdx);
    if (lineEnd === -1) break;
    const firstLine = rawBuf.slice(fetchIdx, lineEnd).toString('utf8');
    if (!/^\*\s+\d+\s+FETCH\s+\(/i.test(firstLine)) {
      pos = lineEnd + 2;
      continue;
    }

    const uidMatch = firstLine.match(/UID\s+(\d+)/i);
    let uid = uidMatch ? uidMatch[1] : '';
    const parts = [];
    let cursor = fetchIdx;

    // Kumpulkan semua literal {byteLen}\r\n milik FETCH ini sampai ')' penutup sebelum respons FETCH berikutnya / tag
    while (cursor < rawBuf.length) {
      const crlf = rawBuf.indexOf('\r\n', cursor);
      if (crlf === -1) break;
      const line = rawBuf.slice(cursor, crlf).toString('utf8');
      if (cursor > fetchIdx && (/^\*\s+\d+\s+FETCH\s+\(/i.test(line) || /^A\d+\s+(OK|NO|BAD)\b/i.test(line))) {
        break;
      }
      if (!uid) {
        const inlineUid = line.match(/\bUID\s+(\d+)\b/i);
        if (inlineUid) uid = inlineUid[1];
      }
      const litMatch = line.match(/(BODY\[[^\]]*\](?:<\d+>)?)\s+\{(\d+)\}$/i);
      if (litMatch) {
        const sectionName = litMatch[1].toUpperCase();
        const byteLen = parseInt(litMatch[2], 10);
        const dataStart = crlf + 2;
        const dataEnd = Math.min(dataStart + byteLen, rawBuf.length);
        const content = rawBuf.slice(dataStart, dataEnd).toString('utf8');
        parts.push({ sectionName, content });
        cursor = dataEnd;
        continue;
      }
      cursor = crlf + 2;
      if (line.trim().endsWith(')')) break;
    }

    if (uid && parts.length > 0) {
      items.push({ uid, parts });
    }
    pos = Math.max(cursor, lineEnd + 2);
  }

  return items;
}

function parseHeadersBlock(headerStr = '') {
  const unfolded = String(headerStr || '').replace(/\r?\n[ \t]+/g, ' ');
  const getHdr = (name) => {
    const m = unfolded.match(new RegExp(`^${name}:\\s*(.*)$`, 'im'));
    return m ? decodeMimeHeader(m[1]) : '';
  };
  const getRawHdr = (name) => {
    const m = unfolded.match(new RegExp(`^${name}:\\s*(.*)$`, 'im'));
    return m ? m[1].trim() : '';
  };
  return { getHdr, getRawHdr };
}

function parseImapFetchHeaders(rawFetchBuf) {
  const items = extractImapFetchItems(Buffer.isBuffer(rawFetchBuf) ? rawFetchBuf : Buffer.from(String(rawFetchBuf || ''), 'utf8'));
  const emails = [];
  for (const item of items) {
    const hdrPart = item.parts.find(p => p.sectionName.startsWith('BODY[HEADER'));
    const { getHdr } = parseHeadersBlock(hdrPart?.content || '');
    const subject = getHdr('Subject') || '(Tanpa Subjek)';
    const from = getHdr('From') || '-';
    const date = getHdr('Date') || '';
    emails.push({ uid: item.uid, from, subject, date });
  }
  return emails.reverse();
}

function decodeQuotedPrintable(str = '') {
  const cleaned = String(str || '').replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(cleaned.slice(i + 1, i + 3))) {
      bytes.push(parseInt(cleaned.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(cleaned.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function decodeTransferEncoding(rawStr = '', encoding = '') {
  const enc = String(encoding || '').trim().toLowerCase();
  if (enc === 'base64') {
    try {
      return Buffer.from(String(rawStr || '').replace(/\s+/g, ''), 'base64').toString('utf8');
    } catch (_) {
      return rawStr;
    }
  }
  if (enc === 'quoted-printable') {
    try {
      return decodeQuotedPrintable(rawStr);
    } catch (_) {
      return rawStr;
    }
  }
  return String(rawStr || '');
}

function htmlToCleanText(html = '') {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10) || 32))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cleanPlainTextEmail(text = '') {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\s*Jangan pernah membalas email ke akun alamat email ini[\s\S]*$/i, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractTextFromMime(rawBody = '', contentType = '', transferEncoding = '', depth = 0) {
  if (!rawBody || depth > 4) return '';
  const ct = String(contentType || '').toLowerCase();
  const boundaryMatch = String(contentType || '').match(/boundary=["']?([^"';\r\n]+)["']?/i);

  if (ct.includes('multipart/') && boundaryMatch) {
    const boundary = boundaryMatch[1].trim();
    const segments = String(rawBody).split(`--${boundary}`);
    let plainCandidate = '';
    let htmlCandidate = '';

    for (const seg of segments) {
      const trimmedSeg = seg.trim();
      if (!trimmedSeg || trimmedSeg === '--') continue;
      const splitMatch = seg.match(/\r?\n\r?\n/);
      if (!splitMatch || splitMatch.index === undefined) continue;
      const partHeaders = seg.slice(0, splitMatch.index);
      const partBody = seg.slice(splitMatch.index + splitMatch[0].length);
      const { getRawHdr } = parseHeadersBlock(partHeaders);
      const partCt = getRawHdr('Content-Type') || 'text/plain';
      const partEnc = getRawHdr('Content-Transfer-Encoding') || '';
      const partCtLow = partCt.toLowerCase();

      if (partCtLow.includes('multipart/')) {
        const nested = extractTextFromMime(partBody, partCt, partEnc, depth + 1);
        if (nested && !plainCandidate) plainCandidate = nested;
      } else if (partCtLow.includes('text/plain') && !plainCandidate) {
        plainCandidate = cleanPlainTextEmail(decodeTransferEncoding(partBody, partEnc));
      } else if (partCtLow.includes('text/html') && !htmlCandidate) {
        htmlCandidate = htmlToCleanText(decodeTransferEncoding(partBody, partEnc));
      }
    }
    return plainCandidate || htmlCandidate;
  }

  const decoded = decodeTransferEncoding(rawBody, transferEncoding);
  if (ct.includes('text/html') || /<\s*(html|body|div|p|table|br)\b/i.test(decoded)) {
    return htmlToCleanText(decoded);
  }
  return cleanPlainTextEmail(decoded);
}

function truncateEmailBody(text = '', maxLen = 900) {
  const clean = cleanPlainTextEmail(text);
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen);
  const lastSpace = Math.max(sliced.lastIndexOf('\n'), sliced.lastIndexOf(' '));
  return (lastSpace > maxLen * 0.6 ? sliced.slice(0, lastSpace) : sliced).trim() + '\n...';
}

function parseImapFetchBodies(rawBodyBuf) {
  const bodyMap = new Map();
  if (!rawBodyBuf || rawBodyBuf.length === 0) return bodyMap;
  const items = extractImapFetchItems(rawBodyBuf);

  for (const item of items) {
    const hdrPart = item.parts.find(p => p.sectionName.startsWith('BODY[HEADER'));
    const textPart = item.parts.find(p => p.sectionName.startsWith('BODY[TEXT'));
    const { getRawHdr } = parseHeadersBlock(hdrPart?.content || '');
    const contentType = getRawHdr('Content-Type') || 'text/plain';
    const transferEncoding = getRawHdr('Content-Transfer-Encoding') || '';
    const extracted = extractTextFromMime(textPart?.content || '', contentType, transferEncoding);
    bodyMap.set(item.uid, truncateEmailBody(extracted, 900));
  }

  return bodyMap;
}

export function parseKeywordList(rawValue = '', fallbackValue = '') {
  if (Array.isArray(rawValue)) {
    return rawValue.map(v => String(v || '').trim()).filter(Boolean);
  }
  const str = String(rawValue ?? '').trim();
  if (!str) {
    return fallbackValue ? parseKeywordList(fallbackValue, '') : [];
  }
  if (str.startsWith('[')) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) {
        return parsed.map(v => String(v || '').trim()).filter(Boolean);
      }
    } catch (_) {}
  }
  return str
    .split(/[,\r\n]+/)
    .map(k => k.trim())
    .filter(Boolean);
}

export function serializeKeywordList(rawValue = []) {
  const arr = parseKeywordList(rawValue, '');
  const seen = new Set();
  const unique = [];
  for (const item of arr) {
    const low = item.toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      unique.push(item);
    }
  }
  return JSON.stringify(unique);
}

export function findExcludeMatch(em = {}, excludeRaw = DEFAULT_GMAIL_EXCLUDE_KEYWORDS) {
  const subj = String(em.subject || '').toLowerCase();
  const from = String(em.from || '').toLowerCase();
  const haystack = `${subj} ${from}`;

  if (from.includes('donotreply@info.unikom.ac.id') && subj.includes('konfirmasi')) {
    return 'konfirmasi (donotreply@info.unikom.ac.id)';
  }

  const excludes = parseKeywordList(excludeRaw, '').map(k => k.toLowerCase());
  return excludes.find(kw => haystack.includes(kw)) || null;
}

export function isExcludedEmail(em = {}, excludeRaw = DEFAULT_GMAIL_EXCLUDE_KEYWORDS) {
  return Boolean(findExcludeMatch(em, excludeRaw));
}

export function filterGmailEmails(emails = [], keywordsRaw = '', excludeRaw = DEFAULT_GMAIL_EXCLUDE_KEYWORDS) {
  const keywords = parseKeywordList(keywordsRaw, '').map(k => k.toLowerCase());

  return (emails || []).filter(em => {
    if (isExcludedEmail(em, excludeRaw)) return false;
    if (keywords.length === 0) return true;
    const haystack = `${em.subject || ''} ${em.from || ''}`.toLowerCase();
    return keywords.some(kw => haystack.includes(kw));
  });
}

export async function diagnoseGmailFilter(messageService, { limit = 12, filterKeywords, excludeKeywords } = {}) {
  const [userRaw, appPassRaw, savedFilter, savedExclude] = await Promise.all([
    messageService.getSetting('gmail_user', ''),
    messageService.getSetting('gmail_app_password', ''),
    messageService.getSetting('gmail_filter_keywords', DEFAULT_GMAIL_FILTER_KEYWORDS),
    messageService.getSetting('gmail_exclude_keywords', DEFAULT_GMAIL_EXCLUDE_KEYWORDS)
  ]);

  const user = String(userRaw || '').trim();
  const appPass = String(appPassRaw || '').replace(/\s+/g, '');
  if (!user || !appPass) {
    throw new Error('Gmail belum terhubung. Atur Email & App Password di tab Gmail terlebih dahulu.');
  }

  const activeFilterRaw = filterKeywords !== undefined ? filterKeywords : savedFilter;
  const activeExcludeRaw = excludeKeywords !== undefined ? excludeKeywords : savedExclude;
  const filterList = parseKeywordList(activeFilterRaw, '').map(k => k.toLowerCase());

  let passedCandidates = [];
  const res = await runImapSession(user, appPass, {
    searchCmd: 'UID SEARCH ALL',
    limit,
    pickBodyUids: (rawHeaderBuf) => {
      const parsed = parseImapFetchHeaders(rawHeaderBuf);
      passedCandidates = filterGmailEmails(parsed, activeFilterRaw, activeExcludeRaw);
      return passedCandidates.slice(0, 8).map(e => e.uid);
    }
  });

  const allHeaders = parseImapFetchHeaders(res.rawFetchBuf);
  const bodyMap = parseImapFetchBodies(res.rawBodyBuf);

  const passed = [];
  const blocked = [];

  for (const em of allHeaders) {
    const excludeMatch = findExcludeMatch(em, activeExcludeRaw);
    if (excludeMatch) {
      blocked.push({ ...em, reason: `Diblokir aturan: "${excludeMatch}"` });
      continue;
    }

    const haystack = `${em.subject || ''} ${em.from || ''}`.toLowerCase();
    const matchedKw = filterList.length === 0
      ? '(semua lolos — filter kosong)'
      : filterList.find(kw => haystack.includes(kw));

    if (!matchedKw) {
      blocked.push({ ...em, reason: 'Tidak cocok kata kunci filter lolos' });
      continue;
    }

    passed.push({
      ...em,
      matchedKeyword: matchedKw,
      body: bodyMap.get(em.uid) || ''
    });
  }

  return { connected: true, user, passed, blocked };
}

export async function fetchRecentGmail(messageService, { limit = 8, unseenOnly = false } = {}) {
  const [userRaw, appPassRaw, keywordsRaw, excludeRaw] = await Promise.all([
    messageService.getSetting('gmail_user', ''),
    messageService.getSetting('gmail_app_password', ''),
    messageService.getSetting('gmail_filter_keywords', DEFAULT_GMAIL_FILTER_KEYWORDS),
    messageService.getSetting('gmail_exclude_keywords', DEFAULT_GMAIL_EXCLUDE_KEYWORDS)
  ]);

  const user = String(userRaw || '').trim();
  const appPass = String(appPassRaw || '').replace(/\s+/g, '');

  if (!user || !appPass) {
    return { connected: false, user: '', emails: [] };
  }

  let filteredEmails = [];
  const res = await runImapSession(user, appPass, {
    searchCmd: unseenOnly ? 'UID SEARCH UNSEEN' : 'UID SEARCH ALL',
    limit: Math.max(limit * 3, 24),
    pickBodyUids: (rawHeaderBuf) => {
      const parsed = parseImapFetchHeaders(rawHeaderBuf);
      filteredEmails = filterGmailEmails(parsed, keywordsRaw, excludeRaw).slice(0, limit);
      return filteredEmails.map(e => e.uid);
    }
  });

  if (filteredEmails.length === 0 && res.rawFetchBuf?.length) {
    const parsed = parseImapFetchHeaders(res.rawFetchBuf);
    filteredEmails = filterGmailEmails(parsed, keywordsRaw, excludeRaw).slice(0, limit);
  }

  const bodyMap = parseImapFetchBodies(res.rawBodyBuf);
  const emails = filteredEmails.map(em => ({
    ...em,
    body: bodyMap.get(em.uid) || ''
  }));

  return { connected: true, user, emails };
}

const gmailIdleState = {
  socket: null,
  active: false,
  stopping: false,
  reconnectTimer: null,
  keepaliveTimer: null,
  backoffMs: 15000,
  messageService: null,
  onNewMail: null,
  lastExistsCount: null
};

export function isGmailIdleActive() {
  return Boolean(gmailIdleState.active && gmailIdleState.socket && !gmailIdleState.socket.destroyed);
}

export function stopGmailIdleWatcher() {
  gmailIdleState.stopping = true;
  gmailIdleState.active = false;
  if (gmailIdleState.reconnectTimer) {
    clearTimeout(gmailIdleState.reconnectTimer);
    gmailIdleState.reconnectTimer = null;
  }
  if (gmailIdleState.keepaliveTimer) {
    clearTimeout(gmailIdleState.keepaliveTimer);
    gmailIdleState.keepaliveTimer = null;
  }
  if (gmailIdleState.socket) {
    try { gmailIdleState.socket.write('DONE\r\n'); } catch (_) {}
    try { gmailIdleState.socket.destroy(); } catch (_) {}
    gmailIdleState.socket = null;
  }
}

export async function restartGmailIdleWatcher(msgSvc = gmailIdleState.messageService) {
  const cb = gmailIdleState.onNewMail;
  stopGmailIdleWatcher();
  if (msgSvc && cb) {
    return await startGmailIdleWatcher(msgSvc, cb);
  }
  return false;
}

/**
 * Menjaga 1 koneksi TLS IMAP IDLE ke imap.gmail.com:993.
 * Hanya memicu callback saat server Gmail mengirim event email baru (* N EXISTS),
 * tanpa polling berulang saat inbox sepi.
 */
export async function startGmailIdleWatcher(messageService, onNewMail) {
  if (!messageService || typeof onNewMail !== 'function') return false;
  gmailIdleState.messageService = messageService;
  gmailIdleState.onNewMail = onNewMail;

  if (gmailIdleState.reconnectTimer) {
    clearTimeout(gmailIdleState.reconnectTimer);
    gmailIdleState.reconnectTimer = null;
  }
  if (gmailIdleState.keepaliveTimer) {
    clearTimeout(gmailIdleState.keepaliveTimer);
    gmailIdleState.keepaliveTimer = null;
  }
  if (gmailIdleState.socket) {
    try { gmailIdleState.socket.destroy(); } catch (_) {}
    gmailIdleState.socket = null;
  }

  const [userRaw, appPassRaw] = await Promise.all([
    messageService.getSetting('gmail_user', ''),
    messageService.getSetting('gmail_app_password', '')
  ]);
  const user = String(userRaw || '').trim();
  const appPass = String(appPassRaw || '').replace(/\s+/g, '');

  if (!user || !appPass) {
    gmailIdleState.active = false;
    return false;
  }

  gmailIdleState.stopping = false;
  gmailIdleState.active = false;

  const scheduleReconnect = (delayMs = gmailIdleState.backoffMs) => {
    if (gmailIdleState.stopping || gmailIdleState.reconnectTimer) return;
    gmailIdleState.active = false;
    gmailIdleState.reconnectTimer = setTimeout(() => {
      gmailIdleState.reconnectTimer = null;
      startGmailIdleWatcher(gmailIdleState.messageService, gmailIdleState.onNewMail).catch(() => {});
    }, delayMs);
    gmailIdleState.backoffMs = Math.min(60000, Math.round(gmailIdleState.backoffMs * 1.5));
  };

  try {
    const socket = tls.connect({
      host: 'imap.gmail.com',
      port: 993,
      servername: 'imap.gmail.com'
    });
    gmailIdleState.socket = socket;

    let buf = '';
    let state = 'GREETING';
    let tagSeq = 0;
    let currentTag = '';
    let pendingTrigger = false;
    let pendingNoop = false;

    const esc = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    const nextTag = () => `I${++tagSeq}`;
    const sendCmd = (cmd, nextState) => {
      currentTag = nextTag();
      state = nextState;
      buf = '';
      socket.write(`${currentTag} ${cmd}\r\n`);
    };

    const armKeepalive = () => {
      if (gmailIdleState.keepaliveTimer) clearTimeout(gmailIdleState.keepaliveTimer);
      gmailIdleState.keepaliveTimer = setTimeout(() => {
        if (state === 'IDLE_ACTIVE' && socket && !socket.destroyed) {
          pendingNoop = true;
          state = 'IDLE_DONE';
          buf = '';
          try { socket.write('DONE\r\n'); } catch (_) {}
        }
      }, 15 * 60 * 1000);
    };

    const enterIdle = () => {
      pendingTrigger = false;
      pendingNoop = false;
      sendCmd('IDLE', 'IDLE_WAIT');
    };

    socket.setTimeout(30 * 60 * 1000, () => {
      if (!gmailIdleState.stopping) {
        try { socket.destroy(); } catch (_) {}
      }
    });

    socket.on('error', (err) => {
      console.warn('[GMAIL IDLE] Error socket:', err.message);
      scheduleReconnect();
    });

    socket.on('close', () => {
      if (gmailIdleState.keepaliveTimer) {
        clearTimeout(gmailIdleState.keepaliveTimer);
        gmailIdleState.keepaliveTimer = null;
      }
      gmailIdleState.active = false;
      if (gmailIdleState.socket === socket) {
        gmailIdleState.socket = null;
      }
      if (!gmailIdleState.stopping) {
        scheduleReconnect();
      }
    });

    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');

      if (state === 'GREETING') {
        if (!buf.includes('\r\n')) return;
        if (!buf.startsWith('* OK')) {
          socket.destroy();
          return;
        }
        sendCmd(`LOGIN ${esc(user)} ${esc(appPass)}`, 'LOGIN');
        return;
      }

      if (state === 'IDLE_WAIT') {
        if (/^\+\s+/im.test(buf)) {
          state = 'IDLE_ACTIVE';
          buf = '';
          gmailIdleState.active = true;
          gmailIdleState.backoffMs = 15000;
          armKeepalive();
          return;
        }
      }

      if (state === 'IDLE_ACTIVE') {
        const existsMatch = buf.match(/\*\s+(\d+)\s+EXISTS/i);
        const recentMatch = buf.match(/\*\s+(\d+)\s+RECENT/i);
        if (existsMatch || (recentMatch && Number(recentMatch[1]) > 0)) {
          const newCount = existsMatch ? Number(existsMatch[1]) : null;
          const prevCount = gmailIdleState.lastExistsCount;
          if (newCount !== null) gmailIdleState.lastExistsCount = newCount;

          if (newCount === null || prevCount === null || newCount > prevCount || (recentMatch && Number(recentMatch[1]) > 0)) {
            if (gmailIdleState.keepaliveTimer) clearTimeout(gmailIdleState.keepaliveTimer);
            pendingTrigger = true;
            state = 'IDLE_DONE';
            buf = '';
            try { socket.write('DONE\r\n'); } catch (_) {}
          } else {
            buf = '';
          }
        } else if (buf.length > 4096) {
          buf = '';
        }
        return;
      }

      const okRegex = new RegExp(`(?:^|\\r\\n)${currentTag} (OK|NO|BAD)([^\\r\\n]*)\\r\\n`);
      const match = buf.match(okRegex);
      if (!match) return;

      const status = match[1];
      const msg = match[2] ? match[2].trim() : '';
      if (status !== 'OK') {
        console.warn(`[GMAIL IDLE] IMAP ${state} gagal: ${msg || status}`);
        socket.destroy();
        return;
      }

      if (state === 'LOGIN') {
        sendCmd('EXAMINE INBOX', 'EXAMINE');
      } else if (state === 'EXAMINE') {
        const ex = buf.match(/\*\s+(\d+)\s+EXISTS/i);
        if (ex) gmailIdleState.lastExistsCount = Number(ex[1]);
        console.log(`[GMAIL IDLE] Tersambung ke ${user} (INBOX EXISTS: ${gmailIdleState.lastExistsCount ?? '?'})`);
        enterIdle();
        Promise.resolve(onNewMail('idle_connected')).catch(e => console.error('[GMAIL IDLE] Callback error:', e.message));
      } else if (state === 'IDLE_DONE') {
        gmailIdleState.active = false;
        const shouldTrigger = pendingTrigger;
        const shouldNoop = pendingNoop;
        if (shouldTrigger) {
          enterIdle();
          Promise.resolve(onNewMail('imap_idle')).catch(e => console.error('[GMAIL IDLE] Callback error:', e.message));
        } else if (shouldNoop) {
          sendCmd('NOOP', 'NOOP');
        } else {
          enterIdle();
        }
      } else if (state === 'NOOP') {
        enterIdle();
      }
    });

    return true;
  } catch (err) {
    console.warn('[GMAIL IDLE] Gagal memulai watcher:', err.message);
    scheduleReconnect();
    return false;
  }
}

export async function getIntegrationStatus(messageService) {
  const [
    lmsToken,
    lmsIcs,
    lmsFullName,
    lmsUrl,
    lmsSessionCookie,
    lmsWebUserEnc,
    lmsMaxFileMb,
    lmsMonitorEnabled,
    gmailUser,
    gmailPass,
    gmailKeywords,
    gmailExcludeKeywords
  ] = await Promise.all([
    messageService.getSetting('lms_token', ''),
    messageService.getSetting('lms_ics_url', ''),
    messageService.getSetting('lms_full_name', ''),
    messageService.getSetting('lms_base_url', 'https://lms.unikom.ac.id'),
    messageService.getSetting('lms_session_cookie', ''),
    messageService.getSetting('lms_web_username_enc', ''),
    messageService.getSetting('lms_max_file_mb', '25'),
    messageService.getSetting('lms_monitor_enabled', '1'),
    messageService.getSetting('gmail_user', ''),
    messageService.getSetting('gmail_app_password', ''),
    messageService.getSetting('gmail_filter_keywords', DEFAULT_GMAIL_FILTER_KEYWORDS),
    messageService.getSetting('gmail_exclude_keywords', DEFAULT_GMAIL_EXCLUDE_KEYWORDS)
  ]);

  let trackedCount = 0;
  let coursesCount = 0;
  try {
    const rows = await query('SELECT COUNT(*) AS cnt, COUNT(DISTINCT course_id) AS courses FROM lms_seen_items');
    trackedCount = Number(rows[0]?.cnt || 0);
    coursesCount = Number(rows[0]?.courses || 0);
  } catch (_) {}

  const mode = (lmsSessionCookie || lmsWebUserEnc)
    ? 'web_session'
    : (lmsToken ? 'token' : (lmsIcs ? 'ics' : null));

  const gdrive = await getGdriveStatusForUi(messageService);

  return {
    lms: {
      connected: Boolean(lmsSessionCookie || lmsWebUserEnc || lmsToken || lmsIcs),
      mode,
      baseUrl: lmsUrl || 'https://lms.unikom.ac.id',
      fullName: lmsFullName || '',
      hasIcs: Boolean(lmsIcs),
      hasCredentials: Boolean(lmsWebUserEnc),
      hasCookie: Boolean(lmsSessionCookie),
      maxFileMb: Number(lmsMaxFileMb) || 25,
      monitorEnabled: lmsMonitorEnabled !== '0',
      trackedCount,
      coursesCount
    },
    gmail: {
      connected: Boolean(gmailUser && gmailPass),
      user: gmailUser || '',
      keywords: gmailKeywords || DEFAULT_GMAIL_FILTER_KEYWORDS,
      excludeKeywords: gmailExcludeKeywords || DEFAULT_GMAIL_EXCLUDE_KEYWORDS,
      keywordsList: parseKeywordList(gmailKeywords, DEFAULT_GMAIL_FILTER_KEYWORDS),
      excludeKeywordsList: parseKeywordList(gmailExcludeKeywords, DEFAULT_GMAIL_EXCLUDE_KEYWORDS)
    },
    gdrive
  };
}

/**
 * Login ke Moodle via Web Form (/login/index.php) untuk mendapatkan cookie MoodleSession.
 */
export async function loginMoodleWebSession({ baseUrl = 'https://lms.unikom.ac.id', username, password }) {
  const cleanUrl = String(baseUrl || 'https://lms.unikom.ac.id').trim().replace(/\/+$/, '');
  if (!username || !password) {
    throw new Error('NIM/Username dan Password LMS wajib diisi.');
  }

  const jar = new Map();
  const { resp: getResp } = await fetchWithCookies(`${cleanUrl}/login/index.php`, { jar });
  const loginHtml = await getResp.text();

  if (/g-recaptcha|h-captcha|cf-turnstile/i.test(loginHtml)) {
    throw new Error('Halaman login LMS dilindungi CAPTCHA/anti-bot. Login di browser lalu tempel cookie MoodleSession di kolom fallback.');
  }

  const tokenMatch = loginHtml.match(/name=["']logintoken["'][^>]*value=["']([^"']+)["']/i)
    || loginHtml.match(/value=["']([^"']+)["'][^>]*name=["']logintoken["']/i);
  const logintoken = tokenMatch ? tokenMatch[1] : '';

  const form = new URLSearchParams({
    username: String(username).trim(),
    password: String(password)
  });
  if (logintoken) form.set('logintoken', logintoken);

  const { resp: postResp, finalUrl } = await fetchWithCookies(`${cleanUrl}/login/index.php`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Referer': `${cleanUrl}/login/index.php`
    },
    body: form.toString(),
    jar
  });

  const afterHtml = await postResp.text();
  if (/loginerrors|Invalid login|Salah nama pengguna/i.test(afterHtml) || /\/login\/index\.php/i.test(finalUrl)) {
    throw new Error('Login LMS gagal: NIM atau Password salah, atau LMS membutuhkan SSO/verifikasi tambahan. Coba paste cookie MoodleSession.');
  }

  // Pastikan halaman /my/ dapat diakses dan ambil sesskey + nama lengkap
  const { resp: myResp, finalUrl: myFinalUrl } = await fetchWithCookies(`${cleanUrl}/my/`, { jar });
  const myHtml = await myResp.text();
  if (/\/login\/index\.php/i.test(myFinalUrl)) {
    throw new Error('Sesi LMS tidak aktif setelah login. Coba paste cookie MoodleSession dari browser.');
  }

  const sessMatch = myHtml.match(/"sesskey"\s*:\s*"([^"]+)"/) || myHtml.match(/sesskey=([a-zA-Z0-9]+)/);
  const nameMatch = myHtml.match(/<span class=["'][^"']*usertext[^"']*["'][^>]*>([^<]+)<\/span>/i);

  return {
    baseUrl: cleanUrl,
    cookie: formatCookieHeader(jar),
    sesskey: sessMatch ? sessMatch[1] : '',
    fullName: nameMatch ? decodeHtmlEntities(nameMatch[1]) : String(username).trim(),
    myHtml
  };
}

export async function verifyCookieMoodleSession({ baseUrl = 'https://lms.unikom.ac.id', cookie }) {
  const cleanUrl = String(baseUrl || 'https://lms.unikom.ac.id').trim().replace(/\/+$/, '');
  const jar = parseCookieString(cookie);
  const { resp: myResp, finalUrl } = await fetchWithCookies(`${cleanUrl}/my/`, { jar });
  const myHtml = await myResp.text();
  if (/\/login\/index\.php/i.test(finalUrl) || !/sesskey/i.test(myHtml)) {
    throw new Error('Cookie MoodleSession tidak valid atau sudah kedaluwarsa.');
  }
  const sessMatch = myHtml.match(/"sesskey"\s*:\s*"([^"]+)"/) || myHtml.match(/sesskey=([a-zA-Z0-9]+)/);
  const nameMatch = myHtml.match(/<span class=["'][^"']*usertext[^"']*["'][^>]*>([^<]+)<\/span>/i);
  return {
    baseUrl: cleanUrl,
    cookie: formatCookieHeader(jar),
    sesskey: sessMatch ? sessMatch[1] : '',
    fullName: nameMatch ? decodeHtmlEntities(nameMatch[1]) : '',
    myHtml
  };
}

export async function ensureValidMoodleSession(messageService) {
  const [baseUrl, savedCookie, userEnc, passEnc] = await Promise.all([
    messageService.getSetting('lms_base_url', 'https://lms.unikom.ac.id'),
    messageService.getSetting('lms_session_cookie', ''),
    messageService.getSetting('lms_web_username_enc', ''),
    messageService.getSetting('lms_web_password_enc', '')
  ]);

  const cleanUrl = String(baseUrl || 'https://lms.unikom.ac.id').trim().replace(/\/+$/, '');
  if (savedCookie) {
    try {
      return await verifyCookieMoodleSession({ baseUrl: cleanUrl, cookie: savedCookie });
    } catch (_) {
      // Sesi habis, lanjut auto re-login jika kredensial tersedia
    }
  }

  const username = decryptSecret(userEnc);
  const password = decryptSecret(passEnc);
  if (username && password) {
    const loginRes = await loginMoodleWebSession({ baseUrl: cleanUrl, username, password });
    await Promise.all([
      messageService.setSetting('lms_session_cookie', loginRes.cookie),
      loginRes.fullName ? messageService.setSetting('lms_full_name', loginRes.fullName) : Promise.resolve()
    ]);
    return loginRes;
  }

  throw new Error('Sesi LMS habis dan belum ada NIM/Password tersimpan untuk auto re-login.');
}

async function fetchEnrolledCourses({ baseUrl, cookie, sesskey, myHtml }) {
  const jar = parseCookieString(cookie);
  const coursesMap = new Map();

  if (sesskey) {
    for (const classification of ['inprogress', 'all']) {
      try {
        const { resp } = await fetchWithCookies(
          `${baseUrl}/lib/ajax/service.php?sesskey=${encodeURIComponent(sesskey)}&info=core_course_get_enrolled_courses_by_timeline_classification`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify([{
              index: 0,
              methodname: 'core_course_get_enrolled_courses_by_timeline_classification',
              args: { offset: 0, limit: 40, classification, sort: 'fullname' }
            }]),
            jar
          }
        );
        const json = await resp.json();
        const list = json?.[0]?.data?.courses;
        if (Array.isArray(list) && list.length > 0) {
          for (const c of list) {
            if (c?.id && !coursesMap.has(String(c.id))) {
              coursesMap.set(String(c.id), {
                id: String(c.id),
                name: decodeHtmlEntities(c.fullname || c.shortname || `Course ${c.id}`)
              });
            }
          }
          break;
        }
      } catch (_) {}
    }
  }

  // Fallback: ekstrak link course dari HTML /my/ atau /my/courses.php
  if (coursesMap.size === 0) {
    let htmlToScan = myHtml || '';
    if (!htmlToScan.includes('course/view.php?id=')) {
      try {
        const { resp } = await fetchWithCookies(`${baseUrl}/my/courses.php`, { jar });
        htmlToScan += '\n' + (await resp.text());
      } catch (_) {}
    }

    const linkRegex = /<a[^>]+href=["']([^"']*\/course\/view\.php\?id=(\d+)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = linkRegex.exec(htmlToScan)) !== null) {
      const id = m[2];
      const name = decodeHtmlEntities(m[3]);
      if (id && name && !coursesMap.has(id)) {
        coursesMap.set(id, { id, name });
      }
    }
  }

  return Array.from(coursesMap.values());
}

function extractSectionHeaders(courseHtml = '') {
  const sections = [];
  const secRegex = /<h3[^>]*class=["'][^"']*sectionname[^"']*["'][^>]*>([\s\S]*?)<\/h3>/gi;
  let sm;
  while ((sm = secRegex.exec(courseHtml)) !== null) {
    const cleanTitle = decodeHtmlEntities(sm[1]).replace(/\s*(Collapse|Expand)\s*$/i, '').trim();
    if (cleanTitle) {
      sections.push({ index: sm.index, name: cleanTitle });
    }
  }
  return sections;
}

export function parseCourseActivities(courseHtml = '', courseId, courseName, baseUrl) {
  const items = [];
  const seenModKeys = new Set();
  const sections = extractSectionHeaders(courseHtml);
  const modRegex = /<a[^>]+href=["']([^"']*\/mod\/(resource|folder|url|assign)\/view\.php\?id=(\d+)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;

  let m;
  while ((m = modRegex.exec(courseHtml)) !== null) {
    const rawUrl = m[1].replace(/&amp;/g, '&');
    const itemType = m[2].toLowerCase();
    const moduleId = m[3];
    const title = decodeHtmlEntities(m[4]);
    const itemKey = `${itemType}_${courseId}_${moduleId}`;

    if (!title || seenModKeys.has(itemKey)) continue;
    seenModKeys.add(itemKey);

    let sectionName = 'Umum';
    for (let i = sections.length - 1; i >= 0; i--) {
      if (sections[i].index < m.index) {
        sectionName = sections[i].name;
        break;
      }
    }

    items.push({
      courseId: String(courseId),
      courseName,
      moduleId: String(moduleId),
      itemKey,
      itemType,
      title,
      sectionName,
      url: new URL(rawUrl, baseUrl).toString()
    });
  }

  return items;
}

function extractFolderFiles(folderHtml = '', folderItem, baseUrl) {
  const files = [];
  const seen = new Set();
  const fileRegex = /<a[^>]+href=["']([^"']*\/pluginfile\.php\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  let m;
  let idx = 0;
  while ((m = fileRegex.exec(folderHtml)) !== null) {
    const rawUrl = m[1].replace(/&amp;/g, '&');
    const absUrl = new URL(rawUrl, baseUrl).toString();
    const cleanName = decodeHtmlEntities(m[2]) || absUrl.split('/').pop().split('?')[0] || `file_${++idx}`;
    const keyHash = crypto.createHash('sha1').update(absUrl).digest('hex').slice(0, 16);
    const itemKey = `folderfile_${folderItem.courseId}_${folderItem.moduleId}_${keyHash}`;
    if (seen.has(itemKey)) continue;
    seen.add(itemKey);

    files.push({
      courseId: folderItem.courseId,
      courseName: folderItem.courseName,
      moduleId: folderItem.moduleId,
      itemKey,
      itemType: 'folder_file',
      title: `${folderItem.title} / ${cleanName}`,
      sectionName: folderItem.sectionName || 'Umum',
      url: absUrl
    });
  }
  return files;
}

export async function scanLmsMaterials(messageService) {
  const session = await ensureValidMoodleSession(messageService);
  const jar = parseCookieString(session.cookie);
  const courses = await fetchEnrolledCourses(session);
  const allItems = [];

  for (const course of courses) {
    try {
      const { resp } = await fetchWithCookies(`${session.baseUrl}/course/view.php?id=${course.id}`, { jar });
      const html = await resp.text();
      const activities = parseCourseActivities(html, course.id, course.name, session.baseUrl);

      for (const act of activities) {
        if (act.itemType === 'folder') {
          try {
            const { resp: fResp } = await fetchWithCookies(act.url, { jar });
            const fHtml = await fResp.text();
            const folderFiles = extractFolderFiles(fHtml, act, session.baseUrl);
            if (folderFiles.length > 0) {
              allItems.push(...folderFiles);
              continue;
            }
          } catch (_) {}
        }
        allItems.push(act);
      }
    } catch (err) {
      console.warn(`[LMS SCAN] Gagal memindai course ${course.id}:`, err.message);
    }
  }

  const countRows = await query('SELECT COUNT(*) AS cnt FROM lms_seen_items');
  const existingCount = Number(countRows[0]?.cnt || 0);

  if (existingCount === 0 && allItems.length > 0) {
    for (const item of allItems) {
      await query(
        `INSERT IGNORE INTO lms_seen_items (course_id, course_name, module_id, item_key, item_type, title, url, section_name, sent_to_group)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [item.courseId, item.courseName.slice(0, 200), item.moduleId, item.itemKey.slice(0, 191), item.itemType, item.title.slice(0, 255), item.url, (item.sectionName || 'Umum').slice(0, 200)]
      );
    }
    return {
      baselineInitialized: true,
      coursesCount: courses.length,
      totalItems: allItems.length,
      newItems: [],
      fullName: session.fullName
    };
  }

  const existingRows = await query('SELECT item_key, section_name FROM lms_seen_items');
  const seenSet = new Set(existingRows.map(r => r.item_key));
  const emptySectionSet = new Set(existingRows.filter(r => !r.section_name).map(r => r.item_key));

  for (const it of allItems) {
    const k = it.itemKey.slice(0, 191);
    if (emptySectionSet.has(k) && it.sectionName) {
      await query('UPDATE lms_seen_items SET section_name = ? WHERE item_key = ?', [it.sectionName.slice(0, 200), k]);
    }
  }

  const newItems = allItems.filter(it => !seenSet.has(it.itemKey.slice(0, 191)));

  return {
    baselineInitialized: false,
    coursesCount: courses.length,
    totalItems: allItems.length,
    newItems,
    fullName: session.fullName
  };
}

export async function markLmsItemSeen(item, sentToGroup = 1, driveFileUrl = null) {
  await query(
    `INSERT INTO lms_seen_items (course_id, course_name, module_id, item_key, item_type, title, url, section_name, drive_file_url, sent_to_group)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       sent_to_group = VALUES(sent_to_group),
       drive_file_url = COALESCE(VALUES(drive_file_url), drive_file_url)`,
    [
      item.courseId,
      String(item.courseName || '').slice(0, 200),
      item.moduleId || null,
      String(item.itemKey || '').slice(0, 191),
      item.itemType || 'resource',
      String(item.title || '').slice(0, 255),
      item.url || null,
      String(item.sectionName || 'Umum').slice(0, 200),
      driveFileUrl || null,
      sentToGroup ? 1 : 0
    ]
  );
}

export async function listLmsCoursesForMapping(messageService, { refreshLive = false } = {}) {
  const courseMap = new Map();

  try {
    const rows = await query(
      `SELECT course_id, MAX(course_name) AS course_name
       FROM lms_seen_items
       WHERE course_id IS NOT NULL AND course_id != ''
       GROUP BY course_id
       ORDER BY course_name ASC`
    );
    for (const r of rows || []) {
      courseMap.set(String(r.course_id), {
        courseId: String(r.course_id),
        courseName: String(r.course_name || `Course ${r.course_id}`)
      });
    }
  } catch (_) {}

  if (refreshLive || courseMap.size === 0) {
    const hasWeb = Boolean(
      (await messageService.getSetting('lms_session_cookie', '')) ||
      (await messageService.getSetting('lms_web_username_enc', ''))
    );
    if (hasWeb) {
      try {
        const session = await ensureValidMoodleSession(messageService);
        const liveCourses = await fetchEnrolledCourses(session);
        for (const c of liveCourses || []) {
          if (c?.id) {
            courseMap.set(String(c.id), {
              courseId: String(c.id),
              courseName: String(c.name || `Course ${c.id}`)
            });
          }
        }
      } catch (err) {
        if (refreshLive) throw err;
      }
    }
  }

  return Array.from(courseMap.values()).sort((a, b) => a.courseName.localeCompare(b.courseName, 'id'));
}

export async function downloadMoodleFile(fileUrl, cookie, maxBytes = 25 * 1024 * 1024) {
  const jar = parseCookieString(cookie);
  const targetUrl = fileUrl.includes('/mod/resource/view.php')
    ? `${fileUrl}${fileUrl.includes('?') ? '&' : '?'}redirect=1`
    : fileUrl;

  const { resp, finalUrl } = await fetchWithCookies(targetUrl, { jar, timeoutMs: 30000 });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} saat mengunduh materi.`);
  }

  const contentType = resp.headers.get('content-type') || 'application/octet-stream';
  // Jika masih halaman HTML wrapper Moodle (/mod/resource/view.php atau /mod/assign/view.php), cari link pluginfile.php konten/lampiran asli (abaikan avatar/icon tema)
  if (contentType.includes('text/html') && !finalUrl.includes('pluginfile.php')) {
    const html = await resp.text();
    const allMatches = Array.from(
      html.matchAll(/(?:href|src|data)=["']([^"']*\/pluginfile\.php\/[^"']+)["']/gi)
    ).map(m => m[1].replace(/&amp;/g, '&'));

    const contentFileUrl = allMatches.find(u =>
      /(?:mod_resource|mod_folder|mod_assign|mod_page|course\/section)\//i.test(u) &&
      !/\/user\/icon\/|\/core_admin\/|\/theme_/i.test(u)
    );

    if (!contentFileUrl) {
      return { isHtmlPage: true, finalUrl };
    }
    return await downloadMoodleFile(new URL(contentFileUrl, finalUrl).toString(), formatCookieHeader(jar), maxBytes);
  }

  const contentLen = Number(resp.headers.get('content-length') || 0);
  if (contentLen > 0 && contentLen > maxBytes) {
    try { await resp.body?.cancel(); } catch (_) {}
    return { tooLarge: true, sizeBytes: contentLen, finalUrl };
  }

  const arrBuf = await resp.arrayBuffer();
  const buffer = Buffer.from(arrBuf);
  if (buffer.length > maxBytes) {
    return { tooLarge: true, sizeBytes: buffer.length, finalUrl };
  }

  const cd = resp.headers.get('content-disposition') || '';
  let fileName = '';
  const fnStar = cd.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
  const fnQuoted = cd.match(/filename\s*=\s*"?([^";\r\n]+)"?/i);
  if (fnStar) {
    try { fileName = decodeURIComponent(fnStar[1]); } catch (_) { fileName = fnStar[1]; }
  } else if (fnQuoted) {
    fileName = fnQuoted[1];
  }
  if (!fileName) {
    try {
      fileName = decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || 'materi');
    } catch (_) {
      fileName = 'materi';
    }
  }

  return {
    tooLarge: false,
    buffer,
    fileName: fileName.trim() || 'materi',
    mimetype: contentType.split(';')[0].trim(),
    sizeBytes: buffer.length,
    finalUrl
  };
}

export async function getRecentLmsMaterials(limit = 15) {
  try {
    const rows = await query(
      `SELECT id, course_id, course_name, item_type, title, url, section_name, first_seen_at
       FROM lms_seen_items
       ORDER BY first_seen_at DESC
       LIMIT ?`,
      [Number(limit) || 15]
    );
    return rows || [];
  } catch (_) {
    return [];
  }
}

const COURSE_ALIASES = {
  algo: 'algoritma',
  web: 'pemrograman web',
  basdat: 'basis data',
  kal: 'kalkulus',
  indo: 'bahasa indonesia',
  pai: 'agama',
  lokom: 'logika komputasi',
  logkom: 'logika komputasi',
  siscer: 'sistem cerdas',
  ppk: 'pola pikir komputasional'
};

export async function findLmsCourseMaterials(courseQuery = '', messageService = null) {
  const qRaw = String(courseQuery || '').trim().toLowerCase();
  if (!qRaw) return null;

  const words = qRaw.split(/\s+/).filter(Boolean).map(w => COURSE_ALIASES[w] || w);
  const expanded = words.join(' ');

  let courses = await query('SELECT DISTINCT course_id, course_name FROM lms_seen_items');
  if ((!courses || courses.length === 0) && messageService) {
    try {
      await Promise.race([
        scanLmsMaterials(messageService),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 6000))
      ]);
      courses = await query('SELECT DISTINCT course_id, course_name FROM lms_seen_items');
    } catch (_) {}
  }
  if (!courses || courses.length === 0) return null;

  let bestCourse = null;
  let bestScore = 0;
  for (const c of courses) {
    const cname = String(c.course_name || '').toLowerCase();
    let score = 0;
    if (cname.includes(expanded)) score += 100;
    if (cname.includes(qRaw)) score += 90;
    for (const w of words) {
      if (w.length >= 2 && cname.includes(w)) score += 20;
    }
    if (score > bestScore) {
      bestScore = score;
      bestCourse = c;
    }
  }

  if (!bestCourse || bestScore === 0) return null;

  let items = await query(
    `SELECT id, course_id, course_name, item_type, title, url, section_name
     FROM lms_seen_items
     WHERE course_id = ?
     ORDER BY id ASC`,
    [bestCourse.course_id]
  );

  // Jika data lama belum punya section_name, sinkronkan sebentar agar Pertemuan tampil rapi
  if (messageService && items.some(it => !it.section_name)) {
    try {
      await Promise.race([
        scanLmsMaterials(messageService),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 6000))
      ]);
      items = await query(
        `SELECT id, course_id, course_name, item_type, title, url, section_name
         FROM lms_seen_items
         WHERE course_id = ?
         ORDER BY id ASC`,
        [bestCourse.course_id]
      );
    } catch (_) {}
  }

  return {
    courseId: bestCourse.course_id,
    courseName: bestCourse.course_name,
    items
  };
}

function readZipEntryBuffers(zipBuffer, fileFilter = () => true) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) return [];
  // Cari End of Central Directory (PK\x05\x06) dari belakang
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return [];

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const results = [];
  let ptr = cdOffset;

  for (let i = 0; i < totalEntries && ptr + 46 <= zipBuffer.length; i++) {
    if (zipBuffer.readUInt32LE(ptr) !== 0x02014b50) break;
    const compMethod = zipBuffer.readUInt16LE(ptr + 10);
    const compSize = zipBuffer.readUInt32LE(ptr + 20);
    const nameLen = zipBuffer.readUInt16LE(ptr + 28);
    const extraLen = zipBuffer.readUInt16LE(ptr + 30);
    const commentLen = zipBuffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(ptr + 42);
    const fileName = zipBuffer.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    if (!fileFilter(fileName)) continue;
    if (localHeaderOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const lhNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const compData = zipBuffer.subarray(dataStart, dataStart + compSize);

    try {
      let data = null;
      if (compMethod === 0) data = compData;
      else if (compMethod === 8) data = zlib.inflateRawSync(compData);
      if (data) results.push({ name: fileName, data });
    } catch (_) {}
  }
  return results;
}

function decodeXmlEntities(str = '') {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)));
}

export function extractPptxText(pptxBuffer, maxChars = 24000) {
  const entries = readZipEntryBuffers(pptxBuffer, name => /^ppt\/slides\/slide\d+\.xml$/i.test(name));
  if (entries.length === 0) return '';

  entries.sort((a, b) => {
    const na = parseInt(a.name.match(/slide(\d+)\.xml/i)?.[1] || '0', 10);
    const nb = parseInt(b.name.match(/slide(\d+)\.xml/i)?.[1] || '0', 10);
    return na - nb;
  });

  const slideTexts = [];
  for (const entry of entries) {
    const slideNum = entry.name.match(/slide(\d+)\.xml/i)?.[1] || '?';
    const xml = entry.data.toString('utf8');
    const paragraphs = [];
    const pMatches = xml.match(/<a:p\b[\s\S]*?<\/a:p>/gi) || [xml];
    for (const p of pMatches) {
      const texts = [];
      const tRegex = /<a:t[^>]*>([\s\S]*?)<\/a:t>/gi;
      let tm;
      while ((tm = tRegex.exec(p)) !== null) {
        const piece = decodeXmlEntities(tm[1]);
        if (piece) texts.push(piece);
      }
      const line = texts.join(' ').replace(/\s+/g, ' ').trim();
      if (line) paragraphs.push(line);
    }
    if (paragraphs.length > 0) {
      slideTexts.push(`--- Slide ${slideNum} ---\n${paragraphs.join('\n')}`);
    }
  }

  return slideTexts.join('\n\n').slice(0, maxChars);
}

export function extractDocxText(docxBuffer, maxChars = 24000) {
  const entries = readZipEntryBuffers(docxBuffer, name => name === 'word/document.xml');
  if (entries.length === 0) return '';
  const xml = entries[0].data.toString('utf8');
  const paragraphs = [];
  const pMatches = xml.match(/<w:p\b[\s\S]*?<\/w:p>/gi) || [xml];
  for (const p of pMatches) {
    const texts = [];
    const tRegex = /<w:t[^>]*>([\s\S]*?)<\/w:t>/gi;
    let tm;
    while ((tm = tRegex.exec(p)) !== null) {
      const piece = decodeXmlEntities(tm[1]);
      if (piece) texts.push(piece);
    }
    const line = texts.join('').replace(/\s+/g, ' ').trim();
    if (line) paragraphs.push(line);
  }
  return paragraphs.join('\n').slice(0, maxChars);
}

export function extractDocumentForAi({ buffer, fileName = '', mimetype = '' }) {
  const lowerName = String(fileName || '').toLowerCase();
  const lowerMime = String(mimetype || '').toLowerCase();

  if (/\.(pptx|ppsx|potx|pptm|ppsm)$/i.test(lowerName) || lowerMime.includes('presentationml.')) {
    const text = extractPptxText(buffer);
    return { kind: 'pptx', text, attachment: null };
  }
  if (/\.(docx|docm|dotx)$/i.test(lowerName) || lowerMime.includes('wordprocessingml.')) {
    const text = extractDocxText(buffer);
    return { kind: 'docx', text, attachment: null };
  }
  if (lowerName.endsWith('.pdf') || lowerMime === 'application/pdf') {
    return {
      kind: 'pdf',
      text: '',
      attachment: {
        base64: buffer.toString('base64'),
        mimeType: 'application/pdf',
        name: fileName || 'materi.pdf'
      }
    };
  }
  // Fallback auto-detect jika file ternyata ZIP OpenXML (PPTX/PPSX/DOCX) dengan nama ekstensi tidak standar
  if (Buffer.isBuffer(buffer) && buffer.length > 30 && buffer.readUInt32LE(0) === 0x04034b50) {
    const pptText = extractPptxText(buffer);
    if (pptText) return { kind: 'pptx', text: pptText, attachment: null };
    const docText = extractDocxText(buffer);
    if (docText) return { kind: 'docx', text: docText, attachment: null };
  }
  if (lowerMime.startsWith('text/') || /\.(txt|md|csv|json|js|py|java|c|cpp|html|sql)$/i.test(lowerName)) {
    return { kind: 'text', text: buffer.toString('utf8').slice(0, 24000), attachment: null };
  }
  return { kind: 'unsupported', text: '', attachment: null };
}

const courseMaterialsTextCache = new Map();

export async function getCombinedCourseMaterialsText(courseId, messageService, { maxTotalChars = 28000, maxFiles = 10 } = {}) {
  if (!courseId) return '';
  const cached = courseMaterialsTextCache.get(String(courseId));
  if (cached && Date.now() - cached.fetchedAt < 6 * 60 * 60 * 1000) {
    return cached.text;
  }

  const rows = await query(
    `SELECT title, item_type, url, section_name
     FROM lms_seen_items
     WHERE course_id = ? AND item_type IN ('resource', 'folder_file') AND url IS NOT NULL
     ORDER BY id ASC
     LIMIT ?`,
    [String(courseId), maxFiles]
  );

  if (!rows || rows.length === 0) return '';

  const session = await ensureValidMoodleSession(messageService);
  const parts = [];
  let totalLen = 0;

  for (const row of rows) {
    if (totalLen >= maxTotalChars) break;
    try {
      const dl = await downloadMoodleFile(row.url, session.cookie, 10 * 1024 * 1024);
      if (dl.tooLarge || dl.isHtmlPage || !dl.buffer) continue;
      const ext = extractDocumentForAi({
        buffer: dl.buffer,
        fileName: dl.fileName,
        mimetype: dl.mimetype
      });
      if (ext.text) {
        const block = `=== [${row.section_name || 'Materi'}] ${row.title} ===\n${ext.text.slice(0, 6000)}`;
        parts.push(block);
        totalLen += block.length;
      }
    } catch (_) {}
  }

  const combined = parts.join('\n\n').slice(0, maxTotalChars);
  if (combined) {
    courseMaterialsTextCache.set(String(courseId), { text: combined, fetchedAt: Date.now() });
  }
  return combined;
}

export default {
  decodeMimeHeader,
  parseIcsEvents,
  encryptSecret,
  decryptSecret,
  loginMoodleForToken,
  loginMoodleWebSession,
  verifyCookieMoodleSession,
  ensureValidMoodleSession,
  parseCourseActivities,
  scanLmsMaterials,
  markLmsItemSeen,
  listLmsCoursesForMapping,
  downloadMoodleFile,
  extractPptxText,
  extractDocxText,
  extractDocumentForAi,
  getRecentLmsMaterials,
  getCombinedCourseMaterialsText,
  findLmsCourseMaterials,
  fetchUpcomingLmsEvents,
  parseKeywordList,
  serializeKeywordList,
  isExcludedEmail,
  filterGmailEmails,
  fetchRecentGmail,
  diagnoseGmailFilter,
  getIntegrationStatus,
  startGmailIdleWatcher,
  stopGmailIdleWatcher,
  restartGmailIdleWatcher,
  isGmailIdleActive
};
