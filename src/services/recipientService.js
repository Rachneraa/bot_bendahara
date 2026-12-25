import { query } from '../../config/database.js';
import messageService from './messageService.js';
import { cleanPhoneNumber } from '../utils/formatter.js';

/**
 * Normalisasi target penerima WhatsApp menjadi bentuk kanonik:
 * - Grup: `<id>@g.us`
 * - Pribadi: digit telepon berawalan `62` (tanpa `@s.whatsapp.net`)
 */
export function normalizeRecipientTarget(rawTarget = '', explicitType = '') {
  const trimmed = String(rawTarget || '').trim();
  if (!trimmed) {
    return { target: '', type: 'user' };
  }

  const isGroup = explicitType === 'group' || trimmed.endsWith('@g.us');
  if (isGroup) {
    const cleanGroup = trimmed.includes('@') ? trimmed : `${trimmed}@g.us`;
    return { target: cleanGroup, type: 'group' };
  }

  const digits = cleanPhoneNumber(trimmed);
  return { target: digits, type: 'user' };
}

/**
 * Format tampilan nomor WA pribadi untuk UI (mis. +62 897-2311-1111)
 */
export function formatDisplayTarget(target = '', type = 'user') {
  if (!target) return '-';
  if (type === 'group' || target.endsWith('@g.us')) return target;
  const digits = String(target).replace(/\D/g, '');
  if (digits.startsWith('62') && digits.length >= 10) {
    const rest = digits.slice(2);
    const p1 = rest.slice(0, 3);
    const p2 = rest.slice(3, 7);
    const p3 = rest.slice(7);
    return `+62 ${[p1, p2, p3].filter(Boolean).join('-')}`;
  }
  return `+${digits}`;
}

/**
 * Seed awal tabel wa_recipients satu kali dari settings lama & .env
 * agar grup utama, grup testing, dan admin bot lama langsung terlihat tanpa mengubah izin Gmail (default false).
 */
export async function ensureSeededRecipients() {
  const initialized = await messageService.getSetting('wa_recipients_initialized', '');
  const existing = await query('SELECT COUNT(*) AS cnt FROM wa_recipients');
  if (initialized === '1' || Number(existing[0]?.cnt || 0) > 0) {
    if (initialized !== '1') {
      await messageService.setSetting('wa_recipients_initialized', '1');
    }
    return;
  }

  const [targetGroup, testGroup, dbAdminsRaw] = await Promise.all([
    messageService.getSetting('target_group_jid', ''),
    messageService.getSetting('test_group_jid', ''),
    messageService.getSetting('admin_numbers', '')
  ]);

  if (targetGroup && targetGroup.trim()) {
    const norm = normalizeRecipientTarget(targetGroup, 'group');
    await query(
      `INSERT IGNORE INTO wa_recipients (name, target, type, allow_ai, allow_gmail, allow_lms, allow_bot)
       VALUES (?, ?, 'group', 1, 0, 1, 1)`,
      ['Grup Kelas Utama', norm.target]
    );
  }

  if (testGroup && testGroup.trim() && testGroup.trim() !== targetGroup.trim()) {
    const norm = normalizeRecipientTarget(testGroup, 'group');
    await query(
      `INSERT IGNORE INTO wa_recipients (name, target, type, allow_ai, allow_gmail, allow_lms, allow_bot)
       VALUES (?, ?, 'group', 1, 0, 0, 1)`,
      ['Grup Testing', norm.target]
    );
  }

  const rawAdminSource = dbAdminsRaw.trim() || process.env.ADMIN_NUMBERS || '';
  const adminNums = rawAdminSource
    .split(',')
    .map(n => cleanPhoneNumber(n))
    .filter(Boolean);

  const uniqueAdmins = [...new Set(adminNums)];
  for (let i = 0; i < uniqueAdmins.length; i++) {
    const num = uniqueAdmins[i];
    await query(
      `INSERT IGNORE INTO wa_recipients (name, target, type, allow_ai, allow_gmail, allow_lms, allow_bot)
       VALUES (?, ?, 'user', 1, 0, 0, 1)`,
      [`Admin ${i + 1}`, num]
    );
  }

  await messageService.setSetting('wa_recipients_initialized', '1');
  if (dbAdminsRaw.trim()) {
    await messageService.setSetting('admin_numbers_overridden', '1');
  }
}

/**
 * Sinkronkan daftar nomor user yang memiliki izin BOT ke settings.admin_numbers
 * agar modal pengaturan lama & helper admin tetap selaras.
 */
export async function syncAdminNumbersFromRecipients() {
  const rows = await query(
    "SELECT target FROM wa_recipients WHERE type = 'user' AND allow_bot = 1 ORDER BY id ASC"
  );
  const joined = rows.map(r => r.target).filter(Boolean).join(',');
  await messageService.setSetting('admin_numbers', joined);
  await messageService.setSetting('admin_numbers_overridden', '1');
  return joined;
}

/**
 * Sinkronkan input admin_numbers dari modal /messages ke tabel wa_recipients.
 */
export async function syncRecipientsFromAdminNumbers(rawAdmins = '') {
  await ensureSeededRecipients();
  const desired = new Set(
    String(rawAdmins || '')
      .split(',')
      .map(n => cleanPhoneNumber(n))
      .filter(Boolean)
  );

  const existingUsers = await query("SELECT id, target, allow_bot FROM wa_recipients WHERE type = 'user'");
  const existingMap = new Map(existingUsers.map(u => [u.target, u]));

  for (const num of desired) {
    const found = existingMap.get(num);
    if (found) {
      if (!found.allow_bot) {
        await query('UPDATE wa_recipients SET allow_bot = 1 WHERE id = ?', [found.id]);
      }
    } else {
      await query(
        `INSERT INTO wa_recipients (name, target, type, allow_ai, allow_gmail, allow_lms, allow_bot)
         VALUES (?, ?, 'user', 1, 0, 0, 1)`,
        ['Admin Bot', num]
      );
    }
  }

  for (const u of existingUsers) {
    if (u.allow_bot && !desired.has(u.target)) {
      await query('UPDATE wa_recipients SET allow_bot = 0 WHERE id = ?', [u.id]);
    }
  }

  await messageService.setSetting('admin_numbers', [...desired].join(','));
  await messageService.setSetting('admin_numbers_overridden', '1');
}

/**
 * Sinkronkan grup utama / grup tes ketika diubah via perintah WA (!bot setgroup / settestgroup) atau dashboard.
 */
export async function upsertGroupRecipient(groupJid, defaultName = 'Grup WhatsApp', flags = {}) {
  const norm = normalizeRecipientTarget(groupJid, 'group');
  if (!norm.target) return null;
  await ensureSeededRecipients();

  const existing = await query('SELECT * FROM wa_recipients WHERE target = ?', [norm.target]);
  if (existing.length > 0) {
    const cur = existing[0];
    await query(
      `UPDATE wa_recipients
       SET allow_ai = ?, allow_lms = ?, allow_bot = ?
       WHERE id = ?`,
      [
        flags.allow_ai !== undefined ? (flags.allow_ai ? 1 : 0) : cur.allow_ai,
        flags.allow_lms !== undefined ? (flags.allow_lms ? 1 : 0) : cur.allow_lms,
        flags.allow_bot !== undefined ? (flags.allow_bot ? 1 : 0) : cur.allow_bot,
        cur.id
      ]
    );
    return cur.id;
  }

  const res = await query(
    `INSERT INTO wa_recipients (name, target, type, allow_ai, allow_gmail, allow_lms, allow_bot)
     VALUES (?, ?, 'group', ?, ?, ?, ?)`,
    [
      defaultName,
      norm.target,
      flags.allow_ai ? 1 : 0,
      flags.allow_gmail ? 1 : 0,
      flags.allow_lms ? 1 : 0,
      flags.allow_bot ? 1 : 0
    ]
  );
  return res.insertId;
}

export async function listRecipients() {
  await ensureSeededRecipients();
  const rows = await query('SELECT * FROM wa_recipients ORDER BY FIELD(type, "group", "user"), id ASC');
  return rows.map(r => ({
    id: r.id,
    name: r.name,
    target: r.target,
    displayTarget: formatDisplayTarget(r.target, r.type),
    type: r.type,
    allow_ai: Boolean(r.allow_ai),
    allow_gmail: Boolean(r.allow_gmail),
    allow_lms: Boolean(r.allow_lms),
    allow_bot: Boolean(r.allow_bot)
  }));
}

export async function createRecipient({ name, target, type, allow_ai = false, allow_gmail = false, allow_lms = false, allow_bot = false }) {
  await ensureSeededRecipients();
  const cleanName = String(name || '').trim();
  const norm = normalizeRecipientTarget(target, type);
  if (!cleanName) throw new Error('Nama kontak wajib diisi.');
  if (!norm.target) throw new Error('Nomor WhatsApp atau ID Grup wajib diisi.');
  if (norm.type === 'user' && norm.target.length < 8) {
    throw new Error('Nomor WhatsApp tidak valid (minimal 8 digit).');
  }
  if (norm.type === 'group' && !norm.target.endsWith('@g.us')) {
    throw new Error('ID Grup harus berakhiran @g.us.');
  }

  const dup = await query('SELECT id FROM wa_recipients WHERE target = ?', [norm.target]);
  if (dup.length > 0) {
    throw new Error(`Target ${norm.target} sudah terdaftar di daftar penerima.`);
  }

  const res = await query(
    `INSERT INTO wa_recipients (name, target, type, allow_ai, allow_gmail, allow_lms, allow_bot)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      cleanName.slice(0, 120),
      norm.target,
      norm.type,
      allow_ai ? 1 : 0,
      allow_gmail ? 1 : 0,
      allow_lms ? 1 : 0,
      allow_bot ? 1 : 0
    ]
  );

  await syncAdminNumbersFromRecipients();
  return res.insertId;
}

export async function updateRecipient(id, patch = {}) {
  await ensureSeededRecipients();
  const rows = await query('SELECT * FROM wa_recipients WHERE id = ?', [id]);
  if (rows.length === 0) throw new Error('Penerima tidak ditemukan.');
  const cur = rows[0];

  const nextName = patch.name !== undefined ? String(patch.name).trim() : cur.name;
  if (!nextName) throw new Error('Nama kontak tidak boleh kosong.');

  let nextTarget = cur.target;
  let nextType = cur.type;
  if (patch.target !== undefined || patch.type !== undefined) {
    const norm = normalizeRecipientTarget(patch.target ?? cur.target, patch.type ?? cur.type);
    if (!norm.target) throw new Error('Target nomor/grup tidak valid.');
    nextTarget = norm.target;
    nextType = norm.type;

    if (nextTarget !== cur.target) {
      const dup = await query('SELECT id FROM wa_recipients WHERE target = ? AND id != ?', [nextTarget, id]);
      if (dup.length > 0) throw new Error(`Target ${nextTarget} sudah terdaftar.`);
    }
  }

  const boolVal = (key, fallback) => (patch[key] !== undefined ? (patch[key] ? 1 : 0) : fallback);

  await query(
    `UPDATE wa_recipients
     SET name = ?, target = ?, type = ?, allow_ai = ?, allow_gmail = ?, allow_lms = ?, allow_bot = ?
     WHERE id = ?`,
    [
      nextName.slice(0, 120),
      nextTarget,
      nextType,
      boolVal('allow_ai', cur.allow_ai),
      boolVal('allow_gmail', cur.allow_gmail),
      boolVal('allow_lms', cur.allow_lms),
      boolVal('allow_bot', cur.allow_bot),
      id
    ]
  );

  await syncAdminNumbersFromRecipients();
}

export async function deleteRecipient(id) {
  await ensureSeededRecipients();
  const res = await query('DELETE FROM wa_recipients WHERE id = ?', [id]);
  if (!res.affectedRows) throw new Error('Penerima tidak ditemukan.');
  await syncAdminNumbersFromRecipients();
}

/**
 * Mengambil daftar nomor whitelist Admin Bot.
 * Jika admin_numbers sudah pernah di-override / diinisialisasi di DB, nilai DB menggantikan .env sepenuhnya.
 */
export async function getAllowedBotAdminNumbers() {
  await ensureSeededRecipients();
  const [overridden, initialized, dbAdminsRaw] = await Promise.all([
    messageService.getSetting('admin_numbers_overridden', ''),
    messageService.getSetting('wa_recipients_initialized', ''),
    messageService.getSetting('admin_numbers', '')
  ]);

  const rows = await query("SELECT target FROM wa_recipients WHERE type = 'user' AND allow_bot = 1");
  const fromTable = rows.map(r => cleanPhoneNumber(r.target)).filter(Boolean);

  if (overridden === '1' || initialized === '1') {
    return new Set(fromTable);
  }

  const source = dbAdminsRaw.trim() || process.env.ADMIN_NUMBERS || '';
  return new Set(source.split(',').map(n => cleanPhoneNumber(n)).filter(Boolean));
}

/**
 * Penerima notifikasi Gmail (user & grup yang dicentang GMAIL).
 * Tidak pernah fallback ke ADMIN_NUMBERS[0] jika kosong.
 */
export async function getGmailRecipients() {
  await ensureSeededRecipients();
  const rows = await query('SELECT target, type FROM wa_recipients WHERE allow_gmail = 1 ORDER BY id ASC');
  return rows.map(r => (r.type === 'group' ? r.target : `${r.target}@s.whatsapp.net`));
}

/**
 * Penerima alert error LMS privat (user yang dicentang LMS).
 */
export async function getLmsUserAlertRecipients() {
  await ensureSeededRecipients();
  const rows = await query("SELECT target FROM wa_recipients WHERE type = 'user' AND allow_lms = 1 ORDER BY id ASC");
  return rows.map(r => `${r.target}@s.whatsapp.net`);
}

/**
 * Grup penerima notifikasi materi LMS.
 * Jika grup utama di tabel masih dicentang LMS (atau ada grup lain yang dicentang LMS), kembalikan daftarnya.
 */
export async function getLmsGroupTargets(fallbackGroupJid = '') {
  await ensureSeededRecipients();
  const rows = await query("SELECT target FROM wa_recipients WHERE type = 'group' AND allow_lms = 1 ORDER BY id ASC");
  if (rows.length > 0) return rows.map(r => r.target);

  // Jika belum ada grup di tabel sama sekali, hormati fallback jika bukan karena sengaja dimatikan
  const anyGroups = await query("SELECT target FROM wa_recipients WHERE type = 'group'");
  if (anyGroups.length === 0 && fallbackGroupJid) {
    return [fallbackGroupJid];
  }
  return [];
}

/**
 * Cek apakah grup target utama memiliki izin BOT aktif (untuk jadwal kuliah & ujian otomatis).
 */
export async function isGroupBotEnabled(groupJid) {
  if (!groupJid) return false;
  await ensureSeededRecipients();
  const rows = await query("SELECT allow_bot FROM wa_recipients WHERE type = 'group' AND target = ?", [groupJid]);
  if (rows.length === 0) return true; // Jika grup belum terdaftar di tabel, jangan memutus perilaku lama
  return Boolean(rows[0].allow_bot);
}

/**
 * Cek izin AI di WhatsApp untuk konteks grup / pesan pribadi:
 * - groupAllowed: apakah AI (LMS query & reply materi) boleh jalan di chat/grup ini
 * - generalPanAllowed: apakah !bot pan (non-LMS) boleh jalan untuk pengirim ini
 */
export async function checkWaAiPermission({ isGroup, groupJid, senderNumber, isAdmin = false }) {
  await ensureSeededRecipients();

  let userAiExplicit = null;
  if (senderNumber) {
    const userRows = await query("SELECT allow_ai FROM wa_recipients WHERE type = 'user' AND target = ?", [senderNumber]);
    if (userRows.length > 0) {
      userAiExplicit = Boolean(userRows[0].allow_ai);
    }
  }

  if (isGroup && groupJid) {
    const groupRows = await query("SELECT allow_ai FROM wa_recipients WHERE type = 'group' AND target = ?", [groupJid]);
    const groupAllowed = groupRows.length > 0 ? Boolean(groupRows[0].allow_ai) : true;
    if (!groupAllowed) {
      return { groupAllowed: false, generalPanAllowed: false };
    }
    const generalPanAllowed = userAiExplicit !== null ? (userAiExplicit || isAdmin) : Boolean(isAdmin);
    return { groupAllowed: true, generalPanAllowed };
  }

  // Private chat: jika user ada di tabel, ikuti centang AI-nya (atau admin jika belum terdaftar)
  const allowed = userAiExplicit !== null ? userAiExplicit : Boolean(isAdmin);
  return { groupAllowed: allowed, generalPanAllowed: allowed };
}

export default {
  normalizeRecipientTarget,
  formatDisplayTarget,
  ensureSeededRecipients,
  syncAdminNumbersFromRecipients,
  syncRecipientsFromAdminNumbers,
  upsertGroupRecipient,
  listRecipients,
  createRecipient,
  updateRecipient,
  deleteRecipient,
  getAllowedBotAdminNumbers,
  getGmailRecipients,
  getLmsUserAlertRecipients,
  getLmsGroupTargets,
  isGroupBotEnabled,
  checkWaAiPermission
};
