import cron from 'node-cron';
import jadwalService from './jadwalService.js';
import messageService from './messageService.js';
import * as integrationService from './integrationService.js';
import * as gdriveService from './gdriveService.js';
import { sendGroupNotification, sendGroupDocument, botState } from '../bot/baileys.js';
import { recordSentLmsDoc } from '../bot/commandHandler.js';
import { formatTime, formatDateIndo } from '../utils/formatter.js';

function getFirstAdminJid(rawAdmins) {
  const first = String(rawAdmins || '')
    .split(',')
    .map(s => s.trim())
    .find(Boolean);
  if (!first) return '';
  let digits = first.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
  return `${digits}@s.whatsapp.net`;
}

export function startScheduler() {
  console.log('[SCHEDULER] Layanan pengingat kelas otomatis (cron) diaktifkan (interval: 1 menit).');

  // Berjalan setiap menit
  cron.schedule('* * * * *', async () => {
    try {
      if (botState.status !== 'connected' || !botState.socket) {
        return;
      }

      const targetGroupJid = await messageService.getSetting('target_group_jid');
      if (!targetGroupJid) {
        return; // Belum diset grup target
      }

      const now = new Date();

      // 1. PROSES PENGINGAT KULIAH REGULER
      const pendingClasses = await jadwalService.getPendingReminders(now);
      for (const item of pendingClasses) {
        if (item.type === 'reminder_daily') {
          const { schedules, todayDateStr, day } = item;
          const template = await messageService.getTemplate('reminder_daily');
          const defaultContent =
            '📚 *JADWAL KULIAH HARI INI ({hari})* 📚\n\n' +
            'Berikut adalah jadwal perkuliahan hari ini:\n\n' +
            '{daftar_jadwal}\n\n' +
            'Semangat kuliahnya rekan-rekan! 🚀';

          const content = template ? template.content : defaultContent;
          const messageText = messageService.buildDailyScheduleMessage(content, schedules, day);

          console.log(`[SCHEDULER] Mengirim notifikasi harian 'reminder_daily' (${day.toUpperCase()}) ke grup: ${targetGroupJid}`);
          await sendGroupNotification(targetGroupJid, messageText, true);
          await jadwalService.markReminderSent(0, 'reminder_daily', todayDateStr);
        } else if (item.type === '3_hours') {
          const { schedule, todayDateStr } = item;
          const template = await messageService.getTemplate('reminder_3_hours');
          const defaultContent =
            '━━━━━━━━━━━━━━━\n📢 *PENGINGAT KULIAH (3 JAM LAGI)*\n━━━━━━━━━━━━━━━\n📖 *{matkul}*\n🕧 Waktu: {jam} WIB\n📍 Ruang: {lokasi}\n👩‍🏫 Dosen: {dosen}\n{tugas}\n━━━━━━━━━━━━━━━\nHarap persiapkan materi dan perlengkapan kelas! 🚀';

          const content = template ? template.content : defaultContent;
          let messageText = messageService.buildReminderMessage(content, schedule);

          if (schedule.isSweatWeekException) {
            messageText = `⚠️ *[KULIAH PENGGANTI DI MINGGU TENANG]*\n\n` + messageText;
          }

          console.log(`[SCHEDULER] Mengirim notifikasi '3_hours' untuk matkul '${schedule.course_name}' ke grup: ${targetGroupJid}`);
          await sendGroupNotification(targetGroupJid, messageText, true);
          await jadwalService.markReminderSent(schedule.id, '3_hours', todayDateStr);
        }
      }

      // 2. PROSES PENGINGAT JADWAL UJIAN (UTS / UAS)
      const pendingExams = await jadwalService.getPendingExamReminders(now);
      for (const item of pendingExams) {
        if (item.type === 'exam_h1') {
          const { exams, examDateStr, todayDateStr } = item;
          const examTitle = (exams[0].exam_type || 'uts').toUpperCase();

          let listStr = '';
          exams.forEach((ex, idx) => {
            const jam = `${formatTime(ex.start_time)} s.d ${formatTime(ex.end_time)}`;
            listStr += `${idx + 1}. *${ex.course_name}*\n`;
            listStr += `   🕧 Waktu : ${jam} WIB\n`;
            listStr += `   📍 Ruang : *${ex.room}*\n`;
            listStr += `   📝 Sifat : ${ex.exam_format || 'Tatap Muka'}\n`;
            if (ex.notes) listStr += `   🎒 Catatan: ${ex.notes}\n`;
            listStr += '\n';
          });

          const msg =
            `📚 *PENGINGAT ${examTitle} BESOK (H-1 MALAM)* 📚\n\n` +
            `Diberitahukan kepada seluruh rekan kelas bahwa *BESOK* (${examDateStr}) akan dilaksanakan ujian:\n\n` +
            `${listStr.trim()}\n\n` +
            `⚠️ *PERSIAPAN UJIAN:*\n` +
            `• Wajib membawa Kartu Peserta Ujian (KPU) & KTM\n` +
            `• Bawa alat tulis lengkap & perlengkapan pendukung\n` +
            `• Hadir di ruangan minimal 15 menit sebelum ujian dimulai\n\n` +
            `_Semoga ujian besok dilancarkan dan mendapatkan hasil terbaik!_ 🌟`;

          console.log(`[SCHEDULER] Mengirim pengingat H-1 Ujian (${examTitle}) ke grup: ${targetGroupJid}`);
          await sendGroupNotification(targetGroupJid, msg, true);
          await jadwalService.markExamReminderSent(0, 'exam_h1', todayDateStr);
        } else if (item.type === 'exam_3_hours') {
          const { exam, todayDateStr } = item;
          const examTitle = (exam.exam_type || 'uts').toUpperCase();
          const jam = `${formatTime(exam.start_time)} s.d ${formatTime(exam.end_time)}`;
          const noteStr = exam.notes ? `\n🎒 *Catatan/Bawaan:* ${exam.notes}` : '';

          const msg =
            `━━━━━━━━━━━━━━━━━━━━━━━\n` +
            `📢 *PENGINGAT UJIAN ${examTitle} (3 JAM LAGI)*\n` +
            `━━━━━━━━━━━━━━━━━━━━━━━\n` +
            `📖 Mata Kuliah : *${exam.course_name}*\n` +
            `🕧 Waktu       : ${jam} WIB\n` +
            `📍 Ruangan     : *${exam.room}*\n` +
            `📝 Sifat Ujian : ${exam.exam_format || 'Tatap Muka'}${noteStr}\n` +
            `━━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Segera bersiap-siap menuju kampus / ruang ujian dan jangan lupa bawa Kartu Ujian! 🚀`;

          console.log(`[SCHEDULER] Mengirim pengingat 3_hours Ujian '${exam.course_name}' (${examTitle}) ke grup: ${targetGroupJid}`);
          await sendGroupNotification(targetGroupJid, msg, true);
          await jadwalService.markExamReminderSent(exam.id, 'exam_3_hours', todayDateStr);
        }
      }
    } catch (err) {
      console.error('[SCHEDULER] Gagal memproses pengingat kelas/ujian:', err.message);
    }
  });

  // Berjalan setiap 30 menit: cek tugas LMS UNIKOM (ke grup kelas) & email Gmail (privat ke Admin pertama)
  cron.schedule('*/30 * * * *', async () => {
    try {
      if (botState.status !== 'connected' || !botState.socket) {
        return;
      }

      const dedupDate = '2000-01-01';

      // 1. Cek LMS UNIKOM -> kirim ke grup utama (tanpa mentionAll)
      const targetGroupJid = await messageService.getSetting('target_group_jid');
      if (targetGroupJid) {
        try {
          const lmsRes = await integrationService.fetchUpcomingLmsEvents(messageService);
          if (lmsRes.connected && lmsRes.events.length > 0) {
            const newEvents = [];
            for (const ev of lmsRes.events.slice(0, 10)) {
              const key = `lms_${String(ev.id || ev.title).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 44)}`;
              if (!key || key === 'lms_') continue;
              const sent = await jadwalService.isReminderSent(0, key, dedupDate);
              if (!sent) {
                newEvents.push({ ev, key });
              }
            }

            if (newEvents.length > 0) {
              const lines = newEvents.map(({ ev }) => {
                const due = ev.dueDate ? formatDateIndo(new Date(ev.dueDate)) : '-';
                return `- *${ev.title}*\n  Matkul: ${ev.course || '-'}\n  Tenggat: ${due}${ev.url ? `\n  Link: ${ev.url}` : ''}`;
              });
              const msg = `*INFO TUGAS / AGENDA LMS UNIKOM*\n\n${lines.join('\n\n')}`;
              await sendGroupNotification(targetGroupJid, msg, false);
              for (const { key } of newEvents) {
                await jadwalService.markReminderSent(0, key, dedupDate);
              }
              console.log(`[SCHEDULER] Mengirim ${newEvents.length} info LMS baru ke grup: ${targetGroupJid}`);
            }
          }
        } catch (lmsErr) {
          console.error('[SCHEDULER] Gagal cek LMS UNIKOM:', lmsErr.message);
        }
      }

      // 1b. Pantau Materi Baru LMS UNIKOM (Web Session) -> download & teruskan ke grup utama
      const rawAdmins = (await messageService.getSetting('admin_numbers', '')) || process.env.ADMIN_NUMBERS || '';
      const adminJid = getFirstAdminJid(rawAdmins);
      const lmsMonitorEnabled = await messageService.getSetting('lms_monitor_enabled', '1');
      const hasWebLms = Boolean(
        (await messageService.getSetting('lms_session_cookie', '')) ||
        (await messageService.getSetting('lms_web_username_enc', ''))
      );

      if (targetGroupJid && lmsMonitorEnabled !== '0' && hasWebLms) {
        try {
          const scanRes = await integrationService.scanLmsMaterials(messageService);
          if (scanRes.baselineInitialized) {
            console.log(`[SCHEDULER] Baseline LMS dibuat: ${scanRes.totalItems} item dari ${scanRes.coursesCount} matkul.`);
          } else if (scanRes.newItems.length > 0) {
            const maxMb = Number(await messageService.getSetting('lms_max_file_mb', '25')) || 25;
            const maxBytes = maxMb * 1024 * 1024;
            const cookie = await messageService.getSetting('lms_session_cookie', '');
            const gdriveCfg = await gdriveService.getGdriveConfig(messageService);
            const driveReady = gdriveCfg.enabled && gdriveCfg.connected;
            const driveMaxBytes = gdriveCfg.maxFileMb * 1024 * 1024;

            for (const item of scanRes.newItems.slice(0, 8)) {
              const typeLabel = item.itemType === 'assign'
                ? 'Tugas Baru'
                : (item.itemType === 'url' ? 'Link Eksternal Baru' : 'Materi Baru');

              if (item.itemType === 'resource' || item.itemType === 'folder_file' || item.itemType === 'assign') {
                const canUploadToDrive = driveReady && Boolean(gdriveService.resolveMappedCourseFolder(gdriveCfg.courseMap, item));
                const effectiveMaxBytes = canUploadToDrive ? Math.max(maxBytes, driveMaxBytes) : maxBytes;
                const activeLimitMb = canUploadToDrive ? Math.max(maxMb, gdriveCfg.maxFileMb) : maxMb;

                try {
                  const dl = await integrationService.downloadMoodleFile(item.url, cookie, effectiveMaxBytes);
                  if (!dl.tooLarge && !dl.isHtmlPage && dl.buffer) {
                    let driveUrl = '';
                    if (canUploadToDrive) {
                      try {
                        const upRes = await gdriveService.uploadLmsMaterialToDrive(messageService, {
                          item,
                          fileName: dl.fileName,
                          mimetype: dl.mimetype,
                          buffer: dl.buffer
                        });
                        if (upRes.uploaded && (upRes.folderUrl || upRes.webViewLink)) {
                          driveUrl = upRes.folderUrl || upRes.webViewLink;
                          console.log(`[SCHEDULER] Upload Google Drive berhasil: '${dl.fileName}' -> ${upRes.folderPath}`);
                        }
                      } catch (gdErr) {
                        console.error(`[SCHEDULER] Gagal upload '${dl.fileName}' ke Google Drive:`, gdErr.message);
                      }
                    }

                    const assignLinkLine = item.itemType === 'assign' ? `\nLink Pengumpulan: ${item.url}` : '';
                    const driveLinkLine = driveUrl ? `\nGoogle Drive: ${driveUrl}` : '';

                    if (dl.sizeBytes <= maxBytes) {
                      const caption = `*${typeLabel.toUpperCase()} LMS UNIKOM*\n\nMatkul: *${item.courseName}*\nJudul: ${item.title}\nFile: ${dl.fileName}${assignLinkLine}${driveLinkLine}\n\n_Reply file ini jika ada materi yang ingin ditanyakan ke AI._`;
                      const sentDoc = await sendGroupDocument(targetGroupJid, dl.buffer, {
                        fileName: dl.fileName,
                        mimetype: dl.mimetype,
                        caption
                      });
                      const extracted = integrationService.extractDocumentForAi({
                        buffer: dl.buffer,
                        fileName: dl.fileName,
                        mimetype: dl.mimetype
                      });
                      recordSentLmsDoc(sentDoc?.key?.id, {
                        courseId: item.courseId || '',
                        title: item.title,
                        courseName: item.courseName,
                        fileName: dl.fileName,
                        url: item.url,
                        driveUrl,
                        extracted
                      });
                      await integrationService.markLmsItemSeen(item, 1, driveUrl || null);
                      console.log(`[SCHEDULER] Mengirim file materi '${dl.fileName}' ke grup: ${targetGroupJid}`);
                      continue;
                    }

                    const sizeMbStr = (dl.sizeBytes / (1024 * 1024)).toFixed(1);
                    const msgLarge = `*${typeLabel.toUpperCase()} LMS UNIKOM*\n\nMatkul: *${item.courseName}*\nJudul: ${item.title}\nFile: ${dl.fileName} (${sizeMbStr} MB — melebihi batas dokumen WA ${maxMb} MB)${assignLinkLine}${driveLinkLine}\nLink LMS: ${dl.finalUrl || item.url}`;
                    await sendGroupNotification(targetGroupJid, msgLarge, false);
                    await integrationService.markLmsItemSeen(item, 1, driveUrl || null);
                    console.log(`[SCHEDULER] File '${dl.fileName}' (${sizeMbStr} MB) > batas WA, link Drive dikirim ke grup.`);
                    continue;
                  }

                  const reasonLine = dl.tooLarge
                    ? `\nUkuran file melebihi batas ${activeLimitMb} MB (${(dl.sizeBytes / (1024 * 1024)).toFixed(1)} MB).`
                    : (item.itemType === 'assign' ? '' : '\nBuka langsung di LMS untuk melihat konten.');
                  const msg = `*${typeLabel.toUpperCase()} LMS UNIKOM*\n\nMatkul: *${item.courseName}*\nJudul: ${item.title}${reasonLine}\nLink: ${dl.finalUrl || item.url}`;
                  await sendGroupNotification(targetGroupJid, msg, false);
                  await integrationService.markLmsItemSeen(item, 1);
                } catch (dlErr) {
                  console.error(`[SCHEDULER] Gagal unduh/kirim file LMS '${item.title}':`, dlErr.message);
                  const msg = `*${typeLabel.toUpperCase()} LMS UNIKOM*\n\nMatkul: *${item.courseName}*\nJudul: ${item.title}\nLink: ${item.url}`;
                  await sendGroupNotification(targetGroupJid, msg, false);
                  await integrationService.markLmsItemSeen(item, 1);
                }
              } else {
                const msg = `*${typeLabel.toUpperCase()} LMS UNIKOM*\n\nMatkul: *${item.courseName}*\nJudul: ${item.title}\nLink: ${item.url}`;
                await sendGroupNotification(targetGroupJid, msg, false);
                await integrationService.markLmsItemSeen(item, 1);
              }
            }
          }
        } catch (scanErr) {
          console.error('[SCHEDULER] Gagal memindai materi LMS:', scanErr.message);
          if (adminJid) {
            const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
            const alerted = await jadwalService.isReminderSent(0, 'lms_reauth_alert', todayStr);
            if (!alerted) {
              await sendGroupNotification(adminJid, `*PERINGATAN INTEGRASI LMS*\nSesi LMS UNIKOM gagal diperbarui: ${scanErr.message}\nSilakan periksa di menu AI -> Integrasi LMS & Gmail.`, false);
              await jadwalService.markReminderSent(0, 'lms_reauth_alert', todayStr);
            }
          }
        }
      }

      // 2. Cek Gmail (UNSEEN & cocok filter keyword) -> kirim privat ke Admin pertama
      if (adminJid) {
        try {
          const gmailRes = await integrationService.fetchRecentGmail(messageService, { limit: 8, unseenOnly: true });
          if (gmailRes.connected && gmailRes.emails.length > 0) {
            const newEmails = [];
            for (const em of gmailRes.emails) {
              const key = `gmail_${String(em.uid).slice(0, 42)}`;
              const sent = await jadwalService.isReminderSent(0, key, dedupDate);
              if (!sent) {
                newEmails.push({ em, key });
              }
            }

            if (newEmails.length > 0) {
              const lines = newEmails.map(({ em }) =>
                `- *${em.subject || '(Tanpa Subjek)'}*\n  Dari: ${em.from || '-'}\n  Waktu: ${em.date || '-'}`
              );
              const msg = `*NOTIFIKASI EMAIL GMAIL (PRIVAT ADMIN)*\n\n${lines.join('\n\n')}`;
              await sendGroupNotification(adminJid, msg, false);
              for (const { key } of newEmails) {
                await jadwalService.markReminderSent(0, key, dedupDate);
              }
              console.log(`[SCHEDULER] Mengirim ${newEmails.length} notif Gmail ke Admin: ${adminJid}`);
            }
          }
        } catch (gmailErr) {
          console.error('[SCHEDULER] Gagal cek Gmail:', gmailErr.message);
        }
      }
    } catch (err) {
      console.error('[SCHEDULER] Error pada cron integrasi LMS/Gmail:', err.message);
    }
  });
}

export default {
  startScheduler
};
