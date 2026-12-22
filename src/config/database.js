import pkg from 'pg';
const { Pool } = pkg;
import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DATA_DIR = path.join(__dirname, '../../data');

export const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim();
export const SUPABASE_ANON_KEY = (process.env.SUPABASE_ANON_KEY || '').trim();
export const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

const supabaseKey = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
if (!SUPABASE_URL || !supabaseKey) {
    console.warn('⚠️ Supabase credentials are not configured in environment variables. Storage features require SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
}

// Initialize Supabase JS Client only when credentials are configured
export const supabase = SUPABASE_URL && supabaseKey ? createClient(SUPABASE_URL, supabaseKey) : null;

const DATABASE_URL = process.env.DATABASE_URL;

let isPg = false;
let pgPool = null;
let sqliteDb = null;

if (DATABASE_URL && (DATABASE_URL.startsWith('postgres://') || DATABASE_URL.startsWith('postgresql://'))) {
    isPg = true;
    console.log('🐘 Initializing PostgreSQL / Supabase connection pool...');
    pgPool = new Pool({
        connectionString: DATABASE_URL,
        ssl: { rejectUnauthorized: false }
    });
} else {
    try {
        const { createRequire } = await import('module');
        const require = createRequire(import.meta.url);
        const sqlite3 = require('sqlite3');
        const SQLITE_DB_PATH = process.env.DATABASE_PATH || path.join(DEFAULT_DATA_DIR, 'slipzo.db');
        const DB_DIR = path.dirname(SQLITE_DB_PATH);
        if (!fs.existsSync(DB_DIR)) {
            fs.mkdirSync(DB_DIR, { recursive: true });
        }
        const sqlite = sqlite3.verbose();
        sqliteDb = new sqlite.Database(SQLITE_DB_PATH);
        console.log('📁 Initializing SQLite 3 database at:', SQLITE_DB_PATH);
    } catch (err) {
        console.warn('⚠️ SQLite3 native module skipped (PostgreSQL / Serverless mode active):', err.message);
    }
}

export const db = sqliteDb;

// Async helper functions for SQLite3 (delegates to pg query if in PostgreSQL mode)
export const sqliteRun = (sql, params = []) => {
    if (isPg) return query(sql, params);
    if (!sqliteDb) return Promise.resolve({ lastID: null, changes: 0, affectedRows: 0 });
    return new Promise((resolve, reject) => {
        sqliteDb.run(sql, params, function (err) {
            if (err) return reject(err);
            resolve({ lastID: this.lastID, changes: this.changes, affectedRows: this.changes });
        });
    });
};

export const sqliteAll = (sql, params = []) => {
    if (isPg) return query(sql, params);
    if (!sqliteDb) return Promise.resolve([]);
    return new Promise((resolve, reject) => {
        sqliteDb.all(sql, params, (err, rows) => {
            if (err) return reject(err);
            resolve(rows || []);
        });
    });
};

export const sqliteGet = (sql, params = []) => {
    if (isPg) return queryOne(sql, params);
    if (!sqliteDb) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
        sqliteDb.get(sql, params, (err, row) => {
            if (err) return reject(err);
            resolve(row || null);
        });
    });
};

// Convert SQLite/MySQL '?' positional placeholders to PostgreSQL '$1', '$2', '$3'
function convertSqlPlaceholders(sql) {
    let index = 1;
    return sql.replace(/\?/g, () => `$${index++}`);
}

// Normalize SQL syntax per database engine
function normalizeSql(sql) {
    let clean = sql;
    if (isPg) {
        // Replace MySQL/SQLite DATE_SUB(NOW(), INTERVAL X DAY) with Postgres (NOW() - INTERVAL 'X days')
        clean = clean.replace(/DATE_SUB\s*\(\s*(?:NOW\(\)|CURRENT_TIMESTAMP)\s*,\s*INTERVAL\s+(\d+)\s+DAY\s*\)/gi, "(NOW() - INTERVAL '$1 days')");
    } else {
        clean = clean.replace(/DATE_SUB\s*\(\s*(?:NOW\(\)|CURRENT_TIMESTAMP)\s*,\s*INTERVAL\s+(\d+)\s+DAY\s*\)/gi, "datetime('now', '-$1 days')");
        clean = clean.replace(/\bNOW\(\)/gi, "datetime('now')");
    }
    return clean;
}

// Handle constraint & duplicate errors consistently across database engines
function formatDbError(err) {
    if (!err) return err;
    const msg = err.message || '';
    const code = err.code || '';
    if (code === '23505' || msg.includes('UNIQUE constraint failed') || code === 'SQLITE_CONSTRAINT') {
        if (msg.includes('users.email') || msg.includes('email') || msg.includes('users_email_key')) {
            const dupErr = new Error('Email already registered');
            dupErr.code = 'ER_DUP_ENTRY';
            return dupErr;
        }
        const dupErr = new Error('Duplicate entry');
        dupErr.code = 'ER_DUP_ENTRY';
        return dupErr;
    }
    return err;
}

// Initialize database schema
let isDbInitialized = false;

// Inventory (stock) for Kirana and Clothing shops. Runs on every start-up, including the fast path below,
// and only changes the database when a column or the table is actually missing.
export const ensureInventorySchema = async () => {
    try {
        if (isPg) {
            const cols = await pgPool.query(
                "SELECT column_name FROM information_schema.columns WHERE table_name = 'user_menu_items' AND column_name IN ('stock_qty', 'low_stock_alert', 'track_stock')"
            );
            if ((cols.rowCount || 0) < 3) {
                await pgPool.query(`
                    ALTER TABLE user_menu_items ADD COLUMN IF NOT EXISTS stock_qty NUMERIC(12,2);
                    ALTER TABLE user_menu_items ADD COLUMN IF NOT EXISTS low_stock_alert NUMERIC(12,2) DEFAULT 5;
                    ALTER TABLE user_menu_items ADD COLUMN IF NOT EXISTS track_stock BOOLEAN DEFAULT FALSE;
                `);
            }
            const table = await pgPool.query("SELECT to_regclass('public.stock_movements') AS t");
            if (!table.rows[0]?.t) {
                await pgPool.query(`
                    CREATE TABLE IF NOT EXISTS stock_movements (
                        id TEXT PRIMARY KEY,
                        user_id TEXT NOT NULL,
                        user_menu_item_id TEXT NOT NULL,
                        change NUMERIC(12,2) NOT NULL,
                        balance_after NUMERIC(12,2),
                        reason TEXT NOT NULL,
                        bill_id TEXT,
                        note TEXT,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    );
                    CREATE INDEX IF NOT EXISTS idx_stock_movements_item ON stock_movements(user_menu_item_id, created_at);
                    CREATE INDEX IF NOT EXISTS idx_stock_movements_bill ON stock_movements(bill_id);
                `);
            }
            // Loose items: a measuring unit per item and on each bill line, and quantities with decimals (2.5 kg).
            // Each step on its own, so one failure does not skip the rest.
            const step = async (label, fn) => { try { await fn(); } catch (e) { console.warn(`⚠️ Loose-item schema (${label}):`, e.message); } };
            await step('item unit', async () => {
                const unitCol = await pgPool.query(
                    "SELECT 1 FROM information_schema.columns WHERE table_name = 'user_menu_items' AND column_name = 'unit'"
                );
                if (!unitCol.rowCount) await pgPool.query('ALTER TABLE user_menu_items ADD COLUMN IF NOT EXISTS unit TEXT');
            });
            await step('stock decimals', async () => {
                const cols = await pgPool.query(
                    "SELECT table_name, column_name FROM information_schema.columns WHERE ((table_name = 'user_menu_items' AND column_name IN ('stock_qty', 'low_stock_alert')) OR (table_name = 'stock_movements' AND column_name IN ('change', 'balance_after'))) AND numeric_scale IS DISTINCT FROM 3"
                );
                for (const c of cols.rows || []) {
                    await pgPool.query(`ALTER TABLE ${c.table_name} ALTER COLUMN ${c.column_name} TYPE NUMERIC(14,3)`);
                }
            });
            await step('bill quantity decimals', async () => {
                const intQty = await pgPool.query(
                    "SELECT table_name FROM information_schema.columns WHERE table_name IN ('bill_items', 'saved_bill_items', 'print_bill_items') AND column_name = 'quantity' AND data_type = 'integer'"
                );
                for (const row of intQty.rows || []) {
                    await pgPool.query(`ALTER TABLE ${row.table_name} ALTER COLUMN quantity TYPE NUMERIC(14,3)`);
                }
            });
            await step('bill line unit', async () => {
                const lineUnit = await pgPool.query(
                    "SELECT table_name FROM information_schema.columns WHERE table_name IN ('bill_items', 'saved_bill_items', 'print_bill_items') AND column_name = 'unit'"
                );
                if ((lineUnit.rowCount || 0) < 3) {
                    for (const tbl of ['bill_items', 'saved_bill_items', 'print_bill_items']) {
                        await pgPool.query(`ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS unit TEXT`).catch(() => null);
                    }
                }
            });
            await step('gst', async () => {
                const cols = await pgPool.query(
                    "SELECT table_name, column_name FROM information_schema.columns WHERE (table_name = 'user_menu_items' AND column_name = 'gst_rate') OR (table_name = 'shops' AND column_name IN ('gst_enabled', 'gst_on_bill')) OR (table_name IN ('bill_items', 'saved_bill_items', 'print_bill_items') AND column_name = 'gst_rate')"
                );
                if ((cols.rowCount || 0) < 6) {
                    await pgPool.query('ALTER TABLE user_menu_items ADD COLUMN IF NOT EXISTS gst_rate NUMERIC(5,2) DEFAULT 0');
                    await pgPool.query('ALTER TABLE shops ADD COLUMN IF NOT EXISTS gst_enabled INTEGER DEFAULT 0');
                    await pgPool.query('ALTER TABLE shops ADD COLUMN IF NOT EXISTS gst_on_bill INTEGER DEFAULT 0');
                    for (const tbl of ['bill_items', 'saved_bill_items', 'print_bill_items']) {
                        await pgPool.query(`ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS gst_rate NUMERIC(5,2) DEFAULT 0`).catch(() => null);
                    }
                }
            });
            await step('shop payment modes', async () => {
                const cols = await pgPool.query(
                    "SELECT 1 FROM information_schema.columns WHERE table_name = 'shops' AND column_name IN ('payment_modes', 'default_payment_mode', 'upi_id')"
                );
                if ((cols.rowCount || 0) < 3) {
                    await pgPool.query('ALTER TABLE shops ADD COLUMN IF NOT EXISTS payment_modes TEXT');
                    await pgPool.query('ALTER TABLE shops ADD COLUMN IF NOT EXISTS default_payment_mode TEXT');
                    await pgPool.query('ALTER TABLE shops ADD COLUMN IF NOT EXISTS upi_id TEXT');
                }
            });
            await step('shop bill message', async () => {
                const col = await pgPool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'shops' AND column_name = 'receipt_footer'");
                if (!col.rowCount) await pgPool.query('ALTER TABLE shops ADD COLUMN IF NOT EXISTS receipt_footer TEXT');
            });
            // in-app notifications (the bell): each user's own notices and when they last opened the list
            await step('in-app notifications', async () => {
                const t = await pgPool.query("SELECT to_regclass('public.user_notifications') AS a, to_regclass('public.notification_state') AS b");
                const r = t.rows[0] || {};
                if (!r.a || !r.b) {
                    await pgPool.query(`
                        CREATE TABLE IF NOT EXISTS user_notifications (
                            id TEXT PRIMARY KEY,
                            user_id TEXT NOT NULL,
                            kind TEXT NOT NULL,
                            title TEXT NOT NULL,
                            body TEXT NOT NULL,
                            view TEXT,
                            dedupe_key TEXT NOT NULL,
                            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                        );
                        CREATE UNIQUE INDEX IF NOT EXISTS idx_user_notifications_once ON user_notifications(user_id, dedupe_key);
                        CREATE INDEX IF NOT EXISTS idx_user_notifications_user ON user_notifications(user_id, created_at);
                        CREATE TABLE IF NOT EXISTS notification_state (
                            user_id TEXT PRIMARY KEY,
                            seen_at TIMESTAMP WITH TIME ZONE
                        );
                    `);
                }
            });
            // push notifications: each phone's FCM token, reminders already sent, and admin messages
            await step('push notifications', async () => {
                const t = await pgPool.query("SELECT to_regclass('public.push_tokens') AS a, to_regclass('public.push_log') AS b, to_regclass('public.push_messages') AS c");
                const r = t.rows[0] || {};
                if (!r.a || !r.b || !r.c) {
                    await pgPool.query(`
                        CREATE TABLE IF NOT EXISTS push_tokens (
                            id TEXT PRIMARY KEY,
                            user_id TEXT NOT NULL,
                            token TEXT NOT NULL,
                            platform TEXT DEFAULT 'android',
                            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                            updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                        );
                        CREATE INDEX IF NOT EXISTS idx_push_tokens_user ON push_tokens(user_id);
                        CREATE INDEX IF NOT EXISTS idx_push_tokens_token ON push_tokens(token);
                        CREATE TABLE IF NOT EXISTS push_log (
                            id TEXT PRIMARY KEY,
                            user_id TEXT NOT NULL,
                            dedupe_key TEXT NOT NULL,
                            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                        );
                        CREATE UNIQUE INDEX IF NOT EXISTS idx_push_log_once ON push_log(user_id, dedupe_key);
                        CREATE TABLE IF NOT EXISTS push_messages (
                            id TEXT PRIMARY KEY,
                            kind TEXT NOT NULL,
                            title TEXT NOT NULL,
                            body TEXT NOT NULL,
                            code TEXT,
                            target TEXT DEFAULT 'all',
                            users INTEGER DEFAULT 0,
                            sent_count INTEGER DEFAULT 0,
                            failed_count INTEGER DEFAULT 0,
                            sent_by TEXT,
                            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                        );
                    `);
                }
            });
            const oldIdx = await pgPool.query("SELECT 1 FROM pg_indexes WHERE tablename = 'menu_items' AND indexname = 'idx_menu_items_barcode'");
            if (oldIdx.rowCount) {
                await pgPool.query(`
                    CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_items_user_barcode ON menu_items(user_id, barcode) WHERE barcode IS NOT NULL;
                    DROP INDEX IF EXISTS idx_menu_items_barcode;
                `);
            }
            await step('modern template footer cleanup', async () => {
                await pgPool.query(`
                    UPDATE templates
                    SET footer = 'Thank you for your visit! Please come again.',
                        description = 'Contemporary aesthetic for boutiques, cafes, and modern shops with clean typography and spacing.',
                        updated_at = CURRENT_TIMESTAMP
                    WHERE footer ILIKE '%luminabeauty%' OR description ILIKE '%Instagram handle%'
                `);
            });
            // khata book (cafe / tea shops): regular customers who pay at the end of the month, and what each took or paid
            await step('khata book', async () => {
                const t = await pgPool.query("SELECT to_regclass('public.khata_customers') AS a, to_regclass('public.khata_entries') AS b");
                const r = t.rows[0] || {};
                if (!r.a || !r.b) {
                    await pgPool.query(`
                        CREATE TABLE IF NOT EXISTS khata_customers (
                            id TEXT PRIMARY KEY,
                            user_id TEXT NOT NULL,
                            name TEXT NOT NULL,
                            phone TEXT DEFAULT '',
                            note TEXT DEFAULT '',
                            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                            updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                        );
                        CREATE INDEX IF NOT EXISTS idx_khata_customers_user ON khata_customers(user_id);
                        CREATE TABLE IF NOT EXISTS khata_entries (
                            id TEXT PRIMARY KEY,
                            user_id TEXT NOT NULL,
                            customer_id TEXT NOT NULL,
                            kind TEXT NOT NULL,
                            amount NUMERIC(12,2) NOT NULL,
                            note TEXT DEFAULT '',
                            entry_date TEXT NOT NULL,
                            created_by TEXT,
                            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                        );
                        CREATE INDEX IF NOT EXISTS idx_khata_entries_customer ON khata_entries(user_id, customer_id, entry_date);
                        CREATE INDEX IF NOT EXISTS idx_khata_entries_date ON khata_entries(user_id, entry_date);
                    `);
                }
                // a bill put on the khata from the New Bill screen
                const c = await pgPool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'khata_entries' AND column_name = 'bill_id'");
                if (c.rows.length === 0) {
                    await pgPool.query(`
                        ALTER TABLE khata_entries ADD COLUMN IF NOT EXISTS bill_id TEXT;
                        CREATE INDEX IF NOT EXISTS idx_khata_entries_bill ON khata_entries(user_id, bill_id);
                    `);
                }
            });
            await step('offline bill client_ref', async () => {
                const cols = await pgPool.query(
                    "SELECT 1 FROM information_schema.columns WHERE table_name IN ('saved_bills', 'print_bills') AND column_name = 'client_ref'"
                );
                if ((cols.rowCount || 0) < 2) {
                    await pgPool.query(`
                        ALTER TABLE saved_bills ADD COLUMN IF NOT EXISTS client_ref TEXT;
                        ALTER TABLE print_bills ADD COLUMN IF NOT EXISTS client_ref TEXT;
                        CREATE INDEX IF NOT EXISTS idx_saved_bills_user_client_ref ON saved_bills(user_id, client_ref) WHERE client_ref IS NOT NULL;
                        CREATE INDEX IF NOT EXISTS idx_print_bills_user_client_ref ON print_bills(user_id, client_ref) WHERE client_ref IS NOT NULL;
                    `);
                }
            });
        } else {
            for (const sql of [
                'ALTER TABLE user_menu_items ADD COLUMN stock_qty REAL',
                'ALTER TABLE user_menu_items ADD COLUMN low_stock_alert REAL DEFAULT 5',
                'ALTER TABLE user_menu_items ADD COLUMN track_stock INTEGER DEFAULT 0',
                // loose items (SQLite keeps decimals in INTEGER columns, so only the unit columns are new)
                'ALTER TABLE user_menu_items ADD COLUMN unit TEXT',
                'ALTER TABLE bill_items ADD COLUMN unit TEXT',
                'ALTER TABLE saved_bill_items ADD COLUMN unit TEXT',
                'ALTER TABLE print_bill_items ADD COLUMN unit TEXT',
                // payment modes the shop takes
                'ALTER TABLE shops ADD COLUMN payment_modes TEXT',
                'ALTER TABLE shops ADD COLUMN default_payment_mode TEXT',
                'ALTER TABLE shops ADD COLUMN upi_id TEXT',
                // the shop's own message at the bottom of bills
                'ALTER TABLE shops ADD COLUMN receipt_footer TEXT',
                // GST per product, the shop's GST switches, and the rate on each bill line
                'ALTER TABLE user_menu_items ADD COLUMN gst_rate REAL DEFAULT 0',
                'ALTER TABLE shops ADD COLUMN gst_enabled INTEGER DEFAULT 0',
                'ALTER TABLE shops ADD COLUMN gst_on_bill INTEGER DEFAULT 0',
                'ALTER TABLE bill_items ADD COLUMN gst_rate REAL DEFAULT 0',
                'ALTER TABLE saved_bill_items ADD COLUMN gst_rate REAL DEFAULT 0',
                'ALTER TABLE print_bill_items ADD COLUMN gst_rate REAL DEFAULT 0',
                'ALTER TABLE saved_bills ADD COLUMN client_ref TEXT',
                'ALTER TABLE print_bills ADD COLUMN client_ref TEXT'
            ]) {
                try { await sqliteRun(sql); } catch (_) { /* already there */ }
            }
            // push notifications
            for (const sql of [
                `CREATE TABLE IF NOT EXISTS push_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token TEXT NOT NULL, platform TEXT DEFAULT 'android', created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
                `CREATE TABLE IF NOT EXISTS push_log (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, dedupe_key TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
                `CREATE UNIQUE INDEX IF NOT EXISTS idx_push_log_once ON push_log(user_id, dedupe_key)`,
                `CREATE TABLE IF NOT EXISTS user_notifications (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, view TEXT, dedupe_key TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
                `CREATE UNIQUE INDEX IF NOT EXISTS idx_user_notifications_once ON user_notifications(user_id, dedupe_key)`,
                `CREATE TABLE IF NOT EXISTS notification_state (user_id TEXT PRIMARY KEY, seen_at TEXT)`,
                `CREATE TABLE IF NOT EXISTS push_messages (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, code TEXT, target TEXT DEFAULT 'all', users INTEGER DEFAULT 0, sent_count INTEGER DEFAULT 0, failed_count INTEGER DEFAULT 0, sent_by TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`
            ]) {
                try { await sqliteRun(sql); } catch (_) { /* already there */ }
            }
            // khata book
            for (const sql of [
                `CREATE TABLE IF NOT EXISTS khata_customers (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, phone TEXT DEFAULT '', note TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
                `CREATE INDEX IF NOT EXISTS idx_khata_customers_user ON khata_customers(user_id)`,
                `CREATE TABLE IF NOT EXISTS khata_entries (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, customer_id TEXT NOT NULL, kind TEXT NOT NULL, amount REAL NOT NULL, note TEXT DEFAULT '', entry_date TEXT NOT NULL, created_by TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
                `CREATE INDEX IF NOT EXISTS idx_khata_entries_customer ON khata_entries(user_id, customer_id, entry_date)`,
                `CREATE INDEX IF NOT EXISTS idx_khata_entries_date ON khata_entries(user_id, entry_date)`,
                `ALTER TABLE khata_entries ADD COLUMN bill_id TEXT`,
                `CREATE INDEX IF NOT EXISTS idx_khata_entries_bill ON khata_entries(user_id, bill_id)`
            ]) {
                try { await sqliteRun(sql); } catch (_) { /* already there */ }
            }
            await sqliteRun(`CREATE TABLE IF NOT EXISTS stock_movements (
                id TEXT PRIMARY KEY, user_id TEXT NOT NULL, user_menu_item_id TEXT NOT NULL, change REAL NOT NULL,
                balance_after REAL, reason TEXT NOT NULL, bill_id TEXT, note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )`);
            try {
                await sqliteRun(
                    `UPDATE templates
                     SET footer = 'Thank you for your visit! Please come again.',
                         description = 'Contemporary aesthetic for boutiques, cafes, and modern shops with clean typography and spacing.',
                         updated_at = CURRENT_TIMESTAMP
                     WHERE footer LIKE '%luminabeauty%' OR description LIKE '%Instagram handle%'`
                );
            } catch (_) { }
        }
    } catch (err) {
        console.warn('⚠️ Inventory schema check:', err.message);
    }
};

/** Codes sent to a phone (sign up and forgot password) and the time a password was last changed */
export const ensureAuthSchema = async () => {
    try {
        if (isPg) {
            const table = await pgPool.query("SELECT to_regclass('public.otp_codes') AS t");
            if (!table.rows[0]?.t) {
                await pgPool.query(`
                    CREATE TABLE IF NOT EXISTS otp_codes (
                        id TEXT PRIMARY KEY,
                        phone TEXT NOT NULL,
                        purpose TEXT NOT NULL,
                        code_hash TEXT NOT NULL,
                        attempts INTEGER DEFAULT 0,
                        expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
                        used_at TIMESTAMP WITH TIME ZONE,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    );
                    CREATE INDEX IF NOT EXISTS idx_otp_codes_phone ON otp_codes(phone, purpose, created_at);
                `);
            }
            const col = await pgPool.query(
                "SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'password_changed_at'"
            );
            if (!col.rowCount) {
                await pgPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMP WITH TIME ZONE');
            }
        } else {
            await sqliteRun(`CREATE TABLE IF NOT EXISTS otp_codes (
                id TEXT PRIMARY KEY, phone TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL,
                attempts INTEGER DEFAULT 0, expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )`);
            try { await sqliteRun('ALTER TABLE users ADD COLUMN password_changed_at TEXT'); } catch (_) { /* already there */ }
        }
    } catch (err) {
        console.warn('⚠️ Auth schema check:', err.message);
    }
};

const ensurePlansSchema = async () => {
    try {
        if (isPg) {
            const table = await pgPool.query("SELECT to_regclass('public.plans') AS t");
            if (!table.rows[0]?.t) {
                await pgPool.query(`
                    CREATE TABLE IF NOT EXISTS plans (
                        id TEXT PRIMARY KEY,
                        name TEXT NOT NULL,
                        plan_type TEXT NOT NULL DEFAULT 'print',
                        duration_months INTEGER DEFAULT 0,
                        duration_label TEXT,
                        prints_count INTEGER DEFAULT 0,
                        price NUMERIC(10,2) NOT NULL DEFAULT 0.00,
                        original_price NUMERIC(10,2),
                        description TEXT,
                        features TEXT,
                        is_popular BOOLEAN DEFAULT FALSE,
                        status TEXT DEFAULT 'active',
                        sort_order INTEGER DEFAULT 0,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    );
                    CREATE INDEX IF NOT EXISTS idx_plans_type_status ON plans(plan_type, status);
                `);
            }
            const countRes = await pgPool.query("SELECT COUNT(*) as cnt FROM plans");
            if (Number(countRes.rows[0]?.cnt || 0) === 0) {
                await seedInitialPlans(true);
            }
        } else {
            await sqliteRun(`CREATE TABLE IF NOT EXISTS plans (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                plan_type TEXT NOT NULL DEFAULT 'print',
                duration_months INTEGER DEFAULT 0,
                duration_label TEXT,
                prints_count INTEGER DEFAULT 0,
                price REAL NOT NULL DEFAULT 0.0,
                original_price REAL,
                description TEXT,
                features TEXT,
                is_popular INTEGER DEFAULT 0,
                status TEXT DEFAULT 'active',
                sort_order INTEGER DEFAULT 0,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            )`);
            const row = await sqliteGet("SELECT COUNT(*) as cnt FROM plans");
            if (Number(row?.cnt || 0) === 0) {
                await seedInitialPlans(false);
            }
        }
    } catch (err) {
        console.warn('⚠️ Plans schema check:', err.message);
    }
};

const seedInitialPlans = async (isPgMode) => {
    const defaultPlans = [
        {
            id: 'time_1m',
            name: '1 Month Plan',
            plan_type: 'time',
            duration_months: 1,
            duration_label: '1 Month',
            prints_count: 10000,
            price: 299,
            original_price: 399,
            description: 'Full access for 1 month with unlimited receipts and thermal printing.',
            features: JSON.stringify([
                '1 Month unlimited access',
                'Up to 10,000 prints included',
                'All receipt templates included',
                'Thermal & POS printer support',
                'Shop profile & logo branding',
                'Email & chat support'
            ]),
            is_popular: false,
            sort_order: 1
        },
        {
            id: 'time_3m',
            name: '3 Months Plan',
            plan_type: 'time',
            duration_months: 3,
            duration_label: '3 Months',
            prints_count: 30000,
            price: 799,
            original_price: 999,
            description: 'Quarterly growth plan - save ₹100 compared to monthly billing.',
            features: JSON.stringify([
                '3 Months full access',
                'Up to 30,000 prints included',
                'Save 15% on monthly cost',
                'WhatsApp receipt sharing',
                'Sales analytics & Excel export',
                'Priority customer support'
            ]),
            is_popular: true,
            sort_order: 2
        },
        {
            id: 'time_1y',
            name: '1 Year Plan',
            plan_type: 'time',
            duration_months: 12,
            duration_label: '1 Year',
            prints_count: 120000,
            price: 2499,
            original_price: 3588,
            description: 'Best value annual plan - save ₹1,089 (over 30% OFF).',
            features: JSON.stringify([
                '1 Year full unlimited access',
                'Best value (Save > 30%)',
                'Multi-device & counter sync',
                'All premium receipt templates',
                'Dynamic UPI QR payment codes',
                'Dedicated account manager',
                '24/7 priority support'
            ]),
            is_popular: false,
            sort_order: 3
        },
        {
            id: 'print_starter',
            name: 'Starter Pack',
            plan_type: 'print',
            duration_months: 0,
            duration_label: 'Pay Per Print',
            prints_count: 1000,
            price: 250,
            original_price: null,
            description: 'Perfect for small shops and new merchants getting started with digital billing.',
            features: JSON.stringify([
                '1,000 prints total',
                '₹0.25 per print standard rate',
                'All receipt templates included',
                'Thermal & POS printer support',
                'Basic shop profile & logo',
                'Email & chat support'
            ]),
            is_popular: false,
            sort_order: 10
        },
        {
            id: 'print_pro',
            name: 'Pro Growth',
            plan_type: 'print',
            duration_months: 0,
            duration_label: 'Pay Per Print',
            prints_count: 2000,
            price: 450,
            original_price: 500,
            description: 'Our most popular pack for active daily checkout counters.',
            features: JSON.stringify([
                '2,000 prints total',
                'Save ₹50 (10% OFF)',
                '₹0.225 per print effective rate',
                'Advanced shop customization',
                'Sales analytics & Excel/CSV export',
                'WhatsApp receipt sharing',
                'Priority customer support'
            ]),
            is_popular: true,
            sort_order: 11
        },
        {
            id: 'print_business',
            name: 'Business Super',
            plan_type: 'print',
            duration_months: 0,
            duration_label: 'Pay Per Print',
            prints_count: 5000,
            price: 1000,
            original_price: 1250,
            description: 'Maximum savings for high-volume retail stores & multi-counter setups.',
            features: JSON.stringify([
                '5,000 prints total',
                'Save ₹250 (20% OFF)',
                '₹0.20 per print effective rate',
                'Everything in Pro Growth',
                'Multi-device & counter sync',
                'Dynamic UPI QR payment codes',
                'Dedicated account manager',
                '24/7 priority support'
            ]),
            is_popular: false,
            sort_order: 12
        }
    ];

    for (const p of defaultPlans) {
        if (isPgMode) {
            await pgPool.query(
                `INSERT INTO plans (id, name, plan_type, duration_months, duration_label, prints_count, price, original_price, description, features, is_popular, status, sort_order)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'active', $12)
                 ON CONFLICT (id) DO NOTHING`,
                [p.id, p.name, p.plan_type, p.duration_months, p.duration_label, p.prints_count, p.price, p.original_price, p.description, p.features, p.is_popular, p.sort_order]
            );
        } else {
            await sqliteRun(
                `INSERT OR IGNORE INTO plans (id, name, plan_type, duration_months, duration_label, prints_count, price, original_price, description, features, is_popular, status, sort_order)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
                [p.id, p.name, p.plan_type, p.duration_months, p.duration_label, p.prints_count, p.price, p.original_price, p.description, p.features, p.is_popular ? 1 : 0, p.sort_order]
            );
        }
    }
};

export const initDatabase = async () => {
    if (isDbInitialized) return;
    try {
        if (isPg) {
            // Fast check: if tables already exist, skip heavy DDL to prevent locking PostgreSQL catalogs
            try {
                const check = await pgPool.query("SELECT to_regclass('public.users') as u, to_regclass('public.shops') as s");
                if (check.rows[0]?.u && check.rows[0]?.s) {
                    console.log('⚡ Database schema already initialized, skipping heavy DDL migrations.');
                    await ensureInventorySchema();
                    await ensureAuthSchema();
                    await ensurePlansSchema();
                    isDbInitialized = true;
                    return;
                }
            } catch (err) {
                console.warn('⚠️ Fast schema check skipped:', err.message);
            }

            try {
                await pgPool.query(`
                    CREATE TABLE IF NOT EXISTS subscriptions (
                        id TEXT PRIMARY KEY,
                        user_id TEXT NOT NULL,
                        user_name TEXT,
                        user_email TEXT,
                        plan_name TEXT,
                        amount NUMERIC(10,2) DEFAULT 0.00,
                        prints_count INTEGER DEFAULT 0,
                        payment_id TEXT,
                        payment_status TEXT DEFAULT 'completed',
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    );
                    ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS user_name TEXT;
                    ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS user_email TEXT;
                    ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_id TEXT;
                    ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_type TEXT DEFAULT 'print';
                    ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS duration_months INTEGER DEFAULT 0;
                    ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP WITH TIME ZONE;
                    ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_name TEXT;
                    ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS amount NUMERIC(10,2) DEFAULT 0.00;
                    ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS prints_count INTEGER DEFAULT 0;
                    ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS payment_id TEXT;
                    ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS payment_status TEXT DEFAULT 'completed';
                    ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS start_date TIMESTAMP WITH TIME ZONE;
                `);
            } catch (err) {
                console.warn('⚠️ Subscriptions table migration check:', err.message);
            }

            // Mobile-number sign in needs this column. It has its own steps, ahead of the long schema script
            // below, so a failure anywhere in that script cannot leave sign up and sign in without it.
            const ensureUserPhone = async (quiet) => {
                try {
                    await pgPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT');
                    await pgPool.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_users_phone ON users(phone) WHERE phone IS NOT NULL');
                    return true;
                } catch (err) {
                    // Before the script below on a brand new database there is no users table yet: that is expected
                    if (!quiet) console.error('❌ Could not add users.phone (mobile sign in will not work until this is fixed):', err.message);
                    return false;
                }
            };
            await ensureUserPhone(true);

            await pgPool.query(`
                CREATE TABLE IF NOT EXISTS users (
                    id TEXT PRIMARY KEY,
                    username TEXT,
                    email TEXT UNIQUE NOT NULL,
                    password TEXT NOT NULL,
                    name TEXT NOT NULL,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                );

                ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
                ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_reward_claimed INTEGER DEFAULT 0;
                ALTER TABLE users ADD COLUMN IF NOT EXISTS prints_used INTEGER DEFAULT 0;

                CREATE TABLE IF NOT EXISTS shops (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    address TEXT,
                    phone TEXT,
                    gstin TEXT,
                    show_tax INTEGER DEFAULT 1,
                    tax_rate NUMERIC(5,2) DEFAULT 18.00,
                    invoice_prefix TEXT DEFAULT 'SLP',
                    invoice_sequence INTEGER DEFAULT 1001,
                    invoice_format TEXT DEFAULT 'PREFIX-DATE-SEQ',
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                    CONSTRAINT unique_user_shop UNIQUE(user_id)
                );

                ALTER TABLE shops ADD COLUMN IF NOT EXISTS gstin TEXT;
                ALTER TABLE shops ADD COLUMN IF NOT EXISTS show_tax INTEGER DEFAULT 1;
                ALTER TABLE shops ADD COLUMN IF NOT EXISTS tax_rate NUMERIC(5,2) DEFAULT 18.00;
                ALTER TABLE shops ADD COLUMN IF NOT EXISTS default_template_id TEXT;
                ALTER TABLE shops ADD COLUMN IF NOT EXISTS default_discount NUMERIC(10,2) DEFAULT 0.00;
                ALTER TABLE shops ADD COLUMN IF NOT EXISTS logo_url TEXT;
                ALTER TABLE shops ADD COLUMN IF NOT EXISTS business_type TEXT DEFAULT 'small_business';
                ALTER TABLE shops ADD COLUMN IF NOT EXISTS table_count INTEGER DEFAULT 10;
                ALTER TABLE shops ADD COLUMN IF NOT EXISTS staff_emails TEXT;

                DROP VIEW IF EXISTS user_shop_details CASCADE;

                CREATE OR REPLACE VIEW user_shop_details AS
                SELECT 
                    u.id AS user_id,
                    u.username,
                    u.name AS user_name,
                    u.email AS user_email,
                    u.created_at AS user_created_at,
                    s.id AS shop_id,
                    s.name AS shop_name,
                    s.address AS shop_address,
                    s.phone AS shop_phone,
                    s.gstin AS shop_gstin,
                    s.show_tax AS shop_show_tax,
                    s.tax_rate AS shop_tax_rate,
                    s.invoice_prefix,
                    s.invoice_sequence,
                    s.invoice_format
                FROM users u
                LEFT JOIN shops s ON s.user_id = u.id;



                CREATE TABLE IF NOT EXISTS customers (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    phone TEXT,
                    email TEXT,
                    address TEXT,
                    gstin TEXT,
                    notes TEXT,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS templates (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    category TEXT,
                    badge TEXT,
                    width TEXT DEFAULT '58mm',
                    show_tax INTEGER DEFAULT 1,
                    tax_rate NUMERIC(5,2) DEFAULT 18.00,
                    footer TEXT DEFAULT 'Thank you for shopping with us!',
                    description TEXT,
                    gradient TEXT,
                    accent_color TEXT,
                    features TEXT,
                    is_builtin INTEGER DEFAULT 0,
                    is_default INTEGER DEFAULT 0,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                );

                ALTER TABLE templates ADD COLUMN IF NOT EXISTS category TEXT;
                ALTER TABLE templates ADD COLUMN IF NOT EXISTS badge TEXT;
                ALTER TABLE templates ADD COLUMN IF NOT EXISTS description TEXT;
                ALTER TABLE templates ADD COLUMN IF NOT EXISTS gradient TEXT;
                ALTER TABLE templates ADD COLUMN IF NOT EXISTS accent_color TEXT;
                ALTER TABLE templates ADD COLUMN IF NOT EXISTS features TEXT;
                ALTER TABLE templates ADD COLUMN IF NOT EXISTS is_builtin INTEGER DEFAULT 0;


                CREATE TABLE IF NOT EXISTS bills (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    template_id TEXT NOT NULL,
                    customer_id TEXT,
                    customer_name TEXT,
                    customer_phone TEXT,
                    number TEXT UNIQUE NOT NULL,
                    discount NUMERIC(10,2) DEFAULT 0.00,
                    tax_rate NUMERIC(5,2) DEFAULT 0.00,
                    payment_mode TEXT DEFAULT 'Cash',
                    shop_name TEXT NOT NULL,
                    shop_address TEXT,
                    shop_phone TEXT,
                    template_name TEXT,
                    template_width TEXT DEFAULT '58mm',
                    subtotal NUMERIC(10,2) DEFAULT 0.00,
                    tax_amount NUMERIC(10,2) DEFAULT 0.00,
                    total NUMERIC(10,2) DEFAULT 0.00,
                    is_saved INTEGER DEFAULT 1,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                );

                ALTER TABLE bills ADD COLUMN IF NOT EXISTS is_saved INTEGER DEFAULT 1;

                CREATE TABLE IF NOT EXISTS saved_bills (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    template_id TEXT NOT NULL,
                    customer_id TEXT,
                    customer_name TEXT,
                    customer_phone TEXT,
                    table_number TEXT,
                    number TEXT UNIQUE NOT NULL,
                    discount NUMERIC(10,2) DEFAULT 0.00,
                    tax_rate NUMERIC(5,2) DEFAULT 0.00,
                    payment_mode TEXT DEFAULT 'Cash',
                    shop_name TEXT NOT NULL,
                    shop_address TEXT,
                    shop_phone TEXT,
                    template_name TEXT,
                    template_width TEXT DEFAULT '58mm',
                    subtotal NUMERIC(10,2) DEFAULT 0.00,
                    tax_amount NUMERIC(10,2) DEFAULT 0.00,
                    total NUMERIC(10,2) DEFAULT 0.00,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS saved_bill_items (
                    id TEXT PRIMARY KEY,
                    bill_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    barcode TEXT,
                    quantity INTEGER NOT NULL DEFAULT 1,
                    rate NUMERIC(10,2) NOT NULL DEFAULT 0.00,
                    amount NUMERIC(10,2) DEFAULT 0.00,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (bill_id) REFERENCES saved_bills(id) ON DELETE CASCADE
                );

                ALTER TABLE bills ADD COLUMN IF NOT EXISTS table_number TEXT;
                ALTER TABLE saved_bills ADD COLUMN IF NOT EXISTS table_number TEXT;
                ALTER TABLE print_bills ADD COLUMN IF NOT EXISTS table_number TEXT;
                ALTER TABLE bill_items ADD COLUMN IF NOT EXISTS barcode TEXT;
                ALTER TABLE saved_bill_items ADD COLUMN IF NOT EXISTS barcode TEXT;
                ALTER TABLE print_bill_items ADD COLUMN IF NOT EXISTS barcode TEXT;

                CREATE TABLE IF NOT EXISTS print_bills (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    template_id TEXT NOT NULL,
                    customer_id TEXT,
                    customer_name TEXT,
                    customer_phone TEXT,
                    table_number TEXT,
                    number TEXT NOT NULL,
                    discount NUMERIC(10,2) DEFAULT 0.00,
                    tax_rate NUMERIC(5,2) DEFAULT 0.00,
                    payment_mode TEXT DEFAULT 'Cash',
                    shop_name TEXT NOT NULL,
                    shop_address TEXT,
                    shop_phone TEXT,
                    template_name TEXT,
                    template_width TEXT DEFAULT '58mm',
                    subtotal NUMERIC(10,2) DEFAULT 0.00,
                    tax_amount NUMERIC(10,2) DEFAULT 0.00,
                    total NUMERIC(10,2) DEFAULT 0.00,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS print_bill_items (
                    id TEXT PRIMARY KEY,
                    bill_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    barcode TEXT,
                    quantity INTEGER NOT NULL DEFAULT 1,
                    rate NUMERIC(10,2) NOT NULL DEFAULT 0.00,
                    amount NUMERIC(10,2) DEFAULT 0.00,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (bill_id) REFERENCES print_bills(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS restaurant_tables (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    table_number INTEGER NOT NULL,
                    name TEXT NOT NULL,
                    status TEXT DEFAULT 'AVAILABLE',
                    current_items TEXT DEFAULT '[]',
                    total_amount NUMERIC(10,2) DEFAULT 0.00,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                    CONSTRAINT unique_user_table UNIQUE(user_id, table_number)
                );

                CREATE TABLE IF NOT EXISTS menu_items (
                    id TEXT PRIMARY KEY,
                    user_id TEXT,
                    name TEXT NOT NULL,
                    price NUMERIC(10,2) NOT NULL DEFAULT 0.00,
                    category TEXT DEFAULT 'General',
                    image_url TEXT,
                    description TEXT,
                    is_available BOOLEAN DEFAULT TRUE,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                );

                ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'General';
                ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS image_url TEXT;
                ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS description TEXT;
                ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS is_available BOOLEAN DEFAULT TRUE;
                ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS barcode TEXT;
                ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS barcode_type TEXT DEFAULT 'INTERNAL';

                CREATE TABLE IF NOT EXISTS shop_staff (
                    id TEXT PRIMARY KEY,
                    owner_user_id TEXT NOT NULL,
                    email TEXT NOT NULL,
                    worker_user_id TEXT,
                    status TEXT NOT NULL DEFAULT 'pending',
                    invite_code_hash TEXT,
                    invite_expires_at TEXT,
                    failed_attempts INTEGER DEFAULT 0,
                    created_at TEXT,
                    accepted_at TEXT,
                    UNIQUE (owner_user_id, email)
                );
                CREATE UNIQUE INDEX IF NOT EXISTS shop_staff_worker_idx ON shop_staff (worker_user_id);

                CREATE TABLE IF NOT EXISTS user_menu_items (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    menu_item_id TEXT NOT NULL,
                    custom_price NUMERIC(10,2) NOT NULL DEFAULT 0.00,
                    is_active BOOLEAN DEFAULT TRUE,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                    CONSTRAINT unique_user_menu_item UNIQUE (user_id, menu_item_id)
                );

                ALTER TABLE user_menu_items DROP CONSTRAINT IF EXISTS user_menu_items_menu_item_id_fkey;

                CREATE TABLE IF NOT EXISTS kirana_store (
                    id TEXT PRIMARY KEY,
                    original_product_id TEXT,
                    barcode TEXT,
                    name TEXT NOT NULL,
                    category TEXT DEFAULT 'General',
                    shop_category TEXT DEFAULT 'Kirana',
                    price NUMERIC(10,2) NOT NULL DEFAULT 0.00,
                    image_url TEXT,
                    description TEXT,
                    status TEXT DEFAULT 'active',
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_kirana_store_barcode ON kirana_store(barcode);
                ALTER TABLE kirana_store ADD COLUMN IF NOT EXISTS barcode_type TEXT DEFAULT 'INTERNAL';
                ALTER TABLE kirana_store ADD COLUMN IF NOT EXISTS barcode_active BOOLEAN DEFAULT TRUE;
                ALTER TABLE kirana_store ADD COLUMN IF NOT EXISTS is_available BOOLEAN DEFAULT TRUE;
                ALTER TABLE kirana_store ADD COLUMN IF NOT EXISTS business_type TEXT DEFAULT 'kirana_grocery';
                ALTER TABLE small_business ADD COLUMN IF NOT EXISTS business_type TEXT DEFAULT 'small_business';
                ALTER TABLE clothing_garments ADD COLUMN IF NOT EXISTS barcode_type TEXT DEFAULT 'INTERNAL';
                ALTER TABLE clothing_garments ADD COLUMN IF NOT EXISTS barcode_active BOOLEAN DEFAULT TRUE;
                ALTER TABLE clothing_garments ADD COLUMN IF NOT EXISTS business_type TEXT DEFAULT 'clothing_garments';
                ALTER TABLE hotel_food ADD COLUMN IF NOT EXISTS barcode_type TEXT DEFAULT 'INTERNAL';
                ALTER TABLE hotel_food ADD COLUMN IF NOT EXISTS barcode_active BOOLEAN DEFAULT TRUE;
                ALTER TABLE hotel_food ADD COLUMN IF NOT EXISTS business_type TEXT DEFAULT 'hotel_food';

                CREATE TABLE IF NOT EXISTS small_business (
                    id TEXT PRIMARY KEY,
                    user_id TEXT,
                    name TEXT NOT NULL,
                    price NUMERIC(10,2) NOT NULL DEFAULT 0.00,
                    category TEXT DEFAULT 'General',
                    image_url TEXT,
                    description TEXT,
                    is_available BOOLEAN DEFAULT TRUE,
                    barcode TEXT,
                    barcode_type TEXT DEFAULT 'INTERNAL',
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                );

                ALTER TABLE small_business ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'General';
                ALTER TABLE small_business ADD COLUMN IF NOT EXISTS image_url TEXT;
                ALTER TABLE small_business ADD COLUMN IF NOT EXISTS description TEXT;
                ALTER TABLE small_business ADD COLUMN IF NOT EXISTS is_available BOOLEAN DEFAULT TRUE;
                ALTER TABLE small_business ADD COLUMN IF NOT EXISTS barcode TEXT;
                ALTER TABLE small_business ADD COLUMN IF NOT EXISTS barcode_type TEXT DEFAULT 'INTERNAL';

                CREATE INDEX IF NOT EXISTS idx_small_business_user_id ON small_business(user_id);
                CREATE INDEX IF NOT EXISTS idx_small_business_name ON small_business(name);
                CREATE INDEX IF NOT EXISTS idx_small_business_category ON small_business(category);
                CREATE UNIQUE INDEX IF NOT EXISTS idx_small_business_barcode ON small_business(barcode) WHERE barcode IS NOT NULL;

                CREATE TABLE IF NOT EXISTS products (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    price NUMERIC(10,2) NOT NULL DEFAULT 0.00,
                    category TEXT DEFAULT 'General',
                    sku TEXT,
                    product_link TEXT,
                    tax_rate NUMERIC(5,2) DEFAULT 0.00,
                    stock INTEGER DEFAULT 100,
                    image TEXT,
                    description TEXT,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                );

                ALTER TABLE products ADD COLUMN IF NOT EXISTS product_link TEXT;
                ALTER TABLE products ADD COLUMN IF NOT EXISTS image TEXT;
                ALTER TABLE products ADD COLUMN IF NOT EXISTS images TEXT;
                ALTER TABLE products ADD COLUMN IF NOT EXISTS description TEXT;
                ALTER TABLE products ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active';

                CREATE TABLE IF NOT EXISTS sessions (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    token TEXT NOT NULL,
                    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS contact_submissions (
                    id TEXT PRIMARY KEY,
                    user_id TEXT,
                    name TEXT NOT NULL,
                    email TEXT NOT NULL,
                    phone TEXT,
                    topic TEXT DEFAULT 'general',
                    message TEXT NOT NULL,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                );

                CREATE TABLE IF NOT EXISTS subscriptions (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    user_name TEXT,
                    user_email TEXT,
                    plan_name TEXT,
                    amount NUMERIC(10,2) DEFAULT 0.00,
                    prints_count INTEGER DEFAULT 0,
                    payment_id TEXT,
                    payment_status TEXT DEFAULT 'completed',
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                );

                ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS user_name TEXT;
                ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS user_email TEXT;
                ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_id TEXT;
                ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_type TEXT DEFAULT 'print';
                ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS duration_months INTEGER DEFAULT 0;
                ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP WITH TIME ZONE;
                ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_name TEXT;
                ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS amount NUMERIC(10,2) DEFAULT 0.00;
                ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS prints_count INTEGER DEFAULT 0;
                ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS payment_id TEXT;
                ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS payment_status TEXT DEFAULT 'completed';
                ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS start_date TIMESTAMP WITH TIME ZONE;

                CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
                CREATE INDEX IF NOT EXISTS idx_customers_user_id ON customers(user_id);
                CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone);
                CREATE INDEX IF NOT EXISTS idx_templates_user_id ON templates(user_id);
                CREATE INDEX IF NOT EXISTS idx_bills_user_id ON bills(user_id);
                CREATE INDEX IF NOT EXISTS idx_bills_number ON bills(number);
                CREATE INDEX IF NOT EXISTS idx_bill_items_bill_id ON bill_items(bill_id);
                CREATE INDEX IF NOT EXISTS idx_saved_bills_user_created ON saved_bills(user_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_print_bills_user_created ON print_bills(user_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_saved_bills_user_payment ON saved_bills(user_id, payment_mode);
                CREATE INDEX IF NOT EXISTS idx_print_bills_user_payment ON print_bills(user_id, payment_mode);
                -- the app's own reference for a bill (offline bills are sent again until saved): one bill per reference
                ALTER TABLE saved_bills ADD COLUMN IF NOT EXISTS client_ref TEXT;
                ALTER TABLE print_bills ADD COLUMN IF NOT EXISTS client_ref TEXT;
                CREATE INDEX IF NOT EXISTS idx_saved_bills_user_client_ref ON saved_bills(user_id, client_ref) WHERE client_ref IS NOT NULL;
                CREATE INDEX IF NOT EXISTS idx_print_bills_user_client_ref ON print_bills(user_id, client_ref) WHERE client_ref IS NOT NULL;
                CREATE INDEX IF NOT EXISTS idx_saved_bill_items_bill_id ON saved_bill_items(bill_id);
                CREATE INDEX IF NOT EXISTS idx_print_bill_items_bill_id ON print_bill_items(bill_id);
                CREATE INDEX IF NOT EXISTS idx_products_user_id ON products(user_id);
                CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_items_user_barcode ON menu_items(user_id, barcode) WHERE barcode IS NOT NULL;
                CREATE INDEX IF NOT EXISTS idx_contact_submissions_email ON contact_submissions(email);
                CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON subscriptions(user_id);
            `);
            console.log('✅ Supabase PostgreSQL Database initialized successfully!');
            await ensureUserPhone(false);

            // One payment id can only ever be recorded once. This is what stops two requests that arrive together
            // (a double click, a retry, someone sending the same id twice) from both adding prints.
            // Its own step: if old data already has repeats it is skipped and logged, and the controller's lock still applies.
            try {
                await pgPool.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_subscriptions_payment_id ON subscriptions(payment_id) WHERE payment_id IS NOT NULL');
            } catch (err) {
                console.warn('⚠️ Unique payment ids not enforced by the database (existing repeats?):', err.message);
            }

            // Bill numbers only need to be unique inside one shop. A global unique rule made two shops that both
            // started at SLP-<date>-1001 collide, and the second shop's Save failed.
            // One transaction per table, and outside the long script above: if one of these cannot be applied
            // (for example old data already has repeats) it is skipped and logged, and nothing else is affected.
            for (const [table, constraint, index] of [
                ['bills', 'bills_number_key', 'uq_bills_user_number'],
                ['saved_bills', 'saved_bills_number_key', 'uq_saved_bills_user_number'],
                ['print_bills', 'print_bills_number_key', 'uq_print_bills_user_number']
            ]) {
                try {
                    await pgPool.query(`
                        ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${constraint};
                        CREATE UNIQUE INDEX IF NOT EXISTS ${index} ON ${table}(user_id, number);
                    `);
                } catch (err) {
                    console.warn(`⚠️ Per-shop bill numbers not applied to ${table}:`, err.message);
                }
            }
        } else {
            // Enable Foreign Keys & WAL mode for SQLite
            await sqliteRun('PRAGMA foreign_keys = ON');
            await sqliteRun('PRAGMA journal_mode = WAL');

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS users (
                    id TEXT PRIMARY KEY,
                    username TEXT,
                    email TEXT UNIQUE NOT NULL,
                    password TEXT NOT NULL,
                    name TEXT NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);


            try { await sqliteRun('ALTER TABLE users ADD COLUMN username TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE users ADD COLUMN phone TEXT'); } catch (_) { }
            try { await sqliteRun('CREATE UNIQUE INDEX IF NOT EXISTS uq_users_phone ON users(phone) WHERE phone IS NOT NULL'); } catch (_) { }

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS shops (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    address TEXT,
                    phone TEXT,
                    gstin TEXT,
                    show_tax INTEGER DEFAULT 1,
                    tax_rate REAL DEFAULT 18.00,
                    invoice_prefix TEXT DEFAULT 'SLP',
                    invoice_sequence INTEGER DEFAULT 1001,
                    invoice_format TEXT DEFAULT 'PREFIX-DATE-SEQ',
                    default_template_id TEXT,
                    default_discount REAL DEFAULT 0.00,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                    UNIQUE(user_id)
                )
            `);

            try { await sqliteRun('ALTER TABLE shops ADD COLUMN gstin TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE shops ADD COLUMN show_tax INTEGER DEFAULT 1'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE shops ADD COLUMN tax_rate REAL DEFAULT 18.00'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE shops ADD COLUMN default_template_id TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE shops ADD COLUMN default_discount REAL DEFAULT 0.00'); } catch (_) { }
            try { await sqliteRun("ALTER TABLE shops ADD COLUMN business_type TEXT DEFAULT 'small_business'"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE shops ADD COLUMN table_count INTEGER DEFAULT 10"); } catch (_) { }

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS customers (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    phone TEXT,
                    email TEXT,
                    address TEXT,
                    gstin TEXT,
                    notes TEXT,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                )
            `);

            try { await sqliteRun('ALTER TABLE customers ADD COLUMN gstin TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE customers ADD COLUMN notes TEXT'); } catch (_) { }

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS templates (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    category TEXT,
                    badge TEXT,
                    width TEXT DEFAULT '58mm',
                    show_tax INTEGER DEFAULT 1,
                    tax_rate REAL DEFAULT 18.00,
                    footer TEXT DEFAULT 'Thank you for shopping with us!',
                    description TEXT,
                    gradient TEXT,
                    accent_color TEXT,
                    features TEXT,
                    is_builtin INTEGER DEFAULT 0,
                    is_default INTEGER DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                )
            `);

            try { await sqliteRun('ALTER TABLE templates ADD COLUMN category TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE templates ADD COLUMN badge TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE templates ADD COLUMN description TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE templates ADD COLUMN gradient TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE templates ADD COLUMN accent_color TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE templates ADD COLUMN features TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE templates ADD COLUMN is_builtin INTEGER DEFAULT 0'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE bills ADD COLUMN is_saved INTEGER DEFAULT 1'); } catch (_) { }

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS bills (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    template_id TEXT NOT NULL,
                    customer_id TEXT,
                    customer_name TEXT,
                    customer_phone TEXT,
                    number TEXT UNIQUE NOT NULL,
                    discount REAL DEFAULT 0.00,
                    tax_rate REAL DEFAULT 0.00,
                    payment_mode TEXT DEFAULT 'Cash',
                    shop_name TEXT NOT NULL,
                    shop_address TEXT,
                    shop_phone TEXT,
                    template_name TEXT,
                    template_width TEXT DEFAULT '58mm',
                    subtotal REAL DEFAULT 0.00,
                    tax_amount REAL DEFAULT 0.00,
                    total REAL DEFAULT 0.00,
                    is_saved INTEGER DEFAULT 1,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                )
            `);

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS saved_bills (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    template_id TEXT NOT NULL,
                    customer_id TEXT,
                    customer_name TEXT,
                    customer_phone TEXT,
                    table_number TEXT,
                    number TEXT UNIQUE NOT NULL,
                    discount REAL DEFAULT 0.00,
                    tax_rate REAL DEFAULT 0.00,
                    payment_mode TEXT DEFAULT 'Cash',
                    shop_name TEXT NOT NULL,
                    shop_address TEXT,
                    shop_phone TEXT,
                    template_name TEXT,
                    template_width TEXT DEFAULT '58mm',
                    subtotal REAL DEFAULT 0.00,
                    tax_amount REAL DEFAULT 0.00,
                    total REAL DEFAULT 0.00,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                )
            `);

            try { await sqliteRun('ALTER TABLE bills ADD COLUMN table_number TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE saved_bills ADD COLUMN table_number TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE print_bills ADD COLUMN table_number TEXT'); } catch (_) { }

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS restaurant_tables (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    table_number INTEGER NOT NULL,
                    name TEXT NOT NULL,
                    status TEXT DEFAULT 'AVAILABLE',
                    current_items TEXT DEFAULT '[]',
                    total_amount REAL DEFAULT 0.00,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                    UNIQUE(user_id, table_number)
                )
            `);

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS saved_bill_items (
                    id TEXT PRIMARY KEY,
                    bill_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    barcode TEXT,
                    quantity INTEGER NOT NULL DEFAULT 1,
                    rate REAL NOT NULL DEFAULT 0.00,
                    amount REAL DEFAULT 0.00,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (bill_id) REFERENCES saved_bills(id) ON DELETE CASCADE
                )
            `);
            try { await sqliteRun('ALTER TABLE saved_bill_items ADD COLUMN barcode TEXT'); } catch (_) { }

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS print_bills (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    template_id TEXT NOT NULL,
                    customer_id TEXT,
                    customer_name TEXT,
                    customer_phone TEXT,
                    table_number TEXT,
                    number TEXT NOT NULL,
                    discount REAL DEFAULT 0.00,
                    tax_rate REAL DEFAULT 0.00,
                    payment_mode TEXT DEFAULT 'Cash',
                    shop_name TEXT NOT NULL,
                    shop_address TEXT,
                    shop_phone TEXT,
                    template_name TEXT,
                    template_width TEXT DEFAULT '58mm',
                    subtotal REAL DEFAULT 0.00,
                    tax_amount REAL DEFAULT 0.00,
                    total REAL DEFAULT 0.00,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                )
            `);

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS print_bill_items (
                    id TEXT PRIMARY KEY,
                    bill_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    barcode TEXT,
                    quantity INTEGER NOT NULL DEFAULT 1,
                    rate REAL NOT NULL DEFAULT 0.00,
                    amount REAL DEFAULT 0.00,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (bill_id) REFERENCES print_bills(id) ON DELETE CASCADE
                )
            `);
            try { await sqliteRun('ALTER TABLE print_bill_items ADD COLUMN barcode TEXT'); } catch (_) { }

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS products (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    price REAL NOT NULL DEFAULT 0.00,
                    category TEXT DEFAULT 'General',
                    sku TEXT,
                    product_link TEXT,
                    tax_rate REAL DEFAULT 0.00,
                    stock INTEGER DEFAULT 100,
                    image TEXT,
                    description TEXT,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                )
            `);

            try { await sqliteRun('ALTER TABLE products ADD COLUMN image TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE products ADD COLUMN images TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE products ADD COLUMN description TEXT'); } catch (_) { }
            try { await sqliteRun("ALTER TABLE products ADD COLUMN status TEXT DEFAULT 'active'"); } catch (_) { }

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS menu_items (
                    id TEXT PRIMARY KEY,
                    user_id TEXT,
                    name TEXT NOT NULL,
                    price REAL NOT NULL DEFAULT 0.00,
                    category TEXT DEFAULT 'General',
                    image_url TEXT,
                    description TEXT,
                    is_available INTEGER DEFAULT 1,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                )
            `);
            try { await sqliteRun("ALTER TABLE menu_items ADD COLUMN category TEXT DEFAULT 'General'"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE menu_items ADD COLUMN image_url TEXT"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE menu_items ADD COLUMN description TEXT"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE menu_items ADD COLUMN is_available INTEGER DEFAULT 1"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE menu_items ADD COLUMN barcode TEXT"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE menu_items ADD COLUMN barcode_type TEXT DEFAULT 'INTERNAL'"); } catch (_) { }

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS shop_staff (
                    id TEXT PRIMARY KEY,
                    owner_user_id TEXT NOT NULL,
                    email TEXT NOT NULL,
                    worker_user_id TEXT,
                    status TEXT NOT NULL DEFAULT 'pending',
                    invite_code_hash TEXT,
                    invite_expires_at TEXT,
                    failed_attempts INTEGER DEFAULT 0,
                    created_at TEXT,
                    accepted_at TEXT,
                    UNIQUE (owner_user_id, email)
                )
            `);
            await sqliteRun('CREATE UNIQUE INDEX IF NOT EXISTS shop_staff_worker_idx ON shop_staff (worker_user_id)');

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS user_menu_items (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    menu_item_id TEXT NOT NULL,
                    custom_price REAL NOT NULL DEFAULT 0.00,
                    is_active INTEGER DEFAULT 1,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                    FOREIGN KEY (menu_item_id) REFERENCES menu_items(id) ON DELETE CASCADE,
                    UNIQUE (user_id, menu_item_id)
                )
            `);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_user_menu_items_user_id ON user_menu_items(user_id)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_user_menu_items_menu_item_id ON user_menu_items(menu_item_id)`);

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS kirana_store (
                    id TEXT PRIMARY KEY,
                    original_product_id TEXT,
                    barcode TEXT,
                    name TEXT NOT NULL,
                    category TEXT DEFAULT 'General',
                    shop_category TEXT DEFAULT 'Kirana',
                    price REAL NOT NULL DEFAULT 0.00,
                    image_url TEXT,
                    description TEXT,
                    status TEXT DEFAULT 'active',
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_kirana_store_barcode ON kirana_store(barcode)`);
            try { await sqliteRun("ALTER TABLE kirana_store ADD COLUMN barcode_type TEXT DEFAULT 'INTERNAL'"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE kirana_store ADD COLUMN barcode_active INTEGER DEFAULT 1"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE kirana_store ADD COLUMN is_available INTEGER DEFAULT 1"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE kirana_store ADD COLUMN business_type TEXT DEFAULT 'kirana_grocery'"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE small_business ADD COLUMN business_type TEXT DEFAULT 'small_business'"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE clothing_garments ADD COLUMN barcode_type TEXT DEFAULT 'INTERNAL'"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE clothing_garments ADD COLUMN barcode_active INTEGER DEFAULT 1"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE clothing_garments ADD COLUMN business_type TEXT DEFAULT 'clothing_garments'"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE hotel_food ADD COLUMN barcode_type TEXT DEFAULT 'INTERNAL'"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE hotel_food ADD COLUMN barcode_active INTEGER DEFAULT 1"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE hotel_food ADD COLUMN business_type TEXT DEFAULT 'hotel_food'"); } catch (_) { }

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS small_business (
                    id TEXT PRIMARY KEY,
                    user_id TEXT,
                    name TEXT NOT NULL,
                    price REAL NOT NULL DEFAULT 0.00,
                    category TEXT DEFAULT 'General',
                    image_url TEXT,
                    description TEXT,
                    is_available INTEGER DEFAULT 1,
                    barcode TEXT,
                    barcode_type TEXT DEFAULT 'INTERNAL',
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                )
            `);
            try { await sqliteRun("ALTER TABLE small_business ADD COLUMN category TEXT DEFAULT 'General'"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE small_business ADD COLUMN image_url TEXT"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE small_business ADD COLUMN description TEXT"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE small_business ADD COLUMN is_available INTEGER DEFAULT 1"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE small_business ADD COLUMN barcode TEXT"); } catch (_) { }
            try { await sqliteRun("ALTER TABLE small_business ADD COLUMN barcode_type TEXT DEFAULT 'INTERNAL'"); } catch (_) { }

            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_small_business_user_id ON small_business(user_id)`);
            await sqliteRun(`CREATE UNIQUE INDEX IF NOT EXISTS idx_small_business_barcode ON small_business(barcode) WHERE barcode IS NOT NULL`);

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS sessions (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    token TEXT NOT NULL,
                    expires_at DATETIME NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                )
            `);

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS contact_submissions (
                    id TEXT PRIMARY KEY,
                    user_id TEXT,
                    name TEXT NOT NULL,
                    email TEXT NOT NULL,
                    phone TEXT,
                    topic TEXT DEFAULT 'general',
                    message TEXT NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS subscriptions (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    user_name TEXT,
                    user_email TEXT NOT NULL,
                    plan_name TEXT NOT NULL,
                    amount NUMERIC(10,2) NOT NULL DEFAULT 0.00,
                    prints_count INTEGER NOT NULL DEFAULT 0,
                    payment_id TEXT,
                    payment_status TEXT DEFAULT 'completed',
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                )
            `);

            try { await sqliteRun('ALTER TABLE subscriptions ADD COLUMN user_name TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE subscriptions ADD COLUMN user_email TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE subscriptions ADD COLUMN plan_id TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE subscriptions ADD COLUMN plan_type TEXT DEFAULT "print"'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE subscriptions ADD COLUMN duration_months INTEGER DEFAULT 0'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE subscriptions ADD COLUMN expires_at DATETIME'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE subscriptions ADD COLUMN plan_name TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE subscriptions ADD COLUMN amount NUMERIC(10,2) DEFAULT 0.00'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE subscriptions ADD COLUMN prints_count INTEGER DEFAULT 0'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE subscriptions ADD COLUMN payment_id TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE subscriptions ADD COLUMN payment_status TEXT DEFAULT "completed"'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE subscriptions ADD COLUMN start_date DATETIME'); } catch (_) { }

            await sqliteRun(`
                CREATE TABLE IF NOT EXISTS menu_items (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    price REAL NOT NULL DEFAULT 0.00,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                )
            `);

            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_customers_user_id ON customers(user_id)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_templates_user_id ON templates(user_id)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_bills_user_id ON bills(user_id)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_bills_number ON bills(number)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_bill_items_bill_id ON bill_items(bill_id)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_saved_bills_user_created ON saved_bills(user_id, created_at DESC)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_print_bills_user_created ON print_bills(user_id, created_at DESC)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_saved_bills_user_payment ON saved_bills(user_id, payment_mode)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_print_bills_user_payment ON print_bills(user_id, payment_mode)`);
            try { await sqliteRun('ALTER TABLE saved_bills ADD COLUMN client_ref TEXT'); } catch (_) { }
            try { await sqliteRun('ALTER TABLE print_bills ADD COLUMN client_ref TEXT'); } catch (_) { }
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_saved_bills_user_client_ref ON saved_bills(user_id, client_ref)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_print_bills_user_client_ref ON print_bills(user_id, client_ref)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_saved_bill_items_bill_id ON saved_bill_items(bill_id)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_print_bill_items_bill_id ON print_bill_items(bill_id)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_products_user_id ON products(user_id)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_menu_items_user_id ON menu_items(user_id)`);
            await sqliteRun(`DROP INDEX IF EXISTS idx_menu_items_barcode`);
            await sqliteRun(`CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_items_user_barcode ON menu_items(user_id, barcode) WHERE barcode IS NOT NULL`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_contact_submissions_email ON contact_submissions(email)`);
            await sqliteRun(`CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON subscriptions(user_id)`);
            try { await sqliteRun(`CREATE UNIQUE INDEX IF NOT EXISTS uq_subscriptions_payment_id ON subscriptions(payment_id) WHERE payment_id IS NOT NULL`); } catch (_) { }

            console.log('✅ SQLite 3 Database initialized successfully!');
        }
        await ensureInventorySchema();
        await ensureAuthSchema();
        await ensurePlansSchema();
        isDbInitialized = true;
    } catch (err) {
        console.error('❌ Failed to initialize database:', err.message);
        throw err;
    }
};

/** true when the live Postgres database is in use, false for the local SQLite file */
export const isPostgres = () => isPg;

export const query = async (sql, params = []) => {
    try {
        const normalized = normalizeSql(sql);
        if (isPg) {
            const pgSql = convertSqlPlaceholders(normalized);
            const res = await pgPool.query(pgSql, params);
            if (pgSql.trim().toLowerCase().startsWith('select')) {
                return res.rows;
            }
            return {
                affectedRows: res.rowCount,
                changes: res.rowCount,
                rowCount: res.rowCount,
                rows: res.rows
            };
        } else {
            const trimmed = normalized.trim().toLowerCase();
            if (trimmed.startsWith('select')) {
                return await sqliteAll(normalized, params);
            } else {
                return await sqliteRun(normalized, params);
            }
        }
    } catch (err) {
        throw formatDbError(err);
    }
};

export const queryOne = async (sql, params = []) => {
    try {
        const normalized = normalizeSql(sql);
        if (isPg) {
            const pgSql = convertSqlPlaceholders(normalized);
            const res = await pgPool.query(pgSql, params);
            return res.rows[0] || null;
        } else {
            const row = await sqliteGet(normalized, params);
            return row || null;
        }
    } catch (err) {
        throw formatDbError(err);
    }
};

export const insert = async (table, data) => {
    try {
        const keys = Object.keys(data);
        const values = Object.values(data);
        const placeholders = keys.map(() => '?').join(', ');
        const sql = `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${placeholders})`;
        return await query(sql, values);
    } catch (err) {
        throw formatDbError(err);
    }
};

export const update = async (table, data, where, whereParams = []) => {
    try {
        const keys = Object.keys(data);
        const setClause = keys.map(key => `${key} = ?`).join(', ');
        const values = [...Object.values(data), ...whereParams];
        const sql = `UPDATE ${table} SET ${setClause} WHERE ${where}`;
        return await query(sql, values);
    } catch (err) {
        throw formatDbError(err);
    }
};

export const deleteById = async (table, id) => {
    try {
        const result = await query(`DELETE FROM ${table} WHERE id = ?`, [id]);
        const affected = result ? (result.affectedRows || result.changes || 0) : 0;
        return affected > 0;
    } catch (err) {
        throw formatDbError(err);
    }
};

export const beginTransaction = async () => {
    if (isPg) {
        const client = await pgPool.connect();
        await client.query('BEGIN');
        // The connection goes back to the pool exactly once. Callers finish with commit()/rollback() and then also call
        // release(); releasing twice handed one connection to two requests, and a ROLLBACK after release could hit
        // somebody else's transaction.
        let finished = false;
        let released = false;
        const giveBack = (err) => {
            if (released) return;
            released = true;
            try { client.release(err); } catch (e) { }
        };
        return {
            query: async (sql, params = []) => {
                if (released) throw new Error('Transaction is already finished');
                const normalized = normalizeSql(sql);
                const pgSql = convertSqlPlaceholders(normalized);
                const res = await client.query(pgSql, params);
                return pgSql.trim().toLowerCase().startsWith('select') ? res.rows : { affectedRows: res.rowCount, rows: res.rows };
            },
            commit: async () => {
                if (finished) return;
                finished = true;
                try {
                    await client.query('COMMIT');
                    giveBack();
                } catch (e) {
                    giveBack(e); // a connection that failed to commit is discarded, not reused
                    throw e;
                }
            },
            rollback: async () => {
                if (finished) return;
                finished = true;
                try {
                    await client.query('ROLLBACK');
                    giveBack();
                } catch (e) {
                    giveBack(e);
                }
            },
            release: () => {
                if (!finished) {
                    // Released with the work unfinished: undo it and drop the connection
                    finished = true;
                    giveBack(new Error('released inside an open transaction'));
                    return;
                }
                giveBack();
            }
        };
    } else {
        await sqliteRun('BEGIN TRANSACTION');
        return {
            query: async (sql, params = []) => query(sql, params),
            commit: async () => sqliteRun('COMMIT'),
            rollback: async () => sqliteRun('ROLLBACK'),
            release: () => { }
        };
    }
};

export default {
    db: sqliteDb,
    query,
    queryOne,
    insert,
    update,
    deleteById,
    initDatabase,
    beginTransaction,
    supabase,
    SUPABASE_URL,
    SUPABASE_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY
};