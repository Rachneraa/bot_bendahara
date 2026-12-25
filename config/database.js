import mysql from 'mysql2/promise';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';

dotenv.config();

const dbConfig = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '3306', 10),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASS || '',
  database: process.env.DB_NAME || 'bot_bendahara',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  charset: 'utf8mb4',
  timezone: '+07:00'
};

export const pool = mysql.createPool(dbConfig);

// Helper query ringkas dengan auto-release koneksi
export async function query(sql, params = []) {
  const [rows] = await pool.execute(sql, params);
  return rows;
}

// Migrasi skema ringan & idempoten agar DB lokal/lama selalu sinkron dengan kode
async function ensureSchemaMigrations() {
  try {
    const nimCols = await query("SHOW COLUMNS FROM members LIKE 'nim'");
    if (nimCols.length === 0) {
      await query('ALTER TABLE members ADD COLUMN nim VARCHAR(30) NULL AFTER name');
      await query('ALTER TABLE members ADD INDEX idx_nim (nim)');
      console.log('[DB] Migrasi: Kolom members.nim berhasil ditambahkan.');
    }
  } catch (err) {
    console.warn('[DB] Peringatan migrasi members.nim:', err.message);
  }

  try {
    await query(`
      CREATE TABLE IF NOT EXISTS exam_schedules (
        id INT AUTO_INCREMENT PRIMARY KEY,
        exam_type ENUM('uts', 'uas') NOT NULL,
        semester INT NOT NULL DEFAULT 1,
        academic_year VARCHAR(20) NOT NULL DEFAULT '2026/2027',
        course_name VARCHAR(150) NOT NULL,
        exam_date DATE NOT NULL,
        start_time TIME NOT NULL,
        end_time TIME NOT NULL,
        room VARCHAR(100) NOT NULL DEFAULT 'Sesuai info',
        exam_format VARCHAR(100) NOT NULL DEFAULT 'Tatap Muka',
        notes TEXT NULL,
        is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_exam_date (exam_date, start_time),
        INDEX idx_exam_type (exam_type, is_active)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS exam_reminder_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        exam_id INT NOT NULL,
        reminder_type VARCHAR(50) NOT NULL,
        reminder_date DATE NOT NULL,
        sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY unique_exam_reminder (exam_id, reminder_type, reminder_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS ai_conversations (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        title VARCHAR(150) NOT NULL DEFAULT 'Percakapan baru',
        subtitle VARCHAR(200) NULL,
        provider VARCHAR(40) NULL,
        model VARCHAR(100) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_ai_user_updated (user_id, updated_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS ai_messages (
        id INT AUTO_INCREMENT PRIMARY KEY,
        conversation_id INT NOT NULL,
        role ENUM('user', 'assistant') NOT NULL,
        content MEDIUMTEXT NOT NULL,
        attachment_name VARCHAR(255) NULL,
        attachment_mime VARCHAR(100) NULL,
        extracted_exams_json LONGTEXT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_ai_conv_created (conversation_id, created_at),
        CONSTRAINT fk_ai_msg_conv FOREIGN KEY (conversation_id) REFERENCES ai_conversations(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS lms_seen_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        course_id VARCHAR(40) NOT NULL,
        course_name VARCHAR(200) NOT NULL,
        module_id VARCHAR(40) NULL,
        item_key VARCHAR(191) NOT NULL,
        item_type VARCHAR(30) NOT NULL DEFAULT 'resource',
        title VARCHAR(255) NOT NULL,
        url TEXT NULL,
        section_name VARCHAR(200) NULL,
        drive_file_url TEXT NULL,
        sent_to_group TINYINT(1) NOT NULL DEFAULT 0,
        first_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_lms_item (item_key),
        INDEX idx_lms_course (course_id),
        INDEX idx_lms_seen_at (first_seen_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    try {
      await query('ALTER TABLE lms_seen_items ADD COLUMN section_name VARCHAR(200) NULL AFTER url');
    } catch (_) {}

    try {
      await query('ALTER TABLE lms_seen_items ADD COLUMN drive_file_url TEXT NULL AFTER section_name');
    } catch (_) {}

    await query(`
      CREATE TABLE IF NOT EXISTS web_sessions (
        sid VARCHAR(128) NOT NULL PRIMARY KEY,
        sess MEDIUMTEXT NOT NULL,
        expires_at BIGINT NOT NULL,
        INDEX idx_sess_expires (expires_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS wa_recipients (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(120) NOT NULL,
        target VARCHAR(100) NOT NULL,
        type ENUM('user', 'group') NOT NULL DEFAULT 'user',
        allow_ai TINYINT(1) NOT NULL DEFAULT 0,
        allow_gmail TINYINT(1) NOT NULL DEFAULT 0,
        allow_lms TINYINT(1) NOT NULL DEFAULT 0,
        allow_bot TINYINT(1) NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_recipient_target (target)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
  } catch (err) {
    console.warn('[DB] Peringatan migrasi tabel ujian/AI/LMS:', err.message);
  }
}

// Inisialisasi & verifikasi koneksi database + seed user admin awal jika kosong
export async function initDatabase() {
  try {
    const connection = await pool.getConnection();
    console.log(`[DB] Terhubung ke MySQL database '${dbConfig.database}' (${dbConfig.host}:${dbConfig.port})`);
    connection.release();

    await ensureSchemaMigrations();

    // Pastikan user admin default ada jika tabel kosong
    try {
      const users = await query('SELECT id FROM users LIMIT 1');
      if (users.length === 0) {
        const defaultUser = process.env.ADMIN_DEFAULT_USER || 'admin';
        const defaultPass = process.env.ADMIN_DEFAULT_PASS || 'admin123';
        const defaultName = process.env.ADMIN_DEFAULT_NAME || 'Bendahara Kelas';

        const salt = await bcrypt.genSalt(10);
        const hash = await bcrypt.hash(defaultPass, salt);

        await query(
          'INSERT INTO users (username, password_hash, full_name) VALUES (?, ?, ?)',
          [defaultUser, hash, defaultName]
        );
        console.log(`[DB] User admin default dibuat: ${defaultUser} (Password: ${defaultPass})`);
      }
    } catch (err) {
      console.warn('[DB] Peringatan: Tabel users belum terpasang atau belum di-import schema.sql:', err.message);
    }

    return true;
  } catch (error) {
    console.error('[DB] Gagal terhubung ke MySQL:', error.message);
    console.error('[DB] Pastikan MySQL berjalan dan konfigurasi .env sesuai.');
    return false;
  }
}

export function createMySqlSessionStore(sessionPkg) {
  const Store = sessionPkg.Store;
  const DEFAULT_TTL_MS = 1000 * 60 * 60 * 24 * 7;

  class MySqlSessionStore extends Store {
    constructor() {
      super();
      this.lastPrune = 0;
    }

    async _maybePrune() {
      const now = Date.now();
      if (now - this.lastPrune < 15 * 60 * 1000) return;
      this.lastPrune = now;
      try {
        await query('DELETE FROM web_sessions WHERE expires_at < ?', [now]);
      } catch (_) {}
    }

    get(sid, cb) {
      query('SELECT sess, expires_at FROM web_sessions WHERE sid = ? LIMIT 1', [sid])
        .then(rows => {
          if (!rows || rows.length === 0) return cb(null, null);
          if (Number(rows[0].expires_at) < Date.now()) {
            query('DELETE FROM web_sessions WHERE sid = ?', [sid]).catch(() => {});
            return cb(null, null);
          }
          try {
            return cb(null, JSON.parse(rows[0].sess));
          } catch (e) {
            return cb(null, null);
          }
        })
        .catch(() => cb(null, null));
    }

    set(sid, sessObj, cb) {
      this._maybePrune();
      const maxAge = sessObj?.cookie?.maxAge || DEFAULT_TTL_MS;
      const expiresAt = sessObj?.cookie?.expires
        ? new Date(sessObj.cookie.expires).getTime()
        : (Date.now() + Number(maxAge));
      const data = JSON.stringify(sessObj);
      query(
        `INSERT INTO web_sessions (sid, sess, expires_at) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE sess = VALUES(sess), expires_at = VALUES(expires_at)`,
        [sid, data, expiresAt]
      )
        .then(() => cb && cb(null))
        .catch(() => cb && cb(null));
    }

    destroy(sid, cb) {
      query('DELETE FROM web_sessions WHERE sid = ?', [sid])
        .then(() => cb && cb(null))
        .catch(() => cb && cb(null));
    }

    touch(sid, sessObj, cb) {
      const maxAge = sessObj?.cookie?.maxAge || DEFAULT_TTL_MS;
      const expiresAt = sessObj?.cookie?.expires
        ? new Date(sessObj.cookie.expires).getTime()
        : (Date.now() + Number(maxAge));
      query('UPDATE web_sessions SET expires_at = ? WHERE sid = ?', [expiresAt, sid])
        .then(() => cb && cb(null))
        .catch(() => cb && cb(null));
    }
  }

  return new MySqlSessionStore();
}

export default {
  pool,
  query,
  initDatabase,
  createMySqlSessionStore
};
