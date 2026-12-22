import { v4 as uuidv4 } from 'uuid';
import { query, queryOne, insert, update } from '../config/database.js';
import { parsePaymentModes, pickDefaultPaymentMode, normalizeUpiId, splitPaymentOn } from '../utils/paymentModes.js';
import { flag } from '../utils/gst.js';

export default class Shop {
    constructor(data) {
        this.id = data.id || uuidv4();
        this.user_id = data.user_id;
        this.name = data.name;
        this.address = data.address || '';
        this.phone = data.phone || '';
        this.gstin = data.gstin || '';
        this.logo_url = data.logo_url || '';
        this.show_tax = data.show_tax !== undefined ? Number(data.show_tax) : 1;
        this.tax_rate = Number(data.tax_rate !== undefined ? data.tax_rate : 18.00);
        this.invoice_prefix = data.invoice_prefix || 'SLP';
        this.invoice_sequence = Number(data.invoice_sequence || 1001);
        this.invoice_format = data.invoice_format || 'PREFIX-DATE-SEQ';
        this.default_template_id = data.default_template_id || '';
        this.default_discount = Number(data.default_discount !== undefined ? data.default_discount : 0);
        this.business_type = data.business_type || 'small_business';
        // dynamic catalog: the shop's row in shop_types (null until `npm run catalog:migrate` links it)
        this.shop_type_id = data.shop_type_id || null;
        this.table_count = Number(data.table_count || 10);
        // payment modes shown on this shop's bills (all of them until the owner chooses) and the one picked first
        this.payment_modes = parsePaymentModes(data.payment_modes);
        // 1: bills offer "Split / Coupon" (part cash, part UPI...); 0: the owner turned it off
        this.split_payment = splitPaymentOn(data.payment_modes) ? 1 : 0;
        this.default_payment_mode = pickDefaultPaymentMode(data.default_payment_mode, this.payment_modes, this.split_payment === 1);
        // UPI ID the payment QR code on bills is made from
        this.upi_id = normalizeUpiId(data.upi_id);
        // the shop's own last line on its bills ('' = the message of the receipt template)
        this.receipt_footer = data.receipt_footer || '';
        // GST: products carry a GST % (added to their price) / bills show the GST breakdown
        this.gst_enabled = flag(data.gst_enabled);
        this.gst_on_bill = this.gst_enabled ? flag(data.gst_on_bill) : 0;
        this.created_at = data.created_at;
        this.updated_at = data.updated_at;
    }

    static async create(shopData) {
        const shop = {
            id: uuidv4(),
            logo_url: shopData.logo_url || '',
            business_type: shopData.business_type || 'small_business',
            ...shopData
        };
        await insert('shops', shop);
        return new Shop(shop);
    }

    static async findByUserId(userId) {
        const data = await queryOne('SELECT * FROM shops WHERE user_id = ?', [userId]);
        return data ? new Shop(data) : null;
    }

    static async update(userId, updates) {
        const result = await update('shops', updates, 'user_id = ?', [userId]);
        if (result.affectedRows === 0) return null;
        
        return await Shop.findByUserId(userId);
    }

    static async findById(id) {
        const data = await queryOne('SELECT * FROM shops WHERE id = ?', [id]);
        return data ? new Shop(data) : null;
    }
}