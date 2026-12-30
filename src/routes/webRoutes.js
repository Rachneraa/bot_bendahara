import express from 'express';
import bcrypt from 'bcryptjs';
import { query } from '../../config/database.js';
import kasService from '../services/kasService.js';
import jadwalService from '../services/jadwalService.js';
import messageService from '../services/messageService.js';
import spinService from '../services/spinService.js';
import aiService from '../services/aiService.js';
import crypto from 'node:crypto';
import * as integrationService from '../services/integrationService.js';
import * as gdriveService from '../services/gdriveService.js';
import emailScheduleService, { toJakartaYmd } from '../services/emailScheduleService.js';
import recipientService from '../services/recipientService.js';
import userService from '../services/userService.js';
import excelService from '../services/excelService.js';
import formatter from '../utils/formatter.js';
import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';
import { botState, requestPairingCodeManual, resetAuthSession, sendGroupNotification, sendPrivateMessage, getJoinedGroups, sendGroupDocument, initBaileys, forceReconnect, isSocketOpen, recentMessageLogs, AUTH_DIR } from '../bot/baileys.js';

const router = express.Router();

// Cache ringan untuk status bridge agar navigasi antar tab tetap cepat
let bridgeStatusCache = { data: null, fetchedAt: 0 };

async function resolveBotState(forceRefresh = false) {
  const isBridge = bridgeService.isBridgeMode();
  if (!isBridge) {
    return {
      isBridge: false,
      botState: {
        status: botState.status,
        pairingCode: botState.pairingCode,
        pairingCodeCreatedAt: botState.pairingCodeCreatedAt,
        botNumber: botState.botNumber,
        qr: botState.qr,
        lastError: botState.lastError
      }
    };
  }

  const now = Date.now();
  if (!forceRefresh && bridgeStatusCache.data && (now - bridgeStatusCache.fetchedAt) < 10000) {
    return { isBridge: true, botState: bridgeStatusCache.data };
  }

  try {
    const remote = await Promise.race([
      bridgeService.callRemoteBot('/api/bridge/status'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Bridge timeout')), 2500))
    ]);
    const data = { ...remote, isRemote: true };
    bridgeStatusCache = { data, fetchedAt: now };
    return { isBridge: true, botState: data };
  } catch (e) {
    return {
      isBridge: true,
      botState: {
        status: 'disconnected',
        pairingCode: null,
        botNumber: null,
        lastError: 'Gagal terhubung ke bot server: ' + e.message,
        isRemote: true
      }
    };
  }
}

// Middleware verifikasi session login + injeksi state sidebar global
export async function requireAuth(req, res, next) {
  if (!req.session || !req.session.user) {
    if (req.path.startsWith('/api/') || String(req.headers.accept || '').includes('application/json')) {
      return res.status(401).json({
        success: false,
        sessionExpired: true,
        message: 'Sesi login berakhir. Silakan muat ulang halaman dan login kembali.'
      });
    }
    return res.redirect('/login');
  }
  const normalizedRole = userService.normalizeRole(req.session.user.role);
  req.session.user.role = normalizedRole;
  res.locals.user = req.session.user;
  res.locals.userRole = normalizedRole;
  res.locals.roleLabels = userService.ROLE_LABELS;
  if (req.method === 'GET' && !req.path.startsWith('/api/')) {
    try {
      const resolved = await resolveBotState(req.path === '/');
      res.locals.botState = resolved.botState;
      res.locals.isBridge = resolved.isBridge;
    } catch (_) {
      res.locals.botState = { status: 'disconnected', pairingCode: null, botNumber: null };
      res.locals.isBridge = bridgeService.isBridgeMode();
    }
  }
  return next();
}

/**
 * Middleware pembatasan akses berdasarkan role ('admin', 'sekretaris', 'bendahara').
 * HTML → redirect ke Dashboard dengan pesan error; /api/* → HTTP 403 JSON.
 */
export function requireRole(...allowedRoles) {
  return (req, res, next) => {
    const role = userService.normalizeRole(req.session?.user?.role);
    if (allowedRoles.includes(role)) {
      return next();
    }
    const wantsJson = req.path.startsWith('/api/') || String(req.headers.accept || '').includes('application/json');
    if (wantsJson) {
      return res.status(403).json({
        success: false,
        forbidden: true,
        message: 'Akses ditolak. Akun Anda tidak memiliki izin untuk fitur ini.'
      });
    }
    return res.redirect('/?error=' + encodeURIComponent('Akses ditolak. Anda tidak memiliki izin membuka halaman tersebut.'));
  };
}

// Endpoint Health Check (untuk keep-alive cron & self-healing otomatis)
router.get('/api/health', (req, res) => {
  const credsFile = path.join(AUTH_DIR, 'creds.json');
  const hasCreds = fs.existsSync(credsFile);
  const enableWA = process.env.ENABLE_WHATSAPP !== 'false';
  let selfHealed = false;

  const sock = botState.socket;
  const isWsOpen = isSocketOpen(sock);
  const isZombie = botState.status === 'connected' && (!sock || !isWsOpen);
  const force = req.query.force === 'true' || req.query.reconnect === 'true';

  if (enableWA && hasCreds) {
    if (force) {
      console.log('[HEALTH] 🩺 Memicu force reconnect manual dari query parameter...');
      forceReconnect('Manual forced query').catch(e => console.error('[HEALTH] Force reconnect error:', e));
      selfHealed = true;
    } else if (isZombie) {
      console.log('[HEALTH] 🩺 Memicu self-healing: Socket zombie terdeteksi...');
      forceReconnect('Zombie socket detected').catch(e => console.error('[HEALTH] Auto init error:', e));
      selfHealed = true;
    } else if (botState.status === 'disconnected' && !sock) {
      console.log('[HEALTH] 🩺 Memicu rekoneksi bot disconnected...');
      forceReconnect('Disconnected recovery').catch(e => console.error('[HEALTH] Auto init error:', e));
      selfHealed = true;
    }
  }

  res.json({
    status: 'ok',
    botStatus: botState.status,
    botNumber: botState.botNumber,
    step: botState.step,
    wsOpen: isWsOpen,
    hasCreds,
    enableWA,
    selfHealed,
    lastActivePing: botState.lastActivePing,
    lastError: botState.lastError,
    timestamp: new Date().toISOString()
  });
});

// Endpoint pemicu koneksi ulang manual
router.get('/api/bot/reconnect', async (req, res) => {
  try {
    forceReconnect('Manual user request via /api/bot/reconnect').catch(e => console.error('[RECONNECT ERROR]', e));
    res.json({ success: true, message: 'Inisialisasi ulang bot dipicu!' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Endpoint Diagnostik Live (untuk inspeksi pesan masuk, whitelist, dan grup)
router.get('/api/diagnostics', async (req, res) => {
  const envAdmins = (process.env.ADMIN_NUMBERS || '')
    .split(',')
    .map(n => formatter.cleanPhoneNumber(n))
    .filter(Boolean);

  const dbAdminsStr = await messageService.getSetting('admin_numbers', '');
  const dbAdmins = dbAdminsStr
    .split(',')
    .map(n => formatter.cleanPhoneNumber(n))
    .filter(Boolean);

  const targetGroup = await messageService.getSetting('target_group_jid', '');
  const testGroup = await messageService.getSetting('test_group_jid', '');
  const [effectiveAdminsSet, gmailRecipients, lmsAlertRecipients] = await Promise.all([
    recipientService.getAllowedBotAdminNumbers(),
    recipientService.getGmailRecipients(),
    recipientService.getLmsUserAlertRecipients()
  ]);

  res.json({
    status: 'ok',
    botState: {
      status: botState.status,
      botNumber: botState.botNumber,
      step: botState.step,
      wsOpen: isSocketOpen(botState.socket),
      lastActivePing: botState.lastActivePing,
      lastError: botState.lastError
    },
    config: {
      envAdmins,
      dbAdmins,
      effectiveAdmins: [...effectiveAdminsSet],
      gmailRecipients,
      lmsAlertRecipients,
      targetGroup,
      testGroup
    },
    recentMessages: recentMessageLogs,
    timestamp: new Date().toISOString()
  });
});

// -------------------------------------------------------------
// 1. AUTENTIKASI (LOGIN & LOGOUT)
// -------------------------------------------------------------
router.get('/login', (req, res) => {
  if (req.session && req.session.user) {
    return res.redirect('/');
  }
  res.render('login', { error: null });
});

router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    const users = await query('SELECT * FROM users WHERE username = ? LIMIT 1', [username.trim()]);

    if (users.length === 0) {
      return res.render('login', { error: 'Username atau password salah!' });
    }

    const user = users[0];
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) {
      return res.render('login', { error: 'Username atau password salah!' });
    }

    req.session.user = {
      id: user.id,
      username: user.username,
      fullName: user.full_name,
      role: userService.normalizeRole(user.role)
    };

    res.redirect('/');
  } catch (err) {
    res.render('login', { error: 'Terjadi kesalahan sistem: ' + err.message });
  }
});

router.get('/logout', (req, res) => {
  req.session.destroy(() => {
    res.redirect('/login');
  });
});

// -------------------------------------------------------------
// 2. DASHBOARD OVERVIEW
// -------------------------------------------------------------
router.get('/', requireAuth, async (req, res) => {
  try {
    const todayDay = formatter.getIndonesianDayName();
    const [
      saldoSummary,
      todaySchedules,
      weeklySchedules,
      recentExpenses,
      members,
      activePeriod,
      targetGroup,
      testGroup,
      cachedGroupName
    ] = await Promise.all([
      kasService.getSaldoSummary(),
      jadwalService.getTodaySchedules(todayDay),
      jadwalService.getAllSchedules(true),
      kasService.getRecentExpenses(5),
      kasService.getMembers(true),
      kasService.getActiveKasPeriod(),
      messageService.getSetting('target_group_jid'),
      messageService.getSetting('test_group_jid'),
      messageService.getSetting('target_group_name', '')
    ]);

    const monthlyStatus = await kasService.getMonthlyStatus(activePeriod.month, activePeriod.year);
    const currentBotState = res.locals.botState || botState;
    const isBridge = Boolean(res.locals.isBridge);

    // Ambil nama grup utama dari socket WA jika tersedia, lalu cache di settings
    let targetGroupName = cachedGroupName || currentBotState.targetGroupName || '';
    if (!isBridge && targetGroup && botState.socket && isSocketOpen(botState.socket)) {
      try {
        const meta = await botState.socket.groupMetadata(targetGroup);
        if (meta && meta.subject) {
          targetGroupName = meta.subject;
          if (meta.subject !== cachedGroupName) {
            await messageService.setSetting('target_group_name', meta.subject);
          }
        }
      } catch (_) {}
    } else if (isBridge && currentBotState.targetGroupName && currentBotState.targetGroupName !== cachedGroupName) {
      messageService.setSetting('target_group_name', currentBotState.targetGroupName).catch(() => {});
    }

    res.render('dashboard', {
      user: req.session.user,
      botState: currentBotState,
      isBridge,
      saldoSummary,
      todayDay,
      todaySchedules,
      weeklySchedules,
      recentExpenses,
      totalMembers: members.length,
      monthlyStatus,
      activePeriod,
      targetGroup,
      targetGroupName,
      testGroup,
      formatter,
      successMsg: req.query.success || null,
      errorMsg: req.query.error || null
    });
  } catch (err) {
    res.status(500).send('Error loading dashboard: ' + err.message);
  }
});

// Endpoint minta pairing code via dashboard
router.post('/api/bot/pair', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { phoneNumber } = req.body;
    if (!phoneNumber) {
      return res.status(400).json({ success: false, message: 'Nomor telepon wajib diisi.' });
    }
    const code = await requestPairingCodeManual(phoneNumber);
    res.json({ success: true, code });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Endpoint reset sesi WhatsApp secara bersih
router.post('/api/bot/reset-session', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    await resetAuthSession();
    res.json({ success: true, message: 'Sesi WhatsApp berhasil direset bersih. Silakan minta kode pairing baru.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

import bridgeService from '../services/bridgeService.js';

function verifyBridge(req, res, next) {
  const secret = process.env.BRIDGE_SECRET || 'bot_bendahara_bridge_2026';
  const token = req.headers['x-bridge-token'] || req.query.token;
  if (token !== secret) {
    return res.status(403).json({ success: false, message: 'Invalid bridge secret token' });
  }
  next();
}

// -------------------------------------------------------------
// ENDPOINT BRIDGE UNTUK AKSES BOT DARI LOKAL KE CPANEL
// -------------------------------------------------------------
router.get('/api/bridge/status', verifyBridge, (req, res) => {
  res.json({
    status: botState.status,
    pairingCode: botState.pairingCode,
    botNumber: botState.botNumber,
    lastError: botState.lastError
  });
});

router.post('/api/bridge/pair', verifyBridge, async (req, res) => {
  try {
    const { phoneNumber } = req.body;
    const botNum = phoneNumber || (await messageService.getSetting('bot_phone_number')) || process.env.BOT_PHONE_NUMBER;
    if (!botNum) {
      return res.status(400).json({ success: false, message: 'Nomor telepon bot belum ditentukan.' });
    }
    const code = await requestPairingCodeManual(botNum);
    res.json({
      success: true,
      code,
      createdAt: botState.pairingCodeCreatedAt,
      expiresIn: 60
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/bridge/reset-session', verifyBridge, async (req, res) => {
  try {
    await resetAuthSession();
    res.json({ success: true, message: 'Sesi WhatsApp berhasil direset.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/api/bridge/processes', verifyBridge, (req, res) => {
  exec('ps aux | grep -E "node|npm" | grep -v grep', (err, stdout, stderr) => {
    res.json({
      currentPid: process.pid,
      stdout: stdout || '',
      stderr: stderr || '',
      error: err?.message || null
    });
  });
});

router.post('/api/bridge/exec', verifyBridge, (req, res) => {
  const { cmd } = req.body;
  if (!cmd) return res.status(400).json({ error: 'Command required' });
  exec(cmd, { timeout: 15000 }, (err, stdout, stderr) => {
    res.json({
      stdout: stdout || '',
      stderr: stderr || '',
      error: err?.message || null
    });
  });
});

router.post('/api/bridge/kill-other-nodes', verifyBridge, (req, res) => {
  exec(`ps aux | grep node | grep -v "${process.pid}" | grep -v grep | awk '{print $2}' | xargs -r kill -9`, (err, stdout, stderr) => {
    res.json({
      message: 'Proses background lain telah dihentikan.',
      stdout: stdout || '',
      stderr: stderr || '',
      error: err?.message || null
    });
  });
});

router.post('/api/bridge/git-pull', verifyBridge, (req, res) => {
  exec('git pull origin main && mkdir -p tmp && touch tmp/restart.txt', (err, stdout, stderr) => {
    res.json({
      success: !err,
      stdout: stdout || '',
      stderr: stderr || '',
      error: err?.message || null
    });
  });
});

router.post('/api/bridge/restart', verifyBridge, (req, res) => {
  exec('mkdir -p tmp && touch tmp/restart.txt', (err, stdout, stderr) => {
    res.json({
      success: !err,
      message: 'Aplikasi Passenger telah ditrigger restart.',
      error: err?.message || null
    });
  });
});

router.post('/api/bridge/send', verifyBridge, async (req, res) => {
  try {
    const { targetGroupJid, messageText, mentionAll } = req.body;
    await sendGroupNotification(targetGroupJid, messageText, Boolean(mentionAll));
    res.json({ success: true, message: 'Pesan terkirim ke WhatsApp' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/bridge/send-dm', verifyBridge, async (req, res) => {
  try {
    const { target, messageText } = req.body;
    await sendPrivateMessage(target, messageText);
    res.json({ success: true, message: 'Pesan privat terkirim ke WhatsApp' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/api/bridge/groups', verifyBridge, async (req, res) => {
  try {
    const groups = await getJoinedGroups();
    res.json({ success: true, groups });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/bridge/test-reminder', verifyBridge, async (req, res) => {
  try {
    const { templateKey, targetGroupJid } = req.body;
    let target = targetGroupJid;
    if (!target) {
      target = (await messageService.getSetting('test_group_jid')) || (await messageService.getSetting('target_group_jid'));
    }
    if (!target) {
      return res.status(400).json({ success: false, message: 'Target group JID belum disetel di server.' });
    }

    const template = await messageService.getTemplate(templateKey);
    const schedules = await jadwalService.getAllSchedules(true);
    const sampleSchedule = schedules[0] || {
      day_of_week: 'senin',
      start_time: '08:00:00',
      end_time: '10:00:00',
      course_name: 'Contoh Mata Kuliah (Testing)',
      lecturer: 'Dosen Contoh, M.Kom',
      note: 'Ini adalah pesan uji coba dari dashboard'
    };

    let msgBody = '';
    if (templateKey === 'reminder_daily') {
      msgBody = messageService.buildDailyScheduleMessage(template ? template.content : '', schedules.length > 0 ? schedules.slice(0, 3) : [sampleSchedule], 'senin');
    } else {
      msgBody = messageService.buildReminderMessage(template ? template.content : '', sampleSchedule);
    }
    const text = `🧪 *[SIMULASI UJI COBA REMINDER]*\n\n` + msgBody;
    await sendGroupNotification(target, text, true);
    res.json({ success: true, message: 'Tes pengingat terkirim ke WhatsApp' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Endpoint minta pairing code via dashboard
router.post('/api/bot/pair', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { phoneNumber } = req.body;
    if (!phoneNumber) {
      return res.status(400).json({ success: false, message: 'Nomor telepon wajib diisi.' });
    }
    const code = await requestPairingCodeManual(phoneNumber);
    res.json({
      success: true,
      code,
      createdAt: botState.pairingCodeCreatedAt,
      expiresIn: 60
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Endpoint status bot untuk polling / live update status
router.get('/api/bot/status', requireAuth, async (req, res) => {
  if (bridgeService.isBridgeMode()) {
    try {
      const remote = await bridgeService.callRemoteBot('/api/bridge/status');
      return res.json({
        ...remote,
        isRemote: true
      });
    } catch (e) {
      return res.json({
        status: 'disconnected',
        pairingCode: null,
        botNumber: null,
        lastError: 'Gagal terhubung ke bot server: ' + e.message,
        isRemote: true
      });
    }
  }

  res.json({
    status: botState.status,
    pairingCode: botState.pairingCode,
    pairingCodeCreatedAt: botState.pairingCodeCreatedAt,
    qr: botState.qr,
    botNumber: botState.botNumber,
    lastError: botState.lastError,
    isRemote: false
  });
});

// Helper bersama untuk resolusi semester & bulan terpilih (/members dan /kas)
async function resolvePeriodSelection(queryParams = {}) {
  const semesters = kasService.getSemesters();
  const activePeriod = await kasService.getActiveKasPeriod();
  const now = new Date();
  const nowMonth = now.getMonth() + 1;
  const nowYear = now.getFullYear();

  const selectedSemester = queryParams.semester ? parseInt(queryParams.semester, 10) : activePeriod.semester;
  const currentSemesterInfo = kasService.getSemesterInfo(selectedSemester);

  let selectedMonth = queryParams.month ? parseInt(queryParams.month, 10) : null;
  let selectedYear = queryParams.year ? parseInt(queryParams.year, 10) : null;

  if (!selectedMonth || !selectedYear) {
    const monthInSem = currentSemesterInfo.months.find(m => m.month === nowMonth && m.year === nowYear);
    if (monthInSem) {
      selectedMonth = nowMonth;
      selectedYear = nowYear;
    } else if (activePeriod.semester === selectedSemester) {
      selectedMonth = activePeriod.month;
      selectedYear = activePeriod.year;
    } else {
      selectedMonth = currentSemesterInfo.months[0].month;
      selectedYear = currentSemesterInfo.months[0].year;
    }
  }

  const monthlyStatus = await kasService.getMonthlyStatus(selectedMonth, selectedYear);
  const selectedMonthObj = currentSemesterInfo.months.find(m => m.month === selectedMonth && m.year === selectedYear);
  const selectedMonthName = selectedMonthObj ? selectedMonthObj.monthName : monthlyStatus.monthName;

  return {
    semesters,
    activePeriod,
    nowMonth,
    nowYear,
    selectedSemester,
    currentSemesterInfo,
    selectedMonth,
    selectedYear,
    selectedMonthName,
    monthlyStatus
  };
}

// -------------------------------------------------------------
// 3. MANAJEMEN NAMA ANGGOTA (MEMBERS)
// -------------------------------------------------------------
router.get('/members', requireAuth, async (req, res) => {
  try {
    const members = await kasService.getMembers();
    res.render('members', {
      user: req.session.user,
      members,
      bulkStatus: req.query.status || null,
      bulkCount: req.query.count || 0,
      errorMsg: req.query.error || null
    });
  } catch (err) {
    res.status(500).send('Error: ' + err.message);
  }
});

router.post('/members/set-active-month', requireAuth, requireRole('admin', 'bendahara'), async (req, res) => {
  try {
    const { semester, month, year } = req.body;
    await kasService.setActiveKasPeriod(semester, month, year);
    res.redirect(`/members?semester=${semester}&month=${month}&year=${year}`);
  } catch (err) {
    res.redirect('/members?error=' + encodeURIComponent(err.message));
  }
});

router.post('/members/set-active-week', requireAuth, requireRole('admin', 'bendahara'), async (req, res) => {
  try {
    const { active_week } = req.body;
    if (active_week) {
      await messageService.setSetting('active_semester_week', active_week);
    }
    res.redirect('/members');
  } catch (err) {
    res.redirect('/members?error=' + encodeURIComponent(err.message));
  }
});

router.post('/members/add', requireAuth, async (req, res) => {
  try {
    const { name, nim, phone_number } = req.body;
    if (name) {
      await kasService.addMember({ name, nim, phone_number });
    }
    res.redirect('/members');
  } catch (err) {
    res.redirect('/members?error=' + encodeURIComponent(err.message));
  }
});

router.post('/members/add-bulk', requireAuth, async (req, res) => {
  try {
    const { bulk_data } = req.body;
    if (!bulk_data || !bulk_data.trim()) {
      return res.redirect('/members?error=' + encodeURIComponent('Data nama mahasiswa tidak boleh kosong.'));
    }

    const lines = bulk_data.split(/\r?\n/);
    const parsedList = [];

    for (let rawLine of lines) {
      let line = rawLine.trim();
      if (!line) continue;

      // Bersihkan awalan penomoran seperti "1. ", "1) ", "1 - ", "* ", "- ", "• "
      line = line.replace(/^[\d]+[\.\)\-\s]+\s*/, '');
      line = line.replace(/^[\*\-\•\–\—]\s*/, '').trim();

      if (!line) continue;

      let name = line;
      let nim = null;
      let phone_number = null;

      // Cek pemisah koma, tab, atau titik koma (misal: "10123001, Ahmad Dani" atau "Ahmad Dani, 10123001")
      if (line.includes(',') || line.includes('\t') || line.includes(';')) {
        const delimiter = line.includes('\t') ? '\t' : (line.includes(',') ? ',' : ';');
        const parts = line.split(delimiter).map(p => p.trim()).filter(Boolean);
        if (parts.length >= 2) {
          // Jika kolom pertama adalah angka panjang (NIM), balik urutan
          if (/^\d{5,}$/.test(parts[0])) {
            nim = parts[0];
            name = parts[1];
            if (parts[2]) phone_number = parts[2];
          } else {
            name = parts[0];
            nim = parts[1];
            if (parts[2]) phone_number = parts[2];
          }
        }
      }

      if (name) {
        parsedList.push({ name, nim, phone_number });
      }
    }

    if (parsedList.length === 0) {
      return res.redirect('/members?error=' + encodeURIComponent('Tidak ada nama valid yang ditemukan.'));
    }

    const count = await kasService.addBulkMembers(parsedList);
    res.redirect('/members?status=bulk_added&count=' + count);
  } catch (err) {
    res.redirect('/members?error=' + encodeURIComponent(err.message));
  }
});

router.post('/members/edit/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, nim, phone_number, is_active } = req.body;
    await kasService.updateMember(id, {
      name,
      nim,
      phone_number,
      is_active: is_active === undefined ? true : (is_active === '1' || is_active === 'on' || is_active === true)
    });
    res.redirect('/members');
  } catch (err) {
    res.redirect('/members?error=' + encodeURIComponent(err.message));
  }
});

router.post('/members/delete/:id', requireAuth, async (req, res) => {
  try {
    await kasService.deleteMember(req.params.id);
    res.redirect('/members');
  } catch (err) {
    res.redirect('/members?error=' + encodeURIComponent(err.message));
  }
});

// Bayar iuran cepat dari web (Bulanan & Rollover)
router.post('/members/pay-iuran', requireAuth, requireRole('admin', 'bendahara'), async (req, res) => {
  try {
    const { member_id, amount, month, year, semester, week_number } = req.body;
    const nominal = parseFloat(amount) || 10000;
    const activePeriod = await kasService.getActiveKasPeriod();
    const targetMonth = month ? parseInt(month, 10) : activePeriod.month;
    const yr = year ? parseInt(year, 10) : activePeriod.year;
    const sem = semester || kasService.findSemesterByMonth(targetMonth, yr).semesterNumber;

    await kasService.recordIuranMonthly({
      member_id,
      month: targetMonth,
      year: yr,
      amount: nominal,
      created_by: req.session.user.username,
      source: 'web_dashboard'
    });

    res.redirect(`/members?semester=${sem}&month=${targetMonth}&year=${yr}`);
  } catch (err) {
    res.redirect('/members?error=' + encodeURIComponent(err.message));
  }
});

// -------------------------------------------------------------
// 4. MANAJEMEN JADWAL KULIAH (SCHEDULES) & UJIAN
// -------------------------------------------------------------
// Helper sub-halaman Jadwal (/schedules, /schedules/harian, /schedules/ujian)
function resolveScheduleRedirect(req, fallbackPath = '/schedules') {
  const allowed = ['/schedules', '/schedules/harian', '/schedules/ujian'];
  const fromBody = req.body && typeof req.body.return_to === 'string' ? req.body.return_to.trim() : '';
  if (allowed.includes(fromBody)) return fromBody;
  const referer = req.get('referer');
  if (referer) {
    try {
      const p = new URL(referer).pathname;
      if (allowed.includes(p)) return p;
    } catch (_) {}
  }
  return fallbackPath;
}

async function renderSchedulesPage(activeTab, req, res) {
  try {
    const [schedules, sweatWeekConfig, examSchedules] = await Promise.all([
      jadwalService.getAllSchedules(),
      jadwalService.getSweatWeekConfig(),
      jadwalService.getExamSchedules()
    ]);
    const academicCalendar = jadwalService.ACADEMIC_CALENDAR;
    const examPeriod = jadwalService.getExamPeriod();

    res.render('schedules', {
      user: req.session.user,
      activeTab,
      currentSubPath: activeTab === 'harian' ? '/schedules/harian' : (activeTab === 'ujian' ? '/schedules/ujian' : '/schedules'),
      schedules,
      sweatWeekConfig,
      examSchedules,
      academicCalendar,
      examPeriod,
      successMsg: req.query.success || null,
      errorMsg: req.query.error || null,
      formatter
    });
  } catch (err) {
    res.status(500).send('Error: ' + err.message);
  }
}

router.get('/schedules', requireAuth, requireRole('admin', 'sekretaris'), (req, res) => renderSchedulesPage('ringkasan', req, res));
router.get('/schedules/harian', requireAuth, requireRole('admin', 'sekretaris'), (req, res) => renderSchedulesPage('harian', req, res));
router.get('/schedules/ujian', requireAuth, requireRole('admin', 'sekretaris'), (req, res) => renderSchedulesPage('ujian', req, res));

router.post('/schedules/sweat-week/set', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  try {
    const { exam_type, start_date, end_date, exceptions, exception_notes, broadcast_announcement } = req.body;
    let excList = [];
    if (exceptions) {
      excList = Array.isArray(exceptions) ? exceptions : [exceptions];
    }

    const cfg = await jadwalService.setSweatWeekConfig({
      type: exam_type || 'uts',
      startDate: start_date,
      endDate: end_date,
      exceptions: excList,
      note: exception_notes
    });

    if (broadcast_announcement) {
      const targetGroupJid = await messageService.getSetting('target_group_jid');
      if (targetGroupJid) {
        const typeUpper = (cfg.type || 'uts').toUpperCase();
        const startStr = formatter.formatDateIndo(new Date(cfg.startDate));
        const endStr = formatter.formatDateIndo(new Date(cfg.endDate));
        const exams = await jadwalService.getExamSchedules(cfg.type, true);

        let annText =
          `📢 *PENGUMUMAN MINGGU TENANG (SWEAT WEEK) SEBELUM ${typeUpper}* 📢\n\n` +
          `Diberitahukan kepada seluruh rekan kelas bahwa perkuliahan memasuki masa Minggu Tenang:\n` +
          `🗓️ *Periode:* ${startStr} s.d ${endStr}\n\n` +
          `📌 *STATUS PERKULIAHAN:*\n\n`;

        if (excList.length > 0) {
          annText += `✅ *KULIAH TETAP MASUK / PENGGANTI:*\n`;
          const allSchedules = await jadwalService.getAllSchedules(true);
          excList.forEach((exName, idx) => {
            const found = allSchedules.find(s => s.course_name.toLowerCase().includes(exName.toLowerCase()) || exName.toLowerCase().includes(s.course_name.toLowerCase()));
            if (found) {
              const jam = `${formatter.formatTime(found.start_time)} - ${formatter.formatTime(found.end_time)}`;
              annText += `${idx + 1}. *${found.course_name}* (${found.day_of_week.toUpperCase()}, ${jam} WIB | ${found.note || 'Sesuai info'})\n`;
              annText += `   👩‍🏫 Dosen: ${found.lecturer}\n`;
            } else {
              annText += `${idx + 1}. *${exName}*\n`;
            }
          });
          annText += `\n❌ *PERKULIAHAN LAINNYA DILIBURKAN:*\n• Seluruh mata kuliah selain yang tercantum di atas diliburkan untuk persiapan ujian.\n\n`;
        } else {
          annText += `✅ *SELURUH PERKULIAHAN DILIBURKAN:*\n• Seluruh mata kuliah 100% libur untuk persiapan menghadapi ujian.\n\n`;
        }

        if (exams.length > 0) {
          annText += `📋 *JADWAL PELAKSANAAN ${typeUpper}:*\n`;
          exams.forEach((ex, idx) => {
            const dateStr = formatter.formatDateIndo(new Date(ex.exam_date));
            const jam = `${formatter.formatTime(ex.start_time)} s.d ${formatter.formatTime(ex.end_time)}`;
            annText += `${idx + 1}. *${ex.course_name}*\n`;
            annText += `   🗓️ ${dateStr} | 🕧 ${jam} WIB\n`;
            annText += `   📍 Ruang: ${ex.room} | 📝 Sifat: ${ex.exam_format || 'Tatap Muka'}\n`;
            if (ex.notes) annText += `   🎒 Catatan: ${ex.notes}\n`;
          });
          annText += `\n`;
        } else {
          annText += `ℹ️ *Catatan Jadwal Ujian:*\nJadwal resmi pelaksanaan ${typeUpper} akan diumumkan menyusul setelah rilis resmi dari fakultas.\n\n`;
        }

        annText += `🎯 _Manfaatkan waktu minggu tenang ini untuk belajar dan mempersiapkan ${typeUpper} dengan maksimal. Semangat dan sukses selalu!_ 🚀`;

        try {
          await sendGroupNotification(targetGroupJid, annText, true);
        } catch (e) {
          console.warn('[WEB] Gagal kirim broadcast Minggu Tenang:', e.message);
        }
      }
    }

    const dest = resolveScheduleRedirect(req, '/schedules');
    res.redirect(dest + '?success=' + encodeURIComponent('Pengaturan Minggu Tenang berhasil disimpan!'));
  } catch (err) {
    const dest = resolveScheduleRedirect(req, '/schedules');
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

router.post('/schedules/sweat-week/reset', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  const dest = resolveScheduleRedirect(req, '/schedules');
  try {
    await jadwalService.resetSweatWeekConfig();
    res.redirect(dest + '?success=' + encodeURIComponent('Mode Minggu Tenang dinonaktifkan. Jadwal kuliah kembali normal!'));
  } catch (err) {
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

router.post('/schedules/exams/add', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  const dest = resolveScheduleRedirect(req, '/schedules/ujian');
  try {
    const { exam_type, course_name, exam_date, start_time, end_time, room, exam_format, notes } = req.body;
    await jadwalService.addExamSchedule({
      exam_type: exam_type || 'uts',
      course_name,
      exam_date,
      start_time: start_time.length === 5 ? `${start_time}:00` : start_time,
      end_time: end_time.length === 5 ? `${end_time}:00` : end_time,
      room,
      exam_format,
      notes
    });
    res.redirect(dest + '?success=' + encodeURIComponent('Jadwal ujian berhasil ditambahkan!'));
  } catch (err) {
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

router.post('/schedules/exams/delete/:id', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  const dest = resolveScheduleRedirect(req, '/schedules/ujian');
  try {
    await jadwalService.deleteExamSchedule(req.params.id);
    res.redirect(dest + '?success=' + encodeURIComponent('Jadwal ujian berhasil dihapus!'));
  } catch (err) {
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

router.post('/schedules/exams/broadcast', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  const dest = resolveScheduleRedirect(req, '/schedules/ujian');
  try {
    const { exam_type } = req.body;
    const typeParam = ['uts', 'uas'].includes(exam_type) ? exam_type : null;
    const exams = await jadwalService.getExamSchedules(typeParam, true);

    if (exams.length === 0) {
      return res.redirect('/schedules?error=' + encodeURIComponent('Tidak ada jadwal ujian untuk disiarkan.'));
    }

    const typeTitle = typeParam ? typeParam.toUpperCase() : 'UTS / UAS';
    let ann =
      `📢 *PENGUMUMAN JADWAL RESMI ${typeTitle}* 📢\n\n` +
      `Diberitahukan kepada seluruh rekan kelas, berikut adalah jadwal pelaksanaan ujian:\n\n`;

    exams.forEach((ex, idx) => {
      const dateStr = formatter.formatDateIndo(new Date(ex.exam_date));
      const jam = `${formatter.formatTime(ex.start_time)} s.d ${formatter.formatTime(ex.end_time)}`;
      ann += `${idx + 1}. *${ex.course_name}* [${(ex.exam_type || 'uts').toUpperCase()}]\n`;
      ann += `   🗓️ *${dateStr}*\n`;
      ann += `   🕧 Waktu : ${jam} WIB\n`;
      ann += `   📍 Ruang : *${ex.room}*\n`;
      ann += `   📝 Sifat : ${ex.exam_format || 'Tatap Muka'}\n`;
      if (ex.notes) ann += `   🎒 Catatan: ${ex.notes}\n`;
      ann += `\n`;
    });

    ann +=
      `⚠️ *TATA TERTIB & PERSIAPAN:*\n` +
      `1. Wajib membawa Kartu Peserta Ujian (KPU) dan KTM.\n` +
      `2. Berpakaian rapi dan hadir minimal 15 menit sebelum ujian dimulai.\n` +
      `3. Bot akan mengirimkan pengingat H-1 (Pukul 20:00 WIB) dan 3 jam sebelum jadwal ujian.\n\n` +
      `_Selamat menempuh ujian, junjung tinggi kejujuran dan semoga sukses!_ 🌟`;

    const targetGroupJid = await messageService.getSetting('target_group_jid');
    if (targetGroupJid) {
      await sendGroupNotification(targetGroupJid, ann, true);
    }

    res.redirect(dest + '?success=' + encodeURIComponent(`Jadwal resmi ${typeTitle} berhasil disiarkan ke grup WhatsApp!`));
  } catch (err) {
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

router.post('/schedules/add', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  const dest = resolveScheduleRedirect(req, '/schedules/harian');
  try {
    const { day_of_week, start_time, end_time, course_name, lecturer, note } = req.body;
    await jadwalService.addSchedule({
      day_of_week,
      start_time: start_time + ':00',
      end_time: end_time + ':00',
      course_name,
      lecturer,
      note
    });
    res.redirect(dest + '?success=' + encodeURIComponent('Jadwal kuliah berhasil ditambahkan!'));
  } catch (err) {
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

router.post('/schedules/edit/:id', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  const dest = resolveScheduleRedirect(req, '/schedules/harian');
  try {
    const { id } = req.params;
    const { day_of_week, start_time, end_time, course_name, lecturer, note, is_active } = req.body;
    await jadwalService.updateSchedule(id, {
      day_of_week,
      start_time: start_time.length === 5 ? start_time + ':00' : start_time,
      end_time: end_time.length === 5 ? end_time + ':00' : end_time,
      course_name,
      lecturer,
      note,
      is_active: is_active === '1' || is_active === 'on' || is_active === true
    });
    res.redirect(dest + '?success=' + encodeURIComponent('Jadwal kuliah berhasil diperbarui!'));
  } catch (err) {
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

router.post('/schedules/delete/:id', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  const dest = resolveScheduleRedirect(req, '/schedules/harian');
  try {
    await jadwalService.deleteSchedule(req.params.id);
    res.redirect(dest + '?success=' + encodeURIComponent('Jadwal kuliah berhasil dihapus!'));
  } catch (err) {
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

router.post('/schedules/toggle/:id', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  const dest = resolveScheduleRedirect(req, '/schedules/harian');
  try {
    await jadwalService.toggleSchedule(req.params.id);
    res.redirect(dest);
  } catch (err) {
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

router.post('/schedules/task-note/:id', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  const dest = resolveScheduleRedirect(req, '/schedules/harian');
  try {
    const { id } = req.params;
    const { temp_note } = req.body;
    await jadwalService.setTempNote(id, temp_note);
    res.redirect(dest + '?success=' + encodeURIComponent('Catatan tugas/bawaan 1x berhasil disimpan!'));
  } catch (err) {
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

router.post('/schedules/task-note/:id/clear', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  const dest = resolveScheduleRedirect(req, '/schedules/harian');
  try {
    const { id } = req.params;
    await jadwalService.clearTempNote(id);
    res.redirect(dest + '?success=' + encodeURIComponent('Catatan tugas berhasil dihapus!'));
  } catch (err) {
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

// Tambah tugas baru ber-deadline untuk mata kuliah tertentu
router.post('/schedules/tasks/:scheduleId/add', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  const dest = resolveScheduleRedirect(req, '/schedules/harian');
  try {
    const { scheduleId } = req.params;
    const { note, deadline_date, deadline_time, broadcast_announcement } = req.body;
    const { task, schedule } = await jadwalService.addScheduleTask({
      schedule_id: scheduleId,
      note,
      deadline_date,
      deadline_time,
      created_by: req.session?.user?.username || 'web'
    });

    if (broadcast_announcement) {
      const targetGroupJid = await messageService.getSetting('target_group_jid');
      if (targetGroupJid) {
        const annText = messageService.buildNewTaskAnnouncementMessage(schedule, task);
        try {
          if (bridgeService.isBridgeMode()) {
            await bridgeService.callRemoteBot('/api/bridge/send', 'POST', {
              targetGroupJid,
              messageText: annText,
              mentionAll: true
            });
          } else {
            await sendGroupNotification(targetGroupJid, annText, true);
          }
        } catch (e) {
          console.warn('[WEB] Gagal kirim broadcast WA tugas baru:', e.message);
        }
      }
    }

    res.redirect(dest + '?success=' + encodeURIComponent(`Tugas baru untuk ${schedule.course_name} berhasil ditambahkan!`));
  } catch (err) {
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

// Edit tugas ber-deadline
router.post('/schedules/tasks/:taskId/edit', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  const dest = resolveScheduleRedirect(req, '/schedules/harian');
  try {
    const { taskId } = req.params;
    const { note, deadline_date, deadline_time } = req.body;
    await jadwalService.updateScheduleTask(taskId, { note, deadline_date, deadline_time });
    res.redirect(dest + '?success=' + encodeURIComponent('Tugas berhasil diperbarui!'));
  } catch (err) {
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

// Hapus satu tugas ber-deadline
router.post('/schedules/tasks/:taskId/delete', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  const dest = resolveScheduleRedirect(req, '/schedules/harian');
  try {
    const { taskId } = req.params;
    await jadwalService.deleteScheduleTask(taskId);
    res.redirect(dest + '?success=' + encodeURIComponent('Tugas berhasil dihapus!'));
  } catch (err) {
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

router.post('/schedules/status/:id', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  try {
    const { id } = req.params;
    const {
      status_type,
      status_reason,
      status_link,
      online_change_time,
      online_start_time,
      online_end_time,
      ganti_start_time,
      ganti_end_time,
      ganti_reason,
      new_day,
      new_start_time,
      new_end_time,
      new_location,
      broadcast_announcement
    } = req.body;

    const schedule = await jadwalService.getScheduleById(id);
    if (!schedule) throw new Error('Jadwal perkuliahan tidak ditemukan');

    let annText = '';
    if (status_type === 'normal') {
      await jadwalService.resetClassStatus(id);
      annText = `✅ Status perkuliahan *${schedule.course_name}* (${schedule.day_of_week.toUpperCase()}) telah dikembalikan ke *NORMAL (REGULER)*.`;
    } else if (status_type === 'batal') {
      const updated = await jadwalService.setClassCancelled(id, status_reason);
      const meetingDateStr = updated.override_date
        ? formatter.formatDateIndo(new Date(updated.override_date))
        : schedule.day_of_week.toUpperCase();

      annText =
        `📢 *PENGUMUMAN: KELAS KOSONG / DIBATALKAN* 📢\n\n` +
        `Diberitahukan kepada seluruh rekan kelas bahwa perkuliahan berikut ditiadakan untuk pertemuan terdekat:\n\n` +
        `📖 *Mata Kuliah* : *${schedule.course_name}*\n` +
        `👩‍🏫 *Dosen*       : ${schedule.lecturer}\n` +
        `🗓️ *Pertemuan*   : *${schedule.day_of_week.toUpperCase()}* (${meetingDateStr})\n` +
        `🕧 *Waktu*       : ${formatter.formatTime(schedule.start_time)} s.d ${formatter.formatTime(schedule.end_time)} WIB\n` +
        `❌ *Status*      : *DIBATALKAN / KOSONG*\n` +
        `📝 *Keterangan*  : ${updated.status_note}\n\n` +
        `_Pengingat otomatis untuk pertemuan ini dinonaktifkan. Jadwal akan otomatis kembali normal setelah jam perkuliahan selesai._ 🚀`;
    } else if (status_type === 'online') {
      const changeOnlineTime = Boolean(online_change_time);
      const updated = await jadwalService.setClassOnline(
        id,
        status_link,
        null,
        changeOnlineTime ? { startTime: online_start_time, endTime: online_end_time } : {}
      );
      const meetingDateStr = updated.override_date
        ? formatter.formatDateIndo(new Date(updated.override_date))
        : schedule.day_of_week.toUpperCase();
      const timeLine = (updated.override_start_time && updated.override_end_time)
        ? `~${formatter.formatTime(schedule.start_time)} s.d ${formatter.formatTime(schedule.end_time)}~ → *${formatter.formatTime(updated.override_start_time)} s.d ${formatter.formatTime(updated.override_end_time)} WIB*`
        : `${formatter.formatTime(schedule.start_time)} s.d ${formatter.formatTime(schedule.end_time)} WIB`;

      annText =
        `📢 *PENGUMUMAN: KULIAH ONLINE (DARING)* 💻\n\n` +
        `Diberitahukan bahwa perkuliahan berikut dialihkan menjadi *ONLINE* untuk pertemuan terdekat:\n\n` +
        `📖 *Mata Kuliah* : *${schedule.course_name}*\n` +
        `👩‍🏫 *Dosen*       : ${schedule.lecturer}\n` +
        `🗓️ *Pertemuan*   : *${schedule.day_of_week.toUpperCase()}* (${meetingDateStr})\n` +
        `🕧 *Waktu*       : ${timeLine}\n` +
        `💻 *Media/Link*  : ${updated.status_note}\n\n` +
        `_Pengingat otomatis H-3 Jam & H-0 akan disesuaikan dengan info online. Status otomatis normal kembali setelah jam perkuliahan selesai._ 🚀`;
    } else if (status_type === 'ganti_jam') {
      if (!ganti_start_time || !ganti_end_time) {
        throw new Error('Jam mulai dan jam selesai baru wajib diisi untuk Ganti Jam.');
      }
      const updated = await jadwalService.setClassTimeChanged(id, {
        startTime: ganti_start_time,
        endTime: ganti_end_time,
        reason: ganti_reason
      });
      const meetingDateStr = updated.override_date
        ? formatter.formatDateIndo(new Date(updated.override_date))
        : schedule.day_of_week.toUpperCase();

      annText =
        `📢 *PENGUMUMAN: PERUBAHAN JAM KULIAH* ⏰\n\n` +
        `Diberitahukan kepada seluruh rekan kelas bahwa jam perkuliahan berikut diubah untuk pertemuan terdekat:\n\n` +
        `📖 *Mata Kuliah* : *${schedule.course_name}*\n` +
        `👩‍🏫 *Dosen*       : ${schedule.lecturer}\n` +
        `🗓️ *Pertemuan*   : *${schedule.day_of_week.toUpperCase()}* (${meetingDateStr})\n` +
        `🕧 *Waktu*       : ~${formatter.formatTime(schedule.start_time)} s.d ${formatter.formatTime(schedule.end_time)}~ → *${formatter.formatTime(updated.override_start_time)} s.d ${formatter.formatTime(updated.override_end_time)} WIB*\n` +
        `📍 *Ruangan*     : ${schedule.note || 'Sesuai jadwal'}\n` +
        (updated.status_note ? `📝 *Keterangan*  : ${updated.status_note}\n` : '') +
        `\n_Pengingat otomatis H-3 Jam & H-0 akan disesuaikan dengan jam baru. Status otomatis normal kembali setelah kuliah selesai._ 🚀`;
    } else if (status_type === 'pindah') {
      if (!new_day || !new_start_time || !new_end_time) {
        throw new Error('Hari baru, jam mulai, dan jam selesai wajib diisi untuk jadwal pengganti.');
      }
      const updated = await jadwalService.setClassRescheduled(id, {
        newDay: new_day,
        startTime: new_start_time,
        endTime: new_end_time,
        newLocation: new_location
      });
      const meetingDateStr = updated.override_date
        ? formatter.formatDateIndo(new Date(updated.override_date))
        : new_day.toUpperCase();

      annText =
        `📢 *PENGUMUMAN: PERUBAHAN JADWAL KULIAH (PENGGANTI)* 🔄\n\n` +
        `Diberitahukan kepada seluruh rekan kelas bahwa perkuliahan:\n` +
        `📖 *Mata Kuliah*      : *${schedule.course_name}*\n` +
        `👩‍🏫 *Dosen*            : ${schedule.lecturer}\n` +
        `🗓️ *Jadwal Semula*     : ${schedule.day_of_week.toUpperCase()} (${formatter.formatTime(schedule.start_time)} - ${formatter.formatTime(schedule.end_time)} WIB)\n\n` +
        `✨ *DIALIHKAN KE JADWAL PENGGANTI:* ✨\n` +
        `🗓️ *Hari/Tanggal*      : *${new_day.toUpperCase()}* (${meetingDateStr})\n` +
        `🕧 *Waktu*             : *${formatter.formatTime(new_start_time)} s.d ${formatter.formatTime(new_end_time)} WIB*\n` +
        `📍 *Ruangan/Lokasi*    : *${new_location || schedule.note || 'Sesuai info dosen'}*\n\n` +
        `_Pengingat otomatis pada jadwal semula dinonaktifkan dan dialihkan ke jadwal pengganti. Status akan otomatis normal kembali setelah kuliah selesai._ 🚀`;
    }

    if (broadcast_announcement && annText) {
      const targetGroupJid = await messageService.getSetting('target_group_jid');
      if (targetGroupJid) {
        try {
          await sendGroupNotification(targetGroupJid, annText, true);
        } catch (e) {
          console.warn('[WEB] Gagal kirim broadcast WA status perkuliahan:', e.message);
        }
      }
    }

    const dest = resolveScheduleRedirect(req, '/schedules/harian');
    res.redirect(dest + '?success=' + encodeURIComponent('Status perkuliahan berhasil diperbarui!'));
  } catch (err) {
    const dest = resolveScheduleRedirect(req, '/schedules/harian');
    res.redirect(dest + '?error=' + encodeURIComponent(err.message));
  }
});

// -------------------------------------------------------------
// 5. MANAJEMEN TEMPLATE PESAN & LIVE BROADCAST
// -------------------------------------------------------------
router.get('/messages', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  try {
    const templates = await messageService.getTemplates();
    const settings = await messageService.getSettings();

    res.render('messages', {
      user: req.session.user,
      templates,
      settings,
      botState: res.locals.botState || botState,
      msgStatus: req.query.status || null,
      errorMsg: req.query.error || null
    });
  } catch (err) {
    res.status(500).send('Error: ' + err.message);
  }
});

router.post('/api/messages/preview', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  try {
    const { message_text } = req.body;
    const rendered = await messageService.resolveBroadcastVariables(message_text || '', {
      kasService,
      jadwalService,
      formatter
    });
    res.json({ success: true, rendered });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/messages/template/update', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { key_name, title, content } = req.body;
    await messageService.updateTemplate(key_name, { title, content });
    res.redirect('/messages?status=template_saved');
  } catch (err) {
    res.redirect('/messages?error=' + encodeURIComponent(err.message));
  }
});

router.post('/messages/settings/update', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { target_group_jid, test_group_jid, admin_numbers, weekly_dues_amount } = req.body;
    if (target_group_jid !== undefined) await messageService.setSetting('target_group_jid', target_group_jid.trim());
    if (test_group_jid !== undefined) await messageService.setSetting('test_group_jid', test_group_jid.trim());
    if (admin_numbers !== undefined) await recipientService.syncRecipientsFromAdminNumbers(admin_numbers);
    if (weekly_dues_amount !== undefined) await messageService.setSetting('weekly_dues_amount', weekly_dues_amount.trim());
    res.redirect('/messages?status=settings_saved');
  } catch (err) {
    res.redirect('/messages?error=' + encodeURIComponent(err.message));
  }
});

router.post('/messages/broadcast', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  try {
    const { message_text, mention_all } = req.body;
    const isAdminUser = userService.normalizeRole(req.session?.user?.role) === 'admin';
    const target = isAdminUser ? req.body.target : 'main';
    const targetGroup = await messageService.getSetting('target_group_jid');
    const testGroup = await messageService.getSetting('test_group_jid');

    const targetList = [];
    if (target === 'test') {
      if (!testGroup) {
        return res.redirect('/messages?error=' + encodeURIComponent('Grup testing belum didaftarkan! Gunakan !bot settestgroup di grup testing atau atur di Pengaturan.'));
      }
      targetList.push(testGroup);
    } else if (target === 'all') {
      if (targetGroup) targetList.push(targetGroup);
      if (testGroup) targetList.push(testGroup);
      if (targetList.length === 0) {
        return res.redirect('/messages?error=' + encodeURIComponent('Belum ada grup yang didaftarkan. Daftarkan grup kelas atau grup testing terlebih dahulu.'));
      }
    } else {
      if (!targetGroup) {
        return res.redirect('/messages?error=' + encodeURIComponent('Grup target WhatsApp utama belum disetel! Ketik !bot setgroup di grup atau atur di Pengaturan.'));
      }
      targetList.push(targetGroup);
    }

    if (!message_text || !message_text.trim()) {
      return res.redirect('/messages?error=' + encodeURIComponent('Isi pesan pengumuman tidak boleh kosong.'));
    }

    const renderedText = await messageService.resolveBroadcastVariables(message_text.trim(), {
      kasService,
      jadwalService,
      formatter
    });

    const shouldMention = mention_all === '1' || mention_all === 'on';

    if (bridgeService.isBridgeMode()) {
      for (const jid of targetList) {
        await bridgeService.callRemoteBot('/api/bridge/send', 'POST', {
          targetGroupJid: jid,
          messageText: renderedText,
          mentionAll: shouldMention
        });
      }
      return res.redirect('/messages?status=broadcast_sent');
    }

    for (const jid of targetList) {
      await sendGroupNotification(jid, renderedText, shouldMention);
    }
    res.redirect('/messages?status=broadcast_sent');
  } catch (err) {
    res.redirect('/messages?error=' + encodeURIComponent(err.message));
  }
});

router.post('/messages/test-reminder', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { template_key, target } = req.body;
    const targetGroup = await messageService.getSetting('target_group_jid');
    const testGroup = await messageService.getSetting('test_group_jid');

    let destJid = target === 'main' ? targetGroup : (testGroup || targetGroup);

    if (!destJid) {
      return res.redirect('/messages?error=' + encodeURIComponent('Belum ada grup yang disetel! Daftarkan grup testing dengan !bot settestgroup atau grup utama dengan !bot setgroup.'));
    }

    if (bridgeService.isBridgeMode()) {
      await bridgeService.callRemoteBot('/api/bridge/test-reminder', 'POST', {
        templateKey: template_key,
        targetGroupJid: destJid
      });
      return res.redirect('/messages?status=test_sent');
    }

    const template = await messageService.getTemplate(template_key);
    const schedules = await jadwalService.getAllSchedules(true);
    const sampleSchedule = schedules[0] || {
      day_of_week: 'senin',
      start_time: '08:00:00',
      end_time: '10:00:00',
      course_name: 'Contoh Mata Kuliah (Testing)',
      lecturer: 'Dosen Contoh, M.Kom',
      note: 'Ini adalah pesan uji coba dari dashboard'
    };

    let msgBody = '';
    if (template_key === 'reminder_daily') {
      msgBody = messageService.buildDailyScheduleMessage(template ? template.content : '', schedules.length > 0 ? schedules.slice(0, 3) : [sampleSchedule], 'senin');
    } else {
      msgBody = messageService.buildReminderMessage(template ? template.content : '', sampleSchedule);
    }
    const text = `🧪 *[SIMULASI UJI COBA REMINDER]*\n\n` + msgBody;
    await sendGroupNotification(destJid, text, true);
    res.redirect('/messages?status=test_sent');
  } catch (err) {
    res.redirect('/messages?error=' + encodeURIComponent(err.message));
  }
});

// -------------------------------------------------------------
// 6. BUKU KAS & MUTASI
// -------------------------------------------------------------
router.get('/kas', requireAuth, requireRole('admin', 'bendahara'), async (req, res) => {
  try {
    const [
      saldoSummary,
      transactionCount,
      members,
      periodData,
      monthsList,
      targetGroup,
      testGroup
    ] = await Promise.all([
      kasService.getSaldoSummary(),
      kasService.getTransactionCount(),
      kasService.getMembers(true),
      resolvePeriodSelection(req.query),
      Promise.resolve(kasService.getAllMonthsList()),
      messageService.getSetting('target_group_jid'),
      messageService.getSetting('test_group_jid')
    ]);

    res.render('kas', {
      user: req.session.user,
      saldoSummary,
      transactionCount,
      members,
      ...periodData,
      activeMonth: periodData.activePeriod.month,
      activeYear: periodData.activePeriod.year,
      monthsList,
      currentYear: new Date().getFullYear(),
      targetGroup,
      testGroup,
      bulkStatus: req.query.bulk_status || null,
      bulkCount: req.query.bulk_count || 0,
      bulkTotal: req.query.bulk_total || 0,
      adjustMsg: req.query.adjust_msg || null,
      errorMsg: req.query.error || null,
      formatter
    });
  } catch (err) {
    res.status(500).send('Error: ' + err.message);
  }
});

router.get('/kas/export-excel', requireAuth, requireRole('admin', 'bendahara'), async (req, res) => {
  try {
    const scope = req.query.scope === 'month' ? 'month' : 'all';
    const type = ['masuk', 'keluar'].includes(req.query.type) ? req.query.type : 'all';
    const activePeriod = await kasService.getActiveKasPeriod();
    const targetMonth = parseInt(req.query.month, 10) || activePeriod.month;
    const targetYear = parseInt(req.query.year, 10) || activePeriod.year;

    const [transactions, monthlyStatus] = await Promise.all([
      kasService.getTransactionsForExport({
        month: scope === 'month' ? targetMonth : null,
        year: scope === 'month' ? targetYear : null,
        type
      }),
      kasService.getMonthlyStatus(targetMonth, targetYear)
    ]);

    const scopeLabel = scope === 'month'
      ? `${monthlyStatus.monthName} ${targetYear}`
      : 'Semua Transaksi';
    const typeLabel = type === 'masuk'
      ? 'Pemasukan'
      : (type === 'keluar' ? 'Pengeluaran' : 'Semua Tipe');

    const buffer = await excelService.buildKasReportWorkbookBuffer({
      transactions,
      monthlyStatus,
      scopeLabel,
      typeLabel
    });

    const fileSuffix = scope === 'month'
      ? `${String(monthlyStatus.monthName || 'Bulan').replace(/\s+/g, '-')}-${targetYear}`
      : 'Semua';
    const typeSuffix = type === 'all' ? '' : `-${type}`;
    const filename = `Laporan-Kas-IF4-${fileSuffix}${typeSuffix}.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', buffer.length);
    return res.send(buffer);
  } catch (err) {
    console.error('[KAS EXPORT EXCEL ERROR]', err);
    return res.redirect('/kas?error=' + encodeURIComponent('Gagal membuat file Excel: ' + err.message));
  }
});

router.post('/kas/member-adjust', requireAuth, requireRole('admin', 'bendahara'), async (req, res) => {
  const { member_id, action, amount, month, year, semester } = req.body;
  const redirectQuery = `?semester=${encodeURIComponent(semester || 1)}&month=${encodeURIComponent(month || '')}&year=${encodeURIComponent(year || '')}`;

  try {
    const memberId = parseInt(member_id, 10);
    const targetMonth = parseInt(month, 10);
    const targetYear = parseInt(year, 10);
    const nominal = parseInt(amount, 10);

    if (!memberId || !targetMonth || !targetYear || !nominal || nominal <= 0) {
      return res.redirect(`/kas${redirectQuery}&error=${encodeURIComponent('Data mahasiswa, periode, atau nominal tidak valid.')}`);
    }

    const username = req.session.user.username;
    let msg = '';

    if (action === 'sub') {
      const st = await kasService.getMonthlyStatus(targetMonth, targetYear);
      const memberInfo = (st.all || []).find(r => r.id === memberId);
      const currentPaid = Number(memberInfo?.paidThisMonth || 0);
      const newAmount = Math.max(0, currentPaid - nominal);
      const result = await kasService.correctMemberIuran({
        member_id: memberId,
        new_amount: newAmount,
        month: targetMonth,
        year: targetYear,
        created_by: username,
        source: 'web_dashboard'
      });
      msg = `Iuran ${result.member.name} (${result.monthName} ${targetYear}) dikoreksi menjadi ${formatter.formatRupiah(result.newAmount)}.`;
    } else {
      const result = await kasService.recordIuranMonthly({
        member_id: memberId,
        month: targetMonth,
        year: targetYear,
        amount: nominal,
        created_by: username,
        source: 'web_dashboard'
      });
      msg = `Berhasil menambah iuran ${result.member.name} sebesar ${formatter.formatRupiah(nominal)} untuk ${result.monthName} ${targetYear}.`;
    }

    res.redirect(`/kas${redirectQuery}&adjust_msg=${encodeURIComponent(msg)}`);
  } catch (err) {
    res.redirect(`/kas${redirectQuery}&error=${encodeURIComponent(err.message)}`);
  }
});

router.post('/kas/add', requireAuth, requireRole('admin', 'bendahara'), async (req, res) => {
  try {
    const { type, amount, member_id, description } = req.body;
    const nominal = parseFloat(amount);

    if (!nominal || nominal <= 0 || !description) {
      return res.redirect('/kas?error=' + encodeURIComponent('Nominal dan deskripsi transaksi wajib diisi dengan benar.'));
    }

    await kasService.addTransaction({
      type,
      amount: nominal,
      member_id: member_id ? parseInt(member_id, 10) : null,
      description: description.trim(),
      source: 'web_dashboard',
      created_by: req.session.user.username
    });

    res.redirect('/kas');
  } catch (err) {
    res.redirect('/kas?error=' + encodeURIComponent(err.message));
  }
});

router.post('/kas/bulk-add', requireAuth, requireRole('admin', 'bendahara'), async (req, res) => {
  try {
    const { mode, member_ids, default_amount, bulk_text, month, year, send_wa, wa_target } = req.body;
    const activePeriod = await kasService.getActiveKasPeriod();
    const targetMonth = month ? parseInt(month, 10) : activePeriod.month;
    const yr = parseInt(year, 10) || activePeriod.year;
    const username = req.session.user.username;

    let result;
    if (mode === 'text') {
      result = await kasService.recordBulkKasText({
        raw_text: bulk_text,
        month: targetMonth,
        year: yr,
        created_by: username,
        source: 'web_dashboard'
      });
    } else {
      const ids = Array.isArray(member_ids) ? member_ids : (member_ids ? [member_ids] : []);
      if (ids.length === 0) {
        return res.redirect('/kas?error=' + encodeURIComponent('Pilih minimal 1 mahasiswa untuk dicatat kasnya.'));
      }
      result = await kasService.recordBulkKasChecklist({
        member_ids: ids,
        amount: default_amount,
        month: targetMonth,
        year: yr,
        created_by: username,
        source: 'web_dashboard'
      });
    }

    if (result.count === 0) {
      return res.redirect('/kas?error=' + encodeURIComponent('Tidak ada data kas yang berhasil dicatat. Cek format nominal & nama.'));
    }

    // Jika opsi kirim WA dicentang
    if (send_wa === '1' || send_wa === 'on') {
      try {
        const targetGroup = await messageService.getSetting('target_group_jid');
        const testGroup = await messageService.getSetting('test_group_jid');
        const destJid = wa_target === 'test' ? testGroup : (targetGroup || testGroup);

        if (destJid) {
          const saldo = await kasService.getSaldoSummary();
          let waMsg = `💰 *[LAPORAN KAS MASUK - WEB DASHBOARD]*\n`;
          waMsg += `📅 Periode: Bulan ${result.monthName} (${yr})\n\n`;
          waMsg += `✅ *Berhasil dicatat (${result.count} data):*\n`;

          const listToShow = result.successList || [];
          listToShow.forEach((item, idx) => {
            const surplusInfo = item.credit > 0 ? ` _(+${formatter.formatRupiah(item.credit)} ke bulan berikutnya)_` : '';
            waMsg += `${idx + 1}. *${item.name}* (${formatter.formatRupiah(item.amount)})${surplusInfo}\n`;
          });

          if (result.generalList && result.generalList.length > 0) {
            result.generalList.forEach((item) => {
              waMsg += `• *${item.name}* (${formatter.formatRupiah(item.amount)})\n`;
            });
          }

          waMsg += `\n💵 *Total Tambahan:* ${formatter.formatRupiah(result.totalAmount)}\n`;
          waMsg += `💎 *Sisa Saldo Kas Kini:* *${formatter.formatRupiah(saldo.saldo)}*`;

          if (bridgeService.isBridgeMode()) {
            await bridgeService.callRemoteBot('/api/bridge/send', 'POST', {
              targetGroupJid: destJid,
              messageText: waMsg,
              mentionAll: false
            });
          } else {
            await sendGroupNotification(destJid, waMsg, false);
          }
        }
      } catch (waErr) {
        console.warn('[WA NOTIF ERROR]', waErr.message);
      }
    }

    res.redirect(`/kas?bulk_status=success&bulk_count=${result.count}&bulk_total=${result.totalAmount}`);
  } catch (err) {
    res.redirect('/kas?error=' + encodeURIComponent(err.message));
  }
});

// Endpoint data status kas bulanan (JSON)
router.get('/api/kas/monthly-status', requireAuth, requireRole('admin', 'bendahara'), async (req, res) => {
  try {
    const month = req.query.month ? parseInt(req.query.month, 10) : null;
    const year = req.query.year ? parseInt(req.query.year, 10) : null;
    const status = await kasService.getMonthlyStatus(month, year);
    res.json({ success: true, data: status });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// -------------------------------------------------------------
// PENGACAKAN KELOMPOK (SPIN)
// -------------------------------------------------------------
router.get('/spin', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  try {
    const members = await kasService.getMembers(true);
    const history = await spinService.getSpinHistory(15);
    res.render('spin', {
      user: req.session.user,
      members,
      history,
      groupJid: process.env.GROUP_JID || ''
    });
  } catch (err) {
    console.error('[SPIN GET ERROR]', err);
    res.render('spin', {
      user: req.session.user,
      members: [],
      history: [],
      groupJid: process.env.GROUP_JID || '',
      error: err.message
    });
  }
});

router.post('/api/spin/create', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  try {
    const { title, mode, targetValue, members, femaleMembers, separateFemaleGroup } = req.body;
    if (!members || !Array.isArray(members) || members.length < 2) {
      return res.status(400).json({ success: false, message: 'Minimal 2 anggota untuk diacak.' });
    }

    const result = spinService.distributeGroups(members, mode || 'size', targetValue || 5, {
      femaleMembers: Array.isArray(femaleMembers) ? femaleMembers : [],
      separateFemaleGroup: Boolean(separateFemaleGroup)
    });
    const spinId = await spinService.saveSpinResult({
      title: title || 'Acak Kelompok',
      mode: result.mode,
      targetValue: result.targetValue,
      totalMembers: result.totalMembers,
      totalGroups: result.totalGroups,
      groupsData: result.groups,
      createdBy: req.session.user?.username || 'admin'
    });

    const formattedWaText = spinService.formatSpinWhatsAppMessage(title, result.groups, result.totalMembers);

    res.json({
      success: true,
      spinId,
      result,
      formattedWaText
    });
  } catch (err) {
    console.error('[SPIN ERROR]', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/spin/broadcast/:id', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  try {
    const spin = await spinService.getSpinById(req.params.id);
    if (!spin) {
      return res.status(404).json({ success: false, message: 'Data hasil acak tidak ditemukan.' });
    }

    const destJid = process.env.GROUP_JID;
    if (!destJid) {
      return res.status(400).json({ success: false, message: 'GROUP_JID WhatsApp belum dikonfigurasi di file .env.' });
    }

    const waMsg = spinService.formatSpinWhatsAppMessage(spin.title, spin.groups_data, spin.total_members);

    if (bridgeService.isBridgeMode()) {
      await bridgeService.callRemoteBot('/api/bridge/send', 'POST', {
        targetGroupJid: destJid,
        messageText: waMsg,
        mentionAll: false
      });
    } else {
      await sendGroupNotification(destJid, waMsg, false);
    }

    res.json({ success: true, message: 'Hasil pembagian kelompok berhasil dikirim ke grup WhatsApp!' });
  } catch (err) {
    console.error('[SPIN BROADCAST ERROR]', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/spin/delete/:id', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  try {
    await spinService.deleteSpin(req.params.id);
    res.json({ success: true, message: 'Riwayat acak kelompok berhasil dihapus.' });
  } catch (err) {
    console.error('[SPIN DELETE ERROR]', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// -------------------------------------------------------------
// ASISTEN AI (BETA)
// -------------------------------------------------------------
router.get('/ai', requireAuth, async (req, res) => {
  try {
    const userId = req.session.user.id;
    const [conversations, aiConfig, integrations] = await Promise.all([
      aiService.listConversations(userId, 40),
      aiService.getAIConfig(messageService),
      integrationService.getIntegrationStatus(messageService)
    ]);

    let activeData = null;
    if (req.query.chat) {
      const chatId = parseInt(req.query.chat, 10);
      if (chatId) {
        activeData = await aiService.getConversationWithMessages(chatId, userId);
      }
    }

    res.render('ai', {
      user: req.session.user,
      conversations,
      activeConversation: activeData ? activeData.conversation : null,
      activeMessages: activeData ? activeData.messages : [],
      aiConfig,
      integrations
    });
  } catch (err) {
    res.status(500).send('Error loading Asisten AI: ' + err.message);
  }
});

router.get('/integrasi', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const [integrations, aiConfig] = await Promise.all([
      integrationService.getIntegrationStatus(messageService),
      aiService.getAIConfig(messageService)
    ]);
    const gdriveRedirectUri = gdriveService.resolveGdriveRedirectUri(req);
    const allowedTabs = ['lms', 'gdrive', 'gmail', 'ai'];
    const reqTab = String(req.query.tab || '').toLowerCase();
    const activeTab = allowedTabs.includes(reqTab)
      ? reqTab
      : ((req.query.gdrive || req.query.gdrive_error) ? 'gdrive' : 'lms');

    res.render('integrasi', {
      user: req.session.user,
      integrations,
      aiConfig,
      activeTab,
      gdriveRedirectUri,
      gdriveStatus: req.query.gdrive ? String(req.query.gdrive) : '',
      gdriveError: req.query.gdrive_error ? String(req.query.gdrive_error) : ''
    });
  } catch (err) {
    res.status(500).send('Error loading halaman Integrasi: ' + err.message);
  }
});

router.get('/ai/integrasi', requireAuth, requireRole('admin'), (req, res) => {
  const qs = new URLSearchParams(req.query).toString();
  res.redirect('/integrasi' + (qs ? `?${qs}` : ''));
});

router.get('/integrasi/gmail/filter', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const integrations = await integrationService.getIntegrationStatus(messageService);
    res.render('gmail-filter', {
      user: req.session.user,
      integrations
    });
  } catch (err) {
    res.status(500).send('Error loading halaman Filter Gmail: ' + err.message);
  }
});

router.get('/integrasi/gmail/sandbox', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const [integrations, testGroupJid] = await Promise.all([
      integrationService.getIntegrationStatus(messageService),
      messageService.getSetting('test_group_jid', '')
    ]);
    res.render('gmail-sandbox', {
      user: req.session.user,
      integrations,
      testGroupJid,
      todayYmd: toJakartaYmd(new Date())
    });
  } catch (err) {
    res.status(500).send('Error loading halaman Sandbox Gmail: ' + err.message);
  }
});

router.get(['/ai/integrasi/gdrive/auth', '/integrasi/gdrive/auth'], requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const cfg = await gdriveService.getGdriveConfig(messageService);
    if (!cfg.clientId || !cfg.clientSecret) {
      return res.redirect('/integrasi?tab=gdrive&gdrive_error=' + encodeURIComponent('Simpan Client ID dan Client Secret terlebih dahulu sebelum menghubungkan Google Drive.'));
    }
    const state = crypto.randomBytes(16).toString('hex');
    req.session.gdriveOAuthState = state;
    const redirectUri = gdriveService.resolveGdriveRedirectUri(req);
    const authUrl = gdriveService.buildGoogleOAuthUrl({
      clientId: cfg.clientId,
      redirectUri,
      state
    });
    res.redirect(authUrl);
  } catch (err) {
    res.redirect('/integrasi?tab=gdrive&gdrive_error=' + encodeURIComponent(err.message));
  }
});

router.get('/ai/integrasi/gdrive/callback', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    if (req.query.error) {
      throw new Error(`OAuth Google dibatalkan / gagal: ${req.query.error}`);
    }
    const code = String(req.query.code || '').trim();
    if (!code) {
      throw new Error('Kode otorisasi OAuth tidak ditemukan.');
    }
    if (req.session.gdriveOAuthState && req.query.state !== req.session.gdriveOAuthState) {
      throw new Error('State OAuth tidak cocok (sesi kedaluwarsa). Silakan ulangi klik Hubungkan Google Drive.');
    }
    delete req.session.gdriveOAuthState;

    const cfg = await gdriveService.getGdriveConfig(messageService);
    if (!cfg.clientId || !cfg.clientSecret) {
      throw new Error('Client ID atau Client Secret belum tersimpan.');
    }

    const redirectUri = gdriveService.resolveGdriveRedirectUri(req);
    const tokens = await gdriveService.exchangeCodeForTokens({
      code,
      clientId: cfg.clientId,
      clientSecret: cfg.clientSecret,
      redirectUri
    });

    const refreshToken = tokens.refresh_token || cfg.refreshToken;
    if (!refreshToken) {
      throw new Error('Google tidak mengirimkan Refresh Token. Coba cabut akses aplikasi di myaccount.google.com/permissions lalu hubungkan ulang.');
    }

    const account = await gdriveService.fetchDriveAccountInfo(tokens.access_token);
    await Promise.all([
      messageService.setSetting('gdrive_refresh_token_enc', integrationService.encryptSecret(refreshToken)),
      messageService.setSetting('gdrive_account_email', account.email || account.displayName || 'Akun Google')
    ]);
    gdriveService.invalidateGdriveTokenCache();

    res.redirect('/integrasi?tab=gdrive&gdrive=connected');
  } catch (err) {
    console.error('[GDRIVE OAUTH CALLBACK ERROR]', err.message);
    res.redirect('/integrasi?tab=gdrive&gdrive_error=' + encodeURIComponent(err.message));
  }
});

router.get('/api/ai/gdrive/mapping-options', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const refreshLive = req.query.refresh === '1';
    const [cfg, courses] = await Promise.all([
      gdriveService.getGdriveConfig(messageService),
      integrationService.listLmsCoursesForMapping(messageService, { refreshLive })
    ]);

    let driveFolders = [];
    let rootFolderMeta = null;
    let driveWarning = '';

    if (cfg.connected && cfg.rootFolderId) {
      try {
        const accessToken = await gdriveService.getValidAccessToken(messageService);
        [rootFolderMeta, driveFolders] = await Promise.all([
          gdriveService.getDriveFolderMeta(accessToken, cfg.rootFolderId),
          gdriveService.listDriveSubfolders(accessToken, cfg.rootFolderId)
        ]);
      } catch (dErr) {
        driveWarning = dErr.message;
      }
    }

    res.json({
      success: true,
      courses,
      driveFolders,
      rootFolder: rootFolderMeta,
      courseMap: cfg.courseMap,
      warning: driveWarning
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.get('/api/ai/conversations', requireAuth, async (req, res) => {
  try {
    const list = await aiService.listConversations(req.session.user.id, 40);
    res.json({ success: true, conversations: list });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/api/ai/conversations/:id', requireAuth, async (req, res) => {
  try {
    const data = await aiService.getConversationWithMessages(
      parseInt(req.params.id, 10),
      req.session.user.id
    );
    if (!data) {
      return res.status(404).json({ success: false, message: 'Percakapan tidak ditemukan.' });
    }
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.delete('/api/ai/conversations/:id', requireAuth, async (req, res) => {
  try {
    await aiService.deleteConversation(parseInt(req.params.id, 10), req.session.user.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/ai/settings', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { provider, model, keys, customUrl, customModel } = req.body;
    await aiService.saveAIConfig({ provider, model, keys, customUrl, customModel }, messageService);
    const aiConfig = await aiService.getAIConfig(messageService);
    res.json({ success: true, aiConfig });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/ai/chat', requireAuth, async (req, res) => {
  try {
    const userId = req.session.user.id;
    const { conversation_id, message, provider, model, attachment } = req.body;
    const msgText = (message || '').trim();

    if (!msgText && (!attachment || !attachment.base64)) {
      return res.status(400).json({ success: false, message: 'Pesan atau lampiran wajib diisi.' });
    }

    const aiConfig = await aiService.getAIConfig(messageService);
    const isAdminUser = userService.normalizeRole(req.session?.user?.role) === 'admin';
    const chosenProvider = (isAdminUser && provider && aiService.AI_PROVIDERS[provider]) ? provider : aiConfig.provider;
    const chosenModel = (isAdminUser && model && String(model).trim())
      ? String(model).trim()
      : (chosenProvider === aiConfig.provider ? aiConfig.model : aiService.AI_PROVIDERS[chosenProvider].defaultModel);

    // Hanya Admin yang boleh mengubah preferensi provider & model global server
    if (isAdminUser) {
      await aiService.saveAIConfig({ provider: chosenProvider, model: chosenModel }, messageService);
    }

    const apiKey = await aiService.getProviderApiKey(chosenProvider, messageService);

    let conv = null;
    let history = [];
    if (conversation_id) {
      const existing = await aiService.getConversationWithMessages(parseInt(conversation_id, 10), userId);
      if (existing) {
        conv = existing.conversation;
        history = existing.messages;
      }
    }

    if (!conv) {
      const rawTitle = msgText || (attachment && attachment.name ? `Lampiran: ${attachment.name}` : 'Percakapan baru');
      const title = rawTitle.replace(/\s+/g, ' ').slice(0, 60);
      conv = await aiService.createConversation({
        userId,
        title,
        subtitle: attachment && attachment.name ? attachment.name : 'Obrolan AI',
        provider: chosenProvider,
        model: chosenModel
      });
    } else {
      await aiService.updateConversationMeta(conv.id, {
        provider: chosenProvider,
        model: chosenModel
      });
    }

    const userDisplayContent = msgText || `[Mengunggah ${attachment?.name || 'lampiran'}]`;
    const savedUserMsg = await aiService.addMessage({
      conversationId: conv.id,
      role: 'user',
      content: userDisplayContent,
      attachmentName: attachment?.name || null,
      attachmentMime: attachment?.mimeType || null
    });

    const systemPrompt = await aiService.buildClassSystemContext({
      kasService,
      jadwalService,
      formatter,
      messageService,
      integrationService
    });

    const rawReply = await aiService.chatWithProvider({
      provider: chosenProvider,
      model: chosenModel,
      apiKey,
      customUrl: aiConfig.customUrl,
      systemPrompt,
      history,
      userMessage: msgText,
      attachment: attachment || null
    });

    const { cleanText, exams } = aiService.extractExamsFromResponse(rawReply);

    const savedAssistantMsg = await aiService.addMessage({
      conversationId: conv.id,
      role: 'assistant',
      content: cleanText || rawReply,
      extractedExams: exams
    });

    if (exams.length > 0) {
      await aiService.updateConversationMeta(conv.id, {
        subtitle: `${exams.length} jadwal ujian diekstrak`
      });
    }

    const conversations = await aiService.listConversations(userId, 40);

    res.json({
      success: true,
      conversation: conv,
      userMessage: savedUserMsg,
      assistantMessage: savedAssistantMsg,
      conversations
    });
  } catch (err) {
    console.error('[AI CHAT ERROR]', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/ai/save-exams', requireAuth, requireRole('admin', 'sekretaris'), async (req, res) => {
  try {
    const { exams } = req.body;
    if (!Array.isArray(exams) || exams.length === 0) {
      return res.status(400).json({ success: false, message: 'Tidak ada data jadwal ujian untuk disimpan.' });
    }

    let savedCount = 0;
    for (const ex of exams) {
      if (!ex || !ex.course_name || !ex.exam_date) continue;
      const st = String(ex.start_time || '08:00').slice(0, 5);
      const et = String(ex.end_time || '10:00').slice(0, 5);
      await jadwalService.addExamSchedule({
        exam_type: String(ex.exam_type || 'uts').toLowerCase() === 'uas' ? 'uas' : 'uts',
        course_name: String(ex.course_name).trim(),
        exam_date: String(ex.exam_date).slice(0, 10),
        start_time: st.length === 5 ? `${st}:00` : st,
        end_time: et.length === 5 ? `${et}:00` : et,
        room: String(ex.room || 'Sesuai info').trim(),
        exam_format: String(ex.exam_format || 'Tatap Muka').trim(),
        notes: String(ex.notes || '').trim()
      });
      savedCount++;
    }

    res.json({
      success: true,
      count: savedCount,
      message: `${savedCount} jadwal ujian berhasil disimpan ke Jadwal Ujian!`
    });
  } catch (err) {
    console.error('[AI SAVE EXAMS ERROR]', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/ai/integrations', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const {
      action,
      lmsBaseUrl,
      lmsUsername,
      lmsPassword,
      lmsSessionCookie,
      lmsIcsUrl,
      lmsMaxFileMb,
      lmsMonitorEnabled,
      gmailUser,
      gmailAppPassword,
      gmailKeywords,
      gmailExcludeKeywords,
      gdriveEnabled,
      gdriveClientId,
      gdriveClientSecret,
      gdriveRootFolderId,
      gdriveMaxFileMb,
      gdriveCourseMap
    } = req.body;

    if (action === 'disconnect_lms') {
      await Promise.all([
        messageService.setSetting('lms_token', ''),
        messageService.setSetting('lms_user_id', ''),
        messageService.setSetting('lms_full_name', ''),
        messageService.setSetting('lms_ics_url', ''),
        messageService.setSetting('lms_session_cookie', ''),
        messageService.setSetting('lms_web_username_enc', ''),
        messageService.setSetting('lms_web_password_enc', '')
      ]);
    } else if (action === 'disconnect_gmail') {
      await Promise.all([
        messageService.setSetting('gmail_user', ''),
        messageService.setSetting('gmail_app_password', '')
      ]);
      integrationService.stopGmailIdleWatcher();
    } else if (action === 'disconnect_gdrive') {
      await gdriveService.disconnectGdrive(messageService);
    } else {
      const baseUrl = (lmsBaseUrl && String(lmsBaseUrl).trim().replace(/\/+$/, ''))
        || await messageService.getSetting('lms_base_url', 'https://lms.unikom.ac.id');

      if (lmsBaseUrl !== undefined && String(lmsBaseUrl).trim()) {
        await messageService.setSetting('lms_base_url', baseUrl);
      }
      if (lmsIcsUrl !== undefined) {
        await messageService.setSetting('lms_ics_url', String(lmsIcsUrl).trim());
      }
      if (lmsMaxFileMb !== undefined) {
        const mb = Math.max(1, Math.min(100, parseInt(lmsMaxFileMb, 10) || 25));
        await messageService.setSetting('lms_max_file_mb', String(mb));
      }
      if (lmsMonitorEnabled !== undefined) {
        await messageService.setSetting('lms_monitor_enabled', lmsMonitorEnabled ? '1' : '0');
      }

      if (lmsUsername && lmsPassword) {
        const loginData = await integrationService.loginMoodleWebSession({
          baseUrl,
          username: String(lmsUsername).trim(),
          password: String(lmsPassword)
        });
        await Promise.all([
          messageService.setSetting('lms_base_url', loginData.baseUrl),
          messageService.setSetting('lms_session_cookie', loginData.cookie),
          messageService.setSetting('lms_full_name', loginData.fullName),
          messageService.setSetting('lms_web_username_enc', integrationService.encryptSecret(String(lmsUsername).trim())),
          messageService.setSetting('lms_web_password_enc', integrationService.encryptSecret(String(lmsPassword)))
        ]);
      } else if (lmsSessionCookie && String(lmsSessionCookie).trim()) {
        let rawCookie = String(lmsSessionCookie).trim();
        if (!rawCookie.includes('=')) {
          rawCookie = `MoodleSession=${rawCookie}`;
        }
        const verified = await integrationService.verifyCookieMoodleSession({ baseUrl, cookie: rawCookie });
        await Promise.all([
          messageService.setSetting('lms_base_url', verified.baseUrl),
          messageService.setSetting('lms_session_cookie', verified.cookie),
          verified.fullName ? messageService.setSetting('lms_full_name', verified.fullName) : Promise.resolve()
        ]);
      }

      if (gmailUser !== undefined) {
        await messageService.setSetting('gmail_user', String(gmailUser).trim());
      }
      if (gmailAppPassword && String(gmailAppPassword).trim()) {
        await messageService.setSetting('gmail_app_password', String(gmailAppPassword).replace(/\s+/g, ''));
      }
      if (gmailKeywords !== undefined) {
        await messageService.setSetting('gmail_filter_keywords', integrationService.serializeKeywordList(gmailKeywords));
      }
      if (gmailExcludeKeywords !== undefined) {
        await messageService.setSetting('gmail_exclude_keywords', integrationService.serializeKeywordList(gmailExcludeKeywords));
      }
      if (gmailUser !== undefined || (gmailAppPassword && String(gmailAppPassword).trim())) {
        integrationService.restartGmailIdleWatcher(messageService).catch(() => {});
      }

      if (
        gdriveEnabled !== undefined ||
        gdriveClientId !== undefined ||
        gdriveClientSecret !== undefined ||
        gdriveRootFolderId !== undefined ||
        gdriveMaxFileMb !== undefined ||
        gdriveCourseMap !== undefined
      ) {
        await gdriveService.saveGdriveSettings(messageService, {
          enabled: gdriveEnabled,
          clientId: gdriveClientId,
          clientSecret: gdriveClientSecret,
          rootFolderId: gdriveRootFolderId,
          maxFileMb: gdriveMaxFileMb,
          courseMap: gdriveCourseMap
        });
      }
    }

    const integrations = await integrationService.getIntegrationStatus(messageService);
    res.json({ success: true, integrations });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.post('/api/ai/integrations/gmail-filter', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { filterKeywords, excludeKeywords } = req.body || {};
    await Promise.all([
      messageService.setSetting('gmail_filter_keywords', integrationService.serializeKeywordList(filterKeywords || [])),
      messageService.setSetting('gmail_exclude_keywords', integrationService.serializeKeywordList(excludeKeywords || []))
    ]);
    const integrations = await integrationService.getIntegrationStatus(messageService);
    res.json({
      success: true,
      keywordsList: integrations.gmail.keywordsList,
      excludeKeywordsList: integrations.gmail.excludeKeywordsList
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.post('/api/ai/integrations/gmail-filter/test', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { filterKeywords, excludeKeywords, saveFirst } = req.body || {};
    if (saveFirst) {
      await Promise.all([
        messageService.setSetting('gmail_filter_keywords', integrationService.serializeKeywordList(filterKeywords || [])),
        messageService.setSetting('gmail_exclude_keywords', integrationService.serializeKeywordList(excludeKeywords || []))
      ]);
    }
    const diag = await integrationService.diagnoseGmailFilter(messageService, {
      limit: 12,
      filterKeywords,
      excludeKeywords
    });
    res.json({ success: true, ...diag });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.post('/api/ai/integrations/gmail-sandbox', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { from, subject, date, body, referenceDateStr } = req.body || {};
    const sim = await emailScheduleService.simulateEmailScheduleChange(messageService, {
      from,
      subject,
      date,
      body,
      referenceDateStr
    });
    res.json({ success: true, simulation: sim });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.post('/api/ai/integrations/gmail-sandbox/send-test', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const testGroupJid = String(await messageService.getSetting('test_group_jid', '')).trim();
    if (!testGroupJid) {
      return res.status(400).json({ success: false, message: 'Grup Testing (test_group_jid) belum disetel.' });
    }
    const { messageText } = req.body || {};
    if (!messageText || !String(messageText).trim()) {
      return res.status(400).json({ success: false, message: 'Teks preview kosong.' });
    }

    const payloadText = `🧪 *[SIMULASI SANDBOX EMAIL → JADWAL]*\n\n${String(messageText).trim()}`;
    if (bridgeService.isBridgeMode()) {
      await bridgeService.callRemoteBot('/api/bridge/send', 'POST', {
        targetGroupJid: testGroupJid,
        messageText: payloadText,
        mentionAll: false
      });
    } else {
      await sendGroupNotification(testGroupJid, payloadText, false);
    }

    res.json({ success: true, testGroupJid, message: `Preview simulasi dikirim ke Grup Testing (${testGroupJid}).` });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.post('/api/ai/integrations/test', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { target } = req.body;
    if (target === 'lms') {
      const hasWeb = Boolean(
        (await messageService.getSetting('lms_session_cookie', '')) ||
        (await messageService.getSetting('lms_web_username_enc', ''))
      );
      if (hasWeb) {
        const scan = await integrationService.scanLmsMaterials(messageService);
        const msg = scan.baselineInitialized
          ? `Terhubung (${scan.fullName || 'Mahasiswa'}). Baseline awal tercatat: ${scan.totalItems} materi/tugas dari ${scan.coursesCount} matkul (tidak dikirim ke grup).`
          : `Terhubung (${scan.fullName || 'Mahasiswa'}). Memantau ${scan.coursesCount} matkul (${scan.totalItems} total item, ${scan.newItems.length} item baru).`;
        return res.json({
          success: true,
          count: scan.totalItems,
          source: 'web_session',
          preview: scan.newItems.slice(0, 5).map(it => ({ title: it.title, course: it.courseName })),
          message: msg
        });
      }

      const result = await integrationService.fetchUpcomingLmsEvents(messageService);
      if (!result.connected) {
        return res.status(400).json({ success: false, message: 'LMS UNIKOM belum terhubung.' });
      }
      return res.json({
        success: true,
        count: result.events.length,
        source: result.source,
        preview: result.events.slice(0, 5),
        message: `LMS terhubung (${result.source}). Ditemukan ${result.events.length} tugas/agenda terdekat.`
      });
    }

    if (target === 'gmail') {
      const result = await integrationService.fetchRecentGmail(messageService, { limit: 5 });
      if (!result.connected) {
        return res.status(400).json({ success: false, message: 'Gmail belum terhubung.' });
      }
      return res.json({
        success: true,
        count: result.emails.length,
        preview: result.emails,
        message: `Gmail (${result.user}) terhubung. Ditemukan ${result.emails.length} email terbaru sesuai filter.`
      });
    }

    if (target === 'gdrive') {
      const cfg = await gdriveService.getGdriveConfig(messageService);
      if (!cfg.connected) {
        return res.status(400).json({ success: false, message: 'Google Drive belum dihubungkan via OAuth.' });
      }
      const accessToken = await gdriveService.getValidAccessToken(messageService);
      const [account, rootMeta, subfolders] = await Promise.all([
        gdriveService.fetchDriveAccountInfo(accessToken),
        gdriveService.getDriveFolderMeta(accessToken, cfg.rootFolderId),
        gdriveService.listDriveSubfolders(accessToken, cfg.rootFolderId)
      ]);
      const canEdit = rootMeta.capabilities?.canAddChildren !== false;
      const permNote = canEdit ? 'Akses Editor aktif' : 'PERINGATAN: Akun ini hanya Viewer (belum Editor)';
      return res.json({
        success: true,
        count: subfolders.length,
        canEdit,
        preview: subfolders.slice(0, 10).map(f => ({ name: f.name, id: f.id })),
        message: `Google Drive (${account.email || account.displayName}) terhubung ke folder "${rootMeta.name}". ${permNote}. Ditemukan ${subfolders.length} subfolder matkul.`
      });
    }

    res.status(400).json({ success: false, message: 'Target tes tidak dikenal.' });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.post('/api/ai/gdrive/test-upload', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const testGroupJid = String(await messageService.getSetting('test_group_jid', '')).trim();
    if (!testGroupJid) {
      return res.status(400).json({
        success: false,
        message: 'Grup Tes (test_group_jid) belum diatur. Silakan isi ID Grup Tes di menu Pengaturan / Dashboard terlebih dahulu.'
      });
    }

    if (!isSocketOpen()) {
      return res.status(400).json({
        success: false,
        message: 'Bot WhatsApp sedang tidak terhubung.'
      });
    }

    const cfg = await gdriveService.getGdriveConfig(messageService);
    if (!cfg.connected) {
      return res.status(400).json({ success: false, message: 'Google Drive belum dihubungkan via OAuth.' });
    }

    const mappedCourseIds = Object.keys(cfg.courseMap || {}).filter(cid => {
      const entry = cfg.courseMap[cid];
      return Boolean(gdriveService.extractDriveFolderId(typeof entry === 'string' ? entry : entry?.folderId));
    });
    if (mappedCourseIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Belum ada mata kuliah LMS yang di-mapping ke folder Google Drive. Simpan mapping matkul terlebih dahulu.'
      });
    }

    const placeholders = mappedCourseIds.map(() => '?').join(', ');
    const rows = await query(
      `SELECT course_id, course_name, module_id, item_key, item_type, title, url, section_name
       FROM lms_seen_items
       WHERE course_id IN (${placeholders})
         AND item_type IN ('resource', 'folder_file', 'assign')
         AND url IS NOT NULL AND url != ''
       ORDER BY id DESC
       LIMIT 15`,
      mappedCourseIds
    );

    if (!rows || rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Belum ada item file materi/tugas di database untuk matkul yang sudah di-mapping.'
      });
    }

    const session = await integrationService.ensureValidMoodleSession(messageService);
    const maxWaMb = Number(await messageService.getSetting('lms_max_file_mb', '25')) || 25;
    const maxWaBytes = maxWaMb * 1024 * 1024;
    const maxDriveBytes = cfg.maxFileMb * 1024 * 1024;

    let pickedItem = null;
    let dl = null;
    for (const row of rows) {
      const candidate = {
        courseId: String(row.course_id),
        courseName: String(row.course_name || ''),
        moduleId: row.module_id ? String(row.module_id) : '',
        itemKey: String(row.item_key || ''),
        itemType: String(row.item_type || 'resource'),
        title: String(row.title || 'Materi'),
        url: String(row.url || ''),
        sectionName: String(row.section_name || 'Umum')
      };
      try {
        const resDl = await integrationService.downloadMoodleFile(candidate.url, session.cookie, Math.max(maxWaBytes, maxDriveBytes));
        if (!resDl.tooLarge && !resDl.isHtmlPage && resDl.buffer) {
          pickedItem = candidate;
          dl = resDl;
          break;
        }
      } catch (_) {}
    }

    if (!pickedItem || !dl) {
      return res.status(400).json({
        success: false,
        message: 'Tidak ditemukan file yang bisa diunduh dari 15 item terbaru matkul yang di-mapping (mungkin berupa halaman HTML tanpa lampiran).'
      });
    }

    const upRes = await gdriveService.uploadLmsMaterialToDrive(messageService, {
      item: pickedItem,
      fileName: dl.fileName,
      mimetype: dl.mimetype,
      buffer: dl.buffer
    });

    if (!upRes.uploaded || !(upRes.folderUrl || upRes.webViewLink)) {
      return res.status(400).json({
        success: false,
        message: `Upload Google Drive gagal (${upRes.reason || 'unknown'}).`
      });
    }

    const driveTargetUrl = upRes.folderUrl || upRes.webViewLink;

    if (dl.sizeBytes <= maxWaBytes) {
      const caption = gdriveService.buildLmsWhatsappMessage({
        item: pickedItem,
        fileName: dl.fileName,
        driveUrl: driveTargetUrl,
        lmsUrl: dl.finalUrl || pickedItem.url,
        includeAiReplyHint: true,
        isTest: true
      });
      await sendGroupDocument(testGroupJid, dl.buffer, {
        fileName: dl.fileName,
        mimetype: dl.mimetype,
        caption
      });
    } else {
      const msgLarge = gdriveService.buildLmsWhatsappMessage({
        item: pickedItem,
        fileName: dl.fileName,
        driveUrl: driveTargetUrl,
        lmsUrl: dl.finalUrl || pickedItem.url,
        sizeBytes: dl.sizeBytes,
        maxWaMb,
        tooLargeForWa: true,
        isTest: true
      });
      await sendGroupNotification(testGroupJid, msgLarge, false);
    }

    res.json({
      success: true,
      fileName: dl.fileName,
      courseName: pickedItem.courseName,
      sectionName: pickedItem.sectionName,
      folderPath: upRes.folderPath,
      driveUrl: driveTargetUrl,
      testGroupJid,
      message: `Uji coba berhasil! File "${dl.fileName}" (${pickedItem.courseName} / ${pickedItem.sectionName}) di-upload ke Drive (${upRes.folderPath}) dan dikirim ke Grup Tes (${testGroupJid}).`
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// -------------------------------------------------------------
// KELOLA PENERIMA PESAN WHATSAPP (/pesan)
// -------------------------------------------------------------
router.get('/pesan', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const [recipients, targetGroupJid, testGroupJid] = await Promise.all([
      recipientService.listRecipients(),
      messageService.getSetting('target_group_jid', ''),
      messageService.getSetting('test_group_jid', '')
    ]);
    res.render('pesan', {
      user: req.session.user,
      recipients,
      targetGroupJid,
      testGroupJid
    });
  } catch (err) {
    res.status(500).send('Error loading halaman Kelola Pesan: ' + err.message);
  }
});

router.get('/api/pesan', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const recipients = await recipientService.listRecipients();
    res.json({ success: true, recipients });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/api/pesan/groups', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    let groups = [];
    if (bridgeService.isBridgeMode()) {
      const remote = await bridgeService.callRemoteBot('/api/bridge/groups');
      groups = remote?.groups || [];
    } else {
      groups = await getJoinedGroups();
    }
    res.json({ success: true, groups });
  } catch (err) {
    res.json({ success: true, groups: [], warning: err.message });
  }
});

router.post('/api/pesan', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { name, target, type, allow_ai, allow_gmail, allow_lms, allow_bot } = req.body;
    const id = await recipientService.createRecipient({
      name,
      target,
      type,
      allow_ai: Boolean(allow_ai),
      allow_gmail: Boolean(allow_gmail),
      allow_lms: Boolean(allow_lms),
      allow_bot: Boolean(allow_bot)
    });
    const recipients = await recipientService.listRecipients();
    res.json({ success: true, id, recipients });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.patch('/api/pesan/:id', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, message: 'ID tidak valid.' });
    await recipientService.updateRecipient(id, req.body || {});
    const recipients = await recipientService.listRecipients();
    res.json({ success: true, recipients });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.delete('/api/pesan/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, message: 'ID tidak valid.' });
    await recipientService.deleteRecipient(id);
    const recipients = await recipientService.listRecipients();
    res.json({ success: true, recipients });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.post('/api/pesan/:id/test', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const recipients = await recipientService.listRecipients();
    const rec = recipients.find(r => r.id === id);
    if (!rec) return res.status(404).json({ success: false, message: 'Penerima tidak ditemukan.' });

    const text =
      `🧪 *TES PESAN WHATSAPP — CHIKA BOT*\n\n` +
      `Halo *${rec.name}*,\n` +
      `Pesan ini adalah uji coba pengiriman dari menu *Kelola Pesan*.\n` +
      `Izin aktif: ${[
        rec.allow_ai ? 'AI' : null,
        rec.allow_gmail ? 'GMAIL' : null,
        rec.allow_lms ? 'LMS' : null,
        rec.allow_bot ? 'BOT' : null
      ].filter(Boolean).join(', ') || 'Belum ada izin dicentang'}.`;

    if (bridgeService.isBridgeMode()) {
      await bridgeService.callRemoteBot('/api/bridge/send-dm', 'POST', {
        target: rec.target,
        messageText: text
      });
    } else {
      await sendPrivateMessage(rec.target, text);
    }

    res.json({ success: true, message: `Pesan tes berhasil dikirim ke ${rec.name} (${rec.displayTarget}).` });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// -------------------------------------------------------------
// KELOLA AKUN & MULTI-ROLE (KHUSUS ADMIN) + GANTI PASSWORD SENDIRI
// -------------------------------------------------------------
router.get('/users', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const users = await userService.listUsers();
    res.render('users', {
      user: req.session.user,
      users,
      successMsg: req.query.success || null,
      errorMsg: req.query.error || null
    });
  } catch (err) {
    res.status(500).send('Error: ' + err.message);
  }
});

router.post('/users/add', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { username, full_name, role, password } = req.body;
    await userService.createUser({ username, full_name, role, password });
    res.redirect('/users?success=' + encodeURIComponent(`Akun "${username}" berhasil ditambahkan!`));
  } catch (err) {
    res.redirect('/users?error=' + encodeURIComponent(err.message));
  }
});

router.post('/users/edit/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { full_name, role, new_password } = req.body;
    const updated = await userService.updateUser(req.params.id, { full_name, role, new_password }, req.session.user.id);
    if (Number(req.params.id) === Number(req.session.user.id) && updated) {
      req.session.user.fullName = updated.full_name;
      req.session.user.role = userService.normalizeRole(updated.role);
    }
    res.redirect('/users?success=' + encodeURIComponent('Data akun berhasil diperbarui!'));
  } catch (err) {
    res.redirect('/users?error=' + encodeURIComponent(err.message));
  }
});

router.post('/users/delete/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    await userService.deleteUser(req.params.id, req.session.user.id);
    res.redirect('/users?success=' + encodeURIComponent('Akun berhasil dihapus!'));
  } catch (err) {
    res.redirect('/users?error=' + encodeURIComponent(err.message));
  }
});

router.post('/account/password', requireAuth, async (req, res) => {
  try {
    const { current_password, new_password, confirm_password } = req.body;
    await userService.changeOwnPassword(req.session.user.id, {
      current_password,
      new_password,
      confirm_password
    });
    res.json({ success: true, message: 'Password berhasil diperbarui!' });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// -------------------------------------------------------------
// PANDUAN PENGGUNAAN (GUIDE)
// -------------------------------------------------------------
router.get('/guide', requireAuth, (req, res) => {
  res.render('guide', {
    user: req.session.user
  });
});

export default router;
