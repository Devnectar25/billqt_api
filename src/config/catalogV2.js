import { v4 as uuidv4 } from 'uuid';
import { query, queryOne, isPostgres } from './database.js';
import { SEED_CATEGORIES, SEED_SHOP_TYPES, SEED_PRODUCT_GROUPS, VAGUE_CATEGORIES } from '../data/catalogV2Seed.js';

// Dynamic catalog (docs/multi-business-architecture.md): business categories -> shop types -> one product table, with
// dedicated products (assigned to shop types) and common products (every shop type of the category).
//
// Safety: nothing here runs on its own. The migrations are applied with `npm run catalog:migrate` (scripts/), and the
// app only reads the new tables when CATALOG_V2=1 is set AND the migrations are in. Until then every screen keeps using
// the old per-type tables exactly as before.

// ---------------------------------------------------------------- the switch

let readyCache = { at: 0, ok: false };

/** CATALOG_V2=1 and the tables are there (checked once a minute) */
export async function catalogV2Enabled() {
    if (process.env.CATALOG_V2 !== '1') return false;
    if (Date.now() - readyCache.at < 60_000) return readyCache.ok;
    let ok = false;
    try {
        const row = await queryOne("SELECT version FROM schema_migrations WHERE version = '2026_12_v2_004_shops'");
        ok = Boolean(row);
    } catch (_) {
        ok = false;
    }
    readyCache = { at: Date.now(), ok };
    return ok;
}

// Whether one migration is in (cached for a minute). Used to keep the new tables in step with edits made through the
// old paths once they exist, whether or not the app reads them yet (CATALOG_V2), so switching on never shows stale data.
let appliedCache = new Map();
async function migrationApplied(version) {
    const hit = appliedCache.get(version);
    if (hit && Date.now() - hit.at < 60_000) return hit.ok;
    let ok = false;
    try {
        ok = Boolean(await queryOne('SELECT version FROM schema_migrations WHERE version = ?', [version]));
    } catch (_) {
        ok = false;
    }
    appliedCache.set(version, { at: Date.now(), ok });
    return ok;
}
/** catalog_products and shop_types are filled (migration 003) */
export const catalogV2TablesReady = () => migrationApplied('2026_12_v2_003_seed_and_backfill');
/** shops.shop_type_id exists (migration 004) */
export const shopTypeColumnReady = () => migrationApplied('2026_12_v2_004_shops');
/** shop_type_linked_categories exists (migration 005) */
export const linkedCategoriesReady = () => migrationApplied('2026_12_v2_005_linked_categories');
/** shop_type_links exists (migration 006): categories and shop types a shop type also shows */
export const shopTypeLinksReady = () => migrationApplied('2026_12_v2_006_shop_type_links');

/**
 * catalog_products.aliases: the other names a product goes by ("Golgappa; Puchka" for Pani Puri), searched like the
 * name. Added on first use (a nullable column, safe to add while the app runs); memoised so it runs once per process.
 */
let aliasesColumn = null;
export function ensureCatalogAliases() {
    if (!aliasesColumn) {
        aliasesColumn = (async () => {
            if (isPostgres()) {
                await query('ALTER TABLE catalog_products ADD COLUMN IF NOT EXISTS aliases TEXT');
                return;
            }
            try {
                await query('ALTER TABLE catalog_products ADD COLUMN aliases TEXT');
            } catch (err) {
                if (!/duplicate column/i.test(err?.message || '')) throw err;
            }
        })().catch((err) => {
            aliasesColumn = null;
            throw err;
        });
    }
    return aliasesColumn;
}

/** "Golgappa;puchka , Golgappa" -> "Golgappa; puchka": split on ; , or new lines, trimmed, no repeats, max 500 chars */
export function cleanAliases(raw) {
    const seen = new Set();
    const out = [];
    for (const part of String(raw ?? '').split(/[;,\n]+/)) {
        const v = part.trim().replace(/\s+/g, ' ').slice(0, 80);
        if (!v || seen.has(v.toLowerCase())) continue;
        seen.add(v.toLowerCase());
        out.push(v);
    }
    return out.join('; ').slice(0, 500);
}

export const resetCatalogV2Cache = () => {
    readyCache = { at: 0, ok: false };
    appliedCache = new Map();
};

// ---------------------------------------------------------------- helpers

const pg = () => isPostgres();
const json = (v) => JSON.stringify(v ?? {});
const bool = (v) => (pg() ? Boolean(v) : (v ? 1 : 0));
const T = () => (pg() ? 'TIMESTAMP WITH TIME ZONE' : 'TEXT');
const B = () => (pg() ? 'BOOLEAN' : 'INTEGER');
const J = () => (pg() ? 'JSONB' : 'TEXT');
const truthy = (v) => !(v === false || v === 0 || v === '0' || v === 'false' || v === null);

// Group matching, the same rules as the app's lib/productGroups.js: by category first (unless it is a vague one that
// only names the shop), then by the product name; the shop type's fallback group otherwise.
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const matcher = (words) => (words.length ? new RegExp(`(^|[^a-z0-9])(${words.map(escapeRe).join('|')})`, 'i') : null);
export function pickGroup(groups, { category, name }) {
    const ordered = [...groups].sort((a, b) => a.match_order - b.match_order);
    const find = (text) => {
        if (!text) return null;
        const clean = String(text).toLowerCase().replace(/['’]/g, '');
        return ordered.find((g) => matcher(g.keywords || [])?.test(clean)) || null;
    };
    const cat = String(category || '').trim();
    const vague = !cat || VAGUE_CATEGORIES.includes(cat.toLowerCase());
    return (vague ? null : find(cat)) || find(name) || ordered.find((g) => g.is_fallback) || ordered[ordered.length - 1] || null;
}

// ---------------------------------------------------------------- migrations

const MIGRATIONS = [
    {
        version: '2026_12_v2_001_tables',
        run: async () => {
            const statements = [
                `CREATE TABLE IF NOT EXISTS business_categories (
                    id TEXT PRIMARY KEY,
                    code TEXT NOT NULL UNIQUE,
                    name TEXT NOT NULL,
                    name_i18n ${J()} DEFAULT '{}',
                    description TEXT DEFAULT '',
                    icon TEXT DEFAULT '',
                    sort_order INTEGER DEFAULT 0,
                    is_active ${B()} DEFAULT ${pg() ? 'TRUE' : '1'},
                    default_has_inventory ${B()} DEFAULT ${pg() ? 'FALSE' : '0'},
                    default_has_tables ${B()} DEFAULT ${pg() ? 'FALSE' : '0'},
                    default_has_khata ${B()} DEFAULT ${pg() ? 'FALSE' : '0'},
                    default_has_token ${B()} DEFAULT ${pg() ? 'FALSE' : '0'},
                    created_at ${T()} DEFAULT CURRENT_TIMESTAMP,
                    updated_at ${T()} DEFAULT CURRENT_TIMESTAMP
                )`,
                `CREATE TABLE IF NOT EXISTS shop_types (
                    id TEXT PRIMARY KEY,
                    business_category_id TEXT NOT NULL REFERENCES business_categories(id) ON DELETE RESTRICT,
                    code TEXT NOT NULL UNIQUE,
                    name TEXT NOT NULL,
                    name_i18n ${J()} DEFAULT '{}',
                    description TEXT DEFAULT '',
                    description_i18n ${J()} DEFAULT '{}',
                    icon TEXT DEFAULT '',
                    image_url TEXT DEFAULT '',
                    sort_order INTEGER DEFAULT 0,
                    is_active ${B()} DEFAULT ${pg() ? 'TRUE' : '1'},
                    show_at_signup ${B()} DEFAULT ${pg() ? 'TRUE' : '1'},
                    has_inventory ${B()} DEFAULT ${pg() ? 'FALSE' : '0'},
                    has_tables ${B()} DEFAULT ${pg() ? 'FALSE' : '0'},
                    has_khata ${B()} DEFAULT ${pg() ? 'FALSE' : '0'},
                    has_token ${B()} DEFAULT ${pg() ? 'FALSE' : '0'},
                    legacy_table TEXT,
                    deleted_at ${T()},
                    created_at ${T()} DEFAULT CURRENT_TIMESTAMP,
                    updated_at ${T()} DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE (id, business_category_id)
                )`,
                `CREATE TABLE IF NOT EXISTS product_groups (
                    id TEXT PRIMARY KEY,
                    business_category_id TEXT NOT NULL REFERENCES business_categories(id) ON DELETE RESTRICT,
                    shop_type_id TEXT,
                    code TEXT NOT NULL,
                    name TEXT NOT NULL,
                    name_i18n ${J()} DEFAULT '{}',
                    icon TEXT DEFAULT '',
                    keywords ${J()} DEFAULT '[]',
                    match_order INTEGER DEFAULT 0,
                    sort_order INTEGER DEFAULT 0,
                    is_fallback ${B()} DEFAULT ${pg() ? 'FALSE' : '0'},
                    is_active ${B()} DEFAULT ${pg() ? 'TRUE' : '1'},
                    created_at ${T()} DEFAULT CURRENT_TIMESTAMP,
                    updated_at ${T()} DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (shop_type_id, business_category_id) REFERENCES shop_types(id, business_category_id) ON DELETE CASCADE
                )`,
                `CREATE TABLE IF NOT EXISTS catalog_products (
                    id TEXT PRIMARY KEY,
                    business_category_id TEXT NOT NULL REFERENCES business_categories(id) ON DELETE RESTRICT,
                    scope TEXT NOT NULL DEFAULT 'dedicated' CHECK (scope IN ('dedicated', 'common')),
                    product_group_id TEXT REFERENCES product_groups(id) ON DELETE SET NULL,
                    category TEXT DEFAULT 'General',
                    name TEXT NOT NULL,
                    name_i18n ${J()} DEFAULT '{}',
                    description TEXT DEFAULT '',
                    brand TEXT,
                    price ${pg() ? 'NUMERIC(10,2)' : 'REAL'} NOT NULL DEFAULT 0 CHECK (price >= 0),
                    unit TEXT,
                    gst_rate ${pg() ? 'NUMERIC(5,2)' : 'REAL'},
                    barcode TEXT,
                    barcode_type TEXT DEFAULT 'INTERNAL',
                    barcode_active ${B()} DEFAULT ${pg() ? 'TRUE' : '1'},
                    image_url TEXT DEFAULT '',
                    sort_order INTEGER DEFAULT 0,
                    is_active ${B()} DEFAULT ${pg() ? 'TRUE' : '1'},
                    deleted_at ${T()},
                    legacy_table TEXT,
                    created_at ${T()} DEFAULT CURRENT_TIMESTAMP,
                    updated_at ${T()} DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE (id, business_category_id)
                )`,
                `CREATE TABLE IF NOT EXISTS product_shop_type_assignments (
                    product_id TEXT NOT NULL,
                    shop_type_id TEXT NOT NULL,
                    business_category_id TEXT NOT NULL,
                    sort_order INTEGER DEFAULT 0,
                    is_featured ${B()} DEFAULT ${pg() ? 'FALSE' : '0'},
                    created_at ${T()} DEFAULT CURRENT_TIMESTAMP,
                    PRIMARY KEY (shop_type_id, product_id),
                    FOREIGN KEY (product_id, business_category_id) REFERENCES catalog_products(id, business_category_id) ON DELETE CASCADE ON UPDATE CASCADE,
                    FOREIGN KEY (shop_type_id, business_category_id) REFERENCES shop_types(id, business_category_id) ON DELETE CASCADE ON UPDATE CASCADE
                )`
            ];
            for (const sql of statements) await query(sql);
        }
    },
    {
        version: '2026_12_v2_002_indexes',
        run: async () => {
            const statements = [
                'CREATE INDEX IF NOT EXISTS idx_shop_types_category ON shop_types (business_category_id, sort_order)',
                'CREATE UNIQUE INDEX IF NOT EXISTS uq_product_groups_code ON product_groups (business_category_id, shop_type_id, code)',
                'CREATE INDEX IF NOT EXISTS idx_product_groups_shop_type ON product_groups (shop_type_id, sort_order)',
                "CREATE INDEX IF NOT EXISTS idx_products_common ON catalog_products (business_category_id, sort_order) WHERE scope = 'common' AND deleted_at IS NULL",
                'CREATE INDEX IF NOT EXISTS idx_products_category ON catalog_products (business_category_id, is_active) WHERE deleted_at IS NULL',
                'CREATE INDEX IF NOT EXISTS idx_products_group ON catalog_products (product_group_id)',
                'CREATE INDEX IF NOT EXISTS idx_products_barcode ON catalog_products (barcode)',
                'CREATE INDEX IF NOT EXISTS idx_assign_shop_type_order ON product_shop_type_assignments (shop_type_id, sort_order)',
                'CREATE INDEX IF NOT EXISTS idx_assign_product ON product_shop_type_assignments (product_id)'
            ];
            for (const sql of statements) await query(sql);
            if (pg()) {
                // fast search over a big catalog; skipped quietly when the extension is not allowed
                try {
                    await query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
                    await query('CREATE INDEX IF NOT EXISTS idx_products_name_trgm ON catalog_products USING gin (LOWER(name) gin_trgm_ops)');
                } catch (e) {
                    console.warn('⚠️ catalog v2: name search index skipped:', e.message);
                }
            }
        }
    },
    {
        version: '2026_12_v2_003_seed_and_backfill',
        run: async ({ log }) => {
            // 1. categories
            const catId = {};
            for (const c of SEED_CATEGORIES) {
                const have = await queryOne('SELECT id FROM business_categories WHERE code = ?', [c.code]);
                catId[c.code] = have?.id || uuidv4();
                if (!have) {
                    await query(
                        `INSERT INTO business_categories (id, code, name, name_i18n, description, icon, sort_order, is_active,
                            default_has_inventory, default_has_tables, default_has_khata, default_has_token)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [catId[c.code], c.code, c.name, json(c.name_i18n), c.description, c.icon, c.sort_order, bool(true),
                            bool(c.default_has_inventory), bool(c.default_has_tables), bool(c.default_has_khata), bool(c.default_has_token)]
                    );
                }
            }
            // 2. shop types (codes = today's shops.business_type)
            const typeRow = {};
            for (const s of SEED_SHOP_TYPES) {
                const have = await queryOne('SELECT id FROM shop_types WHERE code = ?', [s.code]);
                const id = have?.id || uuidv4();
                typeRow[s.code] = { id, category_id: catId[s.category], legacy_table: s.legacy_table };
                if (!have) {
                    await query(
                        `INSERT INTO shop_types (id, business_category_id, code, name, name_i18n, description, description_i18n, icon,
                            sort_order, is_active, show_at_signup, has_inventory, has_tables, has_khata, has_token, legacy_table)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [id, catId[s.category], s.code, s.name, json(s.name_i18n), s.description, json(s.description_i18n), s.icon,
                            s.sort_order, bool(true), bool(true), bool(s.has_inventory), bool(s.has_tables), bool(s.has_khata),
                            bool(s.has_token), s.legacy_table]
                    );
                }
            }
            // 3. menu groups, per shop type
            const groupsByType = {};
            for (const [code, groups] of Object.entries(SEED_PRODUCT_GROUPS)) {
                const t = typeRow[code];
                groupsByType[code] = [];
                for (const g of groups) {
                    const have = await queryOne('SELECT id FROM product_groups WHERE shop_type_id = ? AND code = ?', [t.id, g.code]);
                    const id = have?.id || uuidv4();
                    if (!have) {
                        await query(
                            `INSERT INTO product_groups (id, business_category_id, shop_type_id, code, name, name_i18n, icon, keywords,
                                match_order, sort_order, is_fallback, is_active)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                            [id, t.category_id, t.id, g.code, g.name, json(g.name_i18n), g.icon, JSON.stringify(g.keywords),
                                g.match_order, g.sort_order, bool(g.is_fallback), bool(true)]
                        );
                    }
                    groupsByType[code].push({ ...g, id });
                }
            }
            // 4. products: every row of the four old tables, keeping its id (shops' menus point at these ids), each one
            //    dedicated to its old shop type. kirana_store first: 42 of its ids are also in menu_items (the old
            //    admin list); those become one product.
            const order = ['kirana_grocery', 'small_business', 'clothing_garments', 'hotel_food'];
            let added = 0;
            let assigned = 0;
            for (const code of order) {
                const t = typeRow[code];
                const rows = await query(`SELECT * FROM ${t.legacy_table}`).catch(() => []);
                // sort_order 0: today's order (newest first, then barcode) holds until the admin orders products
                for (const r of rows || []) {
                    // the same rule the shops' catalog uses today (is_available only), so nothing appears or disappears
                    const active = truthy(r.is_available === undefined ? true : r.is_available);
                    const group = pickGroup(groupsByType[code], { category: r.category, name: r.name });
                    const res = await query(
                        `INSERT INTO catalog_products (id, business_category_id, scope, product_group_id, category, name, description,
                            brand, price, unit, gst_rate, barcode, barcode_type, barcode_active, image_url, sort_order, is_active,
                            legacy_table, created_at, updated_at)
                         VALUES (?, ?, 'dedicated', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT (id) DO NOTHING`,
                        [r.id, t.category_id, group?.id || null, r.category || 'General', r.name, r.description || '',
                            r.brand || null, Number(r.price) || 0, r.unit || null, r.gst_rate ?? null, r.barcode || null,
                            r.barcode_type || 'INTERNAL',
                            // unset stays unset: the shop type's default applies when read (on for inventory shops)
                            r.barcode_active === undefined || r.barcode_active === null ? null : bool(truthy(r.barcode_active)),
                            r.image_url || '', 0, bool(active), t.legacy_table,
                            r.created_at || new Date().toISOString(), r.updated_at || r.created_at || new Date().toISOString()]
                    );
                    if ((res?.rowCount ?? res?.changes ?? 0) > 0) added += 1;
                    // the product may already belong to another category (an id shared between two old tables): then it
                    // stays where it is and is not assigned across categories
                    const p = await queryOne('SELECT business_category_id FROM catalog_products WHERE id = ?', [r.id]);
                    if (p?.business_category_id === t.category_id) {
                        const a = await query(
                            `INSERT INTO product_shop_type_assignments (product_id, shop_type_id, business_category_id, sort_order)
                             VALUES (?, ?, ?, 0) ON CONFLICT DO NOTHING`,
                            [r.id, t.id, t.category_id]
                        );
                        if ((a?.rowCount ?? a?.changes ?? 0) > 0) assigned += 1;
                    }
                }
            }
            // the old admin list (menu_items without an owner): only rows that are not already products
            const globals = await query('SELECT * FROM menu_items WHERE user_id IS NULL').catch(() => []);
            const leftovers = [];
            for (const r of globals || []) {
                if (!(await queryOne('SELECT id FROM catalog_products WHERE id = ?', [r.id]))) leftovers.push(r.id);
            }
            log(`products added: ${added}, dedicated assignments: ${assigned}, old admin-list rows merged: ${(globals || []).length - leftovers.length}, left out: ${leftovers.length}`);
            if (leftovers.length) log(`  left out (no shop type known, still in menu_items): ${leftovers.slice(0, 10).join(', ')}${leftovers.length > 10 ? '…' : ''}`);
        }
    },
    {
        version: '2026_12_v2_004_shops',
        run: async ({ log }) => {
            try {
                await query(`ALTER TABLE shops ADD COLUMN shop_type_id TEXT${pg() ? ' REFERENCES shop_types(id) ON DELETE RESTRICT' : ''}`);
            } catch (e) {
                if (!/exists|duplicate/i.test(e.message || '')) throw e;
            }
            await query('CREATE INDEX IF NOT EXISTS idx_shops_shop_type ON shops (shop_type_id)');
            // the same aliases the API accepts today (models/Catalog.js)
            const aliases = {
                kirana_grocery: ['kirana_grocery', 'kirana', 'grocery'],
                clothing_garments: ['clothing_garments', 'clothing', 'garments'],
                hotel_food: ['hotel_food', 'hotel', 'restaurant']
            };
            let total = 0;
            for (const [code, names] of Object.entries(aliases)) {
                const r = await query(
                    `UPDATE shops SET shop_type_id = (SELECT id FROM shop_types WHERE code = ?)
                     WHERE shop_type_id IS NULL AND LOWER(TRIM(COALESCE(business_type, ''))) IN (${names.map(() => '?').join(', ')})`,
                    [code, ...names]
                );
                total += r?.rowCount ?? r?.changes ?? 0;
            }
            // everything else is a cafe / tea / snack shop today (the API's default)
            const r = await query(
                `UPDATE shops SET shop_type_id = (SELECT id FROM shop_types WHERE code = 'small_business') WHERE shop_type_id IS NULL`
            );
            total += r?.rowCount ?? r?.changes ?? 0;
            log(`shops linked to their shop type: ${total}`);
        }
    },
    {
        // a shop type can also show every product of other main categories, after its own (admin: "Also show products from")
        version: '2026_12_v2_005_linked_categories',
        run: async () => {
            await query(`CREATE TABLE IF NOT EXISTS shop_type_linked_categories (
                shop_type_id TEXT NOT NULL REFERENCES shop_types(id) ON DELETE CASCADE,
                business_category_id TEXT NOT NULL REFERENCES business_categories(id) ON DELETE CASCADE,
                sort_order INTEGER DEFAULT 0,
                created_at ${T()} DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (shop_type_id, business_category_id)
            )`);
        }
    },
    {
        // what a shop type shows after its own products, in one order: whole main categories (kind 'category') and
        // other shop types' products (kind 'shop_type': their dedicated ones plus their category's common ones).
        // Replaces shop_type_linked_categories, whose rows are copied here (that table is left as it is).
        version: '2026_12_v2_006_shop_type_links',
        run: async ({ log }) => {
            await query(`CREATE TABLE IF NOT EXISTS shop_type_links (
                shop_type_id TEXT NOT NULL REFERENCES shop_types(id) ON DELETE CASCADE,
                kind TEXT NOT NULL CHECK (kind IN ('category', 'shop_type')),
                source_id TEXT NOT NULL,
                sort_order INTEGER DEFAULT 0,
                created_at ${T()} DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (shop_type_id, kind, source_id)
            )`);
            const old = (await query('SELECT * FROM shop_type_linked_categories').catch(() => [])) || [];
            for (const r of old) {
                await query(
                    `INSERT INTO shop_type_links (shop_type_id, kind, source_id, sort_order) VALUES (?, 'category', ?, ?)
                     ON CONFLICT DO NOTHING`,
                    [r.shop_type_id, r.business_category_id, Number(r.sort_order) || 0]
                );
            }
            log(`category links copied: ${old.length}`);
        }
    }
];

/**
 * Applies the migrations not applied yet, in order, each once. dryRun: only says which would run.
 * Each migration is written to be safe to re-run (IF NOT EXISTS / ON CONFLICT DO NOTHING).
 */
export async function runCatalogV2Migrations({ dryRun = false, log = console.log } = {}) {
    await query(`CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at ${T()} DEFAULT CURRENT_TIMESTAMP)`);
    const done = new Set(((await query('SELECT version FROM schema_migrations')) || []).map((r) => r.version));
    const pending = MIGRATIONS.filter((m) => !done.has(m.version));
    if (!pending.length) { log('catalog v2: everything already applied'); return []; }
    for (const m of pending) {
        log(`${dryRun ? 'would apply' : 'applying'} ${m.version}`);
        if (dryRun) continue;
        await m.run({ log: (msg) => log(`  ${msg}`) });
        await query('INSERT INTO schema_migrations (version) VALUES (?)', [m.version]);
    }
    resetCatalogV2Cache();
    return pending.map((m) => m.version);
}
