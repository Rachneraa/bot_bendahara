import { query } from '../../config/database.js';
import jadwalService from '../services/jadwalService.js';

const exams = [
  {
    exam_type: 'uts',
    exam_date: '2026-11-23',
    start_time: '09:30:00',
    end_time: '11:10:00',
    course_name: 'Logika Komputasi (LK-4)',
    room: 'R.5405 (Gedung Miracle)',
    notes: ''
  },
  {
    exam_type: 'uts',
    exam_date: '2026-11-24',
    start_time: '08:40:00',
    end_time: '10:20:00',
    course_name: 'Agama',
    room: 'R.5605 (Gedung Miracle)',
    notes: 'Belum pasti dicampur'
  },
  {
    exam_type: 'uts',
    exam_date: '2026-11-25',
    start_time: '11:10:00',
    end_time: '12:50:00',
    course_name: 'Algoritma (Praktik)',
    room: 'Lab 6009',
    notes: 'Tempat biasanya'
  },
  {
    exam_type: 'uts',
    exam_date: '2026-11-27',
    start_time: '13:40:00',
    end_time: '15:20:00',
    course_name: 'Dasar Pemrog Web',
    room: 'Lab 7',
    notes: 'Tempat biasanya'
  },
  {
    exam_type: 'uts',
    exam_date: '2026-11-27',
    start_time: '15:20:00',
    end_time: '17:00:00',
    course_name: 'Sistem Cerdas',
    room: 'R.5404 (Gedung Miracle)',
    notes: ''
  },
  {
    exam_type: 'uts',
    exam_date: '2026-11-30',
    start_time: '07:00:00',
    end_time: '09:30:00',
    course_name: 'Kalkulus',
    room: 'R.5406 (Gedung Miracle)',
    notes: ''
  },
  {
    exam_type: 'uts',
    exam_date: '2026-12-01',
    start_time: '14:00:00',
    end_time: '16:30:00',
    course_name: 'Algoritma',
    room: 'R.5305 (Gedung Miracle)',
    notes: ''
  },
  {
    exam_type: 'uts',
    exam_date: '2026-12-02',
    start_time: '07:50:00',
    end_time: '09:30:00',
    course_name: 'B.Indonesia',
    room: 'R.5404 (Gedung Miracle)',
    notes: ''
  },
  {
    exam_type: 'uts',
    exam_date: '2026-12-03',
    start_time: '14:30:00',
    end_time: '16:10:00',
    course_name: 'Pola Pikir Komputasional',
    room: 'R.5506 (Gedung Miracle)',
    notes: ''
  }
];

async function run() {
  console.log('Seeding UTS exams...');
  // Hapus data id: 3 yang cacat
  await query('DELETE FROM exam_schedules WHERE id = 3');

  // Cek apakah sudah ada exam_schedules yang sama agar tidak duplikat
  for (const ex of exams) {
    const [existing] = await query(
      'SELECT id FROM exam_schedules WHERE course_name = ? AND exam_date = ? AND start_time = ?',
      [ex.course_name, ex.exam_date, ex.start_time]
    );
    if (!existing) {
      const id = await jadwalService.addExamSchedule(ex);
      console.log(`✅ Ditambahkan: ${ex.course_name} (ID: ${id})`);
    } else {
      console.log(`ℹ️ Sudah ada: ${ex.course_name} (ID: ${existing.id})`);
    }
  }

  const all = await jadwalService.getExamSchedules('uts', true);
  console.log(`Total active UTS schedules: ${all.length}`);
  process.exit(0);
}

run().catch(err => {
  console.error('Error seeding exams:', err);
  process.exit(1);
});
