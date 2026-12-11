import { query } from '../../config/database.js';
import { encryptSecret, decryptSecret } from './integrationService.js';

export const DEFAULT_GDRIVE_ROOT_FOLDER_ID = '1E1HGfMeJw460tEQyY01cPgGzQD5mrYja';
export const CHIKA_CLASS_DRIVE_URL = 'https://drive.google.com/drive/folders/1E1HGfMeJw460tEQyY01cPgGzQD5mrYja';
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';

// Cache access_token di memori agar tidak menukar refresh_token berulang kali dalam 1 siklus cron
let cachedAccessToken = '';
let cachedAccessTokenExpiresAt = 0;

export function invalidateGdriveTokenCache() {
  cachedAccessToken = '';
  cachedAccessTokenExpiresAt = 0;
}

/**
 * Ekstrak Folder ID dari URL Google Drive atau string ID langsung.
 */
export function extractDriveFolderId(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';

  const folderMatch = raw.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (folderMatch) return folderMatch[1];

  const idParamMatch = raw.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (idParamMatch) return idParamMatch[1];

  if (/^[a-zA-Z0-9_-]{10,}$/.test(raw)) return raw;
  return '';
}

function escapeDriveQueryValue(val) {
  return String(val || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function sanitizeFolderName(name, fallback = 'Umum') {
  const cleaned = String(name || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || fallback).slice(0, 150);
}

/**
 * Tentukan nama folder kategori di dalam folder matkul: 'TUGAS' untuk assign, 'PPT' untuk materi.
 */
export function resolveDriveCategoryFolder(itemType) {
  return String(itemType || '').toLowerCase() === 'assign' ? 'TUGAS' : 'PPT';
}

/**
 * Normalisasi nama folder pertemuan menjadi "Pertemuan <angka/label>".
 */
export function resolvePertemuanFolderName(sectionName = '', title = '', fileName = '') {
  const candidates = [sectionName, title, fileName].map(v => String(v || '').trim()).filter(Boolean);

  for (const text of candidates) {
    const m = text.match(/\b(?:pertemuan|pert\.?|pekan|minggu|week|topic|topik|session|sesi|modul|bab)\s*(?:ke[-:\s]*)?0*(\d{1,2})\b/i);
    if (m) {
      return `Pertemuan ${Number(m[1])}`;
    }
  }

  for (const text of [title, fileName].map(v => String(v || '').trim()).filter(Boolean)) {
    const pMatch = text.match(/^\s*p0*(\d{1,2})(?:[\s_.-]|$)/i);
    if (pMatch) {
      return `Pertemuan ${Number(pMatch[1])}`;
    }
  }

  const cleanSec = sanitizeFolderName(sectionName, '');
  if (cleanSec) {
    if (/^0*(\d{1,2})$/.test(cleanSec)) {
      return `Pertemuan ${Number(cleanSec)}`;
    }
    const isGeneric = /^(umum|general|announcements?|pengumuman|topik|topics?)$/i.test(cleanSec);
    if (!isGeneric) {
      return /^pertemuan\b/i.test(cleanSec)
        ? cleanSec.replace(/^pertemuan\b/i, 'Pertemuan')
        : sanitizeFolderName(`Pertemuan ${cleanSec}`, 'Pertemuan Umum');
    }
  }

  return 'Pertemuan Umum';
}

/**
 * Bangun Redirect URI OAuth 2.0 secara dinamis (mendukung reverse proxy HTTPS & override .env).
 */
export function resolveGdriveRedirectUri(req) {
  if (process.env.GDRIVE_REDIRECT_URI && String(process.env.GDRIVE_REDIRECT_URI).trim()) {
    return String(process.env.GDRIVE_REDIRECT_URI).trim();
  }
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || 'localhost:3000').split(',')[0].trim();
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const proto = forwardedProto || (isLocal ? req.protocol || 'http' : 'https');
  return `${proto}://${host}/ai/integrasi/gdrive/callback`;
}

export async function getGdriveConfig(messageService) {
  const [
    enabledRaw,
    clientIdDb,
    clientSecretEnc,
    refreshTokenEnc,
    accountEmail,
    rootFolderRaw,
    courseMapRaw,
    maxFileMbRaw
  ] = await Promise.all([
    messageService.getSetting('gdrive_enabled', '1'),
    messageService.getSetting('gdrive_client_id', ''),
    messageService.getSetting('gdrive_client_secret_enc', ''),
    messageService.getSetting('gdrive_refresh_token_enc', ''),
    messageService.getSetting('gdrive_account_email', ''),
    messageService.getSetting('gdrive_root_folder_id', DEFAULT_GDRIVE_ROOT_FOLDER_ID),
    messageService.getSetting('gdrive_course_map_json', '{}'),
    messageService.getSetting('gdrive_max_file_mb', '100')
  ]);

  const clientId = (clientIdDb || process.env.GDRIVE_CLIENT_ID || '').trim();
  const clientSecret = (decryptSecret(clientSecretEnc) || process.env.GDRIVE_CLIENT_SECRET || '').trim();
  const refreshToken = (decryptSecret(refreshTokenEnc) || process.env.GDRIVE_REFRESH_TOKEN || '').trim();
  const rootFolderId = extractDriveFolderId(rootFolderRaw) || DEFAULT_GDRIVE_ROOT_FOLDER_ID;

  let courseMap = {};
  try {
    const parsed = JSON.parse(courseMapRaw || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      courseMap = parsed;
    }
  } catch (_) {}

  return {
    enabled: enabledRaw !== '0',
    clientId,
    clientSecret,
    refreshToken,
    hasClientCredentials: Boolean(clientId && clientSecret),
    connected: Boolean(clientId && clientSecret && refreshToken),
    accountEmail: accountEmail || '',
    rootFolderId,
    courseMap,
    maxFileMb: Math.max(5, Math.min(250, Number(maxFileMbRaw) || 100))
  };
}

export async function getGdriveStatusForUi(messageService) {
  const cfg = await getGdriveConfig(messageService);
  let knownCourses = [];
  try {
    const rows = await query(
      `SELECT course_id, MAX(course_name) AS course_name, COUNT(*) AS item_count
       FROM lms_seen_items
       WHERE course_id IS NOT NULL AND course_id != ''
       GROUP BY course_id
       ORDER BY course_name ASC`
    );
    knownCourses = (rows || []).map(r => ({
      courseId: String(r.course_id),
      courseName: String(r.course_name || `Course ${r.course_id}`),
      itemCount: Number(r.item_count || 0)
    }));
  } catch (_) {}

  return {
    enabled: cfg.enabled,
    connected: cfg.connected,
    hasClientCredentials: cfg.hasClientCredentials,
    clientId: cfg.clientId,
    accountEmail: cfg.accountEmail,
    rootFolderId: cfg.rootFolderId,
    maxFileMb: cfg.maxFileMb,
    courseMap: cfg.courseMap,
    mappedCount: Object.values(cfg.courseMap).filter(v => v && extractDriveFolderId(v.folderId || v)).length,
    knownCourses
  };
}

export function buildGoogleOAuthUrl({ clientId, redirectUri, state }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: DRIVE_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state: state || ''
  });
  return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

export async function exchangeCodeForTokens({ code, clientId, clientSecret, redirectUri }) {
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code'
  });

  const resp = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(20000)
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.error) {
    throw new Error(data.error_description || data.error || `HTTP ${resp.status} saat menukar kode OAuth Google.`);
  }
  return data;
}

export async function getValidAccessToken(messageService) {
  if (cachedAccessToken && Date.now() < cachedAccessTokenExpiresAt - 60000) {
    return cachedAccessToken;
  }

  const cfg = await getGdriveConfig(messageService);
  if (!cfg.clientId || !cfg.clientSecret || !cfg.refreshToken) {
    throw new Error('Google Drive belum terhubung (Client ID / Secret / Refresh Token belum lengkap).');
  }

  const body = new URLSearchParams({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    refresh_token: cfg.refreshToken,
    grant_type: 'refresh_token'
  });

  const resp = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(20000)
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    invalidateGdriveTokenCache();
    throw new Error(data.error_description || data.error || `Gagal memperbarui token Google Drive (HTTP ${resp.status}).`);
  }

  cachedAccessToken = data.access_token;
  cachedAccessTokenExpiresAt = Date.now() + (Number(data.expires_in) || 3500) * 1000;
  return cachedAccessToken;
}

export async function fetchDriveAccountInfo(accessToken) {
  const resp = await fetch(`${DRIVE_API_BASE}/about?fields=user(displayName,emailAddress)`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15000)
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error?.message || `Gagal membaca profil Google Drive (HTTP ${resp.status}).`);
  }
  return {
    email: data.user?.emailAddress || '',
    displayName: data.user?.displayName || ''
  };
}

export async function getDriveFolderMeta(accessToken, folderId) {
  const cleanId = extractDriveFolderId(folderId);
  if (!cleanId) throw new Error('Folder ID Google Drive tidak valid.');

  const params = new URLSearchParams({
    fields: 'id,name,mimeType,webViewLink,capabilities(canAddChildren)',
    supportsAllDrives: 'true'
  });
  const resp = await fetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(cleanId)}?${params.toString()}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15000)
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error?.message || `Folder Drive '${cleanId}' tidak ditemukan / tidak ada akses (HTTP ${resp.status}).`);
  }
  return data;
}

export async function listDriveSubfolders(accessToken, parentFolderId) {
  const cleanParent = extractDriveFolderId(parentFolderId);
  if (!cleanParent) throw new Error('Root Folder ID Google Drive tidak valid.');

  const q = `'${escapeDriveQueryValue(cleanParent)}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const params = new URLSearchParams({
    q,
    fields: 'files(id,name,webViewLink)',
    orderBy: 'name',
    pageSize: '100',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true'
  });

  const resp = await fetch(`${DRIVE_API_BASE}/files?${params.toString()}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(20000)
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error?.message || `Gagal memuat daftar subfolder Drive (HTTP ${resp.status}).`);
  }
  return Array.isArray(data.files) ? data.files : [];
}

async function createDriveSubfolder(accessToken, parentFolderId, folderName) {
  const params = new URLSearchParams({
    fields: 'id,name,webViewLink',
    supportsAllDrives: 'true'
  });

  const resp = await fetch(`${DRIVE_API_BASE}/files?${params.toString()}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8'
    },
    body: JSON.stringify({
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentFolderId]
    }),
    signal: AbortSignal.timeout(20000)
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.id) {
    throw new Error(data.error?.message || `Gagal membuat folder '${folderName}' di Drive (HTTP ${resp.status}).`);
  }
  return data;
}

async function findOrCreateSubfolder(accessToken, parentFolderId, rawFolderName) {
  const targetName = sanitizeFolderName(rawFolderName, 'Umum');
  const existing = await listDriveSubfolders(accessToken, parentFolderId);
  const found = existing.find(f => String(f.name || '').trim().toLowerCase() === targetName.toLowerCase());
  if (found) return found;
  return await createDriveSubfolder(accessToken, parentFolderId, targetName);
}

async function checkFileExistsInFolder(accessToken, folderId, fileName) {
  const q = `'${escapeDriveQueryValue(folderId)}' in parents and name = '${escapeDriveQueryValue(fileName)}' and mimeType != 'application/vnd.google-apps.folder' and trashed = false`;
  const params = new URLSearchParams({
    q,
    fields: 'files(id,name,webViewLink)',
    pageSize: '5',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true'
  });

  const resp = await fetch(`${DRIVE_API_BASE}/files?${params.toString()}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15000)
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error?.message || `Gagal mengecek file di Drive (HTTP ${resp.status}).`);
  }
  return Array.isArray(data.files) && data.files.length > 0 ? data.files[0] : null;
}

/**
 * Jika di folder Pertemuan sudah ada file bernama sama, buat folder baru (nama_folder_baru / _2 / dst)
 * agar file lama tidak tertimpa.
 */
async function resolveNonConflictingFolder(accessToken, sectionFolder, fileName) {
  const conflict = await checkFileExistsInFolder(accessToken, sectionFolder.id, fileName);
  if (!conflict) {
    return { folderId: sectionFolder.id, folderLabel: sectionFolder.name, createdDuplicateFolder: false };
  }

  const baseDupName = sanitizeFolderName(`${sectionFolder.name}_baru`, 'folder_baru');
  for (let idx = 1; idx <= 20; idx++) {
    const candidateName = idx === 1 ? baseDupName : `${baseDupName}_${idx}`;
    const sub = await findOrCreateSubfolder(accessToken, sectionFolder.id, candidateName);
    const subConflict = await checkFileExistsInFolder(accessToken, sub.id, fileName);
    if (!subConflict) {
      return {
        folderId: sub.id,
        folderLabel: `${sectionFolder.name}/${sub.name}`,
        createdDuplicateFolder: true
      };
    }
  }

  const fallbackSub = await createDriveSubfolder(
    accessToken,
    sectionFolder.id,
    `${baseDupName}_${Date.now()}`
  );
  return {
    folderId: fallbackSub.id,
    folderLabel: `${sectionFolder.name}/${fallbackSub.name}`,
    createdDuplicateFolder: true
  };
}

/**
 * Upload Buffer biner ke Google Drive memakai Resumable Upload API v3.
 */
export async function uploadBufferToDrive({ accessToken, parentFolderId, fileName, mimetype, buffer }) {
  const cleanMime = String(mimetype || 'application/octet-stream').split(';')[0].trim() || 'application/octet-stream';
  const cleanName = String(fileName || 'materi').replace(/[\r\n\t]+/g, ' ').trim() || 'materi';

  const initParams = new URLSearchParams({
    uploadType: 'resumable',
    supportsAllDrives: 'true',
    fields: 'id,name,webViewLink,webContentLink,size'
  });

  const initResp = await fetch(`${DRIVE_UPLOAD_BASE}/files?${initParams.toString()}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': cleanMime,
      'X-Upload-Content-Length': String(buffer.length)
    },
    body: JSON.stringify({
      name: cleanName,
      parents: [parentFolderId]
    }),
    signal: AbortSignal.timeout(30000)
  });

  if (!initResp.ok) {
    const errData = await initResp.json().catch(() => ({}));
    throw new Error(errData.error?.message || `Gagal memulai upload Google Drive (HTTP ${initResp.status}).`);
  }

  const uploadUrl = initResp.headers.get('location');
  if (!uploadUrl) {
    throw new Error('Google Drive tidak mengembalikan URL sesi upload (Location header kosong).');
  }

  const putResp = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': cleanMime,
      'Content-Length': String(buffer.length)
    },
    body: buffer,
    signal: AbortSignal.timeout(120000)
  });

  const uploaded = await putResp.json().catch(() => ({}));
  if (!putResp.ok || !uploaded.id) {
    throw new Error(uploaded.error?.message || `Gagal mengunggah isi file ke Google Drive (HTTP ${putResp.status}).`);
  }

  return {
    fileId: uploaded.id,
    fileName: uploaded.name || cleanName,
    webViewLink: uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view?usp=drivesdk`,
    webContentLink: uploaded.webContentLink || ''
  };
}

/**
 * Cari Folder ID matkul berdasarkan mapping manual (courseId atau fallback nama matkul).
 */
export function resolveMappedCourseFolder(courseMap, item) {
  if (!courseMap || typeof courseMap !== 'object') return null;

  const cid = String(item.courseId || '').trim();
  if (cid && courseMap[cid]) {
    const raw = courseMap[cid];
    const folderId = extractDriveFolderId(typeof raw === 'string' ? raw : raw.folderId);
    if (folderId) {
      return {
        folderId,
        folderName: (typeof raw === 'object' && raw.folderName) ? raw.folderName : ''
      };
    }
  }

  const targetCourseName = String(item.courseName || '').trim().toLowerCase();
  if (targetCourseName) {
    for (const val of Object.values(courseMap)) {
      if (val && typeof val === 'object' && String(val.courseName || '').trim().toLowerCase() === targetCourseName) {
        const folderId = extractDriveFolderId(val.folderId);
        if (folderId) {
          return { folderId, folderName: val.folderName || '' };
        }
      }
    }
  }

  return null;
}

/**
 * Pipeline utama: upload materi/tugas LMS ke folder Matkul -> PPT/TUGAS -> Pertemuan ... di Google Drive.
 */
export async function uploadLmsMaterialToDrive(messageService, { item, fileName, mimetype, buffer }) {
  const cfg = await getGdriveConfig(messageService);
  if (!cfg.enabled || !cfg.connected) {
    return { uploaded: false, reason: 'not_connected' };
  }

  const mapped = resolveMappedCourseFolder(cfg.courseMap, item);
  if (!mapped || !mapped.folderId) {
    return { uploaded: false, reason: 'course_not_mapped' };
  }

  const accessToken = await getValidAccessToken(messageService);
  const categoryName = resolveDriveCategoryFolder(item.itemType);
  const categoryFolder = await findOrCreateSubfolder(accessToken, mapped.folderId, categoryName);
  const pertemuanName = resolvePertemuanFolderName(item.sectionName, item.title, fileName);
  const sectionFolder = await findOrCreateSubfolder(accessToken, categoryFolder.id, pertemuanName);
  const target = await resolveNonConflictingFolder(accessToken, sectionFolder, fileName);

  const up = await uploadBufferToDrive({
    accessToken,
    parentFolderId: target.folderId,
    fileName,
    mimetype,
    buffer
  });

  return {
    uploaded: true,
    fileId: up.fileId,
    fileName: up.fileName,
    webViewLink: up.webViewLink,
    folderId: target.folderId,
    folderUrl: `https://drive.google.com/drive/folders/${target.folderId}`,
    folderPath: `${mapped.folderName || mapped.folderId}/${categoryFolder.name}/${target.folderLabel}`,
    createdDuplicateFolder: target.createdDuplicateFolder
  };
}

export async function saveGdriveSettings(messageService, {
  enabled,
  clientId,
  clientSecret,
  rootFolderId,
  maxFileMb,
  courseMap
}) {
  const ops = [];

  if (enabled !== undefined) {
    ops.push(messageService.setSetting('gdrive_enabled', enabled ? '1' : '0'));
  }
  if (clientId !== undefined && String(clientId).trim()) {
    ops.push(messageService.setSetting('gdrive_client_id', String(clientId).trim()));
  }
  if (clientSecret !== undefined && String(clientSecret).trim()) {
    ops.push(messageService.setSetting('gdrive_client_secret_enc', encryptSecret(String(clientSecret).trim())));
    invalidateGdriveTokenCache();
  }
  if (rootFolderId !== undefined && String(rootFolderId).trim()) {
    const cleanId = extractDriveFolderId(rootFolderId);
    if (!cleanId) {
      throw new Error('Link / ID Folder Root Google Drive tidak valid.');
    }
    ops.push(messageService.setSetting('gdrive_root_folder_id', cleanId));
  }
  if (maxFileMb !== undefined) {
    const mb = Math.max(5, Math.min(250, parseInt(maxFileMb, 10) || 100));
    ops.push(messageService.setSetting('gdrive_max_file_mb', String(mb)));
  }
  if (courseMap !== undefined && courseMap && typeof courseMap === 'object') {
    const cleanedMap = {};
    for (const [courseId, entry] of Object.entries(courseMap)) {
      const cid = String(courseId || '').trim();
      if (!cid) continue;
      const folderId = extractDriveFolderId(typeof entry === 'string' ? entry : entry?.folderId);
      if (!folderId) continue;
      cleanedMap[cid] = {
        folderId,
        folderName: typeof entry === 'object' ? String(entry.folderName || '').trim().slice(0, 180) : '',
        courseName: typeof entry === 'object' ? String(entry.courseName || '').trim().slice(0, 180) : ''
      };
    }
    ops.push(messageService.setSetting('gdrive_course_map_json', JSON.stringify(cleanedMap)));
  }

  await Promise.all(ops);
}

export async function disconnectGdrive(messageService) {
  invalidateGdriveTokenCache();
  await Promise.all([
    messageService.setSetting('gdrive_refresh_token_enc', ''),
    messageService.setSetting('gdrive_account_email', '')
  ]);
}

/**
 * Format pesan WhatsApp notifikasi materi/tugas LMS baru gaya Chika.
 */
export function buildLmsWhatsappMessage({
  item,
  fileName = '',
  driveUrl = '',
  lmsUrl = '',
  sizeBytes = 0,
  maxWaMb = 25,
  tooLargeForWa = false,
  tooLargeOverall = false,
  activeLimitMb = 100,
  includeAiReplyHint = false,
  isTest = false,
  note = ''
}) {
  const type = String(item?.itemType || 'resource').toLowerCase();
  let headline = '*GUYSS ADA MATERI BARU NIHH* jangan lupa dii baca yaa,';
  if (type === 'assign') {
    headline = '*GUYSS ADA TUGAS BARU NIHH* jangan lupa dicek & dikerjain yaa,';
  } else if (type === 'url') {
    headline = '*GUYSS ADA LINK BARU NIHH* jangan lupa dicek yaa,';
  }

  const lines = [];
  if (isTest) {
    lines.push('*[UJI COBA]*');
  }
  lines.push(headline, '');
  lines.push(`Matkul: *${item?.courseName || '-'}*`);
  lines.push(`Judul: ${item?.title || '-'}`);
  if (fileName) {
    lines.push(`File: ${fileName}`);
  }
  if (tooLargeForWa && sizeBytes > 0) {
    lines.push(`Ukuran: ${(sizeBytes / (1024 * 1024)).toFixed(1)} MB (melebihi batas dokumen WA ${maxWaMb} MB)`);
  } else if (tooLargeOverall && sizeBytes > 0) {
    lines.push(`Ukuran: ${(sizeBytes / (1024 * 1024)).toFixed(1)} MB (melebihi batas ${activeLimitMb} MB)`);
  }
  if (note) {
    lines.push(note);
  }
  if (type === 'assign' && (lmsUrl || item?.url)) {
    lines.push(`Link Pengumpulan LMS: ${lmsUrl || item.url}`);
  }

  const shortcutLink = driveUrl || lmsUrl || item?.url || '';
  if (driveUrl) {
    lines.push('', 'kalian kalau males buka lms, ini shortcut aku udah add kee gdrive kelas:', '', driveUrl);
  } else if (shortcutLink) {
    lines.push('', 'ini link langsung di LMS yaa:', '', shortcutLink);
  }

  lines.push('', 'akuu udah naruh semuanyaa disini :', CHIKA_CLASS_DRIVE_URL);

  if (includeAiReplyHint) {
    lines.push('', '_Reply file ini kalau mau tanya ke AI._');
  }
  lines.push('', '-chika');

  return lines.join('\n');
}

export default {
  DEFAULT_GDRIVE_ROOT_FOLDER_ID,
  extractDriveFolderId,
  resolveGdriveRedirectUri,
  getGdriveConfig,
  getGdriveStatusForUi,
  buildGoogleOAuthUrl,
  exchangeCodeForTokens,
  getValidAccessToken,
  fetchDriveAccountInfo,
  getDriveFolderMeta,
  listDriveSubfolders,
  uploadBufferToDrive,
  resolveMappedCourseFolder,
  resolveDriveCategoryFolder,
  resolvePertemuanFolderName,
  uploadLmsMaterialToDrive,
  saveGdriveSettings,
  disconnectGdrive,
  invalidateGdriveTokenCache,
  buildLmsWhatsappMessage
};
