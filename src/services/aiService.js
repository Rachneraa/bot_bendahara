import { query } from '../../config/database.js';

export const AI_PROVIDERS = {
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    defaultModel: 'gemini-2.5-flash',
    models: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'],
    supportsImage: true,
    supportsPdf: true,
    envVar: 'GEMINI_API_KEY'
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'],
    supportsImage: true,
    supportsPdf: false,
    envVar: 'OPENAI_API_KEY',
    endpoint: 'https://api.openai.com/v1/chat/completions'
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    defaultModel: 'google/gemini-2.5-flash',
    models: [
      'google/gemini-2.5-flash',
      'openai/gpt-4o-mini',
      'anthropic/claude-3.5-sonnet',
      'meta-llama/llama-3.3-70b-instruct:free'
    ],
    supportsImage: true,
    supportsPdf: false,
    envVar: 'OPENROUTER_API_KEY',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions'
  },
  groq: {
    id: 'groq',
    label: 'Groq',
    defaultModel: 'llama-3.3-70b-versatile',
    models: [
      'llama-3.3-70b-versatile',
      'meta-llama/llama-4-scout-17b-16e-instruct'
    ],
    supportsImage: true,
    supportsPdf: false,
    envVar: 'GROQ_API_KEY',
    endpoint: 'https://api.groq.com/openai/v1/chat/completions'
  },
  custom: {
    id: 'custom',
    label: 'Custom URL (OpenAI-Compatible)',
    defaultModel: 'gpt-4o-mini',
    models: [],
    supportsImage: true,
    supportsPdf: false,
    envVar: 'CUSTOM_AI_API_KEY'
  }
};

export async function getProviderApiKey(providerId, messageService) {
  const cfg = AI_PROVIDERS[providerId];
  if (!cfg) return '';
  const dbVal = await messageService.getSetting(`ai_key_${providerId}`, '');
  if (dbVal && dbVal.trim()) return dbVal.trim();
  return (process.env[cfg.envVar] || '').trim();
}

export async function getAIConfig(messageService) {
  const savedProvider = await messageService.getSetting('ai_provider', 'gemini');
  const activeProvider = AI_PROVIDERS[savedProvider] ? savedProvider : 'gemini';
  const savedModel = await messageService.getSetting('ai_model', '');
  const customUrl = (await messageService.getSetting('ai_custom_url', '')).trim();
  const customModel = (await messageService.getSetting('ai_custom_model', '')).trim() || 'gpt-4o-mini';
  const activeModel = savedModel || (activeProvider === 'custom' ? customModel : AI_PROVIDERS[activeProvider].defaultModel);

  const providers = {};
  for (const [id, meta] of Object.entries(AI_PROVIDERS)) {
    const key = await getProviderApiKey(id, messageService);
    providers[id] = {
      id: meta.id,
      label: meta.label,
      defaultModel: id === 'custom' ? customModel : meta.defaultModel,
      models: id === 'custom' ? [customModel] : meta.models,
      supportsImage: meta.supportsImage,
      supportsPdf: meta.supportsPdf,
      configured: id === 'custom' ? Boolean(customUrl) : Boolean(key),
      hasKey: Boolean(key)
    };
  }

  return {
    provider: activeProvider,
    model: activeModel,
    customUrl,
    customModel,
    providers
  };
}

export async function saveAIConfig({ provider, model, keys = {}, customUrl, customModel }, messageService) {
  if (provider && AI_PROVIDERS[provider]) {
    await messageService.setSetting('ai_provider', provider);
  }
  if (model && String(model).trim()) {
    await messageService.setSetting('ai_model', String(model).trim());
  }
  if (typeof customUrl === 'string') {
    const cleaned = customUrl.trim();
    if (cleaned && !/^https?:\/\//i.test(cleaned)) {
      throw new Error('Custom URL harus diawali http:// atau https://');
    }
    await messageService.setSetting('ai_custom_url', cleaned);
  }
  if (typeof customModel === 'string' && customModel.trim()) {
    await messageService.setSetting('ai_custom_model', customModel.trim());
  }
  for (const id of Object.keys(AI_PROVIDERS)) {
    const val = keys[id];
    if (typeof val === 'string' && val.trim() && !val.includes('••••')) {
      await messageService.setSetting(`ai_key_${id}`, val.trim());
    }
  }
}

export async function listConversations(userId, limit = 30) {
  const safeLimit = Math.max(1, Math.min(100, parseInt(limit, 10) || 30));
  return await query(
    `SELECT id, title, subtitle, provider, model, created_at, updated_at
     FROM ai_conversations
     WHERE user_id = ?
     ORDER BY updated_at DESC, id DESC
     LIMIT ${safeLimit}`,
    [userId]
  );
}

export async function getConversationWithMessages(conversationId, userId) {
  const convRows = await query(
    'SELECT * FROM ai_conversations WHERE id = ? AND user_id = ? LIMIT 1',
    [conversationId, userId]
  );
  if (convRows.length === 0) return null;

  const messages = await query(
    `SELECT id, role, content, attachment_name, attachment_mime, extracted_exams_json, created_at
     FROM ai_messages
     WHERE conversation_id = ?
     ORDER BY created_at ASC, id ASC`,
    [conversationId]
  );

  return {
    conversation: convRows[0],
    messages: messages.map(m => ({
      ...m,
      extractedExams: parseJsonSafe(m.extracted_exams_json)
    }))
  };
}

export async function createConversation({ userId, title = 'Percakapan baru', subtitle = '', provider = 'gemini', model = '' }) {
  const res = await query(
    'INSERT INTO ai_conversations (user_id, title, subtitle, provider, model) VALUES (?, ?, ?, ?, ?)',
    [userId, String(title).slice(0, 150), String(subtitle).slice(0, 200), provider, model]
  );
  const rows = await query('SELECT * FROM ai_conversations WHERE id = ?', [res.insertId]);
  return rows[0];
}

export async function updateConversationMeta(conversationId, { title, subtitle, provider, model }) {
  const fields = [];
  const params = [];
  if (title !== undefined) { fields.push('title = ?'); params.push(String(title).slice(0, 150)); }
  if (subtitle !== undefined) { fields.push('subtitle = ?'); params.push(String(subtitle).slice(0, 200)); }
  if (provider !== undefined) { fields.push('provider = ?'); params.push(provider); }
  if (model !== undefined) { fields.push('model = ?'); params.push(model); }
  if (fields.length === 0) return;
  params.push(conversationId);
  await query(`UPDATE ai_conversations SET ${fields.join(', ')} WHERE id = ?`, params);
}

export async function deleteConversation(conversationId, userId) {
  await query('DELETE FROM ai_conversations WHERE id = ? AND user_id = ?', [conversationId, userId]);
}

export async function addMessage({
  conversationId,
  role,
  content,
  attachmentName = null,
  attachmentMime = null,
  extractedExams = null
}) {
  const examsJson = Array.isArray(extractedExams) && extractedExams.length > 0
    ? JSON.stringify(extractedExams)
    : null;
  const res = await query(
    `INSERT INTO ai_messages (conversation_id, role, content, attachment_name, attachment_mime, extracted_exams_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [conversationId, role, content, attachmentName, attachmentMime, examsJson]
  );
  await query('UPDATE ai_conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = ?', [conversationId]);
  return {
    id: res.insertId,
    conversation_id: conversationId,
    role,
    content,
    attachment_name: attachmentName,
    attachment_mime: attachmentMime,
    extractedExams: extractedExams || [],
    created_at: new Date().toISOString()
  };
}

function parseJsonSafe(str) {
  if (!str) return [];
  try {
    const parsed = JSON.parse(str);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function withTimeout(promise, ms = 2500) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
  ]);
}

export async function buildClassSystemContext({
  kasService,
  jadwalService,
  formatter,
  messageService,
  integrationService,
  strictClassOnly = false,
  lmsMaterialsLimit = 12
}) {
  const now = new Date();
  const todayDay = formatter.getIndonesianDayName(now);
  const todayDate = formatter.formatDateIndo(now);

  const [
    todaySchedules,
    allSchedules,
    examSchedules,
    sweatWeek,
    activeTasks,
    saldoSummary,
    activePeriod
  ] = await Promise.all([
    jadwalService.getTodaySchedules(todayDay),
    jadwalService.getAllSchedules(true),
    jadwalService.getExamSchedules(null, true),
    jadwalService.getSweatWeekConfig(now),
    jadwalService.getActiveTasks(now),
    kasService.getSaldoSummary(),
    kasService.getActiveKasPeriod()
  ]);

  let lmsLines = '- LMS UNIKOM belum terhubung.';
  let lmsMaterialLines = '- Belum ada materi LMS tercatat.';
  let gmailLines = '- Gmail belum terhubung.';

  if (messageService && integrationService) {
    const [lmsResult, lmsMatResult, gmailResult] = await Promise.allSettled([
      withTimeout(integrationService.fetchUpcomingLmsEvents(messageService), 2500),
      withTimeout(integrationService.getRecentLmsMaterials(lmsMaterialsLimit), 1500),
      withTimeout(integrationService.fetchRecentGmail(messageService, { limit: 5 }), 2500)
    ]);

    if (lmsMatResult.status === 'fulfilled' && Array.isArray(lmsMatResult.value) && lmsMatResult.value.length > 0) {
      lmsMaterialLines = lmsMatResult.value.map(m =>
        `- [${(m.item_type || 'materi').toUpperCase()}] ${m.course_name}${m.section_name ? ` (${m.section_name})` : ''}: ${m.title}${m.url ? ` | Link: ${m.url}` : ''}`
      ).join('\n');
    }

    if (lmsResult.status === 'fulfilled' && lmsResult.value?.connected) {
      const events = lmsResult.value.events || [];
      lmsLines = events.length
        ? events.slice(0, 12).map(ev => {
            const due = ev.dueDate ? formatter.formatDateIndo(new Date(ev.dueDate)) : '-';
            return `- ${ev.title} | Matkul: ${ev.course || '-'} | Tenggat: ${due}${ev.url ? ` | Link: ${ev.url}` : ''}`;
          }).join('\n')
        : '- Tidak ada tugas/agenda LMS yang akan datang.';
    } else if (lmsResult.status === 'rejected') {
      lmsLines = `- Gagal memuat LMS (${lmsResult.reason?.message || 'timeout'}).`;
    }

    if (gmailResult.status === 'fulfilled' && gmailResult.value?.connected) {
      const emails = gmailResult.value.emails || [];
      gmailLines = emails.length
        ? emails.map(em => `- [${em.date || '-'}] Dari: ${em.from || '-'} | Subjek: ${em.subject || '(Tanpa Subjek)'}`).join('\n')
        : '- Tidak ada email terbaru yang cocok dengan filter.';
    } else if (gmailResult.status === 'rejected') {
      gmailLines = `- Gagal memuat Gmail (${gmailResult.reason?.message || 'timeout'}).`;
    }
  }

  const examPeriod = jadwalService.getExamPeriod(now);

  const todayLines = (todaySchedules || []).map(s => {
    const hasTimeOverride = (s.status_override === 'ganti_jam' || s.status_override === 'online' || s.status_override === 'pindah') && s.override_start_time && s.override_end_time;
    const timeLabel = hasTimeOverride
      ? `${formatter.formatTime(s.override_start_time)}-${formatter.formatTime(s.override_end_time)} (awalnya ${formatter.formatTime(s.start_time)}-${formatter.formatTime(s.end_time)})`
      : `${formatter.formatTime(s.start_time)}-${formatter.formatTime(s.end_time)}`;
    return `- ${s.course_name} (${timeLabel}) | Dosen: ${s.lecturer} | Ruang/Note: ${s.note || '-'} | Status: ${s.status_override || 'normal'}${s.status_note ? ` (${s.status_note})` : ''}${s.temp_note ? ` | Tugas 1x: ${s.temp_note}` : ''}`;
  }).join('\n') || '- Tidak ada kuliah hari ini.';

  const weeklyLines = (allSchedules || []).map(s =>
    `- [${(s.day_of_week || '').toUpperCase()}] ${s.course_name} (${formatter.formatTime(s.start_time)}-${formatter.formatTime(s.end_time)}) | Dosen: ${s.lecturer} | ${s.note || '-'}`
  ).join('\n') || '- Belum ada jadwal mingguan.';

  const examLines = (examSchedules || []).map(ex =>
    `- [${(ex.exam_type || 'uts').toUpperCase()}] ${ex.course_name} | Tgl: ${String(ex.exam_date).slice(0, 10)} | Jam: ${formatter.formatTime(ex.start_time)}-${formatter.formatTime(ex.end_time)} | Ruang: ${ex.room} | Sifat: ${ex.exam_format || 'Tatap Muka'}${ex.notes ? ` | Catatan: ${ex.notes}` : ''}`
  ).join('\n') || '- Belum ada jadwal ujian terdaftar.';

  const activeTaskLines = (activeTasks || []).map(t =>
    `- [#${t.id}] ${t.course_name}: ${t.note} | Deadline: ${t.deadline_date} ${formatter.formatTime(t.deadline_time || '23:59:00')} WIB (${t.countdown_label})`
  ).join('\n') || '- Belum ada tugas ber-deadline aktif.';

  return `Kamu adalah Asisten AI untuk Dashboard Chika Bot (Kelas Informatika UNIKOM).
Jawab dengan bahasa Indonesia yang jelas, ringkas, dan akurat sesuai data kelas berikut.

WAKTU SAAT INI: ${todayDate} (Hari: ${todayDay.toUpperCase()})
STATUS AKADEMIK: ${sweatWeek?.isActive ? `Minggu Tenang (${(sweatWeek.type || 'uts').toUpperCase()})` : (examPeriod?.isExam ? `Masa Ujian (${(examPeriod.type || 'uts').toUpperCase()})` : 'Kuliah Reguler Berjalan')}
KAS KELAS: Sisa Saldo ${formatter.formatRupiah(saldoSummary.saldo)} (Periode aktif: Bulan ${activePeriod.month}/${activePeriod.year})

JADWAL KULIAH HARI INI (${todayDay.toUpperCase()}):
${todayLines}

TUGAS BER-DEADLINE AKTIF (DIINGATKAN TIAP 19:00 WIB):
${activeTaskLines}

JADWAL KULIAH MINGGUAN:
${weeklyLines}

JADWAL UJIAN TERDAFTAR:
${examLines}

TUGAS & AGENDA LMS UNIKOM:
${lmsLines}

MATERI & FILE LMS TERBARU:
${lmsMaterialLines}

EMAIL GMAIL TERBARU:
${gmailLines}

ATURAN EKSTRAKSI JADWAL UJIAN (UTS / UAS):
Jika pengguna mengunggah gambar, PDF, atau teks berisi jadwal ujian UTS/UAS, atau meminta mengekstrak/membuat daftar jadwal ujian:
1. Jelaskan ringkas hasil pembacaanmu dalam bahasa Indonesia.
2. Sertakan tepat satu blok kode JSON berlabel \`\`\`json_exams ... \`\`\` berisi array objek dengan field persis berikut:
   - "exam_type": "uts" atau "uas"
   - "course_name": string nama mata kuliah
   - "exam_date": string format "YYYY-MM-DD"
   - "start_time": string format "HH:MM" (24 jam)
   - "end_time": string format "HH:MM" (24 jam)
   - "room": string ruangan (atau "Sesuai info" jika tidak tertera)
   - "exam_format": string sifat ujian (misal "Tatap Muka", "Tutup Buku", "Buka Buku", "Online LMS")
   - "notes": string catatan/barang bawaan (kosongkan "" jika tidak ada)

ATURAN EKSTRAKSI JADWAL KULIAH HARIAN:
Jika pengguna mengirim foto/teks berisi jadwal kuliah mingguan (Senin-Sabtu) untuk dimasukkan ke database:
1. Jelaskan ringkas hasil pembacaanmu dalam bahasa Indonesia.
2. Sertakan tepat satu blok kode JSON berlabel \`\`\`json_schedules ... \`\`\` berisi array objek dengan field persis berikut:
   - "day_of_week": salah satu dari "senin", "selasa", "rabu", "kamis", "jumat", "sabtu"
   - "start_time": string format "HH:MM"
   - "end_time": string format "HH:MM"
   - "course_name": string nama mata kuliah
   - "lecturer": string nama dosen (kosongkan "-" jika tidak ada)
   - "note": string ruangan/catatan (kosongkan "" jika tidak ada)
Pastikan format JSON valid tanpa komentar di dalamnya.${strictClassOnly ? `

ATURAN MODE HIBRIDA WHATSAPP (WAJIB DIPATUHI):
1. Untuk pertanyaan umum (penjelasan materi kuliah, coding, terjemahan, ringkasan, atau pengetahuan umum seperti ChatGPT), jawablah dengan bebas, jelas, dan membantu.
2. DILARANG MENGARANG DATA KELAS: Untuk pertanyaan tentang jadwal kuliah, jadwal ujian UTS/UAS, materi/tugas/link LMS UNIKOM, email perkuliahan, atau kas/mahasiswa kelas, kamu WAJIB hanya memakai data nyata di atas (atau foto jadwal yang dikirim Admin). Jika datanya tidak tercantum di atas, katakan dengan jujur bahwa data tersebut belum ditemukan.
3. Gunakan format teks WhatsApp (*tebal*, _miring_, daftar poin singkat) — jangan gunakan tabel Markdown.
4. Jika membuat daftar bernomor untuk materi/tugas LMS, gunakan penomoran berurutan yang UNIK dari 1 sampai N (jangan mengulang nomor dari 1 di bagian Tugas) agar pengguna mudah memilih lewat balasan angka.` : ''}`;
}

function normalizeTimeHHMM(val, fallback = '08:00') {
  const m = String(val || '').match(/(\d{1,2})[:.](\d{2})/);
  if (!m) return fallback;
  const h = String(Math.min(23, parseInt(m[1], 10))).padStart(2, '0');
  const min = String(Math.min(59, parseInt(m[2], 10))).padStart(2, '0');
  return `${h}:${min}`;
}

export function extractExamsFromResponse(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return { cleanText: '', exams: [] };
  }

  let exams = [];
  let cleanText = rawText;

  const blockRegex = /```(?:json_exams|json)\s*([\s\S]*?)```/i;
  const match = rawText.match(blockRegex);

  if (match && match[1]) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (Array.isArray(parsed)) {
        exams = parsed
          .filter(item => item && item.course_name && item.exam_date)
          .map(item => ({
            exam_type: String(item.exam_type || 'uts').toLowerCase() === 'uas' ? 'uas' : 'uts',
            course_name: String(item.course_name).trim(),
            exam_date: String(item.exam_date).trim().slice(0, 10),
            start_time: normalizeTimeHHMM(item.start_time, '08:00'),
            end_time: normalizeTimeHHMM(item.end_time, '10:00'),
            room: String(item.room || 'Sesuai info').trim(),
            exam_format: String(item.exam_format || 'Tatap Muka').trim(),
            notes: String(item.notes || '').trim()
          }))
          .filter(item => /^\d{4}-\d{2}-\d{2}$/.test(item.exam_date));

        if (exams.length > 0) {
          cleanText = rawText.replace(blockRegex, '').trim();
        }
      }
    } catch (_) {
      // Abaikan jika JSON tidak valid; tetap tampilkan jawaban teks apa adanya
    }
  }

  return { cleanText, exams };
}

const VALID_DAYS = new Set(['senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu']);

export function extractSchedulesFromResponse(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return { cleanText: '', schedules: [] };
  }

  let schedules = [];
  let cleanText = rawText;

  const blockRegex = /```json_schedules\s*([\s\S]*?)```/i;
  const match = rawText.match(blockRegex);

  if (match && match[1]) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (Array.isArray(parsed)) {
        schedules = parsed
          .filter(item => item && item.course_name && item.day_of_week)
          .map(item => ({
            day_of_week: String(item.day_of_week).trim().toLowerCase(),
            start_time: normalizeTimeHHMM(item.start_time, '08:00'),
            end_time: normalizeTimeHHMM(item.end_time, '10:00'),
            course_name: String(item.course_name).trim(),
            lecturer: String(item.lecturer || '-').trim(),
            note: String(item.note || '').trim()
          }))
          .filter(item => VALID_DAYS.has(item.day_of_week));

        if (schedules.length > 0) {
          cleanText = rawText.replace(blockRegex, '').trim();
        }
      }
    } catch (_) {}
  }

  return { cleanText, schedules };
}

function decodeTextAttachment(attachment) {
  if (!attachment || !attachment.base64) return '';
  try {
    return Buffer.from(attachment.base64, 'base64').toString('utf8').slice(0, 24000);
  } catch (_) {
    return '';
  }
}

export function buildCustomEndpointCandidates(rawUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return [];
  if (/\/chat\/completions$/i.test(clean)) return [clean];
  if (/\/v\d+(?:beta)?$/i.test(clean)) return [`${clean}/chat/completions`];
  // Jika user mengisi root domain tanpa /v1 (misal https://api.aivene.com), coba /v1/chat/completions lebih dulu lalu fallback /chat/completions
  return [`${clean}/v1/chat/completions`, `${clean}/chat/completions`];
}

async function parseJsonApiResponse(resp, targetUrl, providerLabel) {
  const rawBody = await resp.text();
  try {
    return { ok: true, data: JSON.parse(rawBody) };
  } catch (_) {
    const isHtml = /^\s*</.test(rawBody);
    return {
      ok: false,
      isHtml,
      errorMessage: isHtml
        ? `${providerLabel} (${targetUrl}) mengembalikan halaman HTML (HTTP ${resp.status}), bukan JSON API. Pastikan Base URL adalah endpoint API (misal diakhiri /v1), bukan URL halaman web/dashboard.`
        : `${providerLabel} mengembalikan respons tidak valid (HTTP ${resp.status}): ${rawBody.slice(0, 140)}`
    };
  }
}

export async function chatWithProvider({
  provider,
  model,
  apiKey,
  customUrl = '',
  systemPrompt,
  history = [],
  userMessage = '',
  attachment = null
}) {
  const cfg = AI_PROVIDERS[provider] || AI_PROVIDERS.gemini;
  const chosenModel = model || cfg.defaultModel;

  if (provider === 'custom') {
    if (!customUrl || !/^https?:\/\//i.test(customUrl.trim())) {
      throw new Error('Custom URL belum diatur atau tidak valid. Klik "Pengaturan API Key" untuk mengisi Base URL.');
    }
  } else if (!apiKey) {
    throw new Error(`API Key untuk ${cfg.label} belum diatur. Klik "Pengaturan API Key" di kanan atas untuk mengisi API Key.`);
  }

  if (provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(chosenModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const contents = [];

    for (const msg of history.slice(-12)) {
      contents.push({
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: msg.content }]
      });
    }

    const userParts = [];
    if (userMessage && userMessage.trim()) {
      userParts.push({ text: userMessage.trim() });
    }
    if (attachment && attachment.base64 && attachment.mimeType) {
      if (attachment.mimeType.startsWith('image/') || attachment.mimeType === 'application/pdf') {
        userParts.push({
          inline_data: {
            mime_type: attachment.mimeType,
            data: attachment.base64
          }
        });
      } else {
        const decoded = decodeTextAttachment(attachment);
        userParts.push({ text: `[Isi file ${attachment.name || 'lampiran'}]:\n${decoded}` });
      }
    }
    if (userParts.length === 0) {
      userParts.push({ text: 'Tolong analisis lampiran ini.' });
    }

    contents.push({ role: 'user', parts: userParts });

    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: { temperature: 0.4 }
      })
    });

    const parsed = await parseJsonApiResponse(resp, url, 'Google Gemini');
    if (!parsed.ok) throw new Error(parsed.errorMessage);
    const data = parsed.data;
    if (!resp.ok) {
      throw new Error(data?.error?.message || `Gemini API error (${resp.status})`);
    }
    const text = (data?.candidates?.[0]?.content?.parts || [])
      .map(p => p.text || '')
      .join('')
      .trim();
    if (!text) throw new Error('AI tidak mengembalikan teks jawaban.');
    return text;
  }

  // OpenAI-compatible providers (openai, openrouter, groq)
  if (attachment && attachment.mimeType === 'application/pdf') {
    throw new Error(`${cfg.label} belum mendukung baca PDF langsung. Gunakan Google Gemini untuk file PDF, atau unggah screenshot gambar jadwal.`);
  }

  const messages = [{ role: 'system', content: systemPrompt }];
  for (const msg of history.slice(-12)) {
    messages.push({
      role: msg.role === 'assistant' ? 'assistant' : 'user',
      content: msg.content
    });
  }

  if (attachment && attachment.base64 && attachment.mimeType && attachment.mimeType.startsWith('image/')) {
    const contentParts = [];
    if (userMessage && userMessage.trim()) {
      contentParts.push({ type: 'text', text: userMessage.trim() });
    } else {
      contentParts.push({ type: 'text', text: 'Tolong analisis gambar ini.' });
    }
    contentParts.push({
      type: 'image_url',
      image_url: { url: `data:${attachment.mimeType};base64,${attachment.base64}` }
    });
    messages.push({ role: 'user', content: contentParts });
  } else if (attachment && attachment.base64) {
    const decoded = decodeTextAttachment(attachment);
    messages.push({
      role: 'user',
      content: `${userMessage ? userMessage.trim() + '\n\n' : ''}[Isi file ${attachment.name || 'lampiran'}]:\n${decoded}`
    });
  } else {
    messages.push({ role: 'user', content: userMessage.trim() });
  }

  const headers = {
    'Content-Type': 'application/json'
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = process.env.PUBLIC_URL || 'https://bendahara.riachoune.my.id';
    headers['X-Title'] = 'Chika Bot Asisten AI';
  }

  const endpointCandidates = provider === 'custom'
    ? buildCustomEndpointCandidates(customUrl)
    : [cfg.endpoint];

  const payload = JSON.stringify({
    model: chosenModel,
    messages,
    temperature: 0.4
  });

  let lastError = null;
  for (let i = 0; i < endpointCandidates.length; i++) {
    const targetEndpoint = endpointCandidates[i];
    const isLast = i === endpointCandidates.length - 1;

    const resp = await fetch(targetEndpoint, {
      method: 'POST',
      headers,
      body: payload
    });

    const parsed = await parseJsonApiResponse(resp, targetEndpoint, cfg.label);
    if (!parsed.ok) {
      lastError = new Error(parsed.errorMessage);
      if (!isLast && (resp.status === 404 || parsed.isHtml)) {
        continue;
      }
      throw lastError;
    }

    const data = parsed.data;
    if (!resp.ok) {
      const errMsg = data?.error?.message || data?.message || `${cfg.label} error (${resp.status})`;
      lastError = new Error(errMsg);
      if (!isLast && resp.status === 404) {
        continue;
      }
      throw lastError;
    }

    const text = data?.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('AI tidak mengembalikan teks jawaban.');
    return text;
  }

  throw lastError || new Error('Gagal menghubungi endpoint Custom AI.');
}

export default {
  AI_PROVIDERS,
  getProviderApiKey,
  getAIConfig,
  saveAIConfig,
  listConversations,
  getConversationWithMessages,
  createConversation,
  updateConversationMeta,
  deleteConversation,
  addMessage,
  buildClassSystemContext,
  extractExamsFromResponse,
  extractSchedulesFromResponse,
  chatWithProvider
};
