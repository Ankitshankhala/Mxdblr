/**
 * Edge gate for every request: the service-area block, then route auth.
 *
 * SERVICE-AREA BLOCK (added 2026-12-05)
 * The site is served only to Karnataka, Tamil Nadu and Andhra Pradesh. The API
 * already gated three of its own routes, but a lead does not travel through
 * them — the WhatsApp `wa.me` links sit in plain HTML on every page, so anyone
 * anywhere could open the site and message the sales number without touching a
 * gated endpoint. Blocking has to happen here, before a page renders.
 *
 * Two deliberate exemptions, both of which would otherwise break the business:
 *
 *   /admin/*     Never geo-blocked. MXD is run from Rajasthan; locking an
 *                administrator out of their own back office by IP is a support
 *                incident, not a security control. Admin is protected by
 *                credentials, JWT and RBAC — none of which depend on location.
 *                api/src/middleware/geo.ts exempts /admin/ for the same reason.
 *
 * The block page is served from here as a self-contained HTML string rather
 * than as an app route, for three reasons: a route under app/ would render
 * inside the root layout, which mounts the floating WhatsApp button — handing
 * the visitor the exact link the block exists to withhold; suppressing that
 * button needs headers() in the root layout, which opts EVERY page into dynamic
 * rendering (/auth, /privacy, /register and /terms are prerendered today and
 * would stop being); and the page below references no CSS, JS or image, so it
 * renders correctly even though every asset request is blocked too.
 *
 * Search crawlers are NOT exempt, by explicit instruction. Googlebot crawls
 * from US IPs, so it is blocked like any other out-of-area visitor and
 * mxdblr.com will fall out of Google over the following weeks. That is the
 * intended trade, not an oversight.
 *
 * FAILURE BEHAVIOUR: fails OPEN (ALLOW_ON_ERROR). An unreachable API, a slow
 * lookup, or a spent ipapi.co quota lets the visitor through rather than taking
 * the site down for dealers in Bengaluru. The API logs and alerts on a run of
 * failed lookups (middleware/geo.ts) so this does not stay invisible — note
 * that while it is failing open the block is not in force for anyone.
 */
import { NextRequest, NextResponse } from 'next/server';
import { jwtVerify } from 'jose';

/** Let the visitor through when the location cannot be determined. */
const ALLOW_ON_ERROR = true;

/** Budget for the lookup. Past this the request is let through, not held. */
const GEO_TIMEOUT_MS = 1500;

const API_ORIGIN = (
  process.env.INTERNAL_API_URL ||
  process.env.NEXT_PUBLIC_API_URL ||
  'http://localhost:4000/api'
).replace(/\/api\/?$/, '');

const GEO_CHECK_KEY = process.env.GEO_CHECK_KEY || '';

/**
 * The visitor's IP. `NextRequest.ip` was removed in Next 15, so this reads the
 * forwarded headers nginx sets.
 *
 * Takes the LAST entry of X-Forwarded-For, not the first. nginx builds that
 * header with $proxy_add_x_forwarded_for, which APPENDS the real socket
 * address to whatever the visitor already sent — so the last entry is the only
 * one nginx vouches for, and everything before it is attacker-controlled.
 *
 * Reading the first entry (as this did until 2026-12-05) meant a visitor
 * outside the service area could send `X-Forwarded-For: <any Karnataka IP>`
 * and walk straight through the block. Verified against production: a spoofed
 * header produced a 403 for an allowed region and a 200 for a blocked one.
 * The API never had this bug — Express's `trust proxy: 1` already resolves to
 * the last entry, which is why api.mxdblr.com reported the true IP throughout.
 */
function clientIp(request: NextRequest): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const parts = forwarded
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const nearest = parts[parts.length - 1];
    if (nearest) return nearest;
  }
  return request.headers.get('x-real-ip')?.trim() || '';
}

/**
 * True only when the visitor was positively located OUTSIDE the service area.
 * Anything else — no IP, lookup failed, API unreachable, key not configured —
 * returns false, so the request is allowed (see ALLOW_ON_ERROR).
 */
async function isOutsideServiceArea(request: NextRequest): Promise<boolean> {
  if (!GEO_CHECK_KEY) return false;

  const ip = clientIp(request);
  if (!ip) return false;

  try {
    const res = await fetch(`${API_ORIGIN}/api/geo/resolve?ip=${encodeURIComponent(ip)}`, {
      headers: { 'x-geo-key': GEO_CHECK_KEY },
      signal: AbortSignal.timeout(GEO_TIMEOUT_MS),
      cache: 'no-store',
    });
    if (!res.ok) return false;

    const data = (await res.json()) as {
      configured?: boolean;
      allowed?: boolean;
      resolved?: boolean;
    };
    // Block only on a definite "located, and not allowed".
    return data.configured === true && data.resolved === true && data.allowed === false;
  } catch {
    return !ALLOW_ON_ERROR;
  }
}

/**
 * The block page: one 403 with everything inline, no CSS, JS or image request.
 *
 * It deliberately carries NO WhatsApp link and no navigation. Stopping
 * out-of-area inquiries reaching the sales number is the whole point of the
 * block, and a tap-to-chat button here would hand it straight back.
 */
function blockedResponse(): NextResponse {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Not available in your region — MXD Wholesale</title>
<style>
  :root { color-scheme: light }
  * { box-sizing: border-box }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center;
    justify-content: center; padding: 20px; background: #F8F6F2; color: #1F1813;
    font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  }
  .card {
    max-width: 480px; width: 100%; background: #fff; border: 1px solid #E8E4DE;
    border-radius: 16px; padding: 40px 32px; text-align: center;
  }
  .mark {
    font-size: 24px; font-weight: 900; letter-spacing: -0.04em;
    color: #F47920; margin: 0 0 28px;
  }
  h1 { font-size: 22px; font-weight: 800; letter-spacing: -0.02em; line-height: 1.25; margin: 0 0 12px }
  p { font-size: 14px; color: #6E6257; line-height: 1.7; margin: 0 0 24px }
  .area {
    background: #FFF3E8; border: 1px solid rgba(244,121,32,0.3);
    border-radius: 10px; padding: 16px 18px; margin: 0 0 24px;
  }
  .area span {
    display: block; font-size: 11px; font-weight: 700; color: #F47920;
    text-transform: uppercase; letter-spacing: 0.08em; margin-bottom: 10px;
  }
  .area strong { font-size: 15px; font-weight: 700; line-height: 1.6 }
  .note { font-size: 12px; color: #A8A39A; margin: 0 }
</style>
</head>
<body>
  <main class="card">
    <p class="mark">MXD</p>
    <h1>Not available in your region</h1>
    <p>
      MXD supplies mobile accessories to registered dealers in South India only.
      We are not taking orders or inquiries from other states at this time.
    </p>
    <div class="area">
      <span>We serve</span>
      <strong>Karnataka &middot; Tamil Nadu &middot; Andhra Pradesh</strong>
    </div>
    <p class="note">
      If your shop is in one of these states and you are seeing this by mistake,
      it is most likely your mobile network placing you elsewhere. Try again on Wi-Fi.
    </p>
  </main>
</body>
</html>`;

  return new NextResponse(html, {
    // 403, not a redirect: the URL stays put so the block cannot be sidestepped
    // with a deep link, and a crawler records a refusal rather than a page.
    status: 403,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
    },
  });
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // ── Service-area block ───────────────────────────────────────────────────
  // Runs before auth: an out-of-area visitor should not reach the login page
  // either. /admin and the block page are exempt (see the header comment).
  if (!pathname.startsWith('/admin')) {
    if (await isOutsideServiceArea(request)) {
      return blockedResponse();
    }
  }

  // Dealer-only routes — need a valid dealer session cookie (httpOnly, set by the
  // API at login). Revocation and blocking are still checked by the API itself.
  if (
    pathname.startsWith('/account') ||
    pathname.startsWith('/cart') ||
    pathname === '/wishlist'
  ) {
    const token = request.cookies.get('mxd_session')?.value;
    let valid = false;
    if (token) {
      try {
        const secret = new TextEncoder().encode(process.env.JWT_SECRET);
        const { payload } = await jwtVerify(token, secret);
        valid = payload.type === 'dealer';
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      const login = new URL('/auth', request.url);
      login.searchParams.set('redirect', pathname + request.nextUrl.search);
      return NextResponse.redirect(login);
    }
    return NextResponse.next();
  }

  // Everything below is /admin/*. Other public pages are done.
  if (!pathname.startsWith('/admin')) {
    return NextResponse.next();
  }

  // Admin: redirect already-logged-in admin away from /admin/login
  if (pathname === '/admin/login') {
    const existing = request.cookies.get('adminToken')?.value;
    if (existing) {
      try {
        const secret = new TextEncoder().encode(process.env.JWT_SECRET);
        const { payload } = await jwtVerify(existing, secret);
        if (payload.type === 'admin') {
          return NextResponse.redirect(new URL('/admin', request.url));
        }
      } catch {
        const res = NextResponse.next();
        res.cookies.delete('adminToken');
        return res;
      }
    }
    return NextResponse.next();
  }

  // All other /admin/* routes require valid admin token
  const token = request.cookies.get('adminToken')?.value;
  if (!token) {
    return NextResponse.redirect(new URL('/admin/login', request.url));
  }

  try {
    const secret = new TextEncoder().encode(process.env.JWT_SECRET);
    const { payload } = await jwtVerify(token, secret);
    if (payload.type !== 'admin') throw new Error('Not an admin token');
    return NextResponse.next();
  } catch {
    const response = NextResponse.redirect(new URL('/admin/login', request.url));
    response.cookies.delete('adminToken');
    return response;
  }
}

export const config = {
  // The block covers every page, so this now matches everything except build
  // output and static assets. Those are excluded for two reasons: the block
  // page needs its own CSS and JS to render, and every matched request that
  // misses the API's IP cache costs one of ipapi.co's ~1000 daily lookups.
  matcher: [
    '/((?!_next/static|_next/image|favicon\\.ico|icon\\.png|apple-icon\\.png|opengraph-image\\.jpg|uploads/).*)',
  ],
};
