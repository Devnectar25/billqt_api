import Subscription from '../models/Subscription.js';
import PrintLedger, { cleanPrintId } from '../models/PrintLedger.js';
import { v4 as uuidv4 } from 'uuid';
import PrintLock, { billKey, cleanHolder } from '../models/PrintLock.js';
import { query, isPostgres, beginTransaction } from '../config/database.js';
import { PRICING_ENABLED } from '../utils/features.js';
import { PLANS_ENABLED, TIERS, getEntitlements, clearEntitlementsCache } from '../utils/planEntitlements.js';
import Shop from '../models/Shop.js';
import { resolveShopType } from '../models/CatalogV2.js';
import { priceForPrints, MIN_PRINTS, MAX_PRINTS } from '../utils/pricing.js';
import { verifyPayment, verifyRazorpaySignature, paymentsConfigured, unverifiedPaymentsAllowed, createOrder, fetchOrder, fetchOrderPayments, capturePayment } from '../utils/razorpay.js';

/**
 * Authoritative server-side plan and price resolver.
 * Never trusts client-supplied `amount`, never lets client override DB `prints_count`,
 * and never infers time-based plans from arbitrary `plan_name` text.
 */
const resolvePlanPricing = async (body) => {
  const planId = body?.plan_id ? String(body.plan_id).trim() : '';
  const rawPlanName = body?.plan_name ? String(body.plan_name).trim() : '';

  if (planId || rawPlanName) {
    const pRows = await query(
      'SELECT * FROM plans WHERE (id = ? OR name = ?) AND status = ? LIMIT 1',
      [planId, rawPlanName, 'active']
    );
    if (pRows && pRows.length > 0) {
      const row = pRows[0];
      const price = Math.round(Number(row.price));
      if (!Number.isFinite(price) || price <= 0) {
        return { error: 'Invalid plan price configured.' };
      }
      const planType = row.plan_type === 'time' ? 'time' : 'print';
      const durationMonths = planType === 'time' ? Math.max(0, Number(row.duration_months || 0)) : 0;
      const prints = Math.max(0, Number(row.prints_count || 0));
      return {
        planRow: row,
        tier: TIERS[row.tier] ? row.tier : null,
        planId: row.id,
        planName: row.name,
        price,
        prints,
        planType,
        durationMonths
      };
    }
    if (planId) {
      return { error: 'Selected plan was not found or is inactive.' };
    }
  }

  // Custom print pack: strict server-side pricing only (no client amount fallback)
  const prints = Number(body?.prints_count);
  const price = priceForPrints(prints);
  if (price === null || !Number.isFinite(price) || price <= 0) {
    return { error: `Invalid plan or print count. Custom packs support ${MIN_PRINTS} to ${MAX_PRINTS} prints.` };
  }
  return {
    planRow: null,
    planId: null,
    planName: `Custom ${prints} Prints Pack`,
    price,
    prints,
    planType: 'print',
    durationMonths: 0
  };
};

// ---------- Plan A / B / C (utils/planEntitlements.js) ----------

const parseList = (v) => {
  if (Array.isArray(v)) return v;
  try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch (_) { return []; }
};

// the main category of a shop (token_based, inventory, pos, ...): from its shop type, or by its old business type
const shopCategoryCode = async (userId) => {
  const shop = await Shop.findByUserId(userId).catch(() => null);
  const code = String(shop?.business_type || 'small_business').trim().toLowerCase();
  const st = await resolveShopType(code).catch(() => null);
  if (st?.category?.code) return st.category.code;
  if (['small_business', 'cafe', 'tea'].includes(code)) return 'token_based';
  if (['kirana_grocery', 'kirana', 'grocery', 'clothing_garments', 'clothing', 'garments'].includes(code)) return 'inventory';
  if (['hotel_food', 'hotel', 'restaurant'].includes(code)) return 'pos';
  return null;
};

/** null when this shop may buy the plan, else why not */
const planNotForShop = async (userId, planRow) => {
  const allowed = parseList(planRow?.allowed_categories);
  if (!allowed.length) return null;
  const cat = await shopCategoryCode(userId);
  if (cat && allowed.includes(cat)) return null;
  return `${planRow.name} is only for token-based shops (tea stalls, cafes, snack counters). Please choose another plan.`;
};

// n calendar months after a moment, in UTC, the same server everywhere. A day the target month does not have becomes
// its last day (31 Jan + 1 month = 28/29 Feb; 29 Feb 2028 + 12 months = 28 Feb 2029), never a day in the month after.
export const addMonthsUTC = (from, months) => {
  const d = new Date(from);
  const total = d.getUTCMonth() + Number(months);
  const year = d.getUTCFullYear() + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(d.getUTCDate(), lastDay), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
};

// A yearly plan runs a calendar year (or its months). The same plan again extends the one running: the new record starts
// when the running one ends. A different plan starts today (an upgrade does not wait for the smaller plan to end).
// run: the query function (a transaction's, when the purchase runs in one). Returns { start_date, expires_at }.
const tierPlanExpiry = async (userId, planId, months, run = query) => {
  const rows = (await run(
    `SELECT expires_at FROM subscriptions WHERE user_id = ? AND plan_id = ? AND (payment_status = 'completed' OR payment_status IS NULL)
       AND expires_at IS NOT NULL`,
    [userId, planId]
  )) || [];
  const now = Date.now();
  const latest = rows.map((r) => new Date(r.expires_at).getTime()).filter((t) => Number.isFinite(t) && t > now).sort((a, b) => b - a)[0];
  const start = new Date(latest || now);
  return { start_date: start.toISOString(), expires_at: addMonthsUTC(start, Number(months) || 12).toISOString() };
};

// Purchases of one account are recorded one after the other, so two payments at the same moment cannot both extend
// from the same end date. In this server: a queue per account. Across servers (Postgres): the account's row is locked
// for the length of the purchase's transaction (as PrintLock does).
const purchaseQueues = new Map();
const oneAtATime = (key, fn) => {
  const run = (purchaseQueues.get(key) || Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => {});
  purchaseQueues.set(key, tail);
  tail.then(() => { if (purchaseQueues.get(key) === tail) purchaseQueues.delete(key); });
  return run;
};
const recordPurchase = (userId, data, tier) => oneAtATime(String(userId), async () => {
  if (!isPostgres()) {
    const dates = tier ? await tierPlanExpiry(userId, data.plan_id, data.duration_months) : {};
    return Subscription.create({ ...data, ...dates });
  }
  const tx = await beginTransaction();
  try {
    await tx.query('UPDATE users SET prints_used = COALESCE(prints_used, 0) WHERE id = ?', [userId]);
    const dates = tier ? await tierPlanExpiry(userId, data.plan_id, data.duration_months, tx.query) : {};
    const row = await Subscription.create({ ...data, ...dates }, tx.query);
    await tx.commit();
    return row;
  } catch (err) {
    await tx.rollback();
    throw err;
  } finally {
    tx.release();
  }
});

// Step 1 of paying from the phone app: the server decides the price and opens a Razorpay order for it.
export const createPaymentOrder = async (req, res, next) => {
  try {
    if (!req.user?.id) {
      return res.status(401).json({ detail: 'Please sign in to buy prints.' });
    }
    const resolved = await resolvePlanPricing(req.body);
    if (resolved.error) {
      return res.status(400).json({ detail: resolved.error });
    }
    const { price, prints, planName } = resolved;
    if (resolved.tier) {
      const why = await planNotForShop(req.user.id, resolved.planRow);
      if (why) return res.status(400).json({ detail: why, code: 'PLAN_NOT_FOR_SHOP' });
    }
    if (!paymentsConfigured()) {
      console.error('❌ RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not set: cannot open a payment order');
      return res.status(503).json({ detail: 'Payment verification is not configured on the server.', code: 'NOT_CONFIGURED' });
    }
    const receipt = `slp_${Date.now().toString(36)}_${String(req.user.id).replace(/-/g, '').slice(0, 10)}`;
    const made = await createOrder(price, receipt, {
      user_id: String(req.user.id), plan_id: String(resolved.planId || ''), prints: String(prints || 0), plan_name: String(planName || '').slice(0, 60)
    });
    if (!made.ok) {
      return res.status(502).json({ detail: made.detail, code: made.code });
    }
    res.json({
      order_id: made.order.id,
      amount: made.order.amount,
      currency: made.order.currency || 'INR',
      key_id: process.env.RAZORPAY_KEY_ID,
      prints_count: prints,
      price
    });
  } catch (err) {
    console.error('❌ Error creating payment order:', err);
    next(err);
  }
};

// "Was this order paid?", asked by the app while Razorpay's window is open and when the app is opened again: a payment
// made with the QR code or in a UPI app can go through without that window ever telling the page. It only reports;
// the plan is still given by createSubscription below, with all of its checks.
export const getPaymentOrderStatus = async (req, res, next) => {
  try {
    const gatewayStatus = (code) => (code === 'NOT_CONFIGURED' ? 503 : code === 'GATEWAY_UNREACHABLE' ? 502 : 404);
    const [made, tried] = await Promise.all([fetchOrder(req.params.orderId), fetchOrderPayments(req.params.orderId)]);
    const bad = !made.ok ? made : !tried.ok ? tried : null;
    if (bad) return res.status(gatewayStatus(bad.code)).json({ detail: bad.detail, code: bad.code });
    // someone else's order looks the same as one that does not exist
    if (String(made.order.notes?.user_id || '') !== String(req.user.id)) {
      return res.status(404).json({ detail: 'The order for this payment could not be found.', code: 'NOT_FOUND' });
    }
    const paid = tried.payments.find((p) => p.status === 'captured') || tried.payments.find((p) => p.status === 'authorized');
    if (!paid) {
      const failed = tried.payments.filter((p) => p.status === 'failed').sort((a, b) => b.created_at - a.created_at)[0];
      return res.json({ paid: false, failed_reason: failed ? (failed.error_description || 'Transaction failed or was declined.') : null });
    }
    const used = await query('SELECT id FROM subscriptions WHERE payment_id = ? LIMIT 1', [paid.id]);
    res.json({ paid: true, payment_id: paid.id, recorded: Boolean(used && used.length) });
  } catch (err) {
    next(err);
  }
};

// Payment ids being confirmed right now. A second request for the same id waits out as "already used" instead of racing the first.
const confirming = new Set();

export const createSubscription = async (req, res, next) => {
  let lockedPaymentId = null;
  try {
    const { plan_name, payment_id } = req.body;

    if (!req.user?.id) {
      return res.status(401).json({ detail: 'Please sign in to buy prints.' });
    }
    if (!plan_name || typeof plan_name !== 'string' || plan_name.length > 80) {
      return res.status(400).json({ detail: 'Plan name is required' });
    }

    const resolved = await resolvePlanPricing(req.body);
    if (resolved.error) {
      return res.status(400).json({ detail: resolved.error });
    }
    const { planId, planName, price, prints, planType, durationMonths } = resolved;
    if (resolved.tier) {
      const why = await planNotForShop(req.user.id, resolved.planRow);
      if (why) return res.status(400).json({ detail: why, code: 'PLAN_NOT_FOR_SHOP' });
    }

    const paymentId = String(payment_id || '').trim();
    if (!paymentId) {
      return res.status(400).json({ detail: 'Payment id is required' });
    }

    if (confirming.has(paymentId)) {
      return res.status(409).json({ detail: 'This payment has already been used.', code: 'PAYMENT_IN_PROGRESS' });
    }
    confirming.add(paymentId);
    lockedPaymentId = paymentId;

    // One payment can only ever buy one pack
    const used = await query('SELECT id FROM subscriptions WHERE payment_id = ? LIMIT 1', [paymentId]);
    if (used && used.length > 0) {
      return res.status(409).json({ detail: 'This payment has already been used.', code: 'PAYMENT_USED' });
    }

    if (unverifiedPaymentsAllowed() && !paymentsConfigured()) {
      console.warn('⚠️ ALLOW_UNVERIFIED_PAYMENTS is on: recording a payment without checking it with Razorpay (development only)');
    } else {
      // A payment from the app's checkout comes with the order it was made for
      const orderId = /^order_[A-Za-z0-9]+$/.test(String(req.body.order_id || '')) ? String(req.body.order_id) : null;
      const signature = req.body?.razorpay_signature ? String(req.body.razorpay_signature).trim() : '';
      // The checkout's signature is only a first look: a payment is never accepted or refused on it alone. What decides
      // is what Razorpay itself says below (paid, amount, order) and whose order it was.
      if (orderId && signature && paymentsConfigured() && !verifyRazorpaySignature(orderId, paymentId, signature)) {
        console.warn('⚠️ Razorpay signature did not match; checking the payment with Razorpay directly:', {
          paymentId, orderId, signatureLength: signature.length, signatureIsHex: /^[0-9a-f]+$/i.test(signature),
          keyMode: String(process.env.RAZORPAY_KEY_ID || '').startsWith('rzp_live_') ? 'live' : 'test'
        });
      }
      const gatewayStatus = (code) => (code === 'NOT_CONFIGURED' ? 503 : code === 'GATEWAY_UNREACHABLE' ? 502 : 402);
      const check = await verifyPayment(paymentId, price, orderId);
      if (!check.ok) {
        if (check.code === 'NOT_CONFIGURED') console.error('❌ RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not set: refusing to grant prints for an unverified payment');
        return res.status(gatewayStatus(check.code)).json({ detail: check.detail, code: check.code });
      }
      // The payment must have been made for an order this server opened, for this account and for this plan
      const made = await fetchOrder(check.payment?.order_id);
      if (!made.ok) {
        if (made.code === 'NO_ORDER') {
          console.warn('⚠️ Refused a payment without a BillQT order:', { paymentId, userId: req.user.id });
          return res.status(402).json({
            detail: `This payment is not linked to a BillQT order, so it cannot be added automatically. Please contact support with payment id ${paymentId}.`,
            code: 'NO_ORDER'
          });
        }
        return res.status(gatewayStatus(made.code)).json({ detail: made.detail, code: made.code });
      }
      const notes = made.order.notes || {};
      if (String(notes.user_id || '') !== String(req.user.id)) {
        console.warn('⚠️ Refused a payment claimed by another account:', { paymentId, orderId: made.order.id, userId: req.user.id });
        return res.status(403).json({ detail: 'This payment was made from another account.', code: 'PAYMENT_NOT_YOURS' });
      }
      const samePlan = notes.plan_id
        ? String(notes.plan_id) === String(planId || '')
        : String(notes.plan_name || '').trim().toLowerCase() === String(planName || '').slice(0, 60).trim().toLowerCase();
      if (!samePlan) {
        return res.status(400).json({ detail: 'This payment was made for a different plan.', code: 'PLAN_MISMATCH' });
      }
      // Money only held on the card is taken now, before the plan is given
      if (check.payment.status === 'authorized') {
        const captured = await capturePayment(paymentId, check.amountPaise);
        if (!captured.ok) return res.status(gatewayStatus(captured.code)).json({ detail: captured.detail, code: captured.code });
      }
    }

    let subscription;
    try {
      subscription = await recordPurchase(req.user.id, {
        user_id: req.user.id,
        user_name: req.user.name || 'BillQT Member',
        user_email: req.user.email,
        plan_id: planId,
        plan_type: planType,
        duration_months: durationMonths,
        plan_name: planName,
        amount: price,
        prints_count: prints,
        payment_id: paymentId,
        payment_status: 'completed'
      }, resolved.tier);
    } catch (createErr) {
      // The database refuses a second record for the same payment id
      if (createErr?.code === 'ER_DUP_ENTRY' || createErr?.code === '23505') {
        return res.status(409).json({ detail: 'This payment has already been used.', code: 'PAYMENT_USED' });
      }
      throw createErr;
    }

    clearEntitlementsCache(req.user.id);
    const quota = await Subscription.getQuotaByUserId(req.user.id);
    console.log(`💳 Subscription recorded: user ${req.user.id} bought ${prints} prints for ₹${price}`);

    res.status(201).json({
      message: 'Subscription payment stored successfully in database',
      subscription,
      quota
    });
  } catch (err) {
    console.error('❌ Error saving subscription to database:', err);
    next(err);
  } finally {
    if (lockedPaymentId) confirming.delete(lockedPaymentId);
  }
};

export const getUserSubscriptions = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ detail: 'Authentication required' });
    }
    const [subscriptions, quota] = await Promise.all([
      Subscription.findByUserId(userId),
      Subscription.getQuotaByUserId(userId)
    ]);
    // acting_shop: whose data this account works on right now (a worker: the owner's), so the app notices a change
    res.json({ subscriptions, quota, acting_shop: userId });
  } catch (err) {
    next(err);
  }
};

export const getAllSubscriptions = async (req, res, next) => {
  try {
    const subscriptions = await Subscription.findAll();
    res.json({ subscriptions });
  } catch (err) {
    next(err);
  }
};

// Marks account setup as finished. No prints are given for this any more; a pack has to be bought first.
export const claimOnboardingReward = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ detail: 'Authentication required' });
    }

    // Check if user exists and current onboarding status
    const users = await query('SELECT id, email, onboarding_reward_claimed FROM users WHERE id = ?', [userId]);
    if (!users || users.length === 0) {
      return res.status(404).json({ detail: 'User not found' });
    }

    const isAlreadyClaimed = Number(users[0].onboarding_reward_claimed || 0) >= 1;
    if (isAlreadyClaimed) {
      const quota = await Subscription.getQuotaByUserId(userId);
      return res.status(200).json({
        success: false,
        alreadyClaimed: true,
        printsCredited: 0,
        message: 'Setup is already finished for this account.',
        quota
      });
    }

    // Setup cannot be finished before a pack has been bought (this is what keeps the plan step from being skipped).
    // Pricing switched off (utils/features.js): no plan is needed.
    const before = await Subscription.getQuotaByUserId(userId);
    if (PRICING_ENABLED && before.isFreeTier) {
      return res.status(402).json({ detail: 'Please choose a plan before finishing setup.', code: 'PLAN_REQUIRED' });
    }
    // yearly plans: a new account buys one before it can start
    if (PLANS_ENABLED && (await getEntitlements(userId)).needs_plan) {
      return res.status(402).json({ detail: 'Please choose a plan before finishing setup.', code: 'PLAN_REQUIRED' });
    }

    // 2 = setup finished, no free prints (1 is only for accounts that got the old free prints)
    await query(
      'UPDATE users SET onboarding_reward_claimed = 2 WHERE id = ? AND (onboarding_reward_claimed = 0 OR onboarding_reward_claimed IS NULL)',
      [userId]
    );

    const quota = await Subscription.getQuotaByUserId(userId);

    console.log(`✅ Setup finished: user [${users[0].email} / ${userId}]. Prints remaining: ${quota.printsRemaining}`);

    return res.status(200).json({
      success: true,
      alreadyClaimed: false,
      printsCredited: 0,
      message: 'Setup finished.',
      quota
    });
  } catch (err) {
    console.error('❌ Error claiming onboarding reward:', err);
    next(err);
  }
};

export const consumePrint = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ detail: 'Authentication required' });
    }

    const currentQuota = await Subscription.getQuotaByUserId(userId);
    // Pricing switched off (utils/features.js): printing uses no credit and is never refused
    if (!PRICING_ENABLED) {
      return res.json({ success: true, counted: false, pricing: 'off', quota: currentQuota });
    }
    // late: this print already came out, but its report could not reach the server then. It is counted either way.
    const late = req.body?.late === true;
    if (currentQuota.printsRemaining <= 0 && !late && !cleanPrintId(req.body?.print_id)) {
      return res.status(403).json({
        error: 'QUOTA_EXHAUSTED',
        detail: 'No prints available in your print quota. Please purchase a plan to continue printing.',
        quota: currentQuota
      });
    }

    // Counted on the shop, whoever of its people printed; a print reported twice is counted once
    const result = await PrintLedger.countOnce(userId, {
      printId: cleanPrintId(req.body?.print_id) || uuidv4(),
      workerId: req.authUser?.id,
      billId: req.body?.bill_id,
      device: req.body?.device,
      limit: currentQuota.hasActiveTimePlan || late ? null : Number(currentQuota.totalPrints) || 0
    });
    if (result === 'refused') {
      const quota = await Subscription.getQuotaByUserId(userId);
      return res.status(403).json({
        error: 'QUOTA_EXHAUSTED',
        code: 'QUOTA_EXHAUSTED',
        detail: 'No prints available in your print quota. Please purchase a plan to continue printing.',
        quota
      });
    }
    const holder = cleanHolder(req.body?.holder);
    if (holder && req.body?.bill_id) await PrintLock.creditUsed(userId, billKey(req.body.bill_id), holder);

    // read back, so the count includes what other devices used meanwhile
    const updatedQuota = await Subscription.getQuotaByUserId(userId);
    console.log(`🖨️ Print credit consumed: User [${userId}] | Remaining: ${updatedQuota.printsRemaining} | Used: ${updatedQuota.usedPrints}`);

    return res.status(200).json({
      success: true,
      message: 'Print credit consumed successfully',
      // the app may send the same print again when the answer gets lost: it is counted once
      counted_once: true,
      quota: updatedQuota
    });
  } catch (err) {
    console.error('❌ Error consuming print credit:', err);
    next(err);
  }
};
