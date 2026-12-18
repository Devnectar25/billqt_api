import Bill from '../models/Bill.js';
import { query, beginTransaction } from '../config/database.js';
import { normalizeUnit, roundQty } from '../utils/units.js';
import { normalizeGstRate } from '../utils/gst.js';
import Shop from '../models/Shop.js';
import Template from '../models/Template.js';
import Subscription from '../models/Subscription.js';
import RestaurantTable from '../models/RestaurantTable.js';
import TableBill from '../models/TableBill.js';
import Inventory, { isInventoryType } from '../models/Inventory.js';
import Notification from '../models/Notification.js';
import PrintLock, { billKey, tableKey, cleanHolder } from '../models/PrintLock.js';
import { PRICING_ENABLED } from '../utils/features.js';
import { billsVisibleFrom, assertFeature, PLANS_ENABLED, getEntitlements, analyticsMonths, planYearMonths, monthBounds, addMonths, currentMonthKey, gstMonths } from '../utils/planEntitlements.js';
import Khata from '../models/Khata.js';

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });

// One thing at a time for a restaurant table (two phones saving the same order): the second waits for the first
// Only a few at once: each keeps a database connection while its work needs another, and must never use them all up.
const MAX_TABLE_LOCKS = 3;
let tableLocks = 0;
const tableQueue = [];
const withTableLock = async (tableId, work) => {
    if (tableLocks >= MAX_TABLE_LOCKS) await new Promise((resolve) => tableQueue.push(resolve));
    else tableLocks++;
    try {
        return await lockTable(tableId, work);
    } finally {
        const next = tableQueue.shift();
        if (next) next(); // takes this place over
        else tableLocks--;
    }
};
const lockTable = async (tableId, work) => {
    const tx = await beginTransaction();
    try {
        await tx.query('UPDATE restaurant_tables SET status = status WHERE id = ?', [tableId]);
        const result = await work();
        await tx.commit();
        return result;
    } catch (err) {
        await tx.rollback();
        throw err;
    } finally {
        tx.release();
    }
};

// ---------- Khata Book: a bill paid "on khata" goes on that regular customer's account ----------
// The app sends khata_customer_id with the bill. On a new bill it adds a credit entry; on an edit it updates it (or
// removes it when the bill is no longer on khata, khata_customer_id: null). Deleting the bill removes its entry.
const shopDay = (at) => new Date((at ? new Date(at).getTime() : Date.now()) + 330 * 60 * 1000).toISOString().slice(0, 10); // India date
const khataCustomerOf = async (req) => {
    const id = typeof req.body?.khata_customer_id === 'string' ? req.body.khata_customer_id.trim() : '';
    if (!id) return null;
    await assertFeature(req.user.id, 'khata'); // khata is part of Plan B and Plan C only
    const customer = await Khata.findCustomer(req.user.id, id);
    if (!customer) throw Object.assign(new Error('That khata customer was not found. Please pick the customer again.'), { statusCode: 400 });
    return customer;
};
const putBillOnKhata = (req, customer, bill) => Khata.linkBill(req.user.id, customer.id, {
    billId: bill.id,
    number: bill.number || '',
    total: Number(bill.total) || 0,
    date: shopDay(bill.created_at),
    createdBy: req.authUser?.id || req.user.id
});

export const getBills = async (req, res, next) => {
    try {
        const { page, limit, search, payment_mode, days_limit, from, is_saved, saved_only } = req.query;
        const options = {};
        if (page !== undefined && limit !== undefined) {
            options.page = page;
            options.limit = limit;
        }
        if (search) options.search = search;
        if (payment_mode) options.payment_mode = payment_mode;
        if (days_limit) options.daysLimit = days_limit;
        // from=<ISO of the shop's local midnight>: only bills made since then (the History page shows today only).
        // Same rule as the analytics: a midnight within the last day is accepted, anything else is ignored.
        if (from) {
            const fromDate = new Date(String(from));
            const now = Date.now();
            if (!Number.isNaN(fromDate.getTime()) && fromDate.getTime() <= now && now - fromDate.getTime() <= 25 * 60 * 60 * 1000) {
                options.fromDate = fromDate.toISOString();
            }
        }
        // Yearly plans: bills only as far back as the plan's history goes (Plan A today, B this month, C this financial
        // year). The app asks with its own `from` (the shop's local midnight / 1st / 1 April); anything earlier, or no
        // `from` at all, is held to the plan's start. A few hours' slack covers the phone's time zone.
        const floor = await billsVisibleFrom(req.user.id);
        if (floor) {
            const slack = 6 * 60 * 60 * 1000;
            const asked = from ? new Date(String(from)) : null;
            const ok = asked && !Number.isNaN(asked.getTime()) && asked.getTime() <= Date.now() && asked.getTime() >= floor.getTime() - slack;
            options.fromDate = (ok ? asked : floor).toISOString();
            delete options.daysLimit;
        }
        // to=<ISO>: bills made before it (History shows one month at a time: Jul, Aug, Sep...)
        if (req.query.to) {
            const toDate = new Date(String(req.query.to));
            if (!Number.isNaN(toDate.getTime())) options.toDate = toDate.toISOString();
        }
        if (is_saved !== undefined) options.is_saved = is_saved === 'true' || is_saved === '1' || is_saved === true;
        if (saved_only !== undefined) options.is_saved = saved_only === 'true' || saved_only === '1' || saved_only === true;

        const result = await Bill.findByUserId(req.user.id, options);
        res.json(result);
    } catch (err) {
        next(err);
    }
};

export const createBill = async (req, res, next) => {
    try {
        const {
            template_id,
            items,
            discount,
            tax_rate,
            payment_mode,
            customer_id,
            customer_name,
            customer_phone,
            number,
            template_name,
            template_width,
            table_number,
            table,
            table_name,
            tableId,
            table_id,
            is_saved
        } = req.body;
        
        // Validate items with proper checks
        if (!items || !items.length) {
            return res.status(400).json({ 
                detail: 'At least one item is required' 
            });
        }

        // Validate and normalize items
        const normalizedItems = items.map((item, index) => {
            const name = String(item.name || '').trim();
            const quantity = Number(item.quantity);
            const rate = Number(item.rate);

            if (!name) {
                throw badRequest(`Item ${index + 1}: Name is required`);
            }

            if (!Number.isFinite(quantity) || quantity <= 0) {
                throw badRequest(`Item ${index + 1}: Quantity must be more than 0`);
            }

            if (!Number.isFinite(rate) || rate < 0) {
                throw badRequest(`Item ${index + 1}: Rate cannot be negative`);
            }

            const barcode = item.barcode ? String(item.barcode).trim() : null;

            return { name, quantity: roundQty(quantity), rate, barcode, unit: normalizeUnit(item.unit), gst_rate: normalizeGstRate(item.gst_rate) };
        });
        
        // The app sends its own reference with a bill. A bill made offline is sent again until it is saved, so a
        // reference already saved gets that bill back instead of a second copy.
        const clientRef = typeof req.body.client_ref === 'string' ? req.body.client_ref.trim().slice(0, 64) : '';
        if (clientRef) {
            const already = await Bill.findByClientRef(req.user.id, clientRef);
            if (already) {
                const again = typeof already.toJSON === 'function' ? already.toJSON() : { ...already };
                return res.status(200).json({ ...again, already_saved: true });
            }
        }
        // A bill made offline: when it was made (accepted for the last 30 days, never in the future)
        const offline = req.body.offline === true;
        let madeAt = null;
        if (offline && req.body.created_at) {
            const at = new Date(req.body.created_at);
            const now = Date.now();
            if (!Number.isNaN(at.getTime()) && at.getTime() <= now + 5 * 60 * 1000 && at.getTime() >= now - 30 * 24 * 60 * 60 * 1000) {
                madeAt = new Date(Math.min(at.getTime(), now)).toISOString();
            }
        }

        const khataCustomer = await khataCustomerOf(req);

        // Get shop: auto-create default if not found
        let shop = await Shop.findByUserId(req.user.id);
        if (!shop) {
            shop = await Shop.create({
                user_id: req.user.id,
                name: `${req.user.name || 'My'} Shop`,
                phone: '',
                address: ''
            });
        }
        
        // Get template: use provided template metadata or default fallback
        let template = {
            id: template_id || 'default-1',
            name: template_name || 'Classic Receipt',
            width: template_width || '58mm'
        };
        // Only lookup custom templates in database if template_name is not provided and id is a custom uuid
        if (!template_name && template_id && template_id.length > 10) {
            const dbTemplate = await Template.findById(template_id) || await Template.findByIdAndUser(template_id, req.user.id);
            if (dbTemplate) {
                template = dbTemplate;
            }
        }
        
        // kirana / cloth shops: no bill for more than is in stock. A bill made offline was already given to the
        // customer, so it is saved as it is (the stock can go below zero and shows as such).
        if (isInventoryType(shop?.business_type) && !offline) {
            await Inventory.checkBill(req.user.id, normalizedItems, null, shop);
        }

        // Create bill with transaction
        const newBill = {
            user_id: req.user.id,
            template_id: template.id,
            customer_id: customer_id || null,
            customer_name: customer_name?.trim() || '',
            customer_phone: customer_phone?.trim() || '',
            table_number: table_number || table || table_name || tableId || table_id || '',
            number: number?.trim() || '',
            items: normalizedItems,
            discount: Number(discount) || 0,
            tax_rate: Number(tax_rate) || 0,
            payment_mode: payment_mode || 'Cash',
            shop_name: shop.name,
            shop_address: shop.address,
            shop_phone: shop.phone,
            template_name: template.name || template_name || '',
            template_width: template.width || template_width || '58mm',
            is_saved: is_saved,
            shop,
            ...(clientRef ? { client_ref: clientRef } : {}),
            ...(madeAt ? { created_at: madeAt } : {})
        };
        // The order on a restaurant table is one bill, whoever of the shop saves or prints it
        const orderTable = req.body.table_order === true && is_saved ? await RestaurantTable.find(req.user.id, newBill.table_number) : null;
        const holder = cleanHolder(req.body.holder);
        let bill = null;
        if (orderTable) {
            const outcome = await withTableLock(orderTable.id, async () => {
                const openId = await TableBill.find(req.user.id, orderTable.id);
                if (openId) {
                    const busy = await PrintLock.busyElsewhere(req.user.id, billKey(openId), holder);
                    if (busy) return { busy };
                    // printed a moment ago elsewhere: it is no longer waiting, so this is a new bill
                    if (!(await Bill.isPrinted(openId, req.user.id))) return { bill: await Bill.update(openId, req.user.id, newBill) };
                }
                const created = await Bill.create(newBill);
                await TableBill.set(req.user.id, orderTable.id, created.id);
                return { bill: created };
            });
            if (outcome.busy) {
                return res.status(409).json({ code: 'PRINTING_ELSEWHERE', detail: 'This is being printed on another device right now. Please wait a moment.', device: outcome.busy.device || '' });
            }
            bill = outcome.bill;
        } else {
            bill = await Bill.create(newBill);
        }

        // Only deduct stock if bill is directly printed (!is_saved).
        // Before printing the receipt, do NOT deduct the stock!
        const isSaved = is_saved === true || is_saved === 'true' || is_saved === 1 || is_saved === '1';
        if (!isSaved && isInventoryType(shop?.business_type)) {
            Inventory.syncBill(req.user.id, bill?.id, normalizedItems, bill?.number, shop).catch((e) => console.warn('⚠️ Stock update for bill:', e.message));
        }

        const rawTableId = table_number || table || table_name || '';
        if (!is_saved && rawTableId) {
            RestaurantTable.resetTable(req.user.id, rawTableId).catch(() => {});
        }

        // Return bill object augmented with quota if print bill
        const responseData = typeof bill.toJSON === 'function' ? bill.toJSON() : { ...bill };
        if (khataCustomer && responseData.id) {
            await putBillOnKhata(req, khataCustomer, responseData);
            responseData.khata_customer = { id: khataCustomer.id, name: khataCustomer.name };
        } else if (orderTable && responseData.id && req.body?.khata_customer_id === null) {
            // a room / table order saved again with another payment (it may have been on a khata before)
            await Khata.unlinkBill(req.user.id, responseData.id).catch((e) => console.warn('⚠️ Khata entry for bill:', e.message));
        }
        if (orderTable) responseData.table_linked = true;
        if (!is_saved) {
            responseData.quota = await Subscription.getQuotaByUserId(req.user.id).catch(() => null);
        }
        
        res.status(201).json(responseData);
    } catch (err) {
        if (err.statusCode) {
            return res.status(err.statusCode).json({ detail: err.message });
        }
        next(err);
    }
};

export const getBill = async (req, res) => {
    const { id } = req.params;
    const bill = await Bill.findByIdAndUser(id, req.user.id);
    
    if (!bill) {
        return res.status(404).json({ detail: 'Bill not found' });
    }
    // a bill older than the plan's history is not shown (it is kept; a bigger plan shows it again)
    const floor = await billsVisibleFrom(req.user.id);
    if (floor && bill.created_at && new Date(bill.created_at).getTime() < floor.getTime() - 6 * 60 * 60 * 1000) {
        return res.status(403).json({ code: 'PLAN_HISTORY', detail: 'This bill is older than your plan\'s billing history. Upgrade your plan to see older bills.' });
    }

    res.json(bill);
};

export const updateBill = async (req, res, next) => {
    try {
        const { id } = req.params;
        const {
            template_id,
            items,
            discount,
            tax_rate,
            payment_mode,
            customer_name,
            customer_phone,
            template_name,
            template_width,
            table_number,
            table,
            table_name
        } = req.body;

        if (!items || !items.length) {
            return res.status(400).json({ detail: 'At least one item is required' });
        }

        const normalizedItems = items.map((item, index) => {
            const name = String(item.name || '').trim();
            const quantity = Number(item.quantity);
            const rate = Number(item.rate);

            if (!name) throw badRequest(`Item ${index + 1}: Name is required`);
            if (!Number.isFinite(quantity) || quantity <= 0) throw badRequest(`Item ${index + 1}: Quantity must be more than 0`);
            if (!Number.isFinite(rate) || rate < 0) throw badRequest(`Item ${index + 1}: Rate cannot be negative`);

            return { name, quantity: roundQty(quantity), rate, barcode: item.barcode || null, unit: normalizeUnit(item.unit), gst_rate: normalizeGstRate(item.gst_rate) };
        });

        // The same bill can be open on another device: it must not change while that device prints it, nor after
        // that device printed it (the paper would no longer match)
        const holder = cleanHolder(req.body.holder);
        const printedBefore = await Bill.isPrinted(id, req.user.id).catch(() => false);
        if (holder) {
            const lock = await PrintLock.info(req.user.id, billKey(id));
            if (lock?.live && lock.holder !== holder) {
                return res.status(409).json({ code: 'PRINTING_ELSEWHERE', detail: 'This is being printed on another device right now. Please wait a moment.', device: lock.device || '' });
            }
            if (printedBefore && req.body.is_saved && lock?.printed_at && lock.printed_holder !== holder) {
                return res.status(409).json({ code: 'ALREADY_PRINTED', detail: 'This bill was already printed on another device, so it cannot be changed.', device: lock.printed_device || '', printed_at: lock.printed_at });
            }
        }
        const shop = await Shop.findByUserId(req.user.id).catch(() => null);
        // only the New Bill screen sends khata_customer_id; other edits leave the bill's khata entry as it is
        const khataSent = Object.prototype.hasOwnProperty.call(req.body || {}, 'khata_customer_id');
        const khataCustomer = khataSent ? await khataCustomerOf(req) : null;

        // what this bill already took out of stock counts as available again
        await Inventory.checkBill(req.user.id, normalizedItems, id, shop);

        const rawTableNum = table_number || table || table_name || '';
        const cleanTableNum = rawTableNum ? String(rawTableNum).trim() : null;

        const updated = await Bill.update(id, req.user.id, {
            template_id,
            template_name,
            template_width,
            customer_name: customer_name?.trim() || '',
            customer_phone: customer_phone?.trim() || '',
            table_number: cleanTableNum,
            discount: Number(discount) || 0,
            tax_rate: Number(tax_rate) || 0,
            payment_mode: payment_mode || 'Cash',
            items: normalizedItems
        });

        if (khataSent && updated) {
            const plain = typeof updated.toJSON === 'function' ? updated.toJSON() : updated;
            if (khataCustomer) {
                await putBillOnKhata(req, khataCustomer, { ...plain, id });
                updated.khata_customer = { id: khataCustomer.id, name: khataCustomer.name };
            } else {
                await Khata.unlinkBill(req.user.id, id);
            }
        }

        // the bill of the order on a table: the shop's other devices save and print this same bill
        if (req.body.table_order === true && cleanTableNum && !printedBefore) {
            const orderTable = await RestaurantTable.find(req.user.id, cleanTableNum);
            if (orderTable) {
                await TableBill.set(req.user.id, orderTable.id, id).catch((e) => console.warn('⚠️ Table bill:', e.message));
                if (updated) updated.table_linked = true;
            }
        }

        // Only sync stock if the bill was ALREADY printed.
        // If it's still a saved bill waiting to print, do NOT deduct stock before printing!
        if (printedBefore && isInventoryType(shop?.business_type)) {
            await Inventory.syncBill(req.user.id, id, normalizedItems, updated?.number, shop).catch((e) => console.warn('⚠️ Stock update for bill:', e.message));
        }

        res.json(updated);
    } catch (err) {
        if (err.message && err.message.includes('not found')) {
            return res.status(404).json({ detail: err.message, code: 'BILL_GONE' });
        }
        if (err.statusCode) {
            return res.status(err.statusCode).json({ detail: err.message });
        }
        next(err);
    }
};

/**
 * POST /bills/print-claim { holder, device, bill_id | table }
 * Called by a device right before it prints. Refused (409 / 403) when another device is printing the same bill or
 * table, when the last print credits are in use, or when the goods were just sold on another device.
 */
export const claimPrint = async (req, res, next) => {
    try {
        const holder = cleanHolder(req.body?.holder);
        const { bill_id: billId, table } = req.body || {};
        if (!holder || (!billId && !table)) return res.status(400).json({ detail: 'holder and bill_id or table are required' });
        const device = req.body.device;

        if (table) {
            const result = await PrintLock.claim(req.user.id, tableKey(table), { holder, device });
            return result.ok ? res.json({ ok: true }) : res.status(result.status).json(result.body);
        }

        const bill = await Bill.findByIdAndUser(billId, req.user.id);
        if (!bill) return res.status(404).json({ code: 'BILL_GONE', detail: 'Bill not found' });
        const [printed, quota, shop] = await Promise.all([
            Bill.isPrinted(billId, req.user.id),
            Subscription.getQuotaByUserId(req.user.id),
            Shop.findByUserId(req.user.id).catch(() => null)
        ]);
        // a bill that has not printed yet takes its items out of stock when it prints
        const stock = !printed && isInventoryType(shop?.business_type) ? await Inventory.needsFor(req.user.id, bill.items) : [];
        const result = await PrintLock.claim(req.user.id, billKey(billId), { holder, device, credit: PRICING_ENABLED && req.body.credit !== false, quota, stock });
        if (!result.ok) return res.status(result.status).json(result.body);

        // read again after the claim: another device may have finished printing it a moment ago
        const printedNow = printed || await Bill.isPrinted(billId, req.user.id);
        const elsewhere = printedNow && result.printed && result.printed.holder !== holder ? result.printed : null;
        res.json({ ok: true, printed: printedNow, printed_elsewhere: elsewhere ? { device: elsewhere.device, at: elsewhere.at } : null, quota });
    } catch (err) {
        next(err);
    }
};

/** POST /bills/print-release { holder, bill_id | table }: the print was cancelled or failed */
export const releasePrint = async (req, res) => {
    const holder = cleanHolder(req.body?.holder);
    const { bill_id: billId, table } = req.body || {};
    if (holder && billId) await PrintLock.release(req.user.id, billKey(billId), holder);
    if (holder && table) await PrintLock.release(req.user.id, tableKey(table), holder);
    res.json({ ok: true });
};

/**
 * GET /api/bills/analytics/month?month=YYYY-MM  (yearly plans: the dashboard's month analysis)
 * One month: sales, bills, average bill, items sold, payment modes, top items, GST, every day's sales and the best day.
 * Plus `rollup`: each month of the plan year as one total (Plan A's monthly revenue; the bills of past months are kept
 * but not shown to Plan A). Plan A opens this month; Plan B / C any month of the plan year. Days are India days.
 */
export const getMonthAnalytics = async (req, res, next) => {
    try {
        const ent = PLANS_ENABLED ? await getEntitlements(req.user.id) : null;
        const allowed = ent ? analyticsMonths(ent) : null;
        if (!allowed) {
            return res.status(403).json({ code: 'PLAN_FEATURE', feature: 'analytics', detail: 'The monthly analysis is part of the yearly plans. Choose a plan to see it.' });
        }
        const asked = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(req.query.month || '')) ? String(req.query.month) : allowed[allowed.length - 1];
        if (!allowed.includes(asked)) {
            return res.status(403).json({ code: 'PLAN_ANALYTICS_MONTH', detail: 'This month is not part of your plan\'s analysis. Upgrade your plan to see other months.', months: allowed });
        }
        const { start, end } = monthBounds(asked);
        const yearMonths = planYearMonths(ent);
        const yearStart = monthBounds(yearMonths[0]).start;
        const yearEnd = monthBounds(yearMonths[yearMonths.length - 1]).end;
        const [month, yearBills] = await Promise.all([
            Bill.getDayAnalytics(req.user.id, start.toISOString(), end.toISOString(), { includeItems: true }),
            query(
                `SELECT total, created_at FROM saved_bills WHERE user_id = ? AND created_at >= ? AND created_at < ?
                 UNION ALL
                 SELECT total, created_at FROM print_bills WHERE user_id = ? AND created_at >= ? AND created_at < ?`,
                [req.user.id, yearStart.toISOString(), yearEnd.toISOString(), req.user.id, yearStart.toISOString(), yearEnd.toISOString()]
            ).catch(() => [])
        ]);
        const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
        const IST = 330 * 60 * 1000;
        const dayOf = (at) => new Date(new Date(at).getTime() + IST).toISOString().slice(0, 10);

        // every day of the month (up to today), with its sales and bills
        const days = [];
        const today = dayOf(Date.now());
        for (let d = new Date(start.getTime()); d < end; d = new Date(d.getTime() + 86400000)) {
            const key = dayOf(d);
            if (key > today) break;
            days.push({ date: key, total: 0, count: 0 });
        }
        const byDay = new Map(days.map((d) => [d.date, d]));
        for (const b of month.bills || []) {
            const d = byDay.get(dayOf(b.created_at));
            if (d) { d.total += Number(b.total || 0); d.count += 1; }
        }
        days.forEach((d) => { d.total = r2(d.total); });
        const best = days.reduce((a, d) => (d.total > (a?.total || 0) ? d : a), null);

        // the plan year's months, one total each
        const rollup = yearMonths.map((k) => ({ month: k, total: 0, count: 0 }));
        const byMonth = new Map(rollup.map((m) => [m.month, m]));
        for (const b of yearBills || []) {
            const m = byMonth.get(dayOf(b.created_at).slice(0, 7));
            if (m) { m.total += Number(b.total || 0); m.count += 1; }
        }
        rollup.forEach((m) => { m.total = r2(m.total); });

        const { bills, ...summary } = month;
        res.json({
            month: asked,
            ...summary,
            active_days: days.filter((d) => d.count > 0).length,
            days,
            best_day: best && best.total > 0 ? best : null,
            rollup,
            allowed_months: allowed,
            plan: { tier: ent.tier, name: ent.plan_name, period_start: ent.period_start || null }
        });
    } catch (err) {
        next(err);
    }
};

/**
 * GET /api/bills/analytics/period?range=3m|6m|year  (Plan C: the dashboard analysis over several months)
 * 3m / 6m: this month and the months before it (3 or 6 in all). year: the plan year (it starts on the day the account
 * was registered). Never before the registration day. Totals, payment modes, top items, GST, each month's sales and the
 * best month.
 */
export const getPeriodAnalytics = async (req, res, next) => {
    try {
        const ent = PLANS_ENABLED ? await getEntitlements(req.user.id) : null;
        if (!ent || !ent.analytics_ranges || ent.needs_plan) {
            return res.status(403).json({ code: 'PLAN_FEATURE', feature: 'analytics_ranges', detail: 'The 3-month, 6-month and full-year analysis is part of Plan C. Upgrade your plan to see it.' });
        }
        const range = ['3m', '6m', 'year'].includes(String(req.query.range)) ? String(req.query.range) : 'year';
        const current = currentMonthKey();
        let months;
        if (range === 'year') months = planYearMonths(ent);
        else {
            const n = range === '3m' ? 3 : 6;
            months = Array.from({ length: n }, (_, i) => addMonths(current, i - (n - 1)));
        }
        const registered = ent.registered_at ? new Date(ent.registered_at) : null;
        let start = monthBounds(months[0]).start;
        if (registered && !Number.isNaN(registered.getTime()) && registered > start) {
            start = registered;
            months = months.filter((k) => monthBounds(k).end > registered);
        }
        if (range === 'year' && ent.period_start && new Date(ent.period_start) > start) start = new Date(ent.period_start);
        const end = new Date(Math.min(monthBounds(current).end.getTime(), Date.now() + 60 * 1000));

        const summary = await Bill.getDayAnalytics(req.user.id, start.toISOString(), end.toISOString(), { includeItems: true });
        const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
        const IST = 330 * 60 * 1000;
        const monthOfBill = (at) => new Date(new Date(at).getTime() + IST).toISOString().slice(0, 7);
        const byMonth = months.map((k) => ({ month: k, total: 0, count: 0 }));
        const index = new Map(byMonth.map((m) => [m.month, m]));
        for (const b of summary.bills || []) {
            const m = index.get(monthOfBill(b.created_at));
            if (m) { m.total += Number(b.total || 0); m.count += 1; }
        }
        byMonth.forEach((m) => { m.total = r2(m.total); });
        const best = byMonth.reduce((a, m) => (m.total > (a?.total || 0) ? m : a), null);
        const { bills, ...totals } = summary;
        res.json({
            range,
            from: start.toISOString(),
            to: end.toISOString(),
            ...totals,
            months: byMonth,
            active_months: byMonth.filter((m) => m.count > 0).length,
            best_month: best && best.total > 0 ? best : null,
            plan: { tier: ent.tier, name: ent.plan_name, period_start: ent.period_start || null }
        });
    } catch (err) {
        next(err);
    }
};

/**
 * GET /api/bills/gst-report?month=YYYY-MM | ?range=year   (yearly plans: Plan B last month, Plan C the plan year)
 * Taxable value, CGST, SGST and GST in total and by rate, one row per month, and every bill with GST.
 */
export const getGstReport = async (req, res, next) => {
    try {
        const ent = PLANS_ENABLED ? await getEntitlements(req.user.id) : null;
        const months = ent ? gstMonths(ent) : null;
        if (!months) {
            return res.status(403).json({ code: 'PLAN_FEATURE', feature: 'gst_report', detail: 'The GST report is part of Plan B and Plan C. Upgrade your plan to see it.' });
        }
        const wantYear = req.query.range === 'year';
        if (wantYear && ent.gst_months !== 'year') {
            return res.status(403).json({ code: 'PLAN_FEATURE', feature: 'gst_year', detail: 'The whole-year GST report is part of Plan C. Upgrade your plan to see it.', months });
        }
        let month = null;
        let start;
        let end;
        if (wantYear) {
            start = monthBounds(months[0]).start;
            end = monthBounds(months[months.length - 1]).end;
            const registered = ent.period_start ? new Date(ent.period_start) : null;
            if (registered && registered > start) start = registered;
        } else {
            month = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(req.query.month || '')) ? String(req.query.month) : months[months.length - 1];
            if (!months.includes(month)) {
                return res.status(403).json({ code: 'PLAN_GST_MONTH', detail: 'This month is not part of your plan\'s GST report. Upgrade your plan to see other months.', months });
            }
            ({ start, end } = monthBounds(month));
        }
        end = new Date(Math.min(end.getTime(), Date.now() + 60 * 1000));
        const [report, shop] = await Promise.all([
            Bill.getGstReport(req.user.id, start.toISOString(), end.toISOString()),
            Shop.findByUserId(req.user.id).catch(() => null)
        ]);
        res.json({
            period: wantYear ? 'year' : 'month',
            month,
            from: start.toISOString(),
            to: end.toISOString(),
            shop: { name: shop?.name || '', gstin: shop?.gstin || '', address: shop?.address || '', phone: shop?.phone || '' },
            ...report,
            allowed_months: months,
            can_year: ent.gst_months === 'year',
            can_download: ent.downloads === 'gst' || ent.downloads === 'all'
        });
    } catch (err) {
        next(err);
    }
};

export const getBillStats = async (req, res) => {
    const stats = await Bill.getTodaySales(req.user.id);
    res.json(stats);
};

/**
 * GET /api/bills/analytics/today?from=<ISO of the shop's local midnight>
 * Today's sales (the day resets at the shop's midnight) plus yesterday's totals to compare.
 */
export const getTodayAnalytics = async (req, res, next) => {
    try {
        const DAY = 24 * 60 * 60 * 1000;
        const now = Date.now();
        let from = new Date(String(req.query.from || ''));
        // only a midnight within the last day is accepted; otherwise the server's own midnight
        if (Number.isNaN(from.getTime()) || from.getTime() > now || now - from.getTime() > DAY + 60 * 60 * 1000) {
            from = new Date();
            from.setHours(0, 0, 0, 0);
        }
        const to = new Date(from.getTime() + DAY);
        const yFrom = new Date(from.getTime() - DAY);
        const [today, yesterday] = await Promise.all([
            Bill.getDayAnalytics(req.user.id, from.toISOString(), to.toISOString(), { includeItems: true }),
            Bill.getDayAnalytics(req.user.id, yFrom.toISOString(), from.toISOString(), { includeItems: false })
        ]);
        res.json({ ...today, yesterday: { total_sales: yesterday.total_sales, bill_count: yesterday.bill_count, avg_bill: yesterday.avg_bill } });
    } catch (err) {
        next(err);
    }
};

export const markBillAsPrinted = async (req, res, next) => {
    try {
        const { id } = req.params;
        const bill = await Bill.findByIdAndUser(id, req.user.id);
        if (!bill) {
            return res.status(404).json({ detail: 'Bill not found' });
        }
        const tableNum = bill?.table_number || bill?.table;

        const late = req.body?.late === true;
        const { moved } = (await Bill.markAsPrinted(id, req.user.id, { late })) || {};
        const holder = cleanHolder(req.body?.holder);
        if (holder) await PrintLock.release(req.user.id, billKey(id), holder, { printed: true, device: req.body?.device });

        // only the first print frees the table: a later copy must not clear the next customers' order
        if (tableNum && moved) {
            try {
                await Bill.clearTableOf(req.user.id, tableNum, id, { late });
            } catch (e) {}
        }

        // Receipt is printed: deduct stock now for inventory shops! Once per bill: a copy, or the same print reported by
        // a second device, takes nothing more out
        const shop = moved ? await Shop.findByUserId(req.user.id).catch(() => null) : null;
        if (moved && isInventoryType(shop?.business_type)) {
            const billItems = Array.isArray(bill.items) ? bill.items : (typeof bill.items === 'string' ? JSON.parse(bill.items || '[]') : []);
            await Inventory.syncBill(req.user.id, bill.id, billItems, bill.number, shop).catch((e) => console.warn('⚠️ Stock deduction on print:', e.message));
            await Notification.afterSale(req.user.id);
        }

        res.json({ message: 'Bill marked as printed', success: true, id, table_number: tableNum });
    } catch (err) {
        next(err);
    }
};

// "Payment collected?" after a bill printed: Cash, UPI or Card when it was paid, Credit (shown as Pending) when not yet
const COLLECT_MODES = { cash: 'Cash', upi: 'UPI', card: 'Card', credit: 'Credit' };
export const setBillPayment = async (req, res, next) => {
    try {
        const { id } = req.params;
        const mode = COLLECT_MODES[String(req.body?.payment_mode || '').trim().toLowerCase()];
        if (!mode) return res.status(400).json({ detail: 'payment_mode must be Cash, UPI, Card or Credit' });
        const bill = await Bill.findByIdAndUser(id, req.user.id);
        if (!bill) return res.status(404).json({ detail: 'Bill not found' });
        await Bill.setPaymentMode(id, req.user.id, mode);
        res.json({ success: true, id, payment_mode: mode });
    } catch (err) {
        next(err);
    }
};

export const markTableBillsAsPrinted = async (req, res, next) => {
    try {
        const { tableNumber } = req.params;
        const cleanTable = String(tableNumber || '').trim();
        // Fetch saved bills for table before markAsPrinted moves them from saved_bills
        const savedRows = await query(
            'SELECT id, number, items FROM saved_bills WHERE user_id = ? AND (table_number = ? OR table_number = ?)',
            [req.user.id, cleanTable, `Table ${cleanTable}`]
        ).catch(() => []);

        const count = await Bill.markTableAsPrinted(tableNumber, req.user.id);
        if (tableNumber) {
            try {
                await RestaurantTable.resetTable(req.user.id, tableNumber);
            } catch (e) {}
        }

        // Receipt is printed: deduct stock for these table bills
        const shop = await Shop.findByUserId(req.user.id).catch(() => null);
        if (isInventoryType(shop?.business_type) && Array.isArray(savedRows)) {
            for (const r of savedRows) {
                const billItems = Array.isArray(r.items) ? r.items : (typeof r.items === 'string' ? JSON.parse(r.items || '[]') : []);
                await Inventory.syncBill(req.user.id, r.id, billItems, r.number, shop).catch((e) => console.warn('⚠️ Stock update for table bill print:', e.message));
            }
        }

        res.json({ message: 'Table bills marked as printed', success: true, count, table_number: tableNumber });
    } catch (err) {
        next(err);
    }
};

export const deleteBill = async (req, res, next) => {
    try {
        const { id } = req.params;
        const busy = await PrintLock.busyElsewhere(req.user.id, billKey(id), cleanHolder(req.query.holder));
        if (busy) {
            return res.status(409).json({ code: 'PRINTING_ELSEWHERE', detail: 'This is being printed on another device right now. Please wait a moment.', device: busy.device || '' });
        }
        const deleted = await Bill.delete(id, req.user.id);
        
        if (!deleted) {
            return res.status(404).json({ detail: 'Bill not found or unauthorized' });
        }
        await Inventory.reverseBill(req.user.id, id).catch((e) => console.warn('⚠️ Stock restore for bill:', e.message));
        await Khata.unlinkBill(req.user.id, id).catch((e) => console.warn('⚠️ Khata entry for bill:', e.message));
        
        res.json({ message: 'Bill deleted successfully', id });
    } catch (err) {
        next(err);
    }
};