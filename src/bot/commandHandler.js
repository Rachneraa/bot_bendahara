import kasService from '../services/kasService.js';
import jadwalService from '../services/jadwalService.js';
import messageService from '../services/messageService.js';
import spinService from '../services/spinService.js';
import aiService from '../services/aiService.js';
import * as integrationService from '../services/integrationService.js';
import recipientService from '../services/recipientService.js';
import formatter from '../utils/formatter.js';
import { getCachedGroupMetadata, isUserAdmin } from './adminHandler.js';
import { downloadImageFromMessage, downloadDocumentFromQuotedMessage } from './baileys.js';

export const PAN_COOLDOWN_MS = 10_000;
let lastPanUsedAt = 0;
let lastLiveLmsScanAt = 0;
export const recentLmsListReplies = new Map();
export const recentLmsDocs = new Map();

export function recordSentLmsDoc(stanzaId, meta) {
  if (!stanzaId || !meta) return;
  recentLmsDocs.set(stanzaId, {
    ...meta,
    createdAt: Date.now()
  });
  if (recentLmsDocs.size > 200) {
    const oldest = recentLmsDocs.keys().next().value;
    if (oldest) recentLmsDocs.delete(oldest);
  }
}

export function isTrackedLmsDoc(stanzaId) {
  if (!stanzaId) return false;
  const entry = recentLmsDocs.get(stanzaId);
  if (!entry) return false;
  if (Date.now() - entry.createdAt > 24 * 60 * 60 * 1000) {
    recentLmsDocs.delete(stanzaId);
    return false;
  }
  return true;
}

export function isAiThreadDoc(stanzaId) {
  if (!isTrackedLmsDoc(stanzaId)) return false;
  return Boolean(recentLmsDocs.get(stanzaId)?.isAiThread);
}

export function isSubstantiveMaterialQuestion(text = '', isFollowUpThread = false) {
  const clean = String(text || '').trim().toLowerCase();
  if (!clean) return false;

  // Abaikan ucapan terima kasih / penutup di semua kondisi
  if (/^(makasih(\s+banyak)?|terima\s*kasih(\s+banyak)?|thanks?(\s+a\s+lot)?|thx|tq|hatur\s*nuhun|syukron|mantap\s+makasih)[\s!.?]*$/i.test(clean)) {
    return false;
  }

  // Jika sedang membalas jawaban penjelasan AI (multi-reply thread), terima balasan singkat seperti "boleh", "mau", "iya", "ya", "gas", "coba"
  if (isFollowUpThread) {
    if (/^(wkwk+|haha+|hehe+|hihi+|👍+|🙏+|😂+)[\s!.]*$/i.test(clean)) return false;
    return clean.length >= 2;
  }

  // Jika membalas file dokumen mentah (.pptx/.pdf) atau daftar LMS untuk pertama kali, abaikan basa-basi 1 kata seperti "ok/sip/mantap"
  if (clean.length < 3) return false;
  if (/^(ok|oke|okay|siap|mantap|sip|baik|noted|done|yay+|haha+|wkwk+)[\s!.?]*$/i.test(clean)) {
    return false;
  }
  if (clean.includes('?')) return true;
  if (/\b(boleh|mau|coba|ayo|gas|jelas(?:in|kan)|maksud(?:nya)?|rangkum(?:in|kan)?|ringkas(?:in|kan)?|apa(?:kah)?|kenapa|mengapa|bagaimana|gimana|contoh(?:nya)?|arti(?:nya)?|simpul(?:in|kan)|beda(?:nya)?|tolong|bantu|paham|bingung|poin|intinya|kerjain|kerjakan|jawab|hitung|analisis|selesaikan|buatkan|cek|lanjut(?:in|kan)?|terus|ulang(?:i)?|detail(?:nya)?|slide|halaman|nomor|bagian|kode(?:nya)?|program(?:nya)?|rumus(?:nya)?)\b/i.test(clean)) {
    return true;
  }
  return clean.split(/\s+/).length >= 3;
}

export function isTrackedLmsList(stanzaId) {
  if (!stanzaId) return false;
  const entry = recentLmsListReplies.get(stanzaId);
  if (!entry) return false;
  if (Date.now() - entry.createdAt > 24 * 60 * 60 * 1000) {
    recentLmsListReplies.delete(stanzaId);
    return false;
  }
  return true;
}

function normalizeMatchText(s = '') {
  return String(s || '')
    .toLowerCase()
    .replace(/[*_`~]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildLmsNumberedMap(replyText = '', candidates = []) {
  const itemsMap = new Map();
  if (!replyText || !Array.isArray(candidates) || candidates.length === 0) return itemsMap;

  const normalizedCandidates = candidates.map(c => ({
    raw: c,
    normTitle: normalizeMatchText(c.title || ''),
    normCourse: normalizeMatchText(c.course_name || c.courseName || '')
  }));

  const lineRegex = /^\s*(\d+)[\.\)]\s+(.+)$/gm;
  let m;
  while ((m = lineRegex.exec(replyText)) !== null) {
    const num = parseInt(m[1], 10);
    const lineNorm = normalizeMatchText(m[2]);
    if (!num || !lineNorm || lineNorm.length < 3) continue;

    // Cari kandidat paling cocok (prioritas: exact title match -> substring match -> token overlap)
    let best = null;
    let bestScore = 0;
    const lineTokens = lineNorm.split(' ').filter(w => w.length >= 2);

    for (const cand of normalizedCandidates) {
      if (!cand.normTitle) continue;
      if (cand.normTitle === lineNorm) {
        best = cand.raw;
        bestScore = 1000;
        break;
      }
      if (lineNorm.includes(cand.normTitle) || cand.normTitle.includes(lineNorm)) {
        const score = 500 + Math.min(cand.normTitle.length, lineNorm.length);
        if (score > bestScore) {
          bestScore = score;
          best = cand.raw;
        }
        continue;
      }
      const candTokens = new Set(cand.normTitle.split(' ').filter(w => w.length >= 2));
      let overlap = 0;
      for (const t of lineTokens) {
        if (candTokens.has(t)) overlap++;
      }
      const ratio = lineTokens.length > 0 ? overlap / Math.max(lineTokens.length, candTokens.size) : 0;
      if (overlap >= 2 && ratio >= 0.4 && ratio * 100 > bestScore) {
        bestScore = ratio * 100;
        best = cand.raw;
      }
    }

    if (best && !itemsMap.has(num)) {
      itemsMap.set(num, best);
    }
  }
  return itemsMap;
}

export const pendingAmbiguousSessions = new Map();

export function hasActiveSession(sessionKey) {
  const session = pendingAmbiguousSessions.get(sessionKey);
  if (!session) return false;
  if (Date.now() - session.createdAt > 10 * 60 * 1000) {
    pendingAmbiguousSessions.delete(sessionKey);
    return false;
  }
  return true;
}

export const parseKasEntries = formatter.parseKasEntries;
export const parseAmount = formatter.parseAmount;

export function parseExamLines(rawText) {
  const rawLines = rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const exams = [];

  // Default exam type dari teks awal jika ada (misal: '!bot ujian tambah uts' atau '!bot uts tambah')
  let defaultType = 'uts';
  const firstLineMatch = rawLines[0]?.match(/\b(uts|uas)\b/i);
  if (firstLineMatch) {
    defaultType = firstLineMatch[1].toLowerCase();
  }

  for (const rawLine of rawLines) {
    // Bersihkan prefix perintah jika ada di baris
    let line = rawLine
      .replace(/^!bot\s+(?:ujian|uts|uas)\s+(?:tambah|add)\s*/i, '')
      .replace(/^!bot\s+(?:ujian|uts|uas)\s*/i, '')
      .trim();
    if (!line) continue;

    // Deteksi tanggal (ISO YYYY-MM-DD atau DD-MM-YYYY atau DD/MM/YYYY)
    let exam_date = null;
    let beforeDate = '';
    let afterDate = '';

    const isoDateMatch = line.match(/\b(\d{4}[-/]\d{2}[-/]\d{2})\b/);
    const idDateMatch = line.match(/\b(\d{1,2})[-/](\d{1,2})[-/](\d{4})\b/);

    if (isoDateMatch) {
      exam_date = isoDateMatch[1].replace(/\//g, '-');
      beforeDate = line.slice(0, isoDateMatch.index).trim();
      afterDate = line.slice(isoDateMatch.index + isoDateMatch[0].length).trim();
    } else if (idDateMatch) {
      const dd = String(idDateMatch[1]).padStart(2, '0');
      const mm = String(idDateMatch[2]).padStart(2, '0');
      const yyyy = idDateMatch[3];
      exam_date = `${yyyy}-${mm}-${dd}`;
      beforeDate = line.slice(0, idDateMatch.index).trim();
      afterDate = line.slice(idDateMatch.index + idDateMatch[0].length).trim();
    } else {
      continue;
    }

    // Tipe ujian: uts atau uas
    let exam_type = defaultType;
    if (/\buas\b/i.test(beforeDate)) exam_type = 'uas';
    else if (/\buts\b/i.test(beforeDate)) exam_type = 'uts';

    // Cari jam: HH:mm-HH:mm atau HH.mm-HH.mm atau dengan s.d / sampai
    const timeMatch = afterDate.match(/(\d{1,2}[\.:]\d{2})\s*(?:-|s\.?d\.?|sampai)\s*(\d{1,2}[\.:]\d{2})/i);
    if (!timeMatch) continue;

    const startTimeRaw = timeMatch[1].replace('.', ':');
    const endTimeRaw = timeMatch[2].replace('.', ':');
    const start_time = startTimeRaw.length === 5 ? `${startTimeRaw}:00` : (startTimeRaw.length === 4 ? `0${startTimeRaw}:00` : startTimeRaw);
    const end_time = endTimeRaw.length === 5 ? `${endTimeRaw}:00` : (endTimeRaw.length === 4 ? `0${endTimeRaw}:00` : endTimeRaw);

    // Ambil detail setelah jam
    const details = afterDate.slice(timeMatch.index + timeMatch[0].length).trim();
    const parts = details.split('|').map(p => p.trim());

    let course_name = (parts[0] || '').replace(/^[-•*]\s*/, '').trim();
    let room = parts[1] || 'Sesuai info';
    let notes = parts.length > 2 ? parts.slice(2).join(' | ').trim() : '';
    if (notes === '-' || notes === '–') notes = '';

    if (course_name) {
      exams.push({
        exam_type,
        exam_date,
        start_time,
        end_time,
        course_name,
        room,
        notes
      });
    }
  }

  return exams;
}

export function parseScheduleLines(rawText) {
  const textWithoutCmd = rawText.replace(/^!bot\s+jadwal\s+tambah\s*/i, '').trim();
  if (!textWithoutCmd) return [];

  const validDays = ['senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu'];

  // 1. Jika teks berformat pipa '|'
  if (textWithoutCmd.includes('|')) {
    const rawLines = textWithoutCmd.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const schedules = [];

    for (const rawLine of rawLines) {
      const cleanLine = rawLine
        .replace(/^[\d]+[\.\)\-\s]+\s*/, '')
        .replace(/^[*•\s-]+/, '')
        .trim();

      if (!cleanLine) continue;
      const parts = cleanLine.split('|');
      if (parts.length < 4) continue;

      const day = parts[0].trim().toLowerCase();
      if (!validDays.includes(day)) continue;

      const timeParts = parts[1].trim().split('-');
      if (timeParts.length !== 2) continue;

      const startTimeRaw = timeParts[0].trim().replace(/\./g, ':');
      const endTimeRaw = timeParts[1].trim().replace(/\./g, ':');

      const startTime = startTimeRaw.length === 5 ? `${startTimeRaw}:00` : (startTimeRaw.length === 4 ? `0${startTimeRaw}:00` : startTimeRaw);
      const endTime = endTimeRaw.length === 5 ? `${endTimeRaw}:00` : (endTimeRaw.length === 4 ? `0${endTimeRaw}:00` : endTimeRaw);

      schedules.push({
        day_of_week: day,
        start_time: startTime,
        end_time: endTime,
        course_name: parts[2].trim(),
        lecturer: parts[3].trim(),
        note: parts[4] ? parts[4].trim() : ''
      });
    }
    if (schedules.length > 0) return schedules;
  }

  // 2. Parser cerdas untuk format natural / emoji (seperti pesan WA jadwal kelas)
  const lines = textWithoutCmd.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const schedules = [];

  let currentDay = null;
  let currentItem = null;

  function pushCurrent() {
    if (currentItem && currentItem.course_name && currentItem.start_time && currentItem.end_time) {
      schedules.push({
        day_of_week: currentItem.day_of_week,
        start_time: currentItem.start_time,
        end_time: currentItem.end_time,
        course_name: currentItem.course_name,
        lecturer: currentItem.lecturer || '-',
        note: [currentItem.location, currentItem.mode].filter(Boolean).join(' • ')
      });
    }
    currentItem = null;
  }

  for (const line of lines) {
    const dayMatch = line.toLowerCase().replace(/[\*\_:\#-]/g, '').trim();
    if (validDays.includes(dayMatch)) {
      pushCurrent();
      currentDay = dayMatch;
      continue;
    }

    if (!currentDay) continue;

    const timeMatch = line.match(/(\d{1,2})[\.:](\d{2})\s*(?:s\.?d\.?|sampai|\-)\s*(\d{1,2})[\.:](\d{2})/i);
    if (timeMatch) {
      if (!currentItem) currentItem = { day_of_week: currentDay };
      const h1 = String(timeMatch[1]).padStart(2, '0');
      const m1 = String(timeMatch[2]).padStart(2, '0');
      const h2 = String(timeMatch[3]).padStart(2, '0');
      const m2 = String(timeMatch[4]).padStart(2, '0');
      currentItem.start_time = `${h1}:${m1}:00`;
      currentItem.end_time = `${h2}:${m2}:00`;
      continue;
    }

    if (line.includes('📍') || /^(?:ruang|r\d+|gedung)/i.test(line)) {
      if (!currentItem) currentItem = { day_of_week: currentDay };
      currentItem.location = line.replace(/^[📍*•\s-]+/u, '').trim();
      continue;
    }

    if (line.includes('💼') || /^(?:tatap muka|praktikum|online|hybrid)/i.test(line)) {
      if (!currentItem) currentItem = { day_of_week: currentDay };
      currentItem.mode = line.replace(/^[💼*•\s-]+/u, '').trim();
      continue;
    }

    if (/[\u{1F468}\u{1F469}]/u.test(line) || /^dosen\s*[:\-]/i.test(line)) {
      if (!currentItem) currentItem = { day_of_week: currentDay };
      currentItem.lecturer = line.replace(/^[👩👨🏫\u{1F468}\u{1F469}\u{1F3EB}\u200D*•\s-]+|[Dd]osen\s*[:\-]\s*/u, '').trim();
      continue;
    }

    if (/saran|mending|perhatian|note/i.test(line) && !line.includes('-')) {
      continue;
    }

    if (/^[\-*•\d]/.test(line)) {
      pushCurrent();
      currentItem = { day_of_week: currentDay };
      let cleaned = line.replace(/^[*•\s-]+/, '').replace(/^[*_]|[*_]$/g, '').trim();
      cleaned = cleaned.replace(/^\d{4,6}\s*[-:.]\s*/, '').trim();
      currentItem.course_name = cleaned;
      continue;
    }
  }

  pushCurrent();
  return schedules;
}

export async function handleInteractiveChoice(sock, messageInfo, sessionKey) {
  const { rawText, fromJid, senderNumber } = messageInfo;
  const reply = async (text, mentions = []) => {
    await sock.sendMessage(fromJid, { text, mentions }, { quoted: messageInfo.rawMsg });
  };

  const session = pendingAmbiguousSessions.get(sessionKey);
  if (!session) return false;

  if (Date.now() - session.createdAt > 10 * 60 * 1000) {
    pendingAmbiguousSessions.delete(sessionKey);
    await reply('⌛ Sesi konfirmasi telah kadaluarsa (lebih dari 10 menit).');
    return true;
  }

  const cleanInput = rawText.replace(/^!bot\s*/i, '').trim().toLowerCase();

  // 1. SESI KONFIRMASI PERUBAHAN MINGGU TENANG
  if (session.type === 'sweat_week_override') {
    if (cleanInput === '2' || cleanInput === 'batal' || cleanInput === 'cancel') {
      pendingAmbiguousSessions.delete(sessionKey);
      await reply('ℹ️ Pengaturan lama tetap digunakan. Perubahan Minggu Tenang dibatalkan.');
      return true;
    }

    if (cleanInput === '1' || cleanInput === 'ganti' || cleanInput === 'baru') {
      pendingAmbiguousSessions.delete(sessionKey);
      await jadwalService.setSweatWeekConfig(session.newConfig);
      await broadcastAnnouncement(sock, messageInfo, session.annText, reply);
      return true;
    }

    await reply('⚠️ Pilihan tidak valid. Silakan balas dengan angka *1* (gunakan yang baru) atau *2* (tetap yang lama).');
    return true;
  }

  // 1b. SESI KONFIRMASI SIMPAN HASIL EKSTRAKSI AI KE DATABASE
  if (session.type === 'ai_db_confirm') {
    if (cleanInput === 'batal' || cleanInput === 'cancel' || cleanInput === '2') {
      pendingAmbiguousSessions.delete(sessionKey);
      await reply('❌ Penyimpanan data hasil pembacaan AI ke database dibatalkan.');
      return true;
    }

    if (cleanInput === 'ya' || cleanInput === 'y' || cleanInput === 'simpan' || cleanInput === '1') {
      pendingAmbiguousSessions.delete(sessionKey);
      let savedExams = 0;
      let savedSchedules = 0;

      for (const ex of (session.exams || [])) {
        try {
          await jadwalService.addExamSchedule({
            exam_type: ex.exam_type,
            course_name: ex.course_name,
            exam_date: ex.exam_date,
            start_time: ex.start_time.length === 5 ? `${ex.start_time}:00` : ex.start_time,
            end_time: ex.end_time.length === 5 ? `${ex.end_time}:00` : ex.end_time,
            room: ex.room || 'Sesuai info',
            exam_format: ex.exam_format || 'Tatap Muka',
            notes: ex.notes || ''
          });
          savedExams++;
        } catch (err) {
          console.error('[AI WA SAVE EXAM ERROR]', err.message);
        }
      }

      for (const sc of (session.schedules || [])) {
        try {
          await jadwalService.addSchedule({
            day_of_week: sc.day_of_week,
            start_time: sc.start_time.length === 5 ? `${sc.start_time}:00` : sc.start_time,
            end_time: sc.end_time.length === 5 ? `${sc.end_time}:00` : sc.end_time,
            course_name: sc.course_name,
            lecturer: sc.lecturer || '-',
            note: sc.note || ''
          });
          savedSchedules++;
        } catch (err) {
          console.error('[AI WA SAVE SCHEDULE ERROR]', err.message);
        }
      }

      const parts = [];
      if (savedExams > 0) parts.push(`*${savedExams} jadwal ujian*`);
      if (savedSchedules > 0) parts.push(`*${savedSchedules} jadwal kuliah*`);
      await reply(
        parts.length > 0
          ? `✅ Berhasil menyimpan ${parts.join(' dan ')} ke database!`
          : '⚠️ Tidak ada data valid yang berhasil disimpan ke database.'
      );
      return true;
    }

    await reply('⚠️ Pilihan tidak valid. Balas *ya* (atau *1*) untuk simpan ke database, atau *batal*.');
    return true;
  }

  if (cleanInput === 'batal' || cleanInput === 'cancel') {
    session.queue.shift();
    if (session.queue.length > 0) {
      const nextItem = session.queue[0];
      const candText = nextItem.candidates.map((c, i) => `[${i + 1}] *${c.name}*`).join('\n');
      await reply(
        `⏭️ Pilihan sebelumnya dilewati.\n\n` +
        `⚠️ *KONFIRMASI BERIKUTNYA (${session.queue.length} tersisa):*\n` +
        `Nama "*${nextItem.inputName}*" (${formatter.formatRupiah(nextItem.amount)}) cocok dengan ${nextItem.candidates.length} mahasiswa:\n` +
        `${candText}\n\n` +
        `👉 _Balas angka pilihan (*1* sampai *${nextItem.candidates.length}*), atau ketik *batal*._`
      );
    } else {
      pendingAmbiguousSessions.delete(sessionKey);
      await reply('❌ Sesi konfirmasi pemilihan nama telah dibatalkan.');
    }
    return true;
  }

  const choice = parseInt(cleanInput, 10);
  const currentItem = session.queue[0];

  if (!choice || choice < 1 || choice > currentItem.candidates.length) {
    await reply(`⚠️ Pilihan tidak valid. Silakan balas dengan angka *1* sampai *${currentItem.candidates.length}*, atau ketik *batal*.`);
    return true;
  }

  const selectedMember = currentItem.candidates[choice - 1];
  const activePeriod = await kasService.getActiveKasPeriod();
  const targetMonth = activePeriod.month;
  const targetYear = activePeriod.year;

  const recRes = await kasService.recordIuranMonthly({
    member_id: selectedMember.id,
    month: targetMonth,
    year: targetYear,
    amount: currentItem.amount,
    created_by: senderNumber,
    source: 'bot_wa'
  });

  session.queue.shift();
  const summary = await kasService.getSaldoSummary();

  if (session.queue.length > 0) {
    const nextItem = session.queue[0];
    const candText = nextItem.candidates.map((c, i) => `[${i + 1}] *${c.name}*`).join('\n');
    await reply(
      `✅ Kas untuk *${selectedMember.name}* (${formatter.formatRupiah(currentItem.amount)}) berhasil dicatat!\n\n` +
      `⚠️ *KONFIRMASI BERIKUTNYA (${session.queue.length} tersisa):*\n` +
      `Nama "*${nextItem.inputName}*" (${formatter.formatRupiah(nextItem.amount)}) cocok dengan ${nextItem.candidates.length} mahasiswa:\n` +
      `${candText}\n\n` +
      `👉 _Balas angka pilihan (*1* sampai *${nextItem.candidates.length}*), atau ketik *batal*._`
    );
  } else {
    pendingAmbiguousSessions.delete(sessionKey);
    const rolloverText = recRes.credit > 0 ? ` _(+${formatter.formatRupiah(recRes.credit)} masuk ke bulan berikutnya)_` : '';
    const statusNote = recRes.isLunas
      ? `Lunas Bulan ${recRes.monthName}${rolloverText}`
      : `Cicil (Masuk ${formatter.formatRupiah(recRes.allocated)} / Target ${formatter.formatRupiah(recRes.target)} — Kurang ${formatter.formatRupiah(recRes.remaining)})`;
    await reply(
      `✅ *KONFIRMASI SELESAI!*\n\n` +
      `Kas untuk *${selectedMember.name}* (${formatter.formatRupiah(currentItem.amount)}) berhasil dicatat (${statusNote}).\n` +
      `💎 Saldo Kas Kini: *${formatter.formatRupiah(summary.saldo)}*`
    );
  }

  return true;
}

function parseTaskDateToken(token, now = new Date()) {
  const low = String(token || '').trim().toLowerCase();
  if (!low) return null;

  const fmt = (dt) => {
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  };

  if (low === 'hariini' || low === 'hari-ini' || low === 'today') {
    return fmt(now);
  }
  if (low === 'besok' || low === 'tomorrow') {
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    return fmt(dt);
  }
  if (low === 'lusa') {
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2);
    return fmt(dt);
  }

  // YYYY-MM-DD
  let m = low.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) {
    const y = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10);
    const da = parseInt(m[3], 10);
    const check = new Date(y, mo - 1, da);
    if (check.getFullYear() === y && check.getMonth() === mo - 1 && check.getDate() === da) {
      return fmt(check);
    }
    return null;
  }

  // DD/MM/YYYY or DD-MM-YYYY
  m = low.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m) {
    const da = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10);
    const y = parseInt(m[3], 10);
    const check = new Date(y, mo - 1, da);
    if (check.getFullYear() === y && check.getMonth() === mo - 1 && check.getDate() === da) {
      return fmt(check);
    }
    return null;
  }

  // DD/MM or DD-MM (rollover ke tahun depan jika sudah lewat dari hari ini)
  m = low.match(/^(\d{1,2})[/-](\d{1,2})$/);
  if (m) {
    const da = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10);
    let y = now.getFullYear();
    const candidate = new Date(y, mo - 1, da);
    if (candidate.getMonth() !== mo - 1 || candidate.getDate() !== da) return null;
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (candidate < todayStart) {
      y += 1;
      return fmt(new Date(y, mo - 1, da));
    }
    return fmt(candidate);
  }

  return null;
}

export function parseTaskCommandInput(textAfterCmd, allSchedules = [], now = new Date()) {
  const tokens = String(textAfterCmd || '').trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 3) return null;

  let deadlineTime = null;
  let deadlineDate = null;

  // Cek apakah token terakhir adalah jam opsional (HH:mm / HH.mm)
  const lastToken = tokens[tokens.length - 1];
  const maybeTime = normalizeHm(lastToken);
  if (maybeTime && tokens.length >= 4) {
    const maybeDateBefore = parseTaskDateToken(tokens[tokens.length - 2], now);
    if (maybeDateBefore) {
      deadlineTime = maybeTime;
      deadlineDate = maybeDateBefore;
      tokens.pop();
      tokens.pop();
    }
  }

  if (!deadlineDate) {
    const maybeLastDate = parseTaskDateToken(tokens[tokens.length - 1], now);
    if (maybeLastDate) {
      deadlineDate = maybeLastDate;
      tokens.pop();
    }
  }

  if (!deadlineDate || tokens.length < 2) return null;

  const restText = tokens.join(' ').trim();
  let targetQuery = '';
  let note = '';

  if (/^\d+$/.test(tokens[0])) {
    targetQuery = tokens[0];
    note = tokens.slice(1).join(' ').trim();
  } else {
    const sorted = [...(allSchedules || [])].sort((a, b) => b.course_name.length - a.course_name.length);
    const restLower = restText.toLowerCase();
    for (const s of sorted) {
      const cLower = s.course_name.toLowerCase();
      if (restLower.startsWith(cLower + ' ')) {
        targetQuery = String(s.id);
        note = restText.slice(cLower.length).trim();
        break;
      }
    }
    if (!targetQuery) {
      targetQuery = tokens[0];
      note = tokens.slice(1).join(' ').trim();
    }
  }

  if (!note) return null;
  return { targetQuery, note, deadlineDate, deadlineTime };
}

export async function handleTugasCommand(rawText, args, reply, context = {}) {
  const { sock = null, messageInfo = null } = context || {};
  const action = (args[2] || '').toLowerCase();

  // 1. Tampilkan daftar tugas aktif jika tanpa argumen atau '!bot tugas list'
  if (!action || action === 'list') {
    const activeTasks = await jadwalService.getActiveTasks();

    if (activeTasks.length === 0) {
      await reply(
        `🎉 *TIDAK ADA TUGAS AKTIF* 🎉\n\n` +
        `_Saat ini belum ada tugas ber-deadline yang aktif._ 🚀\n\n` +
        `💡 _Admin dapat menambah tugas dengan:_\n` +
        `\`!bot tugas <matkul> <catatan> <tanggal> [jam]\`\n` +
        `_Contoh: \`!bot tugas kalkulus laporan bab 3 31/12 23:59\`_`
      );
      return;
    }

    let out = `📌 *DAFTAR TUGAS AKTIF KELAS* 📌\n\n`;
    activeTasks.forEach((t, idx) => {
      const dlDate = t.deadline_date
        ? formatter.formatDateIndo(new Date(`${String(t.deadline_date).slice(0, 10)}T00:00:00`))
        : '-';
      const dlTime = formatter.formatTime(t.deadline_time || '23:59:00');
      const urgencyIcon = t.days_left === 0 ? '🔥' : (t.days_left === 1 ? '⚠️' : '⏳');
      out += `${idx + 1}. *[ID: ${t.id}]* 📖 *${t.course_name}*\n`;
      out += `   📌 ${t.note}\n`;
      out += `   ${urgencyIcon} Deadline: *${dlDate}*, *${dlTime} WIB* (*${t.countdown_label}*)\n\n`;
    });

    out += `💡 _Pengingat tugas dikirim otomatis setiap hari pukul 19:00 WIB sampai deadline._\n`;
    out += `🗑️ _Hapus tugas (Admin): \`!bot tugas hapus <ID>\`_`;
    await reply(out.trim());
    return;
  }

  // 2. Hapus tugas berdasarkan ID: !bot tugas hapus <id>
  if (action === 'hapus' || action === 'clear' || action === 'del') {
    const rawId = String(args[3] || '').trim();
    if (!rawId || !/^\d+$/.test(rawId)) {
      await reply('❌ Masukkan *ID tugas* yang ingin dihapus.\nCek daftar ID dengan `!bot tugas`, lalu ketik:\n`!bot tugas hapus <ID>`');
      return;
    }

    try {
      const deleted = await jadwalService.deleteScheduleTask(parseInt(rawId, 10));
      await reply(`✅ Tugas *#${deleted.id}* (*${deleted.course_name}*: ${deleted.note}) berhasil dihapus.`);
    } catch (err) {
      await reply(`❌ ${err.message}\nKetik \`!bot tugas\` untuk melihat ID tugas aktif.`);
    }
    return;
  }

  // 3. Tambah tugas baru ber-deadline: !bot tugas <matkul> <catatan> <tanggal> [jam]
  const textAfterCmd = rawText.replace(/^!bot\s+(?:jadwal\s+)?tugas\s*/i, '').trim();
  const allSchedules = await jadwalService.getAllSchedules();
  const parsed = parseTaskCommandInput(textAfterCmd, allSchedules);

  if (!parsed) {
    await reply(
      `❌ Format tambah tugas tidak valid!\n\n` +
      `*Format:* \`!bot tugas <matkul> <catatan> <tanggal> [jam]\`\n\n` +
      `*Contoh:*\n` +
      `• \`!bot tugas kalkulus kumpulkan bab 3 31/12\`\n` +
      `• \`!bot tugas kalkulus kumpulkan bab 3 31/12 18:00\`\n` +
      `• \`!bot tugas algoritma laporan 2027-01-05 23:59\`\n` +
      `• \`!bot tugas kalkulus bawa kalkulator besok 07:30\`\n\n` +
      `_Format tanggal: YYYY-MM-DD, DD/MM/YYYY, DD/MM, hariini, besok, lusa._\n` +
      `_Jam opsional (default 23:59 WIB)._\n\n` +
      `*Untuk Menghapus Tugas:* \`!bot tugas hapus <ID>\``
    );
    return;
  }

  const schedule = await jadwalService.findScheduleByQuery(String(parsed.targetQuery));
  if (!schedule) {
    await reply(`❌ Jadwal mata kuliah "${parsed.targetQuery}" tidak ditemukan.\nKetik \`!bot jadwal\` untuk melihat daftar mata kuliah yang terdaftar.`);
    return;
  }

  let saved;
  try {
    saved = await jadwalService.addScheduleTask({
      schedule_id: schedule.id,
      note: parsed.note,
      deadline_date: parsed.deadlineDate,
      deadline_time: parsed.deadlineTime,
      created_by: messageInfo?.senderNumber || 'whatsapp'
    });
  } catch (err) {
    await reply(`❌ ${err.message}`);
    return;
  }

  const { task } = saved;
  const annText = messageService.buildNewTaskAnnouncementMessage(schedule, task);
  const targetGroupJid = await messageService.getSetting('target_group_jid');
  const isMainGroup = Boolean(messageInfo?.isGroup && targetGroupJid && messageInfo.groupJid === targetGroupJid);

  if (isMainGroup) {
    await broadcastAnnouncement(sock, messageInfo, annText, reply);
    return;
  }

  // Input dari Grup Tes atau DM pribadi → balas konfirmasi dulu, lalu teruskan ke Grup Utama dengan tag semua (jeda 1,5 detik)
  const dlDate = formatter.formatDateIndo(new Date(`${String(task.deadline_date).slice(0, 10)}T00:00:00`));
  const dlTime = formatter.formatTime(task.deadline_time || '23:59:00');
  await reply(
    `✅ *TUGAS BERHASIL DISIMPAN (#${task.id})*\n\n` +
    `📖 *Mata Kuliah* : ${schedule.course_name}\n` +
    `📌 *Tugas*       : ${task.note}\n` +
    `⏳ *Deadline*    : ${dlDate}, ${dlTime} WIB (${task.countdown_label})` +
    (targetGroupJid ? `\n\n_Pengumuman diteruskan ke Grup Kelas Utama..._` : '')
  );

  if (targetGroupJid && sock) {
    await new Promise(resolve => setTimeout(resolve, 1500));
    let mentions = [];
    try {
      const meta = await getCachedGroupMetadata(sock, targetGroupJid);
      if (meta && Array.isArray(meta.participants)) {
        mentions = meta.participants.map(p => p.id);
      }
    } catch (_) {}
    await sock.sendMessage(targetGroupJid, { text: annText, mentions });
  }
}

export async function handleSpinCommand(rawText, args, messageInfo, reply) {
  // Cek apakah ada parameter cewe: / cewek: / putri:
  let femaleNames = [];
  let cleanedRawText = rawText;

  // 1. Cek format inline (cewe: nama1, nama2...) pada 1 baris
  const inlineMatch = rawText.match(/(?:cewe|cewek|putri|perempuan)\s*:\s*([^\r\n]+)/i);
  if (inlineMatch && inlineMatch[1].trim()) {
    femaleNames = inlineMatch[1]
      .split(/[,]/)
      .map(n => n.replace(/^[-*•\d\.\)]+\s*/, '').trim())
      .filter(Boolean);
    cleanedRawText = rawText.replace(inlineMatch[0], '').trim();
  } else {
    // 2. Cek format blok baris (cewe:\nnama1\nnama2...)
    const blockMatch = rawText.match(/(?:cewe|cewek|putri|perempuan)\s*:\s*\r?\n([\s\S]+?)(?=\r?\n(?:cowok|laki|pria)\s*:|$)/i);
    if (blockMatch) {
      femaleNames = blockMatch[1]
        .split(/\r?\n/)
        .map(n => n.replace(/^[-*•\d\.\)]+\s*/, '').trim())
        .filter(Boolean);
      cleanedRawText = rawText.replace(blockMatch[0], '').trim();
    }
  }

  const lines = cleanedRawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const firstLine = lines[0] || '';
  const firstLineWords = firstLine.split(/\s+/);

  let mode = 'size'; // 'size' | 'count'
  let targetValue = 5;
  let customTitle = 'Acak Kelompok';

  const secondToken = (firstLineWords[2] || '').toLowerCase();
  if (['kelompok', 'group', 'grup'].includes(secondToken)) {
    mode = 'count';
    const num = parseInt(firstLineWords[3], 10);
    if (!num || num < 1) {
      await reply(
        `❌ Jumlah kelompok tidak valid.\n\n` +
        `*Format:* \`!bot spin kelompok <jumlah> [cewe: nama1, nama2...]\`\n` +
        `*Contoh:* \`!bot spin kelompok 4 cewe: Ani, Bunga\``
      );
      return;
    }
    targetValue = num;
    if (firstLineWords.slice(4).length > 0) {
      customTitle = firstLineWords.slice(4).join(' ');
    }
  } else {
    // Mode target size (orang per kelompok)
    const num = parseInt(firstLineWords[2], 10);
    if (!num || num < 1) {
      await reply(
        `🎲 *PANDUAN ACAK KELOMPOK (SPIN)* 🎲\n\n` +
        `• *Target Jumlah Orang per Kelompok:*\n` +
        `  \`!bot spin <jumlah>\`\n` +
        `  _Contoh:_ \`!bot spin 5\`\n` +
        `  _(Sisa anggota otomatis dilebur rata menjadi kelompok 5, 6, atau 7 orang)_\n\n` +
        `• *Target Total Kelompok:*\n` +
        `  \`!bot spin kelompok <jumlah>\`\n` +
        `  _Contoh:_ \`!bot spin kelompok 4\`\n\n` +
        `• *🌸 Pisahkan 1 Kelompok Full Cewek:*\n` +
        `  \`!bot spin <jumlah> cewe: nama1, nama2, nama3\`\n` +
        `  _Contoh:_ \`!bot spin 5 cewe: Ani, Bunga, Citra, Dewi\`\n` +
        `  _(Seluruh mahasiswi cewek otomatis jadi 1 kelompok khusus, sisanya diacak seimbang)_\n\n` +
        `💡 *Catatan:* Secara otomatis menggunakan seluruh mahasiswa aktif di kelas.`
      );
      return;
    }
    targetValue = num;
    if (firstLineWords.slice(3).length > 0) {
      customTitle = firstLineWords.slice(3).join(' ');
    }
  }

  // Dapatkan daftar anggota
  let memberNames = [];
  if (lines.length > 1) {
    memberNames = lines.slice(1).map(l => l.replace(/^[-*•\d\.\)]+\s*/, '').trim()).filter(Boolean);
    for (const fn of femaleNames) {
      if (!memberNames.some(m => m.toLowerCase() === fn.toLowerCase())) {
        memberNames.push(fn);
      }
    }
  } else {
    const dbMembers = await kasService.getMembers(true);
    memberNames = dbMembers.map(m => m.name);
  }

  if (memberNames.length < 2) {
    await reply('❌ Minimal diperlukan 2 orang mahasiswa untuk diacak ke dalam kelompok.');
    return;
  }

  // Pencocokan cerdas nama cewek terhadap memberNames
  const resolvedFemaleNames = [];
  if (femaleNames.length > 0) {
    for (const rawFn of femaleNames) {
      const lower = rawFn.toLowerCase();
      const match = memberNames.find(m => m.toLowerCase() === lower || m.toLowerCase().includes(lower));
      if (match) {
        resolvedFemaleNames.push(match);
      } else {
        resolvedFemaleNames.push(rawFn);
      }
    }
  }

  const result = spinService.distributeGroups(memberNames, mode, targetValue, {
    femaleMembers: resolvedFemaleNames,
    separateFemaleGroup: resolvedFemaleNames.length > 0
  });

  try {
    await spinService.saveSpinResult({
      title: customTitle,
      mode: result.mode,
      targetValue: result.targetValue,
      totalMembers: result.totalMembers,
      totalGroups: result.totalGroups,
      groupsData: result.groups,
      createdBy: messageInfo.senderNumber || 'admin_wa'
    });
  } catch (dbErr) {
    console.warn('[SPIN DB SAVE WARNING]', dbErr.message);
  }

  const outMsg = spinService.formatSpinWhatsAppMessage(customTitle, result.groups, result.totalMembers);
  await reply(outMsg);
}

export function parsePindahInput(textWithoutCmd) {
  const validDays = ['senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu'];

  if (textWithoutCmd.includes('|')) {
    const parts = textWithoutCmd.split('|').map(p => p.trim());
    const courseQuery = parts[0];
    const newDay = (parts[1] || '').toLowerCase();
    const timeStr = parts[2] || '';
    const newLocation = parts[3] || '';

    const timeMatch = timeStr.match(/(\d{1,2}[:.]\d{2})\s*(?:-|s\.?d\.?)\s*(\d{1,2}[:.]\d{2})/i);
    if (!timeMatch || !validDays.includes(newDay)) {
      return null;
    }

    let start = timeMatch[1].replace(/\./g, ':');
    let end = timeMatch[2].replace(/\./g, ':');
    start = start.length === 5 ? `${start}:00` : (start.length === 4 ? `0${start}:00` : start);
    end = end.length === 5 ? `${end}:00` : (end.length === 4 ? `0${end}:00` : end);

    return { courseQuery, newDay, startTime: start, endTime: end, newLocation };
  }

  const timeRegex = /\b(\d{1,2}[:.]\d{2})\s*(?:-|s\.?d\.?)\s*(\d{1,2}[:.]\d{2})\b/i;
  const timeMatch = textWithoutCmd.match(timeRegex);
  if (!timeMatch) return null;

  let start = timeMatch[1].replace(/\./g, ':');
  let end = timeMatch[2].replace(/\./g, ':');
  start = start.length === 5 ? `${start}:00` : (start.length === 4 ? `0${start}:00` : start);
  end = end.length === 5 ? `${end}:00` : (end.length === 4 ? `0${end}:00` : end);

  const timeIndex = timeMatch.index;
  const timeEndIndex = timeIndex + timeMatch[0].length;
  const textBeforeTime = textWithoutCmd.slice(0, timeIndex).trim();
  const textAfterTime = textWithoutCmd.slice(timeEndIndex).trim();

  const words = textBeforeTime.split(/\s+/);
  let dayFound = null;
  let dayIdx = -1;

  for (let i = words.length - 1; i >= 0; i--) {
    const w = words[i].toLowerCase();
    if (validDays.includes(w)) {
      dayFound = w;
      dayIdx = i;
      break;
    }
  }

  if (!dayFound) return null;

  const courseQuery = words.slice(0, dayIdx).join(' ').trim();
  const newLocation = textAfterTime;

  if (!courseQuery) return null;

  return {
    courseQuery,
    newDay: dayFound,
    startTime: start,
    endTime: end,
    newLocation
  };
}

function normalizeHm(t) {
  const m = String(t || '').trim().match(/^(\d{1,2})[:.](\d{2})$/);
  if (!m) return null;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function addDurationHm(startHm, origStart, origEnd) {
  const toMin = (str) => {
    const parts = String(str || '').trim().replace('.', ':').split(':').map(Number);
    if (parts.length < 2 || Number.isNaN(parts[0]) || Number.isNaN(parts[1])) return null;
    return parts[0] * 60 + parts[1];
  };
  const sMin = toMin(startHm);
  if (sMin === null) return null;
  const oS = toMin(origStart);
  const oE = toMin(origEnd);
  const duration = (oS !== null && oE !== null && oE > oS) ? (oE - oS) : 90;
  const total = Math.min(23 * 60 + 59, sMin + duration);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export function parseGantiJamInput(textWithoutCmd) {
  const raw = String(textWithoutCmd || '').trim();
  if (!raw) return null;

  const timeMatch = raw.match(/\b(\d{1,2}[:.]\d{2})(?:\s*(?:-|–|—|s\.?d\.?)\s*(\d{1,2}[:.]\d{2}))?\b/i);
  if (!timeMatch || timeMatch.index === undefined) return null;

  const courseQuery = raw.slice(0, timeMatch.index).trim().replace(/[|,\s]+$/, '');
  if (!courseQuery) return null;

  const startTime = normalizeHm(timeMatch[1]);
  const endTime = timeMatch[2] ? normalizeHm(timeMatch[2]) : null;
  if (!startTime || (timeMatch[2] && !endTime)) return null;

  const reason = raw.slice(timeMatch.index + timeMatch[0].length).trim().replace(/^[|,\s-]+/, '');
  return { courseQuery, startTime, endTime, reason };
}

export function formatScheduleCard(s, isTodayView = false) {
  let card = '';
  const isBatal = s.status_override === 'batal';
  const isOnline = s.status_override === 'online';
  const isGantiJam = s.status_override === 'ganti_jam';
  const isPindah = s.status_override === 'pindah';
  const hasTimeOverride = Boolean(s.override_start_time && s.override_end_time);

  if (isBatal) {
    card += `• ❌ ~📖 *${s.course_name}*~ *(DIBATALKAN / KOSONG)*\n`;
    card += `  🕧 ${formatter.formatTime(s.start_time)} s.d ${formatter.formatTime(s.end_time)} WIB\n`;
    if (s.status_note) card += `  📝 Alasan: ${s.status_note}\n`;
    card += `  👩‍🏫 ${s.lecturer}\n`;
  } else if (isOnline) {
    card += `• 💻 📖 *${s.course_name}* *(KULIAH ONLINE${hasTimeOverride ? ' • GANTI JAM' : ''})*\n`;
    if (hasTimeOverride) {
      card += `  🕧 ~${formatter.formatTime(s.start_time)} s.d ${formatter.formatTime(s.end_time)}~ → *${formatter.formatTime(s.override_start_time)} s.d ${formatter.formatTime(s.override_end_time)} WIB*\n`;
    } else {
      card += `  🕧 ${formatter.formatTime(s.start_time)} s.d ${formatter.formatTime(s.end_time)} WIB\n`;
    }
    card += `  🔗 Link: ${s.status_note || 'Via daring'}\n`;
    card += `  👩‍🏫 ${s.lecturer}\n`;
    if (s.temp_note) card += `  📌 *Tugas/Bawaan:* ${s.temp_note}\n`;
  } else if (isGantiJam) {
    const effectiveStart = s.override_start_time || s.start_time;
    const effectiveEnd = s.override_end_time || s.end_time;
    card += `• ⏰ 📖 *${s.course_name}* *(GANTI JAM)*\n`;
    card += `  🕧 ~${formatter.formatTime(s.start_time)} s.d ${formatter.formatTime(s.end_time)}~ → *${formatter.formatTime(effectiveStart)} s.d ${formatter.formatTime(effectiveEnd)} WIB*\n`;
    if (s.note) card += `  📍 ${s.note}\n`;
    if (s.status_note) card += `  📝 Alasan: ${s.status_note}\n`;
    card += `  👩‍🏫 ${s.lecturer}\n`;
    if (s.temp_note) card += `  📌 *Tugas/Bawaan:* ${s.temp_note}\n`;
  } else if (isPindah) {
    const effectiveStart = s.override_start_time || s.start_time;
    const effectiveEnd = s.override_end_time || s.end_time;
    const effectiveLoc = s.override_location || s.note;
    card += `• 🔄 📖 *${s.course_name}* *(PINDAH JADWAL)*\n`;
    if (isTodayView) {
      card += `  🕧 ${formatter.formatTime(effectiveStart)} s.d ${formatter.formatTime(effectiveEnd)} WIB (Kuliah Pengganti)\n`;
      if (effectiveLoc) card += `  📍 ${effectiveLoc}\n`;
    } else {
      card += `  🕧 Jadwal Asli: ${formatter.formatTime(s.start_time)} s.d ${formatter.formatTime(s.end_time)} WIB\n`;
      card += `  ✨ Dipindah ke: *${(s.override_day || '').toUpperCase()}* (${formatter.formatTime(effectiveStart)} - ${formatter.formatTime(effectiveEnd)} WIB) di ${effectiveLoc || '-'}\n`;
    }
    card += `  👩‍🏫 ${s.lecturer}\n`;
    if (s.temp_note) card += `  📌 *Tugas/Bawaan:* ${s.temp_note}\n`;
  } else {
    card += `• 📖 *${s.course_name}*\n`;
    card += `  🕧 ${formatter.formatTime(s.start_time)} s.d ${formatter.formatTime(s.end_time)} WIB\n`;
    if (s.note) card += `  📍 ${s.note}\n`;
    card += `  👩‍🏫 ${s.lecturer}\n`;
    if (s.temp_note) card += `  📌 *Tugas/Bawaan:* ${s.temp_note}\n`;
  }
  return card.trimEnd();
}

async function broadcastAnnouncement(sock, messageInfo, annText, reply) {
  const { isGroup, groupJid } = messageInfo;
  if (isGroup && sock) {
    let mentions = [];
    try {
      const meta = await getCachedGroupMetadata(sock, groupJid);
      if (meta && Array.isArray(meta.participants)) {
        mentions = meta.participants.map(p => p.id);
      }
    } catch (_) { }
    await reply(annText, mentions);
  } else {
    await reply(`✅ Pengumuman status perkuliahan berhasil dibuat!\n\n` + annText);
    const targetGroupJid = await messageService.getSetting('target_group_jid');
    if (targetGroupJid && sock) {
      let mentions = [];
      try {
        const meta = await getCachedGroupMetadata(sock, targetGroupJid);
        if (meta && Array.isArray(meta.participants)) {
          mentions = meta.participants.map(p => p.id);
        }
      } catch (_) { }
      await sock.sendMessage(targetGroupJid, { text: annText, mentions });
    }
  }
}

export async function handleMingguTenangCommand(rawText, args, messageInfo, reply, isAdmin = false, sock = null) {
  let offset = 2;
  if ((args[1] || '').toLowerCase() === 'minggu' && (args[2] || '').toLowerCase() === 'tenang') {
    offset = 3;
  }
  const action = (args[offset] || '').toLowerCase();

  // 1. Help / Panduan jika tanpa argumen
  if (!action || action === 'help') {
    const allSchedules = await jadwalService.getAllSchedules(true);
    let matkulList = '';
    allSchedules.forEach((s, idx) => {
      matkulList += `${idx + 1}. *${s.course_name}* (${s.day_of_week.toUpperCase()} ${formatter.formatTime(s.start_time)})\n`;
    });

    await reply(
      `🗓️ *PANDUAN PENGATURAN MINGGU TENANG (SWEAT WEEK)* 🗓️\n\n` +
      `*Kalender Akademik UNIKOM 2026/2027:*\n` +
      `• *UTS*: 16 – 21 Nov 2026 (Ujian: 23 Nov – 5 Des 2026)\n` +
      `• *UAS*: 25 – 30 Jan 2027 (Ujian: 1 – 13 Feb 2027)\n\n` +
      `*Perintah Admin:*\n` +
      `• \`!bot minggu-tenang uts <matkul1>, <matkul2>\`\n` +
      `  _Aktifkan Minggu Tenang UTS. Matkul yang disebut tetap masuk/pengganti, sisanya libur & reminder dimatikan._\n` +
      `• \`!bot minggu-tenang uts semua-libur\`\n` +
      `  _Seluruh matkul 100% libur selama minggu tenang._\n` +
      `• \`!bot minggu-tenang broadcast\`\n` +
      `  _Siarkan pengumuman Minggu Tenang aktif ke grup kelas._\n` +
      `• \`!bot minggu-tenang status\`\n` +
      `  _Cek status aktif minggu tenang & daftar matkul libur/masuk._\n` +
      `• \`!bot minggu-tenang reset\`\n` +
      `  _Batalkan minggu tenang & kembalikan seluruh jadwal ke normal._\n\n` +
      `*Daftar Mata Kuliah Aktif:*\n${matkulList.trim()}`
    );
    return;
  }

  // 2. Status
  if (action === 'status') {
    const cfg = await jadwalService.getSweatWeekConfig();
    if (!cfg.isActive) {
      await reply(
        `ℹ️ *STATUS MINGGU TENANG: NONAKTIF*\n\n` +
        `Saat ini perkuliahan berjalan normal sesuai jadwal mingguan.\n` +
        `Ketik \`!bot minggu-tenang help\` untuk melihat panduan aktivasi.`
      );
      return;
    }

    const typeUpper = (cfg.type || 'uts').toUpperCase();
    const startStr = formatter.formatDateIndo(new Date(cfg.startDate));
    const endStr = formatter.formatDateIndo(new Date(cfg.endDate));

    let excStr = '';
    if (cfg.exceptions && cfg.exceptions.length > 0) {
      cfg.exceptions.forEach((e, idx) => {
        excStr += `${idx + 1}. *${e}*\n`;
      });
    } else {
      excStr = `_Tidak ada (Seluruh mata kuliah 100% libur)_\n`;
    }

    await reply(
      `📌 *STATUS MINGGU TENANG AKTIF (${typeUpper})* 📌\n\n` +
      `🗓️ *Periode:* ${startStr} s.d ${endStr}\n\n` +
      `✅ *Matkul Tetap Masuk / Pengganti:*\n${excStr}\n` +
      `❌ *Matkul Lainnya:*\n` +
      `_Otomatis diliburkan dan reminder hariannya dimatikan._\n\n` +
      `💡 _Ketik \`!bot minggu-tenang reset\` untuk mengembalikan ke normal lebih awal._`
    );
    return;
  }

  // 3. Reset
  if (action === 'reset' || action === 'batal' || action === 'normal') {
    await jadwalService.resetSweatWeekConfig();
    await reply(
      `✅ *MODE MINGGU TENANG DINONAKTIFKAN*\n\n` +
      `Seluruh jadwal dan sistem pengingat otomatis telah kembali normal.`
    );
    return;
  }

  // 4. Broadcast pengumuman aktif ke grup
  if (action === 'broadcast' || action === 'siar' || action === 'umumkan') {
    const cfg = await jadwalService.getSweatWeekConfig();
    if (!cfg.isActive) {
      await reply('⚠️ *Minggu Tenang belum diaktifkan!*\nAktifkan terlebih dahulu dengan: `!bot minggu-tenang uts <matkul_masuk>` atau via web dashboard.');
      return;
    }

    const typeUpper = (cfg.type || 'uts').toUpperCase();
    const startStr = formatter.formatDateIndo(new Date(cfg.startDate));
    const endStr = formatter.formatDateIndo(new Date(cfg.endDate));
    const exams = await jadwalService.getExamSchedules(cfg.type, true);
    const exceptions = cfg.exceptions || [];

    let annText =
      `📢 *PENGUMUMAN MINGGU TENANG (SWEAT WEEK) SEBELUM ${typeUpper}* 📢\n\n` +
      `Diberitahukan kepada seluruh rekan kelas bahwa perkuliahan memasuki masa Minggu Tenang:\n` +
      `🗓️ *Periode:* ${startStr} s.d ${endStr}\n\n` +
      `📌 *STATUS PERKULIAHAN:*\n\n`;

    if (exceptions.length > 0) {
      annText += `✅ *KULIAH TETAP MASUK / PENGGANTI:*\n`;
      const allSchedules = await jadwalService.getAllSchedules(true);
      exceptions.forEach((exName, idx) => {
        const found = allSchedules.find(s => s.course_name.toLowerCase().includes(exName.toLowerCase()) || exName.toLowerCase().includes(s.course_name.toLowerCase()));
        if (found) {
          const jam = `${formatter.formatTime(found.start_time)} - ${formatter.formatTime(found.end_time)}`;
          annText += `${idx + 1}. *${found.course_name}* (${found.day_of_week.toUpperCase()}, ${jam} WIB | ${found.note || 'Sesuai info'})\n`;
          annText += `   👩‍🏫 Dosen: ${found.lecturer}\n`;
        } else {
          annText += `${idx + 1}. *${exName}*\n`;
        }
      });
      annText += `\n❌ *PERKULIAHAN LAINNYA DILIBURKAN:*\n• Seluruh mata kuliah selain yang tercantum di atas diliburkan untuk persiapan ujian.\n\n`;
    } else {
      annText += `✅ *SELURUH PERKULIAHAN DILIBURKAN:*\n• Seluruh mata kuliah 100% libur untuk persiapan menghadapi ujian.\n\n`;
    }

    if (exams.length > 0) {
      annText += `📋 *JADWAL PELAKSANAAN ${typeUpper}:*\n`;
      exams.forEach((ex, idx) => {
        const dateStr = formatter.formatDateIndo(new Date(ex.exam_date));
        const jam = `${formatter.formatTime(ex.start_time)} s.d ${formatter.formatTime(ex.end_time)}`;
        annText += `${idx + 1}. *${ex.course_name}*\n`;
        annText += `   🗓️ ${dateStr} | 🕧 ${jam} WIB\n`;
        annText += `   📍 Ruang: ${ex.room} | 📝 Sifat: ${ex.exam_format || 'Tatap Muka'}\n`;
        if (ex.notes) annText += `   🎒 Catatan: ${ex.notes}\n`;
      });
      annText += `\n`;
    } else {
      annText += `ℹ️ *Catatan Jadwal Ujian:*\nJadwal resmi pelaksanaan ${typeUpper} akan diumumkan menyusul setelah rilis resmi dari fakultas.\n\n`;
    }

    annText += `🎯 _Manfaatkan waktu minggu tenang ini untuk belajar dan mempersiapkan ${typeUpper} dengan maksimal. Semangat dan sukses selalu!_ 🚀`;

    await broadcastAnnouncement(sock, messageInfo, annText, reply);
    return;
  }

  // 5. Aktivasi UTS atau UAS
  if (action === 'uts' || action === 'uas') {
    const type = action;
    const typeUpper = type.toUpperCase();
    const remainingText = args.slice(offset + 1).join(' ').trim();

    let exceptions = [];
    const isAllLibur = !remainingText || /^(semua[- ]libur|none|kosong|libur|nihil)$/i.test(remainingText);
    if (!isAllLibur) {
      exceptions = remainingText.split(/[,|]/).map(s => s.trim()).filter(Boolean);
    }

    const dates = jadwalService.calculateSweatWeekDates(new Date(), type);
    const startStr = formatter.formatDateIndo(new Date(dates.startDate));
    const endStr = formatter.formatDateIndo(new Date(dates.endDate));

    const exams = await jadwalService.getExamSchedules(type, true);

    let annText =
      `📢 *PENGUMUMAN MINGGU TENANG (SWEAT WEEK) SEBELUM ${typeUpper}* 📢\n\n` +
      `Diberitahukan kepada seluruh rekan kelas bahwa perkuliahan memasuki masa Minggu Tenang:\n` +
      `🗓️ *Periode:* ${startStr} s.d ${endStr}\n\n` +
      `📌 *STATUS PERKULIAHAN:*\n\n`;

    if (exceptions.length > 0) {
      annText += `✅ *KULIAH TETAP MASUK / PENGGANTI:*\n`;
      const allSchedules = await jadwalService.getAllSchedules(true);
      exceptions.forEach((exName, idx) => {
        const found = allSchedules.find(s => s.course_name.toLowerCase().includes(exName.toLowerCase()) || exName.toLowerCase().includes(s.course_name.toLowerCase()));
        if (found) {
          const jam = `${formatter.formatTime(found.start_time)} - ${formatter.formatTime(found.end_time)}`;
          annText += `${idx + 1}. *${found.course_name}* (${found.day_of_week.toUpperCase()}, ${jam} WIB | ${found.note || 'Sesuai info'})\n`;
          annText += `   👩‍🏫 Dosen: ${found.lecturer}\n`;
        } else {
          annText += `${idx + 1}. *${exName}*\n`;
        }
      });
      annText += `\n❌ *PERKULIAHAN LAINNYA DILIBURKAN:*\n• Seluruh mata kuliah selain yang tercantum di atas diliburkan untuk persiapan ujian.\n\n`;
    } else {
      annText += `✅ *SELURUH PERKULIAHAN DILIBURKAN:*\n• Seluruh mata kuliah 100% libur untuk persiapan menghadapi ujian.\n\n`;
    }

    if (exams.length > 0) {
      annText += `📋 *JADWAL PELAKSANAAN ${typeUpper}:*\n`;
      exams.forEach((ex, idx) => {
        const dateStr = formatter.formatDateIndo(new Date(ex.exam_date));
        const jam = `${formatter.formatTime(ex.start_time)} s.d ${formatter.formatTime(ex.end_time)}`;
        annText += `${idx + 1}. *${ex.course_name}*\n`;
        annText += `   🗓️ ${dateStr} | 🕧 ${jam} WIB\n`;
        annText += `   📍 Ruang: ${ex.room} | 📝 Sifat: ${ex.exam_format || 'Tatap Muka'}\n`;
        if (ex.notes) annText += `   🎒 Catatan: ${ex.notes}\n`;
      });
      annText += `\n`;
    } else {
      annText += `ℹ️ *Catatan Jadwal Ujian:*\nJadwal resmi pelaksanaan ${typeUpper} akan diumumkan menyusul setelah rilis resmi dari fakultas.\n\n`;
    }

    annText += `🎯 _Manfaatkan waktu minggu tenang ini untuk belajar dan mempersiapkan ${typeUpper} dengan maksimal. Semangat dan sukses selalu!_ 🚀`;

    // Cek apakah Minggu Tenang sudah diatur sebelumnya
    const currentConfig = await jadwalService.getSweatWeekConfig();
    const hasExisting = currentConfig && currentConfig.isActive;
    const isForce = /\b(?:--force|-f)\b/i.test(rawText);

    if (hasExisting && !isForce) {
      const curStart = formatter.formatDateIndo(new Date(currentConfig.startDate));
      const curEnd = formatter.formatDateIndo(new Date(currentConfig.endDate));
      const curExceptions = (currentConfig.exceptions && currentConfig.exceptions.length > 0)
        ? currentConfig.exceptions.join(', ')
        : 'Tidak ada (100% Libur)';

      const previewText =
        `• *Tipe*    : ${(currentConfig.type || 'uts').toUpperCase()}\n` +
        `• *Periode* : ${curStart} s.d ${curEnd}\n` +
        `• *Masuk*   : ${curExceptions}`;

      const { fromJid, senderNumber } = messageInfo;
      const sessionKey = `${fromJid}_${senderNumber}`;
      pendingAmbiguousSessions.set(sessionKey, {
        type: 'sweat_week_override',
        newConfig: {
          type,
          startDate: dates.startDate,
          endDate: dates.endDate,
          exceptions
        },
        annText,
        createdAt: Date.now()
      });

      await reply(
        `⚠️ *Minggu Tenang sudah diatur sebelumnya:*\n\n` +
        `${previewText}\n\n` +
        `Anda ingin menggantinya atau tetap menggunakan yang lama?\n\n` +
        `👉 Ketik *1* jika ingin yang baru\n` +
        `👉 Ketik *2* jika tetap yang lama (batal)\n\n` +
        `_Reply / balas pesan ini dengan angka pilihan Anda (1 atau 2)._`
      );
      return;
    }

    await jadwalService.setSweatWeekConfig({
      type,
      startDate: dates.startDate,
      endDate: dates.endDate,
      exceptions
    });

    await broadcastAnnouncement(sock, messageInfo, annText, reply);
    return;
  }

  await reply('❌ Perintah tidak dikenal. Ketik `!bot minggu-tenang help` untuk panduan.');
}

export async function handleUjianCommand(rawText, args, messageInfo, reply, isAdmin = false, sock = null) {
  const action = (args[2] || '').toLowerCase();

  // 1. List jadwal ujian jika tanpa aksi atau '!bot ujian list'
  if (!action || action === 'list') {
    const filterType = (args[3] || '').toLowerCase();
    const typeParam = ['uts', 'uas'].includes(filterType) ? filterType : null;
    const exams = await jadwalService.getExamSchedules(typeParam, true);

    if (exams.length === 0) {
      await reply(
        `ℹ️ *BELUM ADA JADWAL UJIAN TERDAFTAR*\n\n` +
        `Saat ini belum ada jadwal UTS/UAS yang diinput ke dalam sistem.\n\n` +
        `*Cara Tambah Jadwal Ujian (Admin):*\n` +
        `\`!bot ujian tambah <uts/uas> <YYYY-MM-DD> <HH:mm>-<HH:mm> <matkul> | <ruang> | <sifat/catatan>\`\n\n` +
        `*Contoh:*\n` +
        `\`!bot ujian tambah uts 2026-11-23 08:00-10:00 Kalkulus | R. 401 | Buka buku, bawa kalkulator\``
      );
      return;
    }

    let out = `📋 *DAFTAR JADWAL UJIAN (UTS / UAS)* 📋\n\n`;
    exams.forEach((ex, idx) => {
      const typeBadge = (ex.exam_type || 'uts').toUpperCase();
      const dateStr = formatter.formatDateIndo(new Date(ex.exam_date));
      const jam = `${formatter.formatTime(ex.start_time)} s.d ${formatter.formatTime(ex.end_time)}`;
      out += `[ID: ${ex.id}] *${ex.course_name}* (${typeBadge})\n`;
      out += `🗓️ Tanggal : *${dateStr}*\n`;
      out += `🕧 Waktu   : ${jam} WIB\n`;
      out += `📍 Ruang   : ${ex.room}\n`;
      out += `📝 Sifat   : ${ex.exam_format || 'Tatap Muka'}\n`;
      if (ex.notes) out += `🎒 Catatan : ${ex.notes}\n`;
      out += `\n`;
    });

    out += `💡 _Ketik \`!bot ujian broadcast\` untuk menyiarkan jadwal ini ke grup._`;
    await reply(out.trim());
    return;
  }

  // 2. Broadcast Jadwal Ujian Lengkap ke Grup
  if (action === 'broadcast' || action === 'siar' || action === 'umumkan') {
    const filterType = (args[3] || '').toLowerCase();
    const typeParam = ['uts', 'uas'].includes(filterType) ? filterType : null;
    const exams = await jadwalService.getExamSchedules(typeParam, true);

    if (exams.length === 0) {
      await reply('❌ Tidak ada jadwal ujian aktif untuk disiarkan. Tambahkan jadwal terlebih dahulu.');
      return;
    }

    const typeTitle = typeParam ? typeParam.toUpperCase() : 'UTS / UAS';
    let ann =
      `📢 *PENGUMUMAN JADWAL RESMI ${typeTitle}* 📢\n\n` +
      `Diberitahukan kepada seluruh rekan kelas, berikut adalah jadwal pelaksanaan ujian:\n\n`;

    exams.forEach((ex, idx) => {
      const dateStr = formatter.formatDateIndo(new Date(ex.exam_date));
      const jam = `${formatter.formatTime(ex.start_time)} s.d ${formatter.formatTime(ex.end_time)}`;
      ann += `${idx + 1}. *${ex.course_name}* [${(ex.exam_type || 'uts').toUpperCase()}]\n`;
      ann += `   🗓️ *${dateStr}*\n`;
      ann += `   🕧 Waktu : ${jam} WIB\n`;
      ann += `   📍 Ruang : *${ex.room}*\n`;
      ann += `   📝 Sifat : ${ex.exam_format || 'Tatap Muka'}\n`;
      if (ex.notes) ann += `   🎒 Catatan: ${ex.notes}\n`;
      ann += `\n`;
    });

    ann +=
      `⚠️ *TATA TERTIB & PERSIAPAN:*\n` +
      `1. Wajib membawa Kartu Peserta Ujian (KPU) dan KTM.\n` +
      `2. Berpakaian rapi dan hadir minimal 15 menit sebelum ujian dimulai.\n` +
      `3. Bot akan mengirimkan pengingat H-1 (Pukul 20:00 WIB) dan 3 jam sebelum jadwal ujian.\n\n` +
      `_Selamat menempuh ujian, junjung tinggi kejujuran dan semoga sukses!_ 🌟`;

    await broadcastAnnouncement(sock, messageInfo, ann, reply);
    return;
  }

  // 3. Tambah Jadwal Ujian (Mendukung 1 baris maupun banyak baris / multi-line)
  if (action === 'tambah' || action === 'add') {
    const parsedExams = parseExamLines(rawText);

    if (parsedExams.length === 0) {
      await reply(
        `❌ Format penambahan jadwal ujian tidak valid!\n\n` +
        `*Format Satuan:*\n` +
        `\`!bot ujian tambah <uts/uas> <YYYY-MM-DD> <HH:mm>-<HH:mm> <matkul> | <ruang> | <catatan>\`\n\n` +
        `*Contoh Satuan:*\n` +
        `\`!bot ujian tambah uts 2026-11-23 08:00-10:00 Kalkulus | R. 401 | Buka buku, bawa kalkulator\`\n\n` +
        `💡 *Mendukung Input Sekaligus (Multi-baris):*\n` +
        `Anda dapat menyalin banyak baris sekaligus dalam 1 pesan WhatsApp!`
      );
      return;
    }

    // Jika lebih dari 1 baris (input massal / bulk add)
    if (parsedExams.length > 1) {
      const addedList = [];
      for (const item of parsedExams) {
        const newId = await jadwalService.addExamSchedule(item);
        addedList.push({ ...item, id: newId });
      }

      let resMsg = `✅ *${addedList.length} JADWAL UJIAN BERHASIL DITAMBAHKAN!*\n\n`;
      addedList.forEach((ex, idx) => {
        const dateStr = formatter.formatDateIndo(new Date(ex.exam_date));
        const jam = `${formatter.formatTime(ex.start_time)} s.d ${formatter.formatTime(ex.end_time)}`;
        resMsg += `${idx + 1}. *${ex.course_name}* (${ex.exam_type.toUpperCase()})\n`;
        resMsg += `   🗓️ ${dateStr} | 🕧 ${jam} WIB\n`;
        resMsg += `   📍 Ruang: ${ex.room}${ex.notes ? ` | 🎒 ${ex.notes}` : ''}\n\n`;
      });
      resMsg += `💡 _Pengingat otomatis H-1 malam (20:00 WIB) & 3 jam sebelum ujian akan aktif otomatis!_`;

      await reply(resMsg.trim());
      return;
    }

    // Jika 1 baris
    const single = parsedExams[0];
    const newId = await jadwalService.addExamSchedule(single);
    const dateStr = formatter.formatDateIndo(new Date(single.exam_date));
    await reply(
      `✅ *JADWAL UJIAN BERHASIL DITAMBAHKAN!*\n\n` +
      `[ID: ${newId}] *${single.course_name}* (${single.exam_type.toUpperCase()})\n` +
      `🗓️ Tanggal : *${dateStr}*\n` +
      `🕧 Waktu   : ${formatter.formatTime(single.start_time)} s.d ${formatter.formatTime(single.end_time)} WIB\n` +
      `📍 Ruang   : ${single.room}\n` +
      (single.notes ? `🎒 Catatan : ${single.notes}\n` : '') +
      `\n💡 _Pengingat otomatis H-1 malam & 3 jam sebelum ujian akan dikirim ke grup._`
    );
    return;
  }

  // 4. Hapus Jadwal Ujian
  if (action === 'hapus' || action === 'del' || action === 'delete') {
    const targetId = parseInt(args[3], 10);
    if (!targetId) {
      await reply('❌ Masukkan ID jadwal ujian yang ingin dihapus.\nContoh: `!bot ujian hapus 1`\nKetik `!bot ujian` untuk melihat daftar ID.');
      return;
    }

    const ex = await jadwalService.getExamById(targetId);
    if (!ex) {
      await reply(`❌ Jadwal ujian dengan ID ${targetId} tidak ditemukan.`);
      return;
    }

    await jadwalService.deleteExamSchedule(targetId);
    await reply(`✅ Jadwal ujian *${ex.course_name}* [ID: ${targetId}] berhasil dihapus.`);
    return;
  }

  await reply('❌ Perintah tidak dikenal. Pilihan:\n`!bot ujian`\n`!bot ujian broadcast`\n`!bot ujian tambah ...`\n`!bot ujian hapus <id>`');
}

export async function handleKuliahCommand(rawText, args, messageInfo, reply, isAdmin = false, sock = null) {
  const action = (args[2] || '').toLowerCase();

  // 1. Status overview jika tanpa aksi atau 'list' / 'status'
  if (!action || action === 'list' || action === 'status') {
    const allSchedules = await jadwalService.getAllSchedules(true);
    const overrides = allSchedules.filter(s => s.status_override && s.status_override !== 'normal');

    if (overrides.length === 0) {
      await reply(
        `🎓 *STATUS PERKULIAHAN KELAS* 🎓\n\n` +
        `✅ Seluruh perkuliahan saat ini berjalan *NORMAL (REGULER)* sesuai jadwal mingguan.\n\n` +
        `*Panduan Pengaturan Status (Khusus Pertemuan Terdekat):*\n` +
        `• Kelas Kosong/Batal: \`!bot kuliah batal <matkul> [alasan]\`\n` +
        `• Kuliah Online: \`!bot kuliah online <matkul> <link/info>\`\n` +
        `• Ganti Jam: \`!bot kuliah gantijam <matkul> <mulai>-<selesai> [alasan]\` (atau \`!bot gantijam ...\`)\n` +
        `• Pindah Jadwal: \`!bot kuliah pindah <matkul> <hari> <jam> [ruang]\`\n` +
        `• Kembalikan Normal: \`!bot kuliah normal <matkul>\``
      );
      return;
    }

    let out = `🎓 *STATUS KHUSUS PERKULIAHAN AKTIF* 🎓\n\n`;
    overrides.forEach((s, idx) => {
      let badge = '';
      if (s.status_override === 'batal') badge = '❌ DIBATALKAN / KOSONG';
      else if (s.status_override === 'online') badge = (s.override_start_time && s.override_end_time) ? '💻 KULIAH ONLINE (GANTI JAM)' : '💻 KULIAH ONLINE (DARING)';
      else if (s.status_override === 'ganti_jam') badge = '⏰ GANTI JAM (1x PAKAI)';
      else if (s.status_override === 'pindah') badge = '🔄 PINDAH JADWAL (PENGGANTI)';

      out += `${idx + 1}. 📖 *${s.course_name}* (${s.lecturer})\n`;
      out += `   🏷️ Status: *${badge}*\n`;
      out += `   🗓️ Jadwal Asli: ${s.day_of_week.toUpperCase()} (${formatter.formatTime(s.start_time)} - ${formatter.formatTime(s.end_time)} WIB)\n`;
      if (s.status_override === 'pindah') {
        out += `   ✨ Jadwal Baru: *${(s.override_day || '').toUpperCase()}* (${formatter.formatTime(s.override_start_time || s.start_time)} - ${formatter.formatTime(s.override_end_time || s.end_time)} WIB)\n`;
        out += `   📍 Lokasi Baru: ${s.override_location || '-'}\n`;
      } else if (s.status_override === 'ganti_jam') {
        out += `   ⏰ Jam Baru: ~${formatter.formatTime(s.start_time)} - ${formatter.formatTime(s.end_time)}~ → *${formatter.formatTime(s.override_start_time)} - ${formatter.formatTime(s.override_end_time)} WIB*\n`;
        if (s.status_note) out += `   📝 Keterangan: ${s.status_note}\n`;
      } else if (s.status_override === 'online' && s.override_start_time && s.override_end_time) {
        out += `   ⏰ Jam Baru: ~${formatter.formatTime(s.start_time)} - ${formatter.formatTime(s.end_time)}~ → *${formatter.formatTime(s.override_start_time)} - ${formatter.formatTime(s.override_end_time)} WIB*\n`;
        out += `   📝 Keterangan: ${s.status_note || '-'}\n`;
      } else {
        out += `   📝 Keterangan: ${s.status_note || '-'}\n`;
      }
      out += `\n`;
    });

    out += `💡 _Status di atas hanya berlaku 1x dan akan otomatis normal kembali setelah jam kuliah selesai._`;
    await reply(out.trim());
    return;
  }

  // 2. Pembatalan Kelas (Kelas Kosong)
  if (action === 'batal' || action === 'cancel' || action === 'kosong') {
    const textAfter = rawText.replace(/^!bot\s+(?:jadwal\s+|kuliah\s+)(?:batal|cancel|kosong)\s*/i, '').trim();
    if (!textAfter) {
      await reply(
        `❌ Masukkan nama mata kuliah yang dibatalkan / kosong.\n\n` +
        `*Format:* \`!bot kuliah batal <matkul> [alasan]\`\n` +
        `*Contoh:* \`!bot kuliah batal kalkulus dosen berhalangan hadir\``
      );
      return;
    }

    let courseQuery = '';
    let reason = '';
    if (textAfter.includes('|')) {
      const parts = textAfter.split('|');
      courseQuery = parts[0].trim();
      reason = parts.slice(1).join('|').trim();
    } else {
      const allSchedules = await jadwalService.getAllSchedules();
      const sorted = [...allSchedules].sort((a, b) => b.course_name.length - a.course_name.length);
      let matched = null;
      for (const s of sorted) {
        if (textAfter.toLowerCase().startsWith(s.course_name.toLowerCase())) {
          matched = s;
          courseQuery = s.id;
          reason = textAfter.slice(s.course_name.length).trim();
          break;
        }
      }
      if (!matched) {
        const words = textAfter.split(/\s+/);
        courseQuery = words[0];
        reason = words.slice(1).join(' ').trim();
      }
    }

    const schedule = await jadwalService.findScheduleByQuery(String(courseQuery));
    if (!schedule) {
      await reply(`❌ Jadwal mata kuliah "${courseQuery}" tidak ditemukan.\nKetik \`!bot jadwal\` untuk melihat daftar jadwal.`);
      return;
    }

    const res = await jadwalService.setClassCancelled(schedule.id, reason);
    const meetingDateStr = res.override_date
      ? formatter.formatDateIndo(new Date(res.override_date))
      : schedule.day_of_week.toUpperCase();

    const annText =
      `📢 *PENGUMUMAN: KELAS KOSONG / DIBATALKAN* 📢\n\n` +
      `Diberitahukan kepada seluruh rekan kelas bahwa perkuliahan berikut ditiadakan untuk pertemuan terdekat:\n\n` +
      `📖 *Mata Kuliah* : *${schedule.course_name}*\n` +
      `👩‍🏫 *Dosen*       : ${schedule.lecturer}\n` +
      `🗓️ *Pertemuan*   : *${schedule.day_of_week.toUpperCase()}* (${meetingDateStr})\n` +
      `🕧 *Waktu*       : ${formatter.formatTime(schedule.start_time)} s.d ${formatter.formatTime(schedule.end_time)} WIB\n` +
      `❌ *Status*      : *DIBATALKAN / KOSONG*\n` +
      `📝 *Keterangan*  : ${res.status_note}\n\n` +
      `_Pengingat otomatis untuk pertemuan ini dinonaktifkan. Jadwal akan otomatis kembali normal setelah jam perkuliahan selesai._ 🚀`;

    await broadcastAnnouncement(sock, messageInfo, annText, reply);
    return;
  }

  // 3. Kuliah Online (Daring)
  if (action === 'online' || action === 'daring' || action === 'zoom') {
    const textAfter = rawText.replace(/^!bot\s+(?:jadwal\s+|kuliah\s+)(?:online|daring|zoom)\s*/i, '').trim();
    if (!textAfter) {
      await reply(
        `❌ Masukkan nama mata kuliah dan link/media online.\n\n` +
        `*Format:* \`!bot kuliah online <matkul> <link/info>\`\n` +
        `*Contoh:* \`!bot kuliah online kalkulus https://zoom.us/j/123456\`\n` +
        `*Atau:* \`!bot kuliah online logika komputasi | via Google Meet link menyusul\``
      );
      return;
    }

    let courseQuery = '';
    let linkInfo = '';
    if (textAfter.includes('|')) {
      const parts = textAfter.split('|');
      courseQuery = parts[0].trim();
      linkInfo = parts.slice(1).join('|').trim();
    } else {
      const allSchedules = await jadwalService.getAllSchedules();
      const sorted = [...allSchedules].sort((a, b) => b.course_name.length - a.course_name.length);
      let matched = null;
      for (const s of sorted) {
        if (textAfter.toLowerCase().startsWith(s.course_name.toLowerCase())) {
          matched = s;
          courseQuery = s.id;
          linkInfo = textAfter.slice(s.course_name.length).trim();
          break;
        }
      }
      if (!matched) {
        const words = textAfter.split(/\s+/);
        courseQuery = words[0];
        linkInfo = words.slice(1).join(' ').trim();
      }
    }

    const schedule = await jadwalService.findScheduleByQuery(String(courseQuery));
    if (!schedule) {
      await reply(`❌ Jadwal mata kuliah "${courseQuery}" tidak ditemukan.\nKetik \`!bot jadwal\` untuk melihat daftar jadwal.`);
      return;
    }

    const res = await jadwalService.setClassOnline(schedule.id, linkInfo);
    const meetingDateStr = res.override_date
      ? formatter.formatDateIndo(new Date(res.override_date))
      : schedule.day_of_week.toUpperCase();

    const annText =
      `📢 *PENGUMUMAN: KULIAH ONLINE (DARING)* 💻\n\n` +
      `Diberitahukan bahwa perkuliahan berikut dialihkan menjadi *ONLINE* untuk pertemuan terdekat:\n\n` +
      `📖 *Mata Kuliah* : *${schedule.course_name}*\n` +
      `👩‍🏫 *Dosen*       : ${schedule.lecturer}\n` +
      `🗓️ *Pertemuan*   : *${schedule.day_of_week.toUpperCase()}* (${meetingDateStr})\n` +
      `🕧 *Waktu*       : ${formatter.formatTime(schedule.start_time)} s.d ${formatter.formatTime(schedule.end_time)} WIB\n` +
      `💻 *Media/Link*  : ${res.status_note}\n\n` +
      `_Pengingat otomatis H-5 & H-0 akan disesuaikan dengan info online. Status otomatis normal kembali setelah jam perkuliahan selesai._ 🚀`;

    await broadcastAnnouncement(sock, messageInfo, annText, reply);
    return;
  }

  // 3b. Ganti Jam (1x Pakai, hari & ruang tetap)
  if (action === 'gantijam' || action === 'ganti-jam' || action === 'ubahjam' || action === 'jam') {
    const textAfter = rawText.replace(/^!bot\s+(?:(?:jadwal|kuliah)\s+)?(?:gantijam|ganti-jam|ubahjam|jam)\s*/i, '').trim();
    const parsed = parseGantiJamInput(textAfter);

    if (!parsed) {
      await reply(
        `❌ Format ganti jam tidak valid!\n\n` +
        `*Format:* \`!bot kuliah gantijam <matkul> <mulai>-<selesai> [alasan]\`\n` +
        `*Alias:* \`!bot gantijam <matkul> <mulai>-<selesai> [alasan]\`\n\n` +
        `*Contoh:*\n` +
        `• \`!bot gantijam kalkulus 10:00-12:00\`\n` +
        `• \`!bot gantijam kalkulus 10:00 dosen rapat\` _(jam selesai otomatis ikut durasi asli)_`
      );
      return;
    }

    const schedule = await jadwalService.findScheduleByQuery(String(parsed.courseQuery));
    if (!schedule) {
      await reply(`❌ Jadwal mata kuliah "${parsed.courseQuery}" tidak ditemukan.\nKetik \`!bot jadwal\` untuk melihat daftar jadwal.`);
      return;
    }

    const finalEndTime = parsed.endTime || addDurationHm(parsed.startTime, schedule.start_time, schedule.end_time);
    let res;
    try {
      res = await jadwalService.setClassTimeChanged(schedule.id, {
        startTime: parsed.startTime,
        endTime: finalEndTime,
        reason: parsed.reason
      });
    } catch (err) {
      await reply(`❌ ${err.message}`);
      return;
    }

    const meetingDateStr = res.override_date
      ? formatter.formatDateIndo(new Date(res.override_date))
      : schedule.day_of_week.toUpperCase();

    const annText =
      `📢 *PENGUMUMAN: PERUBAHAN JAM KULIAH* ⏰\n\n` +
      `Diberitahukan kepada seluruh rekan kelas bahwa jam perkuliahan berikut diubah untuk pertemuan terdekat:\n\n` +
      `📖 *Mata Kuliah* : *${schedule.course_name}*\n` +
      `👩‍🏫 *Dosen*       : ${schedule.lecturer}\n` +
      `🗓️ *Pertemuan*   : *${schedule.day_of_week.toUpperCase()}* (${meetingDateStr})\n` +
      `🕧 *Waktu*       : ~${formatter.formatTime(schedule.start_time)} s.d ${formatter.formatTime(schedule.end_time)}~ → *${formatter.formatTime(res.override_start_time)} s.d ${formatter.formatTime(res.override_end_time)} WIB*\n` +
      `📍 *Ruangan*     : ${schedule.note || 'Sesuai jadwal'}\n` +
      (res.status_note ? `📝 *Keterangan*  : ${res.status_note}\n` : '') +
      `\n_Pengingat otomatis H-3 Jam & H-0 akan disesuaikan dengan jam baru. Status otomatis normal kembali setelah kuliah selesai._ 🚀`;

    await broadcastAnnouncement(sock, messageInfo, annText, reply);
    return;
  }

  // 4. Pindah Jadwal (Kuliah Pengganti)
  if (action === 'pindah' || action === 'ganti' || action === 'reschedule') {
    const textAfter = rawText.replace(/^!bot\s+(?:jadwal\s+|kuliah\s+)(?:pindah|ganti|reschedule)\s*/i, '').trim();
    const parsed = parsePindahInput(textAfter);

    if (!parsed) {
      await reply(
        `❌ Format pindah jadwal tidak valid!\n\n` +
        `*Format Pipa:* \`!bot kuliah pindah <matkul> | <hari> | <jam> | [ruang]\`\n` +
        `*Contoh:* \`!bot kuliah pindah kalkulus | kamis | 09:00-11:00 | R5305\`\n\n` +
        `*Format Alami:* \`!bot kuliah pindah <matkul> <hari> <jam> [ruang]\`\n` +
        `*Contoh:* \`!bot kuliah pindah kalkulus kamis 09:00-11:00 R5305\``
      );
      return;
    }

    const schedule = await jadwalService.findScheduleByQuery(String(parsed.courseQuery));
    if (!schedule) {
      await reply(`❌ Jadwal mata kuliah "${parsed.courseQuery}" tidak ditemukan.\nKetik \`!bot jadwal\` untuk melihat daftar jadwal.`);
      return;
    }

    const res = await jadwalService.setClassRescheduled(schedule.id, parsed);
    const meetingDateStr = res.override_date
      ? formatter.formatDateIndo(new Date(res.override_date))
      : parsed.newDay.toUpperCase();

    const annText =
      `📢 *PENGUMUMAN: PERUBAHAN JADWAL KULIAH (PENGGANTI)* 🔄\n\n` +
      `Diberitahukan kepada seluruh rekan kelas bahwa perkuliahan:\n` +
      `📖 *Mata Kuliah*      : *${schedule.course_name}*\n` +
      `👩‍🏫 *Dosen*            : ${schedule.lecturer}\n` +
      `🗓️ *Jadwal Semula*     : ${schedule.day_of_week.toUpperCase()} (${formatter.formatTime(schedule.start_time)} - ${formatter.formatTime(schedule.end_time)} WIB)\n\n` +
      `✨ *DIALIHKAN KE JADWAL PENGGANTI:* ✨\n` +
      `🗓️ *Hari/Tanggal*      : *${parsed.newDay.toUpperCase()}* (${meetingDateStr})\n` +
      `🕧 *Waktu*             : *${formatter.formatTime(parsed.startTime)} s.d ${formatter.formatTime(parsed.endTime)} WIB*\n` +
      `📍 *Ruangan/Lokasi*    : *${parsed.newLocation || schedule.note || 'Sesuai info dosen'}*\n\n` +
      `_Pengingat otomatis pada jadwal semula dinonaktifkan dan dialihkan ke jadwal pengganti. Status akan otomatis normal kembali setelah kuliah selesai._ 🚀`;

    await broadcastAnnouncement(sock, messageInfo, annText, reply);
    return;
  }

  // 5. Kembalikan ke Normal
  if (action === 'normal' || action === 'reset') {
    const textAfter = rawText.replace(/^!bot\s+(?:jadwal\s+|kuliah\s+)(?:normal|reset)\s*/i, '').trim();
    if (!textAfter) {
      await reply('❌ Masukkan nama mata kuliah yang ingin dikembalikan ke status normal.\nContoh: `!bot kuliah normal kalkulus`');
      return;
    }

    const schedule = await jadwalService.findScheduleByQuery(textAfter);
    if (!schedule) {
      await reply(`❌ Jadwal mata kuliah "${textAfter}" tidak ditemukan.`);
      return;
    }

    await jadwalService.resetClassStatus(schedule.id);
    await reply(`✅ Status perkuliahan *${schedule.course_name}* (${schedule.day_of_week.toUpperCase()}) telah dikembalikan ke *NORMAL (REGULER)*.`);
    return;
  }

  await reply(
    `❌ Perintah kuliah tidak dikenali.\n\nPilihan:\n` +
    `• \`!bot kuliah\` : Cek status khusus kuliah aktif\n` +
    `• \`!bot kuliah batal <matkul> [alasan]\`\n` +
    `• \`!bot kuliah online <matkul> <link/info>\`\n` +
    `• \`!bot kuliah gantijam <matkul> <mulai>-<selesai> [alasan]\` (alias: \`!bot gantijam\`)\n` +
    `• \`!bot kuliah pindah <matkul> <hari> <jam> [ruang]\`\n` +
    `• \`!bot kuliah normal <matkul>\``
  );
}

export async function runNotificationTest(sock, messageInfo, reply) {
  const { isGroup, groupJid } = messageInfo;
  const targetGroupJid = await messageService.getSetting('target_group_jid', '');
  const testGroupJid = await messageService.getSetting('test_group_jid', '');

  // 1. Ambil config Minggu Tenang & Jadwal
  const sweatWeek = await jadwalService.getSweatWeekConfig();
  const allSchedules = await jadwalService.getAllSchedules(true);
  const todaySchedules = await jadwalService.getTodaySchedules();
  const exams = await jadwalService.getExamSchedules(sweatWeek.type || 'uts', true);

  // Cari matkul contoh untuk simulasi H-3 jam
  let sampleSchedule = null;
  if (sweatWeek.isActive && sweatWeek.exceptions && sweatWeek.exceptions.length > 0) {
    sampleSchedule = allSchedules.find(s => {
      return sweatWeek.exceptions.some(ex => s.course_name.toLowerCase().includes(ex.toLowerCase()) || ex.toLowerCase().includes(s.course_name.toLowerCase()));
    });
  }
  if (!sampleSchedule) {
    sampleSchedule = todaySchedules[0] || allSchedules[0] || {
      course_name: 'Algoritma dan Pemrograman',
      lecturer: 'Dosen Pembimbing, M.Kom',
      start_time: '08:00:00',
      end_time: '10:30:00',
      note: 'Lab Komputer 3',
      day_of_week: 'selasa'
    };
  }

  // 2. Susun pesan ringkasan uji coba notifikasi
  let testReport =
    `🧪 *[UJI COBA & DIAGNOSTIK NOTIFIKASI BOT]*\n\n` +
    `📍 *Konfigurasi Grup:*\n` +
    `• Grup Saat Ini : \`${groupJid || 'Chat Pribadi'}\`\n` +
    `• Grup Utama    : \`${targetGroupJid || 'Belum diatur (!bot setgroup)'}\`\n` +
    `• Grup Testing  : \`${testGroupJid || 'Belum diatur (!bot settestgroup)'}\`\n\n` +
    `⚡ *Status Mode Akademik:*\n` +
    `• Minggu Tenang : *${sweatWeek.isActive ? 'AKTIF (' + (sweatWeek.type || 'uts').toUpperCase() + ')' : 'NONAKTIF (Normal)'}*\n`;

  if (sweatWeek.isActive) {
    const startStr = formatter.formatDateIndo(new Date(sweatWeek.startDate));
    const endStr = formatter.formatDateIndo(new Date(sweatWeek.endDate));
    testReport += `• Rentang       : ${startStr} s.d ${endStr}\n`;
    testReport += `• Kuliah Masuk  : ${sweatWeek.exceptions.length > 0 ? sweatWeek.exceptions.join(', ') : 'Semua Libur'}\n`;
    testReport += `• Kuliah Libur  : Seluruh matkul lainnya libur (reminder harian & H-3 jam dinonaktifkan)\n`;
  }

  testReport += `• Jadwal Ujian  : *${exams.length} matkul terdaftar*\n\n`;

  // Simulasi 1: Pengingat Harian (Jam 00:00 WIB)
  testReport += `━━━━━━━━━━━━━━━━━━━━━━━\n`;
  testReport += `1️⃣ *SIMULASI PENGINGAT HARIAN (JAM 00:00 WIB)*\n`;
  testReport += `━━━━━━━━━━━━━━━━━━━━━━━\n`;

  if (sweatWeek.isActive) {
    const activeToday = todaySchedules.filter(s => {
      return (sweatWeek.exceptions || []).some(ex => s.course_name.toLowerCase().includes(ex.toLowerCase()) || ex.toLowerCase().includes(s.course_name.toLowerCase()));
    });
    if (activeToday.length > 0) {
      const template = await messageService.getTemplate('reminder_daily') || {
        content: '📚 *JADWAL KULIAH HARI INI ({hari})* 📚\n\nBerikut adalah jadwal perkuliahan hari ini:\n\n{daftar_jadwal}\n\nSemangat kuliahnya rekan-rekan! 🚀'
      };
      testReport += messageService.buildDailyScheduleMessage(template.content, activeToday, formatter.getIndonesianDayName(new Date()).toLowerCase()) + `\n\n`;
    } else {
      testReport += `📚 *PENGINGAT HARIAN HARI INI:*\n_Seluruh perkuliahan hari ini LIBUR karena masa Minggu Tenang ${(sweatWeek.type || 'uts').toUpperCase()}._\n_(Bot tidak mengirim pesan harian jika semua matkul libur)_\n\n`;
    }
  } else {
    if (todaySchedules.length > 0) {
      const template = await messageService.getTemplate('reminder_daily') || {
        content: '📚 *JADWAL KULIAH HARI INI ({hari})* 📚\n\nBerikut adalah jadwal perkuliahan hari ini:\n\n{daftar_jadwal}\n\nSemangat kuliahnya rekan-rekan! 🚀'
      };
      testReport += messageService.buildDailyScheduleMessage(template.content, todaySchedules, formatter.getIndonesianDayName(new Date()).toLowerCase()) + `\n\n`;
    } else {
      testReport += `📚 *PENGINGAT HARIAN:*\n_Tidak ada jadwal perkuliahan hari ini (Libur reguler)._\n\n`;
    }
  }

  // Simulasi 2: Pengingat H-3 Jam Sebelum Kuliah
  testReport += `━━━━━━━━━━━━━━━━━━━━━━━\n`;
  testReport += `2️⃣ *SIMULASI PENGINGAT H-3 JAM SEBELUM KULIAH*\n`;
  testReport += `━━━━━━━━━━━━━━━━━━━━━━━\n`;

  const template3h = await messageService.getTemplate('reminder_3_hours') || {
    content: '━━━━━━━━━━━━━━━\n📢 *PENGINGAT KULIAH (3 JAM LAGI)*\n━━━━━━━━━━━━━━━\n📖 *{matkul}*\n🕧 Waktu: {jam} WIB\n📍 Ruang: {lokasi}\n👩‍🏫 Dosen: {dosen}\n{tugas}\n━━━━━━━━━━━━━━━\nHarap persiapkan materi dan perlengkapan kelas! 🚀'
  };

  let sim3h = messageService.buildReminderMessage(template3h.content, sampleSchedule);
  const isSampleSweatException = sweatWeek.isActive && (sweatWeek.exceptions || []).some(ex => sampleSchedule.course_name.toLowerCase().includes(ex.toLowerCase()) || ex.toLowerCase().includes(sampleSchedule.course_name.toLowerCase()));
  if (isSampleSweatException) {
    sim3h = `⚠️ *[KULIAH PENGGANTI DI MINGGU TENANG]*\n\n` + sim3h;
  }
  testReport += sim3h + `\n\n`;

  // Simulasi 3: Pengingat Ujian
  testReport += `━━━━━━━━━━━━━━━━━━━━━━━\n`;
  testReport += `3️⃣ *SIMULASI PENGINGAT JADWAL UJIAN*\n`;
  testReport += `━━━━━━━━━━━━━━━━━━━━━━━\n`;

  if (exams.length > 0) {
    const exSample = exams[0];
    const dateStr = formatter.formatDateIndo(new Date(exSample.exam_date));
    const jam = `${formatter.formatTime(exSample.start_time)} s.d ${formatter.formatTime(exSample.end_time)}`;
    const noteStr = exSample.notes ? `\n🎒 *Catatan/Bawaan:* ${exSample.notes}` : '';

    testReport +=
      `*A. Pengingat H-1 Malam (Jam 20:00 WIB):*\n` +
      `📚 *PENGINGAT ${(exSample.exam_type || 'uts').toUpperCase()} BESOK*\n` +
      `Diberitahukan bahwa besok (${dateStr}) dilaksanakan ujian:\n` +
      `1. *${exSample.course_name}* (🕧 ${jam} WIB | 📍 *${exSample.room}*)\n` +
      `⚠️ Wajib bawa KPU, KTM & alat tulis lengkap!\n\n` +
      `*B. Pengingat H-3 Jam Sebelum Ujian:*\n` +
      `📢 *PENGINGAT UJIAN ${(exSample.exam_type || 'uts').toUpperCase()} (3 JAM LAGI)*\n` +
      `📖 Mata Kuliah : *${exSample.course_name}*\n` +
      `🕧 Waktu       : ${jam} WIB\n` +
      `📍 Ruangan     : *${exSample.room}*\n` +
      `📝 Sifat Ujian : ${exSample.exam_format || 'Tatap Muka'}${noteStr}\n`;
  } else {
    testReport +=
      `ℹ️ _Belum ada jadwal ujian di database._\n` +
      `Setelah jadwal diinput via \`!bot ujian tambah\` atau web, pengingat H-1 malam (20:00 WIB) dan H-3 jam sebelum ujian akan aktif otomatis!\n`;
  }

  testReport += `\n✅ *Hasil Tes: Mesin pengingat bot berfungsi normal dan siap mengirim notifikasi otomatis sesuai jadwal!*`;

  let mentions = [];
  try {
    if (isGroup && sock) {
      const meta = await getCachedGroupMetadata(sock, groupJid);
      if (meta && Array.isArray(meta.participants)) {
        mentions = meta.participants.map(p => p.id);
      }
    }
  } catch (_) { }

  await reply(testReport, mentions);
}

export async function handleCommand(sock, messageInfo, isAdmin = false) {
  const { rawText, fromJid, isGroup, groupJid, senderNumber, senderJid } = messageInfo;
  const reply = async (text, mentions = []) => {
    try {
      return await sock.sendMessage(fromJid, { text, mentions }, { quoted: messageInfo.rawMsg });
    } catch (_) {
      // Fallback jika quote gagal karena struktur pesan khusus
      return await sock.sendMessage(fromJid, { text, mentions });
    }
  };

  try {
    const args = rawText.trim().split(/\s+/);
    const firstToken = (args[0] || '').toLowerCase();
    let subCmd = firstToken === '!tampil' ? 'tampil' : (args[1] || '').toLowerCase();

    // Toleransi typo / spasi: '!bor minggu tenang', '!bot minggu tenang', '!bot sweat-week'
    if (firstToken === '!bor') {
      subCmd = (args[1] || '').toLowerCase();
    }
    if ((subCmd === 'minggu' && (args[2] || '').toLowerCase() === 'tenang') || subCmd === 'minggutenang' || subCmd === 'sweat-week' || subCmd === 'sweatweek') {
      subCmd = 'minggu-tenang';
    }

    // Daftar perintah yang memerlukan otorisasi Admin
    const adminCommands = new Set([
      'setgroup', 'delgroup', 'unsetgroup',
      'settestgroup', 'deltestgroup', 'unsettestgroup',
      'test', 'notif'
    ]);

    const isKasAdmin = subCmd === 'kas' && ['masuk', 'keluar', 'del', 'hapus', 'reset', 'koreksi'].includes((args[2] || '').toLowerCase());
    const isMemberAdmin = (subCmd === 'member' && ['tambah', 'add', 'hapus', 'del'].includes((args[2] || '').toLowerCase())) || (subCmd === 'member' && (args[2] || '').toLowerCase() === 'nim' && args[4]);
    const isJadwalAdmin = subCmd === 'jadwal' && ['tambah', 'add', 'hapus', 'del', 'batal', 'online', 'gantijam', 'ganti-jam', 'ubahjam', 'jam', 'pindah', 'normal', 'reset', 'cancel', 'kosong', 'daring', 'zoom', 'ganti', 'reschedule'].includes((args[2] || '').toLowerCase());
    const isKuliahAdmin = (subCmd === 'kuliah' && ['batal', 'online', 'gantijam', 'ganti-jam', 'ubahjam', 'jam', 'pindah', 'normal', 'reset', 'cancel', 'kosong', 'daring', 'zoom', 'ganti', 'reschedule'].includes((args[2] || '').toLowerCase())) || ['gantijam', 'ganti-jam', 'ubahjam'].includes(subCmd);
    const isTugasAdmin = (subCmd === 'tugas' && args[2] && !['list'].includes(args[2].toLowerCase())) || (subCmd === 'jadwal' && (args[2] || '').toLowerCase() === 'tugas' && args[3] && !['list'].includes(args[3].toLowerCase()));
    const isSpinAdmin = ['spin', 'acak'].includes(subCmd);
    const isMingguTenangAdmin = subCmd === 'minggu-tenang' && (args[2] || args[3]) && !['status', 'help'].includes(((args[1] === 'minggu' ? args[3] : args[2]) || '').toLowerCase());
    const isUjianAdmin = ['ujian', 'uts', 'uas'].includes(subCmd) && ['tambah', 'add', 'hapus', 'del', 'broadcast', 'siar', 'umumkan'].includes((args[2] || '').toLowerCase());

    const isRestricted = adminCommands.has(subCmd) || isKasAdmin || isMemberAdmin || isJadwalAdmin || isKuliahAdmin || isTugasAdmin || isSpinAdmin || isMingguTenangAdmin || isUjianAdmin;

    if (isRestricted && !isAdmin) {
      await reply(
        `⚠️ *AKSES KHUSUS ADMIN*\n\n` +
        `Perintah \`!bot ${subCmd}\` hanya dapat dijalankan oleh *Admin Grup* atau nomor yang terdaftar di whitelist bot.\n\n` +
        `📱 _Nomor Anda terdeteksi: \`${senderNumber || senderJid}\`_\n` +
        `💡 Ketik \`!bot\` untuk melihat perintah publik yang dapat Anda gunakan.`
      );
      return;
    }

    switch (subCmd) {
      case '':
      case 'help':
      case 'menu': {
        const menuText = `
🤖 *PANDUAN PERINTAH BOT BENDAHARA & KELAS*

*👑 PENGATURAN GRUP & PENGUJIAN*
• \`!bot setgroup\` : Daftarkan grup ini sebagai Grup Kelas Utama (pengingat otomatis).
• \`!bot delgroup\` : Hapus pendaftaran Grup Kelas Utama.
• \`!bot settestgroup\` : Daftarkan grup ini sebagai Grup Testing (uji coba fitur).
• \`!bot deltestgroup\` : Hapus pendaftaran Grup Testing.
• \`!bot notif tes\` : Uji coba simulasi pengingat kuliah & ujian.
• \`!bot test start\` : Mulai sesi uji coba fitur (merekam snapshot database).
• \`!bot test reminder\` : Kirim simulasi pengingat kuliah ke grup testing.
• \`!bot test reset\` : Hapus seluruh data tes & kembalikan database bersih.

*💰 KAS & IURAN*
• \`!bot kas saldo\` : Lihat total saldo kas & ringkasan.
• \`!bot kas status [bulan]\` : Cek iuran kas bulanan (lunas/cicil/belum).
• \`!bot kas bulan [1-12/nama]\` : Cek list yang sudah & belum bayar kas per bulan.
  _Contoh: \`!bot kas bulan 1\` atau \`!bot kas bulan oktober\`_
• \`!bot kas lunas [bulan]\` : List khusus yang sudah lunas uang kas.
• \`!bot kas cicil [bulan]\` : List khusus yang masih nyicil / bayar sebagian.
• \`!bot kas belum [bulan]\` : List khusus yang belum bayar di bulan tertentu.
• \`!bot kas masuk <nominal> [nama/ket]\` : Catat kas masuk / iuran (maks 10k/bln, sisa rollover ke bulan depan).
  _Contoh: \`!bot kas masuk 20000 Budi\`_
• \`!bot kas koreksi <nama> <nominal>\` : Koreksi/ubah nominal kas anggota jika salah catat.
  _Contoh: \`!bot kas koreksi kiki 10000\` atau \`!bot kas koreksi kiki 10k\`_
• \`!bot kas keluar <nominal> <ket>\` : Catat pengeluaran kas.
  _Contoh: \`!bot kas keluar 30000 Beli spidol\`_
• \`!bot kas mutasi\` : Lihat 10 transaksi terakhir.

*👥 ANGGOTA KELAS & NIM*
• \`!bot member list\` : Daftar seluruh anggota kelas.
• \`!tampil nim\` atau \`!bot member list nim\` : Daftar mahasiswa beserta NIM.
• \`!bot member nim <nama/id> <nim>\` : Atur/ubah NIM mahasiswa.
• \`!bot member tambah <nama>\` : Tambah anggota baru.

*📚 JADWAL KULIAH & STATUS PERTEMUAN*
• \`!bot jadwal\` : Lihat jadwal kuliah hari ini & mingguan.
• \`!bot jadwal tambah <hari>|<jam>|<matkul>|<dosen>|<note>\`
• \`!bot jadwal hapus <matkul>\` : Hapus jadwal perkuliahan.
• \`!bot kuliah\` : Cek status perkuliahan khusus (batal/online/ganti jam/pindah).
• \`!bot kuliah batal <matkul> [alasan]\` : Tandai kelas kosong/batal 1x (Admin).
• \`!bot kuliah online <matkul> <link>\` : Alihkan kelas jadi online 1x (Admin).
• \`!bot gantijam <matkul> <mulai>-<selesai> [alasan]\` : Ganti jam kuliah 1x (Admin).
• \`!bot kuliah pindah <matkul> <hari> <jam> [ruang]\` : Pindah jadwal/kuliah pengganti 1x (Admin).
• \`!bot kuliah normal <matkul>\` : Kembalikan status kuliah ke normal (Admin).

*📌 TUGAS & DEADLINE (PENGINGAT HARIAN 19:00 WIB)*
• \`!bot tugas\` : Lihat seluruh daftar tugas aktif beserta ID & sisa hari deadline.
• \`!bot tugas <matkul> <catatan> <tanggal> [jam]\` : Tambah tugas baru (Admin).
  _Contoh: \`!bot tugas kalkulus kumpulkan bab 3 31/12 18:00\` atau \`besok\`_
• \`!bot tugas hapus <ID>\` : Hapus tugas berdasarkan ID (Admin).

*🎰 ACAK KELOMPOK (SPIN)*
• \`!bot spin <jumlah>\` : Bagi kelompok berdasarkan target jumlah orang/kelompok (Admin).
  _Sisa otomatis dilebur seimbang (misal jadi 5, 6, atau 7 orang per kelompok)._
• \`!bot spin <jumlah> cewe: nama1, nama2...\` : Pisahkan seluruh cewek jadi 1 kelompok khusus (Admin).
  _Contoh: \`!bot spin 5 cewe: Ani, Bunga, Citra, Dewi\`_
• \`!bot spin kelompok <jumlah>\` : Bagi rata seluruh mahasiswa ke N kelompok (Admin).
  _Contoh: \`!bot spin kelompok 4\`_

*🤖 ASISTEN AI KELAS*
• \`!bot pan <pertanyaan>\` : Tanya jadwal/ujian/materi LMS ke AI (Admin, jeda 10 detik).
  _Contoh: \`!bot pan liatin lms matkul algo\`_
• Kirim/balas foto jadwal dengan caption \`!bot pan masukkan ke database\` : AI membaca foto, lalu balas *ya* untuk simpan.

*🗓️ MINGGU TENANG (SWEAT WEEK)*
• \`!bot minggu-tenang\` : Panduan & kalender minggu tenang terdekat.
• \`!bot minggu-tenang broadcast\` : Siarkan pengumuman Minggu Tenang ke grup kelas (Admin).
• \`!bot minggu-tenang uts <matkul_masuk>\` : Aktifkan Minggu Tenang UTS (sisanya libur).
• \`!bot minggu-tenang uts semua-libur\` : Liburkan seluruh perkuliahan 100%.
• \`!bot minggu-tenang status\` : Cek rincian matkul libur vs tetap masuk.
• \`!bot minggu-tenang reset\` : Kembalikan jadwal ke normal (Admin).

*📋 JADWAL UJIAN (UTS / UAS)*
• \`!bot ujian\` : Lihat daftar jadwal ujian aktif.
• \`!bot ujian broadcast\` : Siarkan jadwal ujian lengkap ke grup (Admin).
• \`!bot ujian tambah <uts/uas> <YYYY-MM-DD> <jam> <matkul> | <ruang> | <catatan>\` (Admin).
• \`!bot ujian hapus <id>\` : Hapus jadwal ujian (Admin).

🌐 _Anda juga dapat mengelola data lewat Web Dashboard._
`.trim();
        await reply(menuText);
        break;
      }

      case 'setgroup': {
        if (!isGroup) {
          await reply('❌ Perintah ini hanya bisa dijalankan di dalam grup WhatsApp.');
          return;
        }
        await messageService.setSetting('target_group_jid', groupJid);
        try {
          await recipientService.upsertGroupRecipient(groupJid, 'Grup Kelas Utama', { allow_ai: true, allow_lms: true, allow_bot: true });
        } catch (_) {}
        await reply(`✅ Berhasil! Grup ini didaftarkan sebagai *Grup Kelas Utama* untuk pengingat otomatis.\n\nID Grup: \`${groupJid}\``);
        break;
      }

      case 'delgroup':
      case 'unsetgroup': {
        await messageService.setSetting('target_group_jid', '');
        await reply('✅ Pendaftaran *Grup Kelas Utama* berhasil dihapus. Bot tidak akan mengirimkan pengingat jadwal ke grup ini lagi.');
        break;
      }

      case 'settestgroup': {
        if (!isGroup) {
          await reply('❌ Perintah ini hanya bisa dijalankan di dalam grup WhatsApp.');
          return;
        }
        await messageService.setSetting('test_group_jid', groupJid);
        try {
          await recipientService.upsertGroupRecipient(groupJid, 'Grup Testing', { allow_ai: true, allow_bot: true });
        } catch (_) {}
        await reply(`🧪 Berhasil! Grup ini didaftarkan sebagai *Grup Testing / Uji Coba*.\n\nAnda dapat menguji fitur bot di sini tanpa mengganggu grup utama. Untuk simulasi pengingat jadwal, ketik:\n\`!bot test reminder\`\n\nID Grup Testing: \`${groupJid}\``);
        break;
      }

      case 'deltestgroup':
      case 'unsettestgroup': {
        await messageService.setSetting('test_group_jid', '');
        await reply('✅ Pendaftaran *Grup Testing* berhasil dihapus.');
        break;
      }

      case 'test': {
        const testAction = (args[2] || '').toLowerCase();
        if (testAction === 'start') {
          const session = await kasService.startTestSession();
          await reply(
            `🧪 *SESI UJI COBA RESMI DIMULAI!*\n\n` +
            `• Snapshot Data: Mahasiswa ID *${session.maxM}*, Transaksi ID *${session.maxT}*, Jadwal ID *${session.maxS || 0}*\n` +
            `• Waktu Mulai: ${new Date().toLocaleTimeString('id-ID')}\n\n` +
            `Semua data mahasiswa, transaksi, dan jadwal baru yang dibuat mulai sekarang ditandai sebagai data tes.\n` +
            `Silakan ikuti skenario pengujian fitur.\n\n` +
            `👉 *Selesai uji coba?* Cukup ketik:\n\`!bot test reset\`\nuntuk menghapus bersih semua data tes ini!`
          );
        } else if (testAction === 'reset' || testAction === 'cleanup') {
          const res = await kasService.resetTestSession();
          if (!res.success) {
            await reply(`⚠️ ${res.message}\nKetik \`!bot test start\` untuk membuka sesi uji coba baru.`);
          } else {
            const summary = await kasService.getSaldoSummary();
            await reply(
              `🧹 *PEMBERSIHAN DATA TES SELESAI!*\n\n` +
              `• Mahasiswa tes dihapus: *${res.deletedMembers} orang*\n` +
              `• Transaksi kas tes dihapus: *${res.deletedTransactions} transaksi*\n` +
              `• Catatan iuran tes dihapus: *${res.deletedIuran} catatan*\n` +
              `• Jadwal kuliah tes dihapus: *${res.deletedSchedules || 0} jadwal*\n\n` +
              `💎 Sisa Saldo Kas Bersih: *${formatter.formatRupiah(summary.saldo)}*\n` +
              `✅ Database telah bersih kembali ke kondisi semula sebelum sesi uji coba dimulai!`
            );
          }
        } else if (testAction === 'status') {
          const status = await kasService.getTestSessionStatus();
          if (!status.active) {
            await reply('ℹ️ Saat ini belum ada sesi uji coba yang aktif.\nKetik `!bot test start` untuk memulai.');
          } else {
            await reply(
              `🧪 *STATUS SESI UJI COBA AKTIF*\n\n` +
              `• Waktu mulai: ${status.startedAt}\n` +
              `• Mahasiswa baru yang dibuat: *${status.testMembersCount} orang*\n` +
              `• Transaksi kas yang dibuat: *${status.testTxCount} transaksi*\n` +
              `• Jadwal baru yang dibuat: *${status.testSchedulesCount || 0} jadwal*\n\n` +
              `Ketik \`!bot test reset\` kapan saja untuk menghapus semua data tes ini.`
            );
          }
        } else if (['reminder', 'notif', 'tes', 'test'].includes(testAction)) {
          await runNotificationTest(sock, messageInfo, reply);
        } else {
          await reply(
            'ℹ️ *MENU PERINTAH PENGUJIAN (TEST SUITE):*\n\n' +
            '• `!bot notif tes` : Uji coba & simulasi seluruh format pengingat bot (harian, H-3 jam & ujian).\n' +
            '• `!bot test start` : Memulai sesi uji coba (merekam snapshot database).\n' +
            '• `!bot test status` : Cek jumlah data tes yang dibuat selama sesi.\n' +
            '• `!bot test reminder` : Kirim simulasi pengingat jadwal kuliah ke grup testing.\n' +
            '• `!bot test reset` : Hapus seluruh data tes & pulihkan database bersih!'
          );
        }
        break;
      }

      case 'notif': {
        await runNotificationTest(sock, messageInfo, reply);
        break;
      }

      case 'tampil': {
        const target = (firstToken === '!tampil' ? args[1] : args[2] || '').toLowerCase();
        if (target === 'nim') {
          const members = await kasService.getMembers();
          if (members.length === 0) {
            await reply('ℹ️ Belum ada anggota kelas yang terdaftar.');
            return;
          }
          let listText = `📋 *DAFTAR MAHASISWA & NIM (${members.length})*\n\n`;
          members.forEach((m, idx) => {
            const nimTag = m.nim ? `[${m.nim}]` : `[-]`;
            listText += `${idx + 1}. ${nimTag} *${m.name}* ${m.is_active ? '' : '(Nonaktif)'}\n`;
          });
          await reply(listText.trim());
        } else {
          await reply('❌ Format perintah salah! Gunakan: `!tampil nim`');
        }
        break;
      }

      case 'member': {
        const action = (args[2] || '').toLowerCase();
        if (action === 'list') {
          const isNimMode = (args[3] || '').toLowerCase() === 'nim';
          const members = await kasService.getMembers();
          if (members.length === 0) {
            await reply('ℹ️ Belum ada anggota kelas yang terdaftar.');
            return;
          }
          let listText = isNimMode
            ? `📋 *DAFTAR MAHASISWA & NIM (${members.length})*\n\n`
            : `📋 *DAFTAR ANGGOTA KELAS (${members.length})*\n\n`;

          members.forEach((m, idx) => {
            if (isNimMode) {
              const nimTag = m.nim ? `[${m.nim}]` : `[-]`;
              listText += `${idx + 1}. ${nimTag} *${m.name}* ${m.is_active ? '' : '(Nonaktif)'}\n`;
            } else {
              listText += `${idx + 1}. [ID: ${m.id}] *${m.name}* ${m.is_active ? '' : '(Nonaktif)'}\n`;
            }
          });
          await reply(listText.trim());
        } else if (action === 'nim') {
          const targetParam = args[3];
          const nimParam = args[4];

          // Jika hanya !bot member nim tanpa parameter, tampilkan list ber-NIM
          if (!targetParam) {
            const members = await kasService.getMembers();
            if (members.length === 0) {
              await reply('ℹ️ Belum ada anggota kelas yang terdaftar.');
              return;
            }
            let listText = `📋 *DAFTAR MAHASISWA & NIM (${members.length})*\n\n`;
            members.forEach((m, idx) => {
              const nimTag = m.nim ? `[${m.nim}]` : `[-]`;
              listText += `${idx + 1}. ${nimTag} *${m.name}* ${m.is_active ? '' : '(Nonaktif)'}\n`;
            });
            await reply(listText.trim());
            return;
          }

          if (!nimParam) {
            await reply('❌ Format salah!\nGunakan: `!bot member nim <nama/id> <nim>`\nContoh: `!bot member nim kiki 10123026`');
            return;
          }

          const res = await kasService.updateMemberNim(targetParam, nimParam);
          if (res.success) {
            await reply(`✅ Berhasil! NIM untuk *${res.member.name}* telah diatur menjadi *${res.member.nim}*.`);
          } else if (res.status === 'ambiguous') {
            const candList = res.matches.map((c, i) => `${i + 1}. *${c.name}* (ID: ${c.id})`).join('\n');
            await reply(
              `⚠️ Ditemukan beberapa nama yang mirip dengan "*${targetParam}*":\n${candList}\n\n` +
              `Gunakan ID untuk lebih spesifik, contoh:\n\`!bot member nim ${res.matches[0].id} ${nimParam}\``
            );
          } else {
            await reply(`❌ Mahasiswa dengan nama/ID "*${targetParam}*" tidak ditemukan.`);
          }
        } else if (action === 'tambah') {
          const raw = args.slice(3).join(' ');
          if (!raw) {
            await reply('❌ Format salah! Gunakan: `!bot member tambah <nama>` atau pisahkan koma untuk banyak nama');
            return;
          }
          const names = raw.split(',').map(n => n.trim()).filter(Boolean);
          if (names.length === 1) {
            const newId = await kasService.addMember({ name: names[0] });
            await reply(`✅ Anggota berhasil ditambahkan!\nID: *${newId}*\nNama: *${names[0]}*`);
          } else {
            const count = await kasService.addBulkMembers(names.map(n => ({ name: n })));
            await reply(`✅ Berhasil menambahkan *${count} mahasiswa* sekaligus ke kelas!`);
          }
        } else {
          await reply('❌ Format salah! Pilihan:\n`!bot member list`\n`!tampil nim` (atau `!bot member list nim`)\n`!bot member nim <nama> <nim>`\n`!bot member tambah <nama>`');
        }
        break;
      }

      case 'kas': {
        const action = (args[2] || '').toLowerCase();

        if (action === 'saldo') {
          const summary = await kasService.getSaldoSummary();
          const monthly = await kasService.getMonthlyStatus();
          const lastExpense = await kasService.getLastExpense();

          let text = `
💰 *RINGKASAN BUKU KAS KELAS*

💵 *Total Pemasukan*   : ${formatter.formatRupiah(summary.totalMasuk)}
💸 *Total Pengeluaran* : ${formatter.formatRupiah(summary.totalKeluar)}
--------------------------------
💎 *SISA SALDO KAS*     : *${formatter.formatRupiah(summary.saldo)}*

👥 *Status Bulan ${monthly.monthName}*:
• ✅ *Lunas* : ${monthly.totalPaid} Mahasiswa
• 🟡 *Cicil* : ${monthly.totalPartial} Mahasiswa
• ❌ *Belum* : ${monthly.totalUnpaid} Mahasiswa
`.trim();

          if (lastExpense) {
            text += `\n\n🏷️ *Pengeluaran Terakhir:*\n• ${lastExpense.description} (*${formatter.formatRupiah(lastExpense.amount)}*)`;
          }

          await reply(text);
        } else if (action === 'masuk') {
          const entries = parseKasEntries(rawText);

          if (entries.length === 0) {
            await reply(
              '❌ Format salah!\n\n' +
              '*Contoh 1 Mahasiswa:*\n`!bot kas masuk 10000 Rouf`\n\n' +
              '*Contoh Banyak Mahasiswa (Bebas Baris/Poin):*\n' +
              '!bot kas masuk\n' +
              '- 10k Rouf\n' +
              '- 10000 Budi\n' +
              '- 10k Siti'
            );
            return;
          }

          const activePeriod = await kasService.getActiveKasPeriod();
          const targetMonth = activePeriod.month;
          const targetYear = activePeriod.year;

          const successList = [];
          const ambiguousList = [];
          const notFoundList = [];
          const invalidList = [];

          for (const entry of entries) {
            if (!entry.amount || entry.amount <= 0) {
              invalidList.push(entry);
              continue;
            }

            const matchResult = await kasService.searchMemberFuzzy(entry.name);

            if (matchResult.status === 'single') {
              const member = matchResult.matches[0];
              const rec = await kasService.recordIuranMonthly({
                member_id: member.id,
                month: targetMonth,
                year: targetYear,
                amount: entry.amount,
                created_by: senderNumber,
                source: 'bot_wa'
              });
              successList.push({
                member,
                amount: entry.amount,
                inputName: entry.name,
                isTypo: matchResult.type === 'fuzzy',
                isLunas: rec.isLunas,
                allocated: rec.allocated,
                credit: rec.credit,
                target: rec.target,
                remaining: rec.remaining,
                monthName: rec.monthName,
                year: rec.year
              });
            } else if (matchResult.status === 'ambiguous') {
              ambiguousList.push({
                amount: entry.amount,
                inputName: entry.name,
                candidates: matchResult.matches
              });
            } else {
              notFoundList.push({
                amount: entry.amount,
                inputName: entry.name
              });
            }
          }

          const summary = await kasService.getSaldoSummary();

          // 1. Jika hanya 1 entri dan sukses
          if (entries.length === 1 && successList.length === 1) {
            const s = successList[0];
            const typoNote = s.isTypo ? ` _(Otomatis mencocokkan dari '${s.inputName}')_` : '';
            const rolloverText = s.credit > 0 ? ` _(+${formatter.formatRupiah(s.credit)} masuk ke bulan berikutnya)_` : '';
            const statusText = s.isLunas
              ? `🎉 *Lunas*${rolloverText}`
              : `🟡 *Cicilan* (Masuk: ${formatter.formatRupiah(s.allocated)} / Target ${formatter.formatRupiah(s.target)} — Kurang: *${formatter.formatRupiah(s.remaining)}*)`;
            await reply(
              `✅ *KAS MASUK BERHASIL DICATAT*\n\n` +
              `👤 Anggota: *${s.member.name}*${typoNote}\n` +
              `💵 Jumlah : *${formatter.formatRupiah(s.amount)}*\n` +
              `📊 Status : ${statusText}\n` +
              `📅 Periode: Bulan ${s.monthName} (${s.year})\n` +
              `💎 Saldo Kas Kini: *${formatter.formatRupiah(summary.saldo)}*`
            );
            return;
          }

          // 1b. Jika hanya 1 entri dan tidak ditemukan
          if (entries.length === 1 && notFoundList.length === 1) {
            await reply(`❌ Nama "*${notFoundList[0].inputName}*" tidak terdaftar, harap cek ulang atau tambahkan baru di Data Mahasiswa.`);
            return;
          }

          // 2. Susun laporan rekap gabungan
          let report = `💰 *REKAP PENCATATAN KAS MASUK*\n`;

          if (successList.length > 0) {
            report += `\n✅ *BERHASIL DICATAT (${successList.length}):*\n`;
            successList.forEach((s, idx) => {
              const typoNote = s.isTypo ? ` _(dari '${s.inputName}')_` : '';
              const rolloverText = s.credit > 0 ? ` (+${formatter.formatRupiah(s.credit)} ke bulan berikutnya)` : '';
              const statusLabel = s.isLunas ? `Lunas${rolloverText}` : `Cicil (Kurang ${formatter.formatRupiah(s.remaining)})`;
              report += `${idx + 1}. *${s.member.name}* (${formatter.formatRupiah(s.amount)}) - ${statusLabel}${typoNote}\n`;
            });
            report += `💎 Saldo Kas Kini: *${formatter.formatRupiah(summary.saldo)}*\n`;
          }

          if (notFoundList.length > 0) {
            report += `\n❌ *TIDAK TERDAFTAR (${notFoundList.length}):*\n`;
            notFoundList.forEach((nf) => {
              report += `• Nama "*${nf.inputName}*" (${formatter.formatRupiah(nf.amount)}) tidak terdaftar, harap cek ulang atau tambahkan baru.\n`;
            });
          }

          if (invalidList.length > 0) {
            report += `\n⚠️ *NOMINAL TIDAK VALID (${invalidList.length}):*\n`;
            invalidList.forEach((inv) => {
              report += `• "${inv.originalLine}" (Nominal tidak terbaca)\n`;
            });
          }

          // 3. Jika ada nama yang ambigu, buka sesi interaktif
          if (ambiguousList.length > 0) {
            const sessionKey = `${fromJid}_${senderNumber}`;
            pendingAmbiguousSessions.set(sessionKey, {
              queue: ambiguousList,
              createdAt: Date.now()
            });

            const firstAmb = ambiguousList[0];
            let candList = firstAmb.candidates.map((c, i) => `[${i + 1}] *${c.name}*`).join('\n');

            report += `\n⚠️ *KONFIRMASI DIPERLUKAN (1 dari ${ambiguousList.length}):*\n`;
            report += `Nama "*${firstAmb.inputName}*" (${formatter.formatRupiah(firstAmb.amount)}) cocok dengan ${firstAmb.candidates.length} mahasiswa:\n`;
            report += `${candList}\n\n`;
            report += `👉 _Balas chat ini dengan angka pilihan (*1* sampai *${firstAmb.candidates.length}*), atau ketik *batal*._`;
          }

          await reply(report.trim());
        } else if (action === 'keluar') {
          const amountStr = args[3];
          const nominal = parseAmount(amountStr);
          const desc = args.slice(4).join(' ').trim();

          if (!nominal || nominal <= 0 || !desc) {
            await reply('❌ Format salah!\nGunakan: `!bot kas keluar <nominal> <keterangan>`\nContoh: `!bot kas keluar 25000 Beli spidol & penghapus`');
            return;
          }

          await kasService.addTransaction({
            type: 'keluar',
            amount: nominal,
            description: desc,
            source: 'bot_wa',
            created_by: senderNumber
          });

          const summary = await kasService.getSaldoSummary();
          await reply(`✅ *PENGELUARAN KAS DICATAT*\n\n📝 Ket    : *${desc}*\n💸 Jumlah : *${formatter.formatRupiah(nominal)}*\n💎 Saldo Kas Kini: *${formatter.formatRupiah(summary.saldo)}*`);
        } else if (action === 'koreksi' || action === 'edit' || action === 'ubah') {
          const rawParams = args.slice(3).join(' ').trim();
          const entries = formatter.parseKasEntries(rawParams);

          if (entries.length === 0) {
            await reply(
              '❌ Format koreksi salah!\n\n' +
              '*Gunakan:*\n`!bot kas koreksi <nama> <nominal_baru>`\n' +
              'atau\n`!bot kas koreksi <nominal_baru> <nama>`\n\n' +
              '*Contoh:*\n' +
              '• `!bot kas koreksi kiki 10000`\n' +
              '• `!bot kas koreksi kiki 10k`\n' +
              '• `!bot kas koreksi 10k kiki`\n' +
              '• `!bot kas koreksi kiki 0` _(reset ke 0 jika salah catat)_'
            );
            return;
          }

          const entry = entries[0];
          const matchResult = await kasService.searchMemberFuzzy(entry.name);

          if (matchResult.status === 'not_found' || matchResult.matches.length === 0) {
            await reply(`❌ Mahasiswa dengan nama "*${entry.name}*" tidak ditemukan. Pastikan nama sesuai data kelas.`);
            return;
          }

          if (matchResult.status === 'ambiguous' && matchResult.matches.length > 1) {
            const candList = matchResult.matches.map((c, i) => `${i + 1}. *${c.name}*`).join('\n');
            await reply(
              `⚠️ Ditemukan beberapa nama yang mirip dengan "*${entry.name}*":\n${candList}\n\n` +
              `Silakan ketik nama lebih spesifik, contoh:\n` +
              `\`!bot kas koreksi ${matchResult.matches[0].name} ${entry.amount}\``
            );
            return;
          }

          const member = matchResult.matches[0];
          const activePeriod = await kasService.getActiveKasPeriod();
          const targetMonth = activePeriod.month;
          const targetYear = activePeriod.year;

          const result = await kasService.correctMemberIuran({
            member_id: member.id,
            new_amount: entry.amount,
            month: targetMonth,
            year: targetYear,
            created_by: senderNumber,
            source: 'bot_wa'
          });

          if (result.unchanged) {
            await reply(`ℹ️ Nominal iuran *${member.name}* sudah bernilai *${formatter.formatRupiah(result.newAmount)}*, tidak ada perubahan.`);
            return;
          }

          const summary = await kasService.getSaldoSummary();
          const diffText = result.diff < 0
            ? `🔴 Berkurang: -${formatter.formatRupiah(Math.abs(result.diff))}`
            : `🟢 Bertambah: +${formatter.formatRupiah(result.diff)}`;

          const rolloverText = result.credit > 0 ? ` _(+${formatter.formatRupiah(result.credit)} masuk ke bulan berikutnya)_` : '';
          const statusText = result.isLunas
            ? `🎉 *Lunas*${rolloverText}`
            : (result.newAmount > 0
              ? `🟡 *Cicilan* (Masuk: ${formatter.formatRupiah(result.newAmount)} / Target ${formatter.formatRupiah(result.target)} — Kurang: *${formatter.formatRupiah(result.remaining)}*)`
              : '❌ *Belum Bayar*'
            );

          await reply(
            `✅ *KOREKSI IURAN KAS BERHASIL*\n\n` +
            `👤 Mahasiswa : *${member.name}*\n` +
            `💵 Nominal Lama : ${formatter.formatRupiah(result.oldAmount)}\n` +
            `💵 Nominal Baru : *${formatter.formatRupiah(result.newAmount)}*\n` +
            `⚖️ Penyesuaian  : ${diffText}\n` +
            `📊 Status Iuran : ${statusText}\n` +
            `📅 Periode      : Bulan ${result.monthName} (${targetYear})\n` +
            `💎 Saldo Kas Kini: *${formatter.formatRupiah(summary.saldo)}*`
          );
        } else if (action === 'mutasi' || action === 'riwayat') {
          const txs = await kasService.getRecentTransactions(10);
          if (txs.length === 0) {
            await reply('ℹ️ Belum ada riwayat mutasi kas.');
            return;
          }

          let mutasiText = `📊 *10 MUTASI KAS TERAKHIR*\n\n`;
          txs.forEach((t) => {
            const icon = t.type === 'masuk' ? '🟢 +' : '🔴 -';
            const memberTag = t.member_name ? ` (${t.member_name})` : '';
            mutasiText += `${icon} *${formatter.formatRupiah(t.amount)}*\n   📝 ${t.description}${memberTag}\n\n`;
          });
          await reply(mutasiText.trim());
        } else if (action === 'bulan' || action === 'bulanan') {
          const monthInput = args.slice(3).join(' ');
          const targetMonth = formatter.parseMonthInput(monthInput);
          const status = await kasService.getMonthlyStatus(targetMonth, null, monthInput);

          let outText = `📋 *STATUS UANG KAS BULAN ${status.monthLabel || status.monthName.toUpperCase()} (${status.year})*\n`;
          outText += `👥 Total: ${status.totalMembers} | ✅ Lunas: ${status.totalPaid} | 🟡 Cicil: ${status.totalPartial} | ❌ Belum: ${status.totalUnpaid}\n`;
          outText += `💰 Terkumpul: *${formatter.formatRupiah(status.totalAmountPaid)}*\n\n`;

          outText += `*✅ LUNAS (${status.totalPaid}):*\n`;
          if (status.paidMembers.length === 0) {
            outText += `_Belum ada yang melunasi kas di bulan ${status.monthName}._\n`;
          } else {
            status.paidMembers.forEach((m, idx) => {
              outText += `${idx + 1}. *${m.name}* — ${formatter.formatRupiah(m.allocated)}\n`;
            });
          }

          if (status.partialMembers.length > 0) {
            outText += `\n*🟡 MENYICIL / SEBAGIAN (${status.totalPartial}):*\n`;
            status.partialMembers.forEach((m, idx) => {
              outText += `${idx + 1}. *${m.name}* — Masuk: ${formatter.formatRupiah(m.allocated)} (Kurang: *${formatter.formatRupiah(m.remaining)}*)\n`;
            });
          }

          outText += `\n*❌ BELUM MEMBAYAR (${status.totalUnpaid}):*\n`;
          if (status.unpaidMembers.length === 0) {
            outText += `🎉 _Luar biasa! Tidak ada tunggakan di bulan ini._\n`;
          } else {
            status.unpaidMembers.forEach((m, idx) => {
              outText += `${idx + 1}. ${m.name}\n`;
            });
          }

          await reply(outText.trim());
        } else if (action === 'lunas') {
          const monthInput = args.slice(3).join(' ');
          const targetMonth = formatter.parseMonthInput(monthInput);
          const status = await kasService.getMonthlyStatus(targetMonth, null, monthInput);

          let outText = `✅ *DAFTAR LUNAS UANG KAS - BULAN ${status.monthLabel || status.monthName.toUpperCase()} (${status.year})*\n`;
          outText += `👥 Total: ${status.totalPaid} dari ${status.totalMembers} anggota | 💰 Terkumpul: *${formatter.formatRupiah(status.totalAmountPaid)}*\n\n`;

          if (status.paidMembers.length === 0) {
            outText += `_Belum ada anggota yang melunasi uang kas di bulan ${status.monthName}._`;
          } else {
            status.paidMembers.forEach((m, idx) => {
              outText += `${idx + 1}. *${m.name}* — ${formatter.formatRupiah(m.allocated)}\n`;
            });
          }

          await reply(outText.trim());
        } else if (action === 'cicil' || action === 'nyicil') {
          const monthInput = args.slice(3).join(' ');
          const targetMonth = formatter.parseMonthInput(monthInput);
          const status = await kasService.getMonthlyStatus(targetMonth, null, monthInput);

          let outText = `🟡 *DAFTAR CICILAN UANG KAS - BULAN ${status.monthLabel || status.monthName.toUpperCase()} (${status.year})*\n`;
          outText += `👥 Anggota Menyicil: ${status.totalPartial} orang | Target Kas: *${formatter.formatRupiah(status.target)}*\n\n`;

          if (status.partialMembers.length === 0) {
            outText += `🎉 _Tidak ada anggota yang berstatus cicilan di bulan ${status.monthName}._`;
          } else {
            status.partialMembers.forEach((m, idx) => {
              outText += `${idx + 1}. *${m.name}*\n   💵 Masuk : ${formatter.formatRupiah(m.allocated)}\n   ⚠️ Kurang: *${formatter.formatRupiah(m.remaining)}*\n\n`;
            });
          }

          await reply(outText.trim());
        } else if (action === 'belum') {
          const monthInput = args.slice(3).join(' ');
          const targetMonth = formatter.parseMonthInput(monthInput);
          const status = await kasService.getMonthlyStatus(targetMonth, null, monthInput);

          let outText = `❌ *DAFTAR BELUM BAYAR UANG KAS - BULAN ${status.monthLabel || status.monthName.toUpperCase()} (${status.year})*\n`;
          outText += `👥 Total Belum: ${status.totalUnpaid} dari ${status.totalMembers} anggota\n\n`;

          if (status.unpaidMembers.length === 0) {
            outText += `🎉 _Semua anggota telah membayar uang kas bulan ${status.monthName}!_`;
          } else {
            status.unpaidMembers.forEach((m, idx) => {
              outText += `${idx + 1}. ${m.name}\n`;
            });
          }

          await reply(outText.trim());
        } else if (action === 'status' || action === 'iuran') {
          const inputParam = args.slice(3).join(' ').trim().toLowerCase();

          // Cek jika user menyertakan keyword bulan (contoh: !bot kas status bulan 1, !bot kas status oktober)
          if (inputParam.startsWith('bulan') || /^(jan|feb|mar|apr|mei|jun|jul|agu|agt|sep|okt|nov|des)/i.test(inputParam)) {
            const targetMonth = formatter.parseMonthInput(inputParam);
            const status = await kasService.getMonthlyStatus(targetMonth, null, inputParam);

            let outText = `📋 *STATUS UANG KAS BULAN ${status.monthLabel || status.monthName.toUpperCase()} (${status.year})*\n`;
            outText += `👥 Total: ${status.totalMembers} | ✅ Lunas: ${status.totalPaid} | 🟡 Cicil: ${status.totalPartial} | ❌ Belum: ${status.totalUnpaid}\n`;
            outText += `💰 Terkumpul: *${formatter.formatRupiah(status.totalAmountPaid)}*\n\n`;

            outText += `*✅ LUNAS (${status.totalPaid}):*\n`;
            if (status.paidMembers.length === 0) {
              outText += `_Belum ada yang melunasi kas di bulan ${status.monthName}._\n`;
            } else {
              status.paidMembers.forEach((m, idx) => {
                outText += `${idx + 1}. *${m.name}* — ${formatter.formatRupiah(m.allocated)}\n`;
              });
            }

            if (status.partialMembers.length > 0) {
              outText += `\n*🟡 MENYICIL / SEBAGIAN (${status.totalPartial}):*\n`;
              status.partialMembers.forEach((m, idx) => {
                outText += `${idx + 1}. *${m.name}* — Masuk: ${formatter.formatRupiah(m.allocated)} (Kurang: *${formatter.formatRupiah(m.remaining)}*)\n`;
              });
            }

            outText += `\n*❌ BELUM MEMBAYAR (${status.totalUnpaid}):*\n`;
            if (status.unpaidMembers.length === 0) {
              outText += `🎉 _Luar biasa! Seluruh anggota telah lunas di bulan ini._\n`;
            } else {
              status.unpaidMembers.forEach((m, idx) => {
                outText += `${idx + 1}. ${m.name}\n`;
              });
            }

            await reply(outText.trim());
            return;
          }

          const activePeriod = await kasService.getActiveKasPeriod();
          const targetMonth = args[3] ? formatter.parseMonthInput(args[3]) : activePeriod.month;
          const targetYear = activePeriod.year;
          const status = await kasService.getMonthlyStatus(targetMonth, targetYear);

          let statusText = `📋 *STATUS UANG KAS BULAN ${status.monthLabel || status.monthName.toUpperCase()} (${status.year})*\n`;
          statusText += `👥 Total: ${status.totalMembers} | ✅ Lunas: ${status.totalPaid} | 🟡 Cicil: ${status.totalPartial} | ❌ Belum: ${status.totalUnpaid}\n`;
          statusText += `💰 Terkumpul: *${formatter.formatRupiah(status.totalAmountPaid)}*\n\n`;

          statusText += `*✅ LUNAS (${status.totalPaid}):*\n`;
          if (status.paidMembers.length === 0) {
            statusText += `_Belum ada yang melunasi kas di bulan ini._\n`;
          } else {
            status.paidMembers.forEach((m, idx) => {
              const surplusInfo = m.credit > 0 ? ` _(+${formatter.formatRupiah(m.credit)} ke bulan depan)_` : '';
              statusText += `${idx + 1}. *${m.name}* — ${formatter.formatRupiah(m.allocated)}${surplusInfo}\n`;
            });
          }

          if (status.partialMembers.length > 0) {
            statusText += `\n*🟡 MENYICIL / SEBAGIAN (${status.totalPartial}):*\n`;
            status.partialMembers.forEach((m, idx) => {
              statusText += `${idx + 1}. *${m.name}* — Masuk: ${formatter.formatRupiah(m.allocated)} (Kurang: *${formatter.formatRupiah(m.remaining)}*)\n`;
            });
          }

          statusText += `\n*❌ BELUM BAYAR (${status.totalUnpaid}):*\n`;
          if (status.unpaidMembers.length === 0) {
            statusText += `🎉 _Semua anggota telah lunas!_\n`;
          } else {
            status.unpaidMembers.forEach((m, idx) => {
              statusText += `${idx + 1}. ${m.name}\n`;
            });
          }

          await reply(statusText.trim());
        } else {
          await reply('❌ Perintah kas tidak dikenali. Pilihan:\n`!bot kas saldo`\n`!bot kas status [bulan]`\n`!bot kas bulan [1-12/nama bulan]`\n`!bot kas lunas [bulan]`\n`!bot kas cicil [bulan]`\n`!bot kas belum [bulan]`\n`!bot kas masuk <nominal> [nama]`\n`!bot kas koreksi <nama> <nominal>`\n`!bot kas keluar <nominal> <ket>`\n`!bot kas mutasi`');
        }
        break;
      }

      case 'jadwal': {
        const action = (args[2] || '').toLowerCase();

        if (!action || action === 'list') {
          const todayDay = formatter.getIndonesianDayName();
          const todaySchedules = await jadwalService.getTodaySchedules(todayDay);
          const allSchedules = await jadwalService.getAllSchedules(true);

          let outText = `📚 *JADWAL KULIAH HARI INI (${todayDay.toUpperCase()})*\n\n`;
          if (todaySchedules.length === 0) {
            outText += `🎉 _Tidak ada perkuliahan hari ini!_\n\n`;
          } else {
            todaySchedules.forEach((s) => {
              outText += formatScheduleCard(s, true) + '\n\n';
            });
          }

          outText += `🗓️ *SELURUH JADWAL PERKULIAHAN*\n\n`;
          if (allSchedules.length === 0) {
            outText += `_Belum ada jadwal yang terdaftar._`;
          } else {
            const dayOrder = ['senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu'];
            const grouped = {};
            for (const s of allSchedules) {
              const d = s.day_of_week.toLowerCase();
              if (!grouped[d]) grouped[d] = [];
              grouped[d].push(s);
            }

            for (const d of dayOrder) {
              if (grouped[d] && grouped[d].length > 0) {
                outText += `*${d.toUpperCase()}*\n\n`;
                for (const s of grouped[d]) {
                  outText += formatScheduleCard(s, false) + '\n\n';
                }
              }
            }
          }

          await reply(outText.trim());
        } else if (action === 'tugas') {
          await handleTugasCommand(rawText, ['!bot', 'tugas', ...args.slice(3)], reply, { sock, messageInfo });
        } else if (['batal', 'online', 'gantijam', 'ganti-jam', 'ubahjam', 'jam', 'pindah', 'normal', 'reset', 'cancel', 'kosong', 'daring', 'zoom', 'ganti', 'reschedule'].includes(action)) {
          await handleKuliahCommand(rawText, ['!bot', 'kuliah', ...args.slice(2)], messageInfo, reply, isAdmin, sock);
        } else if (action === 'tambah') {
          const parsed = parseScheduleLines(rawText);

          if (parsed.length === 0) {
            await reply(
              `❌ Format tidak terbaca!\n\n` +
              `*Contoh Format Bebas / Rapi:*\n` +
              `!bot jadwal tambah\n` +
              `*SENIN*\n` +
              `- Kalkulus\n` +
              `🕧 07.00 s.d 09.30\n` +
              `📍 R5406 (Gedung Miracle)\n` +
              `💼 Tatap muka\n` +
              `👩‍🏫 Kania Evita Dewi, S.Pd., M.Si\n\n` +
              `*Atau Format Ringkas (Pipa):*\n` +
              `\`!bot jadwal tambah senin|07:00-09:30|Kalkulus|Kania Evita Dewi|R5406\``
            );
            return;
          }

          if (parsed.length === 1) {
            const s = parsed[0];
            await jadwalService.addSchedule(s);
            await reply(
              `✅ *JADWAL BERHASIL DITAMBAHKAN!*\n\n` +
              `*${s.day_of_week.toUpperCase()}*\n` +
              `• 📖 *${s.course_name}*\n` +
              `  🕧 ${formatter.formatTime(s.start_time)} s.d ${formatter.formatTime(s.end_time)} WIB\n` +
              (s.note ? `  📍 ${s.note}\n` : '') +
              `  👩‍🏫 ${s.lecturer}`
            );
          } else {
            const inserted = await jadwalService.addBulkSchedules(parsed);
            let replyMsg = `✅ *BERHASIL MENAMBAHKAN ${inserted.length} JADWAL KULIAH!*\n\n`;
            const dayOrder = ['senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu'];
            const grouped = {};
            for (const s of inserted) {
              const d = s.day_of_week.toLowerCase();
              if (!grouped[d]) grouped[d] = [];
              grouped[d].push(s);
            }

            for (const d of dayOrder) {
              if (grouped[d] && grouped[d].length > 0) {
                replyMsg += `*${d.toUpperCase()}*\n`;
                for (const s of grouped[d]) {
                  replyMsg += `• *${s.course_name}* (${formatter.formatTime(s.start_time)} s.d ${formatter.formatTime(s.end_time)} WIB)\n`;
                  if (s.note) replyMsg += `  📍 ${s.note}\n`;
                }
                replyMsg += `\n`;
              }
            }
            replyMsg += `Ketik \`!bot jadwal\` untuk melihat jadwal lengkap.`;
            await reply(replyMsg.trim());
          }
        } else if (action === 'hapus') {
          const queryStr = args.slice(3).join(' ').trim();
          if (!queryStr) {
            await reply('❌ Masukkan nama mata kuliah yang ingin dihapus.\nContoh: `!bot jadwal hapus kalkulus`');
            return;
          }
          const s = await jadwalService.findScheduleByQuery(queryStr);
          if (!s) {
            await reply(`❌ Jadwal untuk "${queryStr}" tidak ditemukan.\nKetik \`!bot jadwal\` untuk melihat daftar jadwal.`);
            return;
          }
          await jadwalService.deleteSchedule(s.id);
          await reply(`✅ Jadwal perkuliahan *${s.course_name}* (${s.day_of_week.toUpperCase()}) berhasil dihapus.`);
        } else {
          await reply(
            '❌ Perintah jadwal tidak dikenali.\n\nPilihan:\n' +
            '• `!bot jadwal`\n' +
            '• `!bot jadwal tambah <format>`\n' +
            '• `!bot jadwal hapus <nama matkul>`\n' +
            '• `!bot kuliah batal/online/pindah/normal`\n' +
            '• `!bot tugas <matkul> <catatan>`'
          );
        }
        break;
      }

      case 'gantijam':
      case 'ganti-jam':
      case 'ubahjam': {
        await handleKuliahCommand(rawText, ['!bot', 'kuliah', 'gantijam', ...args.slice(2)], messageInfo, reply, isAdmin, sock);
        break;
      }

      case 'kuliah': {
        await handleKuliahCommand(rawText, args, messageInfo, reply, isAdmin, sock);
        break;
      }

      case 'tugas': {
        await handleTugasCommand(rawText, args, reply, { sock, messageInfo });
        break;
      }

      case 'spin':
      case 'acak': {
        await handleSpinCommand(rawText, args, messageInfo, reply);
        break;
      }

      case 'minggu-tenang':
      case 'sweat-week': {
        await handleMingguTenangCommand(rawText, args, messageInfo, reply, isAdmin, sock);
        break;
      }

      case 'ujian':
      case 'uts':
      case 'uas': {
        await handleUjianCommand(rawText, args, messageInfo, reply, isAdmin, sock);
        break;
      }

      case 'pan': {
        await handlePanCommand(rawText, messageInfo, reply, isAdmin);
        break;
      }

      default: {
        await reply(`❓ Perintah \`!bot ${subCmd}\` tidak dikenali. Ketik \`!bot menu\` untuk melihat daftar perintah.`);
        break;
      }
    }
  } catch (err) {
    console.error('[COMMAND ERROR]', err);
    await reply(`❌ Terjadi kesalahan saat memproses perintah:\n_${err.message}_`);
  }
}

export function formatLmsCourseBySection(courseName, items = []) {
  const sections = [];
  const sectionMap = new Map();

  for (const it of items) {
    const secName = (it.section_name || it.sectionName || 'Umum').trim();
    if (!sectionMap.has(secName)) {
      const bucket = { name: secName, materi: [], tugas: [], video: [] };
      sectionMap.set(secName, bucket);
      sections.push(bucket);
    }
    const bucket = sectionMap.get(secName);
    const t = String(it.item_type || it.itemType || 'resource').toLowerCase();
    if (t === 'assign') bucket.tugas.push(it);
    else if (t === 'url') bucket.video.push(it);
    else bucket.materi.push(it);
  }

  const itemsMap = new Map();
  let counter = 1;
  const blocks = [];

  for (const sec of sections) {
    const lines = [`*${sec.name}*`];
    if (sec.materi.length > 0) {
      lines.push('Materi:');
      for (const it of sec.materi) {
        itemsMap.set(counter, it);
        lines.push(`${counter}. ${it.title}`);
        counter++;
      }
    }
    if (sec.tugas.length > 0) {
      lines.push('Tugas:');
      for (const it of sec.tugas) {
        itemsMap.set(counter, it);
        lines.push(`${counter}. ${it.title}`);
        counter++;
      }
    }
    if (sec.video.length > 0) {
      lines.push('Video:');
      for (const it of sec.video) {
        itemsMap.set(counter, it);
        lines.push(`${counter}. ${it.title}`);
        counter++;
      }
    }
    if (lines.length > 1) {
      blocks.push(lines.join('\n'));
    }
  }

  const text =
    `📚 *LMS UNIKOM — ${courseName}*\n\n` +
    `${blocks.join('\n\n')}\n\n` +
    `_Balas pesan ini dengan angka (misal: 1 atau 1, 3) untuk mengunduh file / ambil link._`;

  return { text, itemsMap };
}

export async function handlePanCommand(rawText, messageInfo, reply, isAdmin = false) {
  const aiPerm = await recipientService.checkWaAiPermission({
    isGroup: messageInfo.isGroup,
    groupJid: messageInfo.groupJid,
    senderNumber: messageInfo.senderNumber,
    isAdmin
  });
  if (!aiPerm.groupAllowed) {
    await reply('🔒 Fitur AI WhatsApp dinonaktifkan untuk grup/kontak ini di menu *Kelola Pesan*.');
    return;
  }

  const promptTextRaw = String(rawText || '').replace(/^!bot\s+pan\b\s*/i, '').trim();
  let attachment = null;
  try {
    attachment = await downloadImageFromMessage(messageInfo.rawMsg);
  } catch (dlErr) {
    console.warn('[AI WA MEDIA ERROR]', dlErr.message);
  }

  // Daftar materi LMS terbuka untuk semua mahasiswa di grup (tidak perlu Admin)
  const lmsListMatch = !attachment && promptTextRaw.match(/^(?:(?:coba|tolong)\s+)?(?:liat(?:in|kan)?|cek|tampil(?:kan)?|buka|list|daftar)?\s*lms(?:\s+(?:matkul|mata\s+kuliah))?\s+(.+)$/i);
  if (lmsListMatch && lmsListMatch[1]) {
    const elapsedLms = Date.now() - lastPanUsedAt;
    if (elapsedLms < PAN_COOLDOWN_MS) {
      const remainingSec = Math.ceil((PAN_COOLDOWN_MS - elapsedLms) / 1000);
      await reply(`⏳ Tunggu *${remainingSec} detik* lagi sebelum menggunakan perintah ini kembali.`);
      return;
    }
    lastPanUsedAt = Date.now();
    try {
      const found = await integrationService.findLmsCourseMaterials(lmsListMatch[1].trim(), messageService);
      if (found && found.items && found.items.length > 0) {
        const { text, itemsMap } = formatLmsCourseBySection(found.courseName, found.items);
        const sentMsg = await reply(text);
        if (sentMsg?.key?.id && itemsMap.size > 0) {
          recentLmsListReplies.set(sentMsg.key.id, {
            requesterNumber: messageInfo.senderNumber,
            createdAt: Date.now(),
            itemsMap
          });
        }
        return;
      }
    } catch (err) {
      console.warn('[LMS LIST QUERY]', err.message);
    }
  }

  if (!aiPerm.generalPanAllowed) {
    await reply('🔒 Perintah `!bot pan` (non-LMS) khusus untuk Admin / kontak dengan izin AI di menu Kelola Pesan.');
    return;
  }

  const elapsed = Date.now() - lastPanUsedAt;
  if (elapsed < PAN_COOLDOWN_MS) {
    const remainingSec = Math.ceil((PAN_COOLDOWN_MS - elapsed) / 1000);
    await reply(`⏳ Tunggu *${remainingSec} detik* lagi sebelum menggunakan \`!bot pan\` kembali.`);
    return;
  }

  if (!promptTextRaw && !attachment) {
    await reply(
      `🤖 *Asisten AI Kelas (!bot pan)*\n` +
      `AI Umum khusus Admin · LMS terbuka untuk semua · Jeda 10 detik\n\n` +
      `*Contoh penggunaan:*\n` +
      `• \`!bot pan liatin lms matkul algo\`\n` +
      `• \`!bot pan jadwal kuliah hari ini & ujian terdekat\`\n` +
      `• Kirim / balas foto jadwal UTS atau jadwal kuliah dengan caption \`!bot pan masukkan ke database\``
    );
    return;
  }

  const aiConfig = await aiService.getAIConfig(messageService);
  const apiKey = await aiService.getProviderApiKey(aiConfig.provider, messageService);
  if (!apiKey && aiConfig.provider !== 'custom') {
    await reply(`⚠️ API Key AI (*${aiConfig.provider}*) belum diatur. Silakan atur di Web Dashboard -> menu AI.`);
    return;
  }

  lastPanUsedAt = Date.now();
  const userMessage = promptTextRaw || 'Tolong baca foto jadwal ini dan ekstrak datanya sesuai format JSON.';

  // Refresh LMS secara langsung jika ditanya soal LMS/materi dan scan terakhir > 2 menit lalu (maks 6 detik)
  let liveNote = '';
  let liveNewItems = [];
  if (/\b(lms|materi|tugas|matkul|pertemuan|link)\b/i.test(userMessage) && Date.now() - lastLiveLmsScanAt > 2 * 60 * 1000) {
    try {
      const hasWebLms = Boolean(
        (await messageService.getSetting('lms_session_cookie', '')) ||
        (await messageService.getSetting('lms_web_username_enc', ''))
      );
      if (hasWebLms) {
        const scan = await Promise.race([
          integrationService.scanLmsMaterials(messageService),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 6000))
        ]);
        lastLiveLmsScanAt = Date.now();
        if (scan?.newItems?.length > 0) {
          liveNewItems = scan.newItems;
          liveNote = `[TEMUAN BARU LMS LIVE]:\n` +
            scan.newItems.slice(0, 15).map(it => `- [${it.itemType.toUpperCase()}] ${it.courseName}: ${it.title}${it.url ? ` (${it.url})` : ''}`).join('\n') +
            '\n\n';
        }
      }
    } catch (_) {
      // Gunakan cache DB lms_seen_items bila scan live timeout/gagal
    }
  }

  const systemPrompt = await aiService.buildClassSystemContext({
    kasService,
    jadwalService,
    formatter,
    messageService,
    integrationService,
    strictClassOnly: true,
    lmsMaterialsLimit: 80
  });

  const rawReply = await aiService.chatWithProvider({
    provider: aiConfig.provider,
    model: aiConfig.model,
    apiKey,
    customUrl: aiConfig.customUrl,
    systemPrompt,
    history: [],
    userMessage: `${liveNote}${userMessage}`,
    attachment
  });

  const { cleanText: afterExams, exams } = aiService.extractExamsFromResponse(rawReply);
  const { cleanText: finalText, schedules } = aiService.extractSchedulesFromResponse(afterExams);

  const textToSend = formatter.formatMarkdownToWhatsApp(finalText || '✅ Pembacaan selesai.');
  const sentMsg = await reply(textToSend);

  let savedAsLmsList = false;
  if (sentMsg?.key?.id && /\d+[\.\)]\s+/.test(textToSend)) {
    try {
      const dbItems = await integrationService.getRecentLmsMaterials(120);
      const candidates = [...liveNewItems, ...(dbItems || [])];
      const itemsMap = buildLmsNumberedMap(textToSend, candidates);
      if (itemsMap.size > 0) {
        savedAsLmsList = true;
        recentLmsListReplies.set(sentMsg.key.id, {
          requesterNumber: messageInfo.senderNumber,
          createdAt: Date.now(),
          itemsMap
        });
        if (recentLmsListReplies.size > 80) {
          const oldestKey = recentLmsListReplies.keys().next().value;
          if (oldestKey) recentLmsListReplies.delete(oldestKey);
        }
      }
    } catch (_) { }
  }

  // Aktifkan juga rantai multi-reply untuk semua jawaban penjelasan AI dari !bot pan
  if (sentMsg?.key?.id && !savedAsLmsList && exams.length === 0 && schedules.length === 0) {
    recordSentLmsDoc(sentMsg.key.id, {
      isAiThread: true,
      courseId: '',
      title: 'Diskusi AI Kelas',
      courseName: 'Asisten AI',
      extracted: { kind: 'text', text: '', attachment: null },
      history: [
        { role: 'user', content: userMessage },
        { role: 'assistant', content: textToSend }
      ]
    });
  }

  if (exams.length > 0 || schedules.length > 0) {
    const sessionKey = `${messageInfo.fromJid}_${messageInfo.senderNumber}`;
    pendingAmbiguousSessions.set(sessionKey, {
      type: 'ai_db_confirm',
      createdAt: Date.now(),
      exams,
      schedules
    });

    const summaryLines = [];
    exams.forEach((ex, i) => {
      summaryLines.push(`${i + 1}. [UJIAN ${ex.exam_type.toUpperCase()}] *${ex.course_name}* (${ex.exam_date} ${ex.start_time}-${ex.end_time}, ${ex.room})`);
    });
    schedules.forEach((sc, i) => {
      summaryLines.push(`${exams.length + i + 1}. [KULIAH ${sc.day_of_week.toUpperCase()}] *${sc.course_name}* (${sc.start_time}-${sc.end_time}${sc.note ? ', ' + sc.note : ''})`);
    });

    await reply(
      `📦 *DATA TERDETEKSI UNTUK DATABASE*\n\n` +
      `${summaryLines.slice(0, 12).join('\n')}${summaryLines.length > 12 ? `\n_...dan ${summaryLines.length - 12} data lainnya_` : ''}\n\n` +
      `👉 Balas *ya* (atau *1*) untuk simpan ke database, atau ketik *batal*.`
    );
  }
}

export async function handleLmsNumberReply(sock, messageInfo, stanzaId, isAdmin = false) {
  const { rawText, fromJid, senderNumber } = messageInfo;
  const reply = async (text) => {
    try {
      return await sock.sendMessage(fromJid, { text }, { quoted: messageInfo.rawMsg });
    } catch (_) {
      return await sock.sendMessage(fromJid, { text });
    }
  };

  const entry = recentLmsListReplies.get(stanzaId);
  if (!entry) return false;

  const nums = Array.from(new Set(
    String(rawText || '')
      .split(/[\s,]+/)
      .map(n => parseInt(n.trim(), 10))
      .filter(n => Number.isInteger(n) && n > 0)
  )).slice(0, 5);

  if (nums.length === 0) return false;

  const maxMb = Number(await messageService.getSetting('lms_max_file_mb', '25')) || 25;
  const maxBytes = maxMb * 1024 * 1024;
  let session;
  try {
    session = await integrationService.ensureValidMoodleSession(messageService);
  } catch (err) {
    await reply(`❌ Sesi LMS tidak aktif: ${err.message}`);
    return true;
  }

  for (const num of nums) {
    const item = entry.itemsMap.get(num);
    if (!item) {
      await reply(`⚠️ Nomor *${num}* tidak ada di daftar materi tersebut.`);
      continue;
    }

    const courseName = item.course_name || item.courseName || 'LMS UNIKOM';
    const itemType = String(item.item_type || item.itemType || 'resource').toLowerCase();

    if (itemType === 'url' || !item.url) {
      await reply(`🔗 *${item.title}*\nMatkul: ${courseName}\nLink: ${item.url || '-'}`);
      continue;
    }

    try {
      const dl = await integrationService.downloadMoodleFile(item.url, session.cookie, maxBytes);
      if (!dl.tooLarge && !dl.isHtmlPage && dl.buffer) {
        const sentDoc = await sock.sendMessage(fromJid, {
          document: dl.buffer,
          fileName: dl.fileName,
          mimetype: dl.mimetype,
          caption: `📄 *${item.title}*\nMatkul: ${courseName}\n\n_Reply file ini jika ada materi yang ingin ditanyakan ke AI._`
        }, { quoted: messageInfo.rawMsg });
        const extracted = integrationService.extractDocumentForAi({
          buffer: dl.buffer,
          fileName: dl.fileName,
          mimetype: dl.mimetype
        });
        recordSentLmsDoc(sentDoc?.key?.id, {
          courseId: item.course_id || item.courseId || '',
          title: item.title,
          courseName,
          fileName: dl.fileName,
          url: item.url,
          extracted
        });
      } else {
        const note = dl.tooLarge
          ? `_(Ukuran file ${(dl.sizeBytes / (1024 * 1024)).toFixed(1)} MB melebihi batas ${maxMb} MB)_`
          : `_(Buka langsung di LMS untuk melihat halaman/tugas ini)_`;
        await reply(`📌 *${item.title}*\nMatkul: ${courseName}\nLink: ${dl.finalUrl || item.url}\n${note}`);
      }
    } catch (dlErr) {
      await reply(`⚠️ Gagal mengunduh *${item.title}*:\nLink: ${item.url}\n_(${dlErr.message})_`);
    }
  }

  return true;
}

export async function handleMaterialQuestionReply(sock, messageInfo, stanzaId) {
  const { rawText, fromJid, isGroup, groupJid, senderNumber } = messageInfo;
  const reply = async (text) => {
    try {
      return await sock.sendMessage(fromJid, { text }, { quoted: messageInfo.rawMsg });
    } catch (_) {
      return await sock.sendMessage(fromJid, { text });
    }
  };

  const isPrivateAdmin = !isGroup ? await isUserAdmin(sock, messageInfo) : false;
  const aiPerm = await recipientService.checkWaAiPermission({
    isGroup,
    groupJid,
    senderNumber,
    isAdmin: isPrivateAdmin
  });
  if (!aiPerm.groupAllowed) {
    return false;
  }

  const elapsed = Date.now() - lastPanUsedAt;
  if (elapsed < PAN_COOLDOWN_MS) {
    const remainingSec = Math.ceil((PAN_COOLDOWN_MS - elapsed) / 1000);
    await reply(`⏳ Tunggu *${remainingSec} detik* lagi sebelum bertanya ke AI.`);
    return true;
  }

  const aiConfig = await aiService.getAIConfig(messageService);
  const apiKey = await aiService.getProviderApiKey(aiConfig.provider, messageService);
  if (!apiKey && aiConfig.provider !== 'custom') {
    await reply(`⚠️ API Key AI (*${aiConfig.provider}*) belum diatur di Web Dashboard -> menu AI.`);
    return true;
  }

  let imageAttachment = null;
  try {
    imageAttachment = await downloadImageFromMessage(messageInfo.rawMsg);
  } catch (_) { }

  let docMeta = recentLmsDocs.get(stanzaId) || null;

  // Kasus 1: User me-reply pesan daftar LMS
  if (!docMeta && recentLmsListReplies.has(stanzaId)) {
    const listEntry = recentLmsListReplies.get(stanzaId);
    const numMatch = rawText.match(/\b(?:no|nomor|nomer|#)?\s*(\d+)\b/i);
    if (!numMatch && !imageAttachment) {
      await reply('ℹ️ Sebutkan nomor materinya ya, contoh: *1 jelasin poin pentingnya*.');
      return true;
    }

    const firstItem = listEntry.itemsMap.values().next().value;
    const pickedItem = numMatch ? listEntry.itemsMap.get(parseInt(numMatch[1], 10)) : firstItem;
    if (numMatch && !pickedItem) {
      await reply(`⚠️ Nomor *${numMatch[1]}* tidak ada di daftar materi tersebut.`);
      return true;
    }

    const targetItem = pickedItem || firstItem;
    const courseId = targetItem?.course_id || targetItem?.courseId || '';
    const courseName = targetItem?.course_name || targetItem?.courseName || 'LMS UNIKOM';
    const maxMb = Number(await messageService.getSetting('lms_max_file_mb', '25')) || 25;
    let extracted = { kind: 'text', text: '', attachment: null };

    if (!imageAttachment && targetItem?.url && String(targetItem.item_type || targetItem.itemType || 'resource').toLowerCase() !== 'url') {
      try {
        const session = await integrationService.ensureValidMoodleSession(messageService);
        const dl = await integrationService.downloadMoodleFile(targetItem.url, session.cookie, maxMb * 1024 * 1024);
        if (!dl.tooLarge && !dl.isHtmlPage && dl.buffer) {
          extracted = integrationService.extractDocumentForAi({
            buffer: dl.buffer,
            fileName: dl.fileName,
            mimetype: dl.mimetype
          });
        }
      } catch (_) { }
    }

    docMeta = {
      courseId,
      title: targetItem?.title || courseName,
      courseName,
      fileName: targetItem?.title || courseName,
      url: targetItem?.url,
      extracted
    };
  }

  // Kasus 2: Fallback jika dokumen bot dikirim sebelum server restart -> unduh langsung dari quoted message WA
  if (!docMeta) {
    try {
      const dlWa = await downloadDocumentFromQuotedMessage(messageInfo.rawMsg);
      if (dlWa) {
        const extracted = integrationService.extractDocumentForAi(dlWa);
        docMeta = {
          courseId: '',
          title: dlWa.fileName,
          courseName: 'Materi LMS',
          fileName: dlWa.fileName,
          extracted
        };
        recordSentLmsDoc(stanzaId, docMeta);
      }
    } catch (_) { }
  }

  // Kasus 2b: Fallback jika jawaban teks AI dikirim sebelum server restart -> ambil teks pesan bot yang di-quote
  if (!docMeta && messageInfo.quotedBotText) {
    docMeta = {
      isAiThread: true,
      courseId: '',
      title: 'Diskusi Lanjutan AI',
      courseName: 'Asisten AI',
      extracted: { kind: 'text', text: '', attachment: null },
      history: [
        { role: 'assistant', content: String(messageInfo.quotedBotText).slice(0, 6000) }
      ]
    };
  }

  if (!docMeta) return false;

  lastPanUsedAt = Date.now();
  let ext = docMeta.extracted || { kind: 'text', text: '', attachment: null };

  // Jika user mengirim foto soal saat reply, gabungkan seluruh materi (.pptx/.docx) di matkul tersebut
  if (imageAttachment && docMeta.courseId) {
    try {
      const combinedText = await integrationService.getCombinedCourseMaterialsText(docMeta.courseId, messageService);
      if (combinedText) {
        ext = { kind: 'text', text: combinedText, attachment: null };
      }
    } catch (_) { }
  }

  const baseSystemPrompt = await aiService.buildClassSystemContext({
    kasService,
    jadwalService,
    formatter,
    messageService,
    integrationService,
    strictClassOnly: true,
    lmsMaterialsLimit: 30
  });

  const prevHistory = Array.isArray(docMeta.history) ? docMeta.history.slice(-16) : [];
  let systemPrompt = baseSystemPrompt;
  if (ext.text) {
    systemPrompt += `\n\nREFERENSI ISI MATERI KULIAH YANG SEDANG DIBAHAS (${docMeta.title} - ${docMeta.courseName || 'LMS'}):\n${ext.text}`;
  } else if (ext.kind === 'unsupported') {
    systemPrompt += `\n\nREFERENSI MATERI: ${docMeta.title} (${docMeta.fileName || ''}) - format biner belum bisa diekstrak langsung, jelaskan berdasarkan topik judul & diskusi sebelumnya.`;
  }

  const cleanQuestion = rawText.trim();
  const userPrompt = imageAttachment
    ? `[PERMINTAAN / SOAL DARI FOTO]:\n${cleanQuestion}\nKerjakan dan jelaskan langkahnya secara lengkap sesuai referensi materi kuliah.`
    : cleanQuestion;

  const answer = await aiService.chatWithProvider({
    provider: aiConfig.provider,
    model: aiConfig.model,
    apiKey,
    customUrl: aiConfig.customUrl,
    systemPrompt,
    history: prevHistory,
    userMessage: userPrompt,
    attachment: imageAttachment || (prevHistory.length === 0 ? ext.attachment : null) || null
  });

  const formattedAnswer = formatter.formatMarkdownToWhatsApp(answer);
  const sentReply = await reply(formattedAnswer);

  // Simpan balasan AI ke recentLmsDocs agar mahasiswa bisa terus multi-reply panjang ke bawah
  if (sentReply?.key?.id) {
    const nextHistory = [
      ...prevHistory,
      { role: 'user', content: cleanQuestion },
      { role: 'assistant', content: answer }
    ].slice(-16);

    recordSentLmsDoc(sentReply.key.id, {
      ...docMeta,
      isAiThread: true,
      extracted: ext,
      history: nextHistory
    });
  }
  return true;
}

export default {
  handleCommand
};
