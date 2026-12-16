import { clearUserAuthCache } from '../middleware/auth.js';
import express from 'express';
import { adminAuthMiddleware, adminCan } from '../middleware/adminAuth.js';
import { catalogV2Enabled, catalogV2TablesReady } from '../config/catalogV2.js';
import { publicShopTypes, resolveShopType, productGroupsFor } from '../models/CatalogV2.js';
import AdminCatalogV2 from '../models/AdminCatalogV2.js';
import { processUploadImage } from '../utils/imageUpload.js';

// Dynamic catalog (docs/multi-business-architecture.md §6).
//   Public:  GET /api/shop-types               sign-up and "Change category" (signup=1: only those offered at sign-up)
//            GET /api/shop-types/:code/groups   a shop type's menu groups (the filter chips)
//   Admin:   /api/admin/catalog-v2/...          categories, shop types, groups, products, assignments (adminCan('menu'))
// While CATALOG_V2 is off, the public answers say { enabled: false } and the app keeps its built-in lists.

export const shopTypesRouter = express.Router();

shopTypesRouter.get('/', async (req, res, next) => {
    try {
        if (!(await catalogV2Enabled())) return res.json({ enabled: false, shop_types: [] });
        const signupOnly = req.query.signup === '1' || req.query.signup === 'true';
        res.set('Cache-Control', 'public, max-age=300');
        return res.json({ enabled: true, shop_types: await publicShopTypes({ signupOnly }) });
    } catch (err) { return next(err); }
});

shopTypesRouter.get('/:code/groups', async (req, res, next) => {
    try {
        if (!(await catalogV2Enabled())) return res.json({ enabled: false, groups: [] });
        const st = await resolveShopType(req.params.code);
        if (!st) return res.status(404).json({ detail: 'Unknown shop type' });
        res.set('Cache-Control', 'public, max-age=300');
        return res.json({ enabled: true, shop_type: st.code, groups: await productGroupsFor(st.id) });
    } catch (err) { return next(err); }
});

export const adminCatalogV2Router = express.Router();
const admin = [adminAuthMiddleware, adminCan('menu')];

const fail = (res, err, fallback) => {
    if (!err.statusCode) console.error(`❌ ${fallback}:`, err);
    return res.status(err.statusCode || 500).json({ detail: err.statusCode ? err.message : fallback });
};

// a picture sent as data (base64) is uploaded; a link is checked; '' clears it
const image = async (raw, folder, name) => {
    if (raw === undefined) return undefined;
    if (!raw) return '';
    const slug = String(name || 'item').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'item';
    return processUploadImage(raw, {
        bucket: 'catalog',
        fallbackBucket: 'menu-item-images',
        allowRelative: false,
        objectPathBuilder: (ext) => `${folder}/${slug}-${Date.now()}.${ext}`
    });
};

adminCatalogV2Router.get('/catalog-v2/status', ...admin, async (req, res) => {
    try {
        return res.json({ tables: await catalogV2TablesReady(), enabled: await catalogV2Enabled() });
    } catch (err) { return fail(res, err, 'Failed to read the catalog status'); }
});

adminCatalogV2Router.get('/catalog-v2/overview', ...admin, async (req, res) => {
    try {
        const { categories, links_ready } = await AdminCatalogV2.overview();
        return res.json({ categories, links_ready, enabled: await catalogV2Enabled() });
    } catch (err) { return fail(res, err, 'Failed to load the catalog setup'); }
});

// ---- business categories
adminCatalogV2Router.post('/catalog-v2/categories', ...admin, async (req, res) => {
    try {
        return res.status(201).json(await AdminCatalogV2.saveCategory(null, req.body || {}));
    } catch (err) { return fail(res, err, 'Failed to add the category'); }
});
adminCatalogV2Router.put('/catalog-v2/categories/:id', ...admin, async (req, res) => {
    try {
        const out = await AdminCatalogV2.saveCategory(req.params.id, req.body || {});
        return out ? res.json(out) : res.status(404).json({ detail: 'Category not found' });
    } catch (err) { return fail(res, err, 'Failed to save the category'); }
});

// ---- shop types
adminCatalogV2Router.post('/catalog-v2/shop-types', ...admin, async (req, res) => {
    try {
        const body = { ...(req.body || {}) };
        body.image_url = await image(body.image_url, 'shop-types', body.name);
        return res.status(201).json(await AdminCatalogV2.saveShopType(null, body));
    } catch (err) { return fail(res, err, 'Failed to add the shop type'); }
});
adminCatalogV2Router.put('/catalog-v2/shop-types/:id', ...admin, async (req, res) => {
    try {
        const body = { ...(req.body || {}) };
        body.image_url = await image(body.image_url, 'shop-types', body.name);
        const out = await AdminCatalogV2.saveShopType(req.params.id, body);
        return out ? res.json(out) : res.status(404).json({ detail: 'Shop type not found' });
    } catch (err) { return fail(res, err, 'Failed to save the shop type'); }
});
adminCatalogV2Router.delete('/catalog-v2/shop-types/:id', ...admin, async (req, res) => {
    try {
        // ?move_to=<shop type id>: the shops using it move there first
        const out = await AdminCatalogV2.removeShopType(req.params.id, { moveTo: req.query?.move_to || req.body?.move_to || '' });
        if (!out.deleted) return res.status(404).json({ detail: 'Shop type not found' });
        for (const uid of out.moved_user_ids || []) clearUserAuthCache(uid);
        return res.json({ deleted: true, moved_shops: out.moved_shops || 0 });
    } catch (err) { return fail(res, err, 'Failed to delete the shop type'); }
});
// a shop type's dedicated products, in order: { product_ids: [...] }
adminCatalogV2Router.put('/catalog-v2/shop-types/:id/products', ...admin, async (req, res) => {
    try {
        const out = await AdminCatalogV2.setShopTypeProducts(req.params.id, req.body?.product_ids);
        return out ? res.json(out) : res.status(404).json({ detail: 'Shop type not found' });
    } catch (err) { return fail(res, err, 'Failed to save the products of this shop type'); }
});

// products of other main categories, copied in (or assigned) for this shop type: { product_ids: [...] }
adminCatalogV2Router.post('/catalog-v2/shop-types/:id/import', ...admin, async (req, res) => {
    try {
        const out = await AdminCatalogV2.importToShopType(req.params.id, req.body?.product_ids);
        return out ? res.json(out) : res.status(404).json({ detail: 'Shop type not found' });
    } catch (err) { return fail(res, err, 'Failed to add the products'); }
});

// ---- product groups
adminCatalogV2Router.post('/catalog-v2/groups', ...admin, async (req, res) => {
    try {
        return res.status(201).json(await AdminCatalogV2.saveGroup(null, req.body || {}));
    } catch (err) { return fail(res, err, 'Failed to add the group'); }
});
adminCatalogV2Router.put('/catalog-v2/groups/:id', ...admin, async (req, res) => {
    try {
        const out = await AdminCatalogV2.saveGroup(req.params.id, req.body || {});
        return out ? res.json(out) : res.status(404).json({ detail: 'Group not found' });
    } catch (err) { return fail(res, err, 'Failed to save the group'); }
});
adminCatalogV2Router.delete('/catalog-v2/groups/:id', ...admin, async (req, res) => {
    try {
        const out = await AdminCatalogV2.removeGroup(req.params.id);
        return out.deleted ? res.json(out) : res.status(404).json({ detail: 'Group not found' });
    } catch (err) { return fail(res, err, 'Failed to delete the group'); }
});

// ---- products
adminCatalogV2Router.get('/catalog-v2/products', ...admin, async (req, res) => {
    try {
        const q = req.query;
        return res.json(await AdminCatalogV2.listProducts({
            category_id: String(q.category_id || ''), exclude_category_id: String(q.exclude_category_id || ''), shop_type_id: String(q.shop_type_id || ''), scope: String(q.scope || 'all'),
            search: String(q.search || ''), status: String(q.status || 'all'), page: q.page, limit: q.limit
        }));
    } catch (err) { return fail(res, err, 'Failed to load products'); }
});
adminCatalogV2Router.post('/catalog-v2/products/bulk', ...admin, async (req, res) => {
    try {
        const body = req.body || {};
        const rawItems = Array.isArray(body.items) ? body.items : [];
        const sanitizedItems = await Promise.all(rawItems.map(async (item) => {
            if (!item || typeof item !== 'object') return item;
            if (!item.image_url) return { ...item, image_url: item.image_url === '' ? '' : undefined };
            try {
                const validated = await image(item.image_url, 'products', item.name);
                return { ...item, image_url: validated };
            } catch (err) {
                // Keep row in bulk handler with explicit validation failure rather than aborting entire batch
                return { ...item, _imageError: err.message };
            }
        }));
        const invalidImageRows = sanitizedItems
            .map((it, idx) => (it?._imageError ? { row: Number(it.rowNumber) || idx + 1, name: it.name || `Row ${idx + 1}`, error: it._imageError } : null))
            .filter(Boolean);
        const validItems = sanitizedItems.filter((it) => !it?._imageError);
        const result = validItems.length > 0
            ? await AdminCatalogV2.bulkSaveProducts({ ...body, items: validItems })
            : { created: 0, updated: 0, skipped: 0, failed: 0, errors: [] };
        return res.status(200).json({
            ...result,
            failed: result.failed + invalidImageRows.length,
            errors: [...invalidImageRows, ...(result.errors || [])].slice(0, 100)
        });
    } catch (err) { return fail(res, err, 'Failed to bulk import products'); }
});
adminCatalogV2Router.post('/catalog-v2/products', ...admin, async (req, res) => {
    try {
        const body = { ...(req.body || {}) };
        body.image_url = await image(body.image_url, 'products', body.name);
        return res.status(201).json(await AdminCatalogV2.saveProduct(null, body));
    } catch (err) { return fail(res, err, 'Failed to add the product'); }
});
adminCatalogV2Router.put('/catalog-v2/products/:id', ...admin, async (req, res) => {
    try {
        const body = { ...(req.body || {}) };
        body.image_url = await image(body.image_url, 'products', body.name);
        const out = await AdminCatalogV2.saveProduct(req.params.id, body);
        return out ? res.json(out) : res.status(404).json({ detail: 'Product not found' });
    } catch (err) { return fail(res, err, 'Failed to save the product'); }
});
adminCatalogV2Router.delete('/catalog-v2/products/:id', ...admin, async (req, res) => {
    try {
        const out = await AdminCatalogV2.removeProduct(req.params.id);
        return out.deleted ? res.json(out) : res.status(404).json({ detail: 'Product not found' });
    } catch (err) { return fail(res, err, 'Failed to delete the product'); }
});
