import { query } from '../../config/database.js';
import { formatTime, formatDateIndo } from '../utils/formatter.js';

export async function getTemplates() {
  return await query('SELECT * FROM message_templates ORDER BY key_name ASC');
}

export async function getTemplate(key_name) {
  const rows = await query('SELECT * FROM message_templates WHERE key_name = ?', [key_name]);
  return rows[0] || null;
}

export async function updateTemplate(key_name, { title, content }) {
  await query(`
    UPDATE message_templates 
    SET title = ?, content = ? 
    WHERE key_name = ?
  `, [title.trim(), content.trim(), key_name]);
}

export async function getSettings() {
  const rows = await query('SELECT * FROM settings');
  const map = {};
  for (const r of rows) {
    map[r.key_name] = r.value;
  }
  return map;
}

export async function getSetting(key_name, defaultValue = '') {
  const rows = await query('SELECT value FROM settings WHERE key_name = ?', [key_name]);
  return rows.length > 0 ? (rows[0].value || defaultValue) : defaultValue;
}

export async function setSetting(key_name, value) {
  await query(`
    INSERT INTO settings (key_name, value)
    VALUES (?, ?)
    ON DUPLICATE KEY UPDATE value = VALUES(value)
  `, [key_name, String(value)]);
}

/**
 * Mengganti variabel placeholder seperti {matkul}, {dosen}, {jam}, {note}, {hari}
 */
export function renderTemplate(templateStr, variables = {}) {
  let rendered = templateStr;
  for (const [key, val] of Object.entries(variables)) {
    const regex = new RegExp(`\\{${key}\\}`, 'gi');
    rendered = rendered.replace(regex, val !== null && val !== undefined ? String(val) : '-');
  }
  return rendered;
}

export function buildReminderMessage(templateStr, schedule) {
  const isPindah = schedule.status_override === 'pindah';
  const isGantiJam = schedule.status_override === 'ganti_jam';
  const isOnline = schedule.status_override === 'online';
  const hasTimeOverride = Boolean(schedule.override_start_time && schedule.override_end_time);

  const effectiveStart = (isPindah || isGantiJam || isOnline) && schedule.override_start_time ? schedule.override_start_time : schedule.start_time;
  const effectiveEnd = (isPindah || isGantiJam || isOnline) && schedule.override_end_time ? schedule.override_end_time : schedule.end_time;
  let jam = `${formatTime(effectiveStart)} s.d ${formatTime(effectiveEnd)}`;
  if ((isGantiJam || isOnline) && hasTimeOverride) {
    jam = `~${formatTime(schedule.start_time)} s.d ${formatTime(schedule.end_time)}~ → *${formatTime(effectiveStart)} s.d ${formatTime(effectiveEnd)}*`;
  }

  let lokasi = schedule.note ? schedule.note.trim() : 'Sesuai jadwal';
  if (isOnline) {
    lokasi = `💻 KULIAH ONLINE (DARING)\n  🔗 Link: ${schedule.status_note || 'Via online'}`;
  } else if (isPindah) {
    lokasi = `${schedule.override_location || lokasi} (Kuliah Pengganti)`;
  } else if (isGantiJam && schedule.status_note && schedule.status_note.trim()) {
    lokasi = `${lokasi} (Ganti Jam: ${schedule.status_note.trim()})`;
  }

  const hasTask = schedule.temp_note && schedule.temp_note.trim();
  const taskText = hasTask ? `📌 Tugas: ${schedule.temp_note.trim()}` : '';

  let rendered = templateStr;

  // Jika tidak ada tugas, sembunyikan baris {tugas} secara bersih
  if (!hasTask) {
    rendered = rendered.replace(/(\r?\n)?[^\S\r\n]*\{tugas\}[^\S\r\n]*/gi, '');
  } else {
    rendered = rendered.replace(/\{tugas\}/gi, taskText);
  }

  // Backwards compatibility untuk {note} jika masih digunakan
  let legacyNote = lokasi;
  if (hasTask) {
    legacyNote += `\n📌 *Tugas/Bawaan:* ${schedule.temp_note.trim()}`;
  }

  const hariDisplay = (isPindah && schedule.override_day ? schedule.override_day : schedule.day_of_week).toUpperCase();

  return renderTemplate(rendered, {
    matkul: schedule.course_name,
    dosen: schedule.lecturer,
    jam,
    lokasi,
    ruang: lokasi,
    note: legacyNote,
    hari: hariDisplay
  });
}

export function buildDailyScheduleMessage(templateStr, schedules, dayName) {
  let listStr = '';
  if (!schedules || schedules.length === 0) {
    listStr = '🎉 _Tidak ada perkuliahan hari ini!_';
  } else {
    listStr = schedules.map(s => {
      const isBatal = s.status_override === 'batal';
      const isOnline = s.status_override === 'online';
      const isGantiJam = s.status_override === 'ganti_jam';
      const isPindah = s.status_override === 'pindah';
      const hasTimeOverride = Boolean(s.override_start_time && s.override_end_time);

      if (isBatal) {
        let card = `• ❌ ~📖 *${s.course_name}*~ *(DIBATALKAN / KOSONG)*\n`;
        card += `  🕧 ${formatTime(s.start_time)} s.d ${formatTime(s.end_time)} WIB\n`;
        if (s.status_note) card += `  📝 Alasan: ${s.status_note}\n`;
        card += `  👩‍🏫 ${s.lecturer}`;
        return card;
      }

      if (isOnline) {
        let card = `• 💻 📖 *${s.course_name}* *(KULIAH ONLINE${hasTimeOverride ? ' • GANTI JAM' : ''})*\n`;
        if (hasTimeOverride) {
          card += `  🕧 ~${formatTime(s.start_time)} s.d ${formatTime(s.end_time)}~ → *${formatTime(s.override_start_time)} s.d ${formatTime(s.override_end_time)} WIB*\n`;
        } else {
          card += `  🕧 ${formatTime(s.start_time)} s.d ${formatTime(s.end_time)} WIB\n`;
        }
        card += `  🔗 Link: ${s.status_note || 'Via daring'}\n`;
        card += `  👩‍🏫 ${s.lecturer}`;
        if (s.temp_note) card += `\n  📌 *Tugas/Bawaan:* ${s.temp_note}`;
        return card;
      }

      if (isGantiJam) {
        const effectiveStart = s.override_start_time || s.start_time;
        const effectiveEnd = s.override_end_time || s.end_time;
        let card = `• ⏰ 📖 *${s.course_name}* *(GANTI JAM)*\n`;
        card += `  🕧 ~${formatTime(s.start_time)} s.d ${formatTime(s.end_time)}~ → *${formatTime(effectiveStart)} s.d ${formatTime(effectiveEnd)} WIB*\n`;
        if (s.note) card += `  📍 ${s.note}\n`;
        if (s.status_note) card += `  📝 Alasan: ${s.status_note}\n`;
        card += `  👩‍🏫 ${s.lecturer}`;
        if (s.temp_note) card += `\n  📌 *Tugas/Bawaan:* ${s.temp_note}`;
        return card;
      }

      if (isPindah) {
        const effectiveStart = s.override_start_time || s.start_time;
        const effectiveEnd = s.override_end_time || s.end_time;
        const effectiveLoc = s.override_location || s.note || 'Sesuai info';
        let card = `• 🔄 📖 *${s.course_name}* *(KULIAH PENGGANTI)*\n`;
        card += `  🕧 ${formatTime(effectiveStart)} s.d ${formatTime(effectiveEnd)} WIB\n`;
        card += `  📍 Lokasi: ${effectiveLoc}\n`;
        card += `  👩‍🏫 ${s.lecturer}`;
        if (s.temp_note) card += `\n  📌 *Tugas/Bawaan:* ${s.temp_note}`;
        return card;
      }

      let card = `• 📖 *${s.course_name}*\n`;
      card += `  🕧 ${formatTime(s.start_time)} s.d ${formatTime(s.end_time)} WIB\n`;
      if (s.note) card += `  📍 ${s.note}\n`;
      card += `  👩‍🏫 ${s.lecturer}`;
      if (s.temp_note) card += `\n  📌 *Tugas/Bawaan:* ${s.temp_note}`;
      return card;
    }).join('\n\n');
  }

  let rendered = templateStr;
  rendered = rendered.replace(/\{hari\}/gi, (dayName || '').toUpperCase());
  rendered = rendered.replace(/\{daftar_jadwal\}/gi, listStr);
  return rendered;
}

/**
 * Mengubah tag variabel siaran dinamis ({jadwal_hari_ini}, {saldo_kas}, dll.)
 * menjadi teks nyata dari database secara lazy (hanya query jika tag dipakai).
 */
export async function resolveBroadcastVariables(rawText, { kasService, jadwalService, formatter }) {
  if (!rawText || typeof rawText !== 'string') return '';
  let text = rawText;

  const has = (tag) => new RegExp(`\\{${tag}\\}`, 'i').test(text);
  const replaceTag = (tag, value) => {
    text = text.replace(new RegExp(`\\{${tag}\\}`, 'gi'), String(value ?? '-'));
  };

  if (has('hari_ini')) {
    replaceTag('hari_ini', formatter.formatDateIndo(new Date()));
  }

  if (has('jumlah_mahasiswa')) {
    const members = await kasService.getMembers(true);
    replaceTag('jumlah_mahasiswa', `${members.length} Mahasiswa`);
  }

  if (has('jadwal_hari_ini')) {
    const todayDay = formatter.getIndonesianDayName(new Date());
    const schedules = await jadwalService.getTodaySchedules(todayDay);
    const header = `📅 *JADWAL HARI INI (${todayDay.toUpperCase()})*\n\n`;
    const body = buildDailyScheduleMessage('{daftar_jadwal}', schedules, todayDay);
    replaceTag('jadwal_hari_ini', header + body);
  }

  if (has('jadwal_besok')) {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowDay = formatter.getIndonesianDayName(tomorrow);
    const schedules = await jadwalService.getTodaySchedules(tomorrowDay);
    const header = `📅 *JADWAL BESOK (${tomorrowDay.toUpperCase()})*\n\n`;
    const body = buildDailyScheduleMessage('{daftar_jadwal}', schedules, tomorrowDay);
    replaceTag('jadwal_besok', header + body);
  }

  if (has('jadwal_minggu_ini')) {
    const all = await jadwalService.getAllSchedules(true);
    if (!all || all.length === 0) {
      replaceTag('jadwal_minggu_ini', '_Belum ada jadwal kuliah aktif._');
    } else {
      const byDay = new Map();
      for (const s of all) {
        const d = (s.day_of_week || 'lainnya').toUpperCase();
        if (!byDay.has(d)) byDay.set(d, []);
        byDay.get(d).push(s);
      }
      const blocks = [];
      for (const [day, list] of byDay.entries()) {
        const lines = list.map(s =>
          `• *${s.course_name}* (${formatTime(s.start_time)}-${formatTime(s.end_time)} WIB)${s.note ? ` — ${s.note}` : ''}`
        ).join('\n');
        blocks.push(`*${day}*\n${lines}`);
      }
      replaceTag('jadwal_minggu_ini', blocks.join('\n\n'));
    }
  }

  if (has('jadwal_ujian')) {
    const exams = await jadwalService.getExamSchedules(null, true);
    if (!exams || exams.length === 0) {
      replaceTag('jadwal_ujian', '_Belum ada jadwal ujian aktif._');
    } else {
      const lines = exams.map((ex, i) => {
        const dateStr = formatter.formatDateIndo(new Date(ex.exam_date));
        return `${i + 1}. *[${(ex.exam_type || 'ujian').toUpperCase()}] ${ex.course_name}*\n   🗓️ ${dateStr} (${formatTime(ex.start_time)}-${formatTime(ex.end_time)} WIB)\n   📍 ${ex.room} (${ex.exam_format || 'Tatap Muka'})${ex.notes ? `\n   📌 ${ex.notes}` : ''}`;
      }).join('\n\n');
      replaceTag('jadwal_ujian', lines);
    }
  }

  if (has('tugas_aktif')) {
    const activeTasks = await jadwalService.getActiveTasks();
    if (!activeTasks || activeTasks.length === 0) {
      replaceTag('tugas_aktif', '_Tidak ada catatan tugas aktif saat ini._');
    } else {
      const lines = activeTasks.map((t, i) => {
        const dlTime = formatTime(t.deadline_time || '23:59:00');
        const dlDate = t.deadline_date ? formatDateIndo(new Date(`${t.deadline_date}T00:00:00`)) : '-';
        const cd = t.countdown_label ? ` (${t.countdown_label})` : '';
        return `${i + 1}. *${t.course_name}* — ${t.note}\n   ⏳ DL: ${dlDate}, ${dlTime} WIB${cd}`;
      }).join('\n');
      replaceTag('tugas_aktif', lines);
    }
  }

  if (has('saldo_kas')) {
    const summary = await kasService.getSaldoSummary();
    replaceTag('saldo_kas', formatter.formatRupiah(summary.saldo));
  }

  let cachedMonthly = null;
  const getMonthly = async () => {
    if (!cachedMonthly) {
      const period = await kasService.getActiveKasPeriod();
      cachedMonthly = await kasService.getMonthlyStatus(period.month, period.year);
    }
    return cachedMonthly;
  };

  if (has('iuran_bulan_ini')) {
    const st = await getMonthly();
    const collected = (st.all || []).reduce((acc, m) => acc + Number(m.allocated || 0), 0);
    replaceTag(
      'iuran_bulan_ini',
      `Bulan *${st.monthName} ${st.year}*: *${st.totalPaid}/${st.totalMembers}* Lunas${st.totalPartial > 0 ? `, ${st.totalPartial} Cicil` : ''}, ${st.totalUnpaid} Belum (Terkumpul: ${formatter.formatRupiah(collected)})`
    );
  }

  if (has('belum_bayar')) {
    const st = await getMonthly();
    const pending = [...(st.partial || []), ...(st.unpaid || [])];
    if (pending.length === 0) {
      replaceTag('belum_bayar', `🎉 Semua mahasiswa sudah lunas untuk bulan ${st.monthName} ${st.year}!`);
    } else {
      const lines = pending.map((m, i) =>
        `${i + 1}. ${m.name}${m.status === 'cicil' ? ` (kurang ${formatter.formatRupiah(m.remaining)})` : ''}`
      ).join('\n');
      replaceTag('belum_bayar', `*Daftar Belum Lunas (${st.monthName} ${st.year}):*\n${lines}`);
    }
  }

  if (has('pengeluaran_terakhir')) {
    const expenses = await kasService.getRecentExpenses(5);
    if (!expenses || expenses.length === 0) {
      replaceTag('pengeluaran_terakhir', '_Belum ada pengeluaran tercatat._');
    } else {
      const lines = expenses.map((e, i) =>
        `${i + 1}. ${e.description || 'Pengeluaran'} — *-${formatter.formatRupiah(e.amount)}*`
      ).join('\n');
      replaceTag('pengeluaran_terakhir', lines);
    }
  }

  return text;
}

export function buildDailyTasksReminderMessage(tasks = []) {
  const lines = tasks.map((t, idx) => {
    const dlDate = t.deadline_date
      ? formatDateIndo(new Date(`${String(t.deadline_date).slice(0, 10)}T00:00:00`))
      : '-';
    const dlTime = formatTime(t.deadline_time || '23:59:00');
    const cd = t.countdown_label || '';
    const urgencyIcon = t.days_left === 0 ? '🔥' : (t.days_left === 1 ? '⚠️' : '⏳');
    return (
      `${idx + 1}. 📖 *${t.course_name}*\n` +
      `   📌 ${t.note}\n` +
      `   ${urgencyIcon} Deadline: *${dlDate}*, *${dlTime} WIB* (*${cd}*)`
    );
  }).join('\n\n');

  return (
    `📚 *PENGINGAT TUGAS HARIAN (19:00 WIB)* 📚\n\n` +
    `Halo rekan-rekan, berikut daftar tugas aktif yang belum melewati deadline:\n\n` +
    `${lines}\n\n` +
    `Semangat mengerjakan tugasnya, jangan sampai lewat deadline! 🚀\n` +
    `_Ketik \`!bot tugas\` kapan saja untuk cek daftar tugas terbaru._`
  );
}

export function buildNewTaskAnnouncementMessage(schedule, task) {
  const dlDate = task.deadline_date
    ? formatDateIndo(new Date(`${String(task.deadline_date).slice(0, 10)}T00:00:00`))
    : '-';
  const dlTime = formatTime(task.deadline_time || '23:59:00');
  const cd = task.countdown_label ? ` (${task.countdown_label})` : '';

  return (
    `📢 *PENGUMUMAN: TUGAS BARU* 📌\n\n` +
    `📖 *Mata Kuliah* : *${schedule.course_name}*\n` +
    `👩‍🏫 *Dosen*       : ${schedule.lecturer}\n` +
    `📌 *Tugas*       : ${task.note}\n` +
    `⏳ *Deadline*    : *${dlDate}*, *${dlTime} WIB*${cd}\n\n` +
    `_Bot akan mengingatkan tugas ini setiap hari pukul 19:00 WIB sampai hari deadline._ 🚀`
  );
}

export default {
  getTemplates,
  getTemplate,
  updateTemplate,
  getSettings,
  getSetting,
  setSetting,
  renderTemplate,
  buildReminderMessage,
  buildDailyScheduleMessage,
  buildDailyTasksReminderMessage,
  buildNewTaskAnnouncementMessage,
  resolveBroadcastVariables
};
