import Shop from '../models/Shop.js';
import { resolveShopType } from '../models/CatalogV2.js';
import { PLANS_ENABLED, getEntitlements } from '../utils/planEntitlements.js';
import { sendMail } from './mailer.js';

// New sign-up waiting on payment: when a new account is created and must buy a plan before it can bill (yearly plans,
// PLANS_ENABLED=true), the shop's details are emailed to the BillQT team so they can follow up.
// Recipients: SIGNUP_ALERT_TO (comma separated), default support@billqt.com and sales@devnectar.in.

const DEFAULT_TO = ['support@billqt.com', 'sales@devnectar.in'];
const recipients = () => {
    const list = String(process.env.SIGNUP_ALERT_TO || '').split(',').map((s) => s.trim()).filter(Boolean);
    return list.length ? list : DEFAULT_TO;
};

const escapeHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const oneLine = (v) => String(v || '').replace(/[\r\n\t]+/g, ' ').trim();
const indiaTime = (at) => {
    const d = at ? new Date(at) : new Date();
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST';
};
const listText = (v) => {
    if (Array.isArray(v)) return v.join(', ');
    const s = String(v || '').trim();
    if (s.startsWith('[')) { try { return JSON.parse(s).join(', '); } catch (_) { /* plain text */ } }
    return s.split(',').map((x) => x.trim()).filter(Boolean).join(', ');
};

/**
 * Called after sign-up created the account and its shop. Sends nothing unless that account has to pay for a plan.
 * Never throws: a mail problem must not affect sign-up.
 */
export async function notifyNewSignupPendingPayment(user) {
    try {
        if (!PLANS_ENABLED || !user?.id) return;
        const ent = await getEntitlements(user.id);
        if (!ent?.needs_plan) return;

        const shop = await Shop.findByUserId(user.id).catch(() => null);
        const type = shop?.business_type ? await resolveShopType(shop.business_type, { fallback: false }).catch(() => null) : null;
        const shopName = oneLine(shop?.name) || 'New shop';

        const rows = [
            ['Shop name', shopName],
            ['Shop type', type?.name || shop?.business_type || '—'],
            ['Owner name', oneLine(user.name) || '—'],
            ['Mobile', user.phone || shop?.phone || '—'],
            ['Email', user.email || '—'],
            ['Address', oneLine(shop?.address) || '—'],
            ['GSTIN', shop?.gstin || '—'],
            ['Payment modes', listText(shop?.payment_modes) || '—'],
            ['UPI ID', shop?.upi_id || '—'],
            ['Signed up', indiaTime(user.created_at)],
            ['Plan status', 'Payment pending: has not bought a plan yet'],
            ['Account ID', user.id]
        ];

        const text = [
            'A new BillQT account was created and is waiting for plan payment.',
            '',
            ...rows.map(([k, v]) => `${k}: ${v}`)
        ].join('\n');
        const cell = 'padding:8px 12px;border-bottom:1px solid #e2e8f0;font-size:14px;';
        const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#0f172a;max-width:640px">
  <h2 style="margin:0 0 6px;font-size:18px;color:#0369a1">New sign-up waiting for payment</h2>
  <p style="margin:0 0 12px;font-size:14px;color:#475569">A new BillQT account was created and has not bought a plan yet.</p>
  <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;border:1px solid #e2e8f0">
    ${rows.map(([k, v]) => `<tr><td style="${cell}width:130px;color:#64748b;font-weight:bold">${k}</td><td style="${cell}">${escapeHtml(v)}</td></tr>`).join('')}
  </table>
</div>`;

        await sendMail({
            to: recipients().join(', '),
            subject: `New BillQT sign-up (payment pending): ${shopName}`.slice(0, 200),
            text,
            html,
            ...(user.email ? { replyTo: { name: oneLine(user.name) || shopName, address: user.email } } : {})
        });
        console.log('📧 Sign-up alert sent for account:', user.id);
    } catch (err) {
        console.warn('⚠️ Sign-up alert email failed:', err.code || '', err.message);
    }
}
