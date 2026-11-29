import Database from 'better-sqlite3';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';

export function ensureMainnetStore({targetPath='data/fatropay-mainnet.db', legacyPath='data/fatropay.db'}={}) {
  if (resolve(targetPath) === resolve(legacyPath)) throw Error('Mainnet and legacy testnet databases must use separate paths');
  const db = new Database(targetPath);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    const hasMeta = tables.some(t=>t.name === 'app_meta');
    const marker = hasMeta ? db.prepare("SELECT value FROM app_meta WHERE key='environment'").get()?.value : null;
    if (marker === 'mainnet') return targetPath;
    if (tables.length) throw Error('Refusing to use an unmarked existing database as mainnet');
    let legacy;
    try {
      if (existsSync(legacyPath)) legacy = new Database(legacyPath, {readonly:true});
      const has = name => legacy?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
      const merchants = has('merchants') ? legacy.prepare('SELECT id,name,wallet FROM merchants').all() : [];
      const users = has('users') ? legacy.prepare('SELECT id,merchant_id,email,password_hash,salt,created_at FROM users').all() : [];
      db.transaction(() => {
        db.exec(`CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
          CREATE TABLE merchants(id TEXT PRIMARY KEY,name TEXT,wallet TEXT,key_hash TEXT UNIQUE);
          CREATE TABLE users(id TEXT PRIMARY KEY,merchant_id TEXT NOT NULL UNIQUE,email TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,salt TEXT NOT NULL,created_at TEXT NOT NULL);`);
        for (const merchant of merchants) db.prepare('INSERT INTO merchants VALUES(?,?,?,NULL)').run(merchant.id,merchant.name,merchant.wallet);
        for (const user of users) db.prepare('INSERT INTO users VALUES(@id,@merchant_id,@email,@password_hash,@salt,@created_at)').run(user);
        db.prepare('INSERT INTO app_meta VALUES(?,?)').run('environment','mainnet');
        db.prepare('INSERT INTO app_meta VALUES(?,?)').run('account_import',legacy ? 'legacy-testnet-accounts-only' : 'fresh');
      })();
    } finally { legacy?.close(); }
    return targetPath;
  } finally { db.close(); }
}

export function pinMainnetDatabase(db) {
  const markerTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_meta'").get();
  if (markerTable) {
    const marker = db.prepare("SELECT value FROM app_meta WHERE key='environment'").get()?.value;
    if (marker !== 'mainnet') throw Error('Database environment is not mainnet');
    return;
  }
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  if (tables.length) throw Error('Legacy testnet database detected; use the separate mainnet database and account import');
  db.exec("CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL); INSERT INTO app_meta VALUES('environment','mainnet')");
}


export function pinTestnetDatabase(db, environment) {
  const markerTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_meta'").get();
  if (markerTable) {
    if (db.prepare("SELECT value FROM app_meta WHERE key='environment'").get()?.value !== environment)
      throw Error('Testnet requires a database marked ' + environment);
    return;
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get())
    throw Error('Testnet requires a new or already marked test database');
  db.transaction(() => {
    db.exec('CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
    db.prepare("INSERT INTO app_meta VALUES('environment',?)").run(environment);
  })();
}
