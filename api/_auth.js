'use strict';

const crypto = require('node:crypto');
const { createClient } = require('@supabase/supabase-js');

const TOKEN_VERIFY_CACHE_TTL_MS = 60 * 1000;
const TOKEN_VERIFY_CACHE_MAX = 256;
const tokenVerifyCache = new Map();

let cachedClientKey = '';
let cachedClient = null;

function httpError(message, status, code) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.isHttpError = true;
  return err;
}

function isLocalDevNoAuthAllowed() {
  return process.env.ALLOW_LOCAL_DEV_NOAUTH === 'true' && process.env.VERCEL !== '1';
}

function stripQuotes(val) {
  return String(val || '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
}

function getSupabaseConfig() {
  const supabaseUrl = stripQuotes(process.env.SUPABASE_URL).replace(/\/+$/, '');
  const supabaseAnonKey = stripQuotes(process.env.SUPABASE_ANON_KEY);
  const configured = Boolean(
    supabaseUrl &&
    supabaseAnonKey &&
    supabaseUrl !== 'https://your-project.supabase.co' &&
    supabaseAnonKey !== 'your-anon-key'
  );
  return { configured, supabaseUrl, supabaseAnonKey };
}

function getSupabaseAuthClient(supabaseUrl, supabaseAnonKey) {
  const cacheKey = `${supabaseUrl}|${supabaseAnonKey}`;
  if (cachedClient && cachedClientKey === cacheKey) {
    return cachedClient;
  }
  cachedClient = createClient(supabaseUrl, supabaseAnonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  cachedClientKey = cacheKey;
  return cachedClient;
}

function readJwtExpMs(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return 0;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return Number.isFinite(Number(payload?.exp)) ? Number(payload.exp) * 1000 : 0;
  } catch {
    return 0;
  }
}

async function verifySupabaseBearerAuth(req) {
  const { configured, supabaseUrl, supabaseAnonKey } = getSupabaseConfig();
  if (!configured) {
    if (isLocalDevNoAuthAllowed()) {
      return { enforced: false, userId: 'local-dev' };
    }
    throw httpError('Server Auth Misconfigured', 500, 'auth_misconfigured');
  }

  const auth = String(req.headers?.authorization || '');
  const match = auth.match(/^Bearer\s+([A-Za-z0-9._~+/-]+=*)$/i);
  if (!match) {
    throw httpError('Authentication required.', 401, 'unauthorized');
  }

  const token = match[1];
  const now = Date.now();
  const cacheKey = crypto.createHash('sha256').update(token).digest('hex');
  const cached = tokenVerifyCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return { enforced: true, userId: cached.userId, user: cached.user };
  }
  if (cached) tokenVerifyCache.delete(cacheKey);

  const supabase = getSupabaseAuthClient(supabaseUrl, supabaseAnonKey);
  const { data, error } = await supabase.auth.getUser(token);
  const user = data?.user;
  if (error || !user || !user.id) {
    throw httpError('Invalid or expired session.', 401, 'unauthorized');
  }

  const jwtExpMs = readJwtExpMs(token);
  const ttlUntil = now + TOKEN_VERIFY_CACHE_TTL_MS;
  const expiresAt = jwtExpMs > now ? Math.min(ttlUntil, jwtExpMs) : ttlUntil;
  if (expiresAt > now) {
    if (tokenVerifyCache.size >= TOKEN_VERIFY_CACHE_MAX) {
      const oldestKey = tokenVerifyCache.keys().next().value;
      if (oldestKey) tokenVerifyCache.delete(oldestKey);
    }
    tokenVerifyCache.set(cacheKey, { userId: user.id, user, expiresAt });
  }

  return { enforced: true, userId: user.id, user };
}

function getClientIp(req) {
  if (process.env.VERCEL === '1') {
    const realIp = String(req.headers?.['x-real-ip'] || '').trim();
    if (realIp) return realIp;
    const vercelFwd = String(req.headers?.['x-vercel-forwarded-for'] || '').split(',')[0].trim();
    if (vercelFwd) return vercelFwd;
  }
  if (process.env.TRUST_PROXY === 'true') {
    const fwd = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket?.remoteAddress || 'unknown';
}

function verifySameOrigin(req) {
  const origin = req.headers?.origin;
  if (!origin) return true;
  let originHost;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const rawHost = (process.env.VERCEL === '1' || process.env.TRUST_PROXY === 'true')
    ? (req.headers?.['x-forwarded-host'] || req.headers?.host || '')
    : (req.headers?.host || '');
  const hostHeader = String(rawHost).split(',')[0].trim().toLowerCase();
  if (!hostHeader) return false;
  return originHost === hostHeader;
}

function createRateLimiter({ windowMs = 60 * 1000, maxRequests = 20, maxBuckets = 2000 } = {}) {
  const buckets = new Map();
  const pruneExpired = (now = Date.now()) => {
    for (const [k, v] of buckets.entries()) {
      if (now - v.windowStart > windowMs) buckets.delete(k);
    }
  };
  const timer = setInterval(() => pruneExpired(Date.now()), 60 * 1000);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    check(req, overrideMax = maxRequests) {
      const now = Date.now();
      const ip = getClientIp(req);
      if (buckets.size >= maxBuckets) {
        pruneExpired(now);
      }
      if (buckets.size >= maxBuckets && !buckets.has(ip)) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
      let entry = buckets.get(ip);
      if (!entry || now - entry.windowStart > windowMs) {
        entry = { windowStart: now, count: 0 };
        buckets.set(ip, entry);
      }
      entry.count += 1;
      if (entry.count > overrideMax) {
        const retryAfter = Math.max(1, Math.ceil((entry.windowStart + windowMs - now) / 1000));
        return { allowed: false, retryAfter };
      }
      return { allowed: true };
    },
    size() {
      return buckets.size;
    },
  };
}

module.exports = {
  httpError,
  isLocalDevNoAuthAllowed,
  getSupabaseConfig,
  verifySupabaseBearerAuth,
  getClientIp,
  verifySameOrigin,
  createRateLimiter,
};
