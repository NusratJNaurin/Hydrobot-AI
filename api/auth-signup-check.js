'use strict';

const { getSupabaseConfig, isLocalDevNoAuthAllowed, verifySameOrigin, createRateLimiter } = require('./_auth');

const rateLimiter = createRateLimiter({ windowMs: 60 * 1000, maxRequests: 15, maxBuckets: 2000 });

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed.' });
    return;
  }

  if (!verifySameOrigin(req)) {
    res.status(403).json({ error: 'Cross-origin requests are not allowed.', code: 'forbidden_origin' });
    return;
  }

  const rl = rateLimiter.check(req);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfter));
    res.status(429).json({ error: 'Too many registration attempts. Please wait a moment before trying again.', code: 'rate_limited' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    if (body.length > 8192) {
      res.status(413).json({ error: 'Request payload is too large.', code: 'payload_too_large' });
      return;
    }
    try { body = JSON.parse(body); } catch {
      res.status(400).json({ error: 'Request body must be valid JSON.', code: 'bad_request' });
      return;
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ error: 'Request body must be a JSON object.', code: 'bad_request' });
    return;
  }

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: 'Please enter a valid email address.', code: 'invalid_email' });
    return;
  }

  const { configured, supabaseUrl: sbUrl, supabaseAnonKey: sbAnon } = getSupabaseConfig();
  if (!configured) {
    if (isLocalDevNoAuthAllowed()) {
      res.status(200).json({ allowed: true, supabaseConfigured: false });
      return;
    }
    res.status(500).json({
      allowed: false,
      supabaseConfigured: false,
      code: 'auth_misconfigured',
      error: 'Server Auth Misconfigured',
    });
    return;
  }

  try {
    const resp = await fetch(`${sbUrl}/auth/v1/settings`, {
      method: 'GET',
      headers: { apikey: sbAnon },
    });
    if (resp.ok) {
      const settings = await resp.json().catch(() => null);
      if (settings && settings.disable_signup === true) {
        res.status(403).json({
          allowed: false,
          supabaseConfigured: true,
          signupDisabled: true,
          code: 'signup_disabled',
          error: 'Public sign-ups are currently disabled in the authentication provider.',
        });
        return;
      }
    }
  } catch (e) {
    console.warn('Unable to inspect Supabase auth settings:', e?.message || e);
  }

  res.status(200).json({
    allowed: true,
    supabaseConfigured: true,
  });
};
