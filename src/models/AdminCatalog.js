import { v4 as uuidv4 } from 'uuid';
import { query, queryOne, insert, isPostgres } from '../config/database.js';
import { mirrorLegacyProduct, loadShopTypes } from './CatalogV2.js';
import { catalogV2Enabled } from '../config/catalogV2.js';
import AdminCatalogV2 from './AdminCatalogV2.js';

// The ready-made product catalog, one table per shop category (the category a shop picks when its account is made).
// This is what shops browse and add from (models/Catalog.js), so the admin edits these same tables.
export const CATALOG_TYPES = {
    small_business: { table: 'small_business', bucket: 'small_business', prefix: 'SB-' },
    kirana_grocery: { table: 'kirana_store', bucket: 'kirana_store', prefix: 'KG-' },
    clothing_garments: { table: 'clothing_garments', bucket: 'clothing_garments', prefix: 'CG-' },
    hotel_food: { table: 'hotel_food', bucket: 'hotel_food', prefix: 'HOTEL-' }
};

// only the columns every one of the four tables has (the same ones the shops' catalog reads)
const COLUMNS = 'id, name, price, category, image_url, description, is_available, barcode, barcode_type, created_at, updated_at';

const bool = (v) => (isPostgres() ? Boolean(v) : (v ? 1 : 0));
let deletedColumnMigration;

const ensureDeletedColumns = () => {
    if (!deletedColumnMigration) {
        deletedColumnMigration = (async () => {
            for (const table of new Set(Object.values(CATALOG_TYPES).map(({ table }) => table))) {
                if (isPostgres()) {
                    await query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS deleted_at TEXT`);
                    continue;
                }
                try {
                    await query(`ALTER TABLE ${table} ADD COLUMN deleted_at TEXT`);
                } catch (err) {
                    if (!/duplicate column/i.test(err?.message || '')) throw err;
                }
            }
        })().catch((err) => {
            deletedColumnMigration = null;
            throw err;
        });
    }
    return deletedColumnMigration;
};

const row = (r, type) => ({
    id: r.id,
    name: r.name,
    price: Number(r.price) || 0,
    category: r.category || 'General',
    image_url: r.image_url || '',
    description: r.description || '',
    is_available: !(r.is_available === false || r.is_available === 0 || r.is_available === '0'),
    barcode: r.barcode || '',
    barcode_type: r.barcode_type || 'INTERNAL',
    business_type: type,
    created_at: r.created_at,
    updated_at: r.updated_at
});

const fail = (status, message) => Object.assign(new Error(message), { statusCode: status });

// ---- the dynamic catalog behind the same tabs (CATALOG_V2 on): what each of the four shop types sees there, its own
// products and its main category's common ones. Same row shape as the old tables, so the admin page works unchanged.
const useV2 = () => catalogV2Enabled();
// Any shop type the admin set up has a tab (the four old ones and every type added since: Tea Stall, Biryani Shop...).
const v2Type = async (type) => {
    const st = (await loadShopTypes({ fresh: true })).find((t) => t.code === type && !t.deleted);
    if (!st) throw fail(400, CATALOG_TYPES[type] ? 'This shop type is not in the catalog setup' : 'Unknown shop category');
    return st;
};
// barcode prefix for a product made in a tab: the old four keep theirs, others get one from the code (TS- for tea_stall)
const prefixFor = (type) => CATALOG_TYPES[type]?.prefix
    || `${String(type).split('_').map((w) => w[0] || '').join('').toUpperCase().slice(0, 4) || 'CP'}-`;
const v2Row = (p, type) => ({
    id: p.id,
    name: p.name,
    price: Number(p.price) || 0,
    category: p.category || 'General',
    image_url: p.image_url || '',
    description: p.description || '',
    is_available: Boolean(p.is_active),
    barcode: p.barcode || '',
    barcode_type: p.barcode_type || 'INTERNAL',
    business_type: type,
    created_at: p.created_at,
    updated_at: p.updated_at
});
const v2Body = (data) => {
    const out = {};
    for (const k of ['name', 'price', 'category', 'image_url', 'description', 'barcode', 'barcode_type']) {
        if (data[k] !== undefined) out[k] = data[k];
    }
    if (data.is_available !== undefined) out.is_active = Boolean(data.is_available);
    return out;
};

export default class AdminCatalog {
    static config(type) {
        const cfg = CATALOG_TYPES[type];
        if (!cfg) throw fail(400, 'Unknown shop category');
        return cfg;
    }

    /** like config, but with the dynamic catalog on any shop type is a tab (its images go to the shared bucket) */
    static async configFor(type) {
        if (CATALOG_TYPES[type]) return CATALOG_TYPES[type];
        if (!(await useV2())) throw fail(400, 'Unknown shop category');
        await v2Type(type);
        return { table: null, bucket: 'menu-item-images', prefix: prefixFor(type) };
    }

    /**
     * The admin page's tabs: one per shop type (dynamic catalog on), in the admin's order, with its product count;
     * the four old categories otherwise.
     */
    static async tabs() {
        if (await useV2()) {
            const types = (await loadShopTypes({ fresh: true })).filter((t) => !t.deleted && t.is_active !== false);
            const out = [];
            for (const st of types) {
                out.push({
                    id: st.code,
                    label: st.name,
                    icon: st.icon || '🏪',
                    category: st.category?.code || '',
                    category_name: st.category?.name || '',
                    count: (await AdminCatalogV2.listProducts({ shop_type_id: st.id, limit: 1 })).total
                });
            }
            return { dynamic: true, tabs: out };
        }
        const counts = await AdminCatalog.counts();
        const labels = { small_business: ['Cafe, Tea & Snacks', '☕'], kirana_grocery: ['Kirana / Grocery', '🛒'], clothing_garments: ['Cloth & Garments', '👗'], hotel_food: ['Hotel / Restaurant', '🍽️'] };
        return { dynamic: false, tabs: Object.keys(CATALOG_TYPES).map((id) => ({ id, label: labels[id][0], icon: labels[id][1], category: '', count: counts[id] || 0 })) };
    }

    /** number of products in each category, for the tabs */
    static async counts() {
        if (await useV2()) {
            const out = {};
            for (const type of Object.keys(CATALOG_TYPES)) {
                const st = await v2Type(type).catch(() => null);
                out[type] = st ? (await AdminCatalogV2.listProducts({ shop_type_id: st.id, limit: 1 })).total : 0;
            }
            return out;
        }
        await ensureDeletedColumns();
        const out = {};
        for (const [type, { table }] of Object.entries(CATALOG_TYPES)) {
            const r = await queryOne(`SELECT COUNT(*) AS total FROM ${table} WHERE deleted_at IS NULL`).catch(() => null);
            out[type] = Number(r?.total || r?.count || 0);
        }
        return out;
    }

    static async list(type, { search = '', category = 'all', status = 'all', page = 1, limit = 50 } = {}) {
        if (await useV2()) {
            const st = await v2Type(type);
            const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200);
            const res = await AdminCatalogV2.listProducts({
                shop_type_id: st.id, search, text_category: category,
                status: status === 'active' ? 'active' : status === 'inactive' ? 'hidden' : 'all',
                page, limit: safeLimit
            });
            const cats = await query(
                `SELECT DISTINCT p.category FROM catalog_products p
                 WHERE p.deleted_at IS NULL AND p.category IS NOT NULL
                   AND (EXISTS (SELECT 1 FROM product_shop_type_assignments a WHERE a.product_id = p.id AND a.shop_type_id = ?)
                        OR (p.scope = 'common' AND p.business_category_id = ?))
                 ORDER BY p.category`,
                [st.id, st.business_category_id]
            ).catch(() => []);
            return {
                items: res.items.map((p) => v2Row(p, type)),
                total: res.total,
                page: res.page,
                limit: safeLimit,
                totalPages: res.pages,
                categories: (cats || []).map((c) => c.category).filter(Boolean)
            };
        }
        await ensureDeletedColumns();
        const { table } = AdminCatalog.config(type);
        let where = ' WHERE deleted_at IS NULL';
        const params = [];
        if (search.trim()) {
            where += ' AND (LOWER(name) LIKE LOWER(?) OR LOWER(category) LIKE LOWER(?) OR LOWER(barcode) LIKE LOWER(?))';
            const q = `%${search.trim()}%`;
            params.push(q, q, q);
        }
        if (category && category !== 'all') {
            where += ' AND LOWER(category) = LOWER(?)';
            params.push(category.trim());
        }
        if (status === 'active') where += ' AND (is_available IS NOT FALSE)';
        if (status === 'inactive') where += ' AND (is_available IS FALSE)';

        const total = Number((await queryOne(`SELECT COUNT(*) AS total FROM ${table}${where}`, params))?.total || 0);
        const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200);
        const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
        const rows = await query(
            `SELECT ${COLUMNS} FROM ${table}${where} ORDER BY created_at DESC LIMIT ${safeLimit} OFFSET ${(safePage - 1) * safeLimit}`,
            params
        );
        const cats = await query(`SELECT DISTINCT category FROM ${table} WHERE category IS NOT NULL AND deleted_at IS NULL ORDER BY category`).catch(() => []);
        return {
            items: (rows || []).map((r) => row(r, type)),
            total,
            page: safePage,
            limit: safeLimit,
            totalPages: Math.ceil(total / safeLimit) || 1,
            categories: (cats || []).map((c) => c.category).filter(Boolean)
        };
    }

    static async find(type, id) {
        if (await useV2()) {
            await v2Type(type);
            const p = await AdminCatalogV2.findProduct(id);
            return p ? v2Row(p, type) : null;
        }
        await ensureDeletedColumns();
        const { table } = AdminCatalog.config(type);
        const r = await queryOne(`SELECT ${COLUMNS} FROM ${table} WHERE id = ? AND deleted_at IS NULL`, [id]);
        return r ? row(r, type) : null;
    }

    static async nextBarcode(type) {
        const { table, prefix } = AdminCatalog.config(type);
        for (let i = 0; i < 20; i++) {
            const code = `${prefix}${String(Date.now() + i).slice(-8)}`;
            const taken = await queryOne(`SELECT id FROM ${table} WHERE barcode = ?`, [code]);
            if (!taken) return code;
        }
        return `${prefix}${uuidv4().slice(0, 8).toUpperCase()}`;
    }

    static async create(type, data) {
        if (await useV2()) {
            const st = await v2Type(type);
            let barcode = String(data.barcode || '').trim();
            if (!barcode) {
                // a barcode of its own, as the old tables gave every new item
                const prefix = prefixFor(type);
                for (let i = 0; i < 20 && !barcode; i++) {
                    const code = `${prefix}${String(Date.now() + i).slice(-8)}`;
                    if (!(await queryOne('SELECT id FROM catalog_products WHERE barcode = ?', [code]))) barcode = code;
                }
            }
            const p = await AdminCatalogV2.saveProduct(null, {
                ...v2Body({ ...data, barcode, barcode_type: data.barcode_type || (data.barcode ? 'EAN' : 'INTERNAL') }),
                is_active: data.is_available !== false,
                business_category_id: st.business_category_id,
                scope: 'dedicated',
                shop_type_ids: [st.id]
            });
            return v2Row(p, type);
        }
        const { table } = AdminCatalog.config(type);
        const same = await queryOne(`SELECT id FROM ${table} WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))`, [data.name]);
        if (same) throw fail(400, `Item with name "${data.name}" already exists in this category.`);
        let barcode = (data.barcode || '').trim();
        if (barcode) {
            const taken = await queryOne(`SELECT id FROM ${table} WHERE barcode = ?`, [barcode]);
            if (taken) throw fail(400, `Barcode "${barcode}" is already assigned to another item.`);
        } else {
            barcode = await AdminCatalog.nextBarcode(type);
        }
        const now = new Date().toISOString();
        const item = {
            id: uuidv4(),
            name: data.name,
            price: data.price,
            category: data.category || 'General',
            image_url: data.image_url || '',
            description: data.description || '',
            is_available: bool(data.is_available !== false),
            barcode,
            barcode_type: (data.barcode_type || (data.barcode ? 'EAN' : 'INTERNAL')).toUpperCase(),
            business_type: type,
            created_at: now,
            updated_at: now
        };
        await insert(table, item);
        await mirrorLegacyProduct(table, item.id); // keeps the dynamic catalog's copy in step
        return AdminCatalog.find(type, item.id);
    }

    static async update(type, id, data) {
        if (await useV2()) {
            await v2Type(type);
            const p = await AdminCatalogV2.saveProduct(id, v2Body(data));
            return p ? v2Row(p, type) : null;
        }
        const { table } = AdminCatalog.config(type);
        const existing = await AdminCatalog.find(type, id);
        if (!existing) return null;
        if (data.name !== undefined) {
            const same = await queryOne(`SELECT id FROM ${table} WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND id <> ?`, [data.name, id]);
            if (same) throw fail(400, `Item with name "${data.name}" already exists in this category.`);
        }
        if (data.barcode) {
            const taken = await queryOne(`SELECT id FROM ${table} WHERE barcode = ? AND id <> ?`, [data.barcode, id]);
            if (taken) throw fail(400, `Barcode "${data.barcode}" is already assigned to another item.`);
        }
        const set = {};
        for (const k of ['name', 'price', 'category', 'image_url', 'description', 'barcode', 'barcode_type']) {
            if (data[k] !== undefined) set[k] = data[k];
        }
        if (data.is_available !== undefined) set.is_available = bool(data.is_available);
        set.updated_at = new Date().toISOString();
        const keys = Object.keys(set);
        await query(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => set[k]), id]);
        await mirrorLegacyProduct(table, id);
        return AdminCatalog.find(type, id);
    }

    /**
     * Shops that already added the product keep it (their menu and past bills point at this row), so it is only hidden
     * from the catalog then; otherwise it is deleted.
     */
    static async remove(type, id) {
        if (await useV2()) {
            await v2Type(type);
            return AdminCatalogV2.removeProduct(id);
        }
        const { table } = AdminCatalog.config(type);
        const existing = await AdminCatalog.find(type, id);
        if (!existing) return { deleted: false };
        const ref = await queryOne('SELECT COUNT(*) AS cnt FROM user_menu_items WHERE menu_item_id = ?', [id]);
        const shopsUsing = Number(ref?.cnt || ref?.count || 0);
        if (shopsUsing > 0) {
            const now = new Date().toISOString();
            await query(`UPDATE ${table} SET is_available = ?, deleted_at = ?, updated_at = ? WHERE id = ?`, [bool(false), now, now, id]);
            await mirrorLegacyProduct(table, id);
            return { deleted: true, softDeleted: true, shopsUsing };
        }
        await query(`DELETE FROM ${table} WHERE id = ?`, [id]);
        await mirrorLegacyProduct(table, id);
        return { deleted: true, softDeleted: false, shopsUsing: 0 };
    }
}
