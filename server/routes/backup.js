const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const db = require('../db');
const authRouter = require('./auth');

function requireAuth(req, res, next) {
  const raw = req.headers['authorization'] || req.headers['x-auth-token'] || '';
  const clean = raw.replace(/^Bearer\s+/i, '').trim();
  if (clean && clean === authRouter.AUTH_TOKEN) {
    return next();
  }
  return res.status(401).json({ success: false, message: 'Unauthorized: please login again' });
}

function normalizeLiveUrl(rawUrl) {
  const trimmed = (rawUrl || '').toString().trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('Live Vercel URL is required');
  let parsed;
  try {
    parsed = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
  } catch (e) {
    throw new Error('Invalid Live Vercel URL format');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('URL must start with https:// or http://');
  }
  return parsed.origin;
}

function upsertSetting(key, value) {
  const existing = db.queryOne('SELECT key FROM settings WHERE key = ?', [key]);
  if (existing) {
    db.run('UPDATE settings SET value = ? WHERE key = ?', [String(value), key]);
  } else {
    db.run('INSERT INTO settings (key, value) VALUES (?, ?)', [key, String(value)]);
  }
}

// Backup status and files list
router.get('/status', (req, res) => {
  try {
    const backupDir = db.BACKUP_DIR;
    const dataDir = db.DATA_DIR;
    const dbFile = db.DB_FILE;
    const storageInfo = db.getStorageStatus();

    let backups = [];
    if (fs.existsSync(backupDir)) {
      backups = fs.readdirSync(backupDir)
        .filter(f => f.endsWith('.sqlite'))
        .map(f => {
          const stats = fs.statSync(path.join(backupDir, f));
          return {
            filename: f,
            size: `${(stats.size / 1024).toFixed(1)} KB`,
            createdAt: stats.mtime
          };
        })
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    }

    const dbStats = fs.existsSync(dbFile) ? fs.statSync(dbFile) : null;

    res.json({
      success: true,
      data: {
        isVercel: Boolean(process.env.VERCEL),
        storageMode: storageInfo.mode,
        storageLabel: storageInfo.label,
        storageDrive: dataDir.slice(0, 2),
        dataDirectory: dataDir,
        databaseFile: dbFile,
        databaseSize: dbStats ? `${(dbStats.size / 1024).toFixed(1)} KB` : '0 KB',
        lastModified: dbStats ? dbStats.mtime : null,
        backupsCount: backups.length,
        backups: backups.slice(0, 25)
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Trigger immediate manual backup on local disk
router.post('/now', (req, res) => {
  try {
    const backupFileName = db.createBackup('manual');
    if (!backupFileName) {
      return res.status(500).json({ success: false, message: 'Failed to create backup' });
    }

    res.json({
      success: true,
      message: `Manual backup created safely in ${db.BACKUP_DIR}!`,
      backupFileName
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Download active SQLite database (works on both Vercel Cloud DB and Localhost)
router.get('/export-db', requireAuth, (req, res) => {
  try {
    const buffer = db.exportDatabaseBuffer();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
    const fileName = `ibrahim_surgical_backup_${stamp}.sqlite`;

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Download an existing backup file from local backup directory
router.get('/download-file/:filename', requireAuth, (req, res) => {
  try {
    const safeName = path.basename(req.params.filename || '');
    if (!safeName.endsWith('.sqlite')) {
      return res.status(400).json({ success: false, message: 'Invalid backup filename' });
    }
    const filePath = path.join(db.BACKUP_DIR, safeName);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ success: false, message: 'Backup file not found' });
    }
    res.download(filePath, safeName);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Restore / import a .sqlite backup into active database
router.post('/restore-db', requireAuth, (req, res) => {
  try {
    const { dbBase64 } = req.body || {};
    if (!dbBase64 || typeof dbBase64 !== 'string') {
      return res.status(400).json({ success: false, message: 'Database file data is required' });
    }
    const buffer = Buffer.from(dbBase64, 'base64');
    db.restoreDatabaseBuffer(buffer);

    res.json({
      success: true,
      message: 'Database backup restored and saved successfully!'
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// Localhost only: Pull live database from Vercel URL and save directly to E: drive
router.post('/sync-from-cloud', requireAuth, async (req, res) => {
  if (process.env.VERCEL) {
    return res.status(400).json({ success: false, message: 'Cloud pull can only be run from your local PC app' });
  }
  try {
    const { liveUrl, replaceLocal = true } = req.body || {};
    const origin = normalizeLiveUrl(liveUrl);

    const response = await fetch(`${origin}/api/backup/export-db`, {
      headers: { Authorization: `Bearer ${authRouter.AUTH_TOKEN}` }
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Live server returned ${response.status}: ${errText}`);
    }

    const arrayBuf = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    const snapshotName = db.saveBackupBuffer(buffer, 'cloud_pull');

    if (replaceLocal) {
      db.restoreDatabaseBuffer(buffer);
    }

    upsertSetting('cloud_sync_url', origin);
    upsertSetting('last_cloud_sync_at', new Date().toISOString());

    res.json({
      success: true,
      message: replaceLocal
        ? `Live Vercel data synced & saved to ${db.DATA_DIR} (${snapshotName})`
        : `Live Vercel snapshot saved to ${snapshotName}`,
      snapshotName,
      dataDirectory: db.DATA_DIR
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Localhost only: Push local E: drive database back to live Vercel URL
router.post('/sync-to-cloud', requireAuth, async (req, res) => {
  if (process.env.VERCEL) {
    return res.status(400).json({ success: false, message: 'Cloud push can only be run from your local PC app' });
  }
  try {
    const { liveUrl } = req.body || {};
    const origin = normalizeLiveUrl(liveUrl);
    const buffer = db.exportDatabaseBuffer();
    const dbBase64 = buffer.toString('base64');

    const response = await fetch(`${origin}/api/backup/restore-db`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authRouter.AUTH_TOKEN}`
      },
      body: JSON.stringify({ dbBase64 })
    });

    const json = await response.json();
    if (!response.ok || !json.success) {
      throw new Error(json.message || `Live server error (${response.status})`);
    }

    upsertSetting('cloud_sync_url', origin);
    upsertSetting('last_cloud_sync_at', new Date().toISOString());

    res.json({
      success: true,
      message: 'Local E: drive database uploaded to Live Vercel successfully!'
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Get settings
router.get('/settings', (req, res) => {
  try {
    const rows = db.query('SELECT key, value FROM settings');
    const settings = {};
    rows.forEach(r => { settings[r.key] = r.value; });
    res.json({ success: true, data: settings });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Update settings
router.post('/settings', (req, res) => {
  try {
    const updates = req.body || {};
    for (const [key, value] of Object.entries(updates)) {
      upsertSetting(key, value);
    }
    res.json({ success: true, message: 'Settings saved successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
