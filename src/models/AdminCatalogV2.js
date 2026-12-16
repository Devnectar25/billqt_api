import { v4 as uuidv4 } from 'uuid';
import { query, queryOne, isPostgres } from '../config/database.js';
import { catalogV2TablesReady, shopTypeLinksReady, pickGroup, ensureCatalogAliases, cleanAliases } from '../config/catalogV2.js';
import { loadShopTypes, clearShopTypesCache, productGroupsFor } from './CatalogV2.js';

// Admin side of the dynamic catalog (docs/multi-business-architecture.md §6): business categories, shop types, product
// groups, products and which shop types each product is dedicated to. Nothing is hard-deleted that a shop or a menu
// still uses; such rows are switched off instead.

const bool = (v) => (isPostgres() ? Boolean(v) : (v ? 1 : 0));
const truthy = (v) => !(v === false || v === 0 || v === '0' || v === 'false' || v === null || v === undefined);
const json = (v) => JSON.stringify(v ?? {});
const parseJson = (v, fallback) => {
    if (v === null || v === undefined || v === '') return fallback;
    if (typeof v === 'object') return v;
    try { return JSON.parse(v); } catch (_) { return fallback; }
};
const now = () => new Date().toISOString();
const fail = (status, message) => Object.assign(new Error(message), { statusCode: status });
const count = (r) => Number(r?.n ?? r?.count ?? 0);

const CODE_RE = /^[a-z][a-z0-9_]{1,39}$/;
const text = (v, max) => String(v ?? '').trim().slice(0, max);
const i18n = (v) => {
    const o = parseJson(v, {});
    const out = {};
    for (const [k, val] of Object.entries(o || {})) if (/^[a-z]{2}$/.test(k) && val) out[k] = String(val).slice(0, 150);
    return out;
};
const codeFrom = (raw, name) => {
    const code = text(raw || name, 60).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
    if (!CODE_RE.test(code)) throw fail(400, 'Code must start with a letter and use only a-z, 0-9 and _ (2-40 characters).');
    return code;
};
const intOr = (v, d = 0) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : d);

async function ready() {
    if (!(await catalogV2TablesReady())) {
        throw fail(409, 'The dynamic catalog is not set up yet. Run `npm run catalog:migrate` on the API first.');
    }
    await ensureCatalogAliases();
}

const categoryRow = (r) => ({
    id: r.id, code: r.code, name: r.name, name_i18n: parseJson(r.name_i18n, {}), description: r.description || '',
    icon: r.icon || '', sort_order: Number(r.sort_order) || 0, is_active: truthy(r.is_active),
    defaults: {
        inventory: truthy(r.default_has_inventory), tables: truthy(r.default_has_tables),
        khata: truthy(r.default_has_khata), token: truthy(r.default_has_token)
    }
});

const productRow = (r, assignments = []) => ({
    id: r.id,
    business_category_id: r.business_category_id,
    scope: r.scope,
    product_group_id: r.product_group_id || null,
    category: r.category || 'General',
    name: r.name,
    name_i18n: parseJson(r.name_i18n, {}),
    description: r.description || '',
    aliases: r.aliases || '',
    brand: r.brand || '',
    price: Number(r.price) || 0,
    unit: r.unit || null,
    gst_rate: r.gst_rate === null || r.gst_rate === undefined ? null : Number(r.gst_rate),
    barcode: r.barcode || '',
    barcode_type: r.barcode_type || 'INTERNAL',
    image_url: r.image_url || '',
    sort_order: Number(r.sort_order) || 0,
    is_active: truthy(r.is_active),
    legacy_table: r.legacy_table || null,
    shops_using: r.shops_using === undefined ? undefined : Number(r.shops_using) || 0,
    assignments,
    created_at: r.created_at,
    updated_at: r.updated_at
});

// A product edited here that came from one of the old tables is written back there too (name, price, picture…), so
// switching CATALOG_V2 off again shows the same catalog. Best effort: the new table is the one saved to.
async function writeBack(p) {
    if (!p?.legacy_table) return;
    try {
        await query(
            `UPDATE ${p.legacy_table} SET name = ?, price = ?, category = ?, image_url = ?, description = ?, barcode = ?,
                is_available = ?, updated_at = ? WHERE id = ?`,
            [p.name, Number(p.price) || 0, p.category || 'General', p.image_url || '', p.description || '', p.barcode || null,
                bool(truthy(p.is_active) && !p.deleted_at), now(), p.id]
        );
    } catch (e) {
        console.warn(`⚠️ catalog v2: could not update ${p.legacy_table}/${p.id}:`, e.message);
    }
}

export default class AdminCatalogV2 {
    // ------------------------------------------------------------ overview

    /** categories with their shop types (shop counts, product counts) and each type's groups */
    static async overview() {
        await ready();
        const cats = ((await query('SELECT * FROM business_categories ORDER BY sort_order, name')) || []).map(categoryRow);
        const types = await loadShopTypes({ fresh: true });
        const shops = (await query(
            `SELECT st.id, COUNT(s.id) AS n FROM shop_types st
             LEFT JOIN shops s ON s.shop_type_id = st.id OR (s.shop_type_id IS NULL AND LOWER(s.business_type) = st.code)
             GROUP BY st.id`
        )) || [];
        const shopCount = new Map(shops.map((r) => [r.id, count(r)]));
        const dedicated = (await query(
            `SELECT a.shop_type_id, COUNT(*) AS n FROM product_shop_type_assignments a
             JOIN catalog_products p ON p.id = a.product_id WHERE p.deleted_at IS NULL GROUP BY a.shop_type_id`
        )) || [];
        const dedicatedCount = new Map(dedicated.map((r) => [r.shop_type_id, count(r)]));
        const common = (await query(
            "SELECT business_category_id, COUNT(*) AS n FROM catalog_products WHERE scope = 'common' AND deleted_at IS NULL GROUP BY business_category_id"
        )) || [];
        const commonCount = new Map(common.map((r) => [r.business_category_id, count(r)]));
        const all = (await query(
            'SELECT business_category_id, COUNT(*) AS n FROM catalog_products WHERE deleted_at IS NULL AND is_active GROUP BY business_category_id'
        )) || [];
        const allCount = new Map(all.map((r) => [r.business_category_id, count(r)]));
        const out = [];
        for (const c of cats) {
            const list = [];
            for (const t of types.filter((x) => x.business_category_id === c.id && !x.deleted)) {
                list.push({
                    ...t,
                    category: undefined,
                    shops: shopCount.get(t.id) || 0,
                    dedicated_products: dedicatedCount.get(t.id) || 0,
                    groups: await productGroupsFor(t.id, { all: true })
                });
            }
            out.push({ ...c, common_products: commonCount.get(c.id) || 0, active_products: allCount.get(c.id) || 0, shop_types: list });
        }
        return { categories: out, links_ready: await shopTypeLinksReady() };
    }

    // ------------------------------------------------------------ business categories

    static async saveCategory(id, body) {
        await ready();
        const existing = id ? await queryOne('SELECT * FROM business_categories WHERE id = ?', [id]) : null;
        if (id && !existing) return null;
        const name = body.name !== undefined ? text(body.name, 80) : existing?.name;
        if (!name) throw fail(400, 'Name is required');
        const code = existing ? existing.code : codeFrom(body.code, name);
        if (!existing && (await queryOne('SELECT id FROM business_categories WHERE code = ?', [code]))) {
            throw fail(400, `A category with the code "${code}" already exists.`);
        }
        const d = body.defaults || {};
        const val = (k, col) => (d[k] !== undefined ? bool(truthy(d[k])) : bool(truthy(existing?.[col])));
        const row = {
            name,
            name_i18n: json(body.name_i18n !== undefined ? i18n(body.name_i18n) : parseJson(existing?.name_i18n, {})),
            description: body.description !== undefined ? text(body.description, 300) : existing?.description || '',
            icon: body.icon !== undefined ? text(body.icon, 16) : existing?.icon || '',
            sort_order: body.sort_order !== undefined ? intOr(body.sort_order) : Number(existing?.sort_order) || 0,
            is_active: body.is_active !== undefined ? bool(truthy(body.is_active)) : bool(existing ? truthy(existing.is_active) : true),
            default_has_inventory: val('inventory', 'default_has_inventory'),
            default_has_tables: val('tables', 'default_has_tables'),
            default_has_khata: val('khata', 'default_has_khata'),
            default_has_token: val('token', 'default_has_token'),
            updated_at: now()
        };
        const keys = Object.keys(row);
        if (existing) {
            await query(`UPDATE business_categories SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => row[k]), id]);
        } else {
            id = uuidv4();
            await query(
                `INSERT INTO business_categories (id, code, ${keys.join(', ')}) VALUES (?, ?, ${keys.map(() => '?').join(', ')})`,
                [id, code, ...keys.map((k) => row[k])]
            );
        }
        clearShopTypesCache();
        return categoryRow(await queryOne('SELECT * FROM business_categories WHERE id = ?', [id]));
    }

    // ------------------------------------------------------------ shop types

    static async saveShopType(id, body) {
        await ready();
        const existing = id ? await queryOne('SELECT * FROM shop_types WHERE id = ? AND deleted_at IS NULL', [id]) : null;
        if (id && !existing) return null;
        const name = body.name !== undefined ? text(body.name, 80) : existing?.name;
        if (!name) throw fail(400, 'Name is required');

        // the category is fixed once shops or products use the type (their products would cross categories)
        const categoryId = existing ? existing.business_category_id : text(body.business_category_id, 64);
        const category = await queryOne('SELECT * FROM business_categories WHERE id = ?', [categoryId]);
        if (!category) throw fail(400, 'Choose a main category');
        if (existing && body.business_category_id && body.business_category_id !== existing.business_category_id) {
            throw fail(400, 'The main category of a shop type cannot be changed. Add a new shop type instead.');
        }
        const code = existing ? existing.code : codeFrom(body.code, name);
        if (!existing && (await queryOne('SELECT id FROM shop_types WHERE code = ?', [code]))) {
            throw fail(400, `A shop type with the code "${code}" already exists.`);
        }

        // a new type starts with its category's features; the admin can change them
        const f = body.features || {};
        const feature = (k, col, defCol) => {
            if (f[k] !== undefined) return bool(truthy(f[k]));
            return bool(truthy(existing ? existing[col] : category[defCol]));
        };
        const row = {
            name,
            name_i18n: json(body.name_i18n !== undefined ? i18n(body.name_i18n) : parseJson(existing?.name_i18n, {})),
            description: body.description !== undefined ? text(body.description, 300) : existing?.description || '',
            description_i18n: json(body.description_i18n !== undefined ? i18n(body.description_i18n) : parseJson(existing?.description_i18n, {})),
            icon: body.icon !== undefined ? text(body.icon, 16) : existing?.icon || '',
            image_url: body.image_url !== undefined ? text(body.image_url, 500) : existing?.image_url || '',
            sort_order: body.sort_order !== undefined ? intOr(body.sort_order) : Number(existing?.sort_order) || 0,
            is_active: body.is_active !== undefined ? bool(truthy(body.is_active)) : bool(existing ? truthy(existing.is_active) : true),
            show_at_signup: body.show_at_signup !== undefined ? bool(truthy(body.show_at_signup)) : bool(existing ? truthy(existing.show_at_signup) : true),
            has_inventory: feature('inventory', 'has_inventory', 'default_has_inventory'),
            has_tables: feature('tables', 'has_tables', 'default_has_tables'),
            has_khata: feature('khata', 'has_khata', 'default_has_khata'),
            has_token: feature('token', 'has_token', 'default_has_token'),
            updated_at: now()
        };
        const keys = Object.keys(row);
        if (existing) {
            await query(`UPDATE shop_types SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => row[k]), id]);
        } else {
            id = uuidv4();
            await query(
                `INSERT INTO shop_types (id, business_category_id, code, ${keys.join(', ')}) VALUES (?, ?, ?, ${keys.map(() => '?').join(', ')})`,
                [id, categoryId, code, ...keys.map((k) => row[k])]
            );
            // a new type gets one catch-all group, so its menu has somewhere to put every product
            await query(
                `INSERT INTO product_groups (id, business_category_id, shop_type_id, code, name, icon, keywords, match_order, sort_order, is_fallback, is_active)
                 VALUES (?, ?, ?, 'others', 'Others', '📦', '[]', 999, 999, ?, ?)`,
                [uuidv4(), categoryId, id, bool(true), bool(true)]
            );
        }
        if (body.links !== undefined) await AdminCatalogV2.setLinks(id, categoryId, body.links);
        else if (body.linked_category_ids !== undefined) {
            await AdminCatalogV2.setLinks(id, categoryId, (body.linked_category_ids || []).map((v) => ({ kind: 'category', id: v })));
        }
        clearShopTypesCache();
        return (await loadShopTypes({ fresh: true })).find((t) => t.id === id) || null;
    }

    /**
     * What this shop type also shows after its own products, in this order: whole main categories
     * ({ kind: 'category', id }) and other shop types' products ({ kind: 'shop_type', id }). Only links are stored:
     * no product is copied or changed.
     */
    static async setLinks(shopTypeId, ownCategoryId, links) {
        if (!(await shopTypeLinksReady())) {
            throw fail(409, 'Showing other categories needs the latest catalog migration. Run `npm run catalog:migrate` on the API first.');
        }
        const seen = new Set();
        const wanted = [];
        for (const l of Array.isArray(links) ? links : []) {
            const kind = l?.kind === 'shop_type' ? 'shop_type' : (l?.kind === 'category' ? 'category' : null);
            const id = text(l?.id, 64);
            if (!kind || !id || seen.has(`${kind}:${id}`)) continue;
            if ((kind === 'category' && id === ownCategoryId) || (kind === 'shop_type' && id === shopTypeId)) continue;
            seen.add(`${kind}:${id}`);
            wanted.push({ kind, id });
        }
        if (wanted.length > 30) throw fail(400, 'Choose at most 30.');
        for (const l of wanted) {
            const ok = l.kind === 'category'
                ? await queryOne('SELECT id FROM business_categories WHERE id = ?', [l.id])
                : await queryOne('SELECT id FROM shop_types WHERE id = ? AND deleted_at IS NULL', [l.id]);
            if (!ok) throw fail(400, `One of the chosen ${l.kind === 'category' ? 'main categories' : 'shop types'} no longer exists.`);
        }
        await query('DELETE FROM shop_type_links WHERE shop_type_id = ?', [shopTypeId]);
        for (const [i, l] of wanted.entries()) {
            await query('INSERT INTO shop_type_links (shop_type_id, kind, source_id, sort_order) VALUES (?, ?, ?, ?)', [shopTypeId, l.kind, l.id, i]);
        }
    }

    /**
     * soft delete. When shops use the type, moveTo (another shop type's id) is required: those shops are moved to it
     * first (their menus, bills and settings stay as they are). Returns the moved shops' owner ids.
     */
    static async removeShopType(id, { moveTo = '' } = {}) {
        await ready();
        const st = await queryOne('SELECT * FROM shop_types WHERE id = ? AND deleted_at IS NULL', [id]);
        if (!st) return { deleted: false };
        const usedWhere = 'shop_type_id = ? OR LOWER(business_type) = ?';
        const used = count(await queryOne(`SELECT COUNT(*) AS n FROM shops WHERE ${usedWhere}`, [id, st.code]));
        let moved = [];
        if (used > 0) {
            const targetId = text(moveTo, 64);
            if (!targetId) {
                throw fail(409, `${used} shop${used === 1 ? ' uses' : 's use'} this shop type. Choose the shop type to move ${used === 1 ? 'it' : 'them'} to, or switch it off instead.`);
            }
            if (targetId === id) throw fail(400, 'Choose a different shop type to move the shops to.');
            const target = await queryOne('SELECT * FROM shop_types WHERE id = ? AND deleted_at IS NULL', [targetId]);
            if (!target) throw fail(400, 'The shop type to move the shops to no longer exists.');
            moved = (await query(`SELECT user_id FROM shops WHERE ${usedWhere}`, [id, st.code])).map((r) => r.user_id).filter(Boolean);
            await query(`UPDATE shops SET shop_type_id = ?, business_type = ? WHERE ${usedWhere}`, [target.id, target.code, id, st.code]);
        }
        await query('UPDATE shop_types SET deleted_at = ?, is_active = ?, show_at_signup = ?, updated_at = ? WHERE id = ?', [now(), bool(false), bool(false), now(), id]);
        await query('DELETE FROM product_shop_type_assignments WHERE shop_type_id = ?', [id]);
        clearShopTypesCache();
        return { deleted: true, moved_shops: moved.length, moved_user_ids: moved };
    }

    // ------------------------------------------------------------ product groups (per shop type)

    static async saveGroup(id, body) {
        await ready();
        const existing = id ? await queryOne('SELECT * FROM product_groups WHERE id = ?', [id]) : null;
        if (id && !existing) return null;
        const shopTypeId = existing ? existing.shop_type_id : text(body.shop_type_id, 64);
        const st = await queryOne('SELECT * FROM shop_types WHERE id = ? AND deleted_at IS NULL', [shopTypeId]);
        if (!st) throw fail(400, 'Choose a shop type');
        const name = body.name !== undefined ? text(body.name, 60) : existing?.name;
        if (!name) throw fail(400, 'Name is required');
        const code = existing ? existing.code : codeFrom(body.code, name);
        if (!existing && (await queryOne('SELECT id FROM product_groups WHERE shop_type_id = ? AND code = ?', [shopTypeId, code]))) {
            throw fail(400, `This shop type already has a group with the code "${code}".`);
        }
        let keywords = existing ? parseJson(existing.keywords, []) : [];
        if (body.keywords !== undefined) {
            const list = Array.isArray(body.keywords) ? body.keywords : String(body.keywords || '').split(',');
            keywords = [...new Set(list.map((k) => String(k).trim().toLowerCase()).filter(Boolean).map((k) => k.slice(0, 40)))].slice(0, 200);
        }
        const isFallback = body.is_fallback !== undefined ? truthy(body.is_fallback) : truthy(existing?.is_fallback);
        const row = {
            name,
            name_i18n: json(body.name_i18n !== undefined ? i18n(body.name_i18n) : parseJson(existing?.name_i18n, {})),
            icon: body.icon !== undefined ? text(body.icon, 16) : existing?.icon || '',
            keywords: JSON.stringify(keywords),
            match_order: body.match_order !== undefined ? intOr(body.match_order) : Number(existing?.match_order) || 0,
            sort_order: body.sort_order !== undefined ? intOr(body.sort_order) : Number(existing?.sort_order) || 0,
            is_fallback: bool(isFallback),
            is_active: body.is_active !== undefined ? bool(truthy(body.is_active)) : bool(existing ? truthy(existing.is_active) : true),
            updated_at: now()
        };
        const keys = Object.keys(row);
        if (existing) {
            await query(`UPDATE product_groups SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => row[k]), id]);
        } else {
            id = uuidv4();
            await query(
                `INSERT INTO product_groups (id, business_category_id, shop_type_id, code, ${keys.join(', ')}) VALUES (?, ?, ?, ?, ${keys.map(() => '?').join(', ')})`,
                [id, st.business_category_id, shopTypeId, code, ...keys.map((k) => row[k])]
            );
        }
        // one catch-all group per shop type
        if (isFallback) await query('UPDATE product_groups SET is_fallback = ? WHERE shop_type_id = ? AND id <> ?', [bool(false), shopTypeId, id]);
        return (await productGroupsFor(shopTypeId, { all: true })).find((g) => g.id === id) || null;
    }

    /** a group's products move to "no group" (the app then places them by name); the catch-all group stays */
    static async removeGroup(id) {
        await ready();
        const g = await queryOne('SELECT * FROM product_groups WHERE id = ?', [id]);
        if (!g) return { deleted: false };
        if (truthy(g.is_fallback)) throw fail(400, 'This is the shop type\'s catch-all group. Make another group the catch-all first.');
        await query('UPDATE catalog_products SET product_group_id = NULL, updated_at = ? WHERE product_group_id = ?', [now(), id]);
        await query('DELETE FROM product_groups WHERE id = ?', [id]);
        return { deleted: true };
    }

    // ------------------------------------------------------------ products

    static async listProducts({ category_id = '', exclude_category_id = '', shop_type_id = '', scope = 'all', search = '', status = 'all', text_category = '', page = 1, limit = 50 } = {}) {
        await ready();
        const where = ['p.deleted_at IS NULL'];
        const params = [];
        if (category_id) { where.push('p.business_category_id = ?'); params.push(category_id); }
        // "add from other categories": every main category but this one
        if (exclude_category_id) { where.push('p.business_category_id <> ?'); params.push(exclude_category_id); }
        if (shop_type_id) {
            // what that shop type shows: its dedicated products, plus the category's common ones
            where.push(`(EXISTS (SELECT 1 FROM product_shop_type_assignments a WHERE a.product_id = p.id AND a.shop_type_id = ?)
                         OR (p.scope = 'common' AND p.business_category_id = (SELECT business_category_id FROM shop_types WHERE id = ?)))`);
            params.push(shop_type_id, shop_type_id);
        }
        if (scope === 'common' || scope === 'dedicated') { where.push('p.scope = ?'); params.push(scope); }
        if (text_category && text_category !== 'all') { where.push('LOWER(p.category) = LOWER(?)'); params.push(String(text_category).trim()); }
        if (status === 'active') where.push('p.is_active');
        if (status === 'hidden') where.push('NOT p.is_active');
        if (String(search).trim()) {
            const q = `%${String(search).trim()}%`;
            where.push("(LOWER(p.name) LIKE LOWER(?) OR LOWER(p.category) LIKE LOWER(?) OR LOWER(p.barcode) LIKE LOWER(?) OR LOWER(COALESCE(p.aliases, '')) LIKE LOWER(?))");
            params.push(q, q, q, q);
        }
        const size = Math.min(200, Math.max(1, intOr(limit, 50)));
        const pageNo = Math.max(1, intOr(page, 1));
        const total = count(await queryOne(`SELECT COUNT(*) AS n FROM catalog_products p WHERE ${where.join(' AND ')}`, params));
        let order = 'p.scope DESC, p.sort_order, LOWER(p.name)';
        if (shop_type_id) {
            order = `CASE WHEN EXISTS (SELECT 1 FROM product_shop_type_assignments a WHERE a.product_id = p.id AND a.shop_type_id = ?) THEN 0 ELSE 1 END,
                     COALESCE((SELECT a.sort_order FROM product_shop_type_assignments a WHERE a.product_id = p.id AND a.shop_type_id = ?), p.sort_order),
                     LOWER(p.name)`;
        }
        const rows = (await query(
            `SELECT p.*, (SELECT COUNT(*) FROM user_menu_items u WHERE u.menu_item_id = p.id) AS shops_using
             FROM catalog_products p WHERE ${where.join(' AND ')}
             ORDER BY ${order} LIMIT ? OFFSET ?`,
            [...params, ...(shop_type_id ? [shop_type_id, shop_type_id] : []), size, (pageNo - 1) * size]
        )) || [];
        const ids = rows.map((r) => r.id);
        const assigned = ids.length
            ? (await query(
                `SELECT a.product_id, a.shop_type_id, a.sort_order, st.code, st.name FROM product_shop_type_assignments a
                 JOIN shop_types st ON st.id = a.shop_type_id WHERE a.product_id IN (${ids.map(() => '?').join(', ')})`,
                ids
            )) || []
            : [];
        const byProduct = new Map();
        for (const a of assigned) {
            if (!byProduct.has(a.product_id)) byProduct.set(a.product_id, []);
            byProduct.get(a.product_id).push({ shop_type_id: a.shop_type_id, code: a.code, name: a.name, sort_order: Number(a.sort_order) || 0 });
        }
        return {
            items: rows.map((r) => productRow(r, byProduct.get(r.id) || [])),
            total,
            page: pageNo,
            pages: Math.max(1, Math.ceil(total / size))
        };
    }

    static async findProduct(id) {
        const r = await queryOne(
            'SELECT p.*, (SELECT COUNT(*) FROM user_menu_items u WHERE u.menu_item_id = p.id) AS shops_using FROM catalog_products p WHERE p.id = ? AND p.deleted_at IS NULL',
            [id]
        );
        if (!r) return null;
        const a = (await query(
            `SELECT a.shop_type_id, a.sort_order, st.code, st.name FROM product_shop_type_assignments a
             JOIN shop_types st ON st.id = a.shop_type_id WHERE a.product_id = ?`,
            [id]
        )) || [];
        return productRow(r, a.map((x) => ({ shop_type_id: x.shop_type_id, code: x.code, name: x.name, sort_order: Number(x.sort_order) || 0 })));
    }

    /**
     * body: name, price, category, description, image_url, barcode, barcode_type, unit, gst_rate, brand, sort_order,
     * is_active, scope ('dedicated' | 'common'), business_category_id (new products), product_group_id,
     * shop_type_ids (dedicated: the shop types it is shown to; all from the product's category)
     */
    static async saveProduct(id, body) {
        await ready();
        const existing = id ? await queryOne('SELECT * FROM catalog_products WHERE id = ? AND deleted_at IS NULL', [id]) : null;
        if (id && !existing) return null;
        const categoryId = existing ? existing.business_category_id : text(body.business_category_id, 64);
        if (!(await queryOne('SELECT id FROM business_categories WHERE id = ?', [categoryId]))) throw fail(400, 'Choose a main category');
        if (existing && body.business_category_id && body.business_category_id !== categoryId) {
            throw fail(400, 'A product cannot move to another main category. Add it there as a new product.');
        }

        const name = body.name !== undefined ? text(body.name, 150) : existing?.name;
        if (!name) throw fail(400, 'Item name is required');
        const price = body.price !== undefined ? Number(body.price) : Number(existing?.price);
        if (!Number.isFinite(price) || price < 0) throw fail(400, 'Base price must be a non-negative number');
        const scope = body.scope !== undefined ? String(body.scope) : existing?.scope || 'dedicated';
        if (!['dedicated', 'common'].includes(scope)) throw fail(400, 'Scope must be dedicated or common');
        const barcode = body.barcode !== undefined ? text(body.barcode, 64) || null : existing?.barcode || null;

        // the same product name once per main category, a barcode once overall
        const sameName = await queryOne(
            'SELECT id FROM catalog_products WHERE business_category_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) AND deleted_at IS NULL AND id <> ?',
            [categoryId, name, id || '']
        );
        if (sameName) throw fail(400, `"${name}" is already in this main category. Assign that product to more shop types instead.`);
        if (barcode) {
            // once per main category: the same packet can be in two categories (copied with "add from other categories")
            const taken = await queryOne('SELECT id FROM catalog_products WHERE barcode = ? AND business_category_id = ? AND deleted_at IS NULL AND id <> ?', [barcode, categoryId, id || '']);
            if (taken) throw fail(400, `Barcode "${barcode}" is already assigned to another item.`);
        }

        // shop types: must exist, be live and be in the product's category
        let shopTypeIds = null;
        if (body.shop_type_ids !== undefined) {
            const wanted = [...new Set((Array.isArray(body.shop_type_ids) ? body.shop_type_ids : []).map(String))];
            const types = await loadShopTypes({ fresh: true });
            for (const sid of wanted) {
                const t = types.find((x) => x.id === sid && !x.deleted);
                if (!t) throw fail(400, 'Unknown shop type');
                if (t.business_category_id !== categoryId) throw fail(400, `${t.name} is in another main category.`);
            }
            shopTypeIds = wanted;
        }
        const noTypes = shopTypeIds ? shopTypeIds.length === 0
            : !existing || (scope === 'dedicated' && existing.scope === 'common' && !(await queryOne('SELECT 1 AS x FROM product_shop_type_assignments WHERE product_id = ?', [id])));
        if (scope === 'dedicated' && noTypes) {
            throw fail(400, 'Pick at least one shop type for a dedicated product, or make it common.');
        }

        let groupId = body.product_group_id !== undefined ? (text(body.product_group_id, 64) || null) : existing?.product_group_id || null;
        if (groupId && !(await queryOne('SELECT id FROM product_groups WHERE id = ? AND business_category_id = ?', [groupId, categoryId]))) {
            throw fail(400, 'Unknown product group');
        }

        const gst = body.gst_rate !== undefined ? (body.gst_rate === null || body.gst_rate === '' ? null : Number(body.gst_rate)) : existing?.gst_rate ?? null;
        if (gst !== null && (!Number.isFinite(gst) || gst < 0 || gst > 28)) throw fail(400, 'GST must be between 0 and 28');
        const row = {
            scope,
            product_group_id: groupId,
            category: body.category !== undefined ? text(body.category, 80) || 'General' : existing?.category || 'General',
            name,
            name_i18n: json(body.name_i18n !== undefined ? i18n(body.name_i18n) : parseJson(existing?.name_i18n, {})),
            description: body.description !== undefined ? text(body.description, 500) : existing?.description || '',
            aliases: body.aliases !== undefined ? cleanAliases(body.aliases) : existing?.aliases || '',
            brand: body.brand !== undefined ? text(body.brand, 80) || null : existing?.brand || null,
            price: Math.round(price * 100) / 100,
            unit: body.unit !== undefined ? text(body.unit, 12) || null : existing?.unit || null,
            gst_rate: gst,
            barcode,
            barcode_type: body.barcode_type !== undefined ? text(body.barcode_type, 20).toUpperCase() || 'INTERNAL' : existing?.barcode_type || (barcode ? 'EAN' : 'INTERNAL'),
            image_url: body.image_url !== undefined ? text(body.image_url, 500) : existing?.image_url || '',
            sort_order: body.sort_order !== undefined ? intOr(body.sort_order) : Number(existing?.sort_order) || 0,
            is_active: body.is_active !== undefined ? bool(truthy(body.is_active)) : bool(existing ? truthy(existing.is_active) : true),
            updated_at: now()
        };
        const keys = Object.keys(row);
        if (existing) {
            await query(`UPDATE catalog_products SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => row[k]), id]);
        } else {
            id = uuidv4();
            await query(
                `INSERT INTO catalog_products (id, business_category_id, created_at, ${keys.join(', ')}) VALUES (?, ?, ?, ${keys.map(() => '?').join(', ')})`,
                [id, categoryId, now(), ...keys.map((k) => row[k])]
            );
        }

        if (shopTypeIds) {
            const current = ((await query('SELECT shop_type_id FROM product_shop_type_assignments WHERE product_id = ?', [id])) || []).map((r) => r.shop_type_id);
            for (const sid of current.filter((x) => !shopTypeIds.includes(x))) {
                await query('DELETE FROM product_shop_type_assignments WHERE product_id = ? AND shop_type_id = ?', [id, sid]);
            }
            for (const sid of shopTypeIds.filter((x) => !current.includes(x))) {
                // added at the end of that shop type's list
                const last = await queryOne('SELECT MAX(sort_order) AS m FROM product_shop_type_assignments WHERE shop_type_id = ?', [sid]);
                await query(
                    'INSERT INTO product_shop_type_assignments (product_id, shop_type_id, business_category_id, sort_order) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
                    [id, sid, categoryId, (Number(last?.m) || 0) + 1]
                );
            }
        }

        // no group chosen: placed by its name in the first shop type's groups, like the migration did
        if (!row.product_group_id && body.product_group_id === undefined && !existing) {
            const first = shopTypeIds?.[0];
            if (first) {
                const g = pickGroup(await productGroupsFor(first), { category: row.category, name });
                if (g) await query('UPDATE catalog_products SET product_group_id = ? WHERE id = ?', [g.id, id]);
            }
        }

        const saved = await queryOne('SELECT * FROM catalog_products WHERE id = ?', [id]);
        await writeBack(saved);
        return AdminCatalogV2.findProduct(id);
    }

    /**
     * Soft-deleted: it leaves the admin list and the catalog. Shops that already have it keep it in their menu, so its
     * shop type assignments stay then (the menu is filtered by them, see UserMenuItem.findByUserId).
     */
    static async removeProduct(id) {
        await ready();
        const p = await queryOne('SELECT * FROM catalog_products WHERE id = ? AND deleted_at IS NULL', [id]);
        if (!p) return { deleted: false };
        const shopsUsing = count(await queryOne('SELECT COUNT(*) AS n FROM user_menu_items WHERE menu_item_id = ?', [id]));
        await query('UPDATE catalog_products SET is_active = ?, deleted_at = ?, updated_at = ? WHERE id = ?', [bool(false), now(), now(), id]);
        if (shopsUsing === 0) await query('DELETE FROM product_shop_type_assignments WHERE product_id = ?', [id]);
        await writeBack(await queryOne('SELECT * FROM catalog_products WHERE id = ?', [id]));
        return { deleted: true, softDeleted: shopsUsing > 0, shopsUsing };
    }

    /**
     * "Add from other categories": shows products of any main category to this shop type. A product of the shop type's
     * own category is just assigned. One of another category is copied into this category (name, picture, price,
     * barcode, description; its group picked by name), unless this category already has a product of that name, which
     * is then assigned instead. The copy is dedicated to this shop type and added at the end of its list.
     * Returns { assigned, copied, already } counts.
     */
    static async importToShopType(shopTypeId, productIds) {
        await ready();
        const st = await queryOne('SELECT * FROM shop_types WHERE id = ? AND deleted_at IS NULL', [shopTypeId]);
        if (!st) return null;
        const ids = [...new Set((Array.isArray(productIds) ? productIds : []).map(String))].slice(0, 200);
        if (!ids.length) throw fail(400, 'Pick at least one product');
        const groups = await productGroupsFor(shopTypeId);
        const out = { assigned: 0, copied: 0, already: 0 };
        const assign = async (pid) => {
            const have = await queryOne('SELECT 1 AS x FROM product_shop_type_assignments WHERE shop_type_id = ? AND product_id = ?', [shopTypeId, pid]);
            if (have) { out.already += 1; return; }
            const last = await queryOne('SELECT MAX(sort_order) AS m FROM product_shop_type_assignments WHERE shop_type_id = ?', [shopTypeId]);
            await query(
                'INSERT INTO product_shop_type_assignments (product_id, shop_type_id, business_category_id, sort_order) VALUES (?, ?, ?, ?)',
                [pid, shopTypeId, st.business_category_id, (Number(last?.m) || 0) + 1]
            );
            out.assigned += 1;
        };
        for (const pid of ids) {
            const src = await queryOne('SELECT * FROM catalog_products WHERE id = ? AND deleted_at IS NULL', [pid]);
            if (!src) continue;
            if (src.business_category_id === st.business_category_id) { await assign(src.id); continue; }
            const same = await queryOne(
                'SELECT id FROM catalog_products WHERE business_category_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) AND deleted_at IS NULL',
                [st.business_category_id, src.name]
            );
            if (same) { await assign(same.id); continue; }
            const id = uuidv4();
            const group = groups.length ? pickGroup(groups, { category: src.category, name: src.name }) : null;
            await query(
                `INSERT INTO catalog_products (id, business_category_id, scope, product_group_id, category, name, name_i18n, description,
                    brand, price, unit, gst_rate, barcode, barcode_type, barcode_active, image_url, sort_order, is_active, created_at, updated_at)
                 VALUES (?, ?, 'dedicated', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
                [id, st.business_category_id, group?.id || null, src.category || 'General', src.name, json(parseJson(src.name_i18n, {})),
                    src.description || '', src.brand || null, Number(src.price) || 0, src.unit || null, src.gst_rate ?? null,
                    src.barcode || null, src.barcode_type || 'INTERNAL', src.barcode_active ?? null, src.image_url || '',
                    bool(true), now(), now()]
            );
            out.copied += 1;
            await assign(id);
            out.assigned -= 1; // counted as copied, not as an existing product assigned
        }
        return out;
    }

    /**
     * Sets a shop type's dedicated products and their order in one go: product_ids in the order they should show.
     * Products left out are unassigned from this shop type (they stay in the catalog).
     */
    static async setShopTypeProducts(shopTypeId, productIds) {
        await ready();
        const st = await queryOne('SELECT * FROM shop_types WHERE id = ? AND deleted_at IS NULL', [shopTypeId]);
        if (!st) return null;
        const ids = [...new Set((Array.isArray(productIds) ? productIds : []).map(String))];
        if (ids.length) {
            const found = (await query(
                `SELECT id FROM catalog_products WHERE business_category_id = ? AND deleted_at IS NULL AND id IN (${ids.map(() => '?').join(', ')})`,
                [st.business_category_id, ...ids]
            )) || [];
            if (found.length !== ids.length) throw fail(400, 'Some products are not in this shop type\'s main category.');
        }
        // deleted products still in some shops' menus keep their assignment (see removeProduct)
        const current = new Set(((await query(
            `SELECT a.product_id FROM product_shop_type_assignments a
             JOIN catalog_products p ON p.id = a.product_id WHERE a.shop_type_id = ? AND p.deleted_at IS NULL`,
            [shopTypeId]
        )) || []).map((r) => r.product_id));
        for (const pid of current) {
            if (!ids.includes(pid)) await query('DELETE FROM product_shop_type_assignments WHERE shop_type_id = ? AND product_id = ?', [shopTypeId, pid]);
        }
        for (let i = 0; i < ids.length; i += 1) {
            if (current.has(ids[i])) {
                await query('UPDATE product_shop_type_assignments SET sort_order = ? WHERE shop_type_id = ? AND product_id = ?', [i + 1, shopTypeId, ids[i]]);
            } else {
                await query(
                    'INSERT INTO product_shop_type_assignments (product_id, shop_type_id, business_category_id, sort_order) VALUES (?, ?, ?, ?)',
                    [ids[i], shopTypeId, st.business_category_id, i + 1]
                );
            }
        }
        return { shop_type_id: shopTypeId, count: ids.length };
    }

    /**
     * Bulk import products into a main category from parsed Excel / CSV rows.
     * Supports per-row validation, automatic group matching by group name, scope ('dedicated' | 'common'),
     * and duplicate_mode ('skip' | 'update').
     */
    static async bulkSaveProducts({ business_category_id, default_shop_type_ids = [], default_scope = 'dedicated', duplicate_mode = 'skip', items = [] }) {
        await ready();
        const categoryId = text(business_category_id, 64);
        if (!categoryId || !(await queryOne('SELECT id FROM business_categories WHERE id = ?', [categoryId]))) {
            throw fail(400, 'Choose a main category');
        }
        if (!Array.isArray(items) || items.length === 0) {
            throw fail(400, 'No product rows provided for import.');
        }
        if (items.length > 250) {
            throw fail(400, 'Import batch cannot exceed 250 rows per request.');
        }

        const mode = duplicate_mode === 'update' ? 'update' : 'skip';
        const fallbackScope = ['dedicated', 'common'].includes(default_scope) ? default_scope : 'dedicated';
        const allTypes = (await loadShopTypes({ fresh: true })).filter((t) => t.business_category_id === categoryId && !t.deleted);
        const typeById = new Map(allTypes.map((t) => [t.id, t]));
        const typeByToken = new Map();
        for (const t of allTypes) {
            typeByToken.set(String(t.id).toLowerCase(), t.id);
            if (t.code) typeByToken.set(String(t.code).toLowerCase(), t.id);
            if (t.name) typeByToken.set(String(t.name).toLowerCase(), t.id);
        }

        const defaultTypes = [...new Set((Array.isArray(default_shop_type_ids) ? default_shop_type_ids : []).map(String).filter((id) => typeById.has(id)))];
        const allGroups = (await query('SELECT id, name, shop_type_id FROM product_groups WHERE business_category_id = ? AND is_active = ?', [categoryId, bool(true)])) || [];

        const resolveGroupId = (rawGroup, rowShopTypeIds) => {
            const gVal = text(rawGroup, 100);
            if (!gVal) return undefined;
            if (allGroups.some((g) => g.id === gVal)) return gVal;
            const lower = gVal.toLowerCase();
            // Prefer a group belonging to one of this row's assigned shop types
            const preferred = allGroups.find((g) => String(g.name || '').trim().toLowerCase() === lower && rowShopTypeIds.includes(g.shop_type_id));
            if (preferred) return preferred.id;
            const anyMatch = allGroups.find((g) => String(g.name || '').trim().toLowerCase() === lower);
            return anyMatch ? anyMatch.id : undefined;
        };

        const resolveShopTypeIds = (rawTypes) => {
            if (Array.isArray(rawTypes) && rawTypes.length > 0) {
                const resolved = rawTypes.map((x) => typeByToken.get(String(x || '').trim().toLowerCase())).filter(Boolean);
                if (resolved.length > 0) return [...new Set(resolved)];
            }
            if (typeof rawTypes === 'string' && rawTypes.trim()) {
                const resolved = rawTypes.split(',').map((s) => typeByToken.get(s.trim().toLowerCase())).filter(Boolean);
                if (resolved.length > 0) return [...new Set(resolved)];
            }
            return defaultTypes;
        };

        let created = 0;
        let updated = 0;
        let skipped = 0;
        const errors = [];

        for (let i = 0; i < items.length; i += 1) {
            const raw = items[i] || {};
            const rowNum = Number(raw.rowNumber) || (i + 1);
            const rowName = text(raw.name, 150);

            try {
                if (!rowName) throw fail(400, 'Item name is required');
                const priceNum = Number(raw.price);
                if (raw.price === '' || raw.price === null || raw.price === undefined || !Number.isFinite(priceNum) || priceNum < 0) {
                    throw fail(400, 'Base price must be a non-negative number');
                }

                const rawScope = raw.scope !== undefined ? String(raw.scope).trim().toLowerCase() : '';
                const rowScope = rawScope === 'common' ? 'common' : (rawScope === 'dedicated' ? 'dedicated' : fallbackScope);
                let rowShopTypes = resolveShopTypeIds(raw.shop_type_ids ?? raw.shop_types);
                if (rowScope === 'dedicated' && rowShopTypes.length === 0) {
                    throw fail(400, 'No valid shop type selected for dedicated product.');
                }

                const barcode = raw.barcode !== undefined ? text(raw.barcode, 64) || null : null;
                let existing = await queryOne(
                    'SELECT id, scope FROM catalog_products WHERE business_category_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) AND deleted_at IS NULL LIMIT 1',
                    [categoryId, rowName]
                );
                if (!existing && barcode) {
                    existing = await queryOne(
                        'SELECT id, scope FROM catalog_products WHERE barcode = ? AND business_category_id = ? AND deleted_at IS NULL LIMIT 1',
                        [barcode, categoryId]
                    );
                }

                if (existing) {
                    if (mode === 'skip') {
                        skipped += 1;
                        continue;
                    }
                    // Preserve existing shop type assignments while adding any target shop types
                    const currentAssn = ((await query('SELECT shop_type_id FROM product_shop_type_assignments WHERE product_id = ?', [existing.id])) || []).map((r) => r.shop_type_id);
                    const mergedTypes = [...new Set([...currentAssn, ...rowShopTypes])];
                    const resolvedGroupId = resolveGroupId(raw.group_name ?? raw.product_group_id, mergedTypes);

                    const updateBody = {
                        name: rowName,
                        price: priceNum,
                        scope: rawScope ? rowScope : existing.scope,
                        category: raw.category !== undefined && String(raw.category).trim() ? raw.category : undefined,
                        description: raw.description !== undefined ? raw.description : undefined,
                        aliases: raw.aliases !== undefined ? raw.aliases : undefined,
                        barcode: barcode !== null ? barcode : undefined,
                        unit: raw.unit !== undefined ? raw.unit : undefined,
                        gst_rate: raw.gst_rate !== undefined ? raw.gst_rate : undefined,
                        name_i18n: raw.name_i18n !== undefined ? raw.name_i18n : undefined,
                        is_active: raw.is_active !== undefined ? raw.is_active : undefined,
                        ...(resolvedGroupId !== undefined ? { product_group_id: resolvedGroupId } : {}),
                        ...(raw.image_url !== undefined && raw.image_url !== '' ? { image_url: raw.image_url } : {}),
                        ...((rawScope || existing.scope) === 'dedicated' || mergedTypes.length > 0 ? { shop_type_ids: mergedTypes } : {})
                    };
                    await AdminCatalogV2.saveProduct(existing.id, updateBody);
                    updated += 1;
                    continue;
                }

                const resolvedGroupId = resolveGroupId(raw.group_name ?? raw.product_group_id, rowShopTypes);
                const createBody = {
                    business_category_id: categoryId,
                    name: rowName,
                    price: priceNum,
                    category: raw.category !== undefined && String(raw.category).trim() ? raw.category : 'General',
                    description: raw.description || '',
                    aliases: raw.aliases || '',
                    barcode: barcode || '',
                    unit: raw.unit || '',
                    gst_rate: raw.gst_rate === '' || raw.gst_rate === undefined ? null : raw.gst_rate,
                    name_i18n: raw.name_i18n || {},
                    image_url: raw.image_url || '',
                    scope: rowScope,
                    shop_type_ids: rowScope === 'dedicated' ? rowShopTypes : [],
                    is_active: raw.is_active !== undefined ? raw.is_active : true,
                    ...(resolvedGroupId !== undefined ? { product_group_id: resolvedGroupId } : {})
                };
                await AdminCatalogV2.saveProduct(null, createBody);
                created += 1;
            } catch (err) {
                errors.push({
                    row: rowNum,
                    name: rowName || `Row ${rowNum}`,
                    error: err?.statusCode ? err.message : 'Failed to save product row'
                });
            }
        }

        return {
            created,
            updated,
            skipped,
            failed: errors.length,
            errors: errors.slice(0, 100)
        };
    }
}
