import { query } from '../../config/database.js';
import { getIndonesianDayName, formatTime } from '../utils/formatter.js';
import { getSetting, setSetting } from './messageService.js';

export const ACADEMIC_CALENDAR = {
  academic_year: '2026/2027',
  semester: 1,
  sweat_week_uts: {
    type: 'uts',
    label: 'Minggu Tenang UTS',
    start: '2026-11-16',
    end: '2026-11-21'
  },
  exam_uts: {
    type: 'uts',
    label: 'Ujian Tengah Semester (UTS)',
    start: '2026-11-23',
    end: '2026-12-05'
  },
  classes_resume_post_uts: '2026-12-07',
  sweat_week_uas: {
    type: 'uas',
    label: 'Minggu Tenang UAS',
    start: '2027-01-25',
    end: '2027-01-30'
  },
  exam_uas: {
    type: 'uas',
    label: 'Ujian Akhir Semester (UAS)',
    start: '2027-02-01',
    end: '2027-02-13'
  }
};

/**
 * Menghitung tanggal rentang Minggu Tenang berdasarkan hari input admin:
 * - Jika diinput hari Senin (day 1): berlaku untuk minggu berjalan (Senin s.d. Sabtu)
 * - Jika diinput hari Jumat (5), Sabtu (6), atau Minggu (0): berlaku untuk minggu depannya (Senin depan s.d. Sabtu depan)
 * - Jika hari Selasa (2), Rabu (3), Kamis (4):
 *   Jika tanggal hari ini berada di dalam rentang kalender akademik, pakai kalender akademik.
 *   Jika tidak, gunakan Senin s.d. Sabtu minggu ini.
 */
export function calculateSweatWeekDates(inputDate = new Date(), examType = 'uts') {
  const d = new Date(inputDate);
  const day = d.getDay(); // 0 = Minggu, 1 = Senin, ..., 6 = Sabtu

  let mondayOffset = 0;
  if (day === 1) {
    mondayOffset = 0;
  } else if (day === 5) {
    mondayOffset = 3;
  } else if (day === 6) {
    mondayOffset = 2;
  } else if (day === 0) {
    mondayOffset = 1;
  } else {
    const calRange = examType === 'uas' ? ACADEMIC_CALENDAR.sweat_week_uas : ACADEMIC_CALENDAR.sweat_week_uts;
    const ymd = d.toISOString().slice(0, 10);
    if (ymd >= calRange.start && ymd <= calRange.end) {
      return { startDate: calRange.start, endDate: calRange.end };
    }
    mondayOffset = -(day - 1);
  }

  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() + mondayOffset);
  const saturday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 5);

  const formatYmd = dt => {
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const dayOfMonth = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${dayOfMonth}`;
  };

  return {
    startDate: formatYmd(monday),
    endDate: formatYmd(saturday)
  };
}

export function getExamPeriod(now = new Date()) {
  const ymd = now.toISOString().slice(0, 10);
  if (ymd >= ACADEMIC_CALENDAR.exam_uts.start && ymd <= ACADEMIC_CALENDAR.exam_uts.end) {
    return { isExam: true, type: 'uts', ...ACADEMIC_CALENDAR.exam_uts };
  }
  if (ymd >= ACADEMIC_CALENDAR.exam_uas.start && ymd <= ACADEMIC_CALENDAR.exam_uas.end) {
    return { isExam: true, type: 'uas', ...ACADEMIC_CALENDAR.exam_uas };
  }
  return { isExam: false, type: null };
}

export async function getSweatWeekConfig(now = new Date()) {
  const raw = await getSetting('sweat_week_config', '');
  if (!raw) return { isActive: false, type: null, startDate: null, endDate: null, exceptions: [], exceptionNotes: '' };

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.isActive) {
      return { isActive: false, type: null, startDate: null, endDate: null, exceptions: [], exceptionNotes: '' };
    }

    const ymd = now.toISOString().slice(0, 10);
    if (parsed.endDate && ymd > parsed.endDate) {
      parsed.isActive = false;
      await setSetting('sweat_week_config', JSON.stringify(parsed));
      return { isActive: false, type: null, startDate: null, endDate: null, exceptions: [], exceptionNotes: '' };
    }

    return parsed;
  } catch (err) {
    return { isActive: false, type: null, startDate: null, endDate: null, exceptions: [], exceptionNotes: '' };
  }
}

export async function setSweatWeekConfig({ type = 'uts', startDate = null, endDate = null, exceptions = [], note = '' }) {
  const dates = (startDate && endDate) 
    ? { startDate, endDate } 
    : calculateSweatWeekDates(new Date(), type);

  const config = {
    isActive: true,
    type: type.toLowerCase(),
    startDate: dates.startDate,
    endDate: dates.endDate,
    exceptions: Array.isArray(exceptions) ? exceptions : [],
    exceptionNotes: note || '',
    updatedAt: new Date().toISOString()
  };

  await setSetting('sweat_week_config', JSON.stringify(config));
  return config;
}

export async function resetSweatWeekConfig() {
  const current = await getSweatWeekConfig();
  current.isActive = false;
  await setSetting('sweat_week_config', JSON.stringify(current));
  return current;
}

/**
 * Menghitung tanggal pertemuan berikutnya untuk jadwal tertentu.
 * Jika hari ini adalah hari jadwal dan end_time belum lewat, return tanggal hari ini.
 * Jika end_time sudah lewat atau belum harinya, return tanggal pertemuan terdekat berikutnya.
 */
export function calculateNextMeetingDate(dayOfWeek, endTimeStr, now = new Date()) {
  const days = ['minggu', 'senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu'];
  const targetDayIdx = days.indexOf((dayOfWeek || '').toLowerCase().trim());
  if (targetDayIdx === -1) return null;

  const currentDayIdx = now.getDay();
  let diffDays = (targetDayIdx - currentDayIdx + 7) % 7;

  if (diffDays === 0 && endTimeStr) {
    const [endH, endM] = endTimeStr.split(':').map(Number);
    const currentH = now.getHours();
    const currentM = now.getMinutes();
    if (currentH > endH || (currentH === endH && currentM >= endM)) {
      diffDays = 7;
    }
  }

  const targetDate = new Date(now.getTime() + diffDays * 24 * 60 * 60 * 1000);
  const yyyy = targetDate.getFullYear();
  const mm = String(targetDate.getMonth() + 1).padStart(2, '0');
  const dd = String(targetDate.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Normalisasi jam "HH:mm" atau "HH.mm" menjadi "HH:mm:ss".
 */
function normalizeDbTime(timeStr) {
  if (!timeStr) return null;
  const clean = String(timeStr).trim().replace('.', ':');
  const m = clean.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const hh = String(Math.min(23, Math.max(0, parseInt(m[1], 10)))).padStart(2, '0');
  const mm = String(Math.min(59, Math.max(0, parseInt(m[2], 10)))).padStart(2, '0');
  const ss = m[3] ? String(Math.min(59, Math.max(0, parseInt(m[3], 10)))).padStart(2, '0') : '00';
  return `${hh}:${mm}:${ss}`;
}

function parseTimeToMinutes(timeStr) {
  if (!timeStr) return null;
  const parts = String(timeStr).trim().replace('.', ':').split(':').map(Number);
  if (parts.length < 2 || Number.isNaN(parts[0]) || Number.isNaN(parts[1])) return null;
  return parts[0] * 60 + parts[1];
}

/**
 * Menghapus log pengingat H-3 hari ini jika jam mulai baru masih > 180 menit dari sekarang,
 * sehingga pengingat H-3 untuk jam baru akan terkirim ulang.
 */
async function resetH3ReminderIfNeeded(scheduleId, targetDate, newStartTime, now = new Date()) {
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const todayDateStr = `${yyyy}-${mm}-${dd}`;
  if (targetDate !== todayDateStr) return;

  const startMinutes = parseTimeToMinutes(newStartTime);
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  if (startMinutes !== null && (startMinutes - currentMinutes) > 180) {
    await query(`
      DELETE FROM reminder_logs 
      WHERE schedule_id = ? AND reminder_type = '3_hours' AND reminder_date = ?
    `, [scheduleId, todayDateStr]);
  }
}

/**
 * Format Date / string tanggal menjadi 'YYYY-MM-DD' lokal.
 */
export function formatDateYmd(dateInput) {
  if (!dateInput) return '';
  if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}/.test(dateInput.trim())) {
    return dateInput.trim().slice(0, 10);
  }
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(dt.getTime())) return '';
  const yyyy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Menghitung sisa hari kalender dari `now` sampai `deadlineDate` ('YYYY-MM-DD')
 * serta label yang ramah dibaca ("Hari Ini!", "Besok (H-1)", "H-3", dll.).
 */
export function getDeadlineCountdown(deadlineDate, now = new Date()) {
  const ymd = formatDateYmd(deadlineDate);
  if (!ymd) return { daysLeft: null, label: '' };
  const todayYmd = formatDateYmd(now);
  const [ty, tm, td] = todayYmd.split('-').map(Number);
  const [dy, dm, dd] = ymd.split('-').map(Number);
  const todayUtc = Date.UTC(ty, tm - 1, td);
  const deadlineUtc = Date.UTC(dy, dm - 1, dd);
  const daysLeft = Math.round((deadlineUtc - todayUtc) / 86400000);

  let label = '';
  if (daysLeft < 0) label = `Lewat ${Math.abs(daysLeft)} hari`;
  else if (daysLeft === 0) label = 'Hari Ini!';
  else if (daysLeft === 1) label = 'Besok (H-1)';
  else label = `H-${daysLeft}`;

  return { daysLeft, label };
}

/**
 * Migrasi otomatis idempoten untuk tabel `schedule_tasks` dan memindahkan `schedules.temp_note` lama yang masih aktif.
 */
export async function ensureScheduleTasksSchema() {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS \`schedule_tasks\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`schedule_id\` INT NOT NULL,
        \`note\` TEXT NOT NULL,
        \`deadline_date\` DATE NOT NULL,
        \`deadline_time\` TIME NOT NULL DEFAULT '23:59:00',
        \`has_custom_time\` BOOLEAN NOT NULL DEFAULT FALSE,
        \`created_by\` VARCHAR(100) NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX \`idx_schedule_id\` (\`schedule_id\`),
        INDEX \`idx_deadline\` (\`deadline_date\`, \`deadline_time\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // Migrasi 1x temp_note lama yang masih belum expired ke schedule_tasks
    const legacyRows = await query(`
      SELECT id, temp_note, temp_note_date, end_time
      FROM schedules
      WHERE temp_note IS NOT NULL AND TRIM(temp_note) != ''
        AND temp_note_date IS NOT NULL
        AND TIMESTAMP(CONCAT(DATE_FORMAT(temp_note_date, '%Y-%m-%d'), ' ', COALESCE(end_time, '23:59:00'))) > NOW()
    `);
    for (const row of legacyRows) {
      const ymd = formatDateYmd(row.temp_note_date);
      const t = row.end_time ? String(row.end_time).slice(0, 8) : '23:59:00';
      await query(
        `INSERT INTO schedule_tasks (schedule_id, note, deadline_date, deadline_time, has_custom_time, created_by)
         VALUES (?, ?, ?, ?, 1, 'migrasi_temp_note')`,
        [row.id, row.temp_note.trim(), ymd, t]
      );
      await query('UPDATE schedules SET temp_note = NULL, temp_note_date = NULL WHERE id = ?', [row.id]);
    }
    if (legacyRows.length > 0) {
      console.log(`[JADWAL] Berhasil memigrasikan ${legacyRows.length} tugas lama ke tabel schedule_tasks.`);
    }
    return true;
  } catch (err) {
    console.error('[JADWAL] Gagal memastikan tabel schedule_tasks:', err.message);
    return false;
  }
}

/**
 * Menghapus otomatis tugas yang sudah melewati tanggal + jam deadline.
 */
export async function cleanExpiredTasks() {
  try {
    await query(`
      DELETE FROM schedule_tasks
      WHERE TIMESTAMP(CONCAT(DATE_FORMAT(deadline_date, '%Y-%m-%d'), ' ', COALESCE(deadline_time, '23:59:00'))) <= NOW()
    `);
  } catch (err) {
    // Jika tabel belum dibuat pada environment lama, jangan memblokir query jadwal
    if (!String(err.message || '').includes("doesn't exist")) {
      console.error('[JADWAL] Error cleaning expired tasks:', err.message);
    }
  }
}

/**
 * Melampirkan array `tasks` aktif dan ringkasan `temp_note` ke daftar jadwal.
 */
async function attachTasksToSchedules(schedules) {
  if (!Array.isArray(schedules) || schedules.length === 0) return schedules;
  const ids = schedules.map(s => s.id).filter(Boolean);
  if (ids.length === 0) return schedules;

  let taskRows = [];
  try {
    const placeholders = ids.map(() => '?').join(',');
    taskRows = await query(
      `SELECT id, schedule_id, note, DATE_FORMAT(deadline_date, '%Y-%m-%d') AS deadline_date,
              TIME_FORMAT(deadline_time, '%H:%i:%s') AS deadline_time, has_custom_time, created_by, created_at
       FROM schedule_tasks
       WHERE schedule_id IN (${placeholders})
       ORDER BY deadline_date ASC, deadline_time ASC, id ASC`,
      ids
    );
  } catch (_) {
    return schedules.map(s => ({ ...s, tasks: [] }));
  }

  const now = new Date();
  const bySchedule = new Map();
  for (const t of taskRows) {
    const cd = getDeadlineCountdown(t.deadline_date, now);
    const enriched = {
      ...t,
      has_custom_time: Boolean(t.has_custom_time),
      days_left: cd.daysLeft,
      countdown_label: cd.label
    };
    if (!bySchedule.has(t.schedule_id)) bySchedule.set(t.schedule_id, []);
    bySchedule.get(t.schedule_id).push(enriched);
  }

  return schedules.map(s => {
    const tasks = bySchedule.get(s.id) || [];
    const summaryNote = tasks.length > 0
      ? tasks.map(t => {
          const dl = `${t.deadline_date}${t.has_custom_time ? ' ' + formatTime(t.deadline_time) : ''}`;
          return `${t.note} (DL: ${dl} · ${t.countdown_label})`;
        }).join(' | ')
      : s.temp_note;
    return {
      ...s,
      tasks,
      temp_note: summaryNote || null
    };
  });
}

/**
 * Membersihkan otomatis catatan tugas 1x dan status perkuliahan khusus (batal/online/ganti_jam/pindah)
 * setelah jam selesai perkuliahan lewat.
 */
export async function cleanExpiredOverrides() {
  try {
    // 1. Bersihkan tugas ber-deadline yang sudah lewat
    await cleanExpiredTasks();

    // 1b. Bersihkan temp_note legacy yang sudah lewat
    await query(`
      UPDATE schedules 
      SET temp_note = NULL, temp_note_date = NULL 
      WHERE temp_note_date IS NOT NULL 
        AND TIMESTAMP(CONCAT(DATE_FORMAT(temp_note_date, '%Y-%m-%d'), ' ', end_time)) <= NOW()
    `);

    // 2. Bersihkan status override 'batal' yang sudah lewat
    await query(`
      UPDATE schedules 
      SET status_override = 'normal', status_note = NULL, override_date = NULL,
          override_day = NULL, override_start_time = NULL, override_end_time = NULL, override_location = NULL
      WHERE status_override = 'batal' 
        AND override_date IS NOT NULL 
        AND TIMESTAMP(CONCAT(DATE_FORMAT(override_date, '%Y-%m-%d'), ' ', end_time)) <= NOW()
    `);

    // 3. Bersihkan status override 'online', 'ganti_jam', dan 'pindah' setelah jam selesai efektif lewat
    await query(`
      UPDATE schedules 
      SET status_override = 'normal', status_note = NULL, override_date = NULL,
          override_day = NULL, override_start_time = NULL, override_end_time = NULL, override_location = NULL
      WHERE status_override IN ('online', 'ganti_jam', 'pindah') 
        AND override_date IS NOT NULL 
        AND TIMESTAMP(CONCAT(DATE_FORMAT(override_date, '%Y-%m-%d'), ' ', COALESCE(override_end_time, end_time))) <= NOW()
    `);
  } catch (err) {
    console.error('[JADWAL] Error cleaning expired overrides:', err.message);
  }
}

export const cleanExpiredTempNotes = cleanExpiredOverrides;

export async function getAllSchedules(isActiveOnly = false) {
  await cleanExpiredOverrides();
  const sql = isActiveOnly
    ? `SELECT * FROM schedules WHERE is_active = TRUE ORDER BY 
        FIELD(day_of_week, 'senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu'), 
        start_time ASC`
    : `SELECT * FROM schedules ORDER BY 
        FIELD(day_of_week, 'senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu'), 
        start_time ASC`;
  const rows = await query(sql);
  return await attachTasksToSchedules(rows);
}

export async function getScheduleById(id) {
  const rows = await query('SELECT * FROM schedules WHERE id = ?', [id]);
  if (!rows[0]) return null;
  const enriched = await attachTasksToSchedules([rows[0]]);
  return enriched[0] || null;
}

export async function getTodaySchedules(customDay = null) {
  await cleanExpiredOverrides();
  const day = (customDay || getIndonesianDayName()).toLowerCase().trim();
  const rows = await query(`
    SELECT * FROM schedules 
    WHERE is_active = TRUE 
      AND (
        (day_of_week = ? AND (status_override != 'pindah' OR status_override IS NULL))
        OR (status_override = 'pindah' AND override_day = ?)
      )
    ORDER BY 
      CASE 
        WHEN status_override = 'pindah' AND override_day = ? AND override_start_time IS NOT NULL THEN override_start_time
        WHEN status_override IN ('ganti_jam', 'online') AND override_start_time IS NOT NULL THEN override_start_time
        ELSE start_time 
      END ASC
  `, [day, day, day]);
  return await attachTasksToSchedules(rows);
}

export async function addSchedule({ day_of_week, start_time, end_time, course_name, lecturer, note = '' }) {
  const result = await query(`
    INSERT INTO schedules (day_of_week, start_time, end_time, course_name, lecturer, note, is_active)
    VALUES (?, ?, ?, ?, ?, ?, TRUE)
  `, [
    day_of_week.toLowerCase().trim(),
    start_time.trim(),
    end_time.trim(),
    course_name.trim(),
    lecturer.trim(),
    note ? note.trim() : null
  ]);
  return result.insertId;
}

export async function addBulkSchedules(list) {
  const inserted = [];
  for (const s of list) {
    const id = await addSchedule(s);
    inserted.push({ ...s, id });
  }
  return inserted;
}

export async function updateSchedule(id, { day_of_week, start_time, end_time, course_name, lecturer, note = '', is_active = true }) {
  await query(`
    UPDATE schedules 
    SET day_of_week = ?, start_time = ?, end_time = ?, course_name = ?, lecturer = ?, note = ?, is_active = ?
    WHERE id = ?
  `, [
    day_of_week.toLowerCase().trim(),
    start_time.trim(),
    end_time.trim(),
    course_name.trim(),
    lecturer.trim(),
    note ? note.trim() : null,
    is_active ? 1 : 0,
    id
  ]);
}

export async function deleteSchedule(id) {
  await query(`
    DELETE FROM schedule_tasks WHERE schedule_id = ?
  `, [id]).catch(() => {});
  await query('DELETE FROM schedules WHERE id = ?', [id]);
}

export async function toggleSchedule(id) {
  await query('UPDATE schedules SET is_active = NOT is_active WHERE id = ?', [id]);
}

/**
 * Mencari jadwal yang perlu dikirimi notifikasi:
 * 1. Pengingat Hari-H (Jam 00:00 WIB): Mengirimkan 1 pesan rangkuman seluruh jadwal hari itu.
 * 2. Pengingat H-3 Jam Sebelum Kelas: Rentang 175 - 185 menit sebelum kelas dimulai.
 */
export async function getPendingReminders(now = new Date()) {
  await cleanExpiredOverrides();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const todayDateStr = `${yyyy}-${mm}-${dd}`;
  const day = getIndonesianDayName(now).toLowerCase().trim();
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  const currentHour = now.getHours();
  const currentMinute = now.getMinutes();

  // 1. CEK PERIODE UJIAN (UTS / UAS): Kuliah reguler LIBUR PENUH
  const examPeriod = getExamPeriod(now);
  if (examPeriod.isExam) {
    return []; // Kuliah reguler tidak dikirimi pengingat sama sekali selama masa UTS/UAS
  }

  // 2. CEK MINGGU TENANG (SWEAT WEEK): Hanya matkul pengecualian yang masuk
  const sweatWeek = await getSweatWeekConfig(now);
  const isSweatWeekActive = sweatWeek.isActive && todayDateStr >= sweatWeek.startDate && todayDateStr <= sweatWeek.endDate;

  let schedules = await getTodaySchedules(day);

  if (isSweatWeekActive) {
    const exceptions = (sweatWeek.exceptions || []).map(e => String(e).toLowerCase().trim());
    // Filter hanya matkul yang terdaftar sebagai pengecualian (tetap masuk)
    schedules = schedules.filter(s => {
      const matchName = exceptions.some(ex => s.course_name.toLowerCase().includes(ex) || ex.includes(s.course_name.toLowerCase()));
      const matchId = exceptions.includes(String(s.id));
      return matchName || matchId;
    });

    schedules = schedules.map(s => ({
      ...s,
      isSweatWeekException: true,
      sweatWeekType: sweatWeek.type
    }));
  }

  if (schedules.length === 0) {
    return [];
  }

  const pending = [];

  // 1. Pengingat Jam 00:00 (H-0 / Hari Itu)
  // Window toleransi: 00:00 - 00:05 WIB
  if (currentHour === 0 && currentMinute >= 0 && currentMinute <= 5) {
    const alreadySentDaily = await isReminderSent(0, 'reminder_daily', todayDateStr);
    if (!alreadySentDaily) {
      // Hanya kirim jika ada matkul hari ini yang aktif / tidak dibatalkan
      const activeClasses = schedules.filter(s => s.status_override !== 'batal');
      if (activeClasses.length > 0) {
        pending.push({
          type: 'reminder_daily',
          schedules,
          todayDateStr,
          day
        });
      }
    }
  }

  // 2. Pengingat H-3 Jam Sebelum Kelas (Rentang 175 - 185 menit sebelum start_time)
  for (const s of schedules) {
    // JIKA KELAS DIBATALKAN / KOSONG: JANGAN KIRIM PENGINGAT
    if (s.status_override === 'batal') {
      continue;
    }

    const hasOverrideTime =
      (s.status_override === 'pindah' && s.override_day === day && s.override_start_time) ||
      (s.status_override === 'ganti_jam' && s.override_start_time) ||
      (s.status_override === 'online' && s.override_start_time);
    const effectiveStartTime = hasOverrideTime ? s.override_start_time : s.start_time;

    const [startH, startM] = effectiveStartTime.split(':').map(Number);
    const startMinutes = startH * 60 + startM;
    const diff = startMinutes - currentMinutes;

    // Cek pengingat 3 Jam (antara 175 sampai 185 menit sebelum kelas)
    if (diff >= 175 && diff <= 185) {
      const alreadySent = await isReminderSent(s.id, '3_hours', todayDateStr);
      if (!alreadySent) {
        pending.push({
          schedule: s,
          type: '3_hours',
          todayDateStr
        });
      }
    }
  }

  return pending;
}

export async function isReminderSent(schedule_id, reminder_type, reminder_date) {
  const rows = await query(`
    SELECT id FROM reminder_logs 
    WHERE schedule_id = ? AND reminder_type = ? AND reminder_date = ?
    LIMIT 1
  `, [schedule_id, reminder_type, reminder_date]);
  return rows.length > 0;
}

export async function markReminderSent(schedule_id, reminder_type, reminder_date) {
  await query(`
    INSERT INTO reminder_logs (schedule_id, reminder_type, reminder_date)
    VALUES (?, ?, ?)
    ON DUPLICATE KEY UPDATE sent_at = CURRENT_TIMESTAMP
  `, [schedule_id, reminder_type, reminder_date]);
}

/**
 * Menambah tugas baru ber-deadline untuk mata kuliah tertentu (mendukung >1 tugas per matkul).
 */
export async function addScheduleTask({ schedule_id, note, deadline_date, deadline_time = null, created_by = null }) {
  const schedule = await getScheduleById(schedule_id);
  if (!schedule) throw new Error('Jadwal perkuliahan tidak ditemukan.');

  const cleanNote = String(note || '').trim();
  if (!cleanNote) throw new Error('Catatan tugas wajib diisi.');

  const cleanDate = formatDateYmd(deadline_date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    throw new Error('Tanggal deadline tidak valid (gunakan format YYYY-MM-DD).');
  }

  const rawTime = String(deadline_time || '').trim();
  const hasCustomTime = Boolean(rawTime);
  const cleanTime = hasCustomTime ? normalizeDbTime(rawTime) : '23:59:00';
  if (hasCustomTime && !cleanTime) {
    throw new Error('Format jam deadline tidak valid (gunakan HH:mm).');
  }

  const res = await query(
    `INSERT INTO schedule_tasks (schedule_id, note, deadline_date, deadline_time, has_custom_time, created_by)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [schedule.id, cleanNote, cleanDate, cleanTime, hasCustomTime ? 1 : 0, created_by]
  );

  const task = await getTaskById(res.insertId);
  return { task, schedule };
}

export async function getTaskById(taskId) {
  const rows = await query(
    `SELECT t.id, t.schedule_id, t.note,
            DATE_FORMAT(t.deadline_date, '%Y-%m-%d') AS deadline_date,
            TIME_FORMAT(t.deadline_time, '%H:%i:%s') AS deadline_time,
            t.has_custom_time, t.created_by, t.created_at,
            s.course_name, s.lecturer, s.day_of_week, s.start_time, s.end_time, s.note AS schedule_note
     FROM schedule_tasks t
     JOIN schedules s ON s.id = t.schedule_id
     WHERE t.id = ?
     LIMIT 1`,
    [taskId]
  );
  if (!rows[0]) return null;
  const cd = getDeadlineCountdown(rows[0].deadline_date);
  return {
    ...rows[0],
    has_custom_time: Boolean(rows[0].has_custom_time),
    days_left: cd.daysLeft,
    countdown_label: cd.label
  };
}

export async function updateScheduleTask(taskId, { note, deadline_date, deadline_time = null }) {
  const existing = await getTaskById(taskId);
  if (!existing) throw new Error('Tugas tidak ditemukan.');

  const cleanNote = String(note || '').trim();
  if (!cleanNote) throw new Error('Catatan tugas wajib diisi.');

  const cleanDate = formatDateYmd(deadline_date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    throw new Error('Tanggal deadline tidak valid (gunakan format YYYY-MM-DD).');
  }

  const rawTime = String(deadline_time || '').trim();
  const hasCustomTime = Boolean(rawTime);
  const cleanTime = hasCustomTime ? normalizeDbTime(rawTime) : '23:59:00';
  if (hasCustomTime && !cleanTime) {
    throw new Error('Format jam deadline tidak valid (gunakan HH:mm).');
  }

  await query(
    `UPDATE schedule_tasks
     SET note = ?, deadline_date = ?, deadline_time = ?, has_custom_time = ?
     WHERE id = ?`,
    [cleanNote, cleanDate, cleanTime, hasCustomTime ? 1 : 0, taskId]
  );

  return await getTaskById(taskId);
}

export async function deleteScheduleTask(taskId) {
  const existing = await getTaskById(taskId);
  if (!existing) throw new Error('Tugas tidak ditemukan.');
  await query('DELETE FROM schedule_tasks WHERE id = ?', [taskId]);
  return existing;
}

/**
 * Menyimpan catatan tugas / barang bawaan (kompatibilitas mundur → simpan ke schedule_tasks).
 */
export async function setTempNote(id, note) {
  const schedule = await getScheduleById(id);
  if (!schedule) throw new Error('Jadwal perkuliahan tidak ditemukan');

  const cleanNote = note ? note.trim() : null;
  if (!cleanNote) {
    await clearTempNote(id);
    return { schedule, temp_note: null, temp_note_date: null };
  }

  const targetDate = calculateNextMeetingDate(schedule.day_of_week, schedule.end_time);
  const { task } = await addScheduleTask({
    schedule_id: id,
    note: cleanNote,
    deadline_date: targetDate,
    deadline_time: schedule.end_time
  });

  return {
    schedule: { ...schedule, temp_note: cleanNote, temp_note_date: targetDate },
    task,
    temp_note: cleanNote,
    temp_note_date: targetDate
  };
}

/**
 * Menghapus/mereset seluruh catatan tugas sementara untuk jadwal tertentu.
 */
export async function clearTempNote(id) {
  await query('DELETE FROM schedule_tasks WHERE schedule_id = ?', [id]).catch(() => {});
  await query(`
    UPDATE schedules 
    SET temp_note = NULL, temp_note_date = NULL 
    WHERE id = ?
  `, [id]);
}

/**
 * Mendapatkan semua tugas ber-deadline yang masih aktif (diurutkan dari deadline terdekat).
 */
export async function getActiveTasks(now = new Date()) {
  await cleanExpiredTasks();
  const rows = await query(`
    SELECT t.id, t.schedule_id, t.note,
           DATE_FORMAT(t.deadline_date, '%Y-%m-%d') AS deadline_date,
           TIME_FORMAT(t.deadline_time, '%H:%i:%s') AS deadline_time,
           t.has_custom_time, t.created_by, t.created_at,
           s.course_name, s.lecturer, s.day_of_week, s.start_time, s.end_time, s.note AS schedule_note
    FROM schedule_tasks t
    JOIN schedules s ON s.id = t.schedule_id
    WHERE s.is_active = TRUE
    ORDER BY t.deadline_date ASC, t.deadline_time ASC, t.id ASC
  `);
  return rows.map(r => {
    const cd = getDeadlineCountdown(r.deadline_date, now);
    return {
      ...r,
      has_custom_time: Boolean(r.has_custom_time),
      days_left: cd.daysLeft,
      countdown_label: cd.label
    };
  });
}

/**
 * Cek apakah pengingat tugas harian jam 19:00 WIB perlu dikirim hari ini.
 */
export async function getPendingDailyTaskReminder(now = new Date()) {
  const currentHour = now.getHours();
  const currentMinute = now.getMinutes();
  if (!(currentHour === 19 && currentMinute >= 0 && currentMinute <= 5)) {
    return null;
  }

  const todayDateStr = formatDateYmd(now);
  const alreadySent = await isReminderSent(0, 'reminder_tasks_daily', todayDateStr);
  if (alreadySent) return null;

  const tasks = await getActiveTasks(now);
  if (!tasks || tasks.length === 0) return null;

  return {
    type: 'reminder_tasks_daily',
    tasks,
    todayDateStr
  };
}

/**
 * Mencari jadwal berdasarkan ID atau nama mata kuliah (pencarian fleksibel)
 */
export async function findScheduleByQuery(queryStr) {
  if (!queryStr) return null;
  const clean = queryStr.trim().toLowerCase();

  // 1. Cek apakah input adalah angka ID
  if (/^\d+$/.test(clean)) {
    const s = await getScheduleById(parseInt(clean, 10));
    if (s) return s;
  }

  // 2. Cek berdasarkan nama mata kuliah
  const rows = await query(`
    SELECT * FROM schedules 
    WHERE LOWER(course_name) LIKE ? 
    ORDER BY is_active DESC, id ASC
  `, [`%${clean}%`]);

  if (rows.length === 0) return null;

  // Prioritaskan exact match jika ada
  const exact = rows.find(r => r.course_name.toLowerCase() === clean);
  return exact || rows[0];
}

/**
 * Menandai kelas BATAL / KOSONG untuk 1x pertemuan terdekat
 */
export async function setClassCancelled(id, reason = '', overrideDate = null) {
  const schedule = await getScheduleById(id);
  if (!schedule) throw new Error('Jadwal perkuliahan tidak ditemukan');

  const targetDate = overrideDate || calculateNextMeetingDate(schedule.day_of_week, schedule.end_time);
  const cleanReason = reason ? reason.trim() : 'Dosen berhalangan hadir / kelas kosong';

  await query(`
    UPDATE schedules 
    SET status_override = 'batal', status_note = ?, override_date = ? 
    WHERE id = ?
  `, [cleanReason, targetDate, id]);

  return { ...schedule, status_override: 'batal', status_note: cleanReason, override_date: targetDate };
}

/**
 * Mengalihkan kelas menjadi KULIAH ONLINE (DARING) untuk 1x pertemuan terdekat.
 * Mendukung perubahan jam opsional (timeOverride: { startTime, endTime }).
 */
export async function setClassOnline(id, linkInfo = '', overrideDate = null, timeOverride = {}) {
  const schedule = await getScheduleById(id);
  if (!schedule) throw new Error('Jadwal perkuliahan tidak ditemukan');

  const { startTime = null, endTime = null } = timeOverride || {};
  const hasNewTime = Boolean(startTime || endTime);
  let cleanStart = null;
  let cleanEnd = null;

  if (hasNewTime) {
    cleanStart = normalizeDbTime(startTime);
    cleanEnd = normalizeDbTime(endTime);
    if (!cleanStart || !cleanEnd) {
      throw new Error('Jam mulai dan jam selesai baru wajib diisi dengan format yang valid (HH:mm).');
    }
    const startMin = parseTimeToMinutes(cleanStart);
    const endMin = parseTimeToMinutes(cleanEnd);
    if (endMin <= startMin) {
      throw new Error('Jam selesai baru harus lebih besar dari jam mulai baru.');
    }
  }

  const effectiveEnd = cleanEnd || schedule.end_time;
  const targetDate = overrideDate || calculateNextMeetingDate(schedule.day_of_week, effectiveEnd);
  const cleanLink = linkInfo ? linkInfo.trim() : 'Via Zoom / Google Meet (link menyusul)';

  await query(`
    UPDATE schedules 
    SET status_override = 'online',
        status_note = ?,
        override_date = ?,
        override_day = NULL,
        override_start_time = ?,
        override_end_time = ?,
        override_location = NULL
    WHERE id = ?
  `, [cleanLink, targetDate, cleanStart, cleanEnd, id]);

  if (cleanStart) {
    await resetH3ReminderIfNeeded(id, targetDate, cleanStart);
  }

  return {
    ...schedule,
    status_override: 'online',
    status_note: cleanLink,
    override_date: targetDate,
    override_day: null,
    override_start_time: cleanStart,
    override_end_time: cleanEnd,
    override_location: null
  };
}

/**
 * Mengganti jam kuliah untuk 1x pertemuan terdekat (hari & ruang tetap reguler).
 */
export async function setClassTimeChanged(id, { startTime, endTime, reason = '', overrideDate = null }) {
  const schedule = await getScheduleById(id);
  if (!schedule) throw new Error('Jadwal perkuliahan tidak ditemukan');

  const cleanStart = normalizeDbTime(startTime);
  const cleanEnd = normalizeDbTime(endTime);
  if (!cleanStart || !cleanEnd) {
    throw new Error('Jam mulai dan jam selesai baru wajib diisi dengan format yang valid (HH:mm).');
  }
  if (parseTimeToMinutes(cleanEnd) <= parseTimeToMinutes(cleanStart)) {
    throw new Error('Jam selesai baru harus lebih besar dari jam mulai baru.');
  }

  const targetDate = overrideDate || calculateNextMeetingDate(schedule.day_of_week, cleanEnd);
  const cleanReason = reason ? reason.trim() : '';

  await query(`
    UPDATE schedules 
    SET status_override = 'ganti_jam',
        status_note = ?,
        override_date = ?,
        override_day = NULL,
        override_start_time = ?,
        override_end_time = ?,
        override_location = NULL
    WHERE id = ?
  `, [cleanReason || null, targetDate, cleanStart, cleanEnd, id]);

  await resetH3ReminderIfNeeded(id, targetDate, cleanStart);

  return {
    ...schedule,
    status_override: 'ganti_jam',
    status_note: cleanReason || null,
    override_date: targetDate,
    override_day: null,
    override_start_time: cleanStart,
    override_end_time: cleanEnd,
    override_location: null
  };
}

/**
 * Memindahkan jadwal perkuliahan (Kuliah Pengganti) untuk 1x pertemuan
 */
export async function setClassRescheduled(id, { newDay, startTime, endTime, newLocation = '', overrideDate = null }) {
  const schedule = await getScheduleById(id);
  if (!schedule) throw new Error('Jadwal perkuliahan tidak ditemukan');

  const cleanDay = newDay.toLowerCase().trim();
  const cleanStart = normalizeDbTime(startTime) || (startTime.length === 5 ? `${startTime}:00` : startTime);
  const cleanEnd = normalizeDbTime(endTime) || (endTime.length === 5 ? `${endTime}:00` : endTime);
  const cleanLoc = newLocation ? newLocation.trim() : (schedule.note || 'Sesuai info');
  const targetDate = overrideDate || calculateNextMeetingDate(cleanDay, cleanEnd);
  const noteText = `Pindah ke ${cleanDay.toUpperCase()} (${formatTime(cleanStart)} - ${formatTime(cleanEnd)} WIB) di ${cleanLoc}`;

  await query(`
    UPDATE schedules 
    SET status_override = 'pindah', 
        status_note = ?, 
        override_date = ?, 
        override_day = ?, 
        override_start_time = ?, 
        override_end_time = ?, 
        override_location = ?
    WHERE id = ?
  `, [noteText, targetDate, cleanDay, cleanStart, cleanEnd, cleanLoc, id]);

  await resetH3ReminderIfNeeded(id, targetDate, cleanStart);

  return {
    ...schedule,
    status_override: 'pindah',
    status_note: noteText,
    override_date: targetDate,
    override_day: cleanDay,
    override_start_time: cleanStart,
    override_end_time: cleanEnd,
    override_location: cleanLoc
  };
}

/**
 * Mengembalikan status kelas ke NORMAL (Reguler)
 */
export async function resetClassStatus(id) {
  const schedule = await getScheduleById(id);
  if (!schedule) throw new Error('Jadwal perkuliahan tidak ditemukan');

  await query(`
    UPDATE schedules 
    SET status_override = 'normal', status_note = NULL, override_date = NULL,
        override_day = NULL, override_start_time = NULL, override_end_time = NULL, override_location = NULL
    WHERE id = ?
  `, [id]);

  return { ...schedule, status_override: 'normal', status_note: null };
}

// ==========================================================
// PENGELOLAAN JADWAL UJIAN (UTS / UAS) & PENGINGAT
// ==========================================================

export async function getExamSchedules(examType = null, isActiveOnly = true) {
  let sql = 'SELECT * FROM exam_schedules WHERE 1=1';
  const params = [];
  if (examType) {
    sql += ' AND exam_type = ?';
    params.push(examType.toLowerCase());
  }
  if (isActiveOnly) {
    sql += ' AND is_active = TRUE';
  }
  sql += ' ORDER BY exam_date ASC, start_time ASC';
  return await query(sql, params);
}

export async function getExamById(id) {
  const [row] = await query('SELECT * FROM exam_schedules WHERE id = ?', [id]);
  return row || null;
}

export async function addExamSchedule({ exam_type, semester = 1, academic_year = '2026/2027', course_name, exam_date, start_time, end_time, room = 'Sesuai info', exam_format = 'Tatap Muka', notes = '' }) {
  const res = await query(`
    INSERT INTO exam_schedules (exam_type, semester, academic_year, course_name, exam_date, start_time, end_time, room, exam_format, notes, is_active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE)
  `, [
    exam_type.toLowerCase().trim(),
    semester,
    academic_year,
    course_name.trim(),
    exam_date,
    start_time,
    end_time,
    room.trim() || 'Sesuai info',
    exam_format.trim() || 'Tatap Muka',
    notes ? notes.trim() : null
  ]);
  return res.insertId;
}

export async function updateExamSchedule(id, { exam_type, semester, academic_year, course_name, exam_date, start_time, end_time, room, exam_format, notes, is_active }) {
  await query(`
    UPDATE exam_schedules 
    SET exam_type = ?, semester = ?, academic_year = ?, course_name = ?, exam_date = ?, start_time = ?, end_time = ?, room = ?, exam_format = ?, notes = ?, is_active = ?
    WHERE id = ?
  `, [
    exam_type.toLowerCase().trim(),
    semester || 1,
    academic_year || '2026/2027',
    course_name.trim(),
    exam_date,
    start_time,
    end_time,
    room.trim() || 'Sesuai info',
    exam_format.trim() || 'Tatap Muka',
    notes ? notes.trim() : null,
    is_active ? 1 : 0,
    id
  ]);
}

export async function deleteExamSchedule(id) {
  await query('DELETE FROM exam_schedules WHERE id = ?', [id]);
  await query('DELETE FROM exam_reminder_logs WHERE exam_id = ?', [id]);
}

export async function isExamReminderSent(exam_id, reminder_type, reminder_date) {
  const rows = await query(`
    SELECT id FROM exam_reminder_logs 
    WHERE exam_id = ? AND reminder_type = ? AND reminder_date = ?
    LIMIT 1
  `, [exam_id, reminder_type, reminder_date]);
  return rows.length > 0;
}

export async function markExamReminderSent(exam_id, reminder_type, reminder_date) {
  await query(`
    INSERT INTO exam_reminder_logs (exam_id, reminder_type, reminder_date)
    VALUES (?, ?, ?)
    ON DUPLICATE KEY UPDATE sent_at = CURRENT_TIMESTAMP
  `, [exam_id, reminder_type, reminder_date]);
}

/**
 * Mencari pengingat jadwal ujian yang pending:
 * 1. H-1 Malam (Jam 20:00 - 20:05 WIB): Kirim rangkuman seluruh ujian BESOK
 * 2. Hari-H: 3 Jam Sebelum Jadwal Ujian Dimulai (diff 175 - 185 menit)
 */
export async function getPendingExamReminders(now = new Date()) {
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const todayDateStr = `${yyyy}-${mm}-${dd}`;
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  const currentHour = now.getHours();
  const currentMinute = now.getMinutes();

  const pending = [];

  // 1. Pengingat H-1 Malam (20:00 - 20:05 WIB) untuk ujian BESOK
  if (currentHour === 20 && currentMinute >= 0 && currentMinute <= 5) {
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const tomY = tomorrow.getFullYear();
    const tomM = String(tomorrow.getMonth() + 1).padStart(2, '0');
    const tomD = String(tomorrow.getDate()).padStart(2, '0');
    const tomorrowDateStr = `${tomY}-${tomM}-${tomD}`;

    const tomorrowExams = await query(`
      SELECT * FROM exam_schedules 
      WHERE exam_date = ? AND is_active = TRUE 
      ORDER BY start_time ASC
    `, [tomorrowDateStr]);

    if (tomorrowExams.length > 0) {
      const alreadySent = await isExamReminderSent(0, 'exam_h1', todayDateStr);
      if (!alreadySent) {
        pending.push({
          type: 'exam_h1',
          exams: tomorrowExams,
          examDateStr: tomorrowDateStr,
          todayDateStr
        });
      }
    }
  }

  // 2. Pengingat Hari-H: 3 Jam Sebelum Jadwal Ujian Dimulai (diff 175 - 185 menit)
  const todayExams = await query(`
    SELECT * FROM exam_schedules 
    WHERE exam_date = ? AND is_active = TRUE 
    ORDER BY start_time ASC
  `, [todayDateStr]);

  for (const ex of todayExams) {
    const [startH, startM] = ex.start_time.split(':').map(Number);
    const startMinutes = startH * 60 + startM;
    const diff = startMinutes - currentMinutes;

    if (diff >= 175 && diff <= 185) {
      const alreadySent = await isExamReminderSent(ex.id, 'exam_3_hours', todayDateStr);
      if (!alreadySent) {
        pending.push({
          type: 'exam_3_hours',
          exam: ex,
          todayDateStr
        });
      }
    }
  }

  return pending;
}

export default {
  ACADEMIC_CALENDAR,
  calculateSweatWeekDates,
  getExamPeriod,
  getSweatWeekConfig,
  setSweatWeekConfig,
  resetSweatWeekConfig,
  getAllSchedules,
  getScheduleById,
  getTodaySchedules,
  addSchedule,
  addBulkSchedules,
  updateSchedule,
  deleteSchedule,
  toggleSchedule,
  getPendingReminders,
  isReminderSent,
  markReminderSent,
  calculateNextMeetingDate,
  cleanExpiredTempNotes,
  cleanExpiredOverrides,
  ensureScheduleTasksSchema,
  cleanExpiredTasks,
  formatDateYmd,
  getDeadlineCountdown,
  addScheduleTask,
  getTaskById,
  updateScheduleTask,
  deleteScheduleTask,
  getPendingDailyTaskReminder,
  setTempNote,
  clearTempNote,
  getActiveTasks,
  findScheduleByQuery,
  setClassCancelled,
  setClassOnline,
  setClassTimeChanged,
  setClassRescheduled,
  resetClassStatus,
  getExamSchedules,
  getExamById,
  addExamSchedule,
  updateExamSchedule,
  deleteExamSchedule,
  isExamReminderSent,
  markExamReminderSent,
  getPendingExamReminders
};

