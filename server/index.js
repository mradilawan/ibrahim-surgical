const express = require('express');
const cors = require('cors');
const path = require('path');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 3721;

app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Serve frontend static files fast without blocking on DB
app.use(express.static(path.join(__dirname, '..', 'public')));

// Middleware to ensure database is initialized & synced with cloud store on API requests
let dbInitPromise = null;
app.use('/api', async (req, res, next) => {
  if (!dbInitPromise) {
    dbInitPromise = db.initDb();
  }
  try {
    await dbInitPromise;
    await db.syncFromCloud();

    // Ensure any database writes flush back to cloud storage BEFORE response ends
    const origJson = res.json.bind(res);
    let flushed = false;
    res.json = async (body) => {
      if (!flushed && db.isCloudDirty()) {
        flushed = true;
        await db.flushToCloud();
      }
      return origJson(body);
    };

    const origSend = res.send.bind(res);
    res.send = async (body) => {
      if (!flushed && db.isCloudDirty()) {
        flushed = true;
        await db.flushToCloud();
      }
      return origSend(body);
    };

    next();
  } catch (err) {
    res.status(500).json({ success: false, message: 'Database initialization error: ' + err.message });
  }
});

// Register API Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/dashboard', require('./routes/dashboard'));
app.use('/api/products', require('./routes/products'));
app.use('/api/customers', require('./routes/customers'));
app.use('/api/suppliers', require('./routes/suppliers'));
app.use('/api/sales', require('./routes/sales'));
app.use('/api/purchases', require('./routes/purchases'));
app.use('/api/payments', require('./routes/payments'));
app.use('/api/expenses', require('./routes/expenses'));
app.use('/api/ledger-notes', require('./routes/ledgerNotes'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/backup', require('./routes/backup'));

// System info endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: 'online',
    appName: 'Ibrahim Surgical Store Offline System',
    storage: db.DATA_DIR,
    storageInfo: db.getStorageStatus(),
    timestamp: new Date()
  });
});

// Single Page fallback for direct URL access
app.use((req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// Start Server
async function start() {
  try {
    console.log('--- Starting Ibrahim Surgical Store System ---');
    await db.initDb();
    // Auto-seeding disabled so products/contacts stay empty for manual entry

    app.listen(PORT, '0.0.0.0', () => {
      console.log(`====================================================`);
      console.log(` [OK] Ibrahim Surgical Store Server is Running!`);
      console.log(` [URL] Local Access: http://localhost:${PORT}`);
      console.log(` [DB] Safe Database Location: ${db.DB_FILE}`);
      console.log(` [BACKUP] Safe Backups Location: ${db.BACKUP_DIR}`);
      console.log(`====================================================`);
    });
  } catch (err) {
    console.error('Fatal startup error:', err);
    process.exit(1);
  }
}

// Graceful shutdown handling
process.on('SIGINT', () => {
  console.log('\nShutting down cleanly...');
  db.createBackup('shutdown');
  db.saveDb();
  process.exit(0);
});

process.on('SIGTERM', () => {
  db.createBackup('shutdown');
  db.saveDb();
  process.exit(0);
});

if (!process.env.VERCEL) {
  start();
}

module.exports = app;
