import { query, queryOne } from '../config/database.js';
import Branch from '../models/Branch.js';

// What each yearly plan unlocks (Plan A / B / C, src/config/plansV2.js), and the checks the API makes with it.
//
// PLANS_ENABLED=true (in .env / on Vercel) switches this on. Then:
//   - an account made after the plans were added (`npm run plans:migrate`) must buy a plan before it can bill;
//   - an account with a plan gets only what its plan includes;
//   - accounts made before that keep working as before ("legacy"), until they buy a plan themselves.
// Off (the default), or before the migration: everyone is "legacy" and nothing changes.
// The old print credits are a separate switch (PRICING_ENABLED, utils/features.js) and stay off.

export const PLANS_ENABLED = String(process.env.PLANS_ENABLED ?? 'false').trim().toLowerCase() === 'true';

// history: how far back bills can be seen. 'day': today only. 'month': the plan year, one month at a time (Jul, Aug,
// Sep...). 'year': the whole plan year. The plan year starts on the day the account was registered (and again on that
// date every year).
// analytics: the longest dashboard period. downloads: 'none' | 'gst' (the GST report only) | 'all'
export const TIERS = {
    plan_a: {
        rank: 1, history: 'day', analytics: 'month', revenue_rollup: true, inventory: false, khata: false, khata_statement: null,
        gst_report: false, downloads: 'none', multi_branch: false, priority_support: false
    },
    plan_b: {
        rank: 2, history: 'month', analytics: 'year', revenue_rollup: true, inventory: true, khata: true, khata_statement: 'month', khata_months: 'two', gst_months: 'last',
        gst_report: true, downloads: 'gst', multi_branch: false, priority_support: false
    },
    plan_c: {
        rank: 3, history: 'year', analytics: 'year', analytics_ranges: true, salary: true, revenue_rollup: true, inventory: true, khata: true, khata_statement: 'year', khata_months: 'year', gst_months: 'year',
        gst_report: true, downloads: 'all', multi_branch: true, priority_support: true
    }
};

// Accounts from before the plans, without one of the new plans: as the app worked until now (History shows today, stock
// and khata follow the shop type, no reports). `enforced: false`: the API does not narrow what they could do before.
const LEGACY = {
    tier: 'legacy', enforced: false, rank: 0, history: 'day', analytics: 'day', revenue_rollup: false, inventory: true, khata: true,
    khata_statement: null, gst_report: false, downloads: 'none', multi_branch: false, priority_support: false
};
// A new account that has not bought a plan yet (or whose plan ended): it can only buy one.
const NONE = {
    tier: 'none', enforced: true, needs_plan: true, rank: 0, history: 'day', analytics: 'day', revenue_rollup: false, inventory: false,
    khata: false, khata_statement: null, gst_report: false, downloads: 'none', multi_branch: false, priority_support: false
};

export const FEATURE_LABELS = {
    inventory: 'Stock management',
    khata: 'Khata',
    gst_report: 'GST report',
    downloads: 'Report downloads',
    multi_branch: 'Multi-branch'
};

// ---------------------------------------------------------------- dates (shops are in India: IST)

const IST = 330 * 60 * 1000;
const istStart = (y, m, d) => new Date(Date.UTC(y, m, d) - IST);

/** today's midnight in India */
export const todayStart = (now = Date.now()) => {
    const t = new Date(now + IST);
    return istStart(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
};

/**
 * The plan year an account is in: it starts on the day the account was registered and again on that date every year
 * (registered 15 Jul 2026: 15 Jul 2026 - 14 Jul 2027, then 15 Jul 2027 - ...). { start, end } (end: the next start)
 */
export function planYear(registeredAt, now = Date.now()) {
    const reg = registeredAt ? new Date(registeredAt) : null;
    if (!reg || Number.isNaN(reg.getTime())) return null;
    const r = new Date(reg.getTime() + IST);
    const day = (y) => istStart(y, r.getUTCMonth(), r.getUTCDate());
    const t = new Date(now + IST);
    let y = t.getUTCFullYear();
    if (day(y).getTime() > now) y -= 1;
    if (day(y).getTime() < day(r.getUTCFullYear()).getTime()) y = r.getUTCFullYear();
    return { start: day(y), end: day(y + 1) };
}

/** the first moment a plan's history reaches back to (null: no limit) */
export function historyStart(scope, now = Date.now(), periodStart = null) {
    if (scope === 'day') return todayStart(now);
    if (scope === 'month' || scope === 'year') {
        if (periodStart) return new Date(periodStart);
        const t = new Date(now + IST); // no registration date known: the last 12 months
        return istStart(t.getUTCFullYear() - 1, t.getUTCMonth(), t.getUTCDate());
    }
    return null;
}

/** "2026-12" of a moment, in India */
const monthKey = (at) => {
    const t = new Date(new Date(at).getTime() + IST);
    return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}`;
};
const shiftMonth = (key, by) => {
    const [y, m] = key.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 + by, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

/**
 * The khata months a plan opens, oldest first ("2026-11", "2026-12"), or null for no limit.
 * Plan B: last month (kept as the backup of the month that closed) and this month. Plan C: every month of the plan year.
 */
export function khataMonths(ent, now = Date.now()) {
    if (!ent || !ent.enforced || !ent.khata) return ent && ent.enforced ? [] : null;
    const current = monthKey(now);
    if (ent.khata_months === 'two') return [shiftMonth(current, -1), current];
    if (ent.khata_months === 'year') {
        const first = ent.period_start ? monthKey(ent.period_start) : shiftMonth(current, -11);
        const out = [];
        for (let k = first; k <= current && out.length < 13; k = shiftMonth(k, 1)) out.push(k);
        return out.length ? out : [current];
    }
    return null;
}

/** the months of the plan year so far ("2026-07" ... this month), oldest first */
export function planYearMonths(ent, now = Date.now()) {
    const current = monthKey(now);
    const first = ent?.period_start ? monthKey(ent.period_start) : current;
    const out = [];
    for (let k = first; k <= current && out.length < 13; k = shiftMonth(k, 1)) out.push(k);
    return out.length ? out : [current];
}

/** the first moment of a month ("2026-12") in India, and of the next one */
export function monthBounds(key) {
    const [y, m] = key.split('-').map(Number);
    return { start: istStart(y, m - 1, 1), end: istStart(y, m, 1) };
}

/**
 * The months a plan's dashboard analysis can open (null: none). Plan A: this month (its earlier months only as totals,
 * in the monthly revenue). Plan B / C: every month of the plan year.
 */
export function analyticsMonths(ent, now = Date.now()) {
    if (!ent || !ent.enforced || ent.needs_plan || ent.analytics === 'day') return null;
    if (ent.analytics === 'month') return [monthKey(now)];
    return planYearMonths(ent, now);
}

/** "2026-12" shifted by some months (exported for the analysis ranges) */
export const addMonths = (key, by) => shiftMonth(key, by);
export const currentMonthKey = (now = Date.now()) => monthKey(now);

/**
 * The months a plan's GST report opens, oldest first (null: no GST report). Plan B: last month (the month just ended,
 * the one GST is filed for). Plan C: every month of the plan year, and the whole year at once.
 */
export function gstMonths(ent, now = Date.now()) {
    if (!ent || !ent.enforced || ent.needs_plan || !ent.gst_report) return null;
    if (ent.gst_months === 'last') return [shiftMonth(monthKey(now), -1)];
    return planYearMonths(ent, now);
}

// ---------------------------------------------------------------- whose plan is what

let cutoverCache = { at: 0, value: undefined };
/** when the plans were added (accounts made after it must buy one); null before the migration */
async function cutover() {
    if (cutoverCache.value !== undefined && Date.now() - cutoverCache.at < 5 * 60_000) return cutoverCache.value;
    let value = null;
    try {
        const row = await queryOne("SELECT applied_at FROM schema_migrations WHERE version = '2026_12_plans_001_tiers'");
        value = row?.applied_at ? new Date(row.applied_at) : null;
    } catch (_) {
        value = null;
    }
    cutoverCache = { at: Date.now(), value };
    return value;
}

const cache = new Map();
const TTL = 30_000;
export const clearEntitlementsCache = (userId) => { if (userId) cache.delete(String(userId)); else cache.clear(); };

/** the plan an account's shop works with now: { tier, plan_id, plan_name, expires_at, history, khata, … } */
export async function getEntitlements(userId) {
    if (!userId) return { ...LEGACY };
    const key = String(userId);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL) return hit.value;
    const value = await resolve(userId);
    // "No plan yet" is never remembered. On Vercel several copies of this server run at once and clearEntitlementsCache
    // only reaches the one that recorded the payment: another copy would keep answering "choose a plan" for a while and
    // send a shop that has just paid back to the plan screen.
    if (value.needs_plan) cache.delete(key);
    else cache.set(key, { at: Date.now(), value });
    return value;
}

// a database time as milliseconds; SQLite's CURRENT_TIMESTAMP ("2026-12-18 12:00:00") is UTC. NaN when there is none.
const timeOf = (v) => {
    if (!v) return NaN;
    if (v instanceof Date) return v.getTime();
    const text = String(v);
    return new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? `${text.replace(' ', 'T')}Z` : text).getTime();
};

async function resolve(userId) {
    if (!PLANS_ENABLED) return { ...LEGACY };
    // a branch (Plan C) runs on its main owner's plan; without multi-branch in that plan it cannot be used
    const owner = await Branch.ownerOf(userId);
    if (owner && owner !== String(userId)) {
        const main = await getEntitlements(owner);
        if (!main.multi_branch || main.needs_plan) return { ...NONE, branch_locked: true, branch_of: owner };
        return { ...main, branch_of: owner };
    }
    const since = await cutover();
    if (!since) return { ...LEGACY };
    const user = await queryOne('SELECT created_at FROM users WHERE id = ?', [userId]).catch(() => null);
    const made = user?.created_at ? new Date(user.created_at) : null;

    const subs = (await query(
        `SELECT s.plan_id, s.plan_name, s.start_date, s.expires_at, p.tier FROM subscriptions s JOIN plans p ON p.id = s.plan_id
         WHERE s.user_id = ? AND (s.payment_status = 'completed' OR s.payment_status IS NULL) AND p.tier IS NOT NULL
           AND s.expires_at IS NOT NULL`,
        [userId]
    ).catch(() => [])) || [];
    const now = Date.now();
    let best = null;
    let lastEnded = null;
    // every plan running now, each with its own dates (a plan bought again: from its first start to its last end)
    const running = new Map();
    for (const s of subs) {
        const tier = TIERS[s.tier];
        const ends = new Date(s.expires_at).getTime();
        if (!tier || Number.isNaN(ends)) continue;
        if (ends <= now) {
            if (!lastEnded || ends > new Date(lastEnded.expires_at).getTime()) lastEnded = s;
            continue;
        }
        const starts = timeOf(s.start_date);
        const run = running.get(s.tier);
        running.set(s.tier, {
            tier: s.tier, plan_id: s.plan_id, plan_name: s.plan_name,
            starts: Math.min(run?.starts ?? Infinity, Number.isNaN(starts) ? Infinity : starts),
            ends: Math.max(run?.ends ?? 0, ends),
            current: Boolean(run?.current) || Number.isNaN(starts) || starts <= now
        });
        // a renewal waiting for the record it extends gives nothing yet (it counts from its own start)
        if (!Number.isNaN(starts) && starts > now) continue;
        if (!best || tier.rank > TIERS[best.tier].rank || (tier.rank === TIERS[best.tier].rank && ends > new Date(best.expires_at).getTime())) best = s;
    }
    const activePlans = [...running.values()]
        .filter((p) => p.current)
        .sort((a, b) => TIERS[b.tier].rank - TIERS[a.tier].rank)
        .map((p) => ({
            tier: p.tier, plan_id: p.plan_id, plan_name: p.plan_name,
            starts_at: Number.isFinite(p.starts) ? new Date(p.starts).toISOString() : null,
            expires_at: new Date(p.ends).toISOString()
        }));
    if (best) {
        const year = planYear(made, now);
        return {
            ...TIERS[best.tier], tier: best.tier, enforced: true, plan_id: best.plan_id, plan_name: best.plan_name,
            // the best plan runs to the end of its last renewal
            expires_at: activePlans.find((p) => p.tier === best.tier)?.expires_at || new Date(best.expires_at).toISOString(),
            active_plans: activePlans,
            period_start: year ? year.start.toISOString() : null,
            period_end: year ? year.end.toISOString() : null,
            registered_at: made && !Number.isNaN(made.getTime()) ? made.toISOString() : null
        };
    }

    const isNew = made && !Number.isNaN(made.getTime()) && made >= since;
    if (!isNew) return { ...LEGACY };
    return lastEnded
        ? { ...NONE, expired: true, plan_id: lastEnded.plan_id, plan_name: lastEnded.plan_name, expires_at: new Date(lastEnded.expires_at).toISOString() }
        : { ...NONE };
}

// ---------------------------------------------------------------- what the app is told

/** the entitlements as sent to the app (with the history window worked out) */
export function publicEntitlements(ent) {
    const start = ent.enforced ? historyStart(ent.history, Date.now(), ent.period_start) : null;
    return {
        tier: ent.tier,
        needs_plan: Boolean(ent.needs_plan),
        expired: Boolean(ent.expired),
        plan_id: ent.plan_id || null,
        plan_name: ent.plan_name || null,
        expires_at: ent.expires_at || null,
        // every plan the account holds now, best first, each with its own start and end
        active_plans: Array.isArray(ent.active_plans) ? ent.active_plans : [],
        history: ent.history,
        history_from: start ? start.toISOString() : null,
        period_start: ent.period_start || null,
        period_end: ent.period_end || null,
        registered_at: ent.registered_at || null,
        analytics: ent.analytics,
        // Plan C: the dashboard analysis over 1, 3 or 6 months or the full plan year
        analytics_ranges: Boolean(ent.analytics_ranges),
        revenue_rollup: ent.revenue_rollup,
        inventory: ent.inventory,
        khata: ent.khata,
        khata_statement: ent.khata_statement,
        // the khata months this plan opens (null: any month) and whether it has the whole-year khata (Plan C)
        khata_months: khataMonths(ent),
        khata_year: ent.khata_months === 'year',
        gst_report: ent.gst_report,
        // the GST report's months (Plan B: last month; Plan C: the plan year) and whether it has the whole year (Plan C)
        gst_months: gstMonths(ent),
        gst_year: ent.gst_months === 'year',
        downloads: ent.downloads,
        multi_branch: ent.multi_branch,
        // Plan C: staff salaries for the main shop and all branches
        salary: Boolean(ent.salary),
        // this account is a branch of another (its owner's plan applies)
        branch_of: ent.branch_of || null,
        priority_support: ent.priority_support
    };
}

// ---------------------------------------------------------------- checks for the routes

const planRequired = (res, ent) => res.status(402).json({
    code: ent.expired ? 'PLAN_EXPIRED' : 'PLAN_REQUIRED',
    detail: ent.expired ? 'Your plan has ended. Please renew it to keep using BillQT.' : 'Please choose a plan to start using BillQT.',
    entitlements: publicEntitlements(ent)
});

/**
 * After authMiddleware: an account that must buy a plan first is refused (402). reads: let GET requests through
 * (screens that only show things, e.g. the menu while the plan is being chosen).
 */
export const requirePlan = ({ reads = false } = {}) => async (req, res, next) => {
    try {
        if (!PLANS_ENABLED || (reads && req.method === 'GET')) return next();
        const ent = await getEntitlements(req.user?.id);
        req.entitlements = ent;
        if (ent.needs_plan) return planRequired(res, ent);
        return next();
    } catch (err) {
        return next(err);
    }
};

/** throws a 403 when the shop's plan does not include a feature (for use inside controllers) */
export async function assertFeature(userId, feature) {
    if (!PLANS_ENABLED) return;
    const ent = await getEntitlements(userId);
    if (ent.needs_plan) {
        throw Object.assign(new Error(ent.expired ? 'Your plan has ended. Please renew it to keep using BillQT.' : 'Please choose a plan to start using BillQT.'),
            { statusCode: 402, code: ent.expired ? 'PLAN_EXPIRED' : 'PLAN_REQUIRED' });
    }
    if (!ent.enforced) return;
    const ok = feature === 'downloads' ? ent.downloads !== 'none' : Boolean(ent[feature]);
    if (!ok) {
        throw Object.assign(new Error(`${FEATURE_LABELS[feature] || 'This feature'} is not part of your plan. Upgrade your plan to unlock it.`),
            { statusCode: 403, code: 'PLAN_FEATURE', feature });
    }
}

/** route guard: the shop's plan must include a feature */
export const requireFeature = (feature) => async (req, res, next) => {
    try {
        await assertFeature(req.user?.id, feature);
        return next();
    } catch (err) {
        if (err.statusCode === 402 || err.statusCode === 403) {
            return res.status(err.statusCode).json({ code: err.code, feature: err.feature, detail: err.message });
        }
        return next(err);
    }
};

/**
 * The earliest bill a shop may see (null: no limit). Legacy accounts: null (the API keeps answering as before; the app
 * itself shows today only).
 */
export async function billsVisibleFrom(userId) {
    if (!PLANS_ENABLED) return null;
    const ent = await getEntitlements(userId);
    if (!ent.enforced) return null;
    return historyStart(ent.history, Date.now(), ent.period_start);
}
