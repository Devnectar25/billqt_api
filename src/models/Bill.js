import { v4 as uuidv4 } from 'uuid';
import { normalizeUnit, roundQty } from '../utils/units.js';
import { normalizeGstRate } from '../utils/gst.js';
import { parseSplitPayment } from '../utils/paymentModes.js';
import { query, queryOne, insert, beginTransaction } from '../config/database.js';
import { generateBillNumber, calculateBillTotals } from '../utils/helpers.js';
import RestaurantTable from './RestaurantTable.js';
import TableBill from './TableBill.js';

export default class Bill {
    constructor(data) {
        this.id = data.id || uuidv4();
        this.user_id = data.user_id;
        this.template_id = data.template_id;
        this.customer_id = data.customer_id || null;
        this.customer_name = data.customer_name || '';
        this.customer_phone = data.customer_phone || '';
        this.number = data.number || generateBillNumber();
        // Postgres returns NUMERIC columns as text ("2.500"): hand quantities and money back as numbers
        this.items = (data.items || []).map((it) => ({
            ...it,
            quantity: it.quantity === undefined || it.quantity === null ? it.quantity : roundQty(it.quantity),
            ...(it.rate !== undefined && it.rate !== null ? { rate: Number(it.rate) } : {}),
            ...(it.amount !== undefined && it.amount !== null ? { amount: Number(it.amount) } : {}),
            unit: normalizeUnit(it.unit),
            gst_rate: normalizeGstRate(it.gst_rate)
        }));
        this.discount = Number(data.discount || 0);
        this.tax_rate = Number(data.tax_rate || 0);
        this.payment_mode = data.payment_mode || 'Cash';
        this.shop_name = data.shop_name || '';
        this.shop_address = data.shop_address || '';
        this.shop_phone = data.shop_phone || '';
        this.template_name = data.template_name || '';
        this.template_width = data.template_width || '58mm';
        this.subtotal = Number(data.subtotal || 0);
        this.tax_amount = Number(data.tax_amount || 0);
        this.total = Number(data.total !== undefined && data.total !== null ? data.total : (data.total_amount !== undefined && data.total_amount !== null ? data.total_amount : (data.amount !== undefined && data.amount !== null ? data.amount : 0)));
        this.total_amount = this.total;
        this.table_number = data.table_number || '';
        this.is_saved = data.is_saved !== undefined ? Number(data.is_saved) : 1;
        this.created_at = data.created_at;
    }

    static async create(billData) {
        const totals = calculateBillTotals(billData.items, billData.discount, billData.tax_rate);
        
        let shopInfo = billData.shop;
        if (!shopInfo && billData.user_id) {
            shopInfo = await queryOne('SELECT * FROM shops WHERE user_id = ?', [billData.user_id]);
        }
        shopInfo = shopInfo || {};

        let currentSeq = Number(shopInfo.invoice_sequence) || 1001;
        const prefix = shopInfo.invoice_prefix || 'SLP';
        const format = shopInfo.invoice_format || 'PREFIX-DATE-SEQ';

        let billNumber = billData.number ? String(billData.number).trim() : '';
        if (!billNumber || billNumber === 'SLP-DRAFT') {
            billNumber = generateBillNumber(prefix, currentSeq, format);
        }

        // Picks a number that is free in both tables. Runs inside the bill's transaction, after the shop's row is
        // locked, so two devices saving at the same moment get their numbers one after the other: never the same
        // number, and no gaps. Only the next few candidates are looked up (indexed on user_id + number).
        const BATCH = 25;
        const pickNumber = async (connection, shopSeq) => {
            let seq = shopSeq;
            const asked = billNumber;
            for (let round = 0; round < 40; round++) {
                const next = Array.from({ length: BATCH }, (_, i) => ({ number: generateBillNumber(prefix, seq + i, format), seq: seq + i }));
                // the number the device showed is kept when it is still free
                const candidates = round === 0 && asked
                    ? [next.find((c) => c.number === asked) || { number: asked, seq: shopSeq }, ...next.filter((c) => c.number !== asked)]
                    : next;
                const marks = candidates.map(() => '?').join(', ');
                const numbers = candidates.map((c) => c.number);
                const rows = await connection.query(
                    `SELECT number FROM saved_bills WHERE user_id = ? AND number IN (${marks})
                     UNION ALL
                     SELECT number FROM print_bills WHERE user_id = ? AND number IN (${marks})`,
                    [billData.user_id, ...numbers, billData.user_id, ...numbers]
                );
                const taken = new Set((rows || []).map((r) => r.number));
                const free = candidates.find((c) => !taken.has(c.number));
                if (free) return free;
                seq += BATCH;
            }
            return { number: generateBillNumber(prefix, seq, format), seq };
        };

        let insertedBill = null;
        let retryCount = 0;

        while (!insertedBill && retryCount < 25) {
            retryCount++;
            const connection = await beginTransaction();

            try {
                // row lock on the shop: bills of one shop are numbered one after the other, whichever device they come from
                await connection.query('UPDATE shops SET invoice_sequence = invoice_sequence WHERE user_id = ?', [billData.user_id]);
                const shopRows = await connection.query('SELECT invoice_sequence FROM shops WHERE user_id = ?', [billData.user_id]);
                const shopSeq = Math.max(Number(shopRows[0]?.invoice_sequence) || 1001, retryCount > 1 ? currentSeq : 0);
                const picked = await pickNumber(connection, shopSeq);
                currentSeq = picked.seq;
                billNumber = picked.number;

                const isSaved = billData.is_saved !== undefined ? Boolean(billData.is_saved) : false;

                // Atomic print quota verification inside transaction (only for printed bills, saving drafts does not consume print quota)
                if (!isSaved) {
                    const subRows = await connection.query(
                        `SELECT SUM(prints_count) as total_purchased FROM subscriptions WHERE user_id = ? AND (payment_status = 'completed' OR payment_status IS NULL)`,
                        [billData.user_id]
                    );
                    const purchasedPrints = Number(subRows[0]?.total_purchased || 0);
                    const totalPrints = 10 + purchasedPrints;

                    const billRows = await connection.query(
                        `SELECT COUNT(*) as used_count FROM print_bills WHERE user_id = ?`,
                        [billData.user_id]
                    );
                    const usedPrints = Number(billRows[0]?.used_count || 0);

                    if (totalPrints - usedPrints <= 0) {
                        const quotaErr = new Error('Print quota limit reached. You have 0 prints remaining. Please purchase a plan to create more bills.');
                        quotaErr.statusCode = 403;
                        throw quotaErr;
                    }
                }

                const rawTableNum = billData.table_number || billData.table || billData.table_name || '';
                const cleanTableNum = rawTableNum ? String(rawTableNum).trim() : null;
                const mainTable = isSaved ? 'saved_bills' : 'print_bills';
                const mainItemsTable = isSaved ? 'saved_bill_items' : 'print_bill_items';

                const bill = {
                    id: uuidv4(),
                    user_id: billData.user_id,
                    template_id: billData.template_id || 'default-1',
                    customer_id: billData.customer_id || null,
                    customer_name: billData.customer_name || '',
                    customer_phone: billData.customer_phone || '',
                    table_number: cleanTableNum,
                    number: billNumber,
                    discount: Number(billData.discount) || 0,
                    tax_rate: Number(billData.tax_rate) || 0,
                    payment_mode: billData.payment_mode || 'Cash',
                    shop_name: billData.shop_name || '',
                    shop_address: billData.shop_address || '',
                    shop_phone: billData.shop_phone || '',
                    template_name: billData.template_name || '',
                    template_width: billData.template_width || '58mm',
                    subtotal: totals.subtotal,
                    tax_amount: totals.tax_amount,
                    total: totals.total
                };
                // the app's reference (see findByClientRef) and, for a bill made offline, when it was made
                if (billData.client_ref) bill.client_ref = billData.client_ref;
                if (billData.created_at) bill.created_at = billData.created_at;

                // Insert into target separated table ONLY (saved_bills OR print_bills)
                const keys = Object.keys(bill);
                const values = Object.values(bill);
                const placeholders = keys.map(() => '?').join(', ');
                
                await connection.query(
                    `INSERT INTO ${mainTable} (${keys.join(', ')}) VALUES (${placeholders})`,
                    values
                );

                // Insert bill items snapshot into target separated items table using ONE batch insert
                const itemRows = (billData.items || []).map((item) => {
                    const quantity = roundQty(Number(item.quantity) || 1);
                    const rate = Number(item.rate) || 0;
                    return { id: uuidv4(), bill_id: bill.id, name: item.name, barcode: item.barcode || null, quantity, rate, amount: Math.round(quantity * rate * 100) / 100, unit: normalizeUnit(item.unit), gst_rate: normalizeGstRate(item.gst_rate) };
                });
                if (itemRows.length > 0) {
                    const itemPlaceholders = [];
                    const itemValues = [];
                    for (const r of itemRows) {
                        itemPlaceholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?)');
                        itemValues.push(r.id, r.bill_id, r.name, r.barcode, r.quantity, r.rate, r.amount, r.unit, r.gst_rate);
                    }
                    await connection.query(
                        `INSERT INTO ${mainItemsTable} (id, bill_id, name, barcode, quantity, rate, amount, unit, gst_rate) VALUES ${itemPlaceholders.join(', ')}`,
                        itemValues
                    );
                }

                // Increment shop's invoice sequence safely
                const nextShopSeq = Math.max(shopSeq, currentSeq) + 1;
                await connection.query(
                    `UPDATE shops SET invoice_sequence = ? WHERE user_id = ?`,
                    [nextShopSeq, billData.user_id]
                );

                await connection.commit();
                connection.release();

                // Everything in the bill is already known here, so it is returned directly instead of being
                // read back from the database (that was up to 3 more round-trips on every bill)
                insertedBill = new Bill({
                    ...bill,
                    items: itemRows,
                    is_saved: isSaved ? 1 : 0,
                    created_at: new Date().toISOString()
                });
            } catch (err) {
                await connection.rollback();
                connection.release();

                const isDupNumber = err.message?.includes('bills_number_key') || 
                                   err.message?.includes('_user_number') || 
                                   err.message?.includes('bills.number') || 
                                   err.message?.includes('saved_bills.number') || 
                                   err.message?.includes('UNIQUE constraint failed') ||
                                   err.message?.includes('Duplicate entry');

                if (isDupNumber && retryCount < 25) {
                    currentSeq++;
                    billNumber = '';
                    continue;
                }
                throw err;
            }
        }

        return insertedBill;
    }

    static async findById(id) {
        let billData = await queryOne('SELECT * FROM saved_bills WHERE id = ?', [id]);
        let itemsTable = 'saved_bill_items';

        if (!billData) {
            billData = await queryOne('SELECT * FROM print_bills WHERE id = ?', [id]);
            itemsTable = 'print_bill_items';
        }

        if (!billData) {
            billData = await queryOne('SELECT * FROM bills WHERE id = ?', [id]);
            itemsTable = 'bill_items';
        }

        if (!billData) return null;

        const items = await query(`SELECT * FROM ${itemsTable} WHERE bill_id = ?`, [id]);
        return new Bill({ ...billData, items });
    }

    /** The bill the app already sent with this reference (a bill made offline is sent until it is saved), or null */
    static async findByClientRef(userId, clientRef) {
        if (!userId || !clientRef) return null;
        const row = await queryOne('SELECT id FROM saved_bills WHERE user_id = ? AND client_ref = ?', [userId, clientRef]).catch(() => null)
            || await queryOne('SELECT id FROM print_bills WHERE user_id = ? AND client_ref = ?', [userId, clientRef]).catch(() => null);
        return row ? this.findByIdAndUser(row.id, userId) : null;
    }

    static async findByIdAndUser(id, userId) {
        let billData = await queryOne('SELECT * FROM saved_bills WHERE id = ? AND user_id = ?', [id, userId]);
        let itemsTable = 'saved_bill_items';
        const isSaved = billData ? 1 : 0; // saved = not printed yet

        if (!billData) {
            billData = await queryOne('SELECT * FROM print_bills WHERE id = ? AND user_id = ?', [id, userId]);
            itemsTable = 'print_bill_items';
        }

        if (!billData) {
            billData = await queryOne('SELECT * FROM bills WHERE id = ? AND user_id = ?', [id, userId]);
            itemsTable = 'bill_items';
        }

        if (!billData) return null;

        const items = await query(`SELECT * FROM ${itemsTable} WHERE bill_id = ?`, [id]);
        return new Bill({ ...billData, items, ...(itemsTable === 'bill_items' ? {} : { is_saved: isSaved }) });
    }

    static async findByUserId(userId, options = {}) {
        const { page, limit, search, payment_mode, daysLimit, fromDate, toDate, is_saved } = options;

        let baseSql = '';
        let params = [];
        let itemsFetchMode = 'both';

        if (is_saved === true || is_saved === 'true' || is_saved === 1 || is_saved === '1') {
            baseSql = `FROM saved_bills WHERE user_id = ?`;
            params = [userId];
            itemsFetchMode = 'saved';
        } else if (is_saved === false || is_saved === 'false' || is_saved === 0 || is_saved === '0') {
            baseSql = `FROM print_bills WHERE user_id = ?`;
            params = [userId];
            itemsFetchMode = 'print';
        } else {
            baseSql = `FROM (
                SELECT id, user_id, template_id, customer_id, customer_name, customer_phone, table_number, number, discount, tax_rate, payment_mode, shop_name, shop_address, shop_phone, template_name, template_width, subtotal, tax_amount, total, created_at, 1 as is_saved FROM saved_bills WHERE user_id = ?
                UNION ALL
                SELECT id, user_id, template_id, customer_id, customer_name, customer_phone, table_number, number, discount, tax_rate, payment_mode, shop_name, shop_address, shop_phone, template_name, template_width, subtotal, tax_amount, total, created_at, 0 as is_saved FROM print_bills WHERE user_id = ?
            ) all_bills WHERE 1=1`;
            params = [userId, userId];
            itemsFetchMode = 'both';
        }

        if (toDate) {
            baseSql += ` AND created_at < ?`;
            params.push(toDate);
        }
        if (fromDate) {
            baseSql += ` AND created_at >= ?`;
            params.push(fromDate);
        } else if (daysLimit) {
            const daysNum = Number(daysLimit) || 10;
            const cutoffDate = new Date(Date.now() - daysNum * 24 * 60 * 60 * 1000).toISOString();
            baseSql += ` AND created_at >= ?`;
            params.push(cutoffDate);
        }

        if (search && search.trim()) {
            baseSql += ` AND (number LIKE ? OR customer_name LIKE ? OR customer_phone LIKE ?)`;
            const term = `%${search.trim()}%`;
            params.push(term, term, term);
        }

        if (payment_mode && payment_mode !== 'All') {
            // a split bill ("Cash 2000 + UPI 3000") shows under each mode it used
            baseSql += ` AND (payment_mode = ? OR (payment_mode LIKE '%+%' AND (payment_mode LIKE ? OR payment_mode LIKE ?)))`;
            params.push(payment_mode, `${payment_mode} %`, `% ${payment_mode} %`);
        }

        const loadItemsForBills = async (billsList) => {
            if (!billsList || billsList.length === 0) return;
            const billIds = billsList.map(b => b.id);
            const placeholders = billIds.map(() => '?').join(',');

            let allItems = [];
            if (itemsFetchMode === 'saved') {
                allItems = await query(`SELECT * FROM saved_bill_items WHERE bill_id IN (${placeholders})`, billIds).catch(() => []);
            } else if (itemsFetchMode === 'print') {
                allItems = await query(`SELECT * FROM print_bill_items WHERE bill_id IN (${placeholders})`, billIds).catch(() => []);
            } else {
                const sItems = await query(`SELECT * FROM saved_bill_items WHERE bill_id IN (${placeholders})`, billIds).catch(() => []);
                const pItems = await query(`SELECT * FROM print_bill_items WHERE bill_id IN (${placeholders})`, billIds).catch(() => []);
                const bItems = await query(`SELECT * FROM bill_items WHERE bill_id IN (${placeholders})`, billIds).catch(() => []);
                allItems = [...(sItems || []), ...(pItems || []), ...(bItems || [])];
            }

            const itemsByBillId = {};
            for (const item of (allItems || [])) {
                if (!itemsByBillId[item.bill_id]) itemsByBillId[item.bill_id] = [];
                // Avoid duplicates if item exists in multiple tables
                if (!itemsByBillId[item.bill_id].some(existing => existing.id === item.id)) {
                    itemsByBillId[item.bill_id].push(item);
                }
            }
            for (const bill of billsList) {
                bill.items = itemsByBillId[bill.id] || [];
            }
        };

        // If pagination options are provided
        if (page !== undefined && limit !== undefined) {
            // page=abc, limit=-5 or limit=1000000 must not reach the database as they are
            const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 20));
            const safePage = Math.max(1, parseInt(page, 10) || 1);
            const offset = (safePage - 1) * safeLimit;
            const queryParams = [...params, safeLimit, offset];
            const pageSql = `${baseSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`;
            // one list (saved or printed): its count, its bills and their items are read at the same time, one wait
            // instead of three
            const itemsTable = itemsFetchMode === 'saved' ? 'saved_bill_items' : itemsFetchMode === 'print' ? 'print_bill_items' : null;
            const [countResult, bills, pageItems] = await Promise.all([
                queryOne(`SELECT COUNT(*) as total ${baseSql}`, params),
                query(`SELECT * ${pageSql}`, queryParams),
                itemsTable
                    ? query(`SELECT * FROM ${itemsTable} WHERE bill_id IN (SELECT id ${pageSql})`, queryParams).catch(() => null)
                    : null
            ]);
            const total = Number(countResult?.total || 0);

            if (pageItems) {
                const byBill = new Map(bills.map((b) => [b.id, []]));
                for (const item of pageItems) byBill.get(item.bill_id)?.push(item);
                for (const b of bills) b.items = byBill.get(b.id);
            } else {
                await loadItemsForBills(bills);
            }

            return {
                bills: bills.map(b => new Bill(b)),
                total,
                page: Number(page),
                limit: Number(limit),
                totalPages: Math.ceil(total / Number(limit)) || 1
            };
        }

        // Default: return all bills array
        const bills = await query(`SELECT * ${baseSql} ORDER BY created_at DESC`, params);
        await loadItemsForBills(bills);
        return bills.map(b => new Bill(b));
    }

    /**
     * One day's sales for the History page: totals, payment split, top items and every bill's time
     * (the app groups those by its own local hour). fromIso/toIso: the shop's local day in UTC.
     */
    static async getDayAnalytics(userId, fromIso, toIso, { includeItems = true } = {}) {
        const range = [userId, fromIso, toIso, userId, fromIso, toIso];
        // the day's bills, items sold and GST lines are read at the same time (one wait instead of three)
        const [bills, items, gstLines] = await Promise.all([
            query(
                `SELECT id, total, discount, payment_mode, created_at, 'saved' AS kind FROM saved_bills WHERE user_id = ? AND created_at >= ? AND created_at < ?
                 UNION ALL
                 SELECT id, total, discount, payment_mode, created_at, 'printed' AS kind FROM print_bills WHERE user_id = ? AND created_at >= ? AND created_at < ?`,
                range
            ).catch(() => []),
            includeItems
                ? query(
                    `SELECT LOWER(TRIM(i.name)) AS k, MIN(i.name) AS name, SUM(i.quantity) AS qty, SUM(i.amount) AS amount
                     FROM (
                        SELECT si.name, si.quantity, si.amount FROM saved_bill_items si JOIN saved_bills b ON b.id = si.bill_id
                            WHERE b.user_id = ? AND b.created_at >= ? AND b.created_at < ?
                        UNION ALL
                        SELECT pi.name, pi.quantity, pi.amount FROM print_bill_items pi JOIN print_bills b ON b.id = pi.bill_id
                            WHERE b.user_id = ? AND b.created_at >= ? AND b.created_at < ?
                     ) i
                     GROUP BY LOWER(TRIM(i.name))
                     ORDER BY SUM(i.amount) DESC`,
                    range
                ).catch(() => [])
                : Promise.resolve([]),
            // GST collected in the day's bills (line rates include GST; a bill discount is spread over its lines)
            includeItems
                ? query(
                    `SELECT si.bill_id, si.amount, si.gst_rate FROM saved_bill_items si JOIN saved_bills b ON b.id = si.bill_id
                        WHERE b.user_id = ? AND b.created_at >= ? AND b.created_at < ?
                     UNION ALL
                     SELECT pi.bill_id, pi.amount, pi.gst_rate FROM print_bill_items pi JOIN print_bills b ON b.id = pi.bill_id
                        WHERE b.user_id = ? AND b.created_at >= ? AND b.created_at < ?`,
                    range
                ).catch(() => [])
                : Promise.resolve([])
        ]);

        const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
        const list = bills || [];
        const gst = Bill.summarizeGst(list, gstLines || []);
        const total = list.reduce((s, b) => s + Number(b.total || 0), 0);
        const of = (kind) => list.filter((b) => b.kind === kind);
        const modes = new Map();
        const addMode = (mode, amount) => {
            const m = modes.get(mode) || { mode, count: 0, total: 0 };
            m.count++; m.total += amount;
            modes.set(mode, m);
        };
        for (const b of list) {
            const raw = String(b.payment_mode || 'Cash').trim();
            // a split bill: each part goes to its own mode (the bill counts once in each)
            const split = parseSplitPayment(raw);
            if (split) { split.forEach((p) => addMode(p.mode, p.amount)); continue; }
            const mode = /upi|gpay|phonepe|paytm/i.test(raw) ? 'UPI' : /card/i.test(raw) ? 'Card' : /cash/i.test(raw) || !raw ? 'Cash' : raw;
            addMode(mode, Number(b.total || 0));
        }
        const itemRows = (items || []).map((it) => ({ name: it.name, qty: r2(it.qty), amount: r2(it.amount) }));
        return {
            from: fromIso,
            to: toIso,
            total_sales: r2(total),
            bill_count: list.length,
            avg_bill: list.length ? r2(total / list.length) : 0,
            printed: { count: of('printed').length, total: r2(of('printed').reduce((s, b) => s + Number(b.total || 0), 0)) },
            saved: { count: of('saved').length, total: r2(of('saved').reduce((s, b) => s + Number(b.total || 0), 0)) },
            discount_total: r2(list.reduce((s, b) => s + Number(b.discount || 0), 0)),
            items_sold: r2(itemRows.reduce((s, it) => s + it.qty, 0)),
            payment_modes: [...modes.values()].map((m) => ({ ...m, total: r2(m.total) })).sort((a, b) => b.total - a.total),
            top_items: itemRows.slice(0, 5),
            gst,
            bills: list.map((b) => ({ total: r2(b.total), created_at: b.created_at }))
        };
    }

    /**
     * GST in a set of bills: { total, cgst, sgst, taxable, by_rate: [{ rate, taxable, gst }] }.
     * Each line's amount includes GST at its rate; the bill total (after discount) is spread over its lines.
     */
    static summarizeGst(bills, lines) {
        const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
        const billTotal = new Map((bills || []).map((b) => [b.id, Number(b.total || 0)]));
        const lineSum = new Map();
        for (const l of lines) lineSum.set(l.bill_id, (lineSum.get(l.bill_id) || 0) + Number(l.amount || 0));
        const byRate = new Map();
        let taxable = 0;
        let tax = 0;
        for (const l of lines) {
            const rate = normalizeGstRate(l.gst_rate);
            if (rate <= 0 || !billTotal.has(l.bill_id)) continue;
            const sum = lineSum.get(l.bill_id) || 0;
            const factor = sum > 0 ? Math.min(1, billTotal.get(l.bill_id) / sum) : 1;
            const gross = Number(l.amount || 0) * factor;
            const base = gross / (1 + rate / 100);
            const g = byRate.get(rate) || { rate, taxable: 0, gst: 0 };
            g.taxable += base;
            g.gst += gross - base;
            byRate.set(rate, g);
            taxable += base;
            tax += gross - base;
        }
        const total = r2(tax);
        const cgst = r2(total / 2);
        return {
            total,
            cgst,
            sgst: r2(total - cgst),
            taxable: r2(taxable),
            by_rate: [...byRate.values()].sort((a, b) => a.rate - b.rate).map((g) => ({ rate: g.rate, taxable: r2(g.taxable), gst: r2(g.gst) }))
        };
    }

    /**
     * GST report for bills made in [fromIso, toIso): GST in each bill comes from its lines (each line's amount includes
     * GST at its rate; the bill total after discount is spread over its lines), the same way as the dashboard's GST.
     * { summary, by_rate, months (one row per India month), bills (one row per bill with GST, newest first) }
     */
    static async getGstReport(userId, fromIso, toIso) {
        const range = [userId, fromIso, toIso, userId, fromIso, toIso];
        const [bills, lines] = await Promise.all([
            query(
                `SELECT id, number, customer_name, total, created_at FROM saved_bills WHERE user_id = ? AND created_at >= ? AND created_at < ?
                 UNION ALL
                 SELECT id, number, customer_name, total, created_at FROM print_bills WHERE user_id = ? AND created_at >= ? AND created_at < ?`,
                range
            ).catch(() => []),
            query(
                `SELECT si.bill_id, si.amount, si.gst_rate FROM saved_bill_items si JOIN saved_bills b ON b.id = si.bill_id
                    WHERE b.user_id = ? AND b.created_at >= ? AND b.created_at < ?
                 UNION ALL
                 SELECT pi.bill_id, pi.amount, pi.gst_rate FROM print_bill_items pi JOIN print_bills b ON b.id = pi.bill_id
                    WHERE b.user_id = ? AND b.created_at >= ? AND b.created_at < ?`,
                range
            ).catch(() => [])
        ]);
        const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
        const list = bills || [];
        const linesOf = new Map();
        for (const l of lines || []) {
            if (!linesOf.has(l.bill_id)) linesOf.set(l.bill_id, []);
            linesOf.get(l.bill_id).push(l);
        }
        const IST = 330 * 60 * 1000;
        const monthOf = (at) => new Date(new Date(at).getTime() + IST).toISOString().slice(0, 7);
        const months = new Map();
        const rows = [];
        for (const b of list) {
            const g = Bill.summarizeGst([b], linesOf.get(b.id) || []);
            const key = monthOf(b.created_at);
            const m = months.get(key) || { month: key, bills: 0, gst_bills: 0, sales: 0, taxable: 0, cgst: 0, sgst: 0, gst: 0 };
            m.bills += 1;
            m.sales += Number(b.total || 0);
            if (g.total > 0) {
                m.gst_bills += 1;
                m.taxable += g.taxable; m.cgst += g.cgst; m.sgst += g.sgst; m.gst += g.total;
                rows.push({
                    id: b.id, number: b.number || '', customer: b.customer_name || '', date: b.created_at,
                    taxable: g.taxable, cgst: g.cgst, sgst: g.sgst, gst: g.total, total: r2(b.total),
                    rates: g.by_rate.map((x) => x.rate)
                });
            }
            months.set(key, m);
        }
        const all = Bill.summarizeGst(list, lines || []);
        const sales = list.reduce((a, b) => a + Number(b.total || 0), 0);
        rows.sort((a, b) => new Date(b.date) - new Date(a.date));
        return {
            summary: {
                bills: list.length,
                gst_bills: rows.length,
                sales: r2(sales),
                taxable: all.taxable,
                cgst: all.cgst,
                sgst: all.sgst,
                gst: all.total
            },
            by_rate: all.by_rate.map((x) => ({ ...x, cgst: r2(x.gst / 2), sgst: r2(x.gst - r2(x.gst / 2)) })),
            months: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)).map((m) => ({
                ...m, sales: r2(m.sales), taxable: r2(m.taxable), cgst: r2(m.cgst), sgst: r2(m.sgst), gst: r2(m.gst)
            })),
            bills: rows
        };
    }

    static async getTodaySales(userId) {
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        const res = await queryOne(
            `SELECT COUNT(*) as count, COALESCE(SUM(total), 0) as total FROM (
                SELECT total, user_id, created_at FROM saved_bills WHERE user_id = ?
                UNION ALL
                SELECT total, user_id, created_at FROM print_bills WHERE user_id = ?
            ) all_today WHERE created_at >= ?`,
            [userId, userId, todayStart.toISOString()]
        );
        return {
            count: Number(res?.count || 0),
            total: Number(res?.total || 0)
        };
    }

    /**
     * The bill's table is cleared, unless it holds the order of another bill by now (new customers).
     * late: the print was reported later, so the table is cleared only when its order is surely this bill.
     */
    static async clearTableOf(userId, tableIdentifier, billId, { late = false } = {}) {
        const table = await RestaurantTable.find(userId, tableIdentifier);
        if (!table) return;
        const linked = await TableBill.linked(userId, table.id).catch(() => null);
        if (linked ? linked !== billId : late) return;
        await RestaurantTable.resetTable(userId, table.id);
    }

    /**
     * Records how a bill was paid after it printed: the "Payment collected?" question in the app.
     * Changes only payment_mode (Cash / UPI / Card, or Credit when the money is not collected yet), wherever the bill is kept.
     */
    static async setPaymentMode(id, userId, mode) {
        if (!id || !userId || !mode) return false;
        for (const table of ['saved_bills', 'print_bills', 'bills']) {
            await query(`UPDATE ${table} SET payment_mode = ? WHERE id = ? AND user_id = ?`, [mode, id, userId]);
        }
        return true;
    }

    static async markAsPrinted(id, userId, { late = false } = {}) {
        if (!id || !userId) return false;
        const connection = await beginTransaction();
        let tableToReset = null;
        let moved = false;
        try {
            // Two devices can report the same bill at the same moment: the second waits here for the first, then finds
            // the bill already moved and changes nothing
            await connection.query('UPDATE saved_bills SET number = number WHERE id = ? AND user_id = ?', [id, userId]);

            // Check if bill exists in saved_bills
            const savedRows = await connection.query(
                'SELECT * FROM saved_bills WHERE id = ? AND user_id = ?',
                [id, userId]
            );

            if (savedRows && savedRows.length > 0) {
                const bill = savedRows[0];
                tableToReset = bill.table_number || bill.table;

                // Check if already in print_bills
                const existingPrint = await connection.query(
                    'SELECT id FROM print_bills WHERE id = ?',
                    [id]
                );

                if (!existingPrint || existingPrint.length === 0) {
                    moved = true;
                    const keys = Object.keys(bill);
                    const values = Object.values(bill);
                    const placeholders = keys.map(() => '?').join(', ');
                    await connection.query(
                        `INSERT INTO print_bills (${keys.join(', ')}) VALUES (${placeholders})`,
                        values
                    );

                    // Move items
                    const items = await connection.query(
                        'SELECT * FROM saved_bill_items WHERE bill_id = ?',
                        [id]
                    );
                    for (const item of (items || [])) {
                        const itemKeys = Object.keys(item);
                        const itemValues = Object.values(item);
                        const itemPlaceholders = itemKeys.map(() => '?').join(', ');
                        await connection.query(
                            `INSERT INTO print_bill_items (${itemKeys.join(', ')}) VALUES (${itemPlaceholders})`,
                            itemValues
                        ).catch(() => {});
                    }
                }

                // Delete from saved_bills and saved_bill_items
                await connection.query('DELETE FROM saved_bill_items WHERE bill_id = ?', [id]);
                await connection.query('DELETE FROM saved_bills WHERE id = ? AND user_id = ?', [id, userId]);
            }

            // Also check bills table if table_number was saved there
            if (!tableToReset) {
                const billRows = await connection.query('SELECT table_number FROM bills WHERE id = ? AND user_id = ?', [id, userId]).catch(() => []);
                if (billRows && billRows.length > 0 && billRows[0].table_number) {
                    tableToReset = billRows[0].table_number;
                }
            }

            // Also update bills table if it exists
            await connection.query('UPDATE bills SET is_saved = 0 WHERE id = ? AND user_id = ?', [id, userId]).catch(() => {});

            await connection.commit();
            connection.release();

            // Reset table to AVAILABLE
            if (tableToReset) {
                try {
                    await this.clearTableOf(userId, tableToReset, id, { late });
                } catch (tErr) {
                    console.warn(`Could not reset table ${tableToReset} on bill print:`, tErr);
                }
            }

            // moved: this call is the one that turned the saved bill into a printed one
            return { moved };
        } catch (err) {
            await connection.rollback();
            connection.release();
            throw err;
        }
    }

    /** The bill has been printed (it is no longer among the saved bills) */
    static async isPrinted(id, userId) {
        const row = await queryOne('SELECT id FROM print_bills WHERE id = ? AND user_id = ?', [id, userId]);
        return Boolean(row);
    }

    static async markTableAsPrinted(tableIdentifier, userId) {
        if (!tableIdentifier || !userId) return 0;
        const cleanTable = String(tableIdentifier).trim();
        const savedRows = await query(
            'SELECT id FROM saved_bills WHERE user_id = ? AND (table_number = ? OR table_number = ?)',
            [userId, cleanTable, `Table ${cleanTable}`]
        );
        let count = 0;
        for (const row of (savedRows || [])) {
            await this.markAsPrinted(row.id, userId);
            count++;
        }
        try {
            await RestaurantTable.resetTable(userId, cleanTable);
        } catch (_) {}
        return count;
    }

    static async update(id, userId, billData) {
        let targetTable = 'saved_bills';
        let targetItemsTable = 'saved_bill_items';
        let bill = await queryOne('SELECT * FROM saved_bills WHERE id = ? AND user_id = ?', [id, userId]);

        if (!bill) {
            bill = await queryOne('SELECT * FROM print_bills WHERE id = ? AND user_id = ?', [id, userId]);
            if (bill) {
                targetTable = 'print_bills';
                targetItemsTable = 'print_bill_items';
            }
        }

        if (!bill) {
            bill = await queryOne('SELECT * FROM bills WHERE id = ? AND user_id = ?', [id, userId]);
            if (bill) {
                targetTable = 'bills';
                targetItemsTable = 'bill_items';
            }
        }

        if (!bill) {
            throw Object.assign(new Error('Saved bill not found or cannot be edited. Only saved bills can be edited.'), { statusCode: 404 });
        }

        const totals = calculateBillTotals(billData.items, billData.discount, billData.tax_rate);

        const connection = await beginTransaction();
        try {
            const rawTableNum = billData.table_number || billData.table || billData.table_name || '';
            const cleanTableNum = rawTableNum ? String(rawTableNum).trim() : null;

            await connection.query(
                `UPDATE ${targetTable} SET 
                    customer_name = ?, 
                    customer_phone = ?, 
                    table_number = ?, 
                    discount = ?, 
                    tax_rate = ?, 
                    payment_mode = ?, 
                    template_id = ?, 
                    template_name = ?, 
                    template_width = ?, 
                    subtotal = ?, 
                    tax_amount = ?, 
                    total = ?
                WHERE id = ? AND user_id = ?`,
                [
                    billData.customer_name || '',
                    billData.customer_phone || '',
                    cleanTableNum,
                    Number(billData.discount) || 0,
                    Number(billData.tax_rate) || 0,
                    billData.payment_mode || 'Cash',
                    billData.template_id || bill.template_id || 'default-1',
                    billData.template_name || bill.template_name || '',
                    billData.template_width || bill.template_width || '58mm',
                    totals.subtotal,
                    totals.tax_amount,
                    totals.total,
                    id,
                    userId
                ]
            );

            // Delete old items
            await connection.query(`DELETE FROM ${targetItemsTable} WHERE bill_id = ?`, [id]).catch(() => {});

            // Insert updated items in a single batch query
            if (billData.items && billData.items.length > 0) {
                const itemPlaceholders = [];
                const itemValues = [];
                for (const item of billData.items) {
                    const quantity = roundQty(Number(item.quantity) || 1);
                    const rate = Number(item.rate) || 0;
                    itemPlaceholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?)');
                    itemValues.push(
                        uuidv4(),
                        id,
                        item.name,
                        item.barcode || null,
                        quantity,
                        rate,
                        Math.round(quantity * rate * 100) / 100,
                        normalizeUnit(item.unit),
                        normalizeGstRate(item.gst_rate)
                    );
                }
                await connection.query(
                    `INSERT INTO ${targetItemsTable} (id, bill_id, name, barcode, quantity, rate, amount, unit, gst_rate) VALUES ${itemPlaceholders.join(', ')}`,
                    itemValues
                ).catch(() => {});
            }

            // Also keep legacy bills / bill_items in sync if present
            if (targetTable !== 'bills') {
                await connection.query(
                    `UPDATE bills SET 
                        customer_name = ?, 
                        customer_phone = ?, 
                        table_number = ?, 
                        discount = ?, 
                        tax_rate = ?, 
                        payment_mode = ?, 
                        template_id = ?, 
                        template_name = ?, 
                        template_width = ?, 
                        subtotal = ?, 
                        tax_amount = ?, 
                        total = ?
                    WHERE id = ? AND user_id = ?`,
                    [
                        billData.customer_name || '',
                        billData.customer_phone || '',
                        cleanTableNum,
                        Number(billData.discount) || 0,
                        Number(billData.tax_rate) || 0,
                        billData.payment_mode || 'Cash',
                        billData.template_id || bill.template_id || 'default-1',
                        billData.template_name || bill.template_name || '',
                        billData.template_width || bill.template_width || '58mm',
                        totals.subtotal,
                        totals.tax_amount,
                        totals.total,
                        id,
                        userId
                    ]
                ).catch(() => {});
            }

            await connection.commit();
            connection.release();

            return await Bill.findByIdAndUser(id, userId);
        } catch (err) {
            await connection.rollback();
            connection.release();
            throw err;
        }
    }

    static async delete(id, userId) {
        const connection = await beginTransaction();
        try {
            // Items are only removed when the bill itself belongs to this user
            let removed = 0;
            for (const [itemsTable, billsTable] of [
                ['saved_bill_items', 'saved_bills'],
                ['print_bill_items', 'print_bills'],
                ['bill_items', 'bills']
            ]) {
                await connection.query(
                    `DELETE FROM ${itemsTable} WHERE bill_id = ? AND bill_id IN (SELECT id FROM ${billsTable} WHERE id = ? AND user_id = ?)`,
                    [id, id, userId]
                );
                const res = await connection.query(`DELETE FROM ${billsTable} WHERE id = ? AND user_id = ?`, [id, userId]);
                removed += Number(res?.affectedRows || 0);
            }

            await connection.commit();
            connection.release();
            return removed > 0;
        } catch (err) {
            await connection.rollback();
            connection.release();
            throw err;
        }
    }
}