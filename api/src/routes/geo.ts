/**
 * Internal geo lookup for the web app's proxy (web/proxy.ts), mounted at
 * /api/geo.
 *
 * The web app serves the HTML, so the whole-site block has to be decided there,
 * before a page renders. That decision needs the same IP→state lookup the API
 * already owns — and must reuse the SAME in-memory cache, because ipapi.co's
 * free tier is ~1000 lookups a day and a second independent cache would halve
 * the effective allowance. So the proxy asks this endpoint rather than calling
 * ipapi.co itself.
 *
 * Shared-secret protected: without GEO_CHECK_KEY this is an open proxy to
 * ipapi.co that anyone could use to burn the daily quota — which is exactly the
 * resource the gate depends on. With the key unset the endpoint is disabled and
 * reports `configured: false`, and the web proxy then fails open (see
 * ALLOW_ON_ERROR there) rather than blocking the whole site on a missing env
 * var.
 */
import { Router, Request, Response } from 'express';
import { checkStateAllowed, geoLookupHealth, getClientState } from '../middleware/geo';

const router = Router();

const GEO_CHECK_KEY = process.env.GEO_CHECK_KEY || '';

/**
 * GET /api/geo/resolve?ip=<client ip>
 *
 * NOT /api/geo/check: routes/notifications.ts already serves that path (it is
 * mounted at /api and defines /geo/check). Mounting this router at /api/geo
 * earlier in index.ts would shadow it, so this uses a distinct verb.
 * Header: x-geo-key: <GEO_CHECK_KEY>
 *
 * → { success, configured, allowed, state, resolved, degraded }
 *
 * `resolved: false` means the lookup gave no state (private IP, timeout, or the
 * daily quota is spent). `allowed` is true in that case: this endpoint reports
 * what was found, and the caller decides what to do when nothing was.
 */
router.get('/resolve', async (req: Request, res: Response): Promise<void> => {
  if (!GEO_CHECK_KEY) {
    res.json({ success: true, configured: false, allowed: true, state: null, resolved: false });
    return;
  }

  const presented = req.get('x-geo-key');
  if (presented !== GEO_CHECK_KEY) {
    res.status(401).json({ success: false, message: 'Unauthorized' });
    return;
  }

  const ip = typeof req.query.ip === 'string' ? req.query.ip : '';
  if (!ip) {
    res.status(400).json({ success: false, message: 'ip query parameter is required' });
    return;
  }

  const state = await getClientState(ip);
  const { degraded } = geoLookupHealth();

  if (!state) {
    res.json({ success: true, configured: true, allowed: true, state: null, resolved: false, degraded });
    return;
  }

  res.json({
    success: true,
    configured: true,
    allowed: await checkStateAllowed(state),
    state,
    resolved: true,
    degraded,
  });
});

export default router;
