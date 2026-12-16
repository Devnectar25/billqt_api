import { query, queryOne, isPostgres } from '../config/database.js';
import { catalogV2Enabled, catalogV2TablesReady, shopTypeColumnReady, linkedCategoriesReady, shopTypeLinksReady, pickGroup, ensureCatalogAliases } from '../config/catalogV2.js';

// Reads of the dynamic catalog (docs/multi-business-architecture.md §4). Only used when catalogV2Enabled() says so;
// models/Catalog.js and models/UserMenuItem.js keep the old SQL otherwise.

const truthy = (v) => !(v === false || v === 0 || v === '0' || v === 'false' || v === null || v === undefined);
const bool = (v) => (isPostgres() ? Boolean(v) : (v ? 1 : 0));
const parseJson = (v, fallback) => {
    if (v === null || v === undefined || v === '') return fallback;
    if (typeof v === 'object') return v;
    try { return JSON.parse(v); } catch (_) { return fallback; }
};

// The names shops were saved with before shop types existed (models/Catalog.js accepts the same ones)
const ALIASES = {
    kirana: 'kirana_grocery', grocery: 'kirana_grocery',
    clothing: 'clothing_garments', garments: 'clothing_garments',
    hotel: 'hotel_food', restaurant: 'hotel_food'
};

// ---------------------------------------------------------------- shop types (cached: they change rarely)

let typesCache = { at: 0, list: null, loading: null };

const shapeType = (r, categories, links = []) => {
    const cat = categories.get(r.business_category_id) || {};
    return {
        id: r.id,
        code: r.code,
        name: r.name,
        name_i18n: parseJson(r.name_i18n, {}),
        description: r.description || '',
        description_i18n: parseJson(r.description_i18n, {}),
        icon: r.icon || '',
        image_url: r.image_url || '',
        sort_order: Number(r.sort_order) || 0,
        is_active: truthy(r.is_active),
        show_at_signup: truthy(r.show_at_signup),
        deleted: Boolean(r.deleted_at),
        legacy_table: r.legacy_table || null,
        category: { id: cat.id, code: cat.code, name: cat.name, name_i18n: parseJson(cat.name_i18n, {}), sort_order: Number(cat.sort_order) || 0, is_active: truthy(cat.is_active) },
        business_category_id: r.business_category_id,
        // what shows after this type's own products, in this order: { kind: 'category' | 'shop_type', id }
        links: links
            .filter((l) => l.shop_type_id === r.id && !(l.kind === 'category' && l.source_id === r.business_category_id)
                && !(l.kind === 'shop_type' && l.source_id === r.id))
            .map((l) => ({ kind: l.kind, id: l.source_id })),
        features: {
            inventory: truthy(r.has_inventory),
            tables: truthy(r.has_tables),
            khata: truthy(r.has_khata),
            token: truthy(r.has_token)
        }
    };
};

export async function loadShopTypes({ fresh = false } = {}) {
    if (!fresh && typesCache.list && Date.now() - typesCache.at < 60_000) return typesCache.list;
    if (typesCache.loading) return typesCache.loading;
    typesCache.loading = (async () => {
        try {
            const cats = (await query('SELECT * FROM business_categories')) || [];
            const categories = new Map(cats.map((c) => [c.id, c]));
            const rows = (await query('SELECT * FROM shop_types ORDER BY sort_order, name')) || [];
            let links = [];
            if (await shopTypeLinksReady()) {
                links = (await query('SELECT * FROM shop_type_links ORDER BY sort_order, created_at').catch(() => [])) || [];
            } else if (await linkedCategoriesReady()) {
                links = ((await query('SELECT * FROM shop_type_linked_categories ORDER BY sort_order, created_at').catch(() => [])) || [])
                    .map((l) => ({ shop_type_id: l.shop_type_id, kind: 'category', source_id: l.business_category_id }));
            }
            const list = rows.map((r) => shapeType(r, categories, links));
            typesCache = { at: Date.now(), list, loading: null };
            return list;
        } catch (e) {
            typesCache = { ...typesCache, loading: null };
            return typesCache.list || [];
        }
    })();
    return typesCache.loading;
}

export const clearShopTypesCache = () => { typesCache = { at: 0, list: null, loading: null }; };

/** the cached shop types, without waiting (null until loaded once): for sync checks such as isInventoryType */
export const cachedShopTypes = () => {
    if (typesCache.list && Date.now() - typesCache.at >= 60_000) loadShopTypes().catch(() => null);
    return typesCache.list;
};

// A shop type whose code is exactly the name wins over an old alias: 'hotel' and 'grocery' are shop types of their
// own now (Hotel with rooms, Grocery), no longer other names for hotel_food and kirana_grocery.
export const canonicalCode = (code, list = typesCache.list) => {
    const c = String(code || '').trim().toLowerCase();
    if (Array.isArray(list) && list.some((t) => t.code === c && !t.deleted)) return c;
    return ALIASES[c] || c;
};

/** shop type for a shop's business_type (its code), falling back to small_business like the old API */
export async function resolveShopType(code, { fallback = true } = {}) {
    const list = await loadShopTypes();
    const c = canonicalCode(code, list);
    const live = (t) => !t.deleted;
    return list.find((t) => t.code === c && live(t))
        || (fallback ? list.find((t) => t.code === 'small_business' && live(t)) : null)
        || null;
}

const LEGACY_TYPES = ['small_business', 'kirana_grocery', 'clothing_garments', 'hotel_food'];

/**
 * The business_type to save for a shop from what the app sent (sign-up, first shop setup), plus shops.shop_type_id when
 * that column exists. Dynamic catalog: any active shop type offered at sign-up; otherwise today's four.
 * `strict`: unknown types give null instead of the small_business default.
 */
export async function shopTypeFields(raw, { strict = false } = {}) {
    const v2 = await catalogV2Enabled();
    const wanted = canonicalCode(raw, v2 ? await loadShopTypes() : null);
    let code = null;
    if (v2) {
        const st = (await loadShopTypes()).find((t) => t.code === wanted && t.is_active && t.show_at_signup && !t.deleted);
        code = st ? st.code : null;
    } else if (LEGACY_TYPES.includes(wanted)) {
        code = wanted;
    }
    if (!code) {
        if (strict) return null;
        code = 'small_business';
    }
    const out = { business_type: code };
    if (await shopTypeColumnReady()) {
        const st = (await loadShopTypes()).find((t) => t.code === code);
        if (st) out.shop_type_id = st.id;
    }
    return out;
}

/** what GET /api/shop adds: the shop type with its features (null while the dynamic catalog is off) */
export async function shopTypeForShop(shop) {
    if (!shop || !(await catalogV2Enabled())) return null;
    const list = await loadShopTypes();
    const st = (shop.shop_type_id && list.find((t) => t.id === shop.shop_type_id)) || (await resolveShopType(shop.business_type));
    if (!st) return null;
    return {
        id: st.id,
        code: st.code,
        name: st.name,
        name_i18n: st.name_i18n,
        icon: st.icon,
        image_url: st.image_url,
        category: st.category.code,
        category_name: st.category.name,
        category_name_i18n: st.category.name_i18n,
        features: st.features
    };
}

/** shop types for sign-up and "Change category" (active ones; signupOnly: those offered at sign-up) */
export async function publicShopTypes({ signupOnly = false } = {}) {
    const list = await loadShopTypes();
    return list
        .filter((t) => !t.deleted && t.is_active && t.category.is_active !== false && (!signupOnly || t.show_at_signup))
        .map((t) => ({
            id: t.id, code: t.code, name: t.name, name_i18n: t.name_i18n, description: t.description,
            description_i18n: t.description_i18n, icon: t.icon, image_url: t.image_url, sort_order: t.sort_order,
            category: t.category.code, category_name: t.category.name, category_name_i18n: t.category.name_i18n,
            category_sort_order: t.category.sort_order,
            features: t.features
        }))
        .sort((a, b) => a.category_sort_order - b.category_sort_order || a.sort_order - b.sort_order);
}

/** a shop type's menu groups, in their order (all: inactive ones too, for the admin) */
export async function productGroupsFor(shopTypeId, { all = false } = {}) {
    const rows = (await query(
        `SELECT * FROM product_groups WHERE shop_type_id = ?${all ? '' : ' AND is_active'} ORDER BY sort_order, name`,
        [shopTypeId]
    )) || [];
    return rows.map((g) => ({
        id: g.id,
        code: g.code,
        name: g.name,
        name_i18n: parseJson(g.name_i18n, {}),
        icon: g.icon || '',
        keywords: parseJson(g.keywords, []),
        match_order: Number(g.match_order) || 0,
        sort_order: Number(g.sort_order) || 0,
        is_fallback: truthy(g.is_fallback),
        is_active: truthy(g.is_active)
    }));
}

// ---------------------------------------------------------------- the catalog a shop sees

const dayOf = (v) => {
    const d = v ? new Date(v) : null;
    return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : '';
};

/**
 * Section 1: products dedicated to the shop type (its own order). Section 2: the category's common products not
 * already in section 1. Same item shape as Catalog.findCatalogForUser, plus section and group.
 */
export async function catalogForShopType(userId, businessType, search = '', category = 'all') {
    const st = await resolveShopType(businessType);
    if (!st || !st.is_active) return [];
    await ensureCatalogAliases();

    const filters = [];
    const params = [];
    if (search && search.trim()) {
        const q = `%${search.trim()}%`;
        filters.push("(LOWER(p.name) LIKE LOWER(?) OR LOWER(p.barcode) LIKE LOWER(?) OR LOWER(p.category) LIKE LOWER(?) OR LOWER(COALESCE(p.aliases, '')) LIKE LOWER(?))");
        params.push(q, q, q, q);
    }
    if (category && category !== 'all' && category !== 'All') {
        filters.push('LOWER(p.category) = LOWER(?)');
        params.push(category.trim());
    }
    const extra = filters.length ? ` AND ${filters.join(' AND ')}` : '';
    const cols = `p.id, p.name, p.price, p.category, p.image_url, p.description, p.aliases, p.barcode, p.barcode_type, p.barcode_active,
                  p.product_group_id, p.unit, p.gst_rate, p.created_at, p.updated_at`;

    const sql = `
        SELECT x.*, umi.id AS user_menu_item_id, umi.custom_price AS user_price, umi.barcode_active AS user_barcode_active
        FROM (
            SELECT ${cols}, 1 AS section, a.sort_order AS section_order
            FROM product_shop_type_assignments a
            JOIN catalog_products p ON p.id = a.product_id
            WHERE a.shop_type_id = ? AND p.is_active AND p.deleted_at IS NULL${extra}
            UNION ALL
            SELECT ${cols}, 2 AS section, p.sort_order AS section_order
            FROM catalog_products p
            WHERE p.business_category_id = ? AND p.scope = 'common' AND p.is_active AND p.deleted_at IS NULL${extra}
              AND NOT EXISTS (SELECT 1 FROM product_shop_type_assignments d WHERE d.product_id = p.id AND d.shop_type_id = ?)
        ) x
        LEFT JOIN user_menu_items umi ON umi.menu_item_id = x.id AND umi.user_id = ?`;
    const rows = (await query(sql, [st.id, ...params, st.business_category_id, ...params, st.id, userId])) || [];

    // Section 3: what the admin linked to this type, one source after another (a whole main category, or another shop
    // type's products), leaving out any already shown above (same id or same name)
    const sources = await linkSources(st);
    const sourceByKey = new Map();
    if (sources.length) {
        const seenIds = new Set(rows.map((r) => r.id));
        const seenNames = new Set(rows.map((r) => String(r.name || '').trim().toLowerCase()));
        for (const [rank, src] of sources.entries()) {
            const where = src.kind === 'category'
                ? 'p.business_category_id = ?'
                : `(EXISTS (SELECT 1 FROM product_shop_type_assignments la WHERE la.product_id = p.id AND la.shop_type_id = ?)
                    OR (p.scope = 'common' AND p.business_category_id = ?))`;
            const whereParams = src.kind === 'category' ? [src.id] : [src.id, src.business_category_id];
            const order = src.kind === 'category'
                ? 'p.sort_order'
                : 'COALESCE((SELECT la.sort_order FROM product_shop_type_assignments la WHERE la.product_id = p.id AND la.shop_type_id = ?), 100000 + p.sort_order)';
            const more = (await query(
                `SELECT x.*, umi.id AS user_menu_item_id, umi.custom_price AS user_price, umi.barcode_active AS user_barcode_active
                 FROM (
                    SELECT ${cols}, 3 AS section, ${order} AS section_order
                    FROM catalog_products p
                    WHERE ${where} AND p.is_active AND p.deleted_at IS NULL${extra}
                 ) x
                 LEFT JOIN user_menu_items umi ON umi.menu_item_id = x.id AND umi.user_id = ?`,
                [...(src.kind === 'category' ? [] : [src.id]), ...whereParams, ...params, userId]
            )) || [];
            const key = `${src.kind}:${src.id}`;
            sourceByKey.set(key, src);
            for (const r of more) {
                const name = String(r.name || '').trim().toLowerCase();
                if (seenIds.has(r.id) || seenNames.has(name)) continue;
                seenIds.add(r.id);
                seenNames.add(name);
                r.linked_rank = rank;
                r.linked_key = key;
                rows.push(r);
            }
        }
    }

    // inside a section: the admin's order first; products left at 0 keep today's order (newest day, then barcode)
    rows.sort((a, b) => {
        if (Number(a.section) !== Number(b.section)) return Number(a.section) - Number(b.section);
        if ((a.linked_rank || 0) !== (b.linked_rank || 0)) return (a.linked_rank || 0) - (b.linked_rank || 0);
        const oa = Number(a.section_order) || 0;
        const ob = Number(b.section_order) || 0;
        if (oa !== ob) return oa - ob;
        const da = dayOf(a.created_at);
        const db = dayOf(b.created_at);
        if (da !== db) return da < db ? 1 : -1;
        const ba = String(a.barcode || '');
        const bb = String(b.barcode || '');
        if (ba !== bb) return ba < bb ? -1 : 1;
        return String(a.name || '').localeCompare(String(b.name || ''));
    });

    const groups = await productGroupsFor(st.id);
    const groupById = new Map(groups.map((g) => [g.id, g]));
    const defaultBarcode = st.features.inventory;
    const set = (v) => v !== null && v !== undefined;

    return rows.map((r) => {
        // a common product has no group of this shop type: it is matched by name like the app does today
        const group = groupById.get(r.product_group_id) || (groups.length ? pickGroup(groups, r) : null);
        return {
            id: r.id,
            name: r.name,
            price: Number(r.price || 0),
            category: r.category || 'General',
            image_url: r.image_url || '',
            description: r.description || '',
            aliases: r.aliases || '',
            is_available: true,
            barcode: r.barcode || '',
            barcode_type: r.barcode_type || 'INTERNAL',
            barcode_active: set(r.user_barcode_active) ? truthy(r.user_barcode_active)
                : (set(r.barcode_active) ? truthy(r.barcode_active) : defaultBarcode),
            is_added: Boolean(r.user_menu_item_id),
            user_menu_item_id: r.user_menu_item_id || null,
            user_price: set(r.user_price) ? Number(r.user_price) : null,
            business_type: st.code,
            section: Number(r.section) === 1 ? 'dedicated' : (Number(r.section) === 3 ? 'linked' : 'common'),
            // packed goods (shown whole, on white) or not (food photos fill the picture): from where the product comes
            pack_photo: Number(r.section) === 3 && sourceByKey.get(r.linked_key)
                ? Boolean(sourceByKey.get(r.linked_key).inventory)
                : Boolean(st.features.inventory),
            ...(Number(r.section) === 3 && sourceByKey.get(r.linked_key)
                ? { section_category: sourceByKey.get(r.linked_key) }
                : {}),
            group: group ? { id: group.id, code: group.code, name: group.name, name_i18n: group.name_i18n, icon: group.icon } : null,
            unit: r.unit || null,
            gst_rate: set(r.gst_rate) ? Number(r.gst_rate) : null
        };
    });
}

/**
 * What a shop type shows after its own products, in the admin's order, leaving out switched-off or deleted ones:
 * { kind, id, code, name, name_i18n, icon, image_url, business_category_id }
 */
export async function linkSources(st) {
    const links = st?.links || [];
    if (!links.length) return [];
    const catIds = links.filter((l) => l.kind === 'category').map((l) => l.id);
    const cats = catIds.length
        ? (await query(
            `SELECT id, code, name, name_i18n, icon, is_active, default_has_inventory FROM business_categories WHERE id IN (${catIds.map(() => '?').join(', ')})`,
            catIds
        )) || []
        : [];
    const catById = new Map(cats.filter((c) => truthy(c.is_active)).map((c) => [c.id, c]));
    const types = await loadShopTypes();
    const out = [];
    for (const l of links) {
        if (l.kind === 'category') {
            const c = catById.get(l.id);
            if (c) out.push({ kind: 'category', id: c.id, code: c.code, name: c.name, name_i18n: parseJson(c.name_i18n, {}), icon: c.icon || '', image_url: '', business_category_id: c.id, inventory: truthy(c.default_has_inventory) });
        } else {
            const t = types.find((x) => x.id === l.id && !x.deleted && x.is_active);
            if (t) out.push({ kind: 'shop_type', id: t.id, code: t.code, name: t.name, name_i18n: t.name_i18n, icon: t.icon, image_url: t.image_url, business_category_id: t.business_category_id, inventory: t.features.inventory });
        }
    }
    return out;
}

/** SQL (" OR …") and its values: product `a` is shown to shop type st through one of its links */
export function linkVisibilitySql(st, a = 'p') {
    const cats = (st?.links || []).filter((l) => l.kind === 'category').map((l) => l.id);
    const typeIds = (st?.links || []).filter((l) => l.kind === 'shop_type').map((l) => l.id);
    const all = typeIds.length ? (cachedShopTypes() || []) : [];
    const typeCats = [...new Set(typeIds.map((id) => all.find((t) => t.id === id)?.business_category_id).filter(Boolean))];
    let sql = '';
    const params = [];
    const qs = (list) => list.map(() => '?').join(', ');
    if (cats.length) { sql += ` OR ${a}.business_category_id IN (${qs(cats)})`; params.push(...cats); }
    if (typeIds.length) {
        sql += ` OR EXISTS (SELECT 1 FROM product_shop_type_assignments la WHERE la.product_id = ${a}.id AND la.shop_type_id IN (${qs(typeIds)}))`;
        params.push(...typeIds);
    }
    if (typeCats.length) { sql += ` OR (${a}.scope = 'common' AND ${a}.business_category_id IN (${qs(typeCats)}))`; params.push(...typeCats); }
    return { sql, params };
}

/** a ready-made product by barcode (any category), else one of the shop's own items: same use as Catalog.findByBarcode */
export async function findByBarcode(barcode, userId = null) {
    if (!barcode || !String(barcode).trim()) return null;
    const clean = String(barcode).trim();
    const p = await queryOne(
        `SELECT p.*, p.is_active AS is_available FROM catalog_products p
         WHERE LOWER(p.barcode) = LOWER(?) AND p.deleted_at IS NULL LIMIT 1`,
        [clean]
    );
    if (p) return p;
    return queryOne(
        'SELECT * FROM menu_items WHERE LOWER(barcode) = LOWER(?) AND (user_id IS NULL OR user_id = ?) LIMIT 1',
        [clean, userId]
    );
}

// ---------------------------------------------------------------- copies of the old tables' admin edits

/**
 * Copies one row of an old product table (small_business, kirana_store, …) to catalog_products, after the admin added,
 * edited or removed it there. A new product becomes dedicated to that table's shop type, as in the migration.
 * Never throws: the old table is still the one the admin saved to.
 */
export async function mirrorLegacyProduct(legacyTable, id) {
    try {
        if (!id || !(await catalogV2TablesReady())) return;
        const types = await loadShopTypes();
        const st = types.find((t) => t.legacy_table === legacyTable);
        if (!st) return;
        const r = await queryOne(`SELECT * FROM ${legacyTable} WHERE id = ?`, [id]);
        const now = new Date().toISOString();
        const existing = await queryOne('SELECT id, business_category_id FROM catalog_products WHERE id = ?', [id]);
        if (r?.deleted_at) {
            if (existing) {
                await query(
                    'UPDATE catalog_products SET deleted_at = ?, is_active = ?, updated_at = ? WHERE id = ?',
                    [r.deleted_at, bool(false), now, id]
                );
            }
            return;
        }
        if (!r) {
            // deleted from the old table: hidden here too (soft delete, nothing removed)
            if (existing) await query('UPDATE catalog_products SET deleted_at = ?, is_active = ?, updated_at = ? WHERE id = ?', [now, bool(false), now, id]);
            return;
        }
        const active = truthy(r.is_available === undefined ? true : r.is_available);
        if (existing) {
            if (existing.business_category_id !== st.business_category_id) return; // shared id, owned by the other category
            await query(
                `UPDATE catalog_products SET name = ?, price = ?, category = ?, image_url = ?, description = ?, barcode = ?,
                    barcode_type = ?, is_active = ?, deleted_at = NULL, updated_at = ? WHERE id = ?`,
                [r.name, Number(r.price) || 0, r.category || 'General', r.image_url || '', r.description || '', r.barcode || null,
                    r.barcode_type || 'INTERNAL', bool(active), now, id]
            );
            return;
        }
        const groups = await productGroupsFor(st.id);
        const group = groups.length ? pickGroup(groups, { category: r.category, name: r.name }) : null;
        await query(
            `INSERT INTO catalog_products (id, business_category_id, scope, product_group_id, category, name, description, price,
                barcode, barcode_type, image_url, sort_order, is_active, legacy_table, created_at, updated_at)
             VALUES (?, ?, 'dedicated', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
            [id, st.business_category_id, group?.id || null, r.category || 'General', r.name, r.description || '',
                Number(r.price) || 0, r.barcode || null, r.barcode_type || 'INTERNAL', r.image_url || '', bool(active),
                legacyTable, r.created_at || now, now]
        );
        await query(
            `INSERT INTO product_shop_type_assignments (product_id, shop_type_id, business_category_id, sort_order)
             VALUES (?, ?, ?, 0) ON CONFLICT DO NOTHING`,
            [id, st.id, st.business_category_id]
        );
    } catch (e) {
        console.warn(`⚠️ catalog v2: could not copy ${legacyTable}/${id}:`, e.message);
    }
}
