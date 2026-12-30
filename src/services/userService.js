import bcrypt from 'bcryptjs';
import { query } from '../../config/database.js';

export const VALID_ROLES = ['admin', 'sekretaris', 'bendahara'];

export const ROLE_LABELS = {
  admin: 'Admin',
  sekretaris: 'Sekretaris',
  bendahara: 'Bendahara'
};

export function normalizeRole(role) {
  const clean = String(role || '').toLowerCase().trim();
  return VALID_ROLES.includes(clean) ? clean : 'admin';
}

/**
 * Migrasi otomatis idempoten untuk memastikan kolom `role` ada di tabel `users`.
 */
export async function ensureUsersRoleSchema() {
  try {
    const cols = await query("SHOW COLUMNS FROM `users` LIKE 'role'");
    if (!cols || cols.length === 0) {
      await query(
        "ALTER TABLE `users` ADD COLUMN `role` ENUM('admin', 'sekretaris', 'bendahara') NOT NULL DEFAULT 'admin' AFTER `full_name`"
      );
      console.log('[USERS] Kolom `role` berhasil ditambahkan ke tabel `users`.');
    }
    return true;
  } catch (err) {
    console.error('[USERS] Gagal memastikan kolom `role`:', err.message);
    return false;
  }
}

export async function listUsers() {
  return await query(
    'SELECT id, username, full_name, role, created_at FROM users ORDER BY FIELD(role, "admin", "sekretaris", "bendahara"), id ASC'
  );
}

export async function getUserById(id) {
  const rows = await query(
    'SELECT id, username, full_name, role, created_at FROM users WHERE id = ? LIMIT 1',
    [id]
  );
  return rows[0] || null;
}

export async function getUserAuthById(id) {
  const rows = await query(
    'SELECT id, username, full_name, role, password_hash FROM users WHERE id = ? LIMIT 1',
    [id]
  );
  return rows[0] || null;
}

export async function createUser({ username, full_name, role, password }) {
  const cleanUser = String(username || '').trim().toLowerCase();
  const cleanName = String(full_name || '').trim();
  const cleanRole = String(role || '').toLowerCase().trim();
  const cleanPass = String(password || '');

  if (!cleanUser || !/^[a-z0-9._-]{3,50}$/.test(cleanUser)) {
    throw new Error('Username harus 3–50 karakter (huruf kecil, angka, titik, garis bawah, atau strip).');
  }
  if (!cleanName) {
    throw new Error('Nama lengkap wajib diisi.');
  }
  if (!VALID_ROLES.includes(cleanRole)) {
    throw new Error('Role tidak valid. Pilih: admin, sekretaris, atau bendahara.');
  }
  if (cleanPass.length < 6) {
    throw new Error('Password minimal 6 karakter.');
  }

  const existing = await query('SELECT id FROM users WHERE username = ? LIMIT 1', [cleanUser]);
  if (existing.length > 0) {
    throw new Error(`Username "${cleanUser}" sudah digunakan.`);
  }

  const passwordHash = await bcrypt.hash(cleanPass, 10);
  const res = await query(
    'INSERT INTO users (username, password_hash, full_name, role) VALUES (?, ?, ?, ?)',
    [cleanUser, passwordHash, cleanName, cleanRole]
  );
  return await getUserById(res.insertId);
}

export async function updateUser(id, { full_name, role, new_password }, currentAdminId) {
  const user = await getUserById(id);
  if (!user) throw new Error('Akun tidak ditemukan.');

  const cleanName = String(full_name || '').trim();
  const cleanRole = String(role || '').toLowerCase().trim();

  if (!cleanName) {
    throw new Error('Nama lengkap wajib diisi.');
  }
  if (!VALID_ROLES.includes(cleanRole)) {
    throw new Error('Role tidak valid.');
  }
  if (Number(id) === Number(currentAdminId) && cleanRole !== 'admin') {
    throw new Error('Tidak dapat menurunkan role akun Admin yang sedang digunakan.');
  }

  if (new_password && String(new_password).trim() !== '') {
    if (String(new_password).length < 6) {
      throw new Error('Password baru minimal 6 karakter.');
    }
    const passwordHash = await bcrypt.hash(String(new_password), 10);
    await query(
      'UPDATE users SET full_name = ?, role = ?, password_hash = ? WHERE id = ?',
      [cleanName, cleanRole, passwordHash, id]
    );
  } else {
    await query(
      'UPDATE users SET full_name = ?, role = ? WHERE id = ?',
      [cleanName, cleanRole, id]
    );
  }

  return await getUserById(id);
}

export async function deleteUser(id, currentAdminId) {
  const user = await getUserById(id);
  if (!user) throw new Error('Akun tidak ditemukan.');

  if (Number(id) === Number(currentAdminId)) {
    throw new Error('Tidak dapat menghapus akun Anda sendiri yang sedang login.');
  }

  if (user.role === 'admin') {
    const admins = await query("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'");
    if ((admins[0]?.cnt || 0) <= 1) {
      throw new Error('Tidak dapat menghapus satu-satunya akun Admin yang tersisa.');
    }
  }

  await query('DELETE FROM users WHERE id = ?', [id]);
  return true;
}

export async function changeOwnPassword(userId, { current_password, new_password, confirm_password }) {
  const user = await getUserAuthById(userId);
  if (!user) throw new Error('Akun tidak ditemukan.');

  const cur = String(current_password || '');
  const next = String(new_password || '');
  const confirm = String(confirm_password || '');

  if (!cur) throw new Error('Password saat ini wajib diisi.');
  if (next.length < 6) throw new Error('Password baru minimal 6 karakter.');
  if (next !== confirm) throw new Error('Konfirmasi password baru tidak cocok.');

  const match = await bcrypt.compare(cur, user.password_hash);
  if (!match) throw new Error('Password saat ini salah.');

  const passwordHash = await bcrypt.hash(next, 10);
  await query('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, userId]);
  return true;
}

export default {
  VALID_ROLES,
  ROLE_LABELS,
  normalizeRole,
  ensureUsersRoleSchema,
  listUsers,
  getUserById,
  getUserAuthById,
  createUser,
  updateUser,
  deleteUser,
  changeOwnPassword
};
