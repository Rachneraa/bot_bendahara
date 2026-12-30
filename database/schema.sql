-- ==========================================================
-- Skema Database: Bot WhatsApp Bendahara & Pengingat Kelas
-- Kompatibel dengan MySQL 5.7+ / MariaDB 10.3+ (cPanel & Lokal)
-- ==========================================================

SET NAMES utf8mb4;
SET FOREIGN_KEY_CHECKS = 0;

-- 1. Tabel Users (Admin Web Dashboard)
CREATE TABLE IF NOT EXISTS `users` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `username` VARCHAR(50) NOT NULL UNIQUE,
  `password_hash` VARCHAR(255) NOT NULL,
  `full_name` VARCHAR(100) NOT NULL,
  `role` ENUM('admin', 'sekretaris', 'bendahara') NOT NULL DEFAULT 'admin',
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Tabel Settings (Pengaturan Dinamis Bot)
CREATE TABLE IF NOT EXISTS `settings` (
  `key_name` VARCHAR(50) PRIMARY KEY,
  `value` TEXT NULL,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Tabel Message Templates (Template Pesan Dinamis)
CREATE TABLE IF NOT EXISTS `message_templates` (
  `key_name` VARCHAR(50) PRIMARY KEY,
  `title` VARCHAR(100) NOT NULL,
  `content` TEXT NOT NULL,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Tabel Members (Daftar Mahasiswa/Anggota Kelas)
CREATE TABLE IF NOT EXISTS `members` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(100) NOT NULL,
  `nim` VARCHAR(30) NULL,
  `phone_number` VARCHAR(20) NULL,
  `is_active` BOOLEAN DEFAULT TRUE,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_name` (`name`),
  INDEX `idx_nim` (`nim`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Tabel Kas Transactions (Buku Kas Masuk & Keluar)
CREATE TABLE IF NOT EXISTS `kas_transactions` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `type` ENUM('masuk', 'keluar') NOT NULL,
  `amount` DECIMAL(12, 2) NOT NULL,
  `member_id` INT NULL,
  `description` VARCHAR(255) NOT NULL,
  `source` ENUM('bot_wa', 'web_dashboard') DEFAULT 'web_dashboard',
  `created_by` VARCHAR(100) NOT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_created_at` (`created_at`),
  INDEX `idx_member_id` (`member_id`),
  CONSTRAINT `fk_kas_member` FOREIGN KEY (`member_id`) REFERENCES `members` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 6. Tabel Iuran Weekly (Pencatatan Iuran Mingguan per Anggota)
CREATE TABLE IF NOT EXISTS `iuran_weekly` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `member_id` INT NOT NULL,
  `week_number` INT NOT NULL,
  `year` INT NOT NULL,
  `amount` DECIMAL(12, 2) NOT NULL,
  `transaction_id` INT NULL,
  `paid_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `unique_member_week_year` (`member_id`, `week_number`, `year`),
  INDEX `idx_week_year` (`week_number`, `year`),
  CONSTRAINT `fk_iuran_member` FOREIGN KEY (`member_id`) REFERENCES `members` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_iuran_transaction` FOREIGN KEY (`transaction_id`) REFERENCES `kas_transactions` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 7. Tabel Schedules (Jadwal Mata Kuliah Mingguan)
CREATE TABLE IF NOT EXISTS `schedules` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `day_of_week` ENUM('senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu') NOT NULL,
  `start_time` TIME NOT NULL,
  `end_time` TIME NOT NULL,
  `course_name` VARCHAR(150) NOT NULL,
  `lecturer` VARCHAR(150) NOT NULL,
  `note` TEXT NULL,
  `temp_note` TEXT NULL,
  `temp_note_date` DATE NULL,
  `status_override` VARCHAR(20) DEFAULT 'normal',
  `status_note` TEXT NULL,
  `override_date` DATE NULL,
  `override_day` VARCHAR(20) NULL,
  `override_start_time` TIME NULL,
  `override_end_time` TIME NULL,
  `override_location` VARCHAR(150) NULL,
  `is_active` BOOLEAN DEFAULT TRUE,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_day_time` (`day_of_week`, `start_time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 8. Tabel Schedule Tasks (Daftar Tugas Ber-Deadline per Mata Kuliah)
CREATE TABLE IF NOT EXISTS `schedule_tasks` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `schedule_id` INT NOT NULL,
  `note` TEXT NOT NULL,
  `deadline_date` DATE NOT NULL,
  `deadline_time` TIME NOT NULL DEFAULT '23:59:00',
  `has_custom_time` BOOLEAN NOT NULL DEFAULT FALSE,
  `created_by` VARCHAR(100) NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_schedule_id` (`schedule_id`),
  INDEX `idx_deadline` (`deadline_date`, `deadline_time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 9. Tabel Reminder Logs (Mencegah Notifikasi Ganda / Spam)
CREATE TABLE IF NOT EXISTS `reminder_logs` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `schedule_id` INT NOT NULL DEFAULT 0,
  `reminder_type` VARCHAR(50) NOT NULL,
  `reminder_date` DATE NOT NULL,
  `sent_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `unique_reminder` (`schedule_id`, `reminder_type`, `reminder_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 9. Tabel Spin History (Riwayat Pengacakan Kelompok)
CREATE TABLE IF NOT EXISTS `spin_history` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `title` VARCHAR(150) NOT NULL DEFAULT 'Acak Kelompok',
  `mode` ENUM('size', 'count') NOT NULL DEFAULT 'size',
  `target_value` INT NOT NULL,
  `total_members` INT NOT NULL,
  `total_groups` INT NOT NULL,
  `groups_data` JSON NOT NULL,
  `created_by` VARCHAR(100) NOT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_created_at` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 10. Tabel Exam Schedules (Jadwal Ujian UTS / UAS)
CREATE TABLE IF NOT EXISTS `exam_schedules` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `exam_type` ENUM('uts', 'uas') NOT NULL,
  `semester` INT NOT NULL DEFAULT 1,
  `academic_year` VARCHAR(20) NOT NULL DEFAULT '2026/2027',
  `course_name` VARCHAR(150) NOT NULL,
  `exam_date` DATE NOT NULL,
  `start_time` TIME NOT NULL,
  `end_time` TIME NOT NULL,
  `room` VARCHAR(100) NOT NULL DEFAULT 'Sesuai info',
  `exam_format` VARCHAR(100) NOT NULL DEFAULT 'Tatap Muka',
  `notes` TEXT NULL,
  `is_active` BOOLEAN DEFAULT TRUE,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_exam_date` (`exam_date`, `start_time`),
  INDEX `idx_exam_type` (`exam_type`, `is_active`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 11. Tabel Exam Reminder Logs (Mencegah Notifikasi Ujian Ganda)
CREATE TABLE IF NOT EXISTS `exam_reminder_logs` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `exam_id` INT NOT NULL,
  `reminder_type` VARCHAR(50) NOT NULL,
  `reminder_date` DATE NOT NULL,
  `sent_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `unique_exam_reminder` (`exam_id`, `reminder_type`, `reminder_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ==========================================================
-- Data Default Awal (Seed Data)
-- ==========================================================

-- Template Pesan Default
INSERT INTO `message_templates` (`key_name`, `title`, `content`) VALUES
('reminder_daily', 'Pengingat Jadwal Kuliah Hari Ini (Jam 00:00)', '📚 *JADWAL KULIAH HARI INI ({hari})* 📚\n\nBerikut adalah jadwal perkuliahan hari ini:\n\n{daftar_jadwal}\n\nSemangat kuliahnya rekan-rekan! 🚀'),
('reminder_3_hours', 'Pengingat 3 Jam Sebelum Kelas', '━━━━━━━━━━━━━━━\n📢 *PENGINGAT KULIAH (3 JAM LAGI)*\n━━━━━━━━━━━━━━━\n📖 *{matkul}*\n🕧 Waktu: {jam} WIB\n📍 Ruang: {lokasi}\n👩‍🏫 Dosen: {dosen}\n{tugas}\n━━━━━━━━━━━━━━━\nHarap persiapkan materi dan perlengkapan kelas! 🚀'),
('broadcast_default', 'Format Pengumuman Broadcast', '📢 *PENGUMUMAN KELAS* 📢\n\n{pesan}\n\n— Pengurus Kelas')
ON DUPLICATE KEY UPDATE `title` = VALUES(`title`), `content` = VALUES(`content`);

-- Pengaturan Sistem Default
INSERT INTO `settings` (`key_name`, `value`) VALUES
('target_group_jid', ''),
('weekly_dues_amount', '10000'),
('bot_phone_number', ''),
('admin_numbers', '')
ON DUPLICATE KEY UPDATE `key_name` = VALUES(`key_name`);

SET FOREIGN_KEY_CHECKS = 1;
