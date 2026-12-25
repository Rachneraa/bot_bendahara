import cron from 'node-cron';
import jadwalService from './jadwalService.js';
import messageService from './messageService.js';
import * as integrationService from './integrationService.js';
import * as gdriveService from './gdriveService.js';
import recipientService from './recipientService.js';
import { sendGroupNotification, sendPrivateMessage, sendGroupDocument, botState } from '../bot/baileys.js';
import { recordSentLmsDoc } from '../bot/commandHandler.js';
import { formatTime, formatDateIndo } from '../utils/formatter.js';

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

      const groupBotEnabled = await recipientService.isGroupBotEnabled(targetGroupJid);
      if (!groupBotEnabled) {
        return;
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

      // 1. Agenda tugas / kuis / UTS dari kalender LMS (.ics / token) tidak diberitahukan ke grup WA
      const targetGroupJid = await messageService.getSetting('target_group_jid');

      // 1b. Pantau Materi Baru LMS UNIKOM (Web Session) -> download & teruskan ke grup yang diizinkan LMS
      const lmsGroupTargets = await recipientService.getLmsGroupTargets(targetGroupJid);
      const lmsAlertTargets = await recipientService.getLmsUserAlertRecipients();
      const lmsMonitorEnabled = await messageService.getSetting('lms_monitor_enabled', '1');
      const hasWebLms = Boolean(
        (await messageService.getSetting('lms_session_cookie', '')) ||
        (await messageService.getSetting('lms_web_username_enc', ''))
      );

      if (lmsGroupTargets.length > 0 && lmsMonitorEnabled !== '0' && hasWebLms) {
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
              if (item.itemType === 'assign') {
                // Tugas (assign) tidak diberitahukan ke grup WA; lampiran tetap di-arsipkan diam-diam ke Drive (TUGAS/Pertemuan ...)
                let driveUrl = '';
                const canUploadToDrive = driveReady && Boolean(gdriveService.resolveMappedCourseFolder(gdriveCfg.courseMap, item));
                if (canUploadToDrive) {
                  try {
                    const dlAssign = await integrationService.downloadMoodleFile(item.url, cookie, Math.max(maxBytes, driveMaxBytes));
                    if (!dlAssign.tooLarge && !dlAssign.isHtmlPage && dlAssign.buffer) {
                      const upRes = await gdriveService.uploadLmsMaterialToDrive(messageService, {
                        item,
                        fileName: dlAssign.fileName,
                        mimetype: dlAssign.mimetype,
                        buffer: dlAssign.buffer
                      });
                      if (upRes.uploaded && (upRes.folderUrl || upRes.webViewLink)) {
                        driveUrl = upRes.folderUrl || upRes.webViewLink;
                        console.log(`[SCHEDULER] Lampiran tugas '${dlAssign.fileName}' diarsipkan diam-diam ke Drive -> ${upRes.folderPath}`);
                      }
                    }
                  } catch (assignErr) {
                    console.warn(`[SCHEDULER] Skip arsip lampiran tugas '${item.title}':`, assignErr.message);
                  }
                }
                await integrationService.markLmsItemSeen(item, 0, driveUrl || null);
                continue;
              }

              if (item.itemType === 'resource' || item.itemType === 'folder_file') {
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

                    if (dl.sizeBytes <= maxBytes) {
                      const caption = gdriveService.buildLmsWhatsappMessage({
                        item,
                        fileName: dl.fileName,
                        driveUrl,
                        lmsUrl: dl.finalUrl || item.url,
                        includeAiReplyHint: true
                      });
                      const extracted = integrationService.extractDocumentForAi({
                        buffer: dl.buffer,
                        fileName: dl.fileName,
                        mimetype: dl.mimetype
                      });
                      for (const grpJid of lmsGroupTargets) {
                        const sentDoc = await sendGroupDocument(grpJid, dl.buffer, {
                          fileName: dl.fileName,
                          mimetype: dl.mimetype,
                          caption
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
                        console.log(`[SCHEDULER] Mengirim file materi '${dl.fileName}' ke grup: ${grpJid}`);
                      }
                      await integrationService.markLmsItemSeen(item, 1, driveUrl || null);
                      continue;
                    }

                    const msgLarge = gdriveService.buildLmsWhatsappMessage({
                      item,
                      fileName: dl.fileName,
                      driveUrl,
                      lmsUrl: dl.finalUrl || item.url,
                      sizeBytes: dl.sizeBytes,
                      maxWaMb: maxMb,
                      tooLargeForWa: true
                    });
                    for (const grpJid of lmsGroupTargets) {
                      await sendGroupNotification(grpJid, msgLarge, false);
                    }
                    await integrationService.markLmsItemSeen(item, 1, driveUrl || null);
                    console.log(`[SCHEDULER] File '${dl.fileName}' (${(dl.sizeBytes / (1024 * 1024)).toFixed(1)} MB) > batas WA, link Drive dikirim ke grup.`);
                    continue;
                  }

                  const note = (!dl.tooLarge && item.itemType !== 'assign')
                    ? 'Buka langsung di LMS untuk melihat konten.'
                    : '';
                  const msg = gdriveService.buildLmsWhatsappMessage({
                    item,
                    lmsUrl: dl.finalUrl || item.url,
                    sizeBytes: dl.sizeBytes || 0,
                    tooLargeOverall: Boolean(dl.tooLarge),
                    activeLimitMb,
                    note
                  });
                  for (const grpJid of lmsGroupTargets) {
                    await sendGroupNotification(grpJid, msg, false);
                  }
                  await integrationService.markLmsItemSeen(item, 1);
                } catch (dlErr) {
                  console.error(`[SCHEDULER] Gagal unduh/kirim file LMS '${item.title}':`, dlErr.message);
                  const msg = gdriveService.buildLmsWhatsappMessage({
                    item,
                    lmsUrl: item.url
                  });
                  for (const grpJid of lmsGroupTargets) {
                    await sendGroupNotification(grpJid, msg, false);
                  }
                  await integrationService.markLmsItemSeen(item, 1);
                }
              } else {
                const msg = gdriveService.buildLmsWhatsappMessage({
                  item,
                  lmsUrl: item.url
                });
                for (const grpJid of lmsGroupTargets) {
                  await sendGroupNotification(grpJid, msg, false);
                }
                await integrationService.markLmsItemSeen(item, 1);
              }
            }
          }
        } catch (scanErr) {
          console.error('[SCHEDULER] Gagal memindai materi LMS:', scanErr.message);
          if (lmsAlertTargets.length > 0) {
            const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
            const alerted = await jadwalService.isReminderSent(0, 'lms_reauth_alert', todayStr);
            if (!alerted) {
              const alertMsg = `*PERINGATAN INTEGRASI LMS*\nSesi LMS UNIKOM gagal diperbarui: ${scanErr.message}\nSilakan periksa di menu Integrasi pada dashboard.`;
              let anySent = false;
              for (const recipient of lmsAlertTargets) {
                try {
                  await sendPrivateMessage(recipient, alertMsg);
                  anySent = true;
                } catch (sendErr) {
                  console.error(`[SCHEDULER] Gagal kirim alert LMS ke ${recipient}:`, sendErr.message);
                }
              }
              if (anySent) {
                await jadwalService.markReminderSent(0, 'lms_reauth_alert', todayStr);
              }
            }
          }
        }
      }

      // 2. Cek Gmail (UNSEEN & cocok filter keyword) -> kirim privat ke penerima yang dicentang GMAIL di Kelola Pesan
      const gmailTargets = await recipientService.getGmailRecipients();
      if (gmailTargets.length > 0) {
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
              for (const { em, key } of newEmails) {
                const bodyText = em.body ? `\n\n📝 *Isi Email:*\n${em.body}` : '';
                const msg =
                  `📧 *NOTIFIKASI EMAIL GMAIL*\n\n` +
                  `📌 *${em.subject || '(Tanpa Subjek)'}*\n` +
                  `👤 *Dari:* ${em.from || '-'}\n` +
                  `🕒 *Waktu:* ${em.date || '-'}` +
                  `${bodyText}`;

                let sentCount = 0;
                for (const recipient of gmailTargets) {
                  try {
                    await sendPrivateMessage(recipient, msg);
                    sentCount++;
                    console.log(`[SCHEDULER] Mengirim notif Gmail (${key}) ke: ${recipient}`);
                  } catch (sendErr) {
                    console.error(`[SCHEDULER] Gagal kirim notif Gmail (${key}) ke ${recipient}:`, sendErr.message);
                  }
                }
                if (sentCount > 0) {
                  await jadwalService.markReminderSent(0, key, dedupDate);
                }
              }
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
