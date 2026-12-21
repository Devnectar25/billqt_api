import crypto from 'crypto';

// Confirms with Razorpay that a payment really happened and was for enough money.
// The browser only tells us "a payment id"; anyone can send any id, so it is never trusted on its own.
const apiBase = () => (process.env.RAZORPAY_API_BASE || 'https://api.razorpay.com/v1').replace(/\/$/, '');

export const paymentsConfigured = () => Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);

// Development escape hatch only; it can never be switched on in production
export const unverifiedPaymentsAllowed = () =>
    process.env.ALLOW_UNVERIFIED_PAYMENTS === 'true' && process.env.NODE_ENV !== 'production';

// Creates a Razorpay order for a pack. The phone app's own payment screen needs one for every payment.
// The amount is whatever the server worked out, never a number from the app.
export const createOrder = async (amountRupees, receipt, notes = {}) => {
    if (!paymentsConfigured()) {
        return { ok: false, code: 'NOT_CONFIGURED', detail: 'Payment verification is not configured on the server.' };
    }
    try {
        const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64');
        const res = await fetch(`${apiBase()}/orders`, {
            method: 'POST',
            headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ amount: Math.round(amountRupees * 100), currency: 'INR', receipt, notes }),
            signal: AbortSignal.timeout(10000)
        });
        const order = await res.json().catch(() => null);
        if (!res.ok || !order?.id) {
            console.error('❌ Razorpay refused to create an order:', res.status, JSON.stringify(order)?.slice(0, 200));
            return { ok: false, code: 'ORDER_FAILED', detail: 'Could not start the payment. Please try again.' };
        }
        return { ok: true, order };
    } catch (e) {
        return { ok: false, code: 'GATEWAY_UNREACHABLE', detail: 'Could not reach the payment gateway to confirm the payment. Please try again.' };
    }
};

export const verifyPayment = async (paymentId, expectedRupees, expectedOrderId = null) => {
    if (!paymentsConfigured()) {
        return { ok: false, code: 'NOT_CONFIGURED', detail: 'Payment verification is not configured on the server.' };
    }
    if (!/^pay_[A-Za-z0-9]+$/.test(String(paymentId || ''))) {
        return { ok: false, code: 'BAD_PAYMENT_ID', detail: 'Invalid payment id.' };
    }
    let res;
    try {
        const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64');
        res = await fetch(`${apiBase()}/payments/${paymentId}`, {
            headers: { Authorization: `Basic ${auth}` },
            signal: AbortSignal.timeout(10000)
        });
    } catch (e) {
        return { ok: false, code: 'GATEWAY_UNREACHABLE', detail: 'Could not reach the payment gateway to confirm the payment. Please try again.' };
    }
    if (!res.ok) return { ok: false, code: 'NOT_FOUND', detail: 'This payment could not be found.' };
    const payment = await res.json().catch(() => null);
    if (!payment || (payment.status !== 'captured' && payment.status !== 'authorized')) {
        return { ok: false, code: 'NOT_PAID', detail: 'This payment was not completed.' };
    }
    if (String(payment.currency || 'INR').toUpperCase() !== 'INR') {
        return { ok: false, code: 'BAD_CURRENCY', detail: 'Unexpected payment currency.' };
    }
    // A payment made for one order cannot be used to claim another
    if (expectedOrderId && payment.order_id !== expectedOrderId) {
        return { ok: false, code: 'ORDER_MISMATCH', detail: 'This payment does not belong to this order.' };
    }
    if (Number(payment.amount) < Math.round(expectedRupees * 100)) {
        return { ok: false, code: 'AMOUNT_TOO_LOW', detail: 'The amount paid does not cover this pack.' };
    }
    return { ok: true, amountPaise: Number(payment.amount), payment };
};

const authHeader = () => `Basic ${Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64')}`;

// The order a payment was made for, as Razorpay has it (createOrder put the account and the plan in its notes).
// { ok: true, order } or { ok: false, code, detail }
export const fetchOrder = async (orderId) => {
    if (!paymentsConfigured()) return { ok: false, code: 'NOT_CONFIGURED', detail: 'Payment verification is not configured on the server.' };
    if (!/^order_[A-Za-z0-9]+$/.test(String(orderId || ''))) return { ok: false, code: 'NO_ORDER', detail: 'This payment was not made for a BillQT order.' };
    let res;
    try {
        res = await fetch(`${apiBase()}/orders/${orderId}`, { headers: { Authorization: authHeader() }, signal: AbortSignal.timeout(10000) });
    } catch (_) {
        return { ok: false, code: 'GATEWAY_UNREACHABLE', detail: 'Could not reach the payment gateway to confirm the payment. Please try again.' };
    }
    const order = await res.json().catch(() => null);
    if (!res.ok || !order?.id) return { ok: false, code: 'NOT_FOUND', detail: 'The order for this payment could not be found.' };
    return { ok: true, order };
};

// Every payment tried for an order. { ok: true, payments } or { ok: false, code, detail }
export const fetchOrderPayments = async (orderId) => {
    if (!paymentsConfigured()) return { ok: false, code: 'NOT_CONFIGURED', detail: 'Payment verification is not configured on the server.' };
    if (!/^order_[A-Za-z0-9]+$/.test(String(orderId || ''))) return { ok: false, code: 'NO_ORDER', detail: 'This payment was not made for a BillQT order.' };
    try {
        const res = await fetch(`${apiBase()}/orders/${orderId}/payments`, { headers: { Authorization: authHeader() }, signal: AbortSignal.timeout(10000) });
        const body = await res.json().catch(() => null);
        if (!res.ok || !Array.isArray(body?.items)) return { ok: false, code: 'NOT_FOUND', detail: 'The order for this payment could not be found.' };
        return { ok: true, payments: body.items };
    } catch (_) {
        return { ok: false, code: 'GATEWAY_UNREACHABLE', detail: 'Could not reach the payment gateway to confirm the payment. Please try again.' };
    }
};

// Takes the money of a payment that is only authorized (held on the card), so a plan is never given for money that
// Razorpay would hand back later. A payment captured meanwhile (auto-capture) counts as done.
// { ok: true } or { ok: false, code, detail }
export const capturePayment = async (paymentId, amountPaise) => {
    if (!paymentsConfigured()) return { ok: false, code: 'NOT_CONFIGURED', detail: 'Payment verification is not configured on the server.' };
    try {
        const res = await fetch(`${apiBase()}/payments/${paymentId}/capture`, {
            method: 'POST',
            headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ amount: Number(amountPaise), currency: 'INR' }),
            signal: AbortSignal.timeout(15000)
        });
        const body = await res.json().catch(() => null);
        if (res.ok && body?.status === 'captured') return { ok: true };
        const again = await fetch(`${apiBase()}/payments/${paymentId}`, { headers: { Authorization: authHeader() }, signal: AbortSignal.timeout(10000) });
        const now = await again.json().catch(() => null);
        if (again.ok && now?.status === 'captured') return { ok: true };
        console.error('❌ Razorpay did not capture an authorized payment:', paymentId, res.status, JSON.stringify(body)?.slice(0, 200));
        return { ok: false, code: 'NOT_CAPTURED', detail: 'Your payment is still being processed by the bank. Please try again in a minute.' };
    } catch (_) {
        return { ok: false, code: 'GATEWAY_UNREACHABLE', detail: 'Could not reach the payment gateway to confirm the payment. Please try again.' };
    }
};

export const verifyRazorpaySignature = (orderId, paymentId, signature) => {
    const secret = process.env.RAZORPAY_KEY_SECRET;
    if (!secret || !orderId || !paymentId || !signature) return false;
    const expectedHex = crypto
        .createHmac('sha256', secret)
        .update(`${orderId}|${paymentId}`)
        .digest('hex');
    const a = Buffer.from(expectedHex, 'hex');
    const b = Buffer.from(String(signature).trim(), 'hex');
    return a.length === 32 && a.length === b.length && crypto.timingSafeEqual(a, b);
};
