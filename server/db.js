const initSqlJs = require('sql.js/dist/sql-wasm-inline.js');
const fs = require('fs');
const path = require('path');

// Cloud persistence configuration (Vercel KV / Upstash Redis OR Neon / Vercel Postgres)
function getCloudConfig() {
  const redisUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (redisUrl && redisToken) {
    return { type: 'redis', url: redisUrl.replace(/\/$/, ''), token: redisToken };
  }

  const pgUrl = process.env.POSTGRES_URL || process.env.DATABASE_URL || process.env.POSTGRES_PRISMA_URL;
  if (pgUrl) {
    return { type: 'postgres', url: pgUrl };
  }

  return null;
}

const CLOUD_CONFIG = getCloudConfig();
let pgPool = null;
let pgSchemaReady = false;
let cloudDirty = false;
let currentCloudRev = null;

function getPgPool() {
  if (!CLOUD_CONFIG || CLOUD_CONFIG.type !== 'postgres') return null;
  if (!pgPool) {
    const { Pool } = require('pg');
    pgPool = new Pool({
      connectionString: CLOUD_CONFIG.url,
      ssl: { rejectUnauthorized: false },
      max: 2
    });
  }
  return pgPool;
}

async function ensurePgTable() {
  const pool = getPgPool();
  if (!pool || pgSchemaReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_storage (
      id TEXT PRIMARY KEY,
      rev TEXT NOT NULL,
      db_base64 TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  pgSchemaReady = true;
}

async function redisCommand(commandArray) {
  const res = await fetch(CLOUD_CONFIG.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${CLOUD_CONFIG.token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(commandArray)
  });
  if (!res.ok) {
    throw new Error(`Redis error (${res.status}): ${await res.text()}`);
  }
  return res.json();
}

async function redisPipeline(commands) {
  const res = await fetch(`${CLOUD_CONFIG.url}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${CLOUD_CONFIG.token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(commands)
  });
  if (!res.ok) {
    throw new Error(`Redis pipeline error (${res.status}): ${await res.text()}`);
  }
  return res.json();
}

function getStorageStatus() {
  if (CLOUD_CONFIG) {
    return {
      mode: CLOUD_CONFIG.type === 'redis' ? 'cloud-redis' : 'cloud-postgres',
      persistent: true,
      label: CLOUD_CONFIG.type === 'redis' ? 'Cloud DB: Connected ✓' : 'Cloud SQL: Connected ✓'
    };
  }
  if (process.env.VERCEL) {
    return {
      mode: 'temp-memory',
      persistent: false,
      label: 'Temp Cloud (Unsaved)'
    };
  }
  return {
    mode: 'local-disk',
    persistent: true,
    label: `Safe Drive: ${DATA_DIR.slice(0, 2)}\\`
  };
}

// Safe storage location rule: strictly on E: drive (or D: if E: not found, NEVER C:)
function resolveDataDir() {
  if (process.env.VERCEL) {
    const vercelData = '/tmp';
    const seedDb = path.join(__dirname, '..', 'safe_data', 'ibrahim_surgical.sqlite');
    const targetDb = path.join(vercelData, 'ibrahim_surgical.sqlite');
    if (!fs.existsSync(targetDb) && fs.existsSync(seedDb)) {
      try {
        fs.copyFileSync(seedDb, targetDb);
      } catch (err) {
        console.warn('Could not seed Vercel database from safe_data:', err);
      }
    }
    return vercelData;
  }

  if (process.env.DATA_DIR) {
    if (!fs.existsSync(process.env.DATA_DIR)) {
      fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
    }
    return process.env.DATA_DIR;
  }

  const primaryDrive = 'E:\\Ibrahim_Surgical_Data';
  const fallbackDrive = 'D:\\Ibrahim_Surgical_Data';

  try {
    if (fs.existsSync('E:\\')) {
      if (!fs.existsSync(primaryDrive)) {
        fs.mkdirSync(primaryDrive, { recursive: true });
      }
      return primaryDrive;
    }
  } catch (e) {
    console.warn('Could not access E drive, checking D drive...');
  }

  try {
    if (fs.existsSync('D:\\')) {
      if (!fs.existsSync(fallbackDrive)) {
        fs.mkdirSync(fallbackDrive, { recursive: true });
      }
      return fallbackDrive;
    }
  } catch (e) {
    console.warn('Could not access D drive...');
  }

  // If neither E nor D, use Documents non-system path
  const localDir = path.join(__dirname, '..', 'safe_data');
  if (!fs.existsSync(localDir)) {
    fs.mkdirSync(localDir, { recursive: true });
  }
  return localDir;
}

const DATA_DIR = resolveDataDir();
const DB_FILE = path.join(DATA_DIR, 'ibrahim_surgical.sqlite');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');

if (!fs.existsSync(BACKUP_DIR)) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

let dbInstance = null;
let SQL = null;

// Save current memory database state to disk
function saveDb(markDirty = true) {
  if (!dbInstance) return;
  try {
    const data = dbInstance.export();
    const buffer = Buffer.from(data);
    fs.writeFileSync(DB_FILE, buffer);
    if (markDirty && CLOUD_CONFIG) {
      cloudDirty = true;
    }
  } catch (err) {
    console.error('Error saving SQLite database to disk:', err);
  }
}

function isCloudDirty() {
  return Boolean(CLOUD_CONFIG && cloudDirty);
}

function loadBufferIntoInstance(buffer) {
  if (dbInstance) {
    try { dbInstance.close(); } catch (e) {}
  }
  fs.writeFileSync(DB_FILE, buffer);
  dbInstance = new SQL.Database(buffer);
  ensureSchemaAndDefaults(false);
}

async function syncFromCloud() {
  if (!CLOUD_CONFIG) return;
  if (!SQL) SQL = await initSqlJs();

  try {
    if (CLOUD_CONFIG.type === 'redis') {
      const revResp = await redisCommand(['GET', 'ibrahim_surgical_rev']);
      const remoteRev = revResp ? revResp.result : null;
      if (remoteRev && remoteRev === currentCloudRev && dbInstance) {
        return;
      }

      const dataResp = await redisCommand(['GET', 'ibrahim_surgical_b64']);
      const b64 = dataResp ? dataResp.result : null;
      if (b64) {
        const buffer = Buffer.from(b64, 'base64');
        loadBufferIntoInstance(buffer);
        currentCloudRev = remoteRev || `loaded_${Date.now()}`;
        cloudDirty = false;
      } else if (dbInstance) {
        // First time cloud store is connected: seed cloud with current database
        cloudDirty = true;
        await flushToCloud();
      }
    } else if (CLOUD_CONFIG.type === 'postgres') {
      await ensurePgTable();
      const pool = getPgPool();
      const revRes = await pool.query("SELECT rev FROM app_storage WHERE id = 'main'");
      const remoteRev = revRes.rows.length > 0 ? revRes.rows[0].rev : null;

      if (remoteRev && remoteRev === currentCloudRev && dbInstance) {
        return;
      }

      if (remoteRev) {
        const dataRes = await pool.query("SELECT rev, db_base64 FROM app_storage WHERE id = 'main'");
        if (dataRes.rows.length > 0 && dataRes.rows[0].db_base64) {
          const buffer = Buffer.from(dataRes.rows[0].db_base64, 'base64');
          loadBufferIntoInstance(buffer);
          currentCloudRev = dataRes.rows[0].rev;
          cloudDirty = false;
        }
      } else if (dbInstance) {
        // First time cloud store is connected: seed cloud with current database
        cloudDirty = true;
        await flushToCloud();
      }
    }
  } catch (err) {
    console.error('Cloud sync read error:', err.message);
  }
}

async function flushToCloud() {
  if (!CLOUD_CONFIG || !dbInstance || !cloudDirty) return;

  try {
    const data = dbInstance.export();
    const b64 = Buffer.from(data).toString('base64');
    const nextRev = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    if (CLOUD_CONFIG.type === 'redis') {
      await redisPipeline([
        ['SET', 'ibrahim_surgical_b64', b64],
        ['SET', 'ibrahim_surgical_rev', nextRev]
      ]);
      currentCloudRev = nextRev;
      cloudDirty = false;
    } else if (CLOUD_CONFIG.type === 'postgres') {
      await ensurePgTable();
      const pool = getPgPool();
      await pool.query(
        `INSERT INTO app_storage (id, rev, db_base64, updated_at)
         VALUES ('main', $1, $2, NOW())
         ON CONFLICT (id) DO UPDATE SET rev = $1, db_base64 = $2, updated_at = NOW()`,
        [nextRev, b64]
      );
      currentCloudRev = nextRev;
      cloudDirty = false;
    }
  } catch (err) {
    console.error('Cloud flush write error:', err.message);
  }
}

// Perform automated backup
function createBackup(reason = 'auto') {
  if (!fs.existsSync(DB_FILE)) return null;
  try {
    const now = new Date();
    const timestamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const backupFileName = `backup_${timestamp}_${reason}.sqlite`;
    const backupPath = path.join(BACKUP_DIR, backupFileName);

    fs.copyFileSync(DB_FILE, backupPath);
    console.log(`[BACKUP] Created safe backup at: ${backupPath}`);

    // Prune backups older than 30 files
    const backups = fs.readdirSync(BACKUP_DIR)
      .filter(f => f.endsWith('.sqlite'))
      .map(f => ({ name: f, time: fs.statSync(path.join(BACKUP_DIR, f)).mtime.getTime() }))
      .sort((a, b) => b.time - a.time);

    if (backups.length > 30) {
      backups.slice(30).forEach(b => {
        try { fs.unlinkSync(path.join(BACKUP_DIR, b.name)); } catch (e) {}
      });
    }

    return backupFileName;
  } catch (err) {
    console.error('Error creating backup:', err);
    return null;
  }
}

function exportDatabaseBuffer() {
  if (!dbInstance) throw new Error('Database not initialized');
  const data = dbInstance.export();
  return Buffer.from(data);
}

function saveBackupBuffer(buffer, reason = 'cloud_sync') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 100) {
    throw new Error('Invalid SQLite buffer');
  }
  const now = new Date();
  const timestamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupFileName = `backup_${timestamp}_${reason}.sqlite`;
  const backupPath = path.join(BACKUP_DIR, backupFileName);
  fs.writeFileSync(backupPath, buffer);
  return backupFileName;
}

function restoreDatabaseBuffer(buffer) {
  if (!SQL) throw new Error('SQL engine not initialized');
  if (!Buffer.isBuffer(buffer) || buffer.length < 100) {
    throw new Error('Invalid or empty database file');
  }
  const header = buffer.subarray(0, 16).toString('utf8');
  if (header !== 'SQLite format 3\0') {
    throw new Error('Invalid file: please select a valid .sqlite backup file');
  }

  // Verify SQLite structure before replacing active database
  let testDb = null;
  try {
    testDb = new SQL.Database(buffer);
    const tablesRes = testDb.exec("SELECT name FROM sqlite_master WHERE type='table'");
    const tables = tablesRes.length > 0 ? tablesRes[0].values.map(v => v[0]) : [];
    if (!tables.includes('products') && !tables.includes('settings')) {
      throw new Error('This SQLite file does not belong to Ibrahim Surgical Store');
    }
  } finally {
    if (testDb) {
      try { testDb.close(); } catch (e) {}
    }
  }

  // Keep a safety backup of current database before overwriting
  createBackup('pre_restore');

  if (dbInstance) {
    try { dbInstance.close(); } catch (e) {}
  }

  fs.writeFileSync(DB_FILE, buffer);
  dbInstance = new SQL.Database(buffer);
  ensureSchemaAndDefaults(true);
  if (CLOUD_CONFIG) {
    cloudDirty = true;
  }
}

// Helper query wrappers for sql.js
function query(sql, params = []) {
  if (!dbInstance) throw new Error('Database not initialized');
  const stmt = dbInstance.prepare(sql);
  if (params && params.length > 0) {
    stmt.bind(params);
  }
  const results = [];
  while (stmt.step()) {
    results.push(stmt.getAsObject());
  }
  stmt.free();
  return results;
}

function queryOne(sql, params = []) {
  const rows = query(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

function run(sql, params = []) {
  if (!dbInstance) throw new Error('Database not initialized');
  dbInstance.run(sql, params);
  saveDb();
  // Get last inserted id and rows modified
  const lastIdRes = query("SELECT last_insert_rowid() AS id");
  const lastInsertId = lastIdRes.length > 0 ? lastIdRes[0].id : 0;
  return { lastInsertRowid: lastInsertId };
}

function ensureSchemaAndDefaults(shouldSave = true) {
  if (!dbInstance) return;

  // Create tables
  dbInstance.run(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      business_name TEXT,
      mobile TEXT,
      address TEXT,
      balance REAL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contact_id TEXT,
      name TEXT NOT NULL,
      business_name TEXT,
      mobile TEXT,
      address TEXT,
      credit_limit REAL DEFAULT 0,
      balance REAL DEFAULT 0,
      pay_term_days INTEGER DEFAULT 30,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      sku TEXT UNIQUE,
      category TEXT DEFAULT 'General',
      unit TEXT DEFAULT 'Pieces',
      purchase_price REAL DEFAULT 0,
      selling_price REAL DEFAULT 0,
      discount_type TEXT DEFAULT 'rs',
      discount_value REAL DEFAULT 0,
      current_stock REAL DEFAULT 0,
      alert_quantity REAL DEFAULT 10,
      location TEXT DEFAULT 'Operation Theater / Main Store',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS purchases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_no TEXT UNIQUE,
      supplier_id INTEGER,
      supplier_name TEXT,
      purchase_date DATE,
      total_amount REAL DEFAULT 0,
      paid_amount REAL DEFAULT 0,
      due_amount REAL DEFAULT 0,
      payment_method TEXT DEFAULT 'Cash',
      notes TEXT,
      updated_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS purchase_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_id INTEGER,
      product_id INTEGER,
      product_name TEXT,
      quantity REAL,
      purchase_price REAL,
      line_total REAL
    );

    CREATE TABLE IF NOT EXISTS sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_no TEXT UNIQUE,
      customer_id INTEGER,
      customer_name TEXT,
      customer_phone TEXT,
      sale_date DATE,
      due_date DATE,
      subtotal REAL DEFAULT 0,
      discount REAL DEFAULT 0,
      total_amount REAL DEFAULT 0,
      paid_amount REAL DEFAULT 0,
      due_amount REAL DEFAULT 0,
      cost_total REAL DEFAULT 0,
      profit_total REAL DEFAULT 0,
      payment_status TEXT DEFAULT 'due',
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sale_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id INTEGER,
      product_id INTEGER,
      product_name TEXT,
      sku TEXT,
      unit TEXT,
      quantity REAL,
      unit_price REAL,
      unit_cost REAL,
      line_total REAL,
      line_profit REAL
    );

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT, -- 'customer_recovery' or 'supplier_payment'
      reference_no TEXT,
      contact_id INTEGER,
      contact_name TEXT,
      amount REAL,
      payment_date DATE,
      payment_method TEXT DEFAULT 'Cash',
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT,
      title TEXT NOT NULL,
      amount REAL NOT NULL,
      date DATE,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS customer_product_prices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      custom_price REAL NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(customer_id, product_id)
    );

    CREATE TABLE IF NOT EXISTS ledger_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_type TEXT NOT NULL DEFAULT 'receive',
      party_name TEXT NOT NULL,
      phone TEXT,
      category TEXT DEFAULT 'General',
      total_amount REAL DEFAULT 0,
      settled_amount REAL DEFAULT 0,
      entry_date DATE,
      due_date DATE,
      payment_method TEXT DEFAULT 'Cash',
      status TEXT DEFAULT 'pending',
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Migrate optional product discount columns for existing databases
  const productCols = query("PRAGMA table_info(products)").map(c => c.name);
  if (!productCols.includes('discount_type')) {
    dbInstance.run("ALTER TABLE products ADD COLUMN discount_type TEXT DEFAULT 'rs'");
  }
  if (!productCols.includes('discount_value')) {
    dbInstance.run("ALTER TABLE products ADD COLUMN discount_value REAL DEFAULT 0");
  }

  // Ensure purchases table has updated_at column for tracking edits separately from original bill date
  const purchaseCols = query("PRAGMA table_info(purchases)").map(c => c.name);
  if (!purchaseCols.includes('updated_at')) {
    dbInstance.run("ALTER TABLE purchases ADD COLUMN updated_at DATETIME");
  }

  // Default store settings
  const checkSetting = queryOne("SELECT value FROM settings WHERE key = 'store_name'");
  if (!checkSetting) {
    dbInstance.run(`
      INSERT INTO settings (key, value) VALUES 
      ('store_name', 'Ibrahim Surgical Store'),
      ('tagline', 'Specialized Surgical & Patient Operation Theater Supplies'),
      ('phone', '0300-1234567'),
      ('address', 'Surgical Market, Hospital Road'),
      ('currency', 'PKR'),
      ('data_dir', ?),
      ('backup_interval', 'Daily on Startup')
    `, [DATA_DIR]);
  }

  if (shouldSave) {
    saveDb(false);
  }
}

// Initialize SQLite Schema
async function initDb() {
  if (dbInstance) return dbInstance;

  SQL = await initSqlJs();

  if (fs.existsSync(DB_FILE)) {
    console.log(`Loading existing database from ${DB_FILE}...`);
    const fileBuffer = fs.readFileSync(DB_FILE);
    dbInstance = new SQL.Database(fileBuffer);
    if (!process.env.VERCEL) {
      createBackup('startup');
    }
  } else {
    console.log(`Creating fresh database at ${DB_FILE}...`);
    dbInstance = new SQL.Database();
  }

  ensureSchemaAndDefaults(true);

  if (CLOUD_CONFIG) {
    await syncFromCloud();
  }

  console.log(`Database ready. Stored at: ${DB_FILE} (mode: ${getStorageStatus().mode})`);
  return dbInstance;
}

module.exports = {
  initDb,
  query,
  queryOne,
  run,
  saveDb,
  syncFromCloud,
  flushToCloud,
  isCloudDirty,
  getStorageStatus,
  createBackup,
  exportDatabaseBuffer,
  saveBackupBuffer,
  restoreDatabaseBuffer,
  DATA_DIR,
  DB_FILE,
  BACKUP_DIR
};
