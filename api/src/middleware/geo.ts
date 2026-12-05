/**
 * Geo-restriction gate — server-side, IP-based (the enforcement mechanism).
 *
 * geoCheckMiddleware resolves the client's state from their IP and 403s anyone
 * outside the allowed states. This is the REAL control: it never trusts a
 * user-supplied state field (the registration dropdown is convenience only).
 * Allowed states come from the geoRestriction table, falling back to
 * DEFAULT_ALLOWED_STATES. Fails OPEN — local/private IPs, lookup timeouts, or
 * provider outages let the request through so legitimate users are never
 * hard-blocked by infra failure. In development the gate is bypassed.
 *
 * PROVIDER (changed 2026-12-05). This used to call ipapi.co unconditionally,
 * and that call had been failing 100% of the time: ipapi.co answers Node's
 * fetch with `429 {"reason":"RateLimited"}` and a pitch for a paid plan,
 * regardless of volume, because the free tier is not usable from a server
 * without a key. Every lookup therefore returned null and the gate failed open
 * for every visitor — which is why the site was reachable from outside the
 * service area while appearing to be gated. Nothing logged it, because a
 * fail-open gate has no error path. Providers are now selectable with
 * GEO_PROVIDER, and the default is one that answers a keyless server request.
 */
import { Request, Response, NextFunction } from 'express';
import prisma from '../lib/prisma';

// The service area, and the only states the site is served to. Telangana was
// removed 2026-12-05: it was never part of the stated service area (the
// homepage, the registration dropdown and the marketing all say Karnataka,
// Tamil Nadu and Andhra Pradesh), and leaving it here let Telangana traffic
// through the gate. Overridable per state in the geoRestriction table.
const DEFAULT_ALLOWED_STATES = ['Karnataka', 'Tamil Nadu', 'Andhra Pradesh'];

// In-memory IP→state cache (CRIT-8 fix). Every provider here is rate-limited
// and on the request path; without caching, a few hundred concurrent users
// exhaust the allowance and the gate silently fails open for everyone after
// that, while also paying a 3s external-call tax per request until then. TTL
// keeps this safe if a user's IP genuinely changes region (mobile handoff).
// Resets on process restart — acceptable for a single-node deploy; note for
// growth (§13 of the audit) if this ever needs to survive restarts/scale out.
// ── IP → state provider ────────────────────────────────────────────────────
// Each returns the Indian state name for an IP, or null when it cannot say.
// `region` is the state for both, so the two are interchangeable.
//
//   ipwho   ipwho.is — HTTPS, no key, answers a keyless server request.
//           Default, because it is the only one of the two that currently works
//           without a paid plan. Every visitor's IP is sent to it.
//   ipapi   ipapi.co — needs IPAPI_KEY (a paid plan). Without the key it
//           answers 429 to every server request; the key is passed as ?key=.
//
// Set GEO_PROVIDER to choose. An unknown value falls back to the default rather
// than disabling the gate, so a typo cannot silently open the site.
//
// Both are third-party lookups on the request path. The durable fix is an
// offline database (MaxMind GeoLite2) read from disk: no quota, no network
// call, no visitor IP leaving the server. Worth doing if this gate matters.
interface GeoProvider {
  name: string;
  url: (ip: string) => string;
  parse: (data: Record<string, unknown>) => string | null;
}

const IPAPI_KEY = process.env.IPAPI_KEY || '';

const PROVIDERS: Record<string, GeoProvider> = {
  ipwho: {
    name: 'ipwho.is',
    url: (ip) => `https://ipwho.is/${encodeURIComponent(ip)}`,
    parse: (d) => (d.success === false ? null : typeof d.region === 'string' ? d.region : null),
  },
  ipapi: {
    name: 'ipapi.co',
    url: (ip) =>
      `https://ipapi.co/${encodeURIComponent(ip)}/json/${IPAPI_KEY ? `?key=${encodeURIComponent(IPAPI_KEY)}` : ''}`,
    parse: (d) => (d.error ? null : typeof d.region === 'string' ? d.region : null),
  },
};

const PROVIDER: GeoProvider = PROVIDERS[process.env.GEO_PROVIDER || ''] || PROVIDERS.ipwho;

const GEO_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const geoCache = new Map<string, { state: string | null; expiresAt: number }>();

function getCachedState(ip: string): string | null | undefined {
  const entry = geoCache.get(ip);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    geoCache.delete(ip);
    return undefined;
  }
  return entry.state;
}

function setCachedState(ip: string, state: string | null): void {
  geoCache.set(ip, { state, expiresAt: Date.now() + GEO_CACHE_TTL_MS });
  // Cheap unbounded-growth guard — evict oldest-ish entries if the map gets large.
  if (geoCache.size > 50000) {
    const firstKey = geoCache.keys().next().value;
    if (firstKey) geoCache.delete(firstKey);
  }
}

export async function geoCheckMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // Admin/staff authentication is NEVER geo-restricted. This gate expresses the
    // dealer-facing SERVICE AREA (Karnataka / Tamil Nadu / Andhra Pradesh) — it is
    // not a statement about who may operate the system. Staff travel, and the
    // business is run from Rajasthan; locking an administrator out of their own
    // back office by IP is a support incident, not a security control. Admin
    // access is protected by credentials, JWT and RBAC, none of which depend on
    // the caller's state. Dealer OTP routes on this same router stay gated.
    if (req.path.startsWith('/admin/')) {
      next();
      return;
    }

    const ip = extractClientIp(req);
    const state = await getClientState(ip);
    // If state lookup fails (local IP, API timeout) — fail open so legitimate
    // users on private networks or during external API outages are not blocked.
    if (!state) { next(); return; }
    const allowed = await checkStateAllowed(state);
    if (!allowed) {
      res.status(403).json({
        success: false,
        message: 'Service is not available in your region.',
      });
      return;
    }
    next();
  } catch {
    next(); // fail open on unexpected errors
  }
}

export async function checkStateAllowed(state: string): Promise<boolean> {
  if (process.env.NODE_ENV === 'development') return true;
  const normalised = state.trim();
  const isDefaultAllowed = DEFAULT_ALLOWED_STATES.some(
    (s) => s.toLowerCase() === normalised.toLowerCase()
  );
  try {
    const restriction = await prisma.geoRestriction.findFirst({
      where: { state: normalised, district: '' },
    });
    if (restriction) return restriction.allowed;
    return isDefaultAllowed;
  } catch (err) {
    // Fall back to the built-in service area rather than denying everything.
    // This used to `return false`, which was survivable while the gate covered
    // three API routes — but web/proxy.ts now gates every page, so a database
    // blip would have 403'd the whole site, dealers in Bengaluru included. The
    // defaults ARE the service area, so this still blocks out-of-area traffic;
    // it only gives up the per-state overrides until the database is back.
    reportLookupFailure('geo_restriction_db_unavailable');
    console.error('[geo] geoRestriction lookup failed; using DEFAULT_ALLOWED_STATES', err);
    return isDefaultAllowed;
  }
}

export async function getClientState(ip: string): Promise<string | null> {
  // Skip lookup for local/private IPs
  if (!ip || ip === '127.0.0.1' || ip === '::1' || ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('172.')) {
    return null;
  }

  const cached = getCachedState(ip);
  if (cached !== undefined) return cached;

  try {
    const response = await fetch(PROVIDER.url(ip), { signal: AbortSignal.timeout(3000) });
    if (!response.ok) {
      // 429 means the provider is refusing us — for ipapi.co that is its answer
      // to every keyless server request, not a volume problem. Either way the
      // gate is now failing open for everyone until it is fixed.
      reportLookupFailure(response.status === 429 ? 'rate_limited' : `http_${response.status}`);
      return null;
    }
    const data = (await response.json()) as Record<string, unknown>;
    const state = PROVIDER.parse(data);
    if (!state) {
      reportLookupFailure(typeof data.reason === 'string' ? data.reason : 'no_region');
      return null;
    }
    recordLookupSuccess();
    setCachedState(ip, state);
    return state;
  } catch (err) {
    // Don't cache transient failures — a real outage should keep failing
    // open (existing behavior) without poisoning the cache for the TTL window.
    reportLookupFailure(err instanceof Error ? err.name : 'unknown');
    return null;
  }
}

// ── Lookup-failure alerting ────────────────────────────────────────────────
// The gate fails OPEN, so a broken or exhausted lookup does not surface as an
// error anywhere — it silently stops restricting anyone. These counters make
// that visible: every failure is counted, and a burst is logged (and sent to
// Sentry when configured) at most once every ALERT_COOLDOWN_MS so a sustained
// outage does not flood the log.
const ALERT_AFTER_CONSECUTIVE_FAILURES = 5;
const ALERT_COOLDOWN_MS = 15 * 60 * 1000;
let consecutiveFailures = 0;
let failuresSinceLastAlert = 0;
let lastAlertAt = 0;

function recordLookupSuccess(): void {
  consecutiveFailures = 0;
}

function reportLookupFailure(reason: string): void {
  consecutiveFailures++;
  failuresSinceLastAlert++;
  if (consecutiveFailures < ALERT_AFTER_CONSECUTIVE_FAILURES) return;

  const now = Date.now();
  if (now - lastAlertAt < ALERT_COOLDOWN_MS) return;

  const count = failuresSinceLastAlert;
  lastAlertAt = now;
  failuresSinceLastAlert = 0;

  const message =
    `[geo] IP lookup failing (${reason}); ${count} failures since the last alert. ` +
    `The gate is FAILING OPEN — visitors outside the service area are being let through. ` +
    (reason === 'rate_limited'
      ? `${PROVIDER.name} is rate-limiting this server. Check the plan/key, or switch GEO_PROVIDER.`
      : `Check ${PROVIDER.name} reachability from the API host.`);
  console.error(message);
  try {
    // Lazy require: observability is optional and a no-op without SENTRY_DSN.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { captureError } = require('../lib/observability');
    captureError(new Error(message));
  } catch {
    /* observability unavailable — the console.error above is the alert */
  }
}

/** Lookup health, for GET /api/geo/check's diagnostics. */
export function geoLookupHealth(): { consecutiveFailures: number; degraded: boolean } {
  return {
    consecutiveFailures,
    degraded: consecutiveFailures >= ALERT_AFTER_CONSECUTIVE_FAILURES,
  };
}

export function extractClientIp(req: Request): string {
  // With `app.set('trust proxy', 1)` set in index.ts, Express populates req.ip
  // correctly from the X-Forwarded-For header after validating the proxy chain.
  // Falling back to socket address for local/test environments where req.ip may be undefined.
  return req.ip || req.socket?.remoteAddress || '127.0.0.1';
}
