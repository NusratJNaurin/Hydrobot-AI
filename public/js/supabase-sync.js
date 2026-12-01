(function (global) {
  'use strict';

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const isUuid = v => UUID_RE.test(String(v || '').trim());

  // Deterministic RFC-4122-formatted UUID from arbitrary (farmId, table, localId)
  function fnv1a32(str, seed) {
    let h = seed >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  }

  function deterministicUuid(farmId, table, localId) {
    if (isUuid(localId)) return String(localId).trim().toLowerCase();
    const key = `${String(farmId || '').toLowerCase()}:${table}:${String(localId || '')}`;
    const p1 = fnv1a32('a|' + key, 0x811c9dc5);
    const p2 = fnv1a32('b|' + key, 0x9e3779b1);
    const p3 = fnv1a32('c|' + key, 0x85ebca6b);
    const p4 = fnv1a32('d|' + key, 0xc2b2ae35);
    const hex = [p1, p2, p3, p4].map(n => n.toString(16).padStart(8, '0')).join('');
    const chars = hex.split('');
    chars[12] = '4';
    chars[16] = ((parseInt(chars[16], 16) & 0x3) | 0x8).toString(16);
    const s = chars.join('');
    return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
  }

  function mapSystemToZoneType(system) {
    const s = String(system || '').toLowerCase();
    if (s.includes('nft')) return 'nft_channel';
    if (s.includes('tower') || s.includes('vertical')) return 'tower';
    if (s.includes('rack') || s.includes('indoor')) return 'rack';
    if (s.includes('tank') || s.includes('reservoir')) return 'tank';
    if (s.includes('weather') || s.includes('mast')) return 'weather_mast';
    return 'greenhouse';
  }

  function mapZoneTypeToSystem(zoneType) {
    switch (zoneType) {
      case 'nft_channel': return 'NFT channels';
      case 'tower': return 'Vertical towers';
      case 'rack': return 'Indoor racks';
      case 'tank': return 'Reservoir';
      case 'weather_mast': return 'Weather mast';
      default: return 'NFT channels';
    }
  }

  function mapStageToDb(stage) {
    const s = String(stage || '').toLowerCase();
    if (s === 'germination' || s === 'seedling') return 'seedling';
    if (s === 'vegetative') return 'vegetative';
    if (s === 'flowering') return 'flowering';
    if (s === 'fruiting') return 'fruiting';
    if (s === 'ready' || s === 'ready_to_harvest') return 'ready_to_harvest';
    if (s === 'harvested') return 'harvested';
    return 'seedling';
  }

  function mapDbToStage(stage) {
    switch (String(stage || '').toLowerCase()) {
      case 'seedling': return 'Seedling';
      case 'vegetative': return 'Vegetative';
      case 'flowering': return 'Flowering';
      case 'fruiting': return 'Fruiting';
      case 'ready_to_harvest': return 'Ready';
      case 'harvested': return 'Harvested';
      default: return 'Seedling';
    }
  }

  function mapPriorityToDb(pri) {
    const p = String(pri || '').toLowerCase();
    if (p === 'low') return 'low';
    if (p === 'high') return 'high';
    if (p === 'urgent') return 'urgent';
    return 'medium';
  }

  function mapDbToPriority(pri) {
    switch (String(pri || '').toLowerCase()) {
      case 'low': return 'Low';
      case 'high': return 'High';
      case 'urgent': return 'High';
      default: return 'Normal';
    }
  }

  function mapTaskStatusToDb(status) {
    const s = String(status || '').toLowerCase();
    if (s === 'done' || s === 'completed') return 'completed';
    if (s === 'in progress' || s === 'in_progress') return 'in_progress';
    return 'pending';
  }

  function mapDbToTaskStatus(status) {
    switch (String(status || '').toLowerCase()) {
      case 'completed': return 'Done';
      case 'in_progress': return 'In Progress';
      default: return 'Open';
    }
  }

  function mapCategoryToDb(cat) {
    const c = String(cat || '').toLowerCase();
    if (c.includes('nutrient')) return 'nutrients';
    if (c.includes('seed')) return 'seeds';
    if (c.includes('media') || c.includes('coco') || c.includes('rockwool')) return 'growing_media';
    if (c.includes('pack')) return 'packaging';
    return 'equipment';
  }

  function mapDbToCategory(cat) {
    switch (String(cat || '').toLowerCase()) {
      case 'nutrients': return 'Nutrients';
      case 'seeds': return 'Seeds';
      case 'growing_media': return 'Growing media';
      case 'packaging': return 'Packaging';
      default: return 'Equipment';
    }
  }

  function finiteOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function cleanDateOrNull(v) {
    const s = String(v || '').trim();
    return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
  }

  let rtChannel = null;
  let pullInFlight = null;
  let pullDebounceTimer = null;
  let alertsDebounceTimer = null;
  let writeChain = Promise.resolve();
  let pendingOps = 0;
  let syncAlertSentMap = new Map();
  let externalAlerts = [];
  let farmDevices = [];
  let knownSyncedZones = new Set();
  let knownSyncedBatches = new Set();

  function enqueueWrite(fn) {
    pendingOps += 1;
    const run = writeChain.then(fn, fn);
    writeChain = run.finally(() => {
      pendingOps = Math.max(0, pendingOps - 1);
    });
    return run;
  }

  function scheduleDerivedAlertsSync() {
    if (alertsDebounceTimer) clearTimeout(alertsDebounceTimer);
    alertsDebounceTimer = setTimeout(() => {
      alertsDebounceTimer = null;
      enqueueWrite(() => syncDerivedAlerts());
    }, 120);
  }

  function getContext() {
    const sb = typeof global.sbClient !== 'undefined' ? global.sbClient : null;
    const auth = typeof global.AuthState !== 'undefined' ? global.AuthState : null;
    const isAcct = typeof global.isAccountAppMode === 'function' ? global.isAccountAppMode() : false;
    const farmId = auth?.currentFarmId;
    if (!isAcct || !sb || !auth?.session || auth?.isDemoAuth || !isUuid(farmId)) return null;
    return { sb, auth, farmId: String(farmId).toLowerCase(), userId: auth.user?.id || null };
  }

  function findLocalGhIdByZoneUuid(zoneUuid) {
    if (!zoneUuid || typeof global.Store === 'undefined') return null;
    const ctx = getContext();
    const farmId = ctx?.farmId || '';
    const ghs = Object.values(global.Store.accountData.greenhouses || {}).filter(g => g && !g._deleted);
    for (const g of ghs) {
      if (g.id === zoneUuid || deterministicUuid(farmId, 'zones', g.id) === zoneUuid) {
        return g.id;
      }
    }
    return null;
  }

  function findLocalBatchIdByBatchUuid(batchUuid) {
    if (!batchUuid || typeof global.Store === 'undefined') return null;
    const ctx = getContext();
    const farmId = ctx?.farmId || '';
    const bs = Object.values(global.Store.accountData.batches || {}).filter(b => b && !b._deleted);
    for (const b of bs) {
      if (b.id === batchUuid || deterministicUuid(farmId, 'crop_batches', b.id) === batchUuid) {
        return b.id;
      }
    }
    return null;
  }

  function buildZonePayload(ctx, gh) {
    const t = typeof global.targets === 'function' ? global.targets(gh.id) : null;
    const st = typeof global.ghStatus === 'function' ? global.ghStatus(gh.id) : 'nodata';
    const zoneStatus = st === 'crit' ? 'critical' : st === 'warn' ? 'warning' : 'normal';
    return {
      id: deterministicUuid(ctx.farmId, 'zones', gh.id),
      farm_id: ctx.farmId,
      name: String(gh.name || gh.code || gh.id || 'Greenhouse').slice(0, 120),
      zone_type: mapSystemToZoneType(gh.system),
      target_ph_min: finiteOrNull(t?.ph?.[0]),
      target_ph_max: finiteOrNull(t?.ph?.[1]),
      target_ec_min: finiteOrNull(t?.ec?.[0]),
      target_ec_max: finiteOrNull(t?.ec?.[1]),
      target_temp_min: finiteOrNull(t?.temp?.[0]),
      target_temp_max: finiteOrNull(t?.temp?.[1]),
      status: zoneStatus,
    };
  }

  function buildReadingPayload(ctx, r) {
    const ghId = r.ghId || null;
    const zoneUuid = ghId ? deterministicUuid(ctx.farmId, 'zones', ghId) : null;
    const validZoneUuid = zoneUuid && knownSyncedZones.has(zoneUuid) ? zoneUuid : null;
    return {
      id: deterministicUuid(ctx.farmId, 'sensor_readings', r.id),
      farm_id: ctx.farmId,
      zone_id: validZoneUuid,
      device_id: null,
      ph: finiteOrNull(r.ph),
      ec: finiteOrNull(r.ec),
      water_temp: finiteOrNull(r.wt),
      air_temp: finiteOrNull(r.temp),
      humidity: finiteOrNull(r.hum),
      light_lux: finiteOrNull(r.lux),
      water_level_pct: finiteOrNull(r.res),
      flow_lpm: finiteOrNull(r.flow),
      is_raining: Boolean(r.isRaining),
      recorded_at: new Date(Number(r.at) || Date.now()).toISOString(),
    };
  }

  function buildBatchPayload(ctx, b) {
    const zoneUuid = b.ghId ? deterministicUuid(ctx.farmId, 'zones', b.ghId) : null;
    const validZoneUuid = zoneUuid && knownSyncedZones.has(zoneUuid) ? zoneUuid : null;
    const h = Number(b.health);
    const healthStatus = !Number.isFinite(h) ? 'healthy' : h < 50 ? 'critical' : h < 75 ? 'attention' : 'healthy';
    return {
      id: deterministicUuid(ctx.farmId, 'crop_batches', b.id),
      farm_id: ctx.farmId,
      zone_id: validZoneUuid,
      crop_name: String(b.crop || 'Crop').slice(0, 120),
      variety: b.variety ? String(b.variety).slice(0, 120) : null,
      plant_count: Math.max(0, Math.round(Number(b.plants) || 0)),
      growth_stage: mapStageToDb(b.stage),
      planted_at: cleanDateOrNull(b.plantedOn),
      expected_harvest_at: cleanDateOrNull(b.expectedHarvest),
      health_status: healthStatus,
      notes: b.notes ? String(b.notes) : null,
    };
  }

  function buildTaskPayload(ctx, t) {
    const zoneUuid = t.ghId ? deterministicUuid(ctx.farmId, 'zones', t.ghId) : null;
    const validZoneUuid = zoneUuid && knownSyncedZones.has(zoneUuid) ? zoneUuid : null;
    let dueIso = null;
    if (t.due) {
      const timeStr = /^\d{2}:\d{2}/.test(String(t.time || '')) ? String(t.time).slice(0, 5) : '12:00';
      const parsed = Date.parse(`${t.due}T${timeStr}:00`);
      if (Number.isFinite(parsed)) dueIso = new Date(parsed).toISOString();
    }
    const status = mapTaskStatusToDb(t.status);
    let assignedTo = null;
    if (t.assignee && Array.isArray(ctx.auth.farmMembers)) {
      const m = ctx.auth.farmMembers.find(x =>
        x.farm_id === ctx.farmId &&
        (x.full_name === t.assignee || x.email === t.assignee || x.user_id === t.assignee)
      );
      if (m && isUuid(m.user_id)) assignedTo = m.user_id;
    }
    if (!assignedTo && isUuid(ctx.userId) && typeof global.currentUser === 'function' && t.assignee === global.currentUser().name) {
      assignedTo = ctx.userId;
    }
    return {
      id: deterministicUuid(ctx.farmId, 'farmer_tasks', t.id),
      farm_id: ctx.farmId,
      zone_id: validZoneUuid,
      assigned_to: assignedTo,
      title: String(t.title || 'Task').slice(0, 200),
      description: t.notes ? String(t.notes) : null,
      priority: mapPriorityToDb(t.priority),
      status,
      due_at: dueIso,
      completed_at: status === 'completed' ? new Date(Number(t.updatedAt) || Date.now()).toISOString() : null,
    };
  }

  function buildInventoryPayload(ctx, item) {
    return {
      id: deterministicUuid(ctx.farmId, 'inventory_items', item.id),
      farm_id: ctx.farmId,
      name: String(item.name || 'Item').slice(0, 160),
      category: mapCategoryToDb(item.category),
      quantity: Math.max(0, Number(item.qty) || 0),
      unit: String(item.unit || 'units').slice(0, 40),
      reorder_threshold: Math.max(0, Number(item.threshold) || 0),
    };
  }

  function buildHarvestPayload(ctx, h) {
    const zoneUuid = h.ghId ? deterministicUuid(ctx.farmId, 'zones', h.ghId) : null;
    const validZoneUuid = zoneUuid && knownSyncedZones.has(zoneUuid) ? zoneUuid : null;
    const batchUuid = h.batchId ? deterministicUuid(ctx.farmId, 'crop_batches', h.batchId) : null;
    const validBatchUuid = batchUuid && knownSyncedBatches.has(batchUuid) ? batchUuid : null;
    const grade = ['A', 'B', 'C'].includes(String(h.grade || '').toUpperCase())
      ? String(h.grade).toUpperCase()
      : 'A';
    const harvestedAt = h.date && /^\d{4}-\d{2}-\d{2}/.test(h.date)
      ? new Date(`${h.date.slice(0, 10)}T12:00:00Z`).toISOString()
      : new Date(Number(h.updatedAt) || Date.now()).toISOString();
    return {
      id: deterministicUuid(ctx.farmId, 'harvest_logs', h.id),
      farm_id: ctx.farmId,
      zone_id: validZoneUuid,
      batch_id: validBatchUuid,
      harvested_by: isUuid(ctx.userId) ? ctx.userId : null,
      crop_name: String(h.crop || 'Crop').slice(0, 120),
      weight_kg: Math.max(0, Number(h.actualKg) || 0),
      quality_grade: grade,
      revenue_qar: Math.max(0, Number(h.revenue) || 0),
      harvested_at: harvestedAt,
    };
  }

  let ensureFarmInFlight = null;
  let ensureFarmUserId = null;

  async function ensureDefaultFarm(sb, user) {
    if (!sb || !user || !isUuid(user.id)) return null;
    if (ensureFarmInFlight && ensureFarmUserId === user.id) {
      return ensureFarmInFlight;
    }
    ensureFarmUserId = user.id;
    ensureFarmInFlight = (async () => {
      try {
        // Re-check before creating so concurrent auth events never create duplicate farms
        const existingCheck = await sb.from('farms').select('id').limit(1);
        if (!existingCheck.error && Array.isArray(existingCheck.data) && existingCheck.data[0]?.id) {
          return existingCheck.data[0].id;
        }

        const fullName = String(user.user_metadata?.full_name || user.email?.split('@')[0] || 'Grower').trim();

        // Ensure profile exists cleanly if not auto-created by an auth trigger
        try {
          await sb.from('profiles').upsert({
            id: user.id,
            full_name: fullName,
            email: user.email || null,
          }, { onConflict: 'id' });
        } catch {
          try {
            await sb.from('profiles').upsert({ id: user.id }, { onConflict: 'id' });
          } catch {}
        }

        // Prefer existing create_farm RPC if present
        try {
          const { data, error } = await sb.rpc('create_farm', { p_name: 'My Farm', p_location: '' });
          if (!error && data) {
            const createdId = data?.id || data?.farm_id || (Array.isArray(data) ? data[0]?.id || data[0]?.farm_id : null);
            if (isUuid(createdId)) return createdId;
          }
        } catch {}

        // Fallback: direct insert into farms + farm_members
        try {
          const { data: farmRow, error: farmErr } = await sb
            .from('farms')
            .insert({ name: 'My Farm', location: '' })
            .select('id, name, location')
            .single();
          if (farmErr) throw farmErr;
          if (farmRow?.id) {
            const { error: memErr } = await sb.from('farm_members').insert({
              farm_id: farmRow.id,
              user_id: user.id,
              role: 'owner',
            });
            if (memErr) console.warn('farm_members insert warning:', memErr.message || memErr);
            return farmRow.id;
          }
        } catch (e) {
          console.warn('Could not auto-create default Supabase farm:', e?.message || e);
        }
        return null;
      } finally {
        ensureFarmInFlight = null;
      }
    })();
    return ensureFarmInFlight;
  }

  async function ensureZoneSynced(ctx, ghId, force = false) {
    if (!ghId || typeof global.Store === 'undefined') return null;
    const zoneUuid = deterministicUuid(ctx.farmId, 'zones', ghId);
    if (!force && knownSyncedZones.has(zoneUuid)) return zoneUuid;
    const gh = global.Store.get('greenhouses', ghId);
    if (!gh) return null;
    const payload = buildZonePayload(ctx, gh);
    const { error } = await ctx.sb.from('zones').upsert(payload, { onConflict: 'id' });
    if (!error) knownSyncedZones.add(payload.id);
    return error ? null : payload.id;
  }

  async function syncDerivedAlerts() {
    const ctx = getContext();
    if (!ctx || typeof global.alerts !== 'function') return;
    const allAlerts = global.alerts().filter(a => !a._fromSupabase);
    const stateMap = global.Store?.accountData?.alerts || {};

    const rowsToUpsert = [];
    const auditEntries = [];
    const pendingSigs = [];

    for (const a of allAlerts) {
      const alertUuid = deterministicUuid(ctx.farmId, 'alerts', a.id);
      const localState = stateMap[a.id]?.status || a.state || 'new';
      const dbStatus = localState === 'resolved' ? 'resolved' : 'open';
      const dbSeverity = a.sev === 'crit' ? 'critical' : 'warning';
      const isMuted = localState === 'acknowledged';
      const metricLabel = `${a.title}${a.detail ? ' · ' + a.detail : ''}`.slice(0, 240);

      let ghId = a.ghId || null;
      if (!ghId && a.id.startsWith('sensor-')) {
        const m = a.id.match(/^sensor-(.+)-[^-]+$/);
        if (m) ghId = m[1];
      }
      const zoneUuid = ghId ? deterministicUuid(ctx.farmId, 'zones', ghId) : null;
      const validZoneUuid = zoneUuid && knownSyncedZones.has(zoneUuid) ? zoneUuid : null;

      const sig = `${dbSeverity}|${dbStatus}|${isMuted}|${metricLabel}|${validZoneUuid || ''}`;
      if (syncAlertSentMap.get(alertUuid) === sig) continue;

      rowsToUpsert.push({
        id: alertUuid,
        farm_id: ctx.farmId,
        zone_id: validZoneUuid,
        severity: dbSeverity,
        metric_label: metricLabel,
        status: dbStatus,
        is_muted: isMuted,
        resolved_at: dbStatus === 'resolved' ? new Date().toISOString() : null,
      });

      const prevSig = syncAlertSentMap.get(alertUuid);
      pendingSigs.push({ alertUuid, sig });
      if (!prevSig) {
        auditEntries.push({
          alert_id: alertUuid,
          user_id: isUuid(ctx.userId) ? ctx.userId : null,
          action: dbStatus === 'resolved' ? 'resolved' : isMuted ? 'muted' : 'triggered',
          note: metricLabel,
        });
      }
    }

    if (!rowsToUpsert.length) return;

    const { error } = await ctx.sb.from('alerts').upsert(rowsToUpsert, { onConflict: 'id' });
    if (!error) {
      pendingSigs.forEach(({ alertUuid, sig }) => syncAlertSentMap.set(alertUuid, sig));
      if (auditEntries.length) {
        try {
          await ctx.sb.from('alert_audit_logs').insert(auditEntries);
        } catch {}
      }
    } else {
      console.warn('Supabase alert sync failed:', error.message || error);
    }
  }

  async function cleanupZoneAlerts(ctx, ghId, zoneUuid) {
    try {
      const derivedIds = new Set();
      ['temp', 'hum', 'co2', 'wt', 'ph', 'ec', 'res'].forEach(k => {
        derivedIds.add(deterministicUuid(ctx.farmId, 'alerts', `sensor-${ghId}-${k}`));
      });
      const acc = global.Store?.accountData || {};
      Object.values(acc.batches || {}).forEach(b => {
        if (!b || b.ghId !== ghId) return;
        const obs = Array.isArray(b.observations) ? b.observations : [];
        obs.forEach((o, i) => {
          if (o && o.flag) derivedIds.add(deterministicUuid(ctx.farmId, 'alerts', `disease-${b.id}-${i}`));
        });
      });
      Object.values(acc.tasks || {}).forEach(t => {
        if (t && t.ghId === ghId) {
          derivedIds.add(deterministicUuid(ctx.farmId, 'alerts', `task-${t.id}`));
        }
      });

      const zoneAlertsRes = await ctx.sb
        .from('alerts')
        .select('id')
        .eq('farm_id', ctx.farmId)
        .eq('zone_id', zoneUuid);
      const alertIdsToDelete = new Set(derivedIds);
      if (!zoneAlertsRes.error && Array.isArray(zoneAlertsRes.data)) {
        zoneAlertsRes.data.forEach(r => { if (r?.id) alertIdsToDelete.add(r.id); });
      }

      const idList = [...alertIdsToDelete];
      if (idList.length) {
        try {
          await ctx.sb.from('alert_audit_logs').delete().in('alert_id', idList);
        } catch {}
        await ctx.sb.from('alerts').delete().eq('farm_id', ctx.farmId).in('id', idList);
      }
      await ctx.sb.from('alerts').delete().eq('farm_id', ctx.farmId).eq('zone_id', zoneUuid);
    } catch {}
  }

  async function detachZoneReferences(ctx, zoneUuid) {
    const refTables = ['devices', 'crop_batches', 'farmer_tasks', 'harvest_logs', 'sensor_readings'];
    for (const t of refTables) {
      try {
        const upd = await ctx.sb
          .from(t)
          .update({ zone_id: null })
          .eq('farm_id', ctx.farmId)
          .eq('zone_id', zoneUuid);
        if (upd.error && t === 'sensor_readings') {
          await ctx.sb
            .from(t)
            .delete()
            .eq('farm_id', ctx.farmId)
            .eq('zone_id', zoneUuid);
        }
      } catch {}
    }
  }

  function syncPut(col, doc, opts = {}) {
    return enqueueWrite(async () => {
      const ctx = getContext();
      if (!doc || doc._deleted) return;
      if (!ctx) {
        if (opts.throwOnError) throw new Error('Sign in with an authorized farm account first.');
        return;
      }
      try {
        if (col === 'farm' && doc.id === 'meta') {
          const { error } = await ctx.sb.from('farms').update({
            name: String(doc.name || 'My Farm'),
            location: String(doc.location || ''),
          }).eq('id', ctx.farmId);
          if (error) throw error;
          return;
        }

        if (col === 'greenhouses') {
          const payload = buildZonePayload(ctx, doc);
          const { error } = await ctx.sb.from('zones').upsert(payload, { onConflict: 'id' });
          if (error) throw error;
          knownSyncedZones.add(payload.id);
          return;
        }

        if (col === 'targets') {
          await ensureZoneSynced(ctx, doc.id, true);
          scheduleDerivedAlertsSync();
          return;
        }

        if (col === 'readings') {
          if (doc.ghId) await ensureZoneSynced(ctx, doc.ghId);
          const payload = buildReadingPayload(ctx, doc);
          const { error } = await ctx.sb.from('sensor_readings').upsert(payload, { onConflict: 'id' });
          if (error) throw error;
          if (doc.ghId) ensureZoneSynced(ctx, doc.ghId, true).catch(() => {});
          scheduleDerivedAlertsSync();
          return;
        }

        if (col === 'batches') {
          if (doc.ghId) await ensureZoneSynced(ctx, doc.ghId);
          const payload = buildBatchPayload(ctx, doc);
          const { error } = await ctx.sb.from('crop_batches').upsert(payload, { onConflict: 'id' });
          if (error) throw error;
          knownSyncedBatches.add(payload.id);
          scheduleDerivedAlertsSync();
          return;
        }

        if (col === 'tasks') {
          if (doc.ghId) await ensureZoneSynced(ctx, doc.ghId);
          const payload = buildTaskPayload(ctx, doc);
          const { error } = await ctx.sb.from('farmer_tasks').upsert(payload, { onConflict: 'id' });
          if (error) throw error;
          scheduleDerivedAlertsSync();
          return;
        }

        if (col === 'inventory') {
          const payload = buildInventoryPayload(ctx, doc);
          const { error } = await ctx.sb.from('inventory_items').upsert(payload, { onConflict: 'id' });
          if (error) throw error;
          scheduleDerivedAlertsSync();
          return;
        }

        if (col === 'harvests') {
          if (doc.ghId) await ensureZoneSynced(ctx, doc.ghId);
          if (doc.batchId && !knownSyncedBatches.has(deterministicUuid(ctx.farmId, 'crop_batches', doc.batchId))) {
            const b = global.Store?.get('batches', doc.batchId);
            if (b) {
              const bp = buildBatchPayload(ctx, b);
              const { error: bErr } = await ctx.sb.from('crop_batches').upsert(bp, { onConflict: 'id' });
              if (!bErr) knownSyncedBatches.add(bp.id);
            }
          }
          const payload = buildHarvestPayload(ctx, doc);
          const { error } = await ctx.sb.from('harvest_logs').upsert(payload, { onConflict: 'id' });
          if (error) throw error;
          return;
        }

        if (col === 'alerts') {
          const ext = externalAlerts.find(x => x.id === doc.id || x._sbId === doc.id);
          const alertUuid = ext?._sbId || deterministicUuid(ctx.farmId, 'alerts', doc.id);
          const status = doc.status === 'resolved' ? 'resolved' : 'open';
          const isMuted = doc.status === 'acknowledged';
          const { error } = await ctx.sb.from('alerts').update({
            status,
            is_muted: isMuted,
            resolved_at: status === 'resolved' ? new Date().toISOString() : null,
          }).eq('id', alertUuid).eq('farm_id', ctx.farmId);
          if (error) throw error;
          if (!error) {
            if (ext) {
              ext.state = doc.status;
            }
            syncAlertSentMap.delete(alertUuid);
            try {
              await ctx.sb.from('alert_audit_logs').insert({
                alert_id: alertUuid,
                user_id: isUuid(ctx.userId) ? ctx.userId : null,
                action: status === 'resolved' ? 'resolved' : isMuted ? 'muted' : 'triggered',
                note: `Updated via web app (${doc.status})`,
              });
            } catch {}
          }
        }
      } catch (e) {
        console.warn(`Supabase syncPut(${col}) failed:`, e?.message || e);
        if (opts.throwOnError) throw e;
      }
    });
  }

  function syncRemove(col, id, opts = {}) {
    return enqueueWrite(async () => {
      if (!id) return;
      const ctx = getContext();
      if (!ctx) {
        if (opts.throwOnError) throw new Error('Sign in with an authorized farm account first.');
        return;
      }
      const tableMap = {
        greenhouses: 'zones',
        readings: 'sensor_readings',
        batches: 'crop_batches',
        tasks: 'farmer_tasks',
        inventory: 'inventory_items',
        harvests: 'harvest_logs',
        alerts: 'alerts',
      };
      const table = tableMap[col];
      if (!table) return;
      try {
        const rowUuid = deterministicUuid(ctx.farmId, table, id);
        if (table === 'zones') {
          await cleanupZoneAlerts(ctx, id, rowUuid);
        }
        let { error } = await ctx.sb.from(table).delete().eq('id', rowUuid).eq('farm_id', ctx.farmId);
        if (error && table === 'zones') {
          const msg = `${error.code || ''} ${error.message || ''} ${error.details || ''}`;
          if (error.code === '23503' || /foreign key|constraint|referenced|violates/i.test(msg)) {
            await detachZoneReferences(ctx, rowUuid);
            const retry = await ctx.sb.from('zones').delete().eq('id', rowUuid).eq('farm_id', ctx.farmId);
            error = retry.error;
          }
        }
        if (error) throw error;
        if (table === 'zones') {
          knownSyncedZones.delete(rowUuid);
          externalAlerts = externalAlerts.filter(a => a._zoneUuid !== rowUuid && a.link !== `#${id}`);
          syncAlertSentMap.clear();
        }
        if (table === 'crop_batches') knownSyncedBatches.delete(rowUuid);
        scheduleDerivedAlertsSync();
      } catch (e) {
        console.warn(`Supabase syncRemove(${col}) failed:`, e?.message || e);
        if (opts.throwOnError) throw e;
      }
    });
  }

  function syncTelemetry(ghId, metrics, at, opts = {}) {
    return enqueueWrite(async () => {
      if (!ghId || !metrics) return;
      const ctx = getContext();
      if (!ctx) {
        if (opts.throwOnError) throw new Error('Sign in with an authorized farm account first.');
        return;
      }
      try {
        await ensureZoneSynced(ctx, ghId);
        const zoneUuid = deterministicUuid(ctx.farmId, 'zones', ghId);
        const validZoneUuid = knownSyncedZones.has(zoneUuid) ? zoneUuid : null;
        const { error } = await ctx.sb.from('sensor_readings').insert({
          farm_id: ctx.farmId,
          zone_id: validZoneUuid,
          ph: finiteOrNull(metrics.ph),
          ec: finiteOrNull(metrics.ec),
          water_temp: finiteOrNull(metrics.wt),
          air_temp: finiteOrNull(metrics.temp),
          humidity: finiteOrNull(metrics.hum),
          water_level_pct: finiteOrNull(metrics.res),
          recorded_at: new Date(Number(at) || Date.now()).toISOString(),
        });
        if (error) throw error;
        if (validZoneUuid) ensureZoneSynced(ctx, ghId, true).catch(() => {});
        scheduleDerivedAlertsSync();
      } catch (e) {
        console.warn('Supabase telemetry sync failed:', e?.message || e);
        if (opts.throwOnError) throw e;
      }
    });
  }

  async function pushAllLocalToSupabase() {
    const ctx = getContext();
    if (!ctx || typeof global.Store === 'undefined') return;
    const acc = global.Store.accountData || {};

    const ghs = Object.values(acc.greenhouses || {}).filter(g => g && !g._deleted);
    const bs = Object.values(acc.batches || {}).filter(b => b && !b._deleted);
    const rds = Object.values(acc.readings || {}).filter(r => r && !r._deleted);
    const tks = Object.values(acc.tasks || {}).filter(t => t && !t._deleted);
    const inv = Object.values(acc.inventory || {}).filter(i => i && !i._deleted);
    const hvs = Object.values(acc.harvests || {}).filter(h => h && !h._deleted);
    if (!ghs.length && !bs.length && !rds.length && !tks.length && !inv.length && !hvs.length) {
      return;
    }

    // 1. Zones first (FK dependency for readings, batches, tasks, harvests, alerts)
    if (ghs.length) {
      const payloads = ghs.map(g => buildZonePayload(ctx, g));
      const { error } = await ctx.sb.from('zones').upsert(payloads, { onConflict: 'id' });
      if (!error) payloads.forEach(p => knownSyncedZones.add(p.id));
      else console.warn('Supabase zones backfill failed:', error.message || error);
    }

    // 2. Crop batches (FK dependency for harvest_logs)
    if (bs.length) {
      const payloads = bs.map(b => buildBatchPayload(ctx, b));
      const { error } = await ctx.sb.from('crop_batches').upsert(payloads, { onConflict: 'id' });
      if (!error) payloads.forEach(p => knownSyncedBatches.add(p.id));
      else console.warn('Supabase batches backfill failed:', error.message || error);
    }

    // 3. Readings, Tasks, Inventory, Harvests in parallel
    await Promise.all([
      rds.length ? Promise.resolve(ctx.sb.from('sensor_readings').upsert(rds.map(r => buildReadingPayload(ctx, r)), { onConflict: 'id' })).catch(() => {}) : null,
      tks.length ? Promise.resolve(ctx.sb.from('farmer_tasks').upsert(tks.map(t => buildTaskPayload(ctx, t)), { onConflict: 'id' })).catch(() => {}) : null,
      inv.length ? Promise.resolve(ctx.sb.from('inventory_items').upsert(inv.map(i => buildInventoryPayload(ctx, i)), { onConflict: 'id' })).catch(() => {}) : null,
      hvs.length ? Promise.resolve(ctx.sb.from('harvest_logs').upsert(hvs.map(h => buildHarvestPayload(ctx, h)), { onConflict: 'id' })).catch(() => {}) : null,
    ]);

    await syncDerivedAlerts();
  }

  async function fetchTables(ctx) {
    const [zonesRes, devicesRes, readingsRes, alertsRes, batchesRes, tasksRes, invRes, harvestsRes] = await Promise.all([
      ctx.sb.from('zones').select('*').eq('farm_id', ctx.farmId).order('created_at', { ascending: true }),
      ctx.sb.from('devices').select('*').eq('farm_id', ctx.farmId).order('created_at', { ascending: true }),
      ctx.sb.from('sensor_readings').select('*').eq('farm_id', ctx.farmId).order('recorded_at', { ascending: false }).limit(200),
      ctx.sb.from('alerts').select('*').eq('farm_id', ctx.farmId).order('created_at', { ascending: false }).limit(100),
      ctx.sb.from('crop_batches').select('*').eq('farm_id', ctx.farmId).order('created_at', { ascending: true }),
      ctx.sb.from('farmer_tasks').select('*').eq('farm_id', ctx.farmId).order('created_at', { ascending: true }),
      ctx.sb.from('inventory_items').select('*').eq('farm_id', ctx.farmId).order('name', { ascending: true }),
      ctx.sb.from('harvest_logs').select('*').eq('farm_id', ctx.farmId).order('harvested_at', { ascending: false }).limit(200),
    ]);
    return { ctx, zonesRes, devicesRes, readingsRes, alertsRes, batchesRes, tasksRes, invRes, harvestsRes };
  }

  function applyPulledTables(bundle) {
    if (!bundle || typeof global.Store === 'undefined') return false;
    const { ctx, zonesRes, devicesRes, readingsRes, alertsRes, batchesRes, tasksRes, invRes, harvestsRes } = bundle;
    if (!ctx) return false;
    const acc = global.Store.accountData;
    let changed = false;

    const zoneUuidToLocal = new Map();
    const rebuildZoneLookup = () => {
      zoneUuidToLocal.clear();
      Object.values(acc.greenhouses || {}).forEach(g => {
        if (!g || g._deleted) return;
        zoneUuidToLocal.set(g.id, g.id);
        zoneUuidToLocal.set(deterministicUuid(ctx.farmId, 'zones', g.id), g.id);
      });
    };
    rebuildZoneLookup();

    // 1. Zones -> greenhouses & targets
    if (!zonesRes.error && Array.isArray(zonesRes.data)) {
      const pulledZoneIds = new Set(zonesRes.data.map(z => z.id));
      zonesRes.data.forEach(z => {
        knownSyncedZones.add(z.id);
        const localId = zoneUuidToLocal.get(z.id) || z.id;
        const existing = acc.greenhouses[localId];
        if (!existing) {
          acc.greenhouses[localId] = {
            id: localId,
            code: String(z.name || 'A').slice(0, 2).toUpperCase(),
            name: z.name || 'Greenhouse',
            system: mapZoneTypeToSystem(z.zone_type),
            area: 300,
            reservoirLiters: 1800,
            zones: ['Z1'],
            main: '',
            updatedAt: Date.parse(z.created_at) || Date.now(),
          };
          zoneUuidToLocal.set(z.id, localId);
          zoneUuidToLocal.set(deterministicUuid(ctx.farmId, 'zones', localId), localId);
          changed = true;
        } else if (existing.name !== z.name && z.name) {
          existing.name = z.name;
          changed = true;
        }

        if (z.target_ph_min != null || z.target_ec_min != null || z.target_temp_min != null) {
          const prevT = acc.targets[localId]?.ranges || {};
          const baseT = typeof global.FALLBACK_TARGETS !== 'undefined' ? global.FALLBACK_TARGETS : {};
          const nextRanges = {
            ...baseT,
            ...prevT,
            ...(z.target_ph_min != null && z.target_ph_max != null ? { ph: [+z.target_ph_min, +z.target_ph_max] } : {}),
            ...(z.target_ec_min != null && z.target_ec_max != null ? { ec: [+z.target_ec_min, +z.target_ec_max] } : {}),
            ...(z.target_temp_min != null && z.target_temp_max != null ? { temp: [+z.target_temp_min, +z.target_temp_max] } : {}),
          };
          const prevJson = JSON.stringify(acc.targets[localId]?.ranges || {});
          if (!acc.targets[localId] || prevJson !== JSON.stringify(nextRanges)) {
            acc.targets[localId] = { id: localId, ranges: nextRanges };
            changed = true;
          }
        }
      });
      if (pendingOps === 0 && global.Store?._backendStateAvailable === false) {
        Object.values(acc.greenhouses || {}).forEach(g => {
          if (!g || g._deleted) return;
          const zUuid = deterministicUuid(ctx.farmId, 'zones', g.id);
          if (knownSyncedZones.has(zUuid) && !pulledZoneIds.has(zUuid)) {
            delete acc.greenhouses[g.id];
            if (acc.targets) delete acc.targets[g.id];
            knownSyncedZones.delete(zUuid);
            changed = true;
          }
        });
      }
    }

    // 2. Devices
    if (!devicesRes.error && Array.isArray(devicesRes.data)) {
      farmDevices = devicesRes.data.map(d => ({
        ...d,
        _localGhId: d.zone_id ? (zoneUuidToLocal.get(d.zone_id) || d.zone_id) : null,
      }));
    }

    // 3. Sensor readings -> Store.accountData.readings & HydrobotData (silent batch ingest)
    let ingestedLiveReadings = false;
    if (!readingsRes.error && Array.isArray(readingsRes.data)) {
      const allGhs = Object.values(acc.greenhouses || {}).filter(g => g && !g._deleted);
      const fallbackGhId = allGhs[0]?.id || null;
      const byIdReading = new Map();
      Object.values(acc.readings || {}).forEach(r => {
        if (r && !r._deleted) byIdReading.set(deterministicUuid(ctx.farmId, 'sensor_readings', r.id), r);
      });

      const sortedOldestFirst = readingsRes.data.slice().reverse();
      sortedOldestFirst.forEach(sr => {
        const matchedGhId = (sr.zone_id && zoneUuidToLocal.get(sr.zone_id)) || fallbackGhId;
        if (!matchedGhId) return;
        const atMs = Date.parse(sr.recorded_at) || Date.now();
        const metrics = {};
        if (sr.air_temp != null) metrics.temp = +sr.air_temp;
        if (sr.humidity != null) metrics.hum = +sr.humidity;
        if (sr.water_temp != null) metrics.wt = +sr.water_temp;
        if (sr.ph != null) metrics.ph = +sr.ph;
        if (sr.ec != null) metrics.ec = +sr.ec;
        if (sr.water_level_pct != null) metrics.res = +sr.water_level_pct;

        if (!byIdReading.has(sr.id)) {
          const rDoc = {
            id: sr.id,
            ghId: matchedGhId,
            at: atMs,
            by: sr.device_id ? 'Sensor node' : 'Supabase',
            ...metrics,
          };
          acc.readings[sr.id] = rDoc;
          changed = true;
        }
        if (Object.keys(metrics).length && global.HydrobotData) {
          if (global.HydrobotData.ingestSensorReading(matchedGhId, metrics, {
            at: atMs,
            source: sr.device_id ? 'sensor' : 'manual',
            silent: true,
          })) {
            ingestedLiveReadings = true;
          }
        }
      });
    }
    if (ingestedLiveReadings) {
      global.HydrobotData?.notifyHydrate?.();
    }

    // 4. Crop batches
    const batchUuidToLocal = new Map();
    if (!batchesRes.error && Array.isArray(batchesRes.data)) {
      const byUuidBatch = new Map();
      Object.values(acc.batches || {}).forEach(b => {
        if (!b || b._deleted) return;
        const uuid = deterministicUuid(ctx.farmId, 'crop_batches', b.id);
        byUuidBatch.set(uuid, b);
        batchUuidToLocal.set(b.id, b.id);
        batchUuidToLocal.set(uuid, b.id);
      });
      batchesRes.data.forEach(cb => {
        knownSyncedBatches.add(cb.id);
        const localBatch = byUuidBatch.get(cb.id);
        if (!localBatch) {
          acc.batches[cb.id] = {
            id: cb.id,
            crop: cb.crop_name || 'Crop',
            variety: cb.variety || '',
            ghId: (cb.zone_id && zoneUuidToLocal.get(cb.zone_id)) || '',
            zone: 'Z1',
            plants: Number(cb.plant_count) || 0,
            plantedOn: cb.planted_at || '',
            expectedHarvest: cb.expected_harvest_at || '',
            stage: mapDbToStage(cb.growth_stage),
            health: cb.health_status === 'critical' ? 40 : cb.health_status === 'attention' ? 65 : 92,
            estKg: 0,
            notes: cb.notes || '',
          };
          batchUuidToLocal.set(cb.id, cb.id);
          changed = true;
        } else {
          const nextStage = mapDbToStage(cb.growth_stage);
          if (localBatch.stage !== nextStage) { localBatch.stage = nextStage; changed = true; }
          if (cb.plant_count != null && Number(localBatch.plants) !== Number(cb.plant_count)) {
            localBatch.plants = Number(cb.plant_count) || 0;
            changed = true;
          }
        }
      });
    } else {
      Object.values(acc.batches || {}).forEach(b => {
        if (!b || b._deleted) return;
        batchUuidToLocal.set(b.id, b.id);
        batchUuidToLocal.set(deterministicUuid(ctx.farmId, 'crop_batches', b.id), b.id);
      });
    }

    // 5. Farmer tasks
    if (!tasksRes.error && Array.isArray(tasksRes.data)) {
      const byUuidTask = new Map();
      Object.values(acc.tasks || {}).forEach(t => {
        if (t && !t._deleted) byUuidTask.set(deterministicUuid(ctx.farmId, 'farmer_tasks', t.id), t);
      });
      tasksRes.data.forEach(ft => {
        const localTask = byUuidTask.get(ft.id);
        if (!localTask) {
          const dObj = ft.due_at ? new Date(ft.due_at) : null;
          acc.tasks[ft.id] = {
            id: ft.id,
            title: ft.title || 'Task',
            notes: ft.description || '',
            ghId: (ft.zone_id && zoneUuidToLocal.get(ft.zone_id)) || '',
            assignee: typeof global.currentUser === 'function' ? global.currentUser().name : 'Team',
            priority: mapDbToPriority(ft.priority),
            status: mapDbToTaskStatus(ft.status),
            due: dObj ? dObj.toISOString().slice(0, 10) : '',
            time: dObj ? dObj.toISOString().slice(11, 16) : '09:00',
          };
          changed = true;
        } else {
          const mappedStatus = mapDbToTaskStatus(ft.status);
          if (localTask.status !== mappedStatus) {
            localTask.status = mappedStatus;
            changed = true;
          }
        }
      });
    }

    // 6. Inventory items
    if (!invRes.error && Array.isArray(invRes.data)) {
      const byUuidInv = new Map();
      Object.values(acc.inventory || {}).forEach(i => {
        if (i && !i._deleted) byUuidInv.set(deterministicUuid(ctx.farmId, 'inventory_items', i.id), i);
      });
      invRes.data.forEach(ii => {
        const localInv = byUuidInv.get(ii.id);
        if (!localInv) {
          acc.inventory[ii.id] = {
            id: ii.id,
            name: ii.name || 'Item',
            category: mapDbToCategory(ii.category),
            qty: Number(ii.quantity) || 0,
            unit: ii.unit || 'units',
            threshold: Number(ii.reorder_threshold) || 0,
            supplier: '',
          };
          changed = true;
        } else if (ii.quantity != null && Number(localInv.qty) !== Number(ii.quantity)) {
          localInv.qty = Number(ii.quantity) || 0;
          changed = true;
        }
      });
    }

    // 7. Harvest logs
    if (!harvestsRes.error && Array.isArray(harvestsRes.data)) {
      const byUuidHarv = new Map();
      Object.values(acc.harvests || {}).forEach(h => {
        if (h && !h._deleted) byUuidHarv.set(deterministicUuid(ctx.farmId, 'harvest_logs', h.id), h);
      });
      harvestsRes.data.forEach(hl => {
        if (!byUuidHarv.has(hl.id)) {
          acc.harvests[hl.id] = {
            id: hl.id,
            batchId: (hl.batch_id && batchUuidToLocal.get(hl.batch_id)) || '',
            crop: hl.crop_name || 'Crop',
            ghId: (hl.zone_id && zoneUuidToLocal.get(hl.zone_id)) || '',
            date: hl.harvested_at ? String(hl.harvested_at).slice(0, 10) : '',
            estKg: Number(hl.weight_kg) || 0,
            actualKg: Number(hl.weight_kg) || 0,
            grade: hl.quality_grade || 'A',
            revenue: Number(hl.revenue_qar) || 0,
          };
          changed = true;
        }
      });
    }

    // 8. Alerts (merge ESP32 / manual Supabase alerts + status changes from pager)
    if (!alertsRes.error && Array.isArray(alertsRes.data)) {
      const derivedAlerts = typeof global.alerts === 'function' ? global.alerts().filter(a => !a._fromSupabase) : [];
      const derivedByUuid = new Map(derivedAlerts.map(a => [deterministicUuid(ctx.farmId, 'alerts', a.id), a]));
      const nextExternal = [];

      alertsRes.data.forEach(row => {
        const matchedDerived = derivedByUuid.get(row.id);
        if (matchedDerived) {
          const targetState = row.status === 'resolved' ? 'resolved' : row.is_muted ? 'acknowledged' : 'new';
          const curLocal = acc.alerts[matchedDerived.id]?.status || 'new';
          if (curLocal !== targetState && (row.is_muted || row.status === 'resolved')) {
            acc.alerts[matchedDerived.id] = { id: matchedDerived.id, status: targetState, updatedBy: 'Supabase' };
            changed = true;
          }
          return;
        }
        if (row.zone_id && !zoneUuidToLocal.has(row.zone_id)) {
          return;
        }
        const ghId = row.zone_id ? zoneUuidToLocal.get(row.zone_id) : null;
        const ghLabel = ghId && typeof global.ghName === 'function' ? global.ghName(ghId) : null;
        const createdMs = Date.parse(row.created_at) || Date.now();
        const ageMin = Math.max(1, Math.round((Date.now() - createdMs) / 60000));
        const state = row.status === 'resolved' ? 'resolved' : row.is_muted ? 'acknowledged' : 'new';
        const rawLabel = String(row.metric_label || 'System alert').trim();
        const sepIdx = rawLabel.indexOf(' · ');
        const parsedTitle = sepIdx > 0 ? rawLabel.slice(0, sepIdx).trim() : rawLabel;
        const parsedDetail = sepIdx > 0 ? rawLabel.slice(sepIdx + 3).trim() : '';
        const detailParts = [
          parsedDetail,
          `${ghLabel ? ghLabel + ' · ' : ''}Synced from Supabase${row.snoozed_until ? ' · Snoozed' : ''}.`,
        ].filter(Boolean);
        nextExternal.push({
          id: row.id,
          _sbId: row.id,
          _zoneUuid: row.zone_id || null,
          _fromSupabase: true,
          sev: row.severity === 'critical' ? 'crit' : 'warn',
          kind: row.status === 'escalated' ? 'Escalated alert' : 'Supabase alert',
          icon: 'alert',
          title: parsedTitle,
          detail: detailParts.join(' '),
          link: ghId ? '#' + ghId : '#alerts',
          linkLabel: ghLabel ? 'Open ' + ghLabel : 'Open alerts',
          age: ageMin,
          triggeredAt: createdMs,
          state,
          stateBy: row.is_muted ? 'Pager / Supabase' : undefined,
        });
      });
      externalAlerts = nextExternal;
      changed = true;
    }

    const ok = ![zonesRes, readingsRes, alertsRes, batchesRes, tasksRes, invRes, harvestsRes].every(r => Boolean(r?.error));
    return { changed, ok };
  }

  async function prefetchTables() {
    const ctx = getContext();
    if (!ctx || typeof global.Store === 'undefined') return null;
    try {
      return await fetchTables(ctx);
    } catch (e) {
      console.warn('Supabase prefetchTables error:', e?.message || e);
      return null;
    }
  }

  function applyPrefetchedTables(bundle) {
    const res = applyPulledTables(bundle);
    if (res && res.changed) {
      global.LiveGardenUI?.updateInPlace?.();
      global.scheduleRender?.();
    }
    return Boolean(res && res.ok);
  }

  async function pullAll(opts = {}) {
    if (pullInFlight) return pullInFlight;
    const ctx = getContext();
    if (!ctx || typeof global.Store === 'undefined') return false;
    if (!opts.pushLocalFirst && pendingOps > 0) {
      await writeChain.catch(() => {});
    }

    pullInFlight = (async () => {
      try {
        const bundle = await fetchTables(ctx);
        const res = applyPulledTables(bundle);
        if (opts.pushLocalFirst) {
          void pushAllLocalToSupabase().catch(() => {});
        }
        if (res && res.changed) {
          global.LiveGardenUI?.updateInPlace?.();
          global.scheduleRender?.();
        }
        return true;
      } catch (e) {
        console.warn('Supabase pullAll error:', e?.message || e);
        return false;
      } finally {
        pullInFlight = null;
      }
    })();

    return pullInFlight;
  }

  function schedulePull() {
    if (pullDebounceTimer) clearTimeout(pullDebounceTimer);
    pullDebounceTimer = setTimeout(() => {
      pullDebounceTimer = null;
      pullAll({ pushLocalFirst: false });
    }, 250);
  }

  function subscribeRealtime(farmId) {
    const ctx = getContext();
    if (!ctx || !isUuid(farmId || ctx.farmId)) return;
    const targetFarm = String(farmId || ctx.farmId).toLowerCase();
    try {
      unsubscribeRealtime();
      rtChannel = ctx.sb
        .channel(`hb-sync-${targetFarm}`)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'zones', filter: `farm_id=eq.${targetFarm}` }, schedulePull)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'sensor_readings', filter: `farm_id=eq.${targetFarm}` }, schedulePull)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'alerts', filter: `farm_id=eq.${targetFarm}` }, payload => {
          if (payload && payload.new) {
            global.HydrobotAlertsPush?.handleIncomingAlert?.(payload.new);
          }
          schedulePull();
        })
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'alerts', filter: `farm_id=eq.${targetFarm}` }, schedulePull)
        .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'alerts', filter: `farm_id=eq.${targetFarm}` }, schedulePull)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'devices', filter: `farm_id=eq.${targetFarm}` }, schedulePull)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'crop_batches', filter: `farm_id=eq.${targetFarm}` }, schedulePull)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'farmer_tasks', filter: `farm_id=eq.${targetFarm}` }, schedulePull)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'inventory_items', filter: `farm_id=eq.${targetFarm}` }, schedulePull)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'harvest_logs', filter: `farm_id=eq.${targetFarm}` }, schedulePull)
        .subscribe();
    } catch (e) {
      console.warn('Supabase realtime subscription skipped:', e?.message || e);
    }
  }

  function unsubscribeRealtime() {
    try {
      if (rtChannel && typeof global.sbClient !== 'undefined' && global.sbClient) {
        global.sbClient.removeChannel(rtChannel);
      }
    } catch {}
    rtChannel = null;
  }

  function reset() {
    unsubscribeRealtime();
    if (pullDebounceTimer) { clearTimeout(pullDebounceTimer); pullDebounceTimer = null; }
    if (alertsDebounceTimer) { clearTimeout(alertsDebounceTimer); alertsDebounceTimer = null; }
    writeChain = Promise.resolve();
    pendingOps = 0;
    syncAlertSentMap = new Map();
    externalAlerts = [];
    farmDevices = [];
    knownSyncedZones = new Set();
    knownSyncedBatches = new Set();
  }

  global.SupabaseSync = {
    isUuid,
    deterministicUuid,
    ensureDefaultFarm,
    syncPut,
    syncRemove,
    syncTelemetry,
    syncDerivedAlerts,
    scheduleDerivedAlertsSync,
    pushAllLocalToSupabase,
    prefetchTables,
    applyPrefetchedTables,
    pullAll,
    flush: () => writeChain,
    subscribeRealtime,
    unsubscribeRealtime,
    reset,
    getExternalAlerts: () => externalAlerts.slice(),
    getDevices: () => farmDevices.slice(),
  };
})(window);
