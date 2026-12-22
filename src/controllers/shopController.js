import Shop from '../models/Shop.js';
import UserMenuItem from '../models/UserMenuItem.js';
import RestaurantTable from '../models/RestaurantTable.js';
import { query } from '../config/database.js';
import { clearUserAuthCache } from '../middleware/auth.js';
import { paymentFieldsFromBody } from '../utils/paymentModes.js';
import { flag } from '../utils/gst.js';
import { processUploadImage } from '../utils/imageUpload.js';
import { shopTypeFields, shopTypeForShop } from '../models/CatalogV2.js';

const BUCKET_NAME = 'Shop_Profile';
// the same limit as the field in the app (Shop.jsx)
const MAX_RECEIPT_FOOTER = 120;

/**
 * Uploads a validated raster shop profile image to Supabase Storage bucket named 'Shop_Profile'
 * (or validates an external HTTP/HTTPS image URL). Rejects SVG uploads to prevent stored XSS.
 */
async function uploadShopProfileImage(rawData, shopName, userId) {
  const cleanName = (shopName || 'shop')
    .trim()
    .replace(/[^a-zA-Z0-9_\-]/g, '_')
    .replace(/_+/g, '_')
    .toLowerCase();

  return processUploadImage(rawData, {
    bucket: BUCKET_NAME,
    appendCacheBust: true,
    throwOnUploadError: true,
    objectPathBuilder: (ext) => `${cleanName}_${userId}_${Date.now()}.${ext}`
  });
}

export const getShop = async (req, res, next) => {
  try {
    const shop = await Shop.findByUserId(req.user.id);

    if (!shop) {
      return res.status(404).json({
        detail: 'Shop not found'
      });
    }

    // dynamic catalog: the shop type and its features (inventory, tables, khata, token); absent while it is off
    const shopType = await shopTypeForShop(shop).catch(() => null);
    res.json(shopType ? { ...shop, shop_type: shopType } : shop);
  } catch (err) {
    next(err);
  }
};

export const updateShop = async (req, res, next) => {
  try {
    const { name, address, phone, gstin, show_tax, tax_rate, invoice_prefix, invoice_sequence, invoice_format } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ detail: 'Shop name is required' });
    }

    if (name.trim().length < 2 || name.trim().length > 100) {
      return res.status(400).json({ detail: 'Shop name must be between 2 and 100 characters' });
    }

    if (phone && phone.trim()) {
      const digitsOnly = phone.trim().replace(/[^0-9]/g, '');
      const isValid10Digit = digitsOnly.length === 10 || (digitsOnly.length === 12 && digitsOnly.startsWith('91'));
      if (!isValid10Digit) {
        return res.status(400).json({ detail: 'Please enter a valid 10-digit mobile number' });
      }
    }

    if (address && address.trim().length > 300) {
      return res.status(400).json({ detail: 'Address cannot exceed 300 characters' });
    }

    const updates = {
      name: name.trim(),
      address: address?.trim() || '',
      phone: phone?.trim() || ''
    };

    if (gstin !== undefined) {
      updates.gstin = gstin ? String(gstin).trim().toUpperCase() : '';
    }

    if (show_tax !== undefined) {
      updates.show_tax = Number(show_tax);
    }

    if (tax_rate !== undefined) {
      updates.tax_rate = Number(tax_rate);
    }

    if (invoice_prefix !== undefined) {
      const cleanPrefix = String(invoice_prefix).trim().toUpperCase();
      if (invoice_format !== 'SEQ' && cleanPrefix && !/^[A-Za-z0-9]{1,8}$/.test(cleanPrefix)) {
        return res.status(400).json({ detail: 'Invoice prefix must be 1-8 alphanumeric characters' });
      }
      updates.invoice_prefix = cleanPrefix || 'SLP';
    }

    if (invoice_sequence !== undefined) {
      const seqNum = Number(invoice_sequence);
      if (isNaN(seqNum) || seqNum < 1) {
        return res.status(400).json({ detail: 'Sequence number must be at least 1' });
      }
      updates.invoice_sequence = Math.floor(seqNum);
    }

    if (invoice_format !== undefined) {
      updates.invoice_format = String(invoice_format).trim() || 'PREFIX-DATE-SEQ';
    }

    if (req.body.default_template_id !== undefined) {
      updates.default_template_id = String(req.body.default_template_id).trim();
    }

    // the shop's own message at the bottom of bills; empty = the receipt template's message
    if (req.body.receipt_footer !== undefined) {
      const message = String(req.body.receipt_footer ?? '').replace(/\s+/g, ' ').trim();
      if (message.length > MAX_RECEIPT_FOOTER) {
        return res.status(400).json({ detail: `The message at the bottom of bills cannot exceed ${MAX_RECEIPT_FOOTER} characters` });
      }
      updates.receipt_footer = message;
    }

    if (req.body.default_discount !== undefined) {
      const disc = parseFloat(req.body.default_discount);
      updates.default_discount = isNaN(disc) || disc < 0 ? 0 : disc;
    }

    if (req.body.business_type !== undefined) {
      const currentShop = await Shop.findByUserId(req.user.id);
      // Once a shop profile is created, the shop category cannot be changed
      if (!currentShop?.business_type) {
        // today's four types, or (dynamic catalog) any shop type the admin offers at sign-up
        Object.assign(updates, await shopTypeFields(req.body.business_type));
      }
    }

    // payment modes the shop takes (shown on the bill, stored as "Cash,UPI") and the UPI ID for the payment QR code
    if (req.body.payment_modes !== undefined || req.body.default_payment_mode !== undefined || req.body.upi_id !== undefined || req.body.split_payment !== undefined) {
      const current = await Shop.findByUserId(req.user.id);
      Object.assign(updates, paymentFieldsFromBody(req.body, current));
    }

    // GST switches: products carry GST, and whether bills show the GST breakdown
    if (req.body.gst_enabled !== undefined) updates.gst_enabled = flag(req.body.gst_enabled);
    if (req.body.gst_on_bill !== undefined) updates.gst_on_bill = flag(req.body.gst_on_bill);
    if (updates.gst_enabled === 0) updates.gst_on_bill = 0;

    if (req.body.table_count !== undefined) {
      const tCount = Number(req.body.table_count);
      if (!isNaN(tCount) && tCount >= 1 && tCount <= 200) {
        updates.table_count = Math.floor(tCount);
      }
    }

    if (req.body.logo_url !== undefined) {
      const logoInput = req.body.logo_url ? String(req.body.logo_url).trim() : '';
      if (!logoInput) {
        updates.logo_url = '';
      } else {
        const targetShopName = name?.trim() || req.user.name || req.user.username || 'shop';
        updates.logo_url = await uploadShopProfileImage(logoInput, targetShopName, req.user.id);
      }
    }

    const shop = await Shop.update(req.user.id, updates);
    clearUserAuthCache(req.user.id);

    if (!shop) {
      return res.status(404).json({ detail: 'Shop not found' });
    }

    const shopType = await shopTypeForShop(shop).catch(() => null);
    res.json(shopType ? { ...shop, shop_type: shopType } : shop);
  } catch (err) {
    next(err);
  }
};

export const uploadShopLogo = async (req, res, next) => {
  try {
    const { image, name } = req.body;
    if (!image) {
      return res.status(400).json({ detail: 'Image data is required' });
    }
    const targetShopName = name?.trim() || req.user.name || req.user.username || 'shop';
    const publicUrl = await uploadShopProfileImage(image, targetShopName, req.user.id);

    await Shop.update(req.user.id, { logo_url: publicUrl });
    clearUserAuthCache(req.user.id);

    res.json({ logo_url: publicUrl });
  } catch (err) {
    next(err);
  }
};