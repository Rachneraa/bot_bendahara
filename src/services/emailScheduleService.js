import aiService from './aiService.js';
import jadwalService from './jadwalService.js';
import messageService from './messageService.js';
import { formatTime, getIndonesianDayName } from '../utils/formatter.js';

const INDONESIAN_DAYS = ['minggu', 'senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu'];

export function toJakartaYmd(dateInput = new Date()) {
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
}

export function addDaysYmd(ymd, days) {
  const [y, m, d] = String(ymd || '').split('-').map(Number);
  if (!y || !m || !d) return '';
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export function getDayNameFromYmd(ymd) {
  const [y, m, d] = String(ymd || '').split('-').map(Number);
  if (!y || !m || !d) return '';
  const dt = new Date(Date.UTC(y, m - 1, d));
  return INDONESIAN_DAYS[dt.getUTCDay()] || '';
}

/**
 * Ekstrak blok metadata standar email broadcast UNIKOM:
 * Dari : <Nama Dosen>
 * Mata Kuliah : <Nama Matkul>
 * Kelas : <Kelas>
 */
export function extractUnikomMeta(body = '') {
  const text = String(body || '');
  const pick = (label) => {
    const m = text.match(new RegExp(`${label}\\s*:\\s*([^\\r\\n]+)`, 'i'));
    return m ? m[1].replace(/\s+/g, ' ').trim() : '';
  };

  return {
    lecturer: pick('Dari'),
    courseName: pick('Mata Kuliah'),
    className: pick('Kelas')
  };
}

/**
 * Deteksi apakah subjek/isi email (di luar footer metadata UNIKOM) secara spesifik ditujukan
 * hanya untuk kelas lain (mis. "Praktikum IF-1 Hari Ini"), bukan IF-4.
 * Pengecualian: tetap lolos jika IF-4 ikut disebut ATAU terdapat kata penggabungan kelas
 * seperti "digabung", "gabung", "bersama", "bareng", "join", "disatukan".
 */
export function detectOtherClassEmail({ subject = '', body = '' } = {}) {
  const cleanBody = stripUnikomMetaFromBody(body);
  const text = `${String(subject || '')}\n${cleanBody}`;
  const matches = [...text.matchAll(/\bIF[\s-]*(\d{1,2})\b/gi)];

  if (matches.length === 0) {
    return { isOtherClass: false, isMergedClass: false, mentionedClasses: [], reason: '' };
  }

  const nums = [...new Set(matches.map(m => parseInt(m[1], 10)).filter(n => !Number.isNaN(n)))];
  if (nums.includes(4)) {
    return { isOtherClass: false, isMergedClass: false, mentionedClasses: nums, reason: '' };
  }

  const hasMergePhrase = /\b(?:gabung|digabung|menggabungkan|gabungan|bersama|bareng|join|disatukan|satukan)\b/i.test(text);
  if (hasMergePhrase) {
    return { isOtherClass: false, isMergedClass: true, mentionedClasses: nums, reason: '' };
  }

  const labels = nums.map(n => `IF-${n}`).join(', ');
  return {
    isOtherClass: true,
    isMergedClass: false,
    mentionedClasses: nums,
    reason: `Email ditujukan untuk kelas ${labels}, bukan IF-4.`
  };
}

/**
 * Validasi pengirim & kelas untuk mencegah mahasiswa/spam mengubah jadwal.
 */
export function validateEmailScheduleEligibility({ from = '', subject = '', body = '' }) {
  const fromLow = String(from || '').toLowerCase();
  const meta = extractUnikomMeta(body);

  if (fromLow.includes('@mahasiswa.unikom.ac.id')) {
    return { eligible: false, meta, reason: 'Pengirim berasal dari domain mahasiswa (@mahasiswa.unikom.ac.id).' };
  }

  const classCheck = detectOtherClassEmail({ subject, body });
  if (classCheck.isOtherClass) {
    return { eligible: false, meta, reason: classCheck.reason };
  }

  const hasOfficialDomain =
    fromLow.includes('donotreply@info.unikom.ac.id') ||
    /@(?:[a-z0-9-]+\.)?unikom\.ac\.id\b/i.test(fromLow);
  const hasUnikomSignature = Boolean(meta.lecturer && meta.courseName);

  if (!hasOfficialDomain && !hasUnikomSignature) {
    return {
      eligible: false,
      meta,
      reason: 'Email bukan dari pengirim resmi UNIKOM dan tidak memiliki blok metadata Dari / Mata Kuliah.'
    };
  }

  if (meta.className) {
    const normClass = meta.className.toUpperCase().replace(/\s+/g, '');
    if (!normClass.includes('IF-4') && !normClass.includes('IF4')) {
      return {
        eligible: false,
        meta,
        reason: `Metadata Kelas "${meta.className}" bukan kelas IF-4.`
      };
    }
  }

  return { eligible: true, meta, reason: 'Pengirim/metadata UNIKOM terverifikasi.' };
}

function parseJsonFromAi(rawText = '') {
  const cleaned = String(rawText || '')
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Respons AI tidak mengandung JSON valid.');
  }
  return JSON.parse(cleaned.slice(start, end + 1));
}

function normalizeTimeStr(val = '', fallback = '') {
  const m = String(val || '').match(/(\d{1,2})[:.](\d{2})/);
  if (!m) return fallback;
  const hh = String(Math.min(23, Math.max(0, parseInt(m[1], 10)))).padStart(2, '0');
  const mm = String(Math.min(59, Math.max(0, parseInt(m[2], 10)))).padStart(2, '0');
  return `${hh}:${mm}:00`;
}

function timeToMinutes(timeStr = '') {
  const [h, m] = String(timeStr || '').split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

function addMinutesToTimeStr(timeStr = '08:00:00', deltaMinutes = 90) {
  const startMins = timeToMinutes(timeStr);
  if (startMins === null) return timeStr;
  const total = Math.min(23 * 60 + 59, Math.max(0, startMins + deltaMinutes));
  const hh = String(Math.floor(total / 60)).padStart(2, '0');
  const mm = String(total % 60).padStart(2, '0');
  return `${hh}:${mm}:00`;
}

function resolveRescheduleTimes(schedule, parsed = {}) {
  const cleanStart = normalizeTimeStr(parsed.start_time, schedule.start_time);
  const rawEnd = normalizeTimeStr(parsed.end_time, '');
  const origStartMin = timeToMinutes(schedule.start_time);
  const origEndMin = timeToMinutes(schedule.end_time);
  const origDuration = (origStartMin !== null && origEndMin !== null && origEndMin > origStartMin)
    ? (origEndMin - origStartMin)
    : 90;

  let cleanEnd = rawEnd;
  const parsedStartMin = timeToMinutes(cleanStart);
  const parsedEndMin = rawEnd ? timeToMinutes(rawEnd) : null;
  if (!cleanEnd || parsedEndMin === null || parsedStartMin === null || parsedEndMin <= parsedStartMin) {
    cleanEnd = addMinutesToTimeStr(cleanStart, origDuration);
  }
  return { cleanStart, cleanEnd };
}

export function buildScheduleChangeGroupMessage({ action, schedules, parsed, meta }) {
  const names = schedules.map(s => `*${s.course_name}* (${s.day_of_week.toUpperCase()} ${formatTime(s.start_time)}-${formatTime(s.end_time)})`).join('\n• ');
  const dosen = meta?.lecturer || schedules[0]?.lecturer || 'Dosen Pengampu';

  if (action === 'batal') {
    return (
      `📢 *INFO PERUBAHAN JADWAL KULIAH (DIBATALKAN)*\n\n` +
      `Berdasarkan email dosen *${dosen}*:\n` +
      `• ${names}\n` +
      `📅 Tanggal: *${parsed.target_date}*\n` +
      `❌ Status: *DIBATALKAN / DITIADAKAN*\n` +
      `📝 Keterangan: ${parsed.reason || 'Dosen berhalangan hadir'}\n\n` +
      `_Jadwal harian dan pengingat otomatis telah disesuaikan._`
    );
  }

  if (action === 'online') {
    const first = schedules[0];
    const timeLine = (parsed.start_time && parsed.end_time && first)
      ? `🕧 Jam: ~${formatTime(first.start_time)}-${formatTime(first.end_time)}~ → *${parsed.start_time} s.d ${parsed.end_time} WIB*\n`
      : '';
    return (
      `📢 *INFO PERUBAHAN JADWAL KULIAH (DARING / ONLINE)*\n\n` +
      `Berdasarkan email dosen *${dosen}*:\n` +
      `• ${names}\n` +
      `📅 Tanggal: *${parsed.target_date}*\n` +
      timeLine +
      `💻 Status: *KULIAH ONLINE (DARING)*\n` +
      `🔗 Info/Waktu: ${parsed.online_info || 'Dilaksanakan secara online'}\n\n` +
      `_Jadwal harian dan pengingat otomatis telah disesuaikan._`
    );
  }

  if (action === 'ganti_jam') {
    const first = schedules[0];
    const oldTime = first ? `~${formatTime(first.start_time)}-${formatTime(first.end_time)}~ → ` : '';
    const reasonLine = parsed.reason ? `📝 Keterangan: ${parsed.reason}\n` : '';
    return (
      `📢 *INFO PERUBAHAN JADWAL KULIAH (GANTI JAM)*\n\n` +
      `Berdasarkan email dosen *${dosen}*:\n` +
      `• ${names}\n` +
      `📅 Tanggal: *${parsed.target_date}*\n` +
      `🕧 Jam: ${oldTime}*${parsed.start_time || '-'} s.d ${parsed.end_time || '-'} WIB*\n` +
      `📍 Lokasi: ${first?.note || 'Sesuai jadwal'}\n` +
      reasonLine +
      `\n_Jadwal harian dan pengingat otomatis telah disesuaikan._`
    );
  }

  return (
    `📢 *INFO PERUBAHAN JADWAL KULIAH (PINDAH JADWAL)*\n\n` +
    `Berdasarkan email dosen *${dosen}*:\n` +
    `• ${names}\n` +
    `📅 Tanggal Pengganti: *${parsed.target_date}* (${String(parsed.new_day || '').toUpperCase()})\n` +
    `🕧 Jam: *${parsed.start_time || '-'} s.d ${parsed.end_time || '-'} WIB*\n` +
    `📍 Lokasi: *${parsed.new_location || 'Sesuai info dosen'}*\n\n` +
    `_Jadwal harian dan pengingat otomatis telah disesuaikan._`
  );
}

export function stripUnikomMetaFromBody(body = '') {
  const text = String(body || '');
  const meta = extractUnikomMeta(text);
  if (meta.courseName || meta.className) {
    return text
      .replace(/\s*Dari\s*:[^\r\n]+(?:\s*Mata Kuliah\s*:[^\r\n]+)?(?:\s*Kelas\s*:[^\r\n]+)?\s*$/i, '')
      .replace(/\s*Mata Kuliah\s*:[^\r\n]+(?:\s*Kelas\s*:[^\r\n]+)?\s*$/i, '')
      .replace(/\s*Kelas\s*:[^\r\n]+\s*$/i, '')
      .trim();
  }
  return text.trim();
}

export function formatGmailWhatsappMessage(em = {}, adminScheduleNote = '') {
  const meta = extractUnikomMeta(em.body || '');
  const cleanBody = stripUnikomMetaFromBody(em.body || '');
  const senderDisplay = meta.lecturer || em.from || '-';
  const subjectDisplay = em.subject || '(Tanpa Subjek)';

  const headerLines = [
    `📩 *GUYSS ADA EMAIL MASUK* 📩`,
    ``,
    `👥 Dari : ${senderDisplay}`
  ];
  if (meta.courseName) headerLines.push(`📚 Mata Kuliah : ${meta.courseName}`);
  if (meta.className) headerLines.push(`📍 Kelas : ${meta.className}`);
  headerLines.push(`📌 Subjek : ${subjectDisplay}`);

  const bodySection = cleanBody ? `\n\n📭 *ISI EMAIL:*\n${cleanBody}` : '';
  return `${headerLines.join('\n')}${bodySection}${adminScheduleNote || ''}`;
}

export function buildScheduleChangeAdminNote({ action, schedules, parsed }) {
  const listStr = schedules.map(s => `${s.course_name} (${s.day_of_week})`).join(', ');
  const firstCourse = schedules[0]?.course_name || 'matkul';
  return (
    `⚡ *Auto-Update Jadwal Diterapkan:*\n` +
    `• Aksi: *${action.toUpperCase()}*\n` +
    `• Matkul: *${listStr}*\n` +
    `• Tanggal Target: ${parsed.target_date}\n` +
    `• Koreksi jika keliru: \`!bot kuliah normal ${firstCourse}\``
  );
}

/**
 * Analisis email menggunakan AI aktif terhadap daftar jadwal database.
 */
export async function analyzeEmailScheduleChange(msgSvc = messageService, {
  from = '',
  subject = '',
  date = '',
  body = '',
  referenceDateStr = ''
} = {}) {
  const eligibility = validateEmailScheduleEligibility({ from, subject, body });
  const todayStr = referenceDateStr && /^\d{4}-\d{2}-\d{2}$/.test(referenceDateStr)
    ? referenceDateStr
    : toJakartaYmd(new Date());
  const maxDateStr = addDaysYmd(todayStr, 7);

  if (!eligibility.eligible) {
    return {
      eligible: false,
      eligibilityReason: eligibility.reason,
      meta: eligibility.meta,
      todayStr,
      maxDateStr,
      parsed: { action: 'none', schedule_ids: [], target_date: '', confidence: 0, summary: eligibility.reason },
      willApply: false,
      applyReason: eligibility.reason
    };
  }

  const allSchedules = await jadwalService.getAllSchedules(true);
  if (!allSchedules.length) {
    return {
      eligible: true,
      eligibilityReason: eligibility.reason,
      meta: eligibility.meta,
      todayStr,
      maxDateStr,
      parsed: { action: 'none', schedule_ids: [], target_date: '', confidence: 0, summary: 'Tidak ada jadwal aktif di database.' },
      willApply: false,
      applyReason: 'Tidak ada jadwal aktif di database.'
    };
  }

  const aiConfig = await aiService.getAIConfig(msgSvc);
  const apiKey = await aiService.getProviderApiKey(aiConfig.provider, msgSvc);
  if (!apiKey && aiConfig.provider !== 'custom') {
    throw new Error(`API Key AI (${aiConfig.provider}) belum diatur.`);
  }

  const emailSentYmd = date ? (toJakartaYmd(date) || todayStr) : todayStr;
  const emailSentDay = getDayNameFromYmd(emailSentYmd) || getIndonesianDayName(new Date());
  const todayDay = getDayNameFromYmd(todayStr) || getIndonesianDayName(new Date());

  const schedulesSlim = allSchedules.map(s => ({
    id: s.id,
    day_of_week: s.day_of_week,
    start_time: formatTime(s.start_time),
    end_time: formatTime(s.end_time),
    course_name: s.course_name,
    lecturer: s.lecturer,
    note: s.note || ''
  }));

  const systemPrompt = `Kamu adalah parser presisi untuk mendeteksi pengumuman perubahan jadwal kuliah dari email dosen UNIKOM.
Tugasmu: analisis apakah email benar-benar menyatakan kelas dibatalkan/ditiadakan ("batal"), dialihkan menjadi kuliah daring/online ("online"), hanya digeser jamnya pada hari & ruang yang sama ("ganti_jam"), atau dipindah hari/ruangnya ("pindah").
Jika email hanya pengumuman umum (misal materi, salam, tugas biasa, workshop, presensi, atau tidak mengubah pelaksanaan kelas), WAJIB kembalikan action "none".

Aturan penting:
1. Pastikan target kelasnya benar-benar kelas IF-4:
   - ABAIKAN footer otomatis "Kelas : IF-4/S1/I" jika subjek atau isi email secara jelas hanya ditujukan untuk kelas lain (misal "Praktikum IF-1 Hari Ini" atau "untuk kelas IF-2") tanpa menyebut IF-4 dan tanpa menyebut penggabungan kelas dengan IF-4. Dalam kasus kelas lain tersebut, WAJIB kembalikan action "none"!
   - Jika email menyebut penggabungan kelas (misal "digabung dengan kelas IF-1" atau "bersama IF-1"), tetap proses sebagai jadwal IF-4.
2. Cocokkan mata kuliah & dosen pada email terhadap daftar "schedules" secara KETAT:
   - Jika email menyebut kata "praktikum", HANYA pilih jadwal praktikum yang sesuai (jangan masukkan jadwal teori).
   - Jika email menyebut kata "teori" saja, HANYA pilih jadwal teori.
   - Jika email menyebut hari spesifik seperti "hari ini", "besok", atau nama hari (Senin/Selasa/Rabu/dst), HANYA pilih jadwal yang jatuh pada hari target tersebut (kecuali email secara eksplisit menyebut "baik teori maupun praktikum" atau "minggu ini" tanpa membatasi ke 1 pertemuan).
3. Hitung "target_date" (YYYY-MM-DD) berdasarkan "email_sent_date" (${emailSentYmd}, hari ${emailSentDay}):
   - Contoh: jika email dikirim Senin 21 Des dan menyebut "minggu ini ditiadakan", target_date adalah tanggal hari kuliah tersebut pada minggu itu (misal Selasa 22 Des = 2026-12-22).
   - Contoh: jika email dikirim Selasa 22 Des dan menyebut "besok dilaksanakan online", target_date adalah 2026-12-23.
   - Jika email menyebut "hari ini", target_date = email_sent_date.
4. Pemilihan aksi perubahan waktu/lokasi:
   - Jika hari & ruang sama dan HANYA jam berubah (misal "dimulai pukul 12.00 WIB" atau "digeser ke 10:00-11:40") → action = "ganti_jam", isi "start_time", "end_time", dan "reason" (opsional).
   - Jika kelas dialihkan online sekaligus jam berubah → action = "online", isi "online_info" serta "start_time" & "end_time". Jika jam tidak berubah, kosongkan "start_time" & "end_time" ("").
   - Jika hari berbeda ATAU ruang/lokasi berubah → action = "pindah", selalu isi "new_day", "start_time", "end_time", dan "new_location".
   - Jika dosen hanya menyebut jam mulai baru tanpa jam selesai, hitung "end_time" = jam mulai baru + durasi asli matkul tersebut di "schedules" (jangan isi end_time sama dengan start_time!).
5. Jawab HANYA dengan satu objek JSON valid tanpa teks tambahan:
{
  "action": "none" | "batal" | "online" | "ganti_jam" | "pindah",
  "schedule_ids": [number],
  "target_date": "YYYY-MM-DD",
  "reason": "alasan singkat jika batal atau ganti_jam",
  "online_info": "jam baru atau info link jika online",
  "new_day": "senin|selasa|rabu|kamis|jumat|sabtu|minggu",
  "start_time": "HH:mm",
  "end_time": "HH:mm",
  "new_location": "ruang/lokasi baru jika pindah",
  "confidence": 0.0,
  "summary": "ringkasan 1 kalimat"
}`;

  const userMessage =
    `email_sent_date: ${emailSentYmd} (${emailSentDay})\n` +
    `reference_today: ${todayStr} (${todayDay})\n` +
    `from: ${from}\n` +
    `subject: ${subject}\n` +
    `extracted_meta: ${JSON.stringify(eligibility.meta)}\n` +
    `schedules: ${JSON.stringify(schedulesSlim)}\n\n` +
    `email_body:\n${String(body || '').slice(0, 2600)}`;

  const rawReply = await aiService.chatWithProvider({
    provider: aiConfig.provider,
    model: aiConfig.model,
    apiKey,
    customUrl: aiConfig.customUrl,
    systemPrompt,
    history: [],
    userMessage
  });

  const parsed = parseJsonFromAi(rawReply);
  const action = ['batal', 'online', 'ganti_jam', 'pindah'].includes(String(parsed.action || '').toLowerCase())
    ? String(parsed.action).toLowerCase()
    : 'none';

  const scheduleMap = new Map(allSchedules.map(s => [Number(s.id), s]));
  const rawIds = Array.isArray(parsed.schedule_ids) ? parsed.schedule_ids : [];
  const validIds = [...new Set(rawIds.map(Number).filter(id => scheduleMap.has(id)))];
  const matchedSchedules = validIds.map(id => scheduleMap.get(id));

  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.target_date || ''))
    ? String(parsed.target_date)
    : '';
  const confidence = Number(parsed.confidence ?? 0);

  if (matchedSchedules.length > 0) {
    const first = matchedSchedules[0];
    if (action === 'pindah') {
      if (!parsed.new_day) {
        parsed.new_day = getDayNameFromYmd(targetDate) || first.day_of_week;
      }
      const { cleanStart, cleanEnd } = resolveRescheduleTimes(first, parsed);
      parsed.start_time = formatTime(cleanStart);
      parsed.end_time = formatTime(cleanEnd);
      if (!parsed.new_location) {
        parsed.new_location = first.note || 'Sesuai info';
      }
    } else if (action === 'ganti_jam') {
      const { cleanStart, cleanEnd } = resolveRescheduleTimes(first, parsed);
      parsed.start_time = formatTime(cleanStart);
      parsed.end_time = formatTime(cleanEnd);
    } else if (action === 'online' && parsed.start_time && String(parsed.start_time).trim() !== '') {
      const { cleanStart, cleanEnd } = resolveRescheduleTimes(first, parsed);
      parsed.start_time = formatTime(cleanStart);
      parsed.end_time = formatTime(cleanEnd);
    } else if (action === 'online') {
      parsed.start_time = '';
      parsed.end_time = '';
    }
  }

  let willApply = false;
  let applyReason = '';

  if (action === 'none') {
    applyReason = parsed.summary || 'Email bukan pengumuman perubahan jadwal kelas.';
  } else if (matchedSchedules.length === 0) {
    applyReason = 'Mata kuliah pada email tidak cocok dengan jadwal aktif di database.';
  } else if (confidence < 0.65) {
    applyReason = `Tingkat keyakinan AI rendah (${confidence}).`;
  } else if (!targetDate || targetDate < todayStr || targetDate > maxDateStr) {
    applyReason = `Tanggal target (${targetDate || 'tidak terbaca'}) di luar rentang aktif (${todayStr} s.d. ${maxDateStr}).`;
  } else {
    willApply = true;
    applyReason = `Siap mengubah ${matchedSchedules.length} jadwal (${matchedSchedules.map(s => s.course_name).join(', ')}) menjadi ${action.toUpperCase()} untuk tanggal ${targetDate}.`;
  }

  return {
    eligible: true,
    eligibilityReason: eligibility.reason,
    meta: eligibility.meta,
    providerUsed: `${aiConfig.provider} / ${aiConfig.model}`,
    todayStr,
    maxDateStr,
    emailSentYmd,
    parsed: {
      ...parsed,
      action,
      schedule_ids: validIds,
      target_date: targetDate,
      confidence
    },
    allSchedules,
    matchedSchedules,
    willApply,
    applyReason
  };
}

/**
 * Menjalankan simulasi dry-run tanpa mengubah database maupun mengirim ke grup utama.
 */
export async function simulateEmailScheduleChange(msgSvc = messageService, input = {}) {
  const analysis = await analyzeEmailScheduleChange(msgSvc, input);
  const allSchedules = analysis.allSchedules || await jadwalService.getAllSchedules(true);

  const cloneList = (list) => list.map(s => ({ ...s }));
  const beforeAll = cloneList(allSchedules);
  const afterAll = cloneList(allSchedules);

  if (analysis.willApply) {
    const { parsed } = analysis;
    const idSet = new Set(parsed.schedule_ids);
    for (const s of afterAll) {
      if (!idSet.has(Number(s.id))) continue;
      if (parsed.action === 'batal') {
        s.status_override = 'batal';
        s.status_note = parsed.reason || 'Dosen berhalangan hadir / kelas kosong';
        s.override_date = parsed.target_date;
      } else if (parsed.action === 'online') {
        s.status_override = 'online';
        s.status_note = parsed.online_info || 'Via online (sesuai email dosen)';
        s.override_date = parsed.target_date;
        if (parsed.start_time && String(parsed.start_time).trim() !== '') {
          const { cleanStart, cleanEnd } = resolveRescheduleTimes(s, parsed);
          s.override_start_time = cleanStart;
          s.override_end_time = cleanEnd;
        }
      } else if (parsed.action === 'ganti_jam') {
        const { cleanStart, cleanEnd } = resolveRescheduleTimes(s, parsed);
        s.status_override = 'ganti_jam';
        s.override_start_time = cleanStart;
        s.override_end_time = cleanEnd;
        s.status_note = parsed.reason || null;
        s.override_date = parsed.target_date;
      } else if (parsed.action === 'pindah') {
        const cleanDay = String(parsed.new_day || getDayNameFromYmd(parsed.target_date) || s.day_of_week).toLowerCase().trim();
        const { cleanStart, cleanEnd } = resolveRescheduleTimes(s, parsed);
        const cleanLoc = String(parsed.new_location || s.note || 'Sesuai info').trim();
        s.status_override = 'pindah';
        s.override_day = cleanDay;
        s.override_start_time = cleanStart;
        s.override_end_time = cleanEnd;
        s.override_location = cleanLoc;
        s.override_date = parsed.target_date;
        s.status_note = `Pindah ke ${cleanDay.toUpperCase()} (${formatTime(cleanStart)} - ${formatTime(cleanEnd)} WIB) di ${cleanLoc}`;
      }
    }
  }

  // Tentukan hari yang terdampak untuk ditampilkan di preview "Jadwal Harian Sebelum vs Sesudah"
  const targetDay = analysis.parsed?.target_date
    ? getDayNameFromYmd(analysis.parsed.target_date)
    : (analysis.matchedSchedules?.[0]?.day_of_week || getDayNameFromYmd(analysis.todayStr));

  const pickDaySchedules = (list, day) => list
    .filter(s => (s.day_of_week === day && s.status_override !== 'pindah') || (s.status_override === 'pindah' && s.override_day === day))
    .sort((a, b) => {
      const aUseOverride = (a.status_override === 'pindah' && a.override_day === day) || ((a.status_override === 'ganti_jam' || a.status_override === 'online') && a.override_start_time);
      const bUseOverride = (b.status_override === 'pindah' && b.override_day === day) || ((b.status_override === 'ganti_jam' || b.status_override === 'online') && b.override_start_time);
      const ta = (aUseOverride ? a.override_start_time : a.start_time) || '';
      const tb = (bUseOverride ? b.override_start_time : b.start_time) || '';
      return ta.localeCompare(tb);
    });

  const beforeDay = pickDaySchedules(beforeAll, targetDay);
  const afterDay = pickDaySchedules(afterAll, targetDay);

  const template = await messageService.getTemplate('reminder_daily');
  const defaultContent =
    '📚 *JADWAL KULIAH HARI INI ({hari})* 📚\n\n' +
    'Berikut adalah jadwal perkuliahan hari ini:\n\n' +
    '{daftar_jadwal}\n\n' +
    'Semangat kuliahnya rekan-rekan! 🚀';
  const tplContent = template ? template.content : defaultContent;

  const dailyBeforeText = messageService.buildDailyScheduleMessage(tplContent, beforeDay, targetDay);
  const dailyAfterText = messageService.buildDailyScheduleMessage(tplContent, afterDay, targetDay);

  const groupAnnouncementText = analysis.willApply
    ? buildScheduleChangeGroupMessage({
        action: analysis.parsed.action,
        schedules: analysis.matchedSchedules,
        parsed: analysis.parsed,
        meta: analysis.meta
      })
    : '';

  const adminNoteText = analysis.willApply
    ? buildScheduleChangeAdminNote({
        action: analysis.parsed.action,
        schedules: analysis.matchedSchedules,
        parsed: analysis.parsed
      })
    : '';

  return {
    ...analysis,
    targetDay,
    beforeDay,
    afterDay,
    dailyBeforeText,
    dailyAfterText,
    groupAnnouncementText,
    adminNoteText
  };
}

/**
 * Terapkan perubahan jadwal nyata ke database (dipakai saat mode produksi diaktifkan nanti).
 */
export async function applyEmailScheduleChange(analysis) {
  if (!analysis?.willApply || !analysis.matchedSchedules?.length) {
    return { applied: false, updated: [] };
  }

  const { parsed, matchedSchedules } = analysis;
  const updated = [];

  for (const s of matchedSchedules) {
    if (parsed.action === 'batal') {
      const res = await jadwalService.setClassCancelled(s.id, parsed.reason || 'Dosen berhalangan hadir', parsed.target_date || null);
      updated.push(res);
    } else if (parsed.action === 'online') {
      let timeOverride = {};
      if (parsed.start_time && String(parsed.start_time).trim() !== '') {
        const { cleanStart, cleanEnd } = resolveRescheduleTimes(s, parsed);
        timeOverride = {
          startTime: formatTime(cleanStart),
          endTime: formatTime(cleanEnd)
        };
      }
      const res = await jadwalService.setClassOnline(
        s.id,
        parsed.online_info || 'Dilaksanakan online sesuai email dosen',
        parsed.target_date || null,
        timeOverride
      );
      updated.push(res);
    } else if (parsed.action === 'ganti_jam') {
      const { cleanStart, cleanEnd } = resolveRescheduleTimes(s, parsed);
      const res = await jadwalService.setClassTimeChanged(s.id, {
        startTime: formatTime(cleanStart),
        endTime: formatTime(cleanEnd),
        reason: parsed.reason || '',
        overrideDate: parsed.target_date || null
      });
      updated.push(res);
    } else if (parsed.action === 'pindah') {
      const cleanDay = String(parsed.new_day || getDayNameFromYmd(parsed.target_date) || s.day_of_week).toLowerCase().trim();
      const { cleanStart, cleanEnd } = resolveRescheduleTimes(s, parsed);
      const startTime = formatTime(cleanStart);
      const endTime = formatTime(cleanEnd);
      const res = await jadwalService.setClassRescheduled(s.id, {
        newDay: cleanDay,
        startTime,
        endTime,
        newLocation: parsed.new_location || s.note || 'Sesuai info',
        overrideDate: parsed.target_date || null
      });
      updated.push(res);
    }
  }

  return { applied: updated.length > 0, updated };
}

export default {
  extractUnikomMeta,
  validateEmailScheduleEligibility,
  analyzeEmailScheduleChange,
  simulateEmailScheduleChange,
  applyEmailScheduleChange,
  buildScheduleChangeGroupMessage,
  buildScheduleChangeAdminNote,
  stripUnikomMetaFromBody,
  formatGmailWhatsappMessage,
  detectOtherClassEmail
};
