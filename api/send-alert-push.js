'use strict';

const crypto = require('node:crypto');
const { httpError, verifySameOrigin, createRateLimiter } = require('./_auth');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 128 * 1024;
const pushRateLimiter = createRateLimiter({ windowMs: 60 * 1000, maxRequests: 30, maxBuckets: 1000 });

function isUuid(v) {
  return UUID_RE.test(String(v || '').trim());
}

function timingSafeMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') {
    return req.body;
  }
  if (typeof req.body === 'string' && req.body.trim()) {
    return JSON.parse(req.body);
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Payload too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body, extraHeaders = {}) {
  if (typeof res.status === 'function' && typeof res.json === 'function') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
    return res.status(status).json(body);
  }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(text);
}

async function fetchMatchingSubscriptions(sbUrl, serviceRoleKey, { farmId, assignedUserId }) {
  const params = new URLSearchParams({
    select: 'id,endpoint,p256dh,auth,user_id,farm_id',
  });

  if (isUuid(assignedUserId) && isUuid(farmId)) {
    params.set('farm_id', `eq.${farmId}`);
    params.set('user_id', `eq.${assignedUserId}`);
  } else if (isUuid(farmId)) {
    params.set('farm_id', `eq.${farmId}`);
  } else if (isUuid(assignedUserId)) {
    params.set('user_id', `eq.${assignedUserId}`);
  } else {
    return [];
  }

  const resp = await fetch(`${sbUrl}/rest/v1/push_subscriptions?${params.toString()}`, {
    method: 'GET',
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      Accept: 'application/json',
    },
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    console.error(`[send-alert-push] Subscription lookup failed (${resp.status}):`, errText.slice(0, 240));
    throw httpError('Failed to process alert push notifications.', 502, 'push_upstream_error');
  }

  const rows = await resp.json().catch(() => []);
  return Array.isArray(rows) ? rows : [];
}

async function deleteExpiredSubscription(sbUrl, serviceRoleKey, sub) {
  const qs = sub.id
    ? `id=eq.${encodeURIComponent(sub.id)}`
    : `endpoint=eq.${encodeURIComponent(sub.endpoint)}`;
  try {
    await fetch(`${sbUrl}/rest/v1/push_subscriptions?${qs}`, {
      method: 'DELETE',
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
      },
    });
  } catch (err) {
    console.warn('[send-alert-push] Failed deleting expired subscription:', err?.message || err);
  }
}

async function handleSendAlertPush(req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  if (!verifySameOrigin(req)) {
    return sendJson(res, 403, { error: 'Cross-origin requests are not allowed.', code: 'forbidden_origin' });
  }

  const rl = pushRateLimiter.check(req);
  if (!rl.allowed) {
    return sendJson(res, 429, { error: 'Too many requests.', code: 'rate_limited' }, { 'Retry-After': String(rl.retryAfter) });
  }

  const webhookSecret = (process.env.SUPABASE_WEBHOOK_SECRET || '').trim();
  if (!webhookSecret) {
    console.error('[send-alert-push] Webhook secret is not configured.');
    return sendJson(res, 503, {
      error: 'Push webhook service is temporarily unavailable.',
      code: 'webhook_unconfigured',
    });
  }

  const headerSecret = String(req.headers['x-webhook-secret'] || '').trim();
  const authHeader = String(req.headers.authorization || '').trim();
  const bearerSecret = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const authorized = timingSafeMatch(headerSecret, webhookSecret) || timingSafeMatch(bearerSecret, webhookSecret);
  if (!authorized) {
    return sendJson(res, 401, { error: 'Unauthorized.', code: 'unauthorized' });
  }

  const vapidPublicKey = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const vapidPrivateKey = (process.env.VAPID_PRIVATE_KEY || '').trim();
  const vapidSubject = (process.env.VAPID_SUBJECT || 'mailto:alerts@hydrobot.ai').trim();
  const sbUrl = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (!vapidPublicKey || !vapidPrivateKey || !sbUrl || !serviceRoleKey) {
    console.error('[send-alert-push] Missing required push delivery configuration.');
    return sendJson(res, 503, {
      error: 'Push notification service is temporarily unavailable.',
      code: 'push_misconfigured',
    });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    console.warn('[send-alert-push] Invalid request body:', err?.message || err);
    return sendJson(res, Number(err?.status) || 400, { error: Number(err?.status) === 413 ? 'Payload too large.' : 'Invalid request payload.' });
  }

  if (body.type && String(body.type).toUpperCase() !== 'INSERT') {
    return sendJson(res, 200, { ok: true, skipped: true, reason: 'Non-INSERT webhook event ignored.' });
  }

  const record = body.record && typeof body.record === 'object' ? body.record : body;
  const farmId = isUuid(record?.farm_id) ? String(record.farm_id).toLowerCase() : null;
  const assignedUserId = isUuid(record?.assigned_user_id) ? String(record.assigned_user_id).toLowerCase() : null;

  if (!farmId && !assignedUserId) {
    return sendJson(res, 400, { error: 'Alert record must include a valid UUID farm_id or assigned_user_id.' });
  }

  if (String(record?.status || '').toLowerCase() === 'resolved') {
    return sendJson(res, 200, { ok: true, skipped: true, reason: 'Resolved alert skipped.' });
  }

  try {
    const webpushModule = await import('web-push');
    const webpush = webpushModule.default || webpushModule;
    webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);

    let subscriptions = await fetchMatchingSubscriptions(sbUrl, serviceRoleKey, { farmId, assignedUserId });
    // If assigned_user_id had no personal subscription, fall back to all farm members' subscriptions
    if (subscriptions.length === 0 && assignedUserId && farmId) {
      subscriptions = await fetchMatchingSubscriptions(sbUrl, serviceRoleKey, { farmId, assignedUserId: null });
    }

    if (subscriptions.length === 0) {
      return sendJson(res, 200, { ok: true, sent: 0, expiredRemoved: 0 });
    }

    const severity = String(record?.severity || 'warning').toLowerCase() === 'critical' ? 'critical' : 'warning';
    const title = severity === 'critical'
      ? 'CRITICAL · Hydrobot.Ai Alert'
      : 'Hydrobot.Ai · Attention Alert';
    const metricLabel = String(record?.metric_label || 'Check greenhouse telemetry and alerts.').slice(0, 240);

    const notificationPayload = JSON.stringify({
      title,
      body: metricLabel,
      severity,
      alertId: isUuid(record?.id) ? record.id : null,
      farmId,
      url: '/#alerts',
    });

    let sent = 0;
    let failed = 0;
    let expiredRemoved = 0;

    await Promise.allSettled(
      subscriptions.map(async sub => {
        if (!sub?.endpoint || !sub?.p256dh || !sub?.auth) return;
        const pushSub = {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.p256dh,
            auth: sub.auth,
          },
        };
        try {
          await webpush.sendNotification(pushSub, notificationPayload, {
            TTL: 3600,
            urgency: severity === 'critical' ? 'high' : 'normal',
          });
          sent += 1;
        } catch (err) {
          const statusCode = Number(err?.statusCode) || 0;
          if (statusCode === 410 || statusCode === 404) {
            expiredRemoved += 1;
            await deleteExpiredSubscription(sbUrl, serviceRoleKey, sub);
          } else {
            failed += 1;
            console.warn('[send-alert-push] Delivery error:', statusCode || err?.message || err);
          }
        }
      })
    );

    return sendJson(res, 200, {
      ok: true,
      total: subscriptions.length,
      sent,
      failed,
      expiredRemoved,
    });
  } catch (err) {
    console.error('[send-alert-push] Error:', err?.message || err);
    return sendJson(res, Number(err?.status) || 500, { error: 'Failed to process alert push notifications.' });
  }
}

module.exports = handleSendAlertPush;
