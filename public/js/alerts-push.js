(function (global) {
  'use strict';

  const STORAGE_KEY = 'hydrobot.soundPushAlerts.v1';
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  let audioCtx = null;
  let swRegPromise = null;
  let lastChimeId = null;
  let lastChimeAt = 0;
  let deferredInstallPrompt = null;
  let isInstalledStandalone = false;

  function detectStandalone() {
    try {
      return (
        global.matchMedia?.('(display-mode: standalone)')?.matches ||
        global.navigator?.standalone === true
      );
    } catch {
      return false;
    }
  }

  function isIOSDevice() {
    try {
      const ua = String(global.navigator?.userAgent || '').toLowerCase();
      return /iphone|ipad|ipod/.test(ua);
    } catch {
      return false;
    }
  }

  function isEnabled() {
    try {
      return global.localStorage?.getItem(STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  function setEnabled(val) {
    try {
      if (val) global.localStorage?.setItem(STORAGE_KEY, '1');
      else global.localStorage?.setItem(STORAGE_KEY, '0');
    } catch {}
  }

  function getAudioContext() {
    const AC = global.AudioContext || global.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx) {
      audioCtx = new AC();
    }
    return audioCtx;
  }

  async function unlockAudio(playConfirm = false) {
    const ctx = getAudioContext();
    if (!ctx) return false;
    try {
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(playConfirm ? 880 : 440, now);
      gain.gain.setValueAtTime(playConfirm ? 0.08 : 0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + (playConfirm ? 0.14 : 0.03));
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + (playConfirm ? 0.15 : 0.04));
      return true;
    } catch {
      return false;
    }
  }

  function playCriticalChime(severity = 'critical') {
    if (!isEnabled()) return false;
    try {
      if (typeof global.navigator?.vibrate === 'function') {
        global.navigator.vibrate([300, 150, 300]);
      }
    } catch {}

    const ctx = getAudioContext();
    if (!ctx) return false;

    const triggerTones = () => {
      try {
        const now = ctx.currentTime;
        const isCrit = String(severity || '').toLowerCase() === 'critical' || String(severity || '').toLowerCase() === 'crit';
        const pulses = isCrit
          ? [
              { start: 0.0, freq: 880, dur: 0.16, peak: 0.22 },
              { start: 0.19, freq: 1174.66, dur: 0.22, peak: 0.24 },
              { start: 0.5, freq: 880, dur: 0.16, peak: 0.22 },
              { start: 0.69, freq: 1174.66, dur: 0.24, peak: 0.24 },
            ]
          : [
              { start: 0.0, freq: 659.25, dur: 0.14, peak: 0.15 },
              { start: 0.17, freq: 880, dur: 0.2, peak: 0.17 },
            ];

        pulses.forEach(p => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = isCrit ? 'triangle' : 'sine';
          osc.frequency.setValueAtTime(p.freq, now + p.start);
          gain.gain.setValueAtTime(0.0001, now + p.start);
          gain.gain.linearRampToValueAtTime(p.peak, now + p.start + 0.015);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + p.start + p.dur);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + p.start);
          osc.stop(now + p.start + p.dur + 0.02);
        });
      } catch (e) {
        console.warn('Web Audio alarm chime failed:', e?.message || e);
      }
    };

    if (ctx.state === 'suspended') {
      ctx.resume().then(triggerTones).catch(() => {});
    } else {
      triggerTones();
    }
    return true;
  }

  function handleIncomingAlert(alertRow) {
    if (!alertRow || !isEnabled()) return;
    if (String(alertRow.status || '').toLowerCase() === 'resolved' || alertRow.is_muted) return;
    const id = String(alertRow.id || '');
    const now = Date.now();
    if (id && id === lastChimeId && now - lastChimeAt < 2500) return;
    lastChimeId = id;
    lastChimeAt = now;
    playCriticalChime(alertRow.severity || 'critical');
  }

  function urlBase64ToUint8Array(base64String) {
    const clean = String(base64String || '').trim();
    const padding = '='.repeat((4 - (clean.length % 4)) % 4);
    const base64 = (clean + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = global.atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      out[i] = raw.charCodeAt(i);
    }
    return out;
  }

  async function registerServiceWorker() {
    if (typeof global.navigator === 'undefined' || !('serviceWorker' in global.navigator)) {
      return null;
    }
    if (!swRegPromise) {
      swRegPromise = global.navigator.serviceWorker
        .register('/sw.js', { scope: '/' })
        .catch(err => {
          console.warn('Service Worker registration skipped:', err?.message || err);
          swRegPromise = null;
          return null;
        });
    }
    return swRegPromise;
  }

  async function subscribePushToSupabase() {
    const reg = await registerServiceWorker();
    if (!reg || !('pushManager' in reg)) {
      return { ok: false, reason: 'push_unsupported' };
    }

    const vapidKey = String(global.VAPID_PUBLIC_KEY || '').trim();
    if (!vapidKey) {
      return { ok: false, reason: 'vapid_missing' };
    }

    let subscription = await reg.pushManager.getSubscription();
    if (!subscription) {
      subscription = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey),
      });
    }

    const subJson = typeof subscription.toJSON === 'function' ? subscription.toJSON() : null;
    const endpoint = subJson?.endpoint || subscription.endpoint;
    const p256dh = subJson?.keys?.p256dh || '';
    const auth = subJson?.keys?.auth || '';

    if (!endpoint || !p256dh || !auth) {
      return { ok: false, reason: 'invalid_subscription' };
    }

    const sb = global.sbClient;
    const authState = global.AuthState;
    const userId = authState?.user?.id;
    const farmId = authState?.currentFarmId;
    const isAcct = typeof global.isAccountAppMode === 'function' && global.isAccountAppMode();

    if (!isAcct || !sb || !authState?.session || !UUID_RE.test(String(userId || '')) || !UUID_RE.test(String(farmId || ''))) {
      return { ok: true, savedRemote: false, reason: 'not_signed_in_account' };
    }

    const { error } = await sb.from('push_subscriptions').upsert({
      user_id: userId,
      farm_id: String(farmId).toLowerCase(),
      endpoint,
      p256dh,
      auth,
    }, { onConflict: 'endpoint' });

    if (error) {
      console.warn('Failed saving push subscription to Supabase:', error.message || error);
      return { ok: false, reason: 'supabase_error', error };
    }

    return { ok: true, savedRemote: true };
  }

  async function unsubscribePushFromSupabase() {
    try {
      const reg = await registerServiceWorker();
      if (!reg || !('pushManager' in reg)) return;
      const sub = await reg.pushManager.getSubscription();
      if (!sub) return;
      const endpoint = sub.endpoint;
      await sub.unsubscribe().catch(() => {});
      const sb = global.sbClient;
      const authState = global.AuthState;
      if (sb && authState?.session && endpoint) {
        await sb.from('push_subscriptions').delete().eq('endpoint', endpoint);
      }
    } catch (e) {
      console.warn('Unsubscribe push warning:', e?.message || e);
    }
  }

  async function toggleSoundAndPush() {
    if (isEnabled()) {
      setEnabled(false);
      await unsubscribePushFromSupabase();
      return { enabled: false, permission: typeof global.Notification !== 'undefined' ? global.Notification.permission : 'unsupported' };
    }

    await unlockAudio(true);
    setEnabled(true);

    let permission = 'unsupported';
    if (typeof global.Notification !== 'undefined') {
      permission = global.Notification.permission;
      if (permission === 'default') {
        try {
          permission = await global.Notification.requestPermission();
        } catch {
          permission = global.Notification.permission;
        }
      }
    }

    let pushResult = { ok: false, reason: 'permission_not_granted' };
    if (permission === 'granted') {
      try {
        pushResult = await subscribePushToSupabase();
      } catch (e) {
        pushResult = { ok: false, reason: e?.message || 'subscribe_failed' };
      }
    }

    return { enabled: true, permission, pushResult };
  }

  async function syncSubscriptionIfActive() {
    if (!isEnabled()) return;
    if (typeof global.Notification !== 'undefined' && global.Notification.permission === 'granted') {
      await subscribePushToSupabase().catch(() => {});
    }
  }

  // Passive audio unlock on returning page loads when sound alerts are already enabled
  function wirePassiveAudioUnlock() {
    if (typeof global.document === 'undefined') return;
    const onFirstGesture = () => {
      if (isEnabled()) {
        unlockAudio(false).catch(() => {});
      }
      global.document.removeEventListener('pointerdown', onFirstGesture);
      global.document.removeEventListener('keydown', onFirstGesture);
    };
    global.document.addEventListener('pointerdown', onFirstGesture, { passive: true });
    global.document.addEventListener('keydown', onFirstGesture, { passive: true });
  }

  function wirePwaEvents() {
    isInstalledStandalone = detectStandalone();
    if (typeof global.addEventListener !== 'function') return;

    global.addEventListener('beforeinstallprompt', e => {
      e.preventDefault();
      deferredInstallPrompt = e;
      global.scheduleRender?.();
    });

    global.addEventListener('appinstalled', () => {
      isInstalledStandalone = true;
      deferredInstallPrompt = null;
      global.scheduleRender?.();
    });
  }

  async function promptInstallApp() {
    if (!deferredInstallPrompt) return false;
    try {
      await deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      if (choice?.outcome === 'accepted') {
        isInstalledStandalone = true;
        deferredInstallPrompt = null;
        global.scheduleRender?.();
        return true;
      }
    } catch (e) {
      console.warn('Install prompt failed:', e?.message || e);
    }
    return false;
  }

  wirePassiveAudioUnlock();
  wirePwaEvents();
  registerServiceWorker();

  global.HydrobotAlertsPush = {
    isEnabled,
    unlockAudio,
    playCriticalChime,
    handleIncomingAlert,
    registerServiceWorker,
    subscribePushToSupabase,
    unsubscribePushFromSupabase,
    syncSubscriptionIfActive,
    toggleSoundAndPush,
    isInstalled: () => isInstalledStandalone || detectStandalone(),
    canInstallPrompt: () => Boolean(deferredInstallPrompt) && !(isInstalledStandalone || detectStandalone()),
    isIOS: isIOSDevice,
    promptInstallApp,
  };
})(window);
