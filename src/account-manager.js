import { appendUsageLog, observeUsage } from './cache-ttl.js';
import { refreshAccessToken, isTokenExpiringSoon, isTokenExpired, formatMoney } from './oauth.js';
import { providerOf, DEFAULT_PROVIDER, isSubscriptionAccount, canServeProvider } from './provider.js';
import { refreshCodexToken } from './codex-auth.js';
import { parseCodexQuota, parseCodexPlanType } from './codex-quota.js';
import { sameIdentity } from './identity.js';
import { weeklyBucketForModel, modelGlobMatches, modelFamily, gatingUtilization, resolveMaxUsage, resolveSwitchThreshold, sanitizeSwitchThreshold, WEEKLY_BUCKET_KEYS } from './model.js';
import { SessionTracker } from './session-tracker.js';
import { buildQuotaSummary, quotaTier } from './quota-summary.js';
import { ROLLOVER_MIN_JUMP_MS, remapHeld, findHeld, dropHeld, newObservation } from './rollover.js';
import { decideBand, pressureOf, pressureRank, assertNever } from './band-decision.js';
import { BurnRateLearner, ConcurrencyLearner, scoreCandidate } from './adaptive-distribution.js';
import { safeLine } from './safe-text.js';
/** @typedef {import('./session-tracker.js').Observation} Observation */
import { VALID_ROUTING_STRATEGIES, normalizeFinalWindowHours, normalizeUsageSeatFirst } from './config.js';

// Re-exported for callers that import these model helpers from here.
export { isFableModel, parseRequestModel, parseAdvisorModel } from './model.js';

/**
 * Normalize the `distributeSessions` setting to a mode.
 *
 * The setting began as a boolean and stays one for the two behaviours it
 * already named, so every existing config keeps its meaning exactly:
 *   false / absent → 'off'      quota-driven rotation, one account at a time
 *   true           → 'even'     spread new sessions by active-session count
 *   'adaptive'     → 'adaptive' spend the least-remaining window down first,
 *                               tapering at the threshold and backing off when
 *                               the account is busy (see adaptive-distribution.js)
 * An unrecognised string is treated as 'even' rather than rejected: it is
 * plainly a request to distribute, and refusing to distribute at all would be
 * the worse reading of a typo. It is still said once, naming the value: an
 * operator who typed "adaptve" and got even mode should not have to discover
 * that from the status header.
 */
const EVEN_SPELLINGS = ['on', 'true', 'yes', '1', 'even'];
const warnedDistributeValues = new Set();

export function distributionMode(setting) {
  if (typeof setting === 'string') {
    const value = setting.trim().toLowerCase();
    if (value === 'adaptive') return 'adaptive';
    if (value === 'sticky') return 'sticky';
    if (['off', 'false', 'no', '0'].includes(value)) return 'off';
    if (!EVEN_SPELLINGS.includes(value) && !warnedDistributeValues.has(value)) {
      warnedDistributeValues.add(value);
      console.warn(`[TeamClaude] distributeSessions: unrecognised value ${JSON.stringify(setting)}, distributing evenly (valid: true, false, "adaptive", "sticky")`);
    }
    return 'even';
  }
  if (!setting) return 'off';
  return 'even';
}

// How long a status read reuses the last adaptive diagnostics. adaptiveStats
// is a full selection pass over the fleet, and the TUI polls status once a
// second; the picture cannot change faster than the poll can show it.
const ADAPTIVE_STATS_CACHE_MS = 1000;

// How long after a successful token refresh a forced (post-401) refresh is
// suppressed. Long enough to cover the 401s from requests already in flight
// when the token turned over, short enough that a genuinely bad new token
// recovers on the next request rather than staying stuck.
const FORCED_REFRESH_FLOOR_MS = 10_000;
// An organization-level OAuth policy denial is not repaired by an immediate
// retry. Keep the account out of automatic rotation long enough for other
// members to serve, then re-admit it so an administrator's policy change is
// discovered without a restart.
const ENTITLEMENT_DENIAL_COOLDOWN_SECONDS = 5 * 60;
// A model-not-found 404 (e.g. an Enterprise org that has not yet enabled a new
// model release) is account-scoped and persistent for minutes to days, not a
// transient glitch. Remember per (account, model) so subsequent turns skip
// straight to a sibling, and re-admit after the cooldown so org enablement is
// picked up without a restart.
export const MODEL_UNAVAILABLE_COOLDOWN_SECONDS = 30 * 60;

// Codex model-scoped weekly buckets are keyed by slugs taken from response
// header NAMES, so the table needs a ceiling an upstream cannot talk past.
const MAX_CODEX_MODEL_BUCKETS = 32;

// An `anthropic-ratelimit-*-reset` header (epoch seconds) as ms, or null when
// it is not a positive finite number. Never NaN: see updateQuota.
function resetHeaderMs(value) {
  if (value == null || value === '') return null;
  const seconds = parseInt(value, 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

// An RFC 3339 reset header, stripped and bounded, or null when it does not
// name a moment in time.
function resetTimestamp(value) {
  if (value == null || value === '') return null;
  const text = safeLine(value, 64);
  return Number.isFinite(new Date(text).getTime()) ? text : null;
}

// Fallback when a per-bucket threshold table names neither the bucket nor a
// `default` — the same value the single-number form has always used.
export const DEFAULT_SWITCH_THRESHOLD = 0.98;

// Upstream quota arrives in 0.01 quanta (e.g. 0.20, 0.30, 0.87, 0.97). In IEEE 754
// floating-point representation, differences between two exact 0.01 multiples
// (such as 0.30 - 0.20 = 0.09999999999999998 or 0.97 - 0.87 = 0.09999999999999998)
// frequently fall infinitesimal amounts below the nominal decimal difference.
// Without an epsilon tolerance, margin comparisons (diff >= weeklyBalanceMargin)
// fail at exactly the margin boundary on roughly half of all value pairs, causing
// margin preemption and held-off floor decisions to fire one quantum late.
// 1e-9 is vastly smaller than the minimum 0.01 quota quantum and weeklyBalanceMargin
// clamp (>= 0.02), yet vastly larger than IEEE 754 float roundoff (~1e-16).
export const MARGIN_FLOAT_EPSILON = 1e-9;
export const MARGIN_5H_GUARD = 0.90;
// Minimum weekly headroom required to enter the final window, avoiding cache rebuilds for negligible headroom.
export const FINAL_WINDOW_MIN_HEADROOM = 0.03;
// Three 300 s probe cycles to learn quota after weekly reset before cursor can move.
export const RESET_HOLD_MS = 15 * 60_000;
// A daily money cap fails CLOSED once spend has gone this long unread (about
// four default probe cycles): a cap that cannot see spend must not keep
// spending. See AccountManager.capExceeded.
export const SPEND_READING_STALE_MS = 20 * 60_000;
// A usage-based seat that was throttled or paused gets no seat-first preference
// for this long, preventing snap-back thrashing after a 429.
export const SEAT_THROTTLE_HOLD_MS = 15 * 60_000;

// Quota fields that survive a restart: utilization levels and their reset
// windows, learned passively from upstream responses. Transient/derived state
// (probing, requalify, rateLimitedUntil) is intentionally excluded.
const PERSISTED_QUOTA_FIELDS = [
  'unified5h', 'unified7d', 'unified7dSonnet', 'unified7dFable',
  'unified5hReset', 'unified7dReset', 'unified7dSonnetReset', 'unified7dFableReset',
  'unified7dSonnetSeenAt', 'unified7dFableSeenAt',
  'unifiedStatus', 'unifiedStatusSeenAt',
  'tokensLimit', 'tokensRemaining', 'requestsLimit', 'requestsRemaining', 'resetsAt',
  'scopedWeekly',
  // Codex free rate-limit reset credits, `{ available, applicable, seenAt }`.
  // Worth persisting although it is not a quota: the usage probe is off by
  // default, so without this a restart forgets that an account holds a credit
  // until something next reads /wham/usage — and the row that says so is the
  // only place an operator sees one at all.
  'resetCredits',
  // The per-day spend tracker behind accounts[].maxDailySpend. Persisted so a
  // restart neither forgets the day's spend nor loses the last reading the
  // next increase is measured from.
  'dailySpend',
];

// The family (Fable/Sonnet) weekly buckets and the field holding when each was
// last confirmed by upstream. See _clearExpiredQuotas: a SPENT family reading is
// only trusted while it is fresh, because nothing but a request of that family
// can refresh it.
const FAMILY_WEEKLY_BUCKETS = [
  { key: 'unified7dFable', label: 'Fable', usageKey: 'sevenDayFable' },
  { key: 'unified7dSonnet', label: 'Sonnet', usageKey: 'sevenDaySonnet' },
];

/**
 * The quota fields a Codex account only ever LEARNS — from a `/wham/usage`
 * payload, or for `resetCredits` from the state restored off disk — so
 * `emptyQuota` below does not seed them. Absent is meaningful for each: it says
 * nothing has been read yet, which a seeded null would spell the same way as
 * "read, and empty".
 *
 * Declared here so the one place that writes them can say so (`@type` on the
 * local that holds the quota), rather than each one reading as a property that
 * does not exist.
 *
 * @typedef {object} CodexLearnedQuota
 * @property {string} [planType]  the Codex subscription tier
 * @property {{available: number, applicable: number|null, seenAt: number}} [resetCredits]  free rate-limit reset credits held, and when that was last seen
 * @property {Record<string, {name: string, utilization: number, resetAt: number|null, seenAt: number}>} [codexModelBuckets]  model-scoped weekly buckets, keyed by slug
 */

function emptyQuota() {
  return {
    // Standard API rate limits (API key accounts)
    tokensLimit: null,
    tokensRemaining: null,
    requestsLimit: null,
    requestsRemaining: null,
    // Unified rate limits (Claude Max accounts)
    unified5h: null,            // utilization 0-1
    unified7d: null,            // utilization 0-1
    unified7dSonnet: null,      // utilization 0-1 (Sonnet-specific weekly bucket)
    unified7dFable: null,       // utilization 0-1 (Fable-specific weekly bucket)
    unified5hReset: null,       // ms timestamp
    unified7dReset: null,       // ms timestamp
    unified7dSonnetReset: null, // ms timestamp
    unified7dFableReset: null,  // ms timestamp
    // When each family bucket was last confirmed by upstream (ms timestamp).
    // Only these two buckets need it: they are the ones a spent reading can seal
    // itself into, since selection stops sending the family that would refresh them.
    unified7dSonnetSeenAt: null,
    unified7dFableSeenAt: null,
    unifiedStatus: null,        // allowed | allowed_warning | rejected
    // Normalized reading from a third-party backend (see backend-quota.js).
    // { label, text, utilization, at } — nothing here knows which provider.
    backend: null,
    unifiedStatusSeenAt: null,  // ms timestamp of the response that reported it
    // Every model-scoped weekly bucket the usage endpoint named, keyed by its
    // own display_name (lowercased): { fable: { utilization, resetAt }, ... }.
    // Upstream owns this list and it changes, so it is learned rather than
    // declared — a family with no dedicated field above is still metered.
    scopedWeekly: {},
    // Paid-overage state from the usage probe: null until a probe reports it.
    // Not a quota — it says whether exceeding the quotas above costs money
    // on this account rather than stopping it.
    spend: null,
    // Money billed per local calendar day, accumulated from the probe's
    // month-to-date spend: { day: 'YYYY-MM-DD', spentMinor, lastUsedMinor,
    // exponent }. What accounts[].maxDailySpend is checked against. Persisted,
    // so spend while the daemon was down still counts toward that day.
    dailySpend: /** @type {{ day: string, spentMinor: number, lastUsedMinor: number, exponent: number, seenAt?: number } | null} */ (null),
    resetsAt: null,
  };
}

// One level deeper than a spread, for the per-bucket usage split. Each bucket's
// counters are a flat object, so this is the whole depth of the structure.
function copyBuckets(byBucket) {
  const out = {};
  for (const [bucket, counters] of Object.entries(byBucket)) out[bucket] = { ...counters };
  return out;
}

/**
 * The per-account switchThreshold an account will actually gate on: the config
 * entry's value with anything outside (0, 1] dropped, and one line telling the
 * operator what was dropped. The constructor and the config reload both come
 * through here so a value refused at startup is refused on reload too. Without
 * the line a `98` typed for 98% would silently hold the account in rotation
 * until it hit the upstream wall, with every display showing it as configured.
 * @param {Record<string, any>} acct
 * @returns {number|Object<string, number>|null}
 */
export function accountSwitchThreshold(acct) {
  const { value, rejected } = sanitizeSwitchThreshold(acct?.switchThreshold);
  if (rejected.length) {
    console.log(`[TeamClaude] Account "${safeLine(acct?.name, 64)}": ignoring ${safeLine(rejected.join(', '), 160)} — a switch threshold must be a number above 0 and at most 1 (0.98 means 98%)`);
  }
  return value;
}

/**
 * The per-account daily spend cap an account will actually enforce, in the
 * currency's major unit (100 = $100.00): a finite number above 0, or null.
 * Anything else is dropped with one line, so a typo never silently bars an
 * account (or silently leaves it uncapped without saying so). Shared by the
 * constructor and the config reload, like accountSwitchThreshold.
 * @param {Record<string, any>} acct
 * @returns {number|null}
 */
export function accountMaxDailySpend(acct) {
  const v = acct?.maxDailySpend;
  if (v == null) return null;
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  console.log(`[TeamClaude] Account "${safeLine(acct?.name, 64)}": ignoring maxDailySpend ${safeLine(JSON.stringify(v), 40)} — it must be a number above 0, in the account's currency (100 means $100.00 a day)`);
  return null;
}

// Build a fresh in-memory account record from a config/disk account object.
// Shared by the constructor and addAccount() so the field set can never drift
// between startup accounts and runtime-added ones (a divergence here once left
// runtime-added accounts without `inFlight`, hanging every request in admit()).
function makeAccount(acct, index) {
  return {
    index,
    // The entry this account was built from. `index` is a position in this list
    // and says nothing about the config list, which drops credential-less
    // entries and is therefore a different shape — see account-pairing.js.
    id: acct.id || null,
    name: acct.name,
    type: acct.type,
    // Which backend this account talks to. Absent means Anthropic, so configs
    // written before providers existed keep working untouched.
    provider: providerOf(acct),
    // Codex scopes a token to one ChatGPT account via a request header; this is
    // that id. The Anthropic counterpart is `accountUuid`, which is patched
    // into the request body instead.
    accountId: acct.accountId || null,
    accountUuid: acct.accountUuid || null,
    orgUuid: acct.orgUuid || null,
    orgName: acct.orgName || null,
    organizationType: acct.organizationType || null,
    rateLimitTier: acct.rateLimitTier || null,
    seatTier: acct.seatTier || null,
    hasClaudeMax: acct.hasClaudeMax ?? null,
    hasClaudePro: acct.hasClaudePro ?? null,
    priority: acct.priority || 0,
    // Where this account sits in the list the TUI draws, arranged by the
    // operator from the settings screen. Presentation only: nothing but
    // _displayOrder in tui.js reads it, and it is emphatically NOT `priority`
    // above — that one decides which account rotation spends next, and the two
    // answer different questions about the same fleet. `null` means never
    // placed, which lists after every account that has been.
    displayOrder: Number.isFinite(acct.displayOrder) ? acct.displayOrder : null,
    disabled: acct.disabled || false,
    maxUsage: acct.maxUsage ?? null,
    // Hard cap on money billed per local calendar day (major currency units),
    // or null. For money-metered seats, which have no quota buckets for
    // maxUsage to cap. See capExceeded and _trackDailySpend.
    maxDailySpend: accountMaxDailySpend(acct),
    // Per-account switchThreshold override (issue #409) — a rotation
    // PREFERENCE like the fleet setting, not the hard cap maxUsage is. See
    // thresholdFor() for the resolution order.
    switchThreshold: accountSwitchThreshold(acct),
    upstream: acct.upstream || null,
    modelMap: acct.modelMap || null,
    // Fields to drop from request bodies for this account (third-party upstreams
    // that reject e.g. `context_management`). See server.js stripBodyFields.
    stripRequestFields: acct.stripRequestFields || null,
    // Whether this upstream keeps Anthropic message-thread state. Off for a
    // third-party backend, which would otherwise be handed a bare delta. See
    // server.js refusesThreadContinue.
    messageThreads: acct.messageThreads === true,
    // Whether the operator has already been told this upstream keeps no thread
    // state, so the line is printed once rather than per refusal.
    threadRefusalReported: false,
    models: acct.models || null,
    credential: acct.accessToken || acct.apiKey,
    refreshToken: acct.refreshToken || null,
    expiresAt: acct.expiresAt || null,
    status: 'active',
    // No quota is known at startup, so start probing: the first response for
    // an account reveals its weekly limit and triggers re-evaluation.
    probing: true,
    quota: emptyQuota(),
    usage: {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      // The two cache fields upstream reports alongside `input_tokens` and that
      // nothing read until now. `totalInputTokens` counts uncached input only,
      // so on its own it understates what a request cost this account by
      // whatever the cache served, which on a Claude Code turn is nearly all of
      // it: across 873012 sampled usage objects these two carry 99.95% of the
      // input side.
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      // The same two totals split by weekly bucket. Fable meters into its own
      // weekly, so what a point there costs is its own question, and a sum
      // across families cannot be taken apart afterwards.
      byBucket: {},
      totalRequests: 0,
      lastUsed: null,
    },
    rateLimitedUntil: null,
    throttledAt: null,
    // Organization policy can reject OAuth while the credential itself remains
    // valid. This cross-request cooldown is intentionally ephemeral: unlike
    // quota, it is a live routing observation and is re-learned after restart.
    entitlementDeniedUntil: null,
    // Per-model 404 cooldowns (`model -> expiryMs`): models this account cannot
    // currently serve (e.g. Enterprise org hasn't enabled a newly released model).
    // Ephemeral and re-learned after restart or config reload.
    /** @type {Map<string, number>} */
    unavailableModels: new Map(),
    // Storm control (see admit/release): in-flight upstream requests and the
    // time this account last became the current one (starts a ramp window).
    inFlight: 0,
    rampStartedAt: null,
    // Rate-limit pause (see pauseAccount): a short window during which new
    // requests wait in admit() rather than flooding — set from a 429's
    // retry-after. Distinct from `throttled`/rateLimitedUntil: it does NOT
    // make the account unavailable, so selection never rotates away from it.
    pausedUntil: null,
    // Snap-back hold timestamp for a usage-based seat after throttle/pause.
    /** @type {number | null} */
    seatHoldUntil: null,
    // When this account's token was last successfully refreshed. Gates forced
    // (post-401) refreshes so a burst of stale in-flight requests can't rotate
    // the refresh-token family once per request — see ensureTokenFresh.
    _lastRefreshAt: null,
    // The refresh token upstream last rejected as invalid, if it is still the
    // one we hold — see the dead-token guard in ensureTokenFresh.
    _deadRefreshToken: null,
  };
}

// Does a declared `models` entry name `model`? The declared side may carry a
// trailing [Nm] context-length suffix (e.g. "deepseek-v4-pro[1m]"); we match it
// against a bare request too. Shared by _accountOwnsModel's two lookups so the
// predicate can't drift.
function modelMatches(declared, model) {
  return declared === model || declared.replace(/\[\d+m\]$/, '') === model;
}

// A representative model for a route's own globs, used to report what that route
// does right now (which accounts may serve it, and which one it would pick).
// Taken from the route object rather than looked up by name, so two routes
// sharing a name are still each described by their own globs.
function sampleModelFor(route) {
  return route.match[0].replace(/\*/g, '') || 'model';
}

export class AccountManager {
  /**
   * @param {Array<Object>} accounts  config entries, credentials resolved
   * @param {number|Object<string, number>} [switchThreshold]  one number, or per bucket with a `default`
   * @param {Object} [opts]
   * @param {Function} [opts.refreshFn]
   * @param {Function} [opts.codexRefreshFn]
   * @param {number} [opts.throttleProbeFloorMs]
   * @param {number} [opts.familyStaleMs]
   * @param {number} [opts.statusStaleMs]
   * @param {number} [opts.forcedRefreshFloorMs]
   * @param {Array<Object>} [opts.routes]
   * @param {Object} [opts.ramp]
   * @param {boolean|string} [opts.distributeSessions]
   * @param {Object} [opts.adaptive]
   * @param {Object} [opts.sessionTracker]
   * @param {Object} [opts.expiryRouting]
   * @param {string} [opts.routingStrategy]
   * @param {number} [opts.weeklyBalanceMargin]
   * @param {number} [opts.finalWindowHours]
   * @param {boolean} [opts.usageSeatFirst]
   */
  constructor(accounts, switchThreshold = 0.98, { refreshFn = refreshAccessToken, codexRefreshFn = refreshCodexToken, throttleProbeFloorMs, familyStaleMs, statusStaleMs, forcedRefreshFloorMs = FORCED_REFRESH_FLOOR_MS, routes, ramp, distributeSessions = false, adaptive, sessionTracker, expiryRouting, routingStrategy = 'expiry', weeklyBalanceMargin = 0.10, finalWindowHours = 0, usageSeatFirst = false } = {}) {
    // How long a just-minted token is trusted against a forced refresh.
    this._forcedRefreshFloorMs = forcedRefreshFloorMs;
    // Injectable for tests (mirrors Prober's probeFn); defaults to the real
    // OAuth token refresh.
    this._refreshFn = refreshFn;
    this._codexRefreshFn = codexRefreshFn;
    this.accounts = accounts.map((acct, index) => makeAccount(acct, index));
    this.currentIndex = 0;
    // Session awareness (issue #109). The tracker is always on (passive — it just
    // observes the x-claude-code-session-id header for the status readout).
    // `distributeSessions` gates the behavioural change: keep each session on its
    // account for cache reuse, but spread NEW sessions across equal-priority
    // accounts by load instead of funnelling them all onto the current one.
    /** @type {SessionTracker} */
    this.sessionTracker = sessionTracker || new SessionTracker();
    // 'off' | 'even' | 'adaptive'. `distributeSessions` stays a boolean beside
    // it ("is distribution on at all") because the status readout, the TUI
    // header and the remote dashboard all ask only that question.
    this.distributionMode = distributionMode(distributeSessions);
    this.distributeSessions = this.distributionMode !== 'off';
    // Adaptive burn rate and tolerated concurrency are inferred from live
    // traffic. Plan size is authoritative OAuth profile metadata, not a learned
    // estimate. Learners are constructed unconditionally so enabling adaptive
    // mode at runtime can use observations already collected in this process.
    this.burnRateLearner = new BurnRateLearner(adaptive);
    this.concurrencyLearner = new ConcurrencyLearner(adaptive);
    // The last adaptiveStats() a status read computed, and when. Time is the
    // only thing that invalidates it (see _adaptiveStatsCached).
    this._adaptiveStatsCache = null;
    // Routing strategy determines the pressure ranking function ('expiry' | 'balanced' | 'drain').
    // Default is 'expiry' matching historic deployed behaviour. An unknown value fails loudly.
    const strategy = routingStrategy === undefined ? 'expiry' : routingStrategy;
    if (!VALID_ROUTING_STRATEGIES.includes(strategy)) {
      throw new Error(`Invalid routingStrategy "${strategy}". Must be one of: ${VALID_ROUTING_STRATEGIES.join(', ')}`);
    }
    this.routingStrategy = strategy;

    // Hysteresis margin for balanced rotation (design D4 item 1).
    // The cycle-freedom proof requires margin > 0 strictly; clamping to >= 0
    // (as the old fork did) admitted A→B→A flapping. Upstream quota updates
    // arrive in 0.01 quanta, so margins below 0.02 would flap on single-quantum
    // differences (period ≈ margin / spend-rate), thrashing prompt caches
    // across live sessions. We clamp to >= 0.02 and warn below 0.05.
    // Non-finite or absent values fall back to the 0.10 default, matching the
    // tolerance clamping style at :1486-1488.
    if (typeof weeklyBalanceMargin === 'number' && Number.isFinite(weeklyBalanceMargin) && weeklyBalanceMargin < 0.05) {
      console.warn(`[TeamClaude] weeklyBalanceMargin ${weeklyBalanceMargin} is below 0.05; small margins cause frequent rotation and cache thrashing`);
    }
    this.weeklyBalanceMargin = typeof weeklyBalanceMargin === 'number' && Number.isFinite(weeklyBalanceMargin)
      ? Math.max(0.02, weeklyBalanceMargin)
      : 0.10;

    // Final-window preference (bead claude-failover-proxy-jlc). An account whose
    // weekly window resets within this many hours is spent first: quota left at
    // the reset is lost, and running out this close to it costs at most one
    // session window. 0 = off. Bounded to a day so a typo cannot turn balanced
    // into soonest-reset-first.
    this.finalWindowHours = normalizeFinalWindowHours(finalWindowHours);
    if (finalWindowHours !== undefined && finalWindowHours !== 0 && this.finalWindowHours === 0) {
      console.warn(`[TeamClaude] finalWindowHours ${finalWindowHours} is invalid (want 0..24); final-window preference is off`);
    }

    // Usage-based seat preference (bead [NO-JIRA]). Under balanced routing,
    // spend a Claude Enterprise usage-based seat first every day up to its
    // daily spend cap (accounts[].maxDailySpend), except while a subscription
    // account is in its final weekly window.
    this.usageSeatFirst = normalizeUsageSeatFirst(usageSeatFirst);

    // Counters for margin-driven preemption outcomes (design D8, bead yri.8).
    //
    // Why this exists:
    // The margin's spill guard blocks every margin move while the best candidate
    // sits at unified5h >= 0.90 — which is exactly the fleet's busy period. In
    // that window balanced silently behaves as drain. More generally, the failure
    // mode this defends against is shipping "balanced" that quietly behaves as
    // expiry or drain with nobody noticing. This must be observable, not inferred.
    //
    // Keys:
    // - done: margin preemption successfully rotated cursor to lower-W candidate.
    // - blocked_5h: candidate W had >= margin advantage but unified5h >= 0.90.
    // - blocked_paused: candidate W had >= margin advantage but candidate is paused.
    // - below_margin: candidate W was not lower than current W by >= weeklyBalanceMargin.
    // - self_best: current account already ranks best or no candidate was available.
    // - pin_released: session-driven margin preemption released a session pin in _selectForSession.
    // - final_window: cursor rotated to a candidate in its final weekly window (bypassing margin).
    // - seat_first: cursor rotated to a usage-based seat (bypassing margin).
    // - held_imputed: current account W was imputed (median/empty) after reset; held cursor to avoid bounce.
    this.marginMove = {
      done: 0,
      blocked_5h: 0,
      blocked_paused: 0,
      below_margin: 0,
      self_best: 0,
      pin_released: 0,
      final_window: 0,
      seat_first: 0,
      held_imputed: 0,
    };

    // Last upstream 404 response body observed per model (`model -> Buffer`),
    // replayed when every eligible account is in model-unavailable cooldown so
    // repeat requests still see the real 404 instead of a synthetic quota 429.
    /** @type {Map<string, Buffer>} */
    this._lastModelNotFoundBody = new Map();

    // Sessions still being drained after distribution was turned off (see
    // setDistributeSessions). null = not draining; a Set of session ids otherwise.
    this._drainingSessions = null;
    // Ephemeral per-route manual pins (routeName → account index). Not persisted:
    // like the global manual switch (currentIndex) these are runtime overrides that
    // bias selection for a route's models and reset on restart. A pinned account
    // that becomes ineligible is skipped — routing falls back to best-available.
    this.routePins = new Map();
    // Selection cursor per route (routeName → account index; '' when no route
    // matches). A single global cursor reads traffic that alternates between
    // routes as a rotation: the cursor sits on the other route's account, that
    // account fails this model's route check, and selection "switches" away from
    // it. Each such switch arms the ramp below, so steady interleaved traffic
    // holds both accounts at the ramp floor while nothing has failed over.
    this.routeCursors = new Map();
    /** Rotation for requests that carry no session id; separate from the shared
     *  cursor so turning it never moves a running session's account.
     *  @type {number} */
    this._untaggedCursor = 0;
    // One cursor per provider. `currentIndex` is a single slot, and a request
    // only another provider can serve would otherwise drag it across: a Codex
    // request moved it onto a Codex account and the next Anthropic request moved
    // it straight back, flapping the TUI's current-account marker and re-arming
    // storm control on every alternation. A provider partition is the purest
    // form of "barred for THIS request only" — an Anthropic account serves every
    // Anthropic request perfectly well — so it must not move the fleet, exactly
    // as a spent family bucket does not (#276).
    this.providerCursors = new Map();
    this.switchThreshold = switchThreshold;
    this.setRoutes(routes);
    // Monotonic across every observation, so a stamp read under one move never
    // matches another. Live before the settings, since turning the knob on
    // takes a reading.
    this._obsGen = 0;
    this.setExpiryRouting(expiryRouting);
    // The rollover mechanism's whole state for the sticky current account: one
    // observation, { idx, windows: name → reset }, of the account traffic was
    // resting on when a request last arrived to find it there. Null while the
    // knob is off: nothing writes one then and none survives the transition.
    /** @type {Observation|null} */
    this._currentObs = null;
    // Throttle for the held-rollover line, keyed by (account index, WINDOW,
    // reason). Keying by the request bucket would let two windows that share one
    // bucket silence each other; keying by session id is unbounded, since that
    // id is a client-supplied header.
    this._rolloverHeldLogAt = new Map();
    // Storm control: when rotation switches to a fresh account, a burst of
    // in-flight requests (e.g. dozens of agents failing over together) would all
    // hit it at once and instantly throttle it — cascading down the fleet
    // (issue #84). admit() caps concurrent requests to a just-switched account
    // and ramps the cap up over a short window, so the first few reveal whether
    // it's also near-exhausted before the whole herd commits.
    this.ramp = {
      enabled: true,
      startConc: 1,       // concurrent requests allowed at the instant of a switch
      stepConc: 1,        // cap increase per stepMs
      stepMs: 250,        // → +stepConc every 250ms (default ramps ~4 req/s)
      windowMs: 30_000,   // after this, pacing stops entirely (cap = Infinity)
      pollMs: 50,         // how often a waiting request re-checks the cap
      ...ramp,
    };
    // When every account reads as over-quota we would otherwise refuse locally
    // forever (a stale cached utilization is never re-validated because no
    // request is ever sent). Instead, allow one real upstream probe at most this
    // often to refresh the cached quota. See _selectProbe.
    this.probeIntervalMs = 60_000;
    this._nextProbeAt = 0;
    // Minimum time a 429 hold is respected verbatim before a throttled account
    // becomes probe-eligible (see _isProbeable). Long enough to honor a genuine
    // retry-after, short enough that a stale hold cannot pin the fleet.
    this.throttleProbeFloorMs = throttleProbeFloorMs
      ?? (Number(process.env.TEAMCLAUDE_THROTTLE_PROBE_FLOOR_MS) || 60_000);
    // How long a SPENT family (Fable/Sonnet) weekly reading is trusted before it
    // is cleared for revalidation (see _clearExpiredQuotas). Long enough that a
    // genuinely spent bucket costs at most one rejected request per account per
    // window, short enough that a stale reading cannot lock a family out for the
    // rest of the weekly window.
    this.familyStaleMs = familyStaleMs
      ?? (Number(process.env.TEAMCLAUDE_FAMILY_STALE_MS) || 30 * 60_000);
    // Same discipline for the upstream `unified-status`: it is a snapshot of one
    // response, not a subscription, so nothing revalidates it while the account
    // sits idle and acting on an old `rejected` would bar an account whose quota
    // reset hours ago. Past this it is dropped and the local buckets decide.
    this.statusStaleMs = statusStaleMs
      ?? (Number(process.env.TEAMCLAUDE_STATUS_STALE_MS) || 30 * 60_000);
  }

  /**
   * The utilization at which a given quota bucket takes an account out of
   * rotation. One number governed every bucket, which conflates two different
   * risks: 98% of a 5-hour window that refills in two hours is a nuisance, while
   * 98% of a weekly window with six days left means the account is spent for the
   * rest of the week. An operator who wants to rotate off the weekly bucket
   * earlier than the 5-hour one had no way to say so.
   *
   * `switchThreshold` therefore accepts either form:
   *
   *   "switchThreshold": 0.98
   *   "switchThreshold": { "default": 0.98, "unified7d": 0.9 }
   *
   * Bucket keys are the quota field names (unified5h, unified7d, unified7dFable,
   * unified7dSonnet, tokens, requests). Anything unlisted takes `default`, so a
   * bare number behaves exactly as it always has.
   *
   * An individual account can override this fleet setting with its own
   * `accounts[].switchThreshold` (issue #409 — mixed plans, mixed extra-usage
   * settings, want different rotation points). Same two shapes, and the same
   * resolution order one level down: the account table's entry for THIS
   * bucket, else the account's own `default` (or bare number), else the fleet
   * value resolved above. So an account table with no `default` only overrides
   * the buckets it lists — it does not opt the account out of the fleet
   * setting for every OTHER bucket. `resolveSwitchThreshold` is shared with the
   * status renderer and the attach-mode TUI so a value read off the wire agrees
   * with the value the live gate used.
   *
   * Still a rotation PREFERENCE, exactly like the fleet value: the
   * all-exhausted revalidation probe can override it the same way. That is
   * what keeps it a different setting from the hard `accounts[].maxUsage` cap
   * — see capFor.
   * @param {string} bucket
   * @param {any} [account]
   */
  thresholdFor(bucket, account = null) {
    return resolveSwitchThreshold(account?.switchThreshold, bucket, this._fleetThresholdFor(bucket));
  }

  /** The fleet-wide threshold for one bucket, ignoring any per-account
   * override — thresholdFor()'s fallback, and what an account with no
   * `switchThreshold` of its own resolves to.
   * @param {string} bucket */
  _fleetThresholdFor(bucket) {
    const t = this.switchThreshold;
    if (typeof t === 'number') return t;
    if (t && typeof t === 'object') {
      const v = t[bucket] ?? t.default;
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return DEFAULT_SWITCH_THRESHOLD;
  }

  /** The single number that best represents the configured threshold, for the
   * places that show one (status header, TUI settings row). */
  get effectiveThreshold() {
    return this.thresholdFor('default');
  }

  /**
   * A per-account usage cap, or null when that bucket is uncapped.
   *
   * `switchThreshold` is a rotation preference: at that level the fleet PREFERS
   * another account, but the all-exhausted probe path deliberately overrides it,
   * because a threshold decision can rest on a stale reading and refusing
   * forever is worse than one revalidating request. A budget is not that. An
   * operator who says "this account stops at 60% of its weekly" wants zero
   * requests past 60%, so `accounts[].maxUsage` is a separate, harder setting —
   * see capExceeded.
   *
   * Same shapes as switchThreshold, per account:
   *
   *   "maxUsage": 0.6
   *   "maxUsage": { "unified5h": 0.6, "unified7d": 0.6, "unified7dFable": 0.8 }
   *
   * Bucket keys are the quota field names (unified5h, unified7d, unified7dFable,
   * unified7dSonnet, tokens, requests). A bare number caps every bucket; in the
   * map form, a bucket that is neither listed nor covered by `default` is
   * uncapped, so a cap is only ever what was asked for.
   */
  capFor(bucket, account) {
    return resolveMaxUsage(account?.maxUsage, bucket);
  }

  /**
   * The bucket that has reached this account's cap for `model`, or null.
   *
   * The shared buckets (unified5h, unified7d) cap every request; a family bucket
   * caps only the family it meters, so a Fable cap stops Fable and leaves Opus
   * alone. Both apply: a Fable request is capped by whichever binds first.
   */
  capExceeded(account, model = null) {
    // A daily money budget binds every model alike: it is one wallet. It fails
    // closed: with a cap set and no recent spend reading (probe failing, turned
    // off, or not run yet) the account is held rather than spending blind.
    if (this._dailySpendCapReached(account)) return 'dailySpend';
    if (this._dailySpendUnknown(account)) return 'dailySpendUnknown';
    if (!account?.maxUsage) return null;
    const q = account.quota;
    // Same reason _isNearQuota does this first: a window that has already reset
    // must not read as capped on a value that no longer applies.
    this._clearExpiredQuotas(account);

    const cap5h = this.capFor('unified5h', account);
    if (cap5h != null && q.unified5h != null && q.unified5h >= cap5h) return 'unified5h';

    // The shared weekly bucket caps every request, family requests included:
    // family spend meters into BOTH its own bucket and the shared one (#175), so
    // a budget written against the shared weekly is one that Fable can overrun
    // if only the governing bucket is checked. This is not _isNearQuota's rule —
    // a threshold gates on the governing bucket alone — but a threshold is a
    // preference and a cap is a total.
    const capWeekly = this.capFor('unified7d', account);
    if (capWeekly != null && q.unified7d != null && q.unified7d >= capWeekly) return 'unified7d';

    // …and on top of it, the family bucket that meters THIS model, when the
    // family has one. A Fable cap stops Fable and leaves Opus alone.
    const familyKey = this._weeklyBucketFor(model);
    if (familyKey !== 'unified7d') {
      const familyCap = this.capFor(familyKey, account);
      const familyVal = q[familyKey];
      if (familyCap != null && familyVal != null && familyVal >= familyCap) return familyKey;
    }

    const tokensCap = this.capFor('tokens', account);
    if (tokensCap != null && q.tokensLimit != null && q.tokensRemaining != null
      && 1 - q.tokensRemaining / q.tokensLimit >= tokensCap) return 'tokens';

    const requestsCap = this.capFor('requests', account);
    if (requestsCap != null && q.requestsLimit != null && q.requestsRemaining != null
      && 1 - q.requestsRemaining / q.requestsLimit >= requestsCap) return 'requests';

    return null;
  }

  /** The family weekly bucket that has reached its cap for `model`, or null.
   * The advisor check needs this narrower form: the shared buckets were already
   * decided for the executor model, and only the advisor's own family is new. */
  _familyCapExceeded(account, model) {
    if (!account?.maxUsage) return null;
    const key = this._weeklyBucketFor(model);
    if (key === 'unified7d') return null;
    const cap = this.capFor(key, account);
    const val = account.quota[key];
    return cap != null && val != null && val >= cap ? key : null;
  }

  /** Start (or restart) the ramp window for an account that just became current,
   * so a failover burst is paced onto it rather than all landing at once. */
  _beginRamp(account) {
    if (account && this.ramp.enabled) account.rampStartedAt = Date.now();
  }

  /**
   * Move the cursor, and only the cursor. A reading is taken where a request
   * finds traffic resting, never where a selection aims it, so no caller of
   * this method owes one. Its only write is `_firstSightOn`'s: it restores a
   * held roll to its own account, and otherwise writes where nothing is lost.
   */
  _setCurrent(account) {
    this.currentIndex = account.index;
    // A move made by an operator or a poll names the provider cursor of the
    // account it lands on. A move inside a selection walk does not: the walk
    // records where it left the slot once it is done (see getActiveAccount),
    // and a borrowed walk that picks a shared API key — which reads as the
    // default provider — would otherwise overwrite the OWNER's cursor here.
    if (this._selectingProvider == null) this.providerCursors.set(providerOf(account), account.index);
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    this._firstSightOn(this._currentObs ??= newObservation(), account);
  }

  /**
   * Make the account at `index` current on an operator's say-so: the TUI's 's'
   * and the /teamclaude/switch endpoint are the same act by two routes.
   */
  setCurrentAccount(index) {
    const account = this.accounts[index];
    if (!account) return false;
    this._setCurrent(account);
    return true;
  }

  /** Max concurrent upstream requests allowed to `account` right now. Infinity
   * once the ramp window has elapsed (or ramping is off / never started). */
  _rampCap(account, now = Date.now()) {
    if (!this.ramp.enabled || account.rampStartedAt == null) return Infinity;
    // Clamp to 0: pauseAccount arms rampStartedAt in the FUTURE (pause-end), so a
    // call during the pause would otherwise yield a negative elapsed → negative
    // cap. admit()'s pause branch already guards this, but keep _rampCap sound on
    // its own — a future start simply means "cap is at its floor (startConc)".
    const elapsed = Math.max(0, now - account.rampStartedAt);
    if (elapsed >= this.ramp.windowMs) { account.rampStartedAt = null; return Infinity; }
    return this.ramp.startConc + Math.floor(elapsed / this.ramp.stepMs) * this.ramp.stepConc;
  }

  /**
   * Reserve a concurrency slot on `account` before sending upstream. Waits while
   * the account is in a rate-limit pause (a 429's retry-after window) and while
   * it is over its current ramp cap. Fail-open: returns true once a slot is taken
   * (always eventually — the pause ends and the ramp cap grows), or false if
   * `isAborted()` reports the client went away while waiting. Pair every `true`
   * with a `release(index)`.
   */
  async admit(index, isAborted) {
    const account = this.accounts[index];
    if (!account) return true;
    while (true) {
      if (isAborted?.()) return false;
      const now = Date.now();
      // Rate-limit pause: hold new requests off this account until the window
      // passes instead of flooding it (which would deepen the 429). Not a
      // rotation trigger — the account stays selectable the whole time.
      if (account.pausedUntil && now < account.pausedUntil) {
        await new Promise(r => setTimeout(r, Math.min(account.pausedUntil - now, this.ramp.pollMs * 4)));
        continue;
      }
      const cap = this.ramp.enabled ? this._rampCap(account, now) : Infinity;
      if (account.inFlight < cap) { account.inFlight++; return true; }
      await new Promise(r => setTimeout(r, this.ramp.pollMs));
    }
  }

  /** Release a slot taken by admit(). Safe to call once per successful admit.
   * `successful` must be false when no healthy upstream response was received. */
  release(index, { successful = true } = {}) {
    const account = this.accounts[index];
    if (!account) return;
    // Read before decrementing. A later 429 handler needs the load that was
    // actually refused, and a healthy response teaches success at that load.
    // Measured in the unit the adaptive scorer compares against the cap —
    // active sessions plus requests in flight (_adaptiveLoad) — so what the
    // learner is taught is what the picker asks it about.
    const load = this._adaptiveLoad(account);
    if (successful) this.concurrencyLearner.noteSuccess(index, load);
    if (account.inFlight > 0) account.inFlight--;
    return load;
  }

  /**
   * Pause an account after a rate-limit (non-quota) 429 so concurrent requests
   * wait in admit() instead of piling on. Unlike markRateLimited this does NOT
   * set `throttled`/rateLimitedUntil, so _isAvailable still returns true and
   * selection never rotates away — rotation is reserved for quota exhaustion.
   * When the pause lifts, the held requests are released through a fresh ramp
   * window (storm control) so they trickle out rather than flood. Extends an
   * existing pause rather than shortening it.
   */
  /** True while an account is inside a rate-limit pause (see pauseAccount). The
   * pause deliberately does NOT mark the account throttled, so selection still
   * offers it — a caller choosing a failover target has to ask. */
  isPaused(index, now = Date.now()) {
    const account = this.accounts[index];
    return !!(account?.pausedUntil && now < account.pausedUntil);
  }

  pauseAccount(index, seconds, throttledLoad = null) {
    const account = this.accounts[index];
    if (!account) return;
    // A Retry-After that did not parse arrives as NaN, and Math.max(NaN, x) is
    // NaN: pausedUntil and rampStartedAt would both go NaN, _rampCap would
    // return NaN, and admit() would spin on `inFlight < NaN`. No number, no pause.
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    // Upstream just refused this account at its current concurrency. That is
    // the only direct evidence of how much it actually tolerates, so it is what
    // adaptive distribution's response-speed term learns from. A refused pause
    // (above) is not evidence of anything, so it does not teach the learner.
    this.concurrencyLearner.noteThrottled(index,
      Number.isFinite(throttledLoad) ? throttledLoad : this._adaptiveLoad(account));
    const until = Date.now() + seconds * 1000;
    account.pausedUntil = Math.max(account.pausedUntil || 0, until);
    // Arm the ramp to begin when the pause ends: while paused, admit() holds on
    // the pause branch; once it lifts, _rampCap counts from here and releases the
    // backlog gradually (startConc, then +stepConc per step).
    if (this.ramp.enabled) account.rampStartedAt = account.pausedUntil;
    if (AccountManager.isUsageBasedSeat(account)) {
      account.seatHoldUntil = Date.now() + SEAT_THROTTLE_HOLD_MS;
    }
  }

  /** Keep an OAuth-policy-denied account out of automatic rotation temporarily.
   * Extend an existing cooldown, never shorten it. Returns the expiry timestamp,
   * or null when the account is missing or the cooldown is disabled. */
  markEntitlementDenied(index, seconds = ENTITLEMENT_DENIAL_COOLDOWN_SECONDS) {
    const account = this.accounts[index];
    if (!account) return null;
    const duration = Number(seconds);
    if (!Number.isFinite(duration) || duration <= 0) return null;
    const until = Date.now() + duration * 1000;
    account.entitlementDeniedUntil = Math.max(account.entitlementDeniedUntil || 0, until);
    return account.entitlementDeniedUntil;
  }

  /** True while an account is in its OAuth entitlement cooldown. Expiry is
   * consumed lazily so selection immediately re-admits it without a timer. */
  _entitlementDenied(account, now = Date.now()) {
    if (!account?.entitlementDeniedUntil) return false;
    if (now < account.entitlementDeniedUntil) return true;
    account.entitlementDeniedUntil = null;
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" entitlement cooldown expired, marking available`);
    return false;
  }

  /** Public form used by the request path to re-check an account after waiting
   * in storm-control admission. */
  isEntitlementDenied(index, now = Date.now()) {
    return this._entitlementDenied(this.accounts[index], now);
  }

  /** Record that `account` returned a model-not-found 404 for `model`, keeping
   * it out of automatic rotation for THAT model only until the cooldown ends.
   * Extend an existing cooldown, never shorten it. Returns the expiry timestamp,
   * or null when the account/model is invalid or the cooldown is disabled. */
  markModelUnavailable(index, model, seconds = MODEL_UNAVAILABLE_COOLDOWN_SECONDS, responseBody = null) {
    const account = this.accounts[index];
    if (!account || typeof model !== 'string' || !model) return null;
    const duration = Number(seconds);
    if (!Number.isFinite(duration) || duration <= 0) return null;
    if (!account.unavailableModels) account.unavailableModels = new Map();
    const until = Date.now() + duration * 1000;
    const prev = account.unavailableModels.get(model) || 0;
    const next = Math.max(prev, until);
    account.unavailableModels.set(model, next);
    if (responseBody != null) {
      this._lastModelNotFoundBody.set(model, Buffer.isBuffer(responseBody) ? responseBody : Buffer.from(responseBody));
    }
    return next;
  }

  /** True while `account` is in a model-unavailable cooldown for `model`.
   * Expiry is consumed lazily so selection immediately re-admits it without a timer. */
  _modelUnavailable(account, model, now = Date.now()) {
    if (!account?.unavailableModels || !model) return false;
    const until = account.unavailableModels.get(model);
    if (!until) return false;
    if (now < until) return true;
    account.unavailableModels.delete(model);
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" model "${safeLine(model, 64)}" cooldown expired, re-admitting`);
    return false;
  }

  /** Public form for tests and diagnostics. */
  isModelUnavailable(index, model, now = Date.now()) {
    return this._modelUnavailable(this.accounts[index], model, now);
  }

  /** True when every non-disabled, provider- and route-eligible account for
   * `model` is currently in a model-unavailable cooldown (so waiting on quota
   * resets would never serve the request). */
  allCandidatesLackModel(model, provider = DEFAULT_PROVIDER, now = Date.now()) {
    if (!model) return false;
    const eligible = this.accounts.filter(a =>
      !a.disabled && canServeProvider(a, provider) && this._routeAllows(a, model));
    return eligible.length > 0 && eligible.every(a => this._modelUnavailable(a, model, now));
  }

  /** Last upstream 404 body captured for `model`, or null. */
  lastModelNotFoundBody(model) {
    return model ? (this._lastModelNotFoundBody.get(model) ?? null) : null;
  }

  /**
   * Get the best available account, rotating if the current one is near quota.
   * Returns null if all accounts are exhausted.
   *
   * `advisorModel` is the second model an advisor request carries (Claude Code's
   * advisor tool, nested in tools[] — see parseAdvisorModel): the advisor
   * sub-inference runs on the SAME account and spends that model's family
   * bucket, so the account must be eligible for both models. When no account
   * satisfies both, selection degrades to executor-only routing so the main
   * request keeps flowing (upstream then fails just the advisor call).
   *
   * `sessionId` is a PIN KEY throughout this class and the session tracker: a
   * client session narrowed to the conversation within it, since one client
   * session fans out across many (see conversation.js). It is spelled
   * `sessionId` because it is one for every request that names no conversation,
   * and because the affinity it drives is the same affinity it always was.
   */
  getActiveAccount(exclude = null, model = null, advisorModel = null, sessionId = null, provider = DEFAULT_PROVIDER, decision = null) {
    // Selection reads this.currentIndex as "where the fleet is". With more than
    // one provider that is a single slot for several fleets, so a request whose
    // provider does not own it borrows the slot for the walk and hands it back.
    //
    // With one provider `borrowed` is always false, so the `providerCursors`
    // entry this method writes has no reader at all. Its one reader is the
    // `providerCursors.get(provider)` inside `if (borrowed)`, which only a
    // borrowed walk reaches.
    const owner = providerOf(this.accounts[this.currentIndex]);
    const borrowed = !!this.accounts.length && owner !== provider;
    const saved = this.currentIndex;
    if (borrowed) {
      const own = this.providerCursors.get(provider);
      if (own != null && this.accounts[own] && providerOf(this.accounts[own]) === provider) this.currentIndex = own;
    }

    let account;
    let walked;
    // Scoped rather than threaded through _select/_selectNext/_divertedFor: the
    // whole walk is synchronous, so nothing can interleave and observe it, and
    // the alternative is a provider argument on six private methods that exist
    // to answer a different question.
    this._selectingProvider = provider;
    // Somewhere to record WHY this walk moved, for a caller that has to act on
    // it later. Scoped like the provider above, and for the same reason: the
    // walk is synchronous, so nothing can interleave. It cannot be an instance
    // field the caller reads afterwards — the failover hop runs after an
    // upstream round trip, by which time another request has selected.
    this._selectionDecision = decision;
    try {
      account = this._pickActiveAccount(this._excludeOtherProviders(exclude, provider), model, advisorModel, sessionId);
    } finally {
      this._selectingProvider = null;
      this._selectionDecision = null;
      walked = this.currentIndex;
      // Hand the slot back before anything can observe it moved. Only the
      // provider that owns currentIndex gets to change it.
      if (borrowed) this.currentIndex = saved;
    }

    // Record where this route now sits, whatever path chose it — the steady-state
    // path returns the account the cursor already names and never reaches the
    // rotation code, so recording there alone would leave the cursor unset and
    // the next real failover unpaced.
    if (account) {
      this.routeCursors.set(this._cursorKey(model, advisorModel, provider), account.index);
      // `walked` names where this walk left the shared slot, captured in the
      // `finally` while it still held it. When it names one of this provider's
      // own accounts — including a borrow that re-seeded and then held its
      // slot — the cursor takes it. Which one it names turns on where the walk
      // left the slot, not on what it picked. Either way the fallback is the
      // account that served — and when that account is another provider's, as
      // a shared key is, this provider records nothing rather than a cursor
      // its own re-seed would refuse.
      const rest = providerOf(this.accounts[walked]) === provider ? walked : account.index;
      if (providerOf(this.accounts[rest]) === provider) this.providerCursors.set(provider, rest);
    }
    return account;
  }

  /**
   * The best account this request could hop to, moving NOTHING: no cursor, no
   * observation, no route cursor. For the one-hop failovers in the server, which
   * detour a single request around an account that just refused it. A detour
   * is not a decision about where the fleet rests — but routing it through
   * getActiveAccount made every hop a "Switched to account" the whole fleet
   * then followed, and under a sustained 429 the cursor bounced between two
   * siblings with every request (#286).
   *
   * Same candidate set as a real selection: the request's own exclusions, the
   * provider partition, the expiry band. Returns the account or null.
   */
  pickAlternate(exclude, model = null, advisorModel = null, provider = DEFAULT_PROVIDER) {
    const currentIndex = this._currentIndexForProvider(provider);
    const current = currentIndex != null ? this.accounts[currentIndex] : null;
    return this._pickBestAvailable(this._excludeOtherProviders(exclude, provider), model, advisorModel, current);
  }

  /**
   * Widen a request's exclude set to every account that belongs to a different
   * provider.
   *
   * A provider partition is absolute — an Anthropic account cannot serve an
   * OpenAI Responses request at all — so it is expressed as exclusion rather
   * than threaded through the rotation logic. Everything downstream already
   * reads `exclude`, so cursors, pinning, session affinity, probing and
   * preemption keep working unchanged, and a config with no Codex accounts
   * produces the identical set it did before.
   *
   * Returns the caller's own set untouched when nothing needs excluding, so
   * the common single-provider case allocates nothing.
   */
  _excludeOtherProviders(exclude, provider) {
    // Only SUBSCRIPTION accounts are partitioned. A Claude Max token is issued
    // to Claude and a ChatGPT token to Codex; neither plan can be spent by the
    // other's client, so crossing them is never right. An API key carries no
    // such tie — it is metered capacity, not a seat — so it stays eligible for
    // whichever app is asking, which is what keeps a third-party backend usable
    // from both. Asked through `canServeProvider`, the same predicate the
    // exhaustion report draws its candidate set from, so the accounts a request
    // could have used and the accounts it is told about cannot disagree.
    const foreign = this.accounts.filter(a => !canServeProvider(a, provider));
    if (foreign.length === 0) return exclude;
    const combined = new Set(exclude || []);
    for (const account of foreign) combined.add(account.index);
    return combined;
  }

  _pickActiveAccount(exclude, model, advisorModel, sessionId) {
    // Taken before anything in this pass can move the cursor: the quota-reset
    // switch below moves it, and treating its destination as a resting place
    // prices an account the request was only aimed at. Not taken for an account
    // this request has already tried, which is a failed attempt coming back
    // through selection rather than a place the traffic rested.
    this._restOnCurrent(exclude, model);
    // Here rather than inside the session walks, because a pin is maintained
    // whether or not those walks run: `recordSession` is always on. Read only
    // where the walks read it, a session routed while distribution is off would
    // freeze its observation at the last walk and miss the stays in between.
    if (sessionId) {
      this._restOnPin(sessionId, this._weeklyBucketFor(model), exclude, model);
    }
    // Clear expired quotas across all accounts and switch proactively if a
    // session reset made a sooner-expiring account the better choice. This runs
    // on every request so the behaviour holds without the TUI render loop.
    // The empty set marks this call as a request's, since a poll hands none.
    // Allocated fresh: a set handed out once is one a later reader could add to.
    this.refreshExpiredQuotas(model, this.expiryRouting.enabled ? (exclude ?? new Set()) : exclude, advisorModel);
    // Session-affinity distribution (opt-in): keep a conversation on its pinned
    // account for cache reuse, and route a new one to the least-loaded account.
    // The unit is the conversation rather than the client session because one
    // session fans out — a Claude Code session and every subagent it launches
    // share its id, and holding them together pinned a whole fan-out to one
    // account for a cache none of them shared (see conversation.js). Only when
    // enabled, only for a request that named one, and only outside a manual
    // route pin (which must still win). Falls through to the normal walk if
    // nothing eligible is found (e.g. the whole tier is exhausted).
    if (sessionId && !this._pinnedAccountForModel(model, advisorModel)) {
      if (this.distributionMode === 'sticky') {
        // Sticky-only affinity: keep an already-started conversation on the
        // account that produced its prompt cache and account-bound thinking
        // blocks (e.g. Opus 5.6), while new conversations fall through to the
        // normal quota/balanced/finalWindow/usageSeatFirst walk below.
        const acc = this._selectStickySession(sessionId, exclude, model, advisorModel);
        if (acc) return acc;
      } else if (this.distributeSessions) {
        const acc = this._selectForSession(sessionId, exclude, model, advisorModel);
        if (acc) return acc;
      } else if (this._isDrainingSession(sessionId)) {
        // Distribution was just turned off. Sessions that already existed keep
        // their account so the prompt cache they built there survives; everything
        // else falls through to the normal quota-driven walk below.
        const acc = this._selectDrainingSession(sessionId, exclude, model, advisorModel);
        if (acc) return acc;
      }
    }
    // An untagged request has no session to pin, so the walk below rests every
    // one of them on the current account. Spread them too, on their own cursor.
    if (!sessionId && this.distributeSessions && this.distributionMode !== 'sticky' && !this._pinnedAccountForModel(model, advisorModel)) {
      const acc = this._selectUntagged(exclude, model, advisorModel);
      if (acc) return acc;
    }
    if (advisorModel) {
      const account = this._select(exclude, model, advisorModel, false);
      if (account) return account;
      // Throttled so a busy advisor session doesn't flood the activity log.
      if (Date.now() >= (this._advisorDegradeLogAt || 0)) {
        this._advisorDegradeLogAt = Date.now() + 60_000;
        // The model names come out of the client's request body, so they are
        // stripped before reaching the log (see safe-text.js).
        console.log(`[TeamClaude] No account eligible for advisor model "${safeLine(advisorModel, 64)}" — routing by request model only`);
      }
    }
    return this._select(exclude, model, null, true);
  }

  /** The selection walk getActiveAccount runs: manual pin → current account →
   * best-available. `allowProbe` gates the exhausted-fleet probe fallback so the
   * advisor-constrained pass can fail soft (degrade to executor-only) instead of
   * burning the throttled probe slot on the stricter constraint. */
  _select(exclude, model, advisorModel, allowProbe) {
    // A manual per-route pin biases selection for that route's models (independent
    // of the global currentIndex). Honored only while eligible — otherwise we fall
    // through to normal best-available selection so requests keep flowing.
    const pinned = this._pinnedAccountForModel(model, advisorModel);
    if (pinned && this._isAvailable(pinned, model, advisorModel) && !exclude?.has(pinned.index)) return pinned;
    const current = this.accounts[this.currentIndex];
    // `model` scopes availability: an account whose Fable weekly bucket is spent
    // is still fully usable for other models, so it is only excluded when THIS
    // request targets Fable (see _isAvailable).
    // `exclude` is a per-request set of indices already tried this request (e.g.
    // an account that just threw a transport error). It is never a persistent
    // status change — the account stays healthy for the next request.
    // We just learned a probed account's weekly quota — re-evaluate which
    // account is best now that its limit is known.
    if (current && current.requalify) {
      // Consume the flag on the final pass; the advisor-constrained pass leaves
      // it set unless it actually switches, so the requalification isn't lost
      // when that pass comes up empty and selection degrades.
      if (allowProbe) current.requalify = false;
      const next = this._selectNext(exclude, model, advisorModel);
      if (next) { current.requalify = false; return next; }
    }
    if (this._isAvailable(current, model, advisorModel) && !exclude?.has(current.index)) {
      // Rollover preemption (expiry routing): the current account's governing
      // window rolled over, so it is now the freshest and furthest-dated choice.
      // Re-rank rather than stay parked on it until a switch threshold that
      // low-utilization fleets never reach. Every pass reaching here decides the
      // request, the advisor-constrained one included; `allowProbe` gates the
      // exhausted-fleet probe, not which pass is final.
      // Under balanced, the margin already pulls traffic toward a rolled account
      // (its W is ~0), so rollover preemption is redundant, and its expiry-semantic
      // trigger does not belong to this strategy. Firing it under balanced causes
      // steady-state log spam when the rolled account is best and breaks equal-W
      // ties on soonest reset rather than respecting weekly balance.
      const rolled = this.routingStrategy === 'expiry' && this.expiryRouting.enabled && this.expiryRouting.preempt
        && this._currentRolledOver(current, model);
      if (rolled) {
        const next = this._selectNext(exclude, model, advisorModel);
        // Tell the caller which account this walk deliberately routed away from.
        // A later availability hop (a rate-limit 429, an upstream 5xx) must not
        // undo it: that account was never *tried* upstream, so it is absent from
        // the request's tried set, and the hop would otherwise hand the request
        // straight back to the window the rollover moved it off — inside the
        // same request, and invisibly.
        if (next && next.index !== current.index && this._selectionDecision) {
          (this._selectionDecision.rolledOff ??= new Set()).add(current.index);
        }
        // Both ways of not moving end here: nothing eligible, or the re-rank
        // handing back the account being moved off. Neither refreshes the
        // observation, so the next request compares against the same pre-roll
        // reset and asks again.
        if (!next || next.index === current.index) this._noteHeldRollover(current, model, advisorModel, exclude);
        if (next) return next;
      }
      const betterExists = this._preemptedBy(current, model, advisorModel, exclude);
      if (betterExists) return this._selectNext(exclude, model, advisorModel);
      // Margin preemption (balanced routing): rotate away from current when an
      // available candidate has lower weekly utilization W by at least weeklyBalanceMargin.
      // Checked after priority preemption because operator priority is explicit intent
      // that beats the margin. Routed through _selectNext -> _setCurrent so the
      // rollover baseline is seeded via _firstSightOn (design D5).
      // Thread marginWinner through to _selectNext as preselected (D4 precondition 4):
      // recomputing _pickBestAvailable inside _selectNext could pick a newly-available
      // candidate (e.g. throttle expiring between calls) with an untested W gap.
      const marginWinner = this._marginPreemptedBy(current, model, advisorModel, exclude);
      if (marginWinner) return this._selectNext(exclude, model, advisorModel, marginWinner);
      return current;
    }
    // Barred for this request only: keep the family where it was diverted.
    // Barred outright (disabled, throttled, spent): rotate, as before.
    const diverted = this._currentBarredOnlyFor(model, advisorModel, exclude)
      ? this._divertedFor(model, advisorModel, exclude) : null;
    if (diverted) return diverted;
    const next = this._selectNext(exclude, model, advisorModel);
    if (next) return next;
    // No account is under the switch threshold. Before refusing locally, allow a
    // throttled probe so a stale/poisoned cached quota can't pin us in a
    // permanent "all exhausted" state — the probe's real response refreshes the
    // quota (or upstream's own 429 converts soft exhaustion into a hard
    // rate-limit hold). null here means the caller emits the synthetic 429.
    return allowProbe ? this._selectProbe(exclude, model) : null;
  }

  /** Session-affinity selection (opt-in, issue #109). Honor a known session's
   * pin when that account is still eligible and not preempted by a
   * higher-priority one; otherwise route the session to the least-loaded
   * eligible account. Returns null if nothing is eligible, so the caller falls
   * back to the normal quota-driven walk. Does NOT record the pin — that happens
   * on the actual route (recordSession), so retries/failover re-pin naturally. */
  /**
   * Round-robin for requests that carry no session id.
   *
   * The Codex CLI tags `POST /responses` with `session-id` but not its catalog
   * fetch, and Claude Code tags `/v1/messages` but not its telemetry. Those
   * untagged requests have nothing to pin, so the walk below rests all of them
   * on the current account: measured against a five-account Codex pool with
   * distribution on, every session's `GET /models` landed on one account, 16
   * requests against 1 apiece for its siblings.
   *
   * `_pickLeastLoaded` does not spread them. An untagged request never reaches
   * `recordSession`, so it adds no session count, and a serial caller's
   * in-flight is back to zero by the time the next one arrives — the tiebreak
   * chain is level every time and answers with the same account. Hence a cursor
   * of its own.
   *
   * That cursor is its own on purpose: `_setCurrent` is what sessions riding
   * the shared one follow, and moving it from a catalog fetch would hand a
   * running conversation to another account mid-flight and throw away the
   * prompt cache it built there. An untagged request picks where it goes and
   * changes nothing for anyone else.
   *
   * @param {Set<number>|null} exclude
   * @param {string|null} model
   * @param {string|null} advisorModel
   * @returns {Record<string, any>|null}
   */
  _selectUntagged(exclude, model, advisorModel) {
    const candidates = this._bandedCandidates(exclude, model, advisorModel);
    if (candidates.length === 0) return null;
    const cursor = this._untaggedCursor;
    this._untaggedCursor = cursor + 1;
    return candidates[cursor % candidates.length];
  }

  _selectForSession(sessionId, exclude, model, advisorModel) {
    // The pin is per governing bucket, and this request is bound by the
    // EXECUTOR's: one request goes to one account, so the executor's affinity is
    // what binds it and the advisor's model is a constraint on that choice
    // (_isAvailable, below) rather than a second key.
    const bucket = this._weeklyBucketFor(model);
    const pinIdx = this.sessionTracker.pinnedAccount(sessionId, bucket);
    // The bucket's own pin first. Failing that, any account this conversation
    // already sits on for another family: one conversation stays on one account
    // unless that account cannot serve the request (the README's "pins it
    // there"). Without this, its first request of a second family would go to
    // _pickLeastLoaded, which counts the conversation's own pin as load and
    // pushes the new family onto a sibling — splitting every mixed-model
    // conversation across two accounts by construction, not only on a real
    // diversion.
    //
    // Scoped to the one conversation, not to everything sharing its session id:
    // two agents of one fan-out are not each other's affinity, and treating
    // them as one is what funnelled them onto a single account.
    const candidates = [];
    if (pinIdx != null) candidates.push(pinIdx);
    for (const idx of this.sessionTracker.pinnedAccounts(sessionId)) {
      if (!candidates.includes(idx)) candidates.push(idx);
    }
    let allW = null;
    for (const idx of candidates) {
      const pinned = this.accounts[idx];
      if (!pinned) continue;
      // Skipping writes nothing and destroys nothing, so a window that rolled
      // while this account was out of reach is still there to be found when
      // traffic returns to it.
      if (!this._isAvailable(pinned, model, advisorModel) || exclude?.has(idx)) continue;
      // Rollover preemption (expiry routing): this candidate rolled over its
      // governing window, so staying would burn the week it just gained while
      // sooner-expiring quota goes unspent — the only pressure-driven force on a
      // pin, at one cache miss per pinned session per rollover. Asked of every
      // candidate rather than the bucket's pin alone, since a session sitting on
      // another family's account is just as stuck, and a rollover re-ranks so
      // that pressure picks the destination.
      // Gated on strategy === 'expiry': under balanced, margin preemption already
      // pulls traffic toward rolled accounts and rollover preemption does not belong.
      if (this.routingStrategy === 'expiry' && this.expiryRouting.enabled && this.expiryRouting.preempt
          && this._pinRolledOver(sessionId, pinned, model)) {
        const next = this._pickLeastLoaded(exclude, model, advisorModel);
        if (next && next.index !== idx) {
          // A fleet-wide rollover moves every session pinned to that account at
          // once, so the destination gets the same failover burst any other
          // switch would send it — pace it (issue #84).
          this._beginRamp(next);
          console.log(`[TeamClaude] Session pin on "${pinned.name}" released — its weekly window rolled over; re-routing to "${next.name}"`);
          return next;
        }
        // The traffic did not move, so the observation is left where it is and
        // the next request asks again.
        this._noteHeldRollover(pinned, model, advisorModel, exclude);
        return pinned;
      }
      // Mirror _select's priority preemption so an operator's priority order
      // still wins over a session's stickiness.
      const betterExists = this.accounts.some(a =>
        this._isAvailable(a, model, advisorModel) && !exclude?.has(a.index) && (a.priority || 0) < (pinned.priority || 0));
      if (betterExists) continue;
      // Mirror _select's margin preemption (balanced routing): release the pin
      // when another candidate has lower weekly utilization W by at least
      // weeklyBalanceMargin. Without this, session pins never margin-move and
      // concentrate spend indefinitely on pinned accounts. allW is computed at
      // most once across candidates to keep W frozen within this decision (D4).
      if (this.routingStrategy === 'balanced') {
        allW ??= this._computeAllW();
        // Unpin check: pass { count: false } to _marginPreemptedBy because releasing
        // a pin here falls through to _pickLeastLoaded (which load-balances on active
        // session counts rather than necessarily routing to the margin winner) and
        // does not move the global cursor. Leaving cursor-move keys (done, blocked_5h,
        // blocked_paused, below_margin, self_best) honest avoids corrupting cursor
        // observability metrics (D8), while incrementing pin_released allows D8 to
        // observe session-driven margin activity and avoid false-positive stuck alerts.
        if (this._marginPreemptedBy(pinned, model, advisorModel, exclude, allW, { count: false })) {
          this.marginMove.pin_released++;
          continue;
        }
      }
      return pinned;
    }
    // No pin was usable, so this is a placement. Placing is aiming: it takes no
    // reading, and the next request to find the pin here takes it.
    return this._pickLeastLoaded(exclude, model, advisorModel);
  }

  /** Sticky-only session affinity (`distributeSessions: "sticky"`): honor an
   * existing conversation's pin while that account can still serve the request
   * and is not preempted by a strictly higher priority tier. Unlike `even` /
   * `adaptive`, does NOT margin-preempt or rollover-preempt live pins (so
   * account-bound thinking blocks and prompt caches stay intact) and returns
   * null for new conversations so they follow `_select()`. */
  _selectStickySession(sessionId, exclude, model, advisorModel) {
    const bucket = this._weeklyBucketFor(model);
    const pinIdx = this.sessionTracker.pinnedAccount(sessionId, bucket);
    const candidates = [];
    if (pinIdx != null) candidates.push(pinIdx);
    for (const idx of this.sessionTracker.pinnedAccounts(sessionId)) {
      if (!candidates.includes(idx)) candidates.push(idx);
    }
    for (const idx of candidates) {
      const pinned = this.accounts[idx];
      if (!pinned) continue;
      if (!this._isAvailable(pinned, model, advisorModel) || exclude?.has(idx)) continue;
      const betterExists = this.accounts.some(a =>
        this._isAvailable(a, model, advisorModel) && !exclude?.has(a.index) && (a.priority || 0) < (pinned.priority || 0));
      if (betterExists) continue;
      return pinned;
    }
    return null;
  }

  /** Where a new session goes, per the configured distribution mode. Adaptive
   * scores the tier by remaining credit and congestion; even (the original)
   * spreads by active-session count. */
  _pickLeastLoaded(exclude = null, model = null, advisorModel = null) {
    if (this.distributionMode === 'adaptive') {
      const picked = this._pickAdaptive(exclude, model, advisorModel);
      // Adaptive can legitimately score every candidate at zero — the whole
      // tier is inside its reserve — and that is not a reason to refuse a
      // request. Fall through to the even walk, which still returns the least
      // loaded of them, and let the switch threshold be what actually takes an
      // account out of rotation.
      if (picked) return picked;
    }
    return this._pickLeastLoadedEven(exclude, model, advisorModel);
  }

  /** The quota window whose utilization adaptive scoring is using. Family
   * requests consume both their family window and the shared weekly window, so
   * the tighter one supplies utilization and burn reserve as
   * one unit. Dynamic scoped windows use the same `scoped:<family>` key that the
   * learner is fed from usage-probe observations. */
  _adaptiveWindow(account, model) {
    const requested = this._weeklyBucketFor(model);
    const q = account.quota;
    const windows = [];
    const add = (bucket, utilization, resetAt) => {
      if (Number.isFinite(utilization)) windows.push({ bucket, utilization, resetAt: resetAt ?? null });
    };

    add(requested, q[requested], q[`${requested}Reset`]);
    if (requested !== 'unified7d') {
      add('unified7d', q.unified7d, q.unified7dReset);
    } else {
      const scoped = this._scopedWeekly(account, model);
      if (scoped) add(`scoped:${modelFamily(model)}`, scoped.utilization, scoped.resetAt);
    }
    if (!windows.length) return { bucket: requested, utilization: null, resetAt: null };

    windows.sort((a, b) => {
      if (a.utilization !== b.utilization) return b.utilization - a.utilization;
      return (a.resetAt ?? Infinity) - (b.resetAt ?? Infinity);
    });
    return windows[0];
  }

  /**
   * Adaptive selection: among the highest-priority eligible accounts, pick the
   * best score from adaptive-distribution.js — least remaining weekly credit
   * (weighted by the authoritative subscription tier), tapered off as
   * the account nears its switch threshold, and discounted by how much work is
   * already on it.
   *
   * Priority is applied as a hard filter first, exactly as the other selection
   * paths apply it, so an operator's ordering still outranks every adaptive
   * consideration. Scoring only ever chooses WITHIN a tier.
   */
  /**
   * The load adaptive scoring sees on an account: its active sessions plus
   * the requests in flight on it. One definition, used both where the score
   * is computed and where the concurrency learner is taught (release,
   * pauseAccount), so the learned cap and the load compared against it are
   * in the same unit. It is a scoring input, not an admission bound: admit()
   * paces on the storm ramp, never on this.
   */
  _adaptiveLoad(account, now = Date.now()) {
    return this.sessionTracker.activeCountFor(account.index, now) + (account.inFlight || 0);
  }

  _pickAdaptive(exclude = null, model = null, advisorModel = null) {
    const now = Date.now();
    const bucket = this._weeklyBucketFor(model);

    // The SAME candidate set the even walk uses, so adaptive cannot quietly
    // bypass expiry routing: with it off this is every eligible account, and
    // with it on it is the top pressure band — which is where that feature
    // intends distribution to spread (see _topPressureBand). Adaptive then
    // decides WITHIN the admitted set, which is the layering the two want:
    // expiry picks which windows are urgent, adaptive picks which of those to
    // spend and how hard.
    const eligible = this._bandedCandidates(exclude, model, advisorModel);
    if (eligible.length === 0) return null;
    // Banding may still span priorities (it passes everything through when
    // expiry routing is off), so the tier filter stays: an operator's ordering
    // outranks every adaptive consideration.
    const topPriority = Math.min(...eligible.map(a => a.priority || 0));
    const ranked = eligible.filter(a => (a.priority || 0) === topPriority);
    if (ranked.length === 1) return ranked[0];
    // The same floor the even walk applies ahead of its load terms (see
    // _belowBandFloor): under balanced routing, final-window accounts lead (-1);
    // under expiry routing, nearly-spent accounts wait behind (> 0). Candidate
    // tiers: finals first, then within margin / above floor, then all.
    const spent = this._belowBandFloor(ranked, model, now);
    const finals = ranked.filter((_, i) => spent[i] < 0);
    const aboveFloor = ranked.filter((_, i) => spent[i] <= 0);
    const tier = finals.length ? finals : aboveFloor.length ? aboveFloor : ranked;
    if (tier.length === 1) return tier[0];

    // The OAuth profile already names the subscription tier. Reuse the same
    // 1x/5x/20x mapping as quota summary instead of estimating plan size from
    // token deltas. If any candidate has an unknown/future tier, keep the whole
    // comparison in fractions rather than mixing unlike units.
    const windows = tier.map(a => this._adaptiveWindow(a, model));
    const planWeights = tier.map(a => quotaTier(a).weight);
    const usePlanWeights = planWeights.every(weight => weight != null && weight > 0);

    // Per-account, not hoisted above the tier: an account with its own
    // switchThreshold (issue #409) tapers toward ITS OWN wall, not the fleet's.
    const candidates = tier.map((account, i) => ({
      account,
      index: account.index,
      utilization: windows[i].utilization,
      threshold: this.thresholdFor(bucket, account),
      capacity: usePlanWeights ? planWeights[i] : null,
      reserve: this.burnRateLearner.reserve(account.index, windows[i].bucket),
      load: this._adaptiveLoad(account, now),
      concCap: this.concurrencyLearner.cap(account.index),
    }));
    const maxRemaining = Math.max(...candidates.map(c => {
      const u = Number.isFinite(c.utilization) ? c.utilization : 0;
      const head = Math.max(0, c.threshold - u);
      return c.capacity != null ? c.capacity * head : head;
    }));

    let best = null;
    let bestScore = -Infinity;
    let bestReset = Infinity;
    for (const c of candidates) {
      const { score } = scoreCandidate({ ...c, maxRemaining });
      // Soonest weekly reset breaks a tie, matching the rest of selection: on
      // an idle fleet every candidate scores identically, and without this the
      // winner would be array order.
      const reset = this._governingWeeklyReset(c.account, model) || -Infinity;
      if (score > bestScore || (score === bestScore && reset < bestReset)) {
        best = c.account;
        bestScore = score;
        bestReset = reset;
      }
    }
    return bestScore > 0 ? best : null;
  }

  /** Best-available biased toward the fewest active sessions, so new sessions
   * spread across equal-priority accounts instead of funnelling onto one. Order:
   * priority → [top pressure band, when expiry routing is on] → held-off guard
   * (under balanced: final-window (-1) → within balance margin (0) → held off (1);
   * under expiry: above floor (0) → below floor (1)) → fewest active sessions
   * → fewest in-flight → highest expiry pressure (inert when expiry routing is
   * off) → soonest weekly reset (the existing tiebreak). */
  _pickLeastLoadedEven(exclude = null, model = null, advisorModel = null) {
    const now = Date.now();
    const candidates = this._bandedCandidates(exclude, model, advisorModel);
    // One clock for every candidate: pressure rises continuously as a window
    // nears its reset, so scoring two accounts at different instants decides an
    // exact tie on the microseconds between two Date.now() reads.
    const pressures = this._rankedPressures(candidates, model, now);
    // Ahead of the load terms, because it is the one thing load must not
    // override: an account the tree knows is nearly spent (see _belowBandFloor).
    const spent = this._belowBandFloor(candidates, model, now);
    let best = null;
    let bestPriority = Infinity;
    let bestSpent = Infinity;
    let bestSessions = Infinity;
    let bestInFlight = Infinity;
    let bestPressure = Infinity;
    let bestReset = Infinity;
    candidates.forEach((account, i) => {
      const priority = account.priority || 0;
      const heldOff = spent[i];
      const sessions = this.sessionTracker.activeCountFor(account.index, now);
      const inFlight = account.inFlight || 0;
      const pressure = pressures[i];
      const reset = this._rankedReset(account, model);
      const samePriority = priority === bestPriority;
      const sameSpend = samePriority && heldOff === bestSpent;
      if (priority < bestPriority
        || (samePriority && heldOff < bestSpent)
        || (sameSpend && sessions < bestSessions)
        || (sameSpend && sessions === bestSessions && inFlight < bestInFlight)
        || (sameSpend && sessions === bestSessions && inFlight === bestInFlight && pressure < bestPressure)
        || (sameSpend && sessions === bestSessions && inFlight === bestInFlight && pressure === bestPressure && reset < bestReset)) {
        best = account;
        bestPriority = priority;
        bestSpent = heldOff;
        bestSessions = sessions;
        bestInFlight = inFlight;
        bestPressure = pressure;
        bestReset = reset;
      }
    });
    return best;
  }

  /** Record that a session's request was served by an account (always on, even
   * when distribution is off — the readout is passive). This is what pins a
   * session for future affinity, for the weekly bucket this request spent.
   *
   * The executor's bucket only. An advisor sub-inference runs on the SAME
   * account and spends its family's quota there too, but selection degrades to
   * executor-only when no account is eligible for both models, and upstream
   * then drops the advisor call — so the account may or may not have served
   * that family, and only selection knows which. Claiming it here on a request
   * that was degraded would pin a family to an account that never served it,
   * quite possibly one that cannot. Unclaimed means the session routes that
   * family afresh next request, which is what it did before it had a pin. */
  recordSession(sessionId, accountIndex, model = null) {
    if (!sessionId) return;
    const bucket = this._weeklyBucketFor(model);
    // The pin alone: this runs before the destination's token is refreshed and
    // long before the upstream fetch, so it names where the request is being
    // SENT, and being sent somewhere is not arriving there. The observation is
    // taken where the evidence is, at the start of the NEXT request from
    // wherever this one left the pin (see _restOn).
    this.sessionTracker.touch(sessionId, accountIndex, bucket);
    // Except the FIRST one, which discards nothing: otherwise a session's
    // opening window is first-sighted a request late (see _firstSightOn).
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    this._firstSightOn(this.sessionTracker.refsFor(sessionId, bucket, true),
      this.accounts[accountIndex]);
  }

  /** Mark a session request as in flight / finished. Paired around the whole
   * client request (including retries) so a long streaming completion keeps the
   * session counted as active for its full duration. */
  beginSession(sessionId, metadata = null) {
    if (sessionId) this.sessionTracker.beginRequest(sessionId, undefined, metadata);
  }

  /**
   * `usable`: true if the client got an answer it can act on, false if it got
   * nothing, null if it walked away (which is neither). Defaults to null so an
   * existing caller records no outcome.
   *
   * Recorded BEFORE endRequest: while the request is still in flight the
   * session cannot be swept, so the outcome always lands on the record that
   * produced it.
   */
  endSession(sessionId, usable = null) {
    if (!sessionId) return;
    if (usable !== null) this.sessionTracker.recordOutcome(sessionId, usable);
    this.sessionTracker.endRequest(sessionId);
  }

  /**
   * Record a client request's outcome WITHOUT closing an in-flight hold — for
   * the exits that answer or refuse before beginSession ever opened one.
   */
  recordOutcome(sessionId, usable) {
    if (!sessionId || usable === null) return;
    this.sessionTracker.recordOutcome(sessionId, usable);
  }

  /**
   * The same, for an exit that can name only the client session — every live
   * conversation of it takes the outcome (see SessionTracker).
   *
   * @param {string|null} sessionId
   * @param {boolean|null} usable
   */
  recordOutcomeForSession(sessionId, usable) {
    if (!sessionId || usable === null) return;
    this.sessionTracker.recordOutcomeForSession(sessionId, usable);
  }

  /**
   * Per-account diagnostics for adaptive distribution: the profile plan tier,
   * relative score weight, and actual next target.
   *
   * This exists to make the mode auditable. Adaptive routing is the one mode
   * whose decision is not readable off the account list — "3 sessions here, 1
   * there" is the same picture whether that split is what the rule intended or
   * the opposite of it. The normalized weight explains the score without
   * pretending the deterministic maximum-score picker is probabilistic; `next`
   * names the account the picker will actually choose.
   *
   * Returns an empty array outside adaptive mode — the numbers are still being
   * learned, but nothing is routing on them, and presenting them as if they
   * governed anything would misreport what the proxy is doing.
   *
   * A subscription competes only with subscriptions of its own provider (see
   * _excludeOtherProviders), so there is one draw per provider present in the
   * fleet: with no `provider` given, every account is reported against the
   * draw its own provider runs, and a Codex account is shown competing with
   * the other Codex accounts rather than as a permanent bystander to the
   * Anthropic one. Naming a provider reports the whole fleet against that
   * provider's draw alone.
   */
  adaptiveStats(model = null, provider = null) {
    if (this.distributionMode !== 'adaptive') return [];
    if (provider != null) return this._adaptiveStatsFor(model, provider, this.accounts);
    const rows = [];
    for (const p of new Set(this.accounts.map(a => providerOf(a)))) {
      rows.push(...this._adaptiveStatsFor(model, p, this.accounts.filter(a => providerOf(a) === p)));
    }
    return rows;
  }

  /**
   * adaptiveStats for a status read, which the TUI takes once a second: the
   * last pass is reused for ADAPTIVE_STATS_CACHE_MS. Only time invalidates it —
   * a change inside the window shows up on the next tick, which is also the
   * first tick that could have shown it.
   */
  _adaptiveStatsCached(now = Date.now()) {
    if (this.distributionMode !== 'adaptive') return [];
    const cached = this._adaptiveStatsCache;
    if (cached && now >= cached.at && now - cached.at < ADAPTIVE_STATS_CACHE_MS) return cached.rows;
    const rows = this.adaptiveStats();
    this._adaptiveStatsCache = { at: now, rows };
    return rows;
  }

  /** One provider's draw: the rows for `reported`, scored against the
   * candidates that provider's requests may choose from. */
  _adaptiveStatsFor(model, provider, reported) {
    const now = Date.now();
    const bucket = this._weeklyBucketFor(model);

    const excluded = this._excludeOtherProviders(null, provider);
    const eligible = this._bandedCandidates(excluded, model);
    const topPriority = eligible.length ? Math.min(...eligible.map(a => a.priority || 0)) : 0;
    // Only the accounts actually competing get a weight: an ineligible or
    // outranked account's weight is not "small", it is not in the draw at all.
    const inTier = new Set(eligible.filter(a => (a.priority || 0) === topPriority).map(a => a.index));

    const windows = new Map(reported.map(a => [a.index, this._adaptiveWindow(a, model)]));
    const planWeights = new Map(reported.map(a => [a.index, quotaTier(a).weight]));
    const usePlanWeights = [...inTier].every(i => {
      const weight = planWeights.get(i) ?? quotaTier(this.accounts[i]).weight;
      return weight != null && weight > 0;
    });

    const rows = reported.map(a => {
      const window = windows.get(a.index);
      const utilization = window.utilization;
      const u = Number.isFinite(utilization) ? utilization : 0;
      // Per-account: an account with its own switchThreshold (#409) reports
      // headroom against ITS OWN wall, not the fleet's.
      const threshold = this.thresholdFor(bucket, a);
      const head = Math.max(0, threshold - u);
      const planWeight = planWeights.get(a.index);
      return {
        index: a.index,
        name: a.name,
        // Requested family and the actual quota window supplying the adaptive
        // score. They differ when a family request is constrained by shared
        // weekly quota.
        bucket,
        window: window.bucket,
        competing: inTier.has(a.index),
        sessions: this.sessionTracker.activeCountFor(a.index, now),
        inFlight: a.inFlight || 0,
        utilization: Number.isFinite(utilization) ? utilization : null,
        // Distance to the operator's own switch threshold for this bucket, not
        // to 100%: the threshold is where the account leaves rotation, so it is
        // the only headroom that affects a routing decision.
        headroom: head,
        threshold,
        // Authoritative relative subscription capacity from the OAuth profile.
        // Unknown future tiers stay null and make the tier fall back to plain
        // utilization fractions rather than a guessed multiplier.
        planWeight: planWeight ?? null,
        reserve: this.burnRateLearner.reserve(a.index, window.bucket),
        concCap: this.concurrencyLearner.cap(a.index),
        _remaining: (usePlanWeights && planWeight != null ? planWeight : 1) * head,
      };
    });

    const maxRemaining = Math.max(0, ...rows.filter(r => r.competing).map(r => r._remaining));
    let total = 0;
    for (const r of rows) {
      if (!r.competing) { r.score = 0; continue; }
      const { score } = scoreCandidate({
        utilization: r.utilization,
        threshold: r.threshold,
        capacity: usePlanWeights ? r.planWeight : null,
        reserve: r.reserve,
        load: r.sessions + r.inFlight,
        concCap: r.concCap,
        maxRemaining,
      });
      r.score = score;
      total += score;
    }
    const next = this._pickLeastLoaded(excluded, model);
    for (const r of rows) {
      // A normalized score weight explains the relative inputs but is not a
      // routing probability: the picker deterministically takes the maximum.
      r.weight = total > 0 ? r.score / total : null;
      r.next = r.competing && next?.index === r.index;
      delete r._remaining;
    }
    return rows;
  }

  /** { known, active, perAccount } session counts for status/TUI. */
  sessionStats() {
    return { ...this.sessionTracker.stats(), mode: this.distributionMode, draining: this.drainingCount() };
  }

  /**
   * Like getActiveAccount, but if the selected account's OAuth token has ALREADY
   * expired it blocks on a refresh before returning — so a caller that injects
   * the token immediately (the MITM relay) never sends a dead token and eats a
   * 401. A token that is merely expiring soon (still valid) is left to the
   * caller's opportunistic background refresh; only a hard-expired one blocks.
   */
  async getActiveAccountFresh(exclude = null, model = null, advisorModel = null, sessionId = null) {
    const account = this.getActiveAccount(exclude, model, advisorModel, sessionId);
    if (account && account.type === 'oauth' && account.refreshToken
        && isTokenExpired(account.expiresAt)) {
      await this.ensureTokenFresh(account.index); // coalesces with any in-flight refresh
    }
    return account;
  }

  /**
   * Read-only: the index of the account a request for `model` would be served by
   * right now — the same decision getActiveAccount makes (manual pin → the global
   * current account if it can serve the model AND nothing preempts it →
   * best-available), but WITHOUT mutating currentIndex and without the
   * exhausted-fleet probe fallback. Returns null when nothing can serve `model`
   * at the moment. The TUI uses this to mark the single account each secondary
   * bucket (Fable/Sonnet) currently routes to — the F7/S7 analogue of the ► that
   * marks the default route's current account. A session pin resolves ahead of
   * the walk this mirrors, so a distributed session can be routed elsewhere.
   * It decides nothing: no reading is taken and no cursor moves.
   */
  previewRouteIndex(model, provider = DEFAULT_PROVIDER) {
    const excluded = this._excludeOtherProviders(null, provider);
    const allowed = account => account && !excluded?.has(account.index);
    const pinned = this._pinnedAccountForModel(model);
    if (allowed(pinned) && this._isAvailable(pinned, model)) return pinned.index;
    const currentIndex = this._currentIndexForProvider(provider);
    const current = this.accounts[currentIndex];
    if (current && this._isAvailable(current, model)) {
      // Mirror getActiveAccount's priority preemption: a strictly higher-priority
      // available account wins over a healthy current one; same tier stays put.
      const better = this.accounts.some(a =>
        allowed(a) && this._isAvailable(a, model) && (a.priority || 0) < (current.priority || 0));
      const rolled = this.routingStrategy === 'expiry' && this.expiryRouting.enabled && this.expiryRouting.preempt
        && this._currentRolledOver(current, model);
      // Mirror _select's margin preemption (balanced routing): rotate away from
      // current when an available candidate has lower weekly utilization W by at
      // least weeklyBalanceMargin. Without this, the preview marker points at the
      // current account while routing rotates off it on the next selection.
      // previewRouteIndex is read-only: no cursor moves, no observations written,
      // no ramp started, and no counters incremented ({ count: false }) — otherwise
      // marginMove would measure the TUI's poll/refresh rate rather than routing decisions.
      const marginWinner = (!better && !rolled && this.routingStrategy === 'balanced')
        ? this._marginPreemptedBy(current, model, null, excluded, null, { count: false })
        : null;
      if (!better && !rolled && !marginWinner) return current.index;
      if (marginWinner) return marginWinner.index;
    }
    // Mirror _select's diversion cursor, so the preview names the account a
    // diverted family will actually land on rather than the one a fresh walk
    // would pick.
    if (currentIndex === this.currentIndex && this._currentBarredOnlyFor(model)) {
      const diverted = this._divertedFor(model);
      if (allowed(diverted)) return diverted.index;
    }
    const best = this._pickBestAvailable(excluded, model, null, current);
    return best ? best.index : null;
  }

  /** One provider's current account index, as `currentAccounts` names it in
   * status; null when nothing can serve that provider. Moves nothing. */
  currentIndexFor(/** @type {string} */ provider) {
    return this._currentIndexForProvider(provider);
  }

  /** The cursor owned by one provider, falling back to the account that its
   * next request would start from before that provider has seen traffic. */
  _currentIndexForProvider(provider) {
    const excluded = this._excludeOtherProviders(null, provider);
    const allowed = index => index != null && this.accounts[index] && !excluded?.has(index);
    const own = this.providerCursors.get(provider);
    if (allowed(own)) return own;
    if (allowed(this.currentIndex)) return this.currentIndex;
    return this._pickBestAvailable(excluded, null)?.index ?? null;
  }

  _isProbeable(account) {
    if (!account) return false;
    // Never probe an account the operator has taken out of rotation or one
    // whose token is broken — those are hard states, not stale guesses.
    if (account.disabled) return false;
    if (account.status === 'error' || account.status === 'exhausted') return false;
    // A live entitlement cooldown is evidence, not a stale quota estimate. Do
    // not let the all-unavailable probe path defeat it immediately.
    if (this._entitlementDenied(account)) return false;
    // A 429 hold is respected verbatim at first, but a hold is a snapshot: the
    // 429 that armed it may itself have been transient (e.g. the retry burst
    // after a network flap), and while it lasts NOTHING revalidates it — so a
    // stale hold pins the fleet in synthetic 429s for up to an hour and only a
    // restart (which wipes the in-memory hold) recovers. After the floor, let
    // the account be probed: the probe's real response either clears the hold
    // (any non-429 → clearRateLimited) or re-arms it with a fresh retry-after.
    if (account.status === 'throttled' && account.rateLimitedUntil
        && Date.now() < account.rateLimitedUntil) {
      return Date.now() >= (account.throttledAt || 0) + this.throttleProbeFloorMs;
    }
    return true;
  }

  /** Highest utilization across the quota dimensions that govern `model` (0-1),
   * used to pick the least-exhausted probe target. Mirrors _isNearQuota: the
   * shared 5-hour bucket plus the weekly value that gates the model, which is
   * the higher of its family bucket and the shared weekly one. With no model it
   * falls back to the shared weekly. */
  _maxUtilization(account, model = null) {
    const q = account.quota;
    let max = 0;
    if (q.unified5h != null) max = Math.max(max, q.unified5h);
    const weeklyVal = this._governingWeekly(account, model);
    if (weeklyVal != null) max = Math.max(max, weeklyVal);
    if (q.tokensLimit != null && q.tokensRemaining != null) {
      max = Math.max(max, 1 - q.tokensRemaining / q.tokensLimit);
    }
    if (q.requestsLimit != null && q.requestsRemaining != null) {
      max = Math.max(max, 1 - q.requestsRemaining / q.requestsLimit);
    }
    return max;
  }

  /**
   * Weekly utilization (0-1) that gates `model` on this account: the higher of
   * the bucket that governs the model (unified7dFable for Fable,
   * unified7dSonnet for Sonnet, unified7d otherwise) and the shared unified7d,
   * since family spend meters into both. Null when neither reports — see
   * `gatingUtilization` for why that stays null rather than becoming 0.
   *
   * WHY THIS IS NOT `_governingWindow(...).utilization`.
   *
   * The two answer different questions and must be allowed to differ.
   *
   * This one is the GATE: can the account serve this family at all. Family spend
   * meters into the family bucket AND the shared weekly, so the answer is the
   * higher of the two (#175) — otherwise an account at `unified7d` 1.00 with
   * `unified7dFable` 0.20 keeps serving Fable and pushes the shared bucket
   * further past its cap on every request.
   *
   * `_governingWindow` is the RATIO's input: headroom per second until that same
   * window resets. There the value and the clock must come from ONE bucket, as
   * its own comment on `_governingWeeklyReset` insists — pairing one bucket's
   * headroom with another's clock prices the account on quota it will lose
   * before it can spend it.
   *
   * So collapsing them would either revert #175 or misprice the pressure. They
   * stay separate on purpose.
   */
  _governingWeekly(account, model) {
    const q = account.quota;
    const key = this._weeklyBucketFor(model);
    // A dedicated family bucket does not stand alone: family spend meters into
    // the shared weekly too, so gating on the family bucket alone is a one-way
    // ratchet once the shared weekly caps.
    if (key !== 'unified7d') return gatingUtilization(q, key);
    // No dedicated field, but upstream may report a weekly bucket scoped to this
    // family. Gate on the tighter of the two, so the family's own cap still binds.
    const scoped = this._scopedWeekly(account, model)?.utilization;
    const known = [q.unified7d, scoped].filter(v => v != null);
    return known.length ? Math.max(...known) : null;
  }

  /** The learned scoped weekly bucket governing `model`, or null. Keyed by the
   * family name the usage endpoint reports, which is what modelFamily derives. */
  _scopedWeekly(account, model) {
    const scoped = account.quota.scopedWeekly;
    if (!scoped || typeof scoped !== 'object') return null;
    const family = modelFamily(model);
    return family === 'other' ? null : (scoped[family] || null);
  }

  /** Reset timestamp (ms) of the weekly bucket that governs `model`, falling back
   * to the shared weekly reset. Used to spend the soonest-expiring quota first.
   *
   * THE RESET DOES NOT TAKE THE MAXIMUM the value above takes, so the two can
   * name different buckets. Both callers (`_pickBestAvailable`,
   * `_pickLeastLoaded`) use it as a ranking tiebreak among accounts that have
   * already passed `_isAvailable`, and nothing here divides a headroom by it.
   * Maxing it would be the error of pairing one bucket's level with another
   * bucket's clock; keeping it on the governing window preserves the existing
   * "spend the family quota that refreshes soonest" heuristic. */
  _governingWeeklyReset(account, model) {
    const q = account.quota;
    const key = this._weeklyBucketFor(model);
    return q[`${key}Reset`] || this._scopedWeekly(account, model)?.resetAt || q.unified7dReset || null;
  }

  /**
   * Compute model-INDEPENDENT weekly utilization scalar W for ALL accounts at once,
   * partitioned per provider.
   *
   * W is model-INDEPENDENT by construction: it takes no `model` argument and must
   * never consult one. The cycle-freedom proof depends on this (design D4 item 3):
   * if W varied across models within a decision, margin comparisons between
   * requests could cycle across model switches.
   *
   * Why per-provider (design "Open questions — RESOLVED" Q1): every W comparison
   * is already intra-provider (getActiveAccount borrows the cursor per provider;
   * _excludeOtherProviders strips foreign accounts), so partitioning costs
   * nothing. A fleet-wide median would let one provider's numbers manufacture a
   * cursor move in another's: e.g. an Anthropic fleet at {0.64, 0.43, 0.39, 0.11}
   * plus two cheap Codex accounts at {0.05, 0.08} gives a fleet median ~0.25,
   * which an unprobed Anthropic account inherits, becoming best; the cursor moves
   * onto it, it probes at 0.95, and the cursor moves straight back — two prompt-
   * cache storms manufactured by another provider's numbers.
   *
   * Why 0 / 'empty' is safe as the per-provider floor even though W=0 reads as
   * "completely unspent" and would normally be maximally attractive: if a group
   * has nothing resolved, every member gets the same constant, so all
   * within-group W differences are 0 and no margin move can fire. "Maximally
   * attractive" only bites against known values, which by construction do not
   * exist in that group.
   *
   * Algorithm, applied independently within each provider group:
   * Pass 1:
   *   - quota.unified7d != null -> { value: quota.unified7d, provenance: 'unified' }
   *   - else if any of unified7dFable / unified7dSonnet is non-null ->
   *       { value: max(those present), provenance: 'family-proxy' }
   *   - else unresolved.
   * Pass 2:
   *   - unresolved accounts in that group get { value: median(group pass-1 resolved), provenance: 'median' }.
   *   - if that group has NO pass-1 resolved accounts, every account gets { value: 0, provenance: 'empty' }.
   * Median convention: sort ascending; odd count -> middle element; even count -> mean of two middle elements.
   *
   * @returns {Array<{ value: number, provenance: 'unified' | 'family-proxy' | 'median' | 'empty' }>}
   */
  _computeAllW() {
    const results = new Array(this.accounts.length);
    const byProvider = new Map();

    for (let i = 0; i < this.accounts.length; i++) {
      const acc = this.accounts[i];
      const provider = providerOf(acc);
      let group = byProvider.get(provider);
      if (!group) {
        group = { unresolvedIndices: [], pass1Resolved: [] };
        byProvider.set(provider, group);
      }

      /** @type {Record<string, any>} */
      const q = acc.quota || {};
      if (q.unified7d != null) {
        const res = { value: q.unified7d, provenance: 'unified' };
        results[i] = res;
        group.pass1Resolved.push(res.value);
      } else {
        const familyVals = [];
        if (q.unified7dFable != null) familyVals.push(q.unified7dFable);
        if (q.unified7dSonnet != null) familyVals.push(q.unified7dSonnet);
        if (familyVals.length > 0) {
          const res = { value: Math.max(...familyVals), provenance: 'family-proxy' };
          results[i] = res;
          group.pass1Resolved.push(res.value);
        } else {
          results[i] = null;
          group.unresolvedIndices.push(i);
        }
      }
    }

    for (const group of byProvider.values()) {
      if (group.pass1Resolved.length > 0) {
        const sorted = [...group.pass1Resolved].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        const medianVal = (sorted.length % 2 === 1)
          ? sorted[mid]
          : (sorted[mid - 1] + sorted[mid]) / 2;

        for (const idx of group.unresolvedIndices) {
          results[idx] = { value: medianVal, provenance: 'median' };
        }
      } else {
        for (const idx of group.unresolvedIndices) {
          results[idx] = { value: 0, provenance: 'empty' };
        }
      }
    }

    return results;
  }

  /** True when the family-specific weekly bucket that governs `model` is spent.
   * Unlike _isNearQuota this ignores the shared 5h/weekly caps. Two call sites:
   * the probe filter in _selectProbe, which skips an account for a probe of a
   * model it definitely can't serve, and the advisor arm of _isAvailable, which
   * asks whether the account can serve the advisor's family as well as the
   * executor's. Returns false for families without a dedicated bucket (they
   * share unified7d, already covered by _isNearQuota).
   *
   * FAMILY-ONLY ON PURPOSE, and it does NOT take the maximum `_governingWeekly`
   * takes. The two answer different questions: this one asks "can this account
   * serve this family at all", the gate asks "is this account near any cap that
   * binds this request". Both call sites want the narrow one. The probe filter
   * wants it because folding the shared bucket in here would skip accounts for
   * probes they could still have served, and a probe is how a stale cached
   * utilization gets corrected, so it would harden the state it exists to
   * escape. The advisor arm wants it because _isNearQuota has already applied
   * the maximum to the executor's model a few lines above, so an account over
   * its shared weekly is refused there and never reaches this line: the shared
   * bucket governs the advisor decision by composition rather than by being
   * folded in twice. A reader seeing two similar helpers diverge may wonder
   * whether one was missed: it was not. */
  _modelWeeklyExhausted(account, model) {
    const q = account.quota;
    const key = this._weeklyBucketFor(model);
    if (key === 'unified7d') return false;
    return q[key] != null && q[key] >= this.thresholdFor(key, account);
  }

  /**
   * Pick an account to send a single revalidation probe upstream when every
   * account reads as over the switch threshold. Throttled to one probe per
   * probeIntervalMs so a genuinely-exhausted fleet isn't hammered — between
   * probes this returns null and the caller falls back to the synthetic 429.
   * The chosen account is the least-utilized probeable one (most likely to have
   * stale headroom), so the refreshed quota corrects the cache fastest.
   */
  _selectProbe(exclude = null, model = null) {
    const now = Date.now();
    if (now < this._nextProbeAt) return null;

    let best = null;
    let bestPriority = Infinity;
    let bestUsage = Infinity;
    for (const account of this.accounts) {
      if (exclude?.has(account.index)) continue;
      if (!this._isProbeable(account)) continue;
      // A family-exhausted account can't serve that family even as a probe — it
      // would just 429 again — so skip it (Fable/Sonnet) and let the caller emit
      // the synthetic 429 when no other account is available.
      if (model && this._modelWeeklyExhausted(account, model)) continue;
      // A cap is the operator's own decision, not a reading that a live request
      // might refresh, so the exhausted-fleet probe does not get to override it.
      // Checked here rather than in _isProbeable because a cap is model-scoped.
      if (this.capExceeded(account, model)) continue;
      // Same for routing/ownership: a probe for a routed or owned model must not
      // land on an ineligible account (it would just reject the unknown model id).
      if (model && !this._routeAllows(account, model)) continue;
      if (model && this._modelUnavailable(account, model)) continue;
      const priority = account.priority || 0;
      const usage = this._maxUtilization(account, model);
      if (priority < bestPriority ||
          (priority === bestPriority && usage < bestUsage)) {
        bestPriority = priority;
        bestUsage = usage;
        best = account;
      }
    }
    if (!best) return null;

    this._nextProbeAt = now + this.probeIntervalMs;
    this._setCurrent(best);
    this._beginRamp(best);
    if (best.status === 'throttled') {
      console.log(`[TeamClaude] All accounts unavailable — revalidating throttled "${best.name}" with a live request`);
    } else {
      console.log(`[TeamClaude] All accounts over threshold — probing "${best.name}" to refresh quota`);
    }
    return best;
  }

  _isAvailable(account, model = null, advisorModel = null) {
    return this.unavailableReason(account, model, advisorModel) === null;
  }

  /**
   * Why `account` cannot serve `model` right now, or null when it can. Naming the
   * reason is what lets status output tell a LOCAL threshold decision apart from
   * an UPSTREAM rejection — the two used to be indistinguishable, so an operator
   * seeing `unifiedStatus: allowed` next to a refusing account had no way to know
   * the refusal was the proxy's own doing (issue #166).
   *
   * Returns one of: 'disabled', 'throttled', 'error', 'exhausted',
   * 'upstream-rejected', 'plan-less', 'quota', 'route', 'advisor-quota',
   * 'advisor-route'.
   */
  unavailableReason(account, model = null, advisorModel = null) {
    if (!account) return 'error';

    // Manually disabled accounts are skipped entirely until re-enabled.
    if (account.disabled) return 'disabled';

    // An operator budget cap. Checked here, above every transient state, because
    // it is a decision rather than an estimate — and unlike the switch threshold
    // nothing overrides it: _selectProbe skips a capped account too, so an
    // account at its cap receives no requests at all.
    const cap = this.capExceeded(account, model);
    if (cap === 'dailySpend') return 'spend-capped';
    if (cap === 'dailySpendUnknown') return 'spend-unknown';
    if (cap) return 'capped';

    // A structured organization-policy 403 means this account cannot serve OAuth
    // requests right now. Skip it across requests until the short cooldown ends.
    //
    // A reason string, not `false`: this function's contract is "a reason, or
    // null when it can serve", and getStatus surfaces the value verbatim. `false`
    // read as available against that contract and, being falsy, made
    // unavailableLine drop the row — so the one state added to make a refusal
    // explainable was the only one that printed no explanation (#258).
    if (this._entitlementDenied(account)) return 'entitlement';

    // Check rate limit expiry
    if (account.status === 'throttled' && account.rateLimitedUntil) {
      if (Date.now() < account.rateLimitedUntil) return 'throttled';
      account.status = 'active';
      account.rateLimitedUntil = null;
      account.throttledAt = null;
      console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" rate limit expired, marking active`);
    }

    if (account.status === 'exhausted') return 'exhausted';
    if (account.status === 'error') return 'error';

    // A lapsed subscription keeps its OAuth grant, so the account authenticates
    // and reports status=active while returning no quota at all. _isNearQuota
    // below only gates on buckets that ARE reported, so such an account was
    // never gated and stayed selectable indefinitely — every request routed to
    // it burns a round trip and a failover.
    if (this._isPlanLess(account)) return 'plan-less';
    // Model-scoped: _isNearQuota checks the shared 5h bucket plus only the weekly
    // bucket that governs this model, so a spent Fable/Sonnet bucket bars just
    // that family — the account still serves every other model normally. It also
    // expires stale windows, so run it before reading unifiedStatus below.
    if (this._isNearQuota(account, model)) return 'quota';

    // Upstream's own verdict. `rejected` means a shared bucket is spent, so the
    // next request would 429 whatever the local counters say — believing it
    // rotates one request earlier instead of spending a rejection to learn the
    // same thing. Only while fresh (see _clearExpiredQuotas), and only for the
    // shared buckets it describes: a family bucket has its own signal.
    if (account.quota.unifiedStatus === 'rejected') return 'upstream-rejected';

    // Route/ownership restriction: a configured route can pin a model pattern to
    // an exclusive set of accounts; failing that, a per-account `models` claim
    // restricts an owned model to its owners. Either way an account not eligible
    // for this model is skipped so the request never lands somewhere it can't run.
    if (model && !this._routeAllows(account, model)) return 'route';
    if (model && this._modelUnavailable(account, model)) return 'model-unavailable';

    // An advisor request additionally needs the account to serve the ADVISOR's
    // model: its family bucket must have headroom (the shared buckets were
    // already checked above for the executor) and any route/ownership rule for
    // it must allow this account.
    if (advisorModel) {
      if (this._familyCapExceeded(account, advisorModel)) return 'advisor-capped';
      if (this._modelWeeklyExhausted(account, advisorModel)) return 'advisor-quota';
      if (!this._routeAllows(account, advisorModel)) return 'advisor-route';
      if (this._modelUnavailable(account, advisorModel)) return 'advisor-model-unavailable';
    }

    return null;
  }

  /**
   * The available account that would preempt `account` under the priority rule,
   * or null. A strictly lower priority value wins; within the same tier we stay
   * put, so the common case (every account at the default priority 0) never
   * thrashes. Shared by _select, which enforces it, and eligibility(), which
   * reports it — one predicate so the answer cannot drift from the behaviour.
   */
  _preemptedBy(account, model = null, advisorModel = null, exclude = null) {
    return this.accounts.find(a => this._isAvailable(a, model, advisorModel)
      && !exclude?.has(a.index)
      && (a.priority || 0) < (account.priority || 0)) || null;
  }

  /**
   * The available account that would preempt `current` under the balanced
   * margin rule, or null. Active only when routingStrategy is 'balanced'.
   *
   * Moves the cursor to the best available candidate when that candidate's
   * weekly utilization W is lower than current's by at least weeklyBalanceMargin,
   * subject to priority bounds and two spill guards (target 5h < 0.90, not paused).
   * Priority preemption is checked before this in _select because operator
   * priority is explicit intent that beats the margin.
   *
   * Cycle-freedom proof (adapted from balanced/src/account-manager.js:443-447):
   * In any cycle the total priority change is zero. Preemption edges strictly
   * decrease priority; margin edges never increase it. Therefore every edge
   * in a cycle must be a same-priority margin move. Each such move descends W
   * by at least the margin, so the cycle's total W change is strictly negative
   * — a contradiction. Hence no cycle.
   *
   * A final window causes a bounded number of cursor moves (entry; possibly
   * out at the current's 5h switch threshold and back at its 5h reset; none at
   * the weekly reset thanks to FIX 2), and they are not cycles because each is
   * driven by a monotone signal (time, 5h rising) or by availability.
   *
   * Seat moves strictly improve the (finalKey, seatKey) lexicographic key, so
   * they can't cycle.
   *
   * Preconditions for the proof to hold (design D4 [R1]):
   * 1. weeklyBalanceMargin >= 0.02 > 0 strictly (clamps prevent 0, which would
   *    admit A->B->A flapping).
   * 2. W is frozen within a decision: computed once via _computeAllW() and threaded
   *    via `allW` rather than recomputed per comparison.
   * 3. W is model-independent (provider-partitioned weekly metric, not model-dependent).
   * 4. Priority terms stay `<` for preemption and `<=` for margin moves — an account
   *    with strictly lower priority (higher numerical value) is never taken on the margin.
   * 5. _switchOnSessionReset is disabled under balanced (T3), preventing out-of-band
   *    re-ranking moves on equal W or small W differences that would violate the descent.
   */
  _marginPreemptedBy(current, model = null, advisorModel = null, exclude = null, allW = null, { count = true } = {}) {
    if (!current || this.routingStrategy !== 'balanced') return null;

    const best = this._pickBestAvailable(exclude, model, advisorModel, current);
    if (!best || best.index === current.index) {
      if (count) this.marginMove.self_best++;
      return null;
    }

    if ((best.priority || 0) > (current.priority || 0)) return null;

    const W = allW || this._computeAllW();
    const curW = W[current.index];
    const now = Date.now();
    if (this.finalWindowHours > 0
      && (curW?.provenance === 'median' || curW?.provenance === 'empty')
      && current.weeklyClearedAt != null
      && now - current.weeklyClearedAt < RESET_HOLD_MS) {
      if (count) this.marginMove.held_imputed++;
      return null;
    }

    const finalMove = this._inFinalWindow(best, { current, now });
    const seatMove = Boolean(this._isSeatFirst(best, now)
      && !this._isSeatFirst(current, now));
    if (!finalMove && !seatMove) {
      const wCurrent = curW?.value ?? 0;
      const wBest = W[best.index]?.value ?? 0;
      if (wCurrent - wBest < this.weeklyBalanceMargin - MARGIN_FLOAT_EPSILON) {
        if (count) this.marginMove.below_margin++;
        return null;
      }
    }

    const unified5hOk = best.quota?.unified5h == null || best.quota.unified5h < MARGIN_5H_GUARD;
    if (!unified5hOk) {
      if (count) this.marginMove.blocked_5h++;
      return null;
    }

    const notPaused = !best.pausedUntil || Date.now() >= best.pausedUntil;
    if (!notPaused) {
      if (count) this.marginMove.blocked_paused++;
      return null;
    }

    if (count) {
      if (finalMove) this.marginMove.final_window++;
      else if (seatMove) this.marginMove.seat_first++;
      else this.marginMove.done++;
    }
    return best;
  }

  /**
   * Whether a request right now would actually route to an account, with a short
   * reason when it would not. A caller that records a manual choice (the control
   * plane's switch endpoint) needs to report whether that choice will take
   * effect, not merely that it was stored: selection drops the choice on the very
   * next request both when the account cannot serve traffic and when another
   * available account outranks it on priority. Both are asked here through the
   * same helpers _select uses, so the flag cannot promise more than the selector
   * delivers.
   * @returns {{eligible: boolean, reason?: string}}
   */
  eligibility(accountIndex) {
    const account = this.accounts[accountIndex];
    if (!account) return { eligible: false, reason: 'no such account' };
    // _isAvailable also clears an expired throttle, so the specific reasons below
    // are only consulted once it has actually said no.
    if (!this._isAvailable(account)) {
      if (account.disabled) return { eligible: false, reason: 'disabled' };
      if (account.status === 'error') return { eligible: false, reason: 'in an error state and needs a re-login' };
      if (account.status === 'exhausted') return { eligible: false, reason: 'out of quota' };
      if (account.status === 'throttled') return { eligible: false, reason: 'rate-limited' };
      return { eligible: false, reason: 'at or above the switch threshold' };
    }
    // Healthy, but a higher-priority account preempts it on the next selection.
    // Phrased to read correctly after "<name> is ..." in the caller's message.
    const preemptor = this._preemptedBy(account);
    if (preemptor) {
      return { eligible: false, reason: `outranked by higher-priority account "${preemptor.name}"` };
    }
    // Under balanced routing, an account outranked on weekly balance by >= weeklyBalanceMargin
    // is rotated off by selection on the very next request (see _marginPreemptedBy).
    // Phrased to read correctly after "<name> is ...", e.g. "outranked on weekly balance by ...".
    // Pass { count: false } so this read-only query does not mutate marginMove counters.
    // Partition by provider: exclude accounts belonging to other providers so that W is
    // never compared cross-provider (design Q1).
    const providerExclude = this._excludeOtherProviders(null, providerOf(account));
    const marginPreemptor = this._marginPreemptedBy(account, null, null, providerExclude, null, { count: false });
    if (marginPreemptor) {
      const isFinal = this._inFinalWindow(marginPreemptor, { current: account });
      const reason = isFinal
        ? `outranked by final-window account "${marginPreemptor.name}"`
        : `outranked on weekly balance by "${marginPreemptor.name}"`;
      return { eligible: false, reason };
    }
    return { eligible: true };
  }

  /** Session-distribution toggle (issue #109), applied live on config reload.
   *
   *  Turning it OFF drains rather than cuts. A hard flip moves every distributed
   *  session to the current account on its very next request: each one loses the
   *  prompt cache it built on its old account, and they all arrive at one account
   *  together. So the sessions that exist at the flip are snapshotted and keep
   *  their accounts, while new sessions route by plain rotation — affinity winds
   *  down as those sessions finish. Pass { drain: false } for an immediate cut.
   *
   *  Turning it ON cancels any drain in progress. */
  setDistributeSessions(enabled, { drain = true } = {}) {
    const mode = distributionMode(enabled);
    if (mode !== 'off') {
      // Includes switching BETWEEN 'even' and 'adaptive'. Neither drains: both
      // keep a session pinned to its account, so only the choice made for the
      // NEXT new session changes and no running session loses its prompt cache.
      this.distributionMode = mode;
      this.distributeSessions = true;
      this._drainingSessions = null;
      return;
    }
    this.distributionMode = 'off';
    // Only a true → false transition drains; re-applying "off" (every config
    // reload while it is already off) must not resurrect affinity for sessions
    // that have since been routed by plain rotation.
    if (this.distributeSessions && drain) {
      const ids = this.sessionTracker.pinnedSessionIds();
      this._drainingSessions = ids.length ? new Set(ids) : null;
    } else if (!drain) {
      this._drainingSessions = null;
    }
    this.distributeSessions = false;
  }

  /** Is this session one of the ones still being drained onto its old account? */
  _isDrainingSession(sessionId) {
    this._pruneDrain();
    return !!this._drainingSessions?.has(sessionId);
  }

  /** Drop sessions the tracker has forgotten, and end the drain once it empties,
   *  so the manager returns to a plain "off" state without needing a restart.
   *  Unthrottled on purpose: the set only exists during a transient drain and is
   *  bounded by the number of live sessions. */
  _pruneDrain() {
    if (!this._drainingSessions) return;
    for (const id of this._drainingSessions) {
      // pinnedAccounts() is empty for a forgotten session (and evicts it).
      if (!this.sessionTracker.pinnedAccounts(id).length) this._dropDraining(id);
    }
  }

  /** Let one session out of the drain, ending the drain when it was the last. */
  _dropDraining(sessionId) {
    if (!this._drainingSessions) return;
    this._drainingSessions.delete(sessionId);
    if (this._drainingSessions.size === 0) this._drainingSessions = null;
  }

  /** Honour a draining session's existing pin — and only that. Unlike
   *  _selectForSession there is no least-loaded fallback: distribution is being
   *  wound down, so a session that cannot stay put rejoins the normal walk. */
  _selectDrainingSession(sessionId, exclude, model, advisorModel) {
    // Same candidate order as _selectForSession: the request's own bucket pin,
    // then any account the session already sits on for another family.
    const bucket = this._weeklyBucketFor(model);
    const pinIdx = this.sessionTracker.pinnedAccount(sessionId, bucket);
    // The reading was taken at the head of this pass, so this walk writes
    // nothing and cannot spend a roll however it leaves.
    const candidates = pinIdx != null ? [pinIdx] : [];
    for (const idx of this.sessionTracker.pinnedAccounts(sessionId)) {
      if (!candidates.includes(idx)) candidates.push(idx);
    }
    for (const idx of candidates) {
      const pinned = this.accounts[idx];
      if (!pinned || !this._isAvailable(pinned, model, advisorModel) || exclude?.has(idx)) continue;
      // A governing-window rollover ends the drain, which trades expiring quota
      // for a warm cache priced on the window the account had when it started
      // and is otherwise unbounded: an active session renews its own idle
      // window. Breaking hands the session to the ordinary walk, which aims.
      // Gated on strategy === 'expiry': under balanced, margin preemption already
      // pulls traffic toward rolled accounts and rollover preemption does not belong.
      // Otherwise a draining session under balanced loses its warm cache on roll.
      if (this.routingStrategy === 'expiry' && this.expiryRouting.enabled && this.expiryRouting.preempt
          && this._pinRolledOver(sessionId, pinned, model)) break;
      // Mirror _select's priority preemption, as _selectForSession does.
      const betterExists = this.accounts.some(a =>
        this._isAvailable(a, model, advisorModel) && !exclude?.has(a.index) && (a.priority || 0) < (pinned.priority || 0));
      if (!betterExists) return pinned;
    }
    // The pin is gone or no longer usable: this session has to move anyway, so
    // let it out of the drain now instead of re-checking a dead pin every request.
    this._dropDraining(sessionId);
    return null;
  }

  /** How many sessions are still draining (0 when not draining). */
  drainingCount() {
    this._pruneDrain();
    return this._drainingSessions?.size || 0;
  }

  /**
   * Normalize and store the configurable routing table. A route pins a set of
   * model globs to an exclusive set of accounts (and may override the governing
   * quota bucket). Called from the constructor and on config reload.
   *   { name, match: string|string[], accounts?: (name|index)[], bucket? }
   */
  setRoutes(routes) {
    this.routes = (Array.isArray(routes) ? routes : []).map((r, i) => ({
      name: r.name || `route-${i + 1}`,
      match: (Array.isArray(r.match) ? r.match : [r.match]).filter(g => typeof g === 'string' && g),
      accounts: Array.isArray(r.accounts) ? r.accounts.map(String) : [],
      bucket: r.bucket || null,
      color: r.color || null, // display-only accent for the route's inline marker
    })).filter(r => r.match.length);
    // Drop pins for routes that no longer exist after a reload.
    if (this.routePins?.size) {
      const names = new Set(this.routes.map(r => r.name));
      for (const name of [...this.routePins.keys()]) {
        if (name !== 'fable' && name !== 'sonnet' && !names.has(name)) this.routePins.delete(name);
      }
    }
    // A reload can rename or drop a route, stranding its cursor under a key
    // nothing resolves to. Clearing them costs one extra best-available walk per
    // route and keeps no state that outlives the table it belonged to.
    this.routeCursors?.clear();
  }

  /**
   * Cursor key for a request: its route's name, or — with no route configured —
   * the weekly bucket the model spends, so Fable and Opus keep separate cursors
   * in the default config too (one key for everything let a Fable diversion be
   * read back as the Opus cursor, #276). An advisor request is keyed by both
   * families it needs: it is diverted for the advisor's sake as often as the
   * executor's, and sharing a cursor with plain requests for the executor's
   * model would have each overwrite the other's and re-log the diversion.
   */
  _cursorKey(model, advisorModel = null, provider = this._selectingProvider || DEFAULT_PROVIDER) {
    const own = this._routeForModel(model)?.name || (model ? this._weeklyBucketFor(model) : '');
    const base = (() => {
      if (!advisorModel) return own;
      const adv = this._routeForModel(advisorModel)?.name || this._weeklyBucketFor(advisorModel);
      return adv === own ? own : `${own}+${adv}`;
    })();
    // Namespaced by provider so a diversion recorded for one provider is never
    // read back as another's. Model names do not have to differ between
    // providers, and a bucket key certainly does not — an unprefixed key would
    // hand a Codex request the account an Anthropic request was diverted to.
    // The default provider keeps the bare key, so existing cursors and every
    // single-provider config are unchanged.
    return provider === DEFAULT_PROVIDER ? base : `${provider}\u0000${base}`;
  }

  /**
   * True when the current account can serve in general but not THIS request:
   * its family bucket or cap is spent, a route excludes it, or the advisor
   * model's family is spent. That is a per-request diversion, not a rotation,
   * and the fleet stays where it is. False for disabled / error / throttled /
   * 5h or shared weekly over threshold, which bar every request and must
   * rotate the fleet as before.
   */
  _currentBarredOnlyFor(model, advisorModel = null, exclude = null) {
    const current = this.accounts[this.currentIndex];
    return !!model && !!current && !exclude?.has(current.index)
      && this._isAvailable(current, null) && !this._isAvailable(current, model, advisorModel);
  }

  /**
   * Where this request's family was last diverted to, if that account can still
   * serve it. Consulted only once the current account has been found barred
   * for this request alone, so a family returns to the current account the
   * moment it can serve it again rather than staying diverted out of habit.
   * Yields to a higher-priority account the same way the current account does.
   */
  _divertedFor(model, advisorModel = null, exclude = null) {
    if (!model) return null;
    const key = this._cursorKey(model, advisorModel);
    if (this.usageSeatFirst) {
      const best = this._pickBestAvailable(exclude, model, advisorModel, this.accounts[this.currentIndex]);
      if (best && this._isSeatFirst(best)) {
        this.routeCursors.delete(key);
        return null;
      }
    }
    const idx = this.routeCursors.get(key);
    const account = idx != null ? this.accounts[idx] : null;
    if (!account || account.index === this.currentIndex || exclude?.has(account.index)) return null;
    if (!this._isAvailable(account, model, advisorModel)) return null;
    return this._preemptedBy(account, model, advisorModel, exclude) ? null : account;
  }

  /** The account this route was serving from before the current selection, or
   * null when it has none — used to tell a rotation from ordinary routing.
   *
   * Before a route has its own cursor, the global one stands in, but only when
   * it names an account the route could have used: a cursor left on another
   * route's account was never this route's position, so moving off it is not a
   * rotation. */
  _previousCursor(model, advisorModel = null) {
    const recorded = this.routeCursors.get(this._cursorKey(model, advisorModel));
    if (recorded != null) return recorded;
    const current = this.accounts[this.currentIndex];
    return current && this._routeAllows(current, model) ? current.index : null;
  }

  /**
   * The config key is provisional: #176 proposes a `routingStrategy` enum for
   * the adjacent drain-concentration problem, and a value such as `"expiry"` is
   * a plausible home for this behaviour. Enabling changes which accounts
   * selection considers, so only a literal `true` turns it on and a hand-edited
   * `"false"` reads as off. `tolerance` is not coerced, because an explicit 0 is
   * a meaningful setting that clamps to 1, the strictest band.
   */
  setExpiryRouting(cfg) {
    const c = cfg || {};
    const wasWatching = !!(this.expiryRouting?.enabled && this.expiryRouting?.preempt);
    this.expiryRouting = {
      enabled: c.enabled === true,
      tolerance: typeof c.tolerance === 'number' && Number.isFinite(c.tolerance)
        ? Math.max(1, c.tolerance)
        : 1.5,
      preempt: typeof c.preempt === 'boolean' ? c.preempt : true,
    };
    // Nothing survives the knob being off: every observation is dropped when
    // preemption stops and none is written while it is off, so no mechanism
    // state outlives a disabled interval. Turning it back on takes a first
    // reading for everything the fleet is sticky on, which can discard nothing
    // and buys the roll between the reload and the fleet's next request.
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) {
      this._currentObs = null;
      this.sessionTracker.clearObservations();
      return;
    }
    // Re-applying the same setting, which every config reload does, must not
    // re-read anything. Redundant with _firstSightOn's own refusal to overwrite
    // an existing reading, and kept because the two say different things: "only
    // the transition seeds" and "an aim never overwrites".
    if (wasWatching) return;
    const current = this.accounts[this.currentIndex];
    if (current) this._firstSightOn(this._currentObs ??= newObservation(), current);
    for (const { sessionId, bucket, idx } of this.sessionTracker.livePins()) {
      this._firstSightOn(this.sessionTracker.refsFor(sessionId, bucket, true), this.accounts[idx]);
    }
  }

  /**
   * The weekly bucket whose utilization and reset are read together for `model`
   * on this account: the family's own when it reports one, the shared weekly
   * otherwise, decided by presence of the utilization and only that. Not wired
   * into `_governingWeeklyReset`, whose own shared-weekly fallback is the
   * tiebreak's behaviour with the feature off; `_rankedReset` picks between them.
   */
  _governingBucket(account, model) {
    return this._windowForBucket(account, this._weeklyBucketFor(model));
  }

  /**
   * One resolution of which weekly window governs `model`, how spent it is and
   * when it resets, read by the gate, the ratio, the band, the tiebreak and the
   * rollover baseline so no two answer differently. A family with no dedicated
   * bucket may be metered by a scoped one upstream learned for it (#231), which
   * carries its own reset — so the pair travels together, named by `window` so
   * that two families sharing `unified7d` keep separate rollover baselines.
   */
  _governingWindow(account, model) {
    const key = this._governingBucket(account, model);
    const flat = { window: key, utilization: account.quota[key], resetAt: account.quota[`${key}Reset`] };
    if (this._weeklyBucketFor(model) !== 'unified7d') return flat;
    const scoped = this._scopedWeekly(account, model);
    if (scoped?.utilization == null) return flat;
    const scopedWin = { window: `scoped:${modelFamily(model)}`, utilization: scoped.utilization, resetAt: scoped.resetAt };
    if (flat.utilization == null) return scopedWin;
    if (flat.utilization > scoped.utilization) return flat;
    if (flat.utilization < scoped.utilization) return scopedWin;
    // Equally spent, so the clock must choose: the window resetting SOONER runs
    // out first and is the constraint a request meets. Taking the longer one
    // prices the account on quota it will lose before it can spend. Unknown
    // clocks lose to known ones, as everywhere else in the ranking.
    if (flat.resetAt == null) return scopedWin;
    if (scopedWin.resetAt == null) return flat;
    return scopedWin.resetAt < flat.resetAt ? scopedWin : flat;
  }

  /**
   * Whether the account is in its final weekly window: balanced strategy, knob
   * on, the shared weekly window (unified7d) resets within finalWindowHours.
   *
   * For the CURRENT cursor account, entry guards do not apply: it stays final
   * while available and its reset is in the window (hysteresis).
   * For non-current accounts, entry additionally requires 5h < MARGIN_5H_GUARD
   * and shared weekly utilization <= thresholdFor('unified7d', account) - FINAL_WINDOW_MIN_HEADROOM.
   * Unknown utilization qualifies (headroom unknown, reset known).
   *
   * @param {any} account
   * @param {{ current?: any, now?: number }} [options]
   * @returns {boolean}
   */
  _inFinalWindow(account, { current = null, now = Date.now() } = {}) {
    if (!account || this.routingStrategy !== 'balanced' || !(this.finalWindowHours > 0)) return false;
    const win = this._governingWindow(account, null);
    const resetAt = win.resetAt;
    if (typeof resetAt !== 'number' || !Number.isFinite(resetAt)) return false;
    const left = resetAt - now;
    if (!(left > 0) || left > this.finalWindowHours * 3600_000) return false;

    const isCurrent = current != null && (account === current || account.index === current.index);

    if (isCurrent) {
      return this._isAvailable(account);
    }

    const u5h = account.quota?.unified5h;
    if (u5h != null && u5h >= MARGIN_5H_GUARD) return false;

    const u7d = win.utilization;
    if (u7d != null) {
      const threshold = this.thresholdFor('unified7d', account);
      if (u7d > threshold - FINAL_WINDOW_MIN_HEADROOM + MARGIN_FLOAT_EPSILON) return false;
    }

    return true;
  }

  /**
   * Whether the account qualifies for seat-first priority: balanced strategy,
   * usageSeatFirst enabled, usage-based seat, has a daily spend cap, and is not
   * held under a throttle/pause snap-back hold.
   *
   * @param {any} account
   * @param {number} [now]
   * @returns {boolean}
   */
  _isSeatFirst(account, now = Date.now()) {
    return Boolean(this.usageSeatFirst
      && this.routingStrategy === 'balanced'
      && AccountManager.isUsageBasedSeat(account)
      && account?.maxDailySpend != null
      && (!account?.seatHoldUntil || now >= account.seatHoldUntil));
  }

  /**
   * Expiry pressure of `account` for `model`: headroom in the governing weekly
   * bucket per second until that bucket resets. Headroom alone ignores expiry
   * and reset time alone steers into nearly-drained accounts; the ratio captures
   * both. Weekly only — a 5h denominator is ~30x smaller and would numerically
   * drown the weekly horizons this ordering exists to respect, so the 5h bucket
   * stays an availability gate (`_isNearQuota`). Null when either half is unknown.
   */
  _expiryPressure(account, model = null, now = Date.now()) {
    const pressure = this._pressureVariant(account, model, now);
    switch (pressure.kind) {
      case 'known': return pressure.value;
      case 'absent': return null;
      default: return assertNever(pressure, '_expiryPressure');
    }
  }

  /**
   * The same pressure in the decision layer's own encoding, absence and all.
   * `_expiryPressure` publishes `null` where this says `absent`, because the
   * status payload's `pressure` field is a number. One implementation, so the
   * published figure and the routing decision cannot define the word differently.
   */
  _pressureVariant(account, model = null, now = Date.now()) {
    const [snapshotAccount] = this._bandSnapshot([account], model, now).accounts;
    return pressureOf(snapshotAccount, now);
  }

  /**
   * Each candidate's pressure as a sort key, positionally aligned with
   * `candidates`. With the knob off the term is absent for every account, so it
   * is inert rather than special-cased: the disabled path is the plain term
   * order and not a branch someone has to keep correct.
   *
   * Strategy dispatch:
   * - 'expiry': headroom per second until window resets, sorted ascending
   *   (higher pressure = more negative rank). Inert when expiryRouting.enabled is off.
   * - 'drain': inert path across the fleet, regardless of expiryRouting.enabled.
   * - 'balanced': raw governing window utilization, ascending (lower utilization
   *   sorts first). An account with unknown (null) or non-finite utilization
   *   ranks at the median of known candidate utilizations (design D3) so it is
   *   neither preferentially drained nor completely starved. If no candidate has
   *   a known utilization, all candidates receive constant 0 so the term is inert.
   *   Under balanced, this must NEVER return -Infinity.
   *
   * NOTE: This median is over model-scoped candidate utilizations. It is a
   * DIFFERENT median from the one _computeAllW computes in task T4
   * (model-independent, per-provider, over the whole fleet). Do not unify
   * them: ranking needs model-scoped window utilization to preserve family
   * quota, whereas margin moves evaluate fleet-wide provider balance.
   */
  _rankedPressures(candidates, model, now) {
    if (this.routingStrategy === 'drain') {
      return candidates.map(() => pressureRank({ kind: 'absent', reason: 'expiry-routing-off' }));
    }
    if (this.routingStrategy === 'balanced') {
      const known = [];
      for (const a of candidates) {
        const u = this._governingWindow(a, model).utilization;
        if (typeof u === 'number' && Number.isFinite(u)) {
          known.push(u);
        }
      }
      let fallbackMedian = 0;
      if (known.length > 0) {
        const sorted = [...known].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        fallbackMedian = sorted.length % 2 === 1
          ? sorted[mid]
          : (sorted[mid - 1] + sorted[mid]) / 2;
      }
      return candidates.map(a => {
        const u = this._governingWindow(a, model).utilization;
        return (typeof u === 'number' && Number.isFinite(u)) ? u : fallbackMedian;
      });
    }
    if (!this.expiryRouting.enabled) {
      return candidates.map(() => pressureRank({ kind: 'absent', reason: 'expiry-routing-off' }));
    }
    return this._bandSnapshot(candidates, model, now).accounts
      .map(a => pressureRank(pressureOf(a, now)));
  }

  /**
   * Which of these candidates is known to be nearly spent, as a leading sort
   * term. A bounded absence is not an unknown: its spend is reported, and
   * admitting it as discovery would let an account measured at 95% spent win on
   * having fewer sessions, since load is compared before pressure. It is still
   * selected when nothing above the floor is available, which keeps its window
   * discoverable, and an account with no reading at all is never held off.
   */
  _belowBandFloor(candidates, model, now) {
    if (this.routingStrategy === 'balanced') {
      if (!candidates || candidates.length === 0) return [];
      // Under balanced routing, heldOff acts as the weekly balance guard in
      // _pickLeastLoaded (design D6 [R1]). It sits before load terms so that load
      // cannot override weekly balance: an account more than weeklyBalanceMargin
      // above the cheapest candidate is held off (1), even if it has fewer
      // active sessions. min(W) is strictly over the CANDIDATE SET, not the fleet
      // (design O1 corollary), preserving provider partitioning and candidate scoping.
      // W is computed once here per _pickLeastLoaded call.
      //
      // Final-window preference (bead claude-failover-proxy-jlc): a final-window
      // account gets -1, sorting ahead of every load term (sessions, in-flight) so
      // the account being used up is not starved by the session spreader; it is
      // never "held off".
      const allW = this._computeAllW();
      const candidateW = candidates.map(a => allW[a.index]?.value ?? 0);
      const minW = Math.min(...candidateW);
      const currentByProvider = new Map();
      const getCurrentFor = (account) => {
        const p = providerOf(account);
        if (!currentByProvider.has(p)) {
          const idx = this._currentIndexForProvider(p);
          currentByProvider.set(p, idx != null ? this.accounts[idx] ?? null : null);
        }
        return currentByProvider.get(p);
      };
      const out = [];
      for (let i = 0; i < candidates.length; i++) {
        const current = getCurrentFor(candidates[i]);
        if (this._inFinalWindow(candidates[i], { current, now })) {
          out.push(-1);
        } else {
          const w = candidateW[i];
          out.push(w - minW >= this.weeklyBalanceMargin - MARGIN_FLOAT_EPSILON ? 1 : 0);
        }
      }
      return out;
    }
    // The band floor is an expiry-pressure concept. Non-expiry strategies
    // (e.g. drain) return all-zeros (nothing held off).
    if (this.routingStrategy !== 'expiry' || !this.expiryRouting.enabled) return candidates.map(() => 0);
    const snapshot = this._bandSnapshot(candidates, model, now);
    const decision = decideBand(snapshot);
    const bounds = snapshot.accounts.map(a => {
      const pressure = pressureOf(a, now);
      return pressure.kind === 'absent' ? pressure.lowerBound ?? null : null;
    });
    // Unknown is not zero: the band returns passthrough when no account has a
    // measured pressure, and reading that as "nothing to hold off" would zero
    // the term on a fleet where every account is clockless. With no band floor
    // the best bound is the bar instead, so an account measured below it waits
    // behind the ones that are not.
    const floor = decision.kind === 'banded'
      ? decision.floor
      : Math.max(...bounds.filter(b => b != null), -Infinity);
    if (!Number.isFinite(floor)) return candidates.map(() => 0);
    return bounds.map(b => (b != null && b < floor ? 1 : 0));
  }

  /**
   * The reset both selection loops break an otherwise-exact tie on, and unknown
   * sorts first either way. With expiry routing on it is the governing window's
   * own reset, the one the gate and the ratio just used: `_governingWeeklyReset`
   * prefers the named `${bucket}Reset`, which for a family metered by a learned
   * scoped bucket is the shared weekly — a clock nothing else in the decision
   * consulted. With the knob off it is `_governingWeeklyReset` unconditionally.
   */
  _rankedReset(account, model) {
    return this._rankingReset(account, model) || -Infinity;
  }

  /**
   * The same order, before the unknown-sorts-first coercion. The session-reset
   * switch needs the order and not the coercion: it treats an account whose
   * weekly it has never read as ineligible rather than as the soonest, the
   * opposite of the probe bias a selection tiebreak wants. Both callers come
   * through here so the two cannot rank on different clocks. Null means "not
   * known here", never "resets at the epoch".
   */
  _rankingReset(account, model) {
    // Under balanced, rank and tiebreak must read the SAME window pair;
    // otherwise balanced would rank on a possibly-scoped bucket's utilization
    // while tie-breaking on the named bucket's reset (two different clocks).
    if (this.routingStrategy === 'balanced') {
      return this._governingWindow(account, model).resetAt ?? null;
    }
    if (!this.expiryRouting.enabled) return this._governingWeeklyReset(account, model);
    return this._governingWindow(account, model).resetAt ?? null;
  }

  /**
   * The accounts a selection pass may choose from: everything eligible for this
   * request, narrowed to the top pressure band when expiry routing is on.
   * `_isAvailable` excludes accounts at or above the switch threshold. Shared by
   * both selection loops so they cannot disagree on the candidate set.
   */
  /**
   * @param {Set<number>|null} [exclude]
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @returns {Array<Record<string, any>>}
   */
  _bandedCandidates(exclude = null, model = null, advisorModel = null) {
    return this._topPressureBand(
      this.accounts.filter(a => !exclude?.has(a.index) && this._isAvailable(a, model, advisorModel)),
      model);
  }

  /**
   * The accounts selection may choose from when expiry routing is on: those
   * within `tolerance` (a ratio, >= 1) of the best pressure in the top priority
   * tier. Band membership rather than a raw sort keeps the comparison
   * transitive, lets distributeSessions spread load across the admitted set
   * (#109), and gives hysteresis for free. A non-empty input never bands to
   * empty.
   */
  _topPressureBand(candidates, model = null) {
    // One clock for the whole band, as in _pickLeastLoaded.
    const decision = decideBand(this._bandSnapshot(candidates, model, Date.now()));
    switch (decision.kind) {
      case 'passthrough': return candidates;
      case 'banded': {
        const byIndex = new Map(candidates.map(a => [a.index, a]));
        return decision.keep.map(i => byIndex.get(i)).filter(Boolean);
      }
      default: return assertNever(decision, '_topPressureBand');
    }
  }

  /**
   * The band decision's view of a candidate set. Reads the accounts and the
   * config; the decision itself reads neither. `now` is an argument so a caller
   * can ask what the band makes of some other instant. Both halves of each
   * account's ratio come from the ONE window `_governingWindow` resolves.
   */
  _bandSnapshot(candidates, model, now) {
    return {
      now,
      // Banding is an expiry-pressure mechanism (decideBand calls pressureOf
      // internally). Under 'balanced' and 'drain', banding is disabled and
      // candidate sets pass through intact; otherwise balanced would merely
      // reorder within an expiry-chosen band (the R1 blocker).
      enabled: this.routingStrategy === 'expiry' && !!this.expiryRouting.enabled,
      tolerance: this.expiryRouting.tolerance,
      accounts: candidates.map(a => {
        const { utilization: used, resetAt: reset } = this._governingWindow(a, model);
        return {
          index: a.index,
          priority: a.priority || 0,
          // Present but not a number passes through as NaN so `pressureOf` can
          // name it `utilization-not-finite`; coercing to null would report it
          // as a window nobody has reported yet, which wants a different action.
          utilization: typeof used === 'number' ? used : (used == null ? null : NaN),
          resetAt: typeof reset === 'number' && reset ? reset : null,
        };
      }),
    };
  }

  /**
   * Has the governing window of this sticky choice rolled over since a request
   * was last found resting on it? A reading is written only where a request
   * ARRIVES to find the choice on an account outside its own tried set; an aim
   * writes only where nothing is lost, since the aimed request may never arrive.
   * Nothing here releases a held roll: arriving is not being served, and only a
   * served attempt carrying this observation's stamp releases one.
   *
   * @param {Observation} obs
   */
  _restOn(obs, account, model) {
    if (obs.idx !== account.index) {
      // The traffic has moved, so this takes the reading that makes this
      // account's rolls visible while holding the roll it was pushed off:
      // `_firstSightOn` hands that back, and every cursor or pin move goes
      // through `_setCurrent` or `recordSession`, so a fail-back has been
      // offered it before any request reaches here.
      // A reading that names NO account was offered nothing on the way here: the
      // rebuild a removal leaves behind names nobody, and no cursor moved for
      // `_firstSightOn` to run on. So this rest is the arrival, and a roll the
      // chain still owes the account it arrives at is handed back rather than
      // first-sighted away with the week that account has already gained.
      if (obs.idx == null) {
        const back = findHeld(obs.unescaped, h => h.idx === account.index);
        if (back) {
          this._moveObs(obs, account.index);
          obs.windows = back.windows;
          obs.handedBack = new Map(Object.entries(this._accountWindows(account)));
          obs.unescaped = dropHeld(obs.unescaped, account.index);
          return;
        }
      }
      const leaving = obs.idx == null ? null : this.accounts[obs.idx];
      // The hold belongs to the fleet whose READING it preserves, the one that
      // last moved this observation, rather than to the fleet that writes it.
      // A borrower resting on the owner's cursor displaces the owner's reading.
      // A reading no walk has moved names no fleet, so the fleet that observes
      // the roll takes it, and a single-provider fleet can still settle it.
      const owed = leaving && this._newRoll(obs, leaving)
        ? { idx: obs.idx, windows: obs.windows, provider: obs.provider ?? this._selectingProvider }
        : null;
      this._moveObs(obs, account.index);
      // Every account the fleet is still away from keeps its OWN roll, so a
      // second escape is chained onto the first instead of forgetting it. The
      // push takes the stamp of the move that escaped the roll, and only a stay
      // under that stamp releases it. At most one roll per account, the newest:
      // a later escape was read after the earlier one's window had rolled.
      if (owed) obs.unescaped = { ...owed, gen: obs.gen, prev: dropHeld(obs.unescaped, owed.idx) };
      // Established whole, from every window the account presents, so a window
      // that comes back is a first sight rather than a stale value read as a jump.
      obs.windows = new Map(Object.entries(this._accountWindows(account)));
      return;
    }
    const win = this._governingWindow(account, model);
    // Redundant with _jumped's own null check, and kept because "there is
    // nothing to record" says something different from "what was recorded is
    // unusable".
    if (win.resetAt == null) return;
    // NEVER FORWARD OVER A ROLL THIS CHOICE HAS NOT ESCAPED. The window has
    // jumped since the reading was taken, so the preemption did not stick.
    // Advancing would adopt the week the account just gained and park the fleet
    // on its furthest-dated account. Leave it, and the next request asks again.
    if (this._jumped(obs.windows, win)) return;
    // Only the window this request was governed by is ADVANCED; this request is
    // not evidence about the others. A reading that never freshens still detects
    // the next roll, measured from a value further back rather than a wrong one.
    obs.windows.set(win.window, win.resetAt);
    // A window with no entry at all is different: it has appeared on the account
    // since the reading was taken, most often a learned scoped bucket upstream
    // has just reported. Taking it now discards nothing, and is the difference
    // between seeing that window's first roll and never seeing it.
    for (const [window, reset] of Object.entries(this._accountWindows(account))) {
      if (!obs.windows.has(window)) obs.windows.set(window, reset);
    }
  }

  /**
   * The one write an aim may make, and it must discard nothing: a choice that
   * has never named an account has no roll to forget, and a reading whose
   * account has not rolled forfeits no event by moving. Refused is the case the
   * design turns on — a reading whose account HAS rolled while its traffic has
   * not come to rest elsewhere, the fail-back's only protection. The test is
   * whether ANY window rolled, since an aim discards the whole reading at once.
   *
   * @param {Observation} obs
   */
  _firstSightOn(obs, account) {
    if (!obs || !account) return;
    if (obs.idx !== account.index) {
      // A fail-back reaches its origin through a cursor move rather than a rest:
      // the pass returning the traffic finds the cursor still on the account
      // that refused it, so _restOn never sees the arrival. The held roll is
      // given back here, to the account that still owes it.
      // Matched on index alone, whatever fleet holds it and whatever move
      // escaped it: handing a roll back to the account that owes it is a
      // restoration and not a settlement by anyone. Only that account's roll is
      // given back, so every other escape still outstanding stands. A reading
      // that names no account arrives here too, and one holding nothing for this
      // account takes the same fresh reading it always did: there is no account
      // at a null index for _anyJumped to have rolled.
      const owed = findHeld(obs.unescaped, h => h.idx === account.index);
      if (owed) {
        // The account the hand-back LEAVES may have rolled under the traffic that
        // rested on it, and the restore below replaces its reading. That roll is
        // an escape like any other, so it is chained rather than discarded.
        // A reading no walk established names no fleet, so the roll it loses is
        // held for the fleet the chain belongs to: the hold being handed back is
        // that fleet's, and a hold naming nobody can be settled by nobody.
        const leaving = obs.idx == null ? null : this.accounts[obs.idx];
        const displaced = leaving && this._newRoll(obs, leaving)
          ? { idx: obs.idx, windows: obs.windows, provider: obs.provider ?? owed.provider ?? this._selectingProvider }
          : null;
        this._moveObs(obs, account.index);
        obs.windows = owed.windows;
        obs.handedBack = new Map(Object.entries(this._accountWindows(account)));
        // A restore outside a selection walk reads no fleet from one. The reading
        // handed back is the one the hold's fleet established, so it keeps that
        // fleet, and the next hand-back has one to stamp the roll it leaves with.
        obs.provider ??= owed.provider;
        obs.unescaped = dropHeld(obs.unescaped, account.index);
        // No stamp: the move that leaves this roll is a move BACK, and a stay
        // served at the account it returns to is no evidence about the one it
        // left. Only a stay served on that account releases it, or a return that
        // restores it, which is matched on index and needs no stamp.
        if (displaced) obs.unescaped = { ...displaced, gen: null, prev: dropHeld(obs.unescaped, displaced.idx) };
        return;
      }
      if (this._anyJumped(obs.windows, this.accounts[obs.idx])) return;
    } else if (obs.idx != null) {
      return;
    }
    this._moveObs(obs, account.index);
    obs.windows = new Map(Object.entries(this._accountWindows(account)));
  }

  /**
   * The stamp scopes a confirmation: a request that selected before this move,
   * or after a later one, carries a different one and is no evidence here.
   *
   * @param {Observation} obs
   * @param {number} index
   */
  _moveObs(obs, index) {
    obs.idx = index;
    obs.gen = ++this._obsGen;
    obs.handedBack = null;
    // A move inside a selection walk makes the reading that fleet's, so its own
    // stay is what settles a roll pushed off it. The same-index stay in `_restOn`
    // does not come through here: a borrowed walk advances a reading the resting
    // fleet never established, and stamping there hands it the owner's roll.
    obs.provider = this._selectingProvider;
  }

  /** Has ANY window this reading holds rolled over on the account it was taken
   * on? Enumerated over what the ACCOUNT presents now rather than what the
   * reading holds: a window gained since the reading was taken has no entry to
   * compare and is a first sight, which `_jumped` reports as no jump. */
  _anyJumped(reading, account) {
    if (!reading || !account) return false;
    for (const [window, resetAt] of Object.entries(this._accountWindows(account))) {
      if (this._jumped(reading, { window, resetAt })) return true;
    }
    return false;
  }

  /** Has a window rolled on this account that the reading was NOT handed back
   * for? A hand-back restores the reading from before a roll and records the
   * account's windows as they stood then, so that roll is a jump against the
   * reading but not against the record. A window that has moved since the
   * hand-back, or one the record never saw, is a roll of its own, and the
   * departure that finds it holds it. Per window, so a rest governed by one
   * window says nothing about another's roll, and a second fleet's window
   * rolling on the same reading is still seen. */
  _newRoll(obs, account) {
    if (!obs.handedBack) return this._anyJumped(obs.windows, account);
    for (const [window, resetAt] of Object.entries(this._accountWindows(account))) {
      const win = { window, resetAt };
      if (!this._jumped(obs.windows, win)) continue;
      if (!obs.handedBack.has(window) || this._jumped(obs.handedBack, win)) return true;
    }
    return false;
  }

  /**
   * The generation stamps a request selects under. Read BEFORE the walk: a move
   * the walk makes is the request arriving, not finding traffic already at rest,
   * and only the latter can confirm a stay. Null with the knob off.
   */
  observedGeneration(sessionId = null, model = null) {
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return null;
    const bucket = sessionId ? this._weeklyBucketFor(model) : null;
    const pin = sessionId ? this.sessionTracker.refsFor(sessionId, bucket) : null;
    return { current: this._currentObs?.gen ?? null, pin: pin?.gen ?? null, bucket };
  }

  /**
   * Release the roll a preemption pushed traffic off, on the evidence that the
   * destination SERVED a request sent there, with a status below 400. Arriving
   * is not that evidence, and releasing on it leaves the fail-back nothing.
   */
  confirmStay(account, carried, sessionId = null, provider = null) {
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    if (!account || !carried) return;
    this._releaseHeld(this._currentObs, account, carried.current, provider);
    if (sessionId) {
      // The bucket comes from the stamp, since a route edit reaches the running
      // table before the response does.
      this._releaseHeld(this.sessionTracker.refsFor(sessionId, carried.bucket), account, carried.pin, provider);
    }
  }

  /**
   * Settle the roll the confirmed move escaped, on the evidence that the
   * destination SERVED a request selecting under that move. Another account, or
   * any move since, is a different stay. A confirmation naming no fleet settles
   * nothing. Every other roll on the chain waits for its own fail-back or for
   * the stay of its own move.
   *
   * @param {Observation} obs
   * @param {string|null} provider
   */
  _releaseHeld(obs, account, carried, provider) {
    if (!obs || carried == null) return;
    if (obs.idx !== account.index || obs.gen !== carried) return;
    const owed = findHeld(obs.unescaped, h => h.gen === carried);
    // A serve settles a roll held against the very account it was served at,
    // whatever move stamped it: a borrowed walk can leave the reading resting on
    // an account the chain still owes without any move of ours, and being served
    // there is the arrival the hold was waiting for. Its own fleet only, so the
    // shared-key rule is untouched, and only that account's roll, so every
    // other escape on the chain still stands. One confirmation can qualify that
    // roll and the one this move escaped, and each is settled on its own evidence.
    const own = findHeld(obs.unescaped, h => h.idx === account.index && h.provider === provider);
    if (!provider) return;
    if (own) obs.unescaped = dropHeld(obs.unescaped, own.idx);
    if (!owed) return;
    // A hold has a reading to itself only where the destination is its own
    // fleet's subscription, which no other fleet is ever served at. Anywhere
    // else the destination has one reading for whoever it serves, so a success
    // by the fleet served there settles the roll held against it.
    const settledByAnyServed = owed.provider != null
      && !(isSubscriptionAccount(account) && providerOf(account) === owed.provider);
    if (owed.provider !== provider && !settledByAnyServed) return;
    obs.unescaped = dropHeld(obs.unescaped, owed.idx);
  }

  /** The reading for the sticky CURRENT account, taken at the top of a selection
   *  pass, before anything in that pass can move the cursor. */
  _restOnCurrent(exclude, model) {
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    const resting = this.accounts[this.currentIndex];
    if (!resting || exclude?.has(resting.index)) return;
    this._currentObs ??= newObservation();
    this._restOn(this._currentObs, resting, model);
  }

  /** The same reading for a SESSION's pin on the bucket this request is governed
   *  by, by the same rule. Created on demand: a session that has never been
   *  pinned has nothing to observe, and one whose pin this request has already
   *  tried is looking at a failed attempt rather than a resting place. */
  _restOnPin(sessionId, bucket, exclude, model) {
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    const pinIdx = this.sessionTracker.pinnedAccount(sessionId, bucket);
    if (pinIdx == null || exclude?.has(pinIdx)) return;
    const account = this.accounts[pinIdx];
    if (!account) return;
    const obs = this.sessionTracker.refsFor(sessionId, bucket, true);
    if (!obs) return;
    this._restOn(obs, account, model);
  }

  /** Has this session's pin rolled over since traffic was last found resting on
   *  it? Scoped to the window `_governingWindow` names, so one family's roll is
   *  not read from another's clock, and to the account the observation names: a
   *  reading taken on one account is not evidence about another. */
  _pinRolledOver(sessionId, pinned, model) {
    const obs = this.sessionTracker.refsFor(sessionId, this._weeklyBucketFor(model));
    if (!obs || obs.idx !== pinned.index) return false;
    return this._jumped(obs.windows, this._governingWindow(pinned, model));
  }

  /** As _pinRolledOver, for the global current account. */
  _currentRolledOver(current, model) {
    const obs = this._currentObs;
    if (!obs || obs.idx !== current.index) return false;
    return this._jumped(obs.windows, this._governingWindow(current, model));
  }

  /** The comparison itself. Absent on either side is not a jump: a window
   * nothing has read yet, an account with no observation, and one the account is
   * not reporting right now are three different absences, which is why each is
   * checked rather than left to a NaN comparison. The threshold is not redundant
   * either: a window re-reported slightly later has not rolled. */
  _jumped(reading, win) {
    if (!reading) return false;
    const seen = reading.get(win.window);
    if (seen == null || win.resetAt == null) return false;
    return win.resetAt - seen > ROLLOVER_MIN_JUMP_MS;
  }

  /**
   * A rollover fired and the request stayed. Without a line the log reads the
   * same whether nothing rolled over or a rollover cannot resolve, the one
   * failure this feature can have that looks like it working. The reason comes
   * from eligibility, not from which of the re-rank's two ways of saying "stay"
   * it took: an account can be barred with no threshold behind it. This map is
   * log-grade and never decides a preemption.
   */
  _noteHeldRollover(account, model, advisorModel = null, exclude = null) {
    const window = this._governingWindow(account, model).window;
    const elsewhere = this.accounts.some(a => a.index !== account.index
      && !exclude?.has(a.index) && this._isAvailable(a, model, advisorModel));
    const reason = elsewhere ? 'ranks-best' : 'none-eligible';
    const key = `${account.index}:${window}:${reason}`;
    const now = Date.now();
    if (now < (this._rolloverHeldLogAt.get(key) || 0)) return;
    this._rolloverHeldLogAt.set(key, now + 60_000);
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" rolled over its ${window} window ${this._heldRolloverReason(reason)}`);
  }

  /**
   * The half of the held-rollover line that says which of the two cases it is.
   * @param {'none-eligible'|'ranks-best'} reason
   */
  _heldRolloverReason(reason) {
    switch (reason) {
      case 'none-eligible': return 'but no eligible account can take that traffic — still routing there';
      case 'ranks-best': return 'and still ranks best for it — staying there';
      default: return assertNever(reason, '_noteHeldRollover');
    }
  }

  /** The window a request bucket actually resolves to on this account: its own
   * when the account reports that family's utilization, the shared weekly
   * otherwise. Presence of the utilization decides it, matching _governingWeekly's
   * fallback, so the baseline a rollover is measured against names the window
   * the pressure was read from. */
  _windowForBucket(account, bucket) {
    if (bucket === 'unified7d') return bucket;
    return account.quota[bucket] == null ? 'unified7d' : bucket;
  }

  /** Every bucket a request could be governed by here: the model families' own
   * weekly buckets and the shared one, plus whatever a configured route's
   * `bucket` override names — an override can make _weeklyBucketFor return a
   * bucket the family table never mentions. */
  _windowKeys() {
    const keys = new Set(WEEKLY_BUCKET_KEYS);
    for (const route of this.routes) if (route.bucket) keys.add(route.bucket);
    return keys;
  }

  /**
   * Every named window this account presents, as { windowName: reset }. Both
   * spaces are walked because neither alone is complete: a bucket-only walk
   * cannot name `scoped:opus`, since no bucket is named for Opus. Scoped windows
   * are recorded whether or not they currently bind, because one that starts
   * binding later would otherwise be first-sighted on the very request that
   * should have caught it rolling.
   *
   * @returns {Object<string, number>}
   */
  _accountWindows(account) {
    /** @type {Object<string, number>} */
    const out = {};
    for (const bucket of this._windowKeys()) {
      const window = this._windowForBucket(account, bucket);
      const reset = account.quota[`${window}Reset`];
      if (reset != null) out[window] = reset;
    }
    const scoped = account.quota.scopedWeekly;
    if (scoped && typeof scoped === 'object') {
      for (const [family, b] of Object.entries(scoped)) {
        if (b?.resetAt != null) out[`scoped:${family}`] = b.resetAt;
      }
    }
    return out;
  }

  /** The first configured route whose globs match `model`, or null. */
  _routeForModel(model) {
    if (!model || !this.routes?.length) return null;
    return this.routes.find(r => r.match.some(g => modelGlobMatches(g, model))) || null;
  }

  /** The weekly quota bucket that governs `model` — a matching route's `bucket`
   * override wins, otherwise the model family's default bucket. */
  _weeklyBucketFor(model) {
    const route = this._routeForModel(model);
    return route?.bucket || weeklyBucketForModel(model);
  }

  /** Whether `account` may serve `model`. A matching route with an `accounts`
   * list is exclusive (only listed accounts, by name or index). With no matching
   * route — or a route that lists no accounts — it falls back to the per-account
   * `models` ownership claim (deprecated — use `routes` instead). */
  _routeAllows(account, model) {
    const route = this._routeForModel(model);
    if (route && route.accounts.length) {
      return route.accounts.includes(account.name) || route.accounts.includes(String(account.index));
    }
    return this._accountOwnsModel(account, model);
  }

  /** @deprecated Use `routes` with an `accounts` list instead.
   *  Returns true if no account claims model ownership, or this account does. */
  _accountOwnsModel(account, model) {
    for (const a of this.accounts) {
      if (a.models && a.models.some(m => modelMatches(m, model))) {
        // Some other account owns this model — this account must own it too.
        return !!(account.models && account.models.some(m => modelMatches(m, model)));
      }
    }
    return true; // no one claims ownership → any account is fine
  }

  /**
   * The routing table for display: every configured route plus an ephemeral,
   * auto-created route for each model family that some account meters with its
   * own weekly bucket but no configured route already covers. Auto-created routes
   * carry `autocreated: true` and are never persisted — they simply surface the
   * per-model quota the server already respects. Each route lists the accounts it
   * can use with a live eligibility flag, plus `target`: the one account it would
   * pick right now. Everything here is derived for display and thrown away — the
   * entries are fresh objects, never the stored (persisted) route definitions.
   */
  getRoutes() {
    const out = this.routes.map(r => ({
      name: r.name, match: r.match, bucket: r.bucket, color: r.color || null, autocreated: false,
      provider: DEFAULT_PROVIDER,
      pinned: this._pinnedName(r.name),
      accounts: this._routeAccountsView(r, DEFAULT_PROVIDER),
      target: this._routeTarget(sampleModelFor(r), DEFAULT_PROVIDER),
    }));

    const detected = [];
    if (this.accounts.some(a => a.quota.unified7dFable != null)) {
      detected.push({ name: 'fable', match: ['*fable*'], sample: 'claude-fable-5' });
    }
    if (this.accounts.some(a => a.quota.unified7dSonnet != null)) {
      detected.push({ name: 'sonnet', match: ['*sonnet*'], sample: 'claude-sonnet-4-6' });
    }
    for (const d of detected) {
      if (this._routeForModel(d.sample)) continue; // already covered by a configured route
      out.push({
        name: d.name, match: d.match, bucket: null, color: null, autocreated: true,
        provider: DEFAULT_PROVIDER,
        pinned: this._pinnedName(d.name),
        accounts: this._routeAccountsView({ accounts: [], match: d.match }, DEFAULT_PROVIDER),
        target: this._routeTarget(d.sample, DEFAULT_PROVIDER),
      });
    }
    return out;
  }

  /** The name of the account a request for `model` would land on right now, or
   * null when nothing can serve it (every candidate disabled, spent or excluded). */
  _routeTarget(model, provider = DEFAULT_PROVIDER) {
    const idx = this.previewRouteIndex(model, provider);
    return idx == null ? null : (this.accounts[idx]?.name ?? null);
  }

  /** The name of the account this route is manually pinned to, or null. */
  _pinnedName(routeName) {
    const idx = this.routePins.get(routeName);
    return idx == null ? null : (this.accounts[idx]?.name ?? null);
  }

  /** Accounts a configured route can use (all accounts when it lists none), each
   * with a live eligibility flag for a representative model of the route. */
  _routeAccountsView(route, provider = DEFAULT_PROVIDER) {
    const sample = sampleModelFor(route);
    const excluded = this._excludeOtherProviders(null, provider);
    const inRoute = a => !route.accounts.length
      || route.accounts.includes(a.name) || route.accounts.includes(String(a.index));
    return this.accounts.filter(a => inRoute(a) && !excluded?.has(a.index))
      .map(a => ({ name: a.name, eligible: this._isAvailable(a, sample) }));
  }

  /** A representative model id for a route name (configured or auto fable/sonnet),
   * used to test route-allowance when pinning. Null for an unknown route. */
  _routeSample(routeName) {
    const r = this.routes.find(x => x.name === routeName);
    if (r) return r.match[0]?.replace(/\*/g, '') || 'model';
    if (routeName === 'fable') return 'claude-fable-5';
    if (routeName === 'sonnet') return 'claude-sonnet-4-6';
    return null;
  }

  /**
   * Manually pin a route to an account (ephemeral runtime override). Rejects an
   * account the route's exclusivity/ownership rules disallow. Pinning an account
   * that is merely near-quota/throttled is allowed — it acts as a preference and
   * routing falls back to best-available until the pinned account is eligible.
   * Returns { ok, reason? }.
   */
  setRoutePin(routeName, accountIndex) {
    const account = this.accounts[accountIndex];
    if (!account) return { ok: false, reason: 'no such account' };
    const sample = this._routeSample(routeName);
    if (sample && !this._routeAllows(account, sample)) {
      return { ok: false, reason: `route "${routeName}" does not allow "${account.name}"` };
    }
    this.routePins.set(routeName, accountIndex);
    return { ok: true };
  }

  clearRoutePin(routeName) { this.routePins.delete(routeName); }

  /** The account a route is pinned to, or null. */
  getRoutePin(routeName) {
    const idx = this.routePins.get(routeName);
    return idx == null ? null : (this.accounts[idx] || null);
  }

  /** The manually-pinned account governing `model`, if any: a configured route's
   * pin wins, else an auto fable/sonnet family pin (only when no configured route
   * covers the model). For an advisor request the executor's pin wins (it is the
   * bulk of the spend); the advisor model's pin applies only when nothing pins
   * the executor. Returns null when nothing is pinned for this model. */
  _pinnedAccountForModel(model, advisorModel = null) {
    return this._pinnedFor(model)
      || (advisorModel ? this._pinnedFor(advisorModel) : null);
  }

  _pinnedFor(model) {
    if (!model || !this.routePins.size) return null;
    const route = this._routeForModel(model);
    if (route) {
      const idx = this.routePins.get(route.name);
      return idx == null ? null : (this.accounts[idx] || null);
    }
    for (const name of ['fable', 'sonnet']) {
      if (this.routePins.has(name) && modelGlobMatches(`*${name}*`, model)) {
        return this.accounts[this.routePins.get(name)] || null;
      }
    }
    return null;
  }

  /**
   * Clear any quota counters whose reset time has passed. Cheap and safe to
   * call frequently (e.g. from the TUI render loop) — once a counter is cleared
   * it stays null until the next upstream response repopulates it, so the
   * "reset" log fires at most once per window.
   * @returns {{changed: boolean, session: boolean}} what was cleared.
   */
  _clearExpiredQuotas(account) {
    const q = account.quota;
    const now = Date.now();
    let changed = false;
    let session = false;

    // Clear expired unified quotas
    if (q.unified5h != null && q.unified5hReset && now >= q.unified5hReset) {
      console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" session quota reset`);
      // Recorded on the account, not just returned. _clearExpiredQuotas is
      // reached from two directions — refreshExpiredQuotas on the request path,
      // which runs the session-reset switch rule, and _isNearQuota via
      // unavailableReason, which getStatus calls for every account on every
      // read. Whichever noticed first used to consume the event, so with a
      // dashboard polling every 5s the rule almost never ran (#275). The flag
      // outlives the observation: only refreshExpiredQuotas clears it, and with
      // the feature on only when a request drives that call.
      account.sessionResetPending = true;
      q.unified5h = null;
      q.unified5hReset = null;
      // `rejected` describes the shared buckets and this is one of them: a
      // 5-hour rejection must not outlive the 5-hour window it was about.
      q.unifiedStatus = null;
      q.unifiedStatusSeenAt = null;
      changed = true;
      session = true;
    }
    if (q.unified7d != null && q.unified7dReset && now >= q.unified7dReset) {
      console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" weekly quota reset`);
      account.weeklyClearedAt = now;
      q.unified7d = null;
      q.unified7dReset = null;
      q.unifiedStatus = null;
      q.unifiedStatusSeenAt = null;
      changed = true;
    }
    if (q.unified7dSonnet != null && q.unified7dSonnetReset && now >= q.unified7dSonnetReset) {
      q.unified7dSonnet = null;
      q.unified7dSonnetReset = null;
      q.unified7dSonnetSeenAt = null;
      changed = true;
    }
    if (q.unified7dFable != null && q.unified7dFableReset && now >= q.unified7dFableReset) {
      q.unified7dFable = null;
      q.unified7dFableReset = null;
      q.unified7dFableSeenAt = null;
      changed = true;
    }

    // A family bucket is refreshed ONLY by upstream evidence for that family:
    // the `7d_oi` headers ride on Fable responses (they are absent from every
    // other model's response), and the Sonnet bucket comes from the usage
    // endpoint — an opt-in probe that is off by default. So once such a bucket
    // reads spent, selection stops sending that family to the account, which is
    // also the only thing that could have corrected the reading: it seals itself
    // in until its cached reset passes, up to a week of lockout on an account
    // whose real family quota reset long ago (issue #167).
    //
    // A spent family reading is therefore trusted only while it is fresh. Past
    // the staleness floor it is cleared, the family falls back to the shared
    // weekly bucket, and the next request of that family re-establishes the
    // truth from real headers — a 429 re-arms the gate with a fresh reading and
    // a fresh timestamp, so a genuinely spent bucket costs one rejected request
    // per account per window and no more. A reading with headroom is left alone:
    // it gates nothing, so it cannot seal anything in.
    for (const { key, label } of FAMILY_WEEKLY_BUCKETS) {
      if (q[key] == null || q[key] < this.thresholdFor(key, account)) continue;
      const seenField = `${key}SeenAt`;
      // Unknown age (restored from an older state file, or set by a path that
      // predates the stamp): start the clock now rather than clearing at once,
      // so a reading is never discarded before it has had a window to prove out.
      if (!q[seenField]) { q[seenField] = now; continue; }
      if (now < q[seenField] + this.familyStaleMs) continue;
      console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" ${label} weekly reading is stale — revalidating on the next ${label} request`);
      q[key] = null;
      q[`${key}Reset`] = null;
      q[seenField] = null;
      changed = true;
    }

    // Learned scoped buckets expire with their own window like the dedicated
    // ones do: they are replaced wholesale by the next probe, but with the probe
    // off a spent reading would otherwise gate its family until the next manual
    // probe, however long ago its reset passed.
    if (q.scopedWeekly && typeof q.scopedWeekly === 'object') {
      for (const [family, b] of Object.entries(q.scopedWeekly)) {
        if (b?.resetAt && now >= b.resetAt) { delete q.scopedWeekly[family]; changed = true; }
      }
    }

    // The upstream `unified-status` is a snapshot of the last response, and
    // nothing revalidates it while the account is idle — it is cleared with the
    // weekly bucket above, but that window can be a week out. Acting on a
    // `rejected` that old would bar an account whose quota reset hours ago, so
    // the signal expires on its own and the local buckets decide from there.
    if (q.unifiedStatus != null) {
      if (!q.unifiedStatusSeenAt) q.unifiedStatusSeenAt = now;
      else if (now >= q.unifiedStatusSeenAt + this.statusStaleMs) {
        q.unifiedStatus = null;
        q.unifiedStatusSeenAt = null;
        changed = true;
      }
    }

    // Clear expired standard quotas
    if (q.resetsAt && now >= new Date(q.resetsAt).getTime()) {
      q.tokensRemaining = null;
      q.tokensLimit = null;
      q.requestsRemaining = null;
      q.requestsLimit = null;
      q.resetsAt = null;
      changed = true;
    }

    return { changed, session };
  }

  /**
   * Clear expired quotas across all accounts. Called from the display loop and
   * the request path so a window expiry (e.g. the 5-hour session quota) resets
   * the view instantly rather than waiting for the next request.
   *
   * When an account's session quota resets, it may have become the better
   * choice — switch to it if its weekly limit expires sooner than the current
   * account's (and it still has weekly quota), so we spend the quota closest to
   * refreshing first.
   */
  /**
   * Clear windows whose reset has passed, WITHOUT the session-reset switch.
   *
   * For read paths. refreshExpiredQuotas() also runs _switchOnSessionReset,
   * which moves currentIndex — so calling that from getStatus would let a GET
   * on /teamclaude/status rotate the fleet as a side effect of being read, and
   * a polling dashboard would quietly drive routing.
   */
  sweepExpiredQuotas() {
    for (const account of this.accounts) this._clearExpiredQuotas(account);
  }

  refreshExpiredQuotas(model = null, exclude = null, advisorModel = null) {
    let changed = false;
    // Gated here rather than at the switch call, because the pending flag is read
    // against it too: with the feature off every reset is consumed on sight.
    const scope = this.expiryRouting.enabled ? exclude : null;
    // Selection admits an advisor request on BOTH its models, so the switch is
    // drawn on both too. Never more strictly than the pass that decides the
    // request, though: where no reachable account can serve the advisor model,
    // selection routes on the main model alone and the event is spent on that
    // basis. Ordered so that this scan reads no account with the knob off or
    // with no advisor model in hand: reading one clears its expired windows.
    const adv = (scope != null && advisorModel
      && this.accounts.some(a => !scope.has(a.index) && this._isAvailable(a, model, advisorModel)))
      ? advisorModel : null;
    // THE EXCLUSION SET IS WHAT MARKS A CALL AS A REQUEST'S: the request path
    // hands one on every call, empty included, and the TUI loop, getQuotaSummary
    // and selectActiveAccount hand none. The tests below are the switch's own.
    const canRouteTo = account => account != null
      && !scope.has(account.index) && this._isAvailable(account, model, adv);
    // The cursor's account is one end of every comparison the switch makes, so a
    // request that cannot be sent there settles nothing and leaves the event too.
    const spends = !this.expiryRouting.enabled
      || (scope != null && canRouteTo(this.accounts[this.currentIndex]));
    const sessionReset = [];
    for (const account of this.accounts) {
      const r = this._clearExpiredQuotas(account);
      if (r.changed) changed = true;
      // Clearing windows is a poll's whole job. Spending the event is not.
      if (!spends) continue;
      // The reset belongs to the first request that can act on it, so consuming
      // the flag for one that cannot leaves the next nothing to act on. Read
      // after _clearExpiredQuotas, since before it every account refuses.
      if (scope != null && !canRouteTo(account)) continue;
      // The flag, not r.session: a status read may have cleared the window
      // seconds earlier, and the rule still has to run. Cleared here rather
      // than where the window is, so that a read cannot swallow the event.
      if (account.sessionResetPending) {
        account.sessionResetPending = false;
        sessionReset.push(account);
      }
    }
    // Neither model reaches the switch unless the feature is on. Handed none,
    // the switch runs the same `_isAvailable(acc)` the knob-off path runs; a
    // model-scoped filter there is a live routing change on the path that
    // promises none.
    if (sessionReset.length) {
      this._switchOnSessionReset(sessionReset, this.expiryRouting.enabled ? model : null, scope, adv);
    }
    return changed;
  }

  /**
   * Given accounts whose session quota just reset, switch to the one whose
   * weekly limit expires soonest — but only if that is sooner than the current
   * account's weekly limit and the account still has weekly quota to spend.
   */
  _switchOnSessionReset(candidates, model = null, exclude = null, advisorModel = null) {
    // Under 'balanced', disabled: its trigger is expiry-semantic — "weekly resets
    // sooner", and its own log line says so. Its rank guard is '>' (if
    // rankOf.get(best.index) > rankOf.get(current.index) return;), so it moves
    // the cursor on equal W. And its band-membership guard is skipped when
    // expiryRouting.enabled is false. Now that T2 made _rankedPressures dispatch
    // on strategy, this function would rank by balanced pressure and move the
    // cursor behind the margin's back, outside the cycle-freedom proof. A margin
    // guard would restore the proof, but the function is redundant under
    // balanced — the next request's _marginPreemptedBy (task T5) moves the
    // cursor anyway. Disabling is the smallest correct change.
    if (this.routingStrategy === 'balanced') return;
    const current = this.accounts[this.currentIndex];
    // Need a known weekly reset on the current account to compare against;
    // if it is unknown we are still probing it, so leave it alone. Read through
    // the ranking so the account is compared on the window that governs THIS
    // request; with the knob off that is the shared weekly.
    const currentReset = current && this._rankingReset(current, model);
    if (!current || currentReset == null) return;

    // Only accounts whose weekly expires sooner than the current one's are
    // candidates: the "and weekly expires sooner" half of what this function is
    // for. Kept separate from the ranking, so the ranking can change without
    // moving the trigger.
    const eligible = [];
    for (const acc of candidates) {
      if (acc.index === this.currentIndex) continue;
      // An account this request cannot be sent to decides nothing about where it
      // goes. Kept here as well as in refreshExpiredQuotas, so a caller that does
      // not filter first gets the same answer.
      if (exclude?.has(acc.index)) continue;
      // Scoped to the models this switch is handed: the caller drops the advisor
      // model when no reachable account serves it, so the switch is never
      // stricter than the pass that decides the request. An account whose Fable
      // weekly is spent is fully usable for Opus, and a switch that ignores
      // either model installs one the request's own picker refuses. With the
      // feature off this line alone keeps an account whose weekly is spent out.
      if (!this._isAvailable(acc, model, advisorModel)) continue; // enough session & weekly quota left
      // Don't demote to a lower-priority (higher value) account on a reset.
      if ((acc.priority || 0) > (current.priority || 0)) continue;
      const weekly = this._rankingReset(acc, model);
      if (weekly == null) continue; // need a known weekly to compare
      if (weekly < currentReset) eligible.push(acc);
    }
    if (!eligible.length) return;

    // One clock for every account compared, the incumbent included, as in
    // _pickLeastLoaded.
    const now = Date.now();
    const field = eligible.concat(current);
    const ranks = this._rankedPressures(field, model, now);
    const rankOf = new Map(field.map((a, i) => [a.index, ranks[i]]));

    let best = null;
    for (const acc of eligible) {
      if (!best) { best = acc; continue; }
      const mine = rankOf.get(acc.index);
      const theirs = rankOf.get(best.index);
      // Highest pressure, then soonest reset — the same order the pick uses,
      // through the same function, so the two cannot disagree about which of two
      // accounts is worth more.
      if (mine < theirs
        || (mine === theirs && this._rankedReset(acc, model) < this._rankedReset(best, model))) best = acc;
    }

    // TWO guards, different properties, neither implying the other, and NOT
    // drawn over the same fleet. The rank comparison weighs `best` against the
    // account the cursor is on, both of which THIS REQUEST reached, so it is
    // measured on what this request can be sent to; and it says this switch
    // leaves no strictly better account behind, which membership does not claim
    // once a lower tier passes through unbanded. Band membership says the
    // account is worth spending at all, and the only thing the answer does here
    // is move the CURSOR, which serves every request behind this one. So it is
    // drawn over the fleet that cursor serves: the request's provider partition,
    // narrowed by the model filter _bandedCandidates already applies, and never
    // by the accounts this one attempt has tried. An account a 429 pushed this
    // request off holds whatever band it holds for everybody else.
    // Both models, because that filter is per-account and reads the
    // already-degraded argument: the band re-evaluates no degradation, so the
    // advisor term narrows the set and re-imposes nothing the caller dropped.
    // The provider comes from the walk in progress, as it does in _cursorKey; a
    // direct caller has none and means the default fleet. Kept inside the `&&`
    // rather than hoisted, so the knob-off path evaluates none of it.
    if (this.expiryRouting.enabled && !this._bandedCandidates(
      this._excludeOtherProviders(null, this._selectingProvider || DEFAULT_PROVIDER),
      model, advisorModel).includes(best)) return;
    // Strictly worse than what we are on: stay. Equal keeps the reset tiebreak
    // that got us here, and with expiry routing off every rank is absent and
    // equal, so this cannot fire at all.
    if (rankOf.get(best.index) > rankOf.get(current.index)) return;
    // Aiming, like every other cursor move: the reading was taken before this
    // function ran and is left where it is, so a request pushed off here and
    // failed back onto the same account still finds the roll waiting.
    this._setCurrent(best);
    this._beginRamp(best);
    console.log(`[TeamClaude] Account "${best.name}" session quota reset and weekly expires sooner — switching to it`);
  }

  /**
   * Consecutive silent probes before an account is treated as plan-less. At the
   * default 90s probe interval this is ~4.5 minutes, far below the hours or days
   * a lapsed subscription persists, and far above any single-probe hiccup.
   */
  static get PLAN_LESS_MIN_SILENT_PROBES() { return 3; }

  /**
   * True for a seat whose plan carries no quota buckets and is metered purely
   * in money — today Claude Enterprise's `enterprise_usage_based` seat tier,
   * read from the profile at login. Matched on the `usage_based` suffix so a
   * sibling tier of the same kind is recognised without a release.
   * @param {{ seatTier?: string | null } | null | undefined} account
   */
  static isUsageBasedSeat(account) {
    return /usage_based$/i.test(String(account?.seatTier || ''));
  }

  /** The local calendar day `now` falls in, as 'YYYY-MM-DD' (process time zone). */
  static spendDayKey(now = Date.now()) {
    const d = new Date(now);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  /**
   * Money this account has billed so far today, in minor units. 0 once the
   * tracked day is over, so midnight lifts a daily cap without waiting for the
   * next probe to notice.
   * @param {any} account
   * @param {number} [now]
   * @returns {number}
   */
  dailySpendMinor(account, now = Date.now()) {
    const t = account?.quota?.dailySpend;
    if (!t || t.day !== AccountManager.spendDayKey(now)) return 0;
    return t.spentMinor || 0;
  }

  /**
   * Whether accounts[].maxDailySpend is set and today's spend has reached it.
   * @param {any} account
   * @param {number} [now]
   * @returns {boolean}
   */
  _dailySpendCapReached(account, now = Date.now()) {
    const cap = account?.maxDailySpend;
    if (cap == null) return false;
    const exponent = account.quota?.dailySpend?.exponent ?? account.quota?.spend?.exponent ?? 2;
    return this.dailySpendMinor(account, now) >= Math.round(cap * 10 ** exponent);
  }

  /**
   * Whether a daily cap is set but spend has not been read recently enough to
   * enforce it (never, or more than SPEND_READING_STALE_MS ago).
   * @param {any} account
   * @param {number} [now]
   * @returns {boolean}
   */
  _dailySpendUnknown(account, now = Date.now()) {
    if (account?.maxDailySpend == null) return false;
    const seenAt = account.quota?.dailySpend?.seenAt;
    return typeof seenAt !== 'number' || now - seenAt > SPEND_READING_STALE_MS;
  }

  /**
   * Fold one month-to-date spend reading into the per-day tracker.
   *
   * The day's spend is the sum of INCREASES between consecutive readings since
   * local midnight. The very first reading is only a baseline: what was spent
   * earlier that day, before anything was watching, cannot be told apart from
   * what was spent earlier in the month, so it is not counted. A reading BELOW
   * the previous one is a billing-month rollover (everything in it is new
   * spend) only when the calendar month changed since the last reading or the
   * figure fell to under half; any other dip is a revision, and re-baselines
   * with nothing counted rather than charging the whole month to today. An increase straddling midnight counts toward the new day,
   * the side that keeps a cap conservative.
   *
   * Overshoot is bounded by one probe interval: spend is only visible through
   * the probe, so traffic between two readings is learned at the second.
   * @param {any} account
   * @param {number | null | undefined} usedMinor
   * @param {number} exponent
   * @param {number} [now]
   */
  _trackDailySpend(account, usedMinor, exponent, now = Date.now()) {
    if (typeof usedMinor !== 'number' || !Number.isFinite(usedMinor)) return;
    const q = account.quota;
    const today = AccountManager.spendDayKey(now);
    const t = q.dailySpend;
    if (!t || typeof t.lastUsedMinor !== 'number') {
      q.dailySpend = { day: today, spentMinor: 0, lastUsedMinor: usedMinor, exponent, seenAt: now };
      return;
    }
    const wasCapped = this._dailySpendCapReached(account, now);
    let delta;
    if (usedMinor >= t.lastUsedMinor) {
      delta = usedMinor - t.lastUsedMinor;
    } else {
      const prev = typeof t.seenAt === 'number' ? new Date(t.seenAt) : null;
      const cur = new Date(now);
      const monthChanged = !prev
        || prev.getMonth() !== cur.getMonth() || prev.getUTCMonth() !== cur.getUTCMonth();
      delta = (monthChanged || usedMinor < t.lastUsedMinor / 2) ? usedMinor : 0;
    }
    const base = t.day === today ? (t.spentMinor || 0) : 0;
    q.dailySpend = { day: today, spentMinor: base + delta, lastUsedMinor: usedMinor, exponent, seenAt: now };
    if (!wasCapped && this._dailySpendCapReached(account, now)) {
      console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" reached its daily spend cap: ${formatMoney({ usedMinor: q.dailySpend.spentMinor, limitMinor: Math.round(account.maxDailySpend * 10 ** exponent), currency: q.spend?.currency || null, exponent })} today; out of rotation until local midnight`);
    }
  }

  /**
   * True when an account looks like it carries no plan: every weekly bucket
   * unreported AND no 5h consumption visible.
   *
   * Unreported-ness alone is NOT sufficient and using it would be wrong. A
   * healthy account can report a null unified7d for long stretches while its
   * family or 5h buckets stay live — observed for ~1620 consecutive probes on a
   * real account in July 2026. Requiring ALL of them silent is what separates
   * "this plan doesn't expose that bucket" from "there is no plan".
   *
   * Guard: if NOTHING in the fleet reports, the quota probe has not run yet or
   * upstream is failing to report. That is not a fleet of cancelled
   * subscriptions, and excluding every account would empty the pool and fail
   * every request, so the check disables itself.
   *
   * The exclusion is deliberately SOFT — it lives in _isAvailable, which the
   * all-accounts-exhausted probe path deliberately bypasses. So a false
   * positive costs the account its place in normal selection, not its place in
   * the fleet: if everything else is unavailable it can still be chosen.
   */
  _isPlanLess(account) {
    const q = account?.quota;
    if (!q) return false;
    const silent = q.unified7d == null
      && q.unified7dFable == null
      && (q.unified5h == null || q.unified5h === 0);
    if (!silent) return false;
    // A usage-based seat (Claude Enterprise `seat_tier: enterprise_usage_based`)
    // has no plan buckets BY DESIGN: every bucket reads null and the seat is
    // metered entirely in money. Silence there means "billed, not bucketed",
    // the opposite of a lapsed plan, so it is exempt while billing is on or not
    // yet reported. Only an explicit "billing off" from the probe re-arms the
    // gate, and then correctly: no plan and no billing means it cannot serve.
    if (AccountManager.isUsageBasedSeat(account) && q.spend?.enabled !== false) return false;
    // Sustained, not instantaneous: only condemn an account after several
    // consecutive probes have come back silent. An account that has never been
    // probed has silentProbes 0 and is left alone.
    if ((account.silentProbes || 0) < AccountManager.PLAN_LESS_MIN_SILENT_PROBES) return false;
    return this.accounts.some(a => {
      const s = a.quota;
      if (!s) return false;
      return s.unified7d != null || s.unified7dFable != null
        || (s.unified5h != null && s.unified5h > 0);
    });
  }

  _isNearQuota(account, model = null) {
    const q = account.quota;
    this._clearExpiredQuotas(account);

    // Shared 5-hour bucket gates every request regardless of model.
    if (q.unified5h != null && q.unified5h >= this.thresholdFor('unified5h', account)) return true;

    // The HIGHER of the weekly bucket that GOVERNS this model and the shared
    // weekly one. Fable and Sonnet meter their own quota, so a spent Fable
    // bucket still bars only Fable and never an Opus or Sonnet request. But
    // family spend also meters into the shared bucket, so an account over its
    // overall cap is barred from the families too, which is what stops it
    // ratcheting further past that cap. When the family bucket isn't reported
    // (e.g. the plan doesn't expose it) the shared one answers alone.
    const weeklyVal = this._governingWeekly(account, model);
    if (weeklyVal != null && weeklyVal >= this.thresholdFor(this._weeklyBucketFor(model), account)) return true;

    // Standard quotas (API key accounts)
    if (q.tokensLimit != null && q.tokensRemaining != null) {
      const used = 1 - (q.tokensRemaining / q.tokensLimit);
      if (used >= this.thresholdFor('tokens', account)) return true;
    }

    if (q.requestsLimit != null && q.requestsRemaining != null) {
      const used = 1 - (q.requestsRemaining / q.requestsLimit);
      if (used >= this.thresholdFor('requests', account)) return true;
    }

    return false;
  }

  /**
   * Pick the best available account by selection order, WITHOUT mutating state:
   *   1. lowest `priority` value (operator-controlled; default 0, lower = preferred)
   *   2. under balanced routing with finalWindowHours > 0, an account whose
   *      governing weekly window resets within that window (and 5h < 0.90)
   *      sorts first; among final-window accounts, the sooner reset wins
   *   3. under balanced routing with usageSeatFirst, an available usage-based
   *      seat sorts next
   *   4. then the account with no known weekly limit — using it lets us
   *      discover its quota
   *   5. then the account with the most expiring quota (headroom per second
   *      until its window resets), when expiry routing is on
   *   6. then the account whose weekly limit expires soonest: that quota is
   *      closest to refreshing, so spending it first preserves accounts whose
   *      weekly window resets further out.
   * With expiry routing off, step 5 is absent for every account and this reduces
   * to the weekly-reset heuristic. Returns the account or null if none are
   * available. Step 5 generalises step 6: at equal headroom soonest reset is
   * highest pressure, and the two part only where a timestamp alone would rank a
   * nearly-drained account resetting in an hour over one holding 20x the quota
   * that expires in ten.
   * @param {Set<number>|null} [exclude]
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @param {any} [current]
   * @returns {any}
   */
  _pickBestAvailable(exclude = null, model = null, advisorModel = null, current = null) {
    let best = null;
    let bestPriority = Infinity;
    let bestFinal = Infinity;
    let bestSeat = Infinity;
    let bestSharedReset = Infinity;
    let bestPressure = Infinity;
    let bestReset = Infinity;

    const candidates = this._bandedCandidates(exclude, model, advisorModel);
    // One clock for every candidate, as in _pickLeastLoaded.
    const now = Date.now();
    const pressures = this._rankedPressures(candidates, model, now);
    candidates.forEach((account, i) => {
      const priority = account.priority || 0;
      const finalKey = this._inFinalWindow(account, { current, now }) ? 0 : 1;
      const seatKey = this._isSeatFirst(account, now) ? 0 : 1;
      const sharedReset = this._governingWindow(account, null).resetAt ?? Infinity;
      const pressure = pressures[i];
      // Rank by the reset of the weekly window that governs THIS model (Fable and
      // Sonnet have their own, and a family can be metered by a learned scoped
      // bucket), so a Fable request spends the account whose Fable window
      // refreshes soonest while preserving accounts that reset later for
      // Opus/Sonnet. Unknown reset sorts first so we probe and fill it in.
      const weeklyReset = this._rankedReset(account, model);
      const better = priority !== bestPriority ? priority < bestPriority
        : finalKey !== bestFinal ? finalKey < bestFinal
        : finalKey === 0 && sharedReset !== bestSharedReset ? sharedReset < bestSharedReset
        : seatKey !== bestSeat ? seatKey < bestSeat
        : pressure !== bestPressure ? pressure < bestPressure
        : weeklyReset < bestReset;
      if (better) {
        bestPriority = priority;
        bestFinal = finalKey;
        bestSeat = seatKey;
        bestSharedReset = sharedReset;
        bestPressure = pressure;
        bestReset = weeklyReset;
        best = account;
      }
    });
    return best;
  }

  /**
   * Select the active account up front (e.g. on daemon launch, once persisted
   * quota has been restored) so we start on the highest-priority / soonest-
   * resetting account instead of blindly on index 0. Mirrors rotation order.
   * Returns the chosen account, or the existing current one if none are
   * available (the server still starts; requests 429 until a window resets).
   */
  selectActiveAccount() {
    this.refreshExpiredQuotas(); // drop any restored windows that already expired
    const best = this._pickBestAvailable();
    if (!best) return this.accounts[this.currentIndex] || null;
    this._setCurrent(best);
    this._beginRamp(best);
    best.probing = best.quota.unified7dReset == null;
    const wk = best.quota.unified7d != null
      ? `${(best.quota.unified7d * 100).toFixed(1)}% weekly used`
      : 'weekly quota unknown';
    console.log(`[TeamClaude] Starting on account "${best.name}" (priority ${best.priority || 0}, ${wk})`);
    return best;
  }

  _selectNext(exclude = null, model = null, advisorModel = null, preselected = null) {
    // When a caller has already tested and selected a candidate (such as margin
    // preemption in _select), preselected is accepted directly so an intervening
    // state change (e.g. throttle expiring between preemption check and cursor move)
    // cannot divert the cursor onto an account with an untested W gap (D4 precondition 4).
    const provider = this._selectingProvider || (this.accounts[this.currentIndex] ? providerOf(this.accounts[this.currentIndex]) : DEFAULT_PROVIDER);
    const currentIdx = this._currentIndexForProvider(provider);
    const current = currentIdx != null ? this.accounts[currentIdx] : (this.accounts[this.currentIndex] ?? null);
    const best = preselected ?? this._pickBestAvailable(exclude, model, advisorModel, current);
    if (best) {
      const previous = this._previousCursor(model, advisorModel);
      const switched = previous != null && previous !== best.index;
      // A model-scoped exclusion — the current account serves everything but
      // this request (family bucket, cap, route, or the advisor's family) —
      // diverts this request alone. The global cursor stays: the account was
      // chosen, often by hand for a weekly window about to lapse, to be spent by
      // what it can serve, and moving the whole fleet off it for one family's
      // sake undid that on the next request (#276).
      //
      // Through _setCurrent, so a move that DOES happen still records the
      // rollover baseline and ramp bookkeeping the expiry machinery reads.
      // Read before the move: the diversion log names the account being diverted
      // FROM, and _setCurrent would already have changed it.
      const current = this.accounts[this.currentIndex];
      const scoped = this._currentBarredOnlyFor(model, advisorModel, exclude);
      if (!scoped) this._setCurrent(best);
      // If we switched to an account whose weekly quota is still unknown, flag
      // it so we re-evaluate once that quota is learned (see updateQuota).
      best.probing = best.quota.unified7dReset == null;
      if (switched) {
        this._beginRamp(best);
        console.log(scoped
          ? `[TeamClaude] Diverting "${safeLine(model, 64)}" to "${best.name}" — "${current.name}" cannot serve it`
          : `[TeamClaude] Switched to account "${best.name}"`);
      }
      return best;
    }

    // All accounts unavailable — find the one that resets soonest
    let soonestAccount = null;
    let soonestTime = Infinity;

    for (const account of this.accounts) {
      if (exclude?.has(account.index)) continue;
      // Never resurrect a hard-state account: `disabled` is an operator decision
      // and `error` means the token is broken (needs re-login). Selecting either
      // here would send a live request on an account that must not be used and,
      // below, silently clear its throttle/error state. (Mirrors _isAvailable.)
      if (account.disabled || account.status === 'error') continue;
      // A routed/owned model must not fall back to an ineligible account —
      // neither the executor's nor an advisor's.
      if (model && !this._routeAllows(account, model)) continue;
      if (advisorModel && !this._routeAllows(account, advisorModel)) continue;
      if (advisorModel && this._modelWeeklyExhausted(account, advisorModel)) continue;
      const resetTime = account.rateLimitedUntil
        || account.quota.unified5hReset
        || account.quota.unified7dReset
        || (account.quota.resetsAt ? new Date(account.quota.resetsAt).getTime() : null);

      if (resetTime && resetTime < soonestTime) {
        soonestTime = resetTime;
        soonestAccount = account;
      }
    }

    if (soonestAccount && soonestTime <= Date.now()) {
      soonestAccount.status = 'active';
      soonestAccount.rateLimitedUntil = null;
      this._setCurrent(soonestAccount);
      this._beginRamp(soonestAccount);
      console.log(`[TeamClaude] Account "${soonestAccount.name}" reset, switching to it`);
      return soonestAccount;
    }

    return null;
  }

  /**
   * Update an account's quota tracking from upstream response headers.
   */
  /**
   * Apply a Codex response's rate-limit headers.
   *
   * Only fields the response actually stated are assigned: a reading that a
   * given response did not carry must not blank what we already knew, and the
   * catalog fetch carries none at all.
   */
  _updateCodexQuota(account, headers) {
    const parsed = parseCodexQuota(headers);
    const observed = new Set();
    // Header-derived strings are rendered into status and logs, so they are
    // stripped and bounded here rather than trusted from a third-party upstream.
    const plan = parseCodexPlanType(headers);
    if (plan) account.quota.planType = safeLine(plan, 64);

    if (parsed.unified5h != null) account.quota.unified5h = parsed.unified5h;
    if (parsed.unified7d != null) {
      account.quota.unified7d = parsed.unified7d;
      observed.add('unified7d');
    }
    if (parsed.unified5hReset != null) account.quota.unified5hReset = parsed.unified5hReset;
    if (parsed.unified7dReset != null) account.quota.unified7dReset = parsed.unified7dReset;

    // A model-scoped weekly bucket is the counterpart of Anthropic's `7d_oi`
    // Fable bucket: it rides only on responses for that model, so stamp when
    // the reading was taken. That timestamp is what lets a spent bucket be
    // revalidated instead of sealing the account out of the family forever.
    //
    // The slugs are header NAMES, so an upstream can mint as many as it likes;
    // a response never legitimately names more than a handful of families, so
    // the table is capped and the reading not refreshed longest ago makes room.
    const buckets = (account.quota.codexModelBuckets ??= {});
    for (const bucket of parsed.modelBuckets || []) {
      const slug = safeLine(bucket.slug, 64);
      if (!slug) continue;
      if (!(slug in buckets)) {
        while (Object.keys(buckets).length >= MAX_CODEX_MODEL_BUCKETS) {
          const stalest = Object.entries(buckets).sort((a, b) => a[1].seenAt - b[1].seenAt)[0][0];
          delete buckets[stalest];
        }
      }
      buckets[slug] = {
        name: safeLine(bucket.name, 64),
        utilization: bucket.utilization,
        resetAt: bucket.resetAt,
        seenAt: Date.now(),
      };
    }

    // Same handshake as the Anthropic path: the first response that reveals a
    // weekly limit ends probing and asks selection to re-evaluate.
    if (account.probing && account.quota.unified7dReset != null) {
      account.probing = false;
      account.requalify = true;
      console.log(`[TeamClaude] Learned weekly quota for "${safeLine(account.name, 64)}", re-evaluating selection`);
    }

    this._observeBurnRate(account, observed);

    account.usage.totalRequests++;
    account.usage.lastUsed = new Date().toISOString();

    if (this._isNearQuota(account)) {
      const pct = account.quota.unified7d != null ? Math.round(account.quota.unified7d * 100) : null;
      console.log(`[TeamClaude] "${safeLine(account.name, 64)}" near weekly quota${pct == null ? '' : ` (${pct}%)`}`);
    }
  }

  updateQuota(accountIndex, headers) {
    const account = this.accounts[accountIndex];
    if (!account) return;

    // Codex reports the same information under its own header names, so it is
    // normalised into the very fields the Anthropic path fills. Everything
    // downstream — the switch threshold, reset countdowns, the TUI bars — then
    // works unchanged rather than needing a parallel Codex-shaped path.
    if (providerOf(account) === 'codex') {
      this._updateCodexQuota(account, headers);
      return;
    }

    const observed = new Set();
    // Unified rate limits (Claude Max)
    const u5h = parseFloat(headers['anthropic-ratelimit-unified-5h-utilization']);
    const u7d = parseFloat(headers['anthropic-ratelimit-unified-7d-utilization']);
    if (!isNaN(u5h)) account.quota.unified5h = u5h;
    if (!isNaN(u7d)) {
      account.quota.unified7d = u7d;
      observed.add('unified7d');
    }

    // A reset that does not parse is treated as absent, never stored: parseInt
    // of a non-numeric value is NaN, and `now >= NaN` is false forever, so a
    // NaN reset would leave the bucket unclearable and park the account until
    // the next valid response (a third-party upstream can send anything here).
    const r5h = resetHeaderMs(headers['anthropic-ratelimit-unified-5h-reset']);
    const r7d = resetHeaderMs(headers['anthropic-ratelimit-unified-7d-reset']);
    if (r5h != null) account.quota.unified5hReset = r5h;
    if (r7d != null) account.quota.unified7dReset = r7d;

    // Model-scoped weekly bucket — surfaced in headers as `7d_oi` ("7-day,
    // overage included"). On current subscription plans this is the Fable weekly
    // limit (it correlates with the usage endpoint's Fable-scoped weekly bucket).
    // Utilization here is already a 0-1 fraction (can exceed 1 when in overage).
    // These headers ride on Fable responses only, so stamp when the reading was
    // taken: that timestamp is what lets a spent reading be revalidated instead
    // of sealing the account out of the family forever (see _clearExpiredQuotas).
    const u7dOi = parseFloat(headers['anthropic-ratelimit-unified-7d_oi-utilization']);
    if (!isNaN(u7dOi)) {
      account.quota.unified7dFable = u7dOi;
      account.quota.unified7dFableSeenAt = Date.now();
      observed.add('unified7dFable');
    }
    const r7dOi = resetHeaderMs(headers['anthropic-ratelimit-unified-7d_oi-reset']);
    if (r7dOi != null) account.quota.unified7dFableReset = r7dOi;

    // We switched to this account to discover its weekly quota; now that we
    // know it, flag for re-evaluation so selection can pick the best account.
    if (account.probing && account.quota.unified7dReset != null) {
      account.probing = false;
      account.requalify = true;
      console.log(`[TeamClaude] Learned weekly quota for "${safeLine(account.name, 64)}", re-evaluating selection`);
    }

    // `unified-status` is upstream's verdict on THIS response. A family-cap 429
    // (Fable's `7d_oi` bucket spent) carries `rejected` too, while the shared
    // `5h` and `7d` statuses on the same response still say `allowed`. The
    // family bucket already bars the account for that family (the `7d_oi`
    // reading above, checked by _isNearQuota), and server.js classifies the
    // same 429 as family-only for its retry. Storing the verdict as-is parked
    // the whole account for statusStaleMs after every Fable-cap hit, so haiku
    // and Opus requests failed over as well. When the response says which
    // shared buckets allowed, believe them: a rejection none of them signed is
    // the family's, and the family bucket is its signal.
    const uStatus = headers['anthropic-ratelimit-unified-status'];
    if (uStatus) {
      const s5h = headers['anthropic-ratelimit-unified-5h-status'];
      const s7d = headers['anthropic-ratelimit-unified-7d-status'];
      const sharedSaidAllowed = (s5h || s7d) && s5h !== 'rejected' && s7d !== 'rejected';
      // Rendered into status output, so stripped and bounded like every other
      // header-derived string.
      account.quota.unifiedStatus = uStatus === 'rejected' && sharedSaidAllowed ? 'allowed' : safeLine(uStatus, 32);
      account.quota.unifiedStatusSeenAt = Date.now();
    }

    // Standard rate limits (API key accounts)
    const tokensLimit = parseInt(headers['anthropic-ratelimit-tokens-limit'], 10);
    const tokensRemaining = parseInt(headers['anthropic-ratelimit-tokens-remaining'], 10);
    const tokensReset = headers['anthropic-ratelimit-tokens-reset'];
    const requestsLimit = parseInt(headers['anthropic-ratelimit-requests-limit'], 10);
    const requestsRemaining = parseInt(headers['anthropic-ratelimit-requests-remaining'], 10);
    const requestsReset = headers['anthropic-ratelimit-requests-reset'];

    if (!isNaN(tokensLimit)) account.quota.tokensLimit = tokensLimit;
    if (!isNaN(tokensRemaining)) account.quota.tokensRemaining = tokensRemaining;
    if (!isNaN(requestsLimit)) account.quota.requestsLimit = requestsLimit;
    if (!isNaN(requestsRemaining)) account.quota.requestsRemaining = requestsRemaining;

    // Kept as the RFC 3339 string upstream sent (status renders it), but only
    // one that parses: _clearExpiredQuotas compares `new Date(resetsAt)`, and an
    // unparseable value would never compare true and never clear.
    const resetsAt = resetTimestamp(tokensReset) ?? resetTimestamp(requestsReset);
    if (resetsAt != null) account.quota.resetsAt = resetsAt;

    this._observeBurnRate(account, observed);

    account.usage.totalRequests++;
    account.usage.lastUsed = new Date().toISOString();

    // Log when approaching quota
    if (this._isNearQuota(account)) {
      const pct = account.quota.unified7d != null
        ? (account.quota.unified7d * 100).toFixed(1)
        : account.quota.tokensLimit
          ? ((1 - account.quota.tokensRemaining / account.quota.tokensLimit) * 100).toFixed(1)
          : '?';
      console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" at ${pct}% usage — will switch on next request`);
    }
  }

  /**
   * Feed only weekly windows refreshed by this response to the burn learner.
   *
   * Called from all three paths that learn a utilization — response headers
   * (Anthropic and Codex) and the background usage probe — rather than from
   * selection, because a cached family value in a shared-only response is not a
   * fresh observation and must not close or rebaseline that family's sample.
   */
  _observeBurnRate(account, buckets) {
    if (!account) return;
    const q = account.quota;
    const now = Date.now();
    for (const bucket of buckets || []) {
      const scoped = bucket.startsWith('scoped:')
        ? q.scopedWeekly?.[bucket.slice('scoped:'.length)]?.utilization
        : q[bucket];
      if (scoped != null) {
        this.burnRateLearner.observeUtilization(account.index, bucket, scoped, now);
      }
    }
  }

  /**
   * Update cumulative token usage from response body data.
   */
  updateUsage(accountIndex, inputTokens, outputTokens) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    if (inputTokens) account.usage.totalInputTokens += inputTokens;
    if (outputTokens) account.usage.totalOutputTokens += outputTokens;
  }

  /**
   * Record one upstream usage report against the account that served it and the
   * session that asked for it.
   *
   * Separate from `updateUsage` rather than folded into it: that one is on the
   * path every existing caller and test already drives, and this adds a second
   * scope (the session) whose lifetime is not the account's. Keeping them apart
   * means nothing that reads the account totals changes behaviour here.
   *
   * Nothing routes on any of this. Both the account totals and the per-session
   * ones are published for an operator to read and are not consulted by
   * selection.
   */
  recordTokenUsage(accountIndex, sessionId, model, usage, sessionKey = null) {
    if (!usage) return;
    // Opt-in adaptive cache-TTL rule learns from every settled response.
    // Only responses a TTL decision was made for (Anthropic bodies), timed from
    // the request's start.
    if (sessionKey?.session && sessionKey.ttlReason != null) {
      observeUsage({ session: sessionKey.session, model, usage, now: Number.isFinite(sessionKey.reqStartMs) ? sessionKey.reqStartMs : Date.now() });
    }
    // Opt-in per-response ledger (TEAMCLAUDE_USAGE_LOG; src/cache-ttl.js).
    if (process.env.TEAMCLAUDE_USAGE_LOG) {
      const acct = this.accounts[accountIndex];
      const bucket = this._weeklyBucketFor(model);
      appendUsageLog({ account: acct?.name, bucket, model, sessionKey, usage, util7d: acct?.quota?.unified7d, bucketUtil: acct?.quota?.[bucket] });
    }
    // The same resolver routing uses, so a token total and a routing decision
    // agree about which family a request belonged to. Resolved here rather than
    // at the call sites: they parse a wire format and have no business knowing
    // about quota buckets.
    //
    // It follows that `unified7d` is not "Opus": it is the shared weekly bucket,
    // so Opus, Haiku and any model this cannot classify (absent, empty or
    // unrecognised) all land there together, exactly as they are all gated
    // there. A per-family figure is only as separable as the quota is.
    const bucket = this._weeklyBucketFor(model);
    const account = this.accounts[accountIndex];
    if (account) {
      const read = Number.isFinite(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : 0;
      const creation = Number.isFinite(usage.cache_creation_input_tokens) ? usage.cache_creation_input_tokens : 0;
      account.usage.totalCacheReadTokens += read;
      account.usage.totalCacheCreationTokens += creation;
      const per = account.usage.byBucket[bucket]
        || (account.usage.byBucket[bucket] = { cacheReadTokens: 0, cacheCreationTokens: 0 });
      per.cacheReadTokens += read;
      per.cacheCreationTokens += creation;
    }
    // A request with no session id (or one the tracker has forgotten) is still a
    // real spend by the account, so the two scopes are recorded independently.
    this.sessionTracker.recordTokens(sessionId, bucket, usage);
  }

  /**
   * Enable or disable an account. A disabled account is skipped by rotation
   * until re-enabled. Re-enabling also clears a stuck 'error' state (and any
   * lingering rate-limit hold) so the account is retried immediately.
   */
  setDisabled(accountIndex, disabled) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    account.disabled = disabled;
    if (!disabled && account.status === 'error') {
      account.status = 'active';
      account.rateLimitedUntil = null;
      // Operator escape hatch: re-enabling is an explicit "try this again", so
      // drop the dead-token guard too — otherwise the account would come back
      // active but never attempt a refresh (see ensureTokenFresh).
      account._deadRefreshToken = null;
      console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" re-enabled — clearing error state`);
    }
  }

  /**
   * Apply quota learned from the OAuth usage endpoint (the background probe).
   * Updates utilization/reset for the 5h, 7d, Sonnet-7d, and Fable-7d buckets WITHOUT
   * touching usage counters — a probe is not real client traffic.
   */
  applyUsageData(accountIndex, usage) {
    const account = this.accounts[accountIndex];
    // A failed probe carries no readings. Treating one as data would let a
    // transient HTTP error clear a bucket below.
    if (!account || !usage || usage.error) return;
    const q = account.quota;
    const observed = new Set();

    if (usage.fiveHour) {
      if (usage.fiveHour.utilization != null) q.unified5h = usage.fiveHour.utilization;
      if (usage.fiveHour.resetAt != null) q.unified5hReset = usage.fiveHour.resetAt;
    }
    if (usage.sevenDay) {
      if (usage.sevenDay.utilization != null) {
        q.unified7d = usage.sevenDay.utilization;
        observed.add('unified7d');
      }
      if (usage.sevenDay.resetAt != null) q.unified7dReset = usage.sevenDay.resetAt;
    }

    // The family buckets carry a "last confirmed" stamp (see _clearExpiredQuotas).
    // A probe is upstream evidence just like a response header, so it refreshes
    // the stamp — this is the one path that can correct a spent family reading
    // without spending quota, which is why enabling the probe sidesteps the
    // staleness problem entirely.
    //
    // For that to hold, a probe has to be able to say "no such cap" as well as
    // "this much of it is spent". A successful probe that reports a family it
    // once reported is upstream retiring that cap (or the window never having
    // started), and leaving the old number in place would keep gating on a limit
    // that is no longer there — the exact seal-in #167 described, surviving in
    // the path meant to be its escape hatch. So a family MISSING from a payload
    // that enumerated this account's scoped weekly caps is cleared. A payload
    // that carried no such enumeration proves nothing and changes nothing.
    //
    // The reported reset is taken verbatim, null included: an unstarted window
    // has no reset, and keeping a stale one (copied from the shared weekly
    // bucket by the header path) both misdates the bar and misranks the account.
    const now = Date.now();
    for (const { key, label, usageKey } of FAMILY_WEEKLY_BUCKETS) {
      const bucket = usage[usageKey];
      const wasSpent = q[key] != null && q[key] >= this.thresholdFor(key, account);
      if (bucket && bucket.utilization != null) {
        q[key] = bucket.utilization;
        q[`${key}Reset`] = bucket.resetAt ?? null;
        q[`${key}SeenAt`] = now;
        observed.add(key);
      } else if (!bucket && usage.scopedWeeklyListed) {
        q[key] = null;
        q[`${key}Reset`] = null;
        q[`${key}SeenAt`] = null;
      } else {
        continue;
      }
      // Worth a line: the account was refusing this family and is not any more.
      if (wasSpent && !(q[key] != null && q[key] >= this.thresholdFor(key, account))) {
        console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" ${label} weekly quota confirmed available by probe`);
      }
    }
    // Families beyond the two with dedicated fields. Replaced wholesale rather
    // than merged: a bucket that has dropped out of the payload no longer
    // applies, and keeping a remembered copy would gate on a limit that upstream
    // has stopped reporting.
    if (usage.scopedWeekly) {
      q.scopedWeekly = { ...usage.scopedWeekly };
      for (const [family, bucket] of Object.entries(usage.scopedWeekly)) {
        if (bucket?.utilization != null) observed.add(`scoped:${family}`);
      }
    }
    // A probe provides fresh utilization points without spending quota itself.
    // Feed only the windows actually present in this payload.
    this._observeBurnRate(account, observed);

    // Paid overage. Replaced wholesale like the buckets above, and announced
    // once on the transition into billing: an account that starts drawing real
    // money is the one usage change an operator cannot infer from the bars.
    if (usage.spend) {
      const was = q.spend;
      q.spend = { ...usage.spend };
      this._trackDailySpend(account, q.spend.usedMinor, q.spend.exponent ?? 2);
      if (q.spend.enabled && !was?.enabled) {
        console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" can bill real money past its plan limits (extra usage is enabled upstream)`);
      }
      const spentNow = (q.spend.usedMinor || 0) > 0;
      if (spentNow && !((was?.usedMinor || 0) > 0)) {
        console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" has started spending real money: ${formatMoney(q.spend)}`);
      }
    }

    // Track consecutive probes that came back completely silent. This is what
    // makes the plan-less check SUSTAINED rather than instantaneous, and the
    // distinction matters: an account that has simply never been probed yet — a
    // freshly added one, or the whole fleet right after a restart — is silent
    // for entirely innocent reasons. Judging on a single observation would
    // exclude it during the window before its first probe lands.
    if (q.unified7d == null && q.unified7dFable == null
        && (q.unified5h == null || q.unified5h === 0)) {
      account.silentProbes = (account.silentProbes || 0) + 1;
    } else {
      account.silentProbes = 0;
    }

    // If we just learned this account's weekly window while probing, re-evaluate
    // selection (same path as learning it from a live response).
    if (account.probing && q.unified7dReset != null) {
      account.probing = false;
      account.requalify = true;
    }
  }

  /** Apply a read-only Codex `/wham/usage` reading without counting traffic. */
  applyCodexUsageData(accountIndex, usage) {
    const account = this.accounts[accountIndex];
    if (!account || !usage || usage.error) return;
    // The Codex-learned fields below are written here for the first time, so the
    // empty-quota shape does not carry them. See CodexLearnedQuota.
    /** @type {typeof account.quota & CodexLearnedQuota} */
    const q = account.quota;
    if (usage.fiveHour) {
      q.unified5h = usage.fiveHour.utilization;
      q.unified5hReset = usage.fiveHour.resetAt ?? null;
    }
    if (usage.sevenDay) {
      q.unified7d = usage.sevenDay.utilization;
      q.unified7dReset = usage.sevenDay.resetAt ?? null;
    }
    if (usage.planType) q.planType = safeLine(usage.planType, 64);
    // Stamped, because nothing else refreshes it: a payload that mentions no
    // credits leaves the last reading alone rather than blanking it, so the
    // age is the only thing that says how much the number is worth.
    if (usage.resetCredits) q.resetCredits = { ...usage.resetCredits, seenAt: Date.now() };
    if (Array.isArray(usage.modelBuckets)) {
      q.codexModelBuckets = Object.fromEntries(usage.modelBuckets.slice(0, MAX_CODEX_MODEL_BUCKETS)
        .filter(bucket => bucket?.slug)
        .map(bucket => [safeLine(bucket.slug, 64), {
          name: safeLine(bucket.name || bucket.slug, 64),
          utilization: bucket.utilization,
          resetAt: bucket.resetAt ?? null,
          seenAt: Date.now(),
        }]));
    }
    if (account.probing && q.unified7dReset != null) {
      account.probing = false;
      account.requalify = true;
    }
  }

  /** Apply subscription metadata learned from the OAuth profile endpoint. */
  applyProfileData(accountIndex, profile) {
    const account = this.accounts[accountIndex];
    if (!account || !profile || profile.error) return;
    for (const field of ['organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro']) {
      if (profile[field] != null) account[field] = profile[field];
    }
  }

  /**
   * Store a backend account's own quota reading (see backend-quota.js). Kept
   * separate from the unified buckets: those are Anthropic's utilization model,
   * while this is whatever the provider publishes about itself.
   */
  applyBackendQuota(accountIndex, reading) {
    const account = this.accounts[accountIndex];
    if (!account || !reading || reading.error) return;
    account.quota.backend = reading;
  }

  /**
   * Mark an account as rate-limited for a given duration.
   */
  markRateLimited(accountIndex, retryAfterSeconds) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    // Same guard as pauseAccount: a NaN hold would throttle the account with a
    // rateLimitedUntil that never compares as expired.
    if (!Number.isFinite(retryAfterSeconds) || retryAfterSeconds <= 0) return;
    account.status = 'throttled';
    account.rateLimitedUntil = Date.now() + (retryAfterSeconds * 1000);
    // Marks when the hold was (re-)armed: a revalidation probe is allowed only
    // after throttleProbeFloorMs from here, so a probe that 429s again pushes
    // the next probe out by a full floor rather than hammering upstream.
    account.throttledAt = Date.now();
    if (AccountManager.isUsageBasedSeat(account)) {
      account.seatHoldUntil = Date.now() + SEAT_THROTTLE_HOLD_MS;
    }
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" rate limited for ${retryAfterSeconds}s`);
  }

  /**
   * Clear a rate-limit hold after live proof it no longer binds: any non-429
   * upstream response on a throttled account (a revalidation probe reaching
   * here, or a hold armed moments before traffic resumed). No-op otherwise.
   */
  clearRateLimited(accountIndex) {
    const account = this.accounts[accountIndex];
    if (!account || account.status !== 'throttled') return;
    account.status = 'active';
    account.rateLimitedUntil = null;
    account.throttledAt = null;
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" revalidated — rate limit no longer applies, back in rotation`);
  }

  /**
   * Ensure an OAuth account's token is fresh, refreshing if needed.
   * Pass force=true to refresh regardless of expiry (e.g. after a 401).
   * Concurrent calls for the same account coalesce into a single refresh.
   */
  async ensureTokenFresh(accountIndex, force = false) {
    const account = this.accounts[accountIndex];
    // A third-party backend (`upstream` set) carries a DIFFERENT provider's
    // credential; the token endpoint here is Anthropic's, so refreshing would
    // hand that credential to a party it was never issued for. The prober and
    // the warmer already draw this line; this is the third caller that reaches
    // a credential, and the one the send path and the 401 retry go through.
    if (!account || account.type !== 'oauth' || !account.refreshToken || account.upstream) return;

    // Dead-token guard: a refresh token upstream already rejected (invalid_grant)
    // will be rejected every time, so retrying it only floods the OAuth endpoint
    // — observed live: 287 identical invalid_grant calls after two accounts' tokens
    // were invalidated (a `/login` elsewhere rotates the token and kills the copy
    // teamclaude holds). Paths that bypass availability checks keep calling this
    // (the quota prober refreshes every OAuth account regardless of status, and a
    // pinned request reaches here without _isAvailable), so marking the account
    // 'error' alone does not stop the retries. Keyed on the token VALUE, not the
    // status: the moment a DIFFERENT refresh token arrives (re-login, config
    // reload, updateAccountTokens) the guard lifts on its own.
    //
    // While it holds, the account must also READ as needing a re-login. A
    // re-import can hand updateAccountTokens a new access token alongside the
    // same dead refresh token; that path resets status to 'active', so without
    // this the access token's 401 would force a refresh that silently does
    // nothing here and the retry would relay the 401 to the client instead of
    // rotating to another account.
    if (account._deadRefreshToken && account._deadRefreshToken === account.refreshToken) {
      if (account.status !== 'error') {
        account.status = 'error';
        console.error(`[TeamClaude] Account "${safeLine(account.name, 64)}" still holds a rejected refresh token — run: teamclaude login`);
      }
      return;
    }

    if (!force && !isTokenExpiringSoon(account.expiresAt)) return;

    // A forced refresh answers a 401, but 401s arrive in bursts: every request
    // already in flight when the token went bad comes back rejected, and each
    // one would force its own refresh. Coalescing only covers refreshes that
    // OVERLAP — these arrive staggered, so they would rotate the refresh-token
    // family once per request and make the proxy the very "other holder
    // rotating the family" that causes this failure in the first place. A 401
    // for a token minted moments ago is stale news from a request sent before
    // the refresh landed, so trust the new token and let the caller retry with
    // it. Only an expiry-driven refresh (force=false) bypasses this — it isn't
    // reacting to a response and can't stampede.
    if (force && account._lastRefreshAt !== null
        && Date.now() - account._lastRefreshAt < this._forcedRefreshFloorMs) {
      return;
    }

    // Coalesce concurrent refreshes
    if (account._refreshPromise) return account._refreshPromise;

    account._refreshPromise = (async () => {
      console.log(`[TeamClaude] Refreshing token for account "${safeLine(account.name, 64)}"...`);
      // The token we SEND, captured before the await. A config reload or
      // `teamclaude import` (updateAccountTokens) can install newer tokens while
      // the grant is in flight; reading `account.refreshToken` afterwards would
      // attribute this call's outcome to the wrong token — marking the freshly
      // imported one dead on invalid_grant (locking the account out until a
      // re-login), or overwriting it with a result minted from the old family.
      const sent = account.refreshToken;
      try {
        // Each provider mints tokens at its own endpoint with its own client
        // id, so the grant is dispatched by provider. Both return the same
        // { accessToken, refreshToken, expiresAt } shape, which is what lets
        // everything downstream stay provider-agnostic.
        const newTokens = await (providerOf(account) === 'codex'
          ? this._codexRefreshFn(sent)
          : this._refreshFn(sent));
        if (account.refreshToken !== sent) {
          console.log(`[TeamClaude] Discarding refresh result for account "${safeLine(account.name, 64)}" — its tokens were replaced while the refresh was in flight`);
          return;
        }
        account.credential = newTokens.accessToken;
        account.refreshToken = newTokens.refreshToken;
        account.expiresAt = newTokens.expiresAt;
        account._lastRefreshAt = Date.now();
        account._deadRefreshToken = null; // this token works; clear any stale guard
        console.log(`[TeamClaude] Token refreshed for account "${safeLine(account.name, 64)}"`);
        this._onTokenRefresh?.(accountIndex, newTokens);
      } catch (err) {
        console.error(`[TeamClaude] Token refresh failed for "${safeLine(account.name, 64)}": ${err.message}`);
        // Reserve 'error' (which drops the account from rotation until re-login)
        // for a GENUINE auth rejection: the refresh token itself is no longer
        // valid — revoked, or invalidated by an account/plan migration. A
        // transient failure (network, 5xx, timeout) must NOT sideline a healthy
        // account: keep its current token and retry on the next request. This is
        // what kept accounts wrongly "errored" after a momentary refresh blip.
        const isAuthRejection = err.status === 400 || err.status === 401 || err.status === 403;
        if (isAuthRejection) {
          // Remember WHICH token was rejected so we stop re-sending it (see the
          // dead-token guard above). A transient failure deliberately does not
          // arm this — that token may still be good. The token that was SENT,
          // not whatever the account holds now: the guard compares by value, so
          // a token imported mid-refresh stays untouched and gets its own try.
          account._deadRefreshToken = sent;
          if (account.refreshToken !== sent) {
            console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" received new tokens while its old refresh token was being rejected — keeping the new ones`);
            return;
          }
          account.status = 'error';
          console.error(`[TeamClaude] Account "${safeLine(account.name, 64)}" needs re-login (refresh token rejected) — run: teamclaude login`);
        }
      } finally {
        account._refreshPromise = null;
      }
    })();

    return account._refreshPromise;
  }

  /**
   * Set a callback to persist refreshed tokens to config.
   */
  onTokenRefresh(callback) {
    this._onTokenRefresh = callback;
  }

  /**
   * Take an account out of rotation because upstream rejected its credential
   * and nothing in this process can repair it. `error` is the state selection
   * already skips and status already explains ("needs re-login"); a reload that
   * brings a new credential, or re-enabling the account, clears it.
   *
   * @param {number} accountIndex
   * @param {string} why  one clause for the log line
   */
  markCredentialRejected(accountIndex, why) {
    const account = this.accounts[accountIndex];
    if (!account || account.status === 'error') return;
    account.status = 'error';
    const remedy = account.type === 'oauth' ? 'run: teamclaude login' : 'check the key in the config';
    console.error(`[TeamClaude] Account "${safeLine(account.name, 64)}" taken out of rotation: ${why} — ${remedy}`);
  }

  /**
   * Update a specific account's OAuth tokens (e.g. after intercepting a token refresh).
   * @param {number} accountIndex
   * @param {{ accessToken?: string, refreshToken?: string, expiresAt?: number }} tokens
   */
  updateAccountTokens(accountIndex, { accessToken, refreshToken, expiresAt }) {
    const account = this.accounts[accountIndex];
    if (!account || account.type !== 'oauth') return;

    account.credential = accessToken;
    if (refreshToken) account.refreshToken = refreshToken;
    account.expiresAt = expiresAt;
    if (account.status === 'error') account.status = 'active';
    console.log(`[TeamClaude] Updated tokens for account "${safeLine(account.name, 64)}"`);
    this._onTokenRefresh?.(accountIndex, {
      accessToken,
      refreshToken: account.refreshToken,
      expiresAt: account.expiresAt,
    });
  }

  /**
   * Add a new account at runtime.
   */
  addAccount(acctData) {
    const index = this.accounts.length;
    this.accounts.push(makeAccount(acctData, index));
    return index;
  }

  /**
   * Remove an account by index.
   */
  removeAccount(index) {
    if (index < 0 || index >= this.accounts.length) return;
    const before = this.accounts[this.currentIndex] ?? null;
    this.accounts.splice(index, 1);
    this.accounts.forEach((a, i) => a.index = i);
    if (this.currentIndex >= this.accounts.length) {
      this.currentIndex = Math.max(0, this.accounts.length - 1);
    } else if (this.currentIndex > index) {
      this.currentIndex--;
    }
    // Keep route pins pointing at the right account after the index shift: drop a
    // pin on the removed account, decrement pins that sat above it.
    for (const [name, idx] of [...this.routePins.entries()]) {
      if (idx === index) this.routePins.delete(name);
      else if (idx > index) this.routePins.set(name, idx - 1);
    }
    // Same for the selection cursors: a cursor on the removed account is dropped
    // so the route re-picks, and one above it follows the shift.
    for (const [name, idx] of [...this.routeCursors.entries()]) {
      if (idx === index) this.routeCursors.delete(name);
      else if (idx > index) this.routeCursors.set(name, idx - 1);
    }
    // Session pins are positions in the same list and shift the same way, and so
    // are the rollover observations hanging off them and off the current account.
    const remap = idx => (idx === index ? null : idx > index ? idx - 1 : idx);
    this.sessionTracker.remapAccounts(remap);
    this.burnRateLearner.remapAccounts(remap);
    this.concurrencyLearner.remapAccounts(remap);
    // The observation names its account by index, so it follows the shift or
    // goes away with the account it described. Left behind, it would be read
    // against whichever account inherited the slot; its held roll the same.
    const moved = this._currentObs?.idx == null ? null : remap(this._currentObs.idx);
    if (this._currentObs) {
      // Renumbering is nobody's success, and it names the same account by a new
      // index, so everything but the two indices survives the shift: the stamp
      // saying whose reading this is, and the gen a request already in flight
      // against that account still confirms its stay on. The account that went
      // away is the only one whose roll the removal settles, so what it was
      // holding for the others moves onto a fresh reading. That reading names no
      // account and has no windows, which is evidence about nobody, while every
      // hold under it keeps its own stamp and gen.
      const held = remapHeld(this._currentObs.unescaped, remap);
      this._currentObs = moved != null
        ? { ...this._currentObs, idx: moved, unescaped: held }
        : held ? { ...newObservation(), unescaped: held } : null;
    }
    // A removal that takes the account the cursor rests on leaves the cursor at
    // a neighbour, with a reading the rebuild left nameless. A reading the
    // removal merely renumbered keeps its own account, so it is offered
    // nothing.
    const landed = this.accounts[this.currentIndex] ?? null;
    if (landed && landed !== before && this._currentObs && this._currentObs.idx == null) {
      this._firstSightOn(this._currentObs, landed);
    }
    // A throttle key names an account by index, so the shift would point a live
    // entry at a different account. Not worth renumbering: the entries expire in
    // a minute and dropping them can only make the next held event report sooner.
    this._rolloverHeldLogAt.clear();
  }

  /**
   * Serialize persistable quota state for all accounts (no credentials), keyed
   * by account identity so it can be matched back after a restart.
   */
  exportQuotaState() {
    return this.accounts.map(a => {
      const quota = {};
      for (const f of PERSISTED_QUOTA_FIELDS) quota[f] = a.quota[f];
      const profile = {
        organizationType: a.organizationType,
        rateLimitTier: a.rateLimitTier,
        seatTier: a.seatTier,
        hasClaudeMax: a.hasClaudeMax,
        hasClaudePro: a.hasClaudePro,
      };
      const adaptive = {
        burnRate: this.burnRateLearner.export(a.index),
        concCap: this.concurrencyLearner.export(a.index),
      };
      // `provider` and `accountId` identify a Codex account, which has no
      // `accountUuid`: a row saved without them reads as Anthropic and stops
      // matching the account it was written for. Rows from an older version
      // therefore stop restoring Codex quota, which is re-learned from traffic.
      return { accountUuid: a.accountUuid, accountId: a.accountId, provider: providerOf(a), orgUuid: a.orgUuid, orgName: a.orgName, name: a.name, profile, quota, adaptive };
    });
  }

  /**
   * Restore quota learned in a previous run. Matches saved entries to accounts
   * by identity. Stale windows are not special-cased here — _clearExpiredQuotas
   * wipes any restored window whose reset time has already passed on first use.
   */
  restoreQuotaState(saved) {
    if (!Array.isArray(saved)) return;
    for (const account of this.accounts) {
      const match = saved.find(s => sameIdentity(s, account));
      if (!match || !match.quota) continue;
      for (const f of PERSISTED_QUOTA_FIELDS) {
        if (match.quota[f] != null) account.quota[f] = match.quota[f];
      }
      for (const field of ['organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro']) {
        if (match.profile?.[field] != null) account[field] = match.profile[field];
      }
      this.burnRateLearner.restore(account.index, match.adaptive?.burnRate);
      this.concurrencyLearner.restore(account.index, match.adaptive?.concCap);
      // We already know this account's weekly window, so it isn't "probing".
      if (account.quota.unified7dReset != null) account.probing = false;
    }
  }

  /**
   * Current max(W) - min(W) per provider (design D8 and [O1] corollary).
   *
   * Why per-provider:
   * A cheap Codex fleet (e.g. W in [0.05, 0.08]) alongside a busy Anthropic fleet
   * (e.g. W in [0.11, 0.64]) would manufacture an artificial cross-fleet spread of
   * 0.64 - 0.05 = 0.59 that would page continuously even when each provider's
   * individual fleet is completely balanced. The divergence alert condition
   * (spread >= margin sustained > 2 h with zero rank moves) must evaluate within
   * provider to monitor genuine unbalanced capacity.
   *
   * @param {Array<{ value: number, provenance: string }>} [allW]
   * @returns {Record<string, number>}
   */
  _weeklySpreadByProvider(allW = null) {
    const W = allW || this._computeAllW();
    const byProvider = new Map();

    for (let i = 0; i < this.accounts.length; i++) {
      const acc = this.accounts[i];
      const provider = providerOf(acc);
      const wVal = W[i]?.value;
      if (wVal == null) continue;
      let list = byProvider.get(provider);
      if (!list) {
        list = [];
        byProvider.set(provider, list);
      }
      list.push(wVal);
    }

    /** @type {Record<string, number>} */
    const spreads = {};
    for (const [provider, values] of byProvider.entries()) {
      if (values.length === 0) {
        spreads[provider] = 0;
      } else {
        const max = Math.max(...values);
        const min = Math.min(...values);
        spreads[provider] = Math.round((max - min) * 1e12) / 1e12;
      }
    }
    return spreads;
  }

  /**
   * Return a status summary of all accounts (safe to expose, no credentials).
   */
  // `sessionDetail` adds the per-session `sessions.items` array. Off unless the
  // operator turns on proxy.sessionDetail: the rows name every session id,
  // client and dimension value to anyone who can read status, and on a shared
  // proxy that is every key holder.
  getStatus({ sessionDetail = false } = {}) {
    // Sweep first: nothing else on the read path does, so an idle server kept
    // reporting a window whose reset had already passed — at its old percentage,
    // with a timestamp in the past — to `status --json`, anything scripted
    // against the endpoint, and the attached TUI, whose own refresh is a no-op
    // precisely because it trusts the server to have done this (#237).
    this.sweepExpiredQuotas();
    const sessions = this.sessionTracker.stats(undefined, { detail: sessionDetail });
    const currentAccounts = {};
    // The same, by position in `accounts`. A name alone is ambiguous when one
    // address is both a pool's own login and a shared API key.
    /** @type {Record<string, number|null>} */
    const currentIndexes = {};
    const defaultTargets = {};
    for (const provider of new Set(this.accounts.map(a => providerOf(a)))) {
      const index = this._currentIndexForProvider(provider);
      currentAccounts[provider] = index == null ? null : this.accounts[index]?.name ?? null;
      currentIndexes[provider] = index ?? null;
      defaultTargets[provider] = this._routeTarget(null, provider);
    }
    const allW = this._computeAllW();
    const now = Date.now();
    return {
      currentAccount: this.accounts[this.currentIndex]?.name,
      currentAccounts,
      currentIndexes,
      defaultTargets,
      // Where a request no route claims lands right now — the same derivation
      // as each route's `target`, so a status reader need not assume "the
      // current account" when that account is blocked or outranked.
      defaultTarget: this._routeTarget(null),
      switchThreshold: this.effectiveThreshold,
      // The full table when one is configured, so status output can show the
      // per-bucket values rather than only the representative number.
      switchThresholds: typeof this.switchThreshold === 'object' && this.switchThreshold
        ? { ...this.switchThreshold } : null,
      routingStrategy: this.routingStrategy,
      weeklyBalanceMargin: this.weeklyBalanceMargin,
      finalWindowHours: this.finalWindowHours,
      usageSeatFirst: this.usageSeatFirst,
      // The knob as the server resolved it, defaults and clamps applied, so an
      // operator reading status sees the configuration the router is using.
      expiryRouting: { ...this.expiryRouting },
      routes: this.getRoutes(),
      sessions: { ...sessions, distribute: this.distributeSessions, mode: this.distributionMode, draining: this.drainingCount() },
      adaptive: this._adaptiveStatsCached(),
      marginMove: { ...this.marginMove },
      spread: this._weeklySpreadByProvider(allW),
      accounts: this.accounts.map((a, i) => ({
        // The config entry id: opaque, and the form SERVED_ACCOUNT_HEADER
        // reports, so a reader can match a served response to its account.
        id: a.id ?? null,
        name: a.name,
        type: a.type,
        provider: providerOf(a),
        orgName: a.orgName || null,
        priority: a.priority || 0,
        // The attached TUI spreads these fields onto its own account objects
        // and sorts its rows by this one, so without it `teamclaude attach`
        // draws array order beside a server TUI drawing the arrangement.
        displayOrder: a.displayOrder ?? null,
        disabled: a.disabled || false,
        usageSeat: AccountManager.isUsageBasedSeat(a),
        maxUsage: a.maxUsage ?? null,
        maxDailySpend: a.maxDailySpend ?? null,
        // Today's billed money, in minor units of the account's spend currency.
        dailySpend: a.quota.dailySpend
          ? { day: AccountManager.spendDayKey(now), spentMinor: this.dailySpendMinor(a, now), exponent: a.quota.dailySpend.exponent ?? 2 }
          : null,
        // Raw per-account override (issue #409), same shapes as the fleet-wide
        // field, so a remote reader (the attach-mode TUI, a status --json
        // consumer) can resolve it with the shared resolveSwitchThreshold
        // rather than only seeing this account's already-resolved default.
        switchThreshold: a.switchThreshold ?? null,
        status: a.status,
        // Why the account is out of rotation right now (null = it can serve).
        // Distinguishes a local threshold decision from an upstream rejection —
        // without it the two are indistinguishable in status output (#166).
        unavailable: this.unavailableReason(a),
        finalWindow: this.unavailableReason(a) == null && this._inFinalWindow(a, {
          current: currentIndexes[providerOf(a)] != null ? this.accounts[currentIndexes[providerOf(a)]] : null,
          now,
        }),
        sessions: sessions.perAccount[a.index] || 0,
        knownSessions: sessions.knownPerAccount[a.index] || 0,
        // Shared-weekly pressure (model-agnostic), so the ordering the router
        // works from can be read off the payload. Computed whether or not the
        // knob is on: a measurement of the fleet, not a report of the feature's
        // state. Note: this publishes true *expiry* pressure even under balanced
        // routing (_pressureVariant does not consult strategy). Labeled with
        // pressureType so a reader cannot mistake it for the ranking actually in use.
        pressure: this._expiryPressure(a),
        // Which model families those sessions are on, keyed by weekly bucket.
        // Omitted rather than sent empty when the account carries none, so the
        // renderer's "is there a breakdown" test stays a plain truthiness check.
        sessionsByBucket: sessions.perAccountBucket?.[a.index] || null,
        pressureType: 'expiry',
        W: allW[i] ? { value: allW[i].value, provenance: allW[i].provenance } : null,
        quota: { ...a.quota },
        // `byBucket` is the one nested value under `usage`, so the shallow copy
        // that covers every flat counter beside it would hand the caller a live
        // reference into the account, leaving the payload half snapshot and half
        // window: its per-family figures would keep moving while every other
        // number on the same object stayed put. Every in-process reader today
        // serialises it straight away, so this holds a property rather than
        // fixing a live defect.
        usage: { ...a.usage, byBucket: copyBuckets(a.usage.byBucket) },
        rateLimitedUntil: a.rateLimitedUntil
          ? new Date(a.rateLimitedUntil).toISOString()
          : null,
        pausedUntil: a.pausedUntil && a.pausedUntil > now
          ? new Date(a.pausedUntil).toISOString()
          : null,
        entitlementDeniedUntil: a.entitlementDeniedUntil && a.entitlementDeniedUntil > now
          ? new Date(a.entitlementDeniedUntil).toISOString()
          : null,
        unavailableModels: a.unavailableModels
          ? [...a.unavailableModels.entries()]
            .filter(([, until]) => until > now)
            .map(([m]) => m)
          : [],
      })),
    };
  }

  /** Return per-account quota and fleet aggregates for status clients. */
  getQuotaSummary() {
    this.refreshExpiredQuotas();
    return buildQuotaSummary(this.accounts);
  }
}
