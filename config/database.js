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
  } catch (err) {
    console.warn('[DB] Peringatan migrasi tabel ujian:', err.message);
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

export default {
  pool,
  query,
  initDatabase
};
