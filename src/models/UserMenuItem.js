import { v4 as uuidv4 } from 'uuid';
import { query, queryOne, insert, update, isPostgres } from '../config/database.js';
import { normalizeUnit } from '../utils/units.js';
import { normalizeGstRate } from '../utils/gst.js';
import { catalogV2Enabled, ensureCatalogAliases } from '../config/catalogV2.js';
import { resolveShopType, linkVisibilitySql } from './CatalogV2.js';

// Where a menu row's product comes from. Old catalog: one of five tables (the id says which). Dynamic catalog
// (CATALOG_V2): catalog_products first; the old tables stay joined as a fallback until they are retired.
const LEGACY = ['sb', 'mi', 'cg', 'hf', 'ks'];
const JOINS = `
            LEFT JOIN small_business sb ON umi.menu_item_id = sb.id
            LEFT JOIN menu_items mi ON umi.menu_item_id = mi.id
            LEFT JOIN clothing_garments cg ON umi.menu_item_id = cg.id
            LEFT JOIN hotel_food hf ON umi.menu_item_id = hf.id
            LEFT JOIN kirana_store ks ON umi.menu_item_id = ks.id`;

function source(v2) {
    const trueLit = isPostgres() ? 'TRUE' : '1';
    const col = (field, fallback, cpField = field) =>
        `COALESCE(${[...(v2 ? [`cp.${cpField}`] : []), ...LEGACY.map((a) => `${a}.${field}`), fallback].join(', ')})`;
    const ownCategory = `CASE WHEN mi.user_id IS NOT NULL AND LOWER(TRIM(mi.category)) NOT IN (
                    SELECT LOWER(TRIM(category)) FROM small_business WHERE category IS NOT NULL
                    UNION SELECT LOWER(TRIM(category)) FROM kirana_store WHERE category IS NOT NULL
                    UNION SELECT LOWER(TRIM(category)) FROM clothing_garments WHERE category IS NOT NULL
                    UNION SELECT LOWER(TRIM(category)) FROM hotel_food WHERE category IS NOT NULL${v2 ? `
                    UNION SELECT LOWER(TRIM(category)) FROM catalog_products WHERE category IS NOT NULL` : ''}
                ) THEN 1 ELSE 0 END as own_category`;
    return {
        v2,
        col,
        // a menu_items row wins, as before: the shop's own items, and the 42 old admin-list rows that share their id
        // with a kirana product (their availability was read from menu_items)
        joins: v2 ? `${JOINS}
            LEFT JOIN catalog_products cp ON umi.menu_item_id = cp.id AND mi.id IS NULL` : JOINS,
        fields: `
                ${col('name', "''")} as name,
                ${col('category', "'General'")} as category,
                ${ownCategory},
                ${col('image_url', "''")} as image_url,
                ${col('description', "''")} as description,
                ${col('barcode', "''")} as barcode,
                ${col('barcode_type', "'INTERNAL'")} as barcode_type,
                CASE WHEN mi.user_id IS NOT NULL THEN ${trueLit} ELSE ${col('is_available', trueLit, 'is_active')} END as is_available,
                ${col('price', '0')} as catalog_price,
                ${v2 ? 'cp.aliases' : 'NULL'} as aliases`
    };
}
// the dynamic catalog's "other names" column is added on first use, before any query reads it
const sourceNow = async () => {
    const v2 = await catalogV2Enabled();
    if (v2) await ensureCatalogAliases();
    return source(v2);
};

const UMI_FIELDS = `
                umi.id,
                umi.user_id,
                umi.menu_item_id,
                umi.custom_price,
                umi.custom_price as price,
                umi.is_active,
                COALESCE(umi.barcode_active, true) as barcode_active,
                umi.stock_qty,
                umi.low_stock_alert,
                umi.track_stock,
                umi.unit,
                umi.gst_rate,
                umi.created_at,
                umi.updated_at,`;

export default class UserMenuItem {
    constructor(data) {
        this.id = data.id;
        this.user_id = data.user_id;
        this.menu_item_id = data.menu_item_id;
        this.price = Number(data.price || data.custom_price || 0);
        this.custom_price = Number(data.custom_price || data.price || 0);
        this.catalog_price = Number(data.catalog_price || 0);
        this.name = data.name || '';
        this.category = data.category || 'General';
        this.own_category = Number(data.own_category) === 1;
        this.image_url = data.image_url || '';
        this.description = data.description || '';
        this.barcode = data.barcode || '';
        const rawBActive = data.barcode_active;
        this.barcode_active = (rawBActive === false || rawBActive === 0 || rawBActive === '0' || rawBActive === 'false') ? false : true;
        this.is_available = data.is_available !== undefined ? Boolean(data.is_available) : true;
        this.is_active = data.is_active !== undefined ? Boolean(data.is_active) : true;
        this.business_type = data.business_type || 'small_business';
        // stock (inventory shops): null stock_qty = not tracked yet
        const rawTrack = data.track_stock;
        this.track_stock = rawTrack === true || rawTrack === 1 || rawTrack === '1' || rawTrack === 't' || rawTrack === 'true';
        this.stock_qty = data.stock_qty === null || data.stock_qty === undefined ? null : Number(data.stock_qty);
        this.low_stock_alert = data.low_stock_alert === null || data.low_stock_alert === undefined ? 5 : Number(data.low_stock_alert);
        // loose item: sold by this measuring unit (kg, g, l, ml, m, dozen); null = counted in pieces
        this.unit = normalizeUnit(data.unit);
        // GST % added on top of the selling price (used when the shop has GST turned on)
        this.gst_rate = normalizeGstRate(data.gst_rate);
        // other names of a catalog product ("Golgappa; Puchka"), for search
        this.aliases = data.aliases || '';
        this.created_at = data.created_at;
        this.updated_at = data.updated_at;
    }

    static async findByUserId(userId, search = '', category = 'all', businessType = '') {
        const src = await sourceNow();
        const legacyType = `COALESCE(${LEGACY.map((x) => `${x}.business_type`).join(', ')}, 'small_business')`;
        let sql = `
            SELECT ${UMI_FIELDS}${src.fields},
                ${legacyType} as business_type
            FROM user_menu_items umi${src.joins}
            WHERE umi.user_id = ?
        `;
        const params = [userId];

        if (businessType && businessType !== 'all' && businessType !== 'All') {
            // Items the shop owner created themselves always show, whichever type they were tagged with
            // (older custom items were often saved under the wrong type and would otherwise stay hidden)
            const st = src.v2 ? await resolveShopType(businessType, { fallback: false }) : null;
            if (st) {
                // dynamic catalog: the products this shop type sees (dedicated to it, common in its category, or any
                // product of a main category or shop type the admin linked to it)
                const { sql: linkedSql, params: linked } = linkVisibilitySql(st, 'cp');
                sql += ` AND (
                    (cp.id IS NOT NULL AND (
                        EXISTS (SELECT 1 FROM product_shop_type_assignments a WHERE a.product_id = cp.id AND a.shop_type_id = ?)
                        OR (cp.scope = 'common' AND cp.business_category_id = ?)${linkedSql}
                    ))
                    OR (cp.id IS NULL AND LOWER(${legacyType}) = LOWER(?))
                    OR sb.user_id = umi.user_id
                    OR mi.user_id = umi.user_id
                )`;
                params.push(st.id, st.business_category_id, ...linked, businessType.trim());
            } else {
                sql += ` AND (
                    LOWER(${legacyType}) = LOWER(?)
                    OR sb.user_id = umi.user_id
                    OR mi.user_id = umi.user_id
                )`;
                params.push(businessType.trim());
            }
        }

        if (search && search.trim()) {
            sql += ` AND (
                LOWER(${src.col('name', "''")}) LIKE LOWER(?) OR 
                LOWER(${src.col('barcode', "''")}) LIKE LOWER(?) OR 
                LOWER(${src.col('category', "''")}) LIKE LOWER(?)${src.v2 ? ` OR
                LOWER(COALESCE(cp.aliases, '')) LIKE LOWER(?)` : ''}
            )`;
            params.push(`%${search.trim()}%`, `%${search.trim()}%`, `%${search.trim()}%`, ...(src.v2 ? [`%${search.trim()}%`] : []));
        }

        if (category && category !== 'all' && category !== 'All') {
            sql += ` AND LOWER(${src.col('category', "'General'")}) = LOWER(?)`;
            params.push(category.trim());
        }

        sql += ` ORDER BY umi.created_at DESC`;

        const rows = await query(sql, params);
        return (rows || []).map(r => new UserMenuItem(r));
    }

    static async findByIdAndUser(id, userId) {
        const src = await sourceNow();
        const sql = `
            SELECT ${UMI_FIELDS}${src.fields}
            FROM user_menu_items umi${src.joins}
            WHERE umi.id = ? AND umi.user_id = ?
        `;
        const data = await queryOne(sql, [id, userId]);
        return data ? new UserMenuItem(data) : null;
    }

    static async findByBarcodeAndUser(userId, barcode) {
        if (!barcode || !String(barcode).trim()) return null;
        const clean = String(barcode).trim();
        const src = await sourceNow();
        const sql = `
            SELECT ${UMI_FIELDS}${src.fields}
            FROM user_menu_items umi${src.joins}
            WHERE umi.user_id = ? 
              AND (LOWER(${src.col('barcode', "''")}) = LOWER(?))
              AND (umi.barcode_active IS NOT FALSE)
        `;
        const data = await queryOne(sql, [userId, clean]);
        return data ? new UserMenuItem(data) : null;
    }

    static async findByUserAndMenuItem(userId, menuItemId) {
        const sql = `SELECT * FROM user_menu_items WHERE user_id = ? AND menu_item_id = ?`;
        const data = await queryOne(sql, [userId, menuItemId]);
        return data || null;
    }

    static async create(userId, menuItemId, customPrice, barcodeActive = true, stock = null) {
        const isBActive = barcodeActive !== false;
        const unit = stock && stock.unit !== undefined ? normalizeUnit(stock.unit) : undefined;
        const gstRate = stock && stock.gstRate !== undefined ? normalizeGstRate(stock.gstRate) : undefined;
        const existing = await UserMenuItem.findByUserAndMenuItem(userId, menuItemId);
        if (existing) {
            const numPrice = Math.max(0, parseFloat(customPrice) || 0);
            await update(
                'user_menu_items',
                { custom_price: numPrice, is_active: true, barcode_active: isBActive, ...(unit !== undefined ? { unit } : {}), ...(gstRate !== undefined ? { gst_rate: gstRate } : {}), updated_at: new Date().toISOString() },
                'id = ? AND user_id = ?',
                [existing.id, userId]
            );
            return await UserMenuItem.findByIdAndUser(existing.id, userId);
        }

        // Prevent adding an item that has the same name as another item in user's menu
        const src = await sourceNow();
        const targetItem = await queryOne(`
            SELECT ${src.col('name', "''")} as name
            FROM (SELECT ? as menu_item_id) umi${src.joins}
        `, [menuItemId]);

        if (targetItem && targetItem.name) {
            const sameNameItem = await queryOne(`
                SELECT umi.id 
                FROM user_menu_items umi${src.joins}
                WHERE umi.user_id = ? AND umi.menu_item_id != ? AND LOWER(TRIM(${src.col('name', "''")})) = LOWER(TRIM(?))
                LIMIT 1
            `, [userId, menuItemId, targetItem.name]);

            if (sameNameItem) {
                const err = new Error(`Product "${targetItem.name}" is already in your menu.`);
                err.statusCode = 400;
                throw err;
            }
        }

        const id = uuidv4();
        const numPrice = Math.max(0, parseFloat(customPrice) || 0);
        const now = new Date().toISOString();

        const newItem = {
            id,
            user_id: userId,
            menu_item_id: menuItemId,
            custom_price: numPrice,
            is_active: true,
            barcode_active: isBActive,
            unit: unit || null,
            gst_rate: gstRate || 0,
            created_at: now,
            updated_at: now
        };
        const openingQty = stock && stock.qty !== undefined && stock.qty !== null && stock.qty !== '' ? Number(stock.qty) : null;
        if (openingQty !== null && Number.isFinite(openingQty)) {
            newItem.track_stock = true;
            newItem.stock_qty = Math.max(0, openingQty);
        }
        if (stock && stock.lowAlert !== undefined && stock.lowAlert !== null && stock.lowAlert !== '' && Number.isFinite(Number(stock.lowAlert))) {
            newItem.low_stock_alert = Math.max(0, Number(stock.lowAlert));
        }

        await insert('user_menu_items', newItem);
        if (newItem.track_stock) {
            await insert('stock_movements', {
                id: uuidv4(),
                user_id: userId,
                user_menu_item_id: id,
                change: newItem.stock_qty,
                balance_after: newItem.stock_qty,
                reason: 'opening',
                note: 'Opening stock',
                created_at: now
            }).catch(() => null);
        }
        return await UserMenuItem.findByIdAndUser(id, userId);
    }

    static async update(id, userId, updates) {
        const existing = await UserMenuItem.findByIdAndUser(id, userId);
        if (!existing) return null;

        const updateFields = {};
        if (updates.price !== undefined || updates.custom_price !== undefined) {
            const rawPrice = updates.custom_price !== undefined ? updates.custom_price : updates.price;
            updateFields.custom_price = Math.max(0, parseFloat(rawPrice) || 0);
        }
        if (updates.is_active !== undefined) {
            updateFields.is_active = Boolean(updates.is_active);
        }
        if (updates.barcode_active !== undefined) {
            updateFields.barcode_active = Boolean(updates.barcode_active);
        }
        if (updates.low_stock_alert !== undefined && updates.low_stock_alert !== null && updates.low_stock_alert !== '' && Number.isFinite(Number(updates.low_stock_alert))) {
            updateFields.low_stock_alert = Math.max(0, Number(updates.low_stock_alert));
        }
        if (updates.track_stock !== undefined) {
            updateFields.track_stock = Boolean(updates.track_stock);
        }
        if (updates.unit !== undefined) {
            updateFields.unit = normalizeUnit(updates.unit);
        }
        if (updates.gst_rate !== undefined) {
            updateFields.gst_rate = normalizeGstRate(updates.gst_rate);
        }
        updateFields.updated_at = new Date().toISOString();

        await update('user_menu_items', updateFields, 'id = ? AND user_id = ?', [id, userId]);
        return await UserMenuItem.findByIdAndUser(id, userId);
    }

    static async delete(id, userId) {
        const result = await query(
            'DELETE FROM user_menu_items WHERE id = ? AND user_id = ?',
            [id, userId]
        );
        const affected = result ? (result.affectedRows || result.changes || 0) : 0;
        return affected > 0;
    }

    static async deleteAllByUserId(userId) {
        const result = await query(
            'DELETE FROM user_menu_items WHERE user_id = ?',
            [userId]
        );
        const affected = result ? (result.affectedRows || result.changes || 0) : 0;
        return affected;
    }
}

