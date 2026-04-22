const { DateTime } = require('luxon');
const { createSupabaseAdmin } = require('./supabase');
const { DEFAULT_SETTINGS, mergeSettings } = require('./default-settings');
const { ema, atr, round, clamp } = require('./math');

const SYMBOL = 'XAU/USD';
const PAIR = 'XAUUSD';
const SCANNER_CODE = 'xauusd-liquidity-sweep-background';
const APP_TZ = process.env.APP_TIMEZONE || 'Europe/London';

function jsonHeaders() {
  return {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
}

function parseTimeToMinutes(text) {
  const [h, m] = String(text || '00:00').split(':').map((v) => Number(v || 0));
  return h * 60 + m;
}

function nowLocal() {
  return DateTime.now().setZone(APP_TZ);
}

function weekdayAllowed(settings, local) {
  if (settings.weekendScanning) return true;
  return local.weekday >= 1 && local.weekday <= 5;
}

function insideWindow(local, startText, endText) {
  const minutes = local.hour * 60 + local.minute;
  const start = parseTimeToMinutes(startText);
  const end = parseTimeToMinutes(endText);
  return minutes >= start && minutes < end;
}

function sessionNameFromLocal(settings, local) {
  if (insideWindow(local, settings.londonSession.start, settings.londonSession.end)) return 'LONDON';
  if (insideWindow(local, settings.newYorkSession.start, settings.newYorkSession.end)) return 'NEW_YORK';
  return 'OFF';
}

function getScheduleState(settings, local) {
  const london = weekdayAllowed(settings, local) && insideWindow(local, settings.londonSession.start, settings.londonSession.end);
  const newYork = weekdayAllowed(settings, local) && insideWindow(local, settings.newYorkSession.start, settings.newYorkSession.end);
  const activeWindow = london || newYork;
  const monitorWindow = weekdayAllowed(settings, local) && settings.monitorEnabled && insideWindow(local, settings.monitorStart, settings.monitorEnd);
  return {
    london,
    newYork,
    activeWindow,
    monitorWindow,
    sessionName: london ? 'LONDON' : newYork ? 'NEW_YORK' : monitorWindow ? 'MONITOR' : 'OFF',
    mode: activeWindow ? 'ACTIVE' : monitorWindow ? 'MONITOR' : 'IDLE',
  };
}

function isAlignedMinute(local, intervalMin) {
  const safe = Math.max(1, Number(intervalMin || 1));
  return local.minute % safe === 0;
}

function isDueTrigger(trigger, settings, local, force = false) {
  if (force) return true;
  const schedule = getScheduleState(settings, local);
  if (trigger === 'MANUAL') return true;
  if (trigger === 'ACTIVE') return schedule.activeWindow && isAlignedMinute(local, settings.activeScanIntervalMin);
  if (trigger === 'MONITOR') return schedule.monitorWindow && isAlignedMinute(local, settings.monitorScanIntervalMin);
  return schedule.activeWindow || schedule.monitorWindow;
}

function computeNextScanText(settings, local) {
  const candidates = [];
  const pushAligned = (base, interval) => {
    let candidate = base.plus({ minutes: 1 }).startOf('minute');
    while (candidate.minute % interval !== 0) candidate = candidate.plus({ minutes: 1 });
    candidates.push(candidate);
  };

  const schedule = getScheduleState(settings, local);
  if (schedule.activeWindow) pushAligned(local, settings.activeScanIntervalMin);
  if (schedule.monitorWindow) pushAligned(local, settings.monitorScanIntervalMin);

  for (let dayOffset = 0; dayOffset < 8; dayOffset += 1) {
    const day = local.plus({ days: dayOffset }).startOf('day');
    if (!weekdayAllowed(settings, day)) continue;

    for (const s of [settings.londonSession, settings.newYorkSession]) {
      const [h, m] = String(s.start).split(':').map(Number);
      const start = day.set({ hour: h, minute: m, second: 0, millisecond: 0 });
      if (start.toMillis() > local.toMillis()) candidates.push(start);
    }

    if (settings.monitorEnabled) {
      const [h, m] = String(settings.monitorStart).split(':').map(Number);
      const start = day.set({ hour: h, minute: m, second: 0, millisecond: 0 });
      if (start.toMillis() > local.toMillis()) candidates.push(start);
    }
  }

  if (!candidates.length) return '--';
  candidates.sort((a, b) => a.toMillis() - b.toMillis());
  return candidates[0].toFormat('HH:mm');
}

async function fetchSeries(interval, outputsize = 180) {
  const key = process.env.TWELVEDATA_API_KEY;
  if (!key) throw new Error('Missing TWELVEDATA_API_KEY');
  const url = new URL('https://api.twelvedata.com/time_series');
  url.searchParams.set('symbol', SYMBOL);
  url.searchParams.set('interval', interval);
  url.searchParams.set('outputsize', String(outputsize));
  url.searchParams.set('timezone', 'UTC');
  url.searchParams.set('apikey', key);

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Twelve Data HTTP ${res.status}`);
  const json = await res.json();
  if (json.status === 'error') throw new Error(json.message || 'Twelve Data error');

  const values = Array.isArray(json.values) ? json.values.slice().reverse() : [];
  return values.map((row) => ({
    datetime: row.datetime,
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.volume || 0),
  }));
}

function toLocal(candle) {
  return DateTime.fromSQL(candle.datetime, { zone: 'utc' }).setZone(APP_TZ);
}

function lastClosed(candles, local) {
  const cutoff = local.startOf('minute').toMillis();
  return candles.filter((c) => toLocal(c).toMillis() < cutoff);
}

function buildDailyLevels(m15, local) {
  const byDate = new Map();
  for (const candle of m15) {
    const d = toLocal(candle).toISODate();
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(candle);
  }
  const dates = Array.from(byDate.keys()).sort();
  const today = local.toISODate();
  const prevDate = dates.filter((d) => d < today).at(-1);

  const prevDay = prevDate ? byDate.get(prevDate) : [];
  const todayRows = byDate.get(today) || [];

  const prevDayHigh = prevDay.length ? Math.max(...prevDay.map((c) => c.high)) : null;
  const prevDayLow = prevDay.length ? Math.min(...prevDay.map((c) => c.low)) : null;

  const asiaRows = todayRows.filter((c) => {
    const t = toLocal(c);
    const minutes = t.hour * 60 + t.minute;
    return minutes >= 0 && minutes < parseTimeToMinutes('08:00');
  });

  const londonRows = todayRows.filter((c) => {
    const t = toLocal(c);
    const minutes = t.hour * 60 + t.minute;
    return minutes >= parseTimeToMinutes('08:00') && minutes < parseTimeToMinutes('13:30');
  });

  const newYorkRows = todayRows.filter((c) => {
    const t = toLocal(c);
    const minutes = t.hour * 60 + t.minute;
    return minutes >= parseTimeToMinutes('13:30');
  });

  return {
    prevDayHigh: prevDayHigh == null ? null : round(prevDayHigh),
    prevDayLow: prevDayLow == null ? null : round(prevDayLow),
    asiaHigh: asiaRows.length ? round(Math.max(...asiaRows.map((c) => c.high))) : null,
    asiaLow: asiaRows.length ? round(Math.min(...asiaRows.map((c) => c.low))) : null,
    londonHigh: londonRows.length ? round(Math.max(...londonRows.map((c) => c.high))) : null,
    londonLow: londonRows.length ? round(Math.min(...londonRows.map((c) => c.low))) : null,
    newYorkHigh: newYorkRows.length ? round(Math.max(...newYorkRows.map((c) => c.high))) : null,
    newYorkLow: newYorkRows.length ? round(Math.min(...newYorkRows.map((c) => c.low))) : null,
  };
}

function buildRoundLevels(price) {
  if (!Number.isFinite(price)) return [];
  const step = 10;
  const nearest = Math.round(price / step) * step;
  return [nearest - step, nearest, nearest + step].map((v, idx) => ({
    name: idx === 0 ? 'Round -10' : idx === 1 ? 'Nearest Round' : 'Round +10',
    price: round(v),
    type: 'ROUND',
  }));
}

function buildSwingLevels(m15, settings) {
  const lookback = Math.max(8, Number(settings.recentSwingLookback || 24));
  const rows = m15.slice(-lookback);
  if (!rows.length) return [];
  return [
    { name: 'Recent M15 Swing High', price: round(Math.max(...rows.map((c) => c.high))), type: 'SWING' },
    { name: 'Recent M15 Swing Low', price: round(Math.min(...rows.map((c) => c.low))), type: 'SWING' },
  ];
}

function buildMeaningfulLevels(m15, latestPrice, settings, local) {
  const daily = buildDailyLevels(m15, local);
  const base = [
    { name: 'Previous Day High', price: daily.prevDayHigh, type: 'PDH' },
    { name: 'Previous Day Low', price: daily.prevDayLow, type: 'PDL' },
    { name: 'Asia High', price: daily.asiaHigh, type: 'ASIA' },
    { name: 'Asia Low', price: daily.asiaLow, type: 'ASIA' },
    { name: 'London High', price: daily.londonHigh, type: 'SESSION' },
    { name: 'London Low', price: daily.londonLow, type: 'SESSION' },
    { name: 'New York High', price: daily.newYorkHigh, type: 'SESSION' },
    { name: 'New York Low', price: daily.newYorkLow, type: 'SESSION' },
    ...buildSwingLevels(m15, settings),
    ...buildRoundLevels(latestPrice),
  ];

  const deduped = [];
  const seen = new Set();
  for (const level of base) {
    if (level.price == null) continue;
    const key = `${level.type}:${round(level.price, 1)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(level);
  }
  return { levels: deduped, daily };
}

function buildBias(h1, settings) {
  const closes = h1.map((c) => c.close);
  const ema50Arr = ema(closes, settings.h1EmaLength || 50);
  const atrArr = atr(h1, 14);
  const latest = h1.at(-1);
  const prev = h1.at(-2);
  const ema50 = ema50Arr.at(-1);
  const prevEma50 = ema50Arr.at(-2);
  const h1Atr = atrArr.at(-1);
  if (!latest || !prev || ema50 == null || prevEma50 == null || h1Atr == null) {
    return { bias: 'NEUTRAL', flat: true, ema50: round(ema50), slope: null, atr: round(h1Atr), reason: 'Not enough H1 data' };
  }

  const slope = ema50 - prevEma50;
  const distance = Math.abs(latest.close - ema50);
  const flat = Math.abs(slope) < h1Atr * Number(settings.h1FlatAtrFraction || 0.12) || distance < h1Atr * 0.08;

  let bias = 'NEUTRAL';
  if (!flat && latest.close > ema50 && slope > 0) bias = 'BULLISH';
  if (!flat && latest.close < ema50 && slope < 0) bias = 'BEARISH';

  return {
    bias,
    flat,
    ema50: round(ema50),
    slope: round(slope, 3),
    atr: round(h1Atr),
    priceVsEma: round(latest.close - ema50),
    reason: flat ? 'EMA50 is too flat or price is too compressed around it' : `${bias} by H1 EMA50 direction`,
  };
}

function candleBodyPct(candle) {
  const range = candle.high - candle.low;
  if (!range) return 0;
  return Math.abs(candle.close - candle.open) / range;
}

function rejectStrength(candle, direction) {
  const range = candle.high - candle.low;
  if (!range) return 0;
  if (direction === 'BUY') {
    const lowerWick = Math.min(candle.open, candle.close) - candle.low;
    return lowerWick / range;
  }
  const upperWick = candle.high - Math.max(candle.open, candle.close);
  return upperWick / range;
}

function findSweepSetup(m15, levels, biasObj, settings) {
  const bias = biasObj.bias;
  const m15Atr = atr(m15, 14).at(-1);
  const latestRows = m15.slice(-(Math.max(3, settings.sweepLookbackCandles) + 1), -1);
  if (!latestRows.length || m15Atr == null || bias === 'NEUTRAL') {
    return { found: false, reason: bias === 'NEUTRAL' ? 'H1 bias is not tradable' : 'Not enough M15 data', atr: round(m15Atr) };
  }

  const minSweepDistance = m15Atr * Number(settings.minSweepDistanceAtrFraction || 0.08);
  const candidates = [];

  for (const candle of latestRows) {
    for (const level of levels) {
      if (bias === 'BULLISH') {
        const swept = candle.low < level.price - minSweepDistance;
        const reclaimed = candle.close > level.price;
        const rejection = rejectStrength(candle, 'BUY');
        if (swept && reclaimed) {
          const score = ((level.price - candle.low) / m15Atr) + rejection + candleBodyPct(candle);
          candidates.push({
            direction: 'BUY',
            levelName: level.name,
            levelType: level.type,
            levelPrice: round(level.price),
            sweepCandle: candle,
            sweepExtreme: candle.low,
            reclaimClose: candle.close,
            rejectionStrength: Number(rejection.toFixed(2)),
            bodyPct: Number(candleBodyPct(candle).toFixed(2)),
            score,
          });
        }
      }

      if (bias === 'BEARISH') {
        const swept = candle.high > level.price + minSweepDistance;
        const reclaimed = candle.close < level.price;
        const rejection = rejectStrength(candle, 'SELL');
        if (swept && reclaimed) {
          const score = ((candle.high - level.price) / m15Atr) + rejection + candleBodyPct(candle);
          candidates.push({
            direction: 'SELL',
            levelName: level.name,
            levelType: level.type,
            levelPrice: round(level.price),
            sweepCandle: candle,
            sweepExtreme: candle.high,
            reclaimClose: candle.close,
            rejectionStrength: Number(rejection.toFixed(2)),
            bodyPct: Number(candleBodyPct(candle).toFixed(2)),
            score,
          });
        }
      }
    }
  }

  if (!candidates.length) {
    return { found: false, reason: 'No valid M15 liquidity sweep with reclaim found', atr: round(m15Atr) };
  }

  candidates.sort((a, b) => b.score - a.score);
  return {
    found: true,
    atr: round(m15Atr),
    ...candidates[0],
  };
}

function findM5Confirmation(m5, sweepSetup, settings, local) {
  if (!sweepSetup?.found) return { confirmed: false, reason: 'No sweep selected' };
  const sweepTime = toLocal(sweepSetup.sweepCandle);
  const sweepMillis = sweepTime.toMillis();
  const cutoff = local.startOf('minute').toMillis();
  const rows = m5.filter((c) => {
    const millis = toLocal(c).toMillis();
    return millis > sweepMillis && millis < cutoff;
  });
  const recent = rows.slice(-Math.max(2, settings.m5ConfirmationLookback || 6));
  if (!recent.length) return { confirmed: false, reason: 'Waiting for M5 confirmation after the sweep candle' };

  if (sweepSetup.direction === 'BUY') {
    const confirmation = recent.find((c) => c.close > sweepSetup.sweepCandle.high);
    if (!confirmation) return { confirmed: false, reason: 'Sweep is in place but M5 has not closed above the sweep high yet' };
    return { confirmed: true, candle: confirmation, reason: 'M5 closed above the sweep high' };
  }

  const confirmation = recent.find((c) => c.close < sweepSetup.sweepCandle.low);
  if (!confirmation) return { confirmed: false, reason: 'Sweep is in place but M5 has not closed below the sweep low yet' };
  return { confirmed: true, candle: confirmation, reason: 'M5 closed below the sweep low' };
}

function buildTrade(sweepSetup, confirmation, settings) {
  if (!sweepSetup?.found || !confirmation?.confirmed) return null;

  const entryBuffer = Number(settings.m5EntryBuffer || 0.2);
  const stopBuffer = Number(settings.stopBuffer || 0.35);

  if (sweepSetup.direction === 'BUY') {
    const entry = round(confirmation.candle.high + entryBuffer);
    const stop = round(sweepSetup.sweepExtreme - stopBuffer);
    const risk = entry - stop;
    if (risk <= 0) return null;
    return {
      direction: 'BUY',
      entry,
      stop,
      target: round(entry + risk * Number(settings.setRR || 1.5)),
      rr: Number(Number(settings.setRR || 1.5).toFixed(1)),
      actionable: true,
      risk: round(risk),
    };
  }

  const entry = round(confirmation.candle.low - entryBuffer);
  const stop = round(sweepSetup.sweepExtreme + stopBuffer);
  const risk = stop - entry;
  if (risk <= 0) return null;
  return {
    direction: 'SELL',
    entry,
    stop,
    target: round(entry - risk * Number(settings.setRR || 1.5)),
    rr: Number(Number(settings.setRR || 1.5).toFixed(1)),
    actionable: true,
    risk: round(risk),
  };
}

function buildChecklist(schedule, biasObj, sweepSetup, confirmation, trade, withinCap) {
  return [
    { key: 'window', label: 'Inside locked session window', passed: schedule.activeWindow },
    { key: 'bias', label: 'H1 EMA50 bias is clear', passed: biasObj.bias !== 'NEUTRAL' && !biasObj.flat },
    { key: 'sweep', label: 'M15 liquidity sweep reclaimed a meaningful level', passed: !!sweepSetup?.found },
    { key: 'm5', label: 'M5 confirmation is present', passed: !!confirmation?.confirmed },
    { key: 'trade', label: 'Trade structure is valid', passed: !!trade },
    { key: 'cap', label: 'Session idea cap has room', passed: withinCap },
  ];
}

function computeProgress(checklist) {
  if (!Array.isArray(checklist) || !checklist.length) return 0;
  const passed = checklist.filter((item) => item.passed).length;
  return clamp(Math.round((passed / checklist.length) * 100), 0, 100);
}

function buildSummaryAndState(schedule, biasObj, sweepSetup, confirmation, trade, withinCap) {
  if (!schedule.activeWindow) {
    return {
      state: 'NO_TRADE',
      summary: 'Outside the locked London / New York scan windows.',
    };
  }

  if (biasObj.bias === 'NEUTRAL' || biasObj.flat) {
    return {
      state: 'NO_TRADE',
      summary: biasObj.reason || 'H1 EMA50 is too flat or messy.',
    };
  }

  if (!sweepSetup?.found) {
    return {
      state: 'NO_TRADE',
      summary: sweepSetup?.reason || 'No valid M15 sweep.',
    };
  }

  if (!confirmation?.confirmed) {
    return {
      state: 'WE_ARE_CLOSE',
      summary: confirmation?.reason || 'Sweep is there, waiting for M5 confirmation.',
    };
  }

  if (!trade) {
    return {
      state: 'NO_TRADE',
      summary: 'Confirmation exists but the trade structure is not valid enough to post.',
    };
  }

  if (!withinCap) {
    return {
      state: 'NO_TRADE',
      summary: 'A valid setup exists, but the session idea limit has already been reached.',
    };
  }

  return {
    state: trade.direction === 'BUY' ? 'BUY_IDEA' : 'SELL_IDEA',
    summary: `${trade.direction} idea after ${sweepSetup.levelName} sweep and reclaim.`,
  };
}

function todayRange(local) {
  return {
    start: local.startOf('day').toUTC().toISO(),
    end: local.endOf('day').toUTC().toISO(),
  };
}

async function countSessionIdeas(supabase, session, local) {
  const { start, end } = todayRange(local);
  const { count, error } = await supabase
    .from('trade_ideas')
    .select('id', { count: 'exact', head: true })
    .eq('scanner_code', SCANNER_CODE)
    .eq('session', session)
    .gte('scan_time', start)
    .lte('scan_time', end);

  if (error) throw error;
  return count || 0;
}

function fingerprintFor(local, session, sweepSetup, trade) {
  const sweepTime = toLocal(sweepSetup.sweepCandle).toFormat('yyyyLLdd-HHmm');
  return [
    SCANNER_CODE,
    local.toFormat('yyyyLLdd'),
    session,
    sweepSetup.direction,
    sweepSetup.levelType,
    round(sweepSetup.levelPrice, 1),
    sweepTime,
    round(trade.entry, 2),
  ].join('|');
}

function statsFromIdeas(rows) {
  const totalIdeas = rows.length;
  const wins = rows.filter((r) => r.status === 'WIN').length;
  const losses = rows.filter((r) => r.status === 'LOSS').length;
  const active = rows.filter((r) => r.status === 'ACTIVE').length;
  const expired = rows.filter((r) => r.status === 'EXPIRED').length;
  const close = rows.filter((r) => r.state === 'WE_ARE_CLOSE').length;
  const passed = rows.filter((r) => r.status === 'PASSED').length;
  const winRate = totalIdeas ? Math.round((wins / totalIdeas) * 100) : 0;
  return { totalIdeas, wins, losses, active, expired, close, passed, winRate };
}

async function loadIdeasAndStats(supabase) {
  const { data: ideas, error } = await supabase
    .from('trade_ideas')
    .select('*')
    .eq('scanner_code', SCANNER_CODE)
    .order('scan_time', { ascending: false })
    .limit(25);

  if (error) throw error;
  return {
    ideas: (ideas || []).map((row) => ({
      time: row.scan_time,
      state: row.state,
      direction: row.direction,
      session: row.session,
      entry: row.entry,
      stop: row.stop,
      target: row.target,
      rr: row.rr,
      status: row.status,
    })),
    stats: statsFromIdeas(ideas || []),
  };
}

function buildDashboardPayload(stateRow, settingsProfile, nextScanText, ideas, stats) {
  const payload = stateRow?.raw_payload || {};
  const checklist = Array.isArray(stateRow?.checklist) ? stateRow.checklist : payload.checklist || [];
  const keyLevels = stateRow?.key_levels || payload.keyLevels || {};

  return {
    ok: true,
    scanner: {
      pair: PAIR,
      state: stateRow?.state || 'NO_TRADE',
      summary: stateRow?.summary || 'No scan state yet.',
      progressPercent: stateRow?.progress_percent || 0,
      lastScanAt: stateRow?.last_scan_time || null,
      nextScanText: nextScanText || '--',
      settingsProfile,
      price: payload.currentPrice ?? keyLevels.currentPrice ?? null,
      bias: stateRow?.bias || payload.bias || '--',
      session: stateRow?.session || payload.session || '--',
      pullbackContext: payload.pullbackContext || '--',
      confirmationContext: payload.confirmationContext || '--',
      checklist,
      trade: {
        direction: stateRow?.direction || payload.trade?.direction || null,
        entry: stateRow?.entry ?? payload.trade?.entry ?? null,
        stop: stateRow?.stop ?? payload.trade?.stop ?? null,
        target: stateRow?.target ?? payload.trade?.target ?? null,
        rr: stateRow?.rr ?? payload.trade?.rr ?? payload.setRR ?? null,
        actionable: !!payload.trade?.actionable,
      },
      configuredRR: payload.setRR ?? null,
      levels: {
        currentPrice: keyLevels.currentPrice ?? null,
        h1Ema50: keyLevels.h1Ema50 ?? null,
        h1Atr: keyLevels.h1Atr ?? null,
        m15Atr: keyLevels.m15Atr ?? null,
        sweepLevel: keyLevels.sweepLevel ?? null,
        sweepExtreme: keyLevels.sweepExtreme ?? null,
        previousDayHigh: keyLevels.previousDayHigh ?? null,
        previousDayLow: keyLevels.previousDayLow ?? null,
        asiaHigh: keyLevels.asiaHigh ?? null,
        asiaLow: keyLevels.asiaLow ?? null,
        recentSwingHigh: keyLevels.recentSwingHigh ?? null,
        recentSwingLow: keyLevels.recentSwingLow ?? null,
        roundNumber: keyLevels.roundNumber ?? null,
        trigger: keyLevels.trigger ?? null,
      },
      reasoning: stateRow?.reasoning || payload.reasoning || '--',
      ideas,
      stats,
    },
  };
}

async function loadRuntimeSettings() {
  const supabase = createSupabaseAdmin();
  const { data, error } = await supabase
    .from('scanner_settings')
    .select('*')
    .eq('id', 1)
    .maybeSingle();

  if (error) throw error;
  const merged = mergeSettings(data?.settings || {});
  return {
    ok: true,
    settings: merged,
    isDefaultProfile: !data || !!data.is_default_profile,
  };
}

async function saveRuntimeSettings(payload) {
  const supabase = createSupabaseAdmin();
  const settings = mergeSettings(payload || {});
  const { error } = await supabase.from('scanner_settings').upsert({
    id: 1,
    scanner_code: SCANNER_CODE,
    settings,
    is_default_profile: false,
    updated_at: new Date().toISOString(),
  });

  if (error) throw error;
  return { ok: true, settings, isDefaultProfile: false };
}

async function resetRuntimeSettings() {
  const supabase = createSupabaseAdmin();
  const settings = mergeSettings(DEFAULT_SETTINGS);
  const { error } = await supabase.from('scanner_settings').upsert({
    id: 1,
    scanner_code: SCANNER_CODE,
    settings,
    is_default_profile: true,
    updated_at: new Date().toISOString(),
  });

  if (error) throw error;
  return { ok: true, settings, isDefaultProfile: true };
}

async function loadDashboardState() {
  const supabase = createSupabaseAdmin();
  const [{ data: stateRow, error: stateError }, settingsResult] = await Promise.all([
    supabase.from('scanner_state').select('*').eq('id', 1).maybeSingle(),
    loadRuntimeSettings(),
  ]);
  if (stateError) throw stateError;
  const local = nowLocal();
  const { ideas, stats } = await loadIdeasAndStats(supabase);
  return buildDashboardPayload(stateRow, settingsResult.isDefaultProfile ? 'DEFAULT' : 'CUSTOM', computeNextScanText(settingsResult.settings, local), ideas, stats);
}

async function upsertTradeIdea(supabase, local, session, state, biasObj, trade, summary, checklist, sweepSetup, payload) {
  const fingerprint = fingerprintFor(local, session, sweepSetup, trade);
  const { data: existing, error: existingError } = await supabase
    .from('trade_ideas')
    .select('id')
    .eq('fingerprint', fingerprint)
    .maybeSingle();

  if (existingError) throw existingError;
  if (existing?.id) return false;

  const insertPayload = {
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state,
    direction: trade.direction,
    bias: biasObj.bias,
    session,
    entry: trade.entry,
    stop: trade.stop,
    target: trade.target,
    rr: trade.rr,
    progress_percent: payload.progressPercent,
    summary,
    checklist,
    status: 'ACTIVE',
    fingerprint,
    scan_time: local.toUTC().toISO(),
  };

  const { error } = await supabase.from('trade_ideas').insert(insertPayload);
  if (error) throw error;
  return true;
}

async function updateIdeaOutcomesIfNeeded(supabase, m5, local) {
  const { data: activeIdeas, error } = await supabase
    .from('trade_ideas')
    .select('*')
    .eq('scanner_code', SCANNER_CODE)
    .eq('status', 'ACTIVE')
    .order('scan_time', { ascending: true });

  if (error) throw error;
  if (!activeIdeas?.length) return;

  const cutoff = local.startOf('minute').toMillis();
  const closedM5 = m5.filter((c) => toLocal(c).toMillis() <= cutoff);
  for (const idea of activeIdeas) {
    const ideaMillis = DateTime.fromISO(idea.scan_time, { zone: 'utc' }).toMillis();
    const sinceIdea = closedM5.filter((c) => DateTime.fromSQL(c.datetime, { zone: 'utc' }).toMillis() >= ideaMillis);
    let nextStatus = null;
    let outcomePrice = null;

    for (const candle of sinceIdea) {
      if (idea.direction === 'BUY') {
        if (candle.low <= Number(idea.stop)) {
          nextStatus = 'LOSS';
          outcomePrice = idea.stop;
          break;
        }
        if (candle.high >= Number(idea.target)) {
          nextStatus = 'WIN';
          outcomePrice = idea.target;
          break;
        }
      } else if (idea.direction === 'SELL') {
        if (candle.high >= Number(idea.stop)) {
          nextStatus = 'LOSS';
          outcomePrice = idea.stop;
          break;
        }
        if (candle.low <= Number(idea.target)) {
          nextStatus = 'WIN';
          outcomePrice = idea.target;
          break;
        }
      }
    }

    const ageMinutes = Math.max(0, Math.floor(local.diff(DateTime.fromISO(idea.scan_time).setZone(APP_TZ), 'minutes').minutes));
    if (!nextStatus && ageMinutes >= 180) {
      nextStatus = 'EXPIRED';
    }

    if (nextStatus) {
      const { error: updateError } = await supabase
        .from('trade_ideas')
        .update({
          status: nextStatus,
          outcome_price: outcomePrice,
          updated_at: new Date().toISOString(),
        })
        .eq('id', idea.id);

      if (updateError) throw updateError;
    }
  }
}

async function runScan({ trigger = 'MANUAL', force = false } = {}) {
  const supabase = createSupabaseAdmin();
  const settingsResult = await loadRuntimeSettings();
  const settings = settingsResult.settings;
  const local = nowLocal();

  if (!isDueTrigger(trigger, settings, local, force)) {
    return loadDashboardState();
  }

  const [h1Series, m15Series, m5Series] = await Promise.all([
    fetchSeries(settings.biasTimeframe, 180),
    fetchSeries(settings.contextTimeframe, 220),
    fetchSeries(settings.triggerTimeframe, 220),
  ]);

  const h1 = lastClosed(h1Series, local);
  const m15 = lastClosed(m15Series, local);
  const m5 = lastClosed(m5Series, local);

  if (!h1.length || !m15.length || !m5.length) throw new Error('Provider returned insufficient candle data');

  await updateIdeaOutcomesIfNeeded(supabase, m5, local);

  const schedule = getScheduleState(settings, local);
  const biasObj = buildBias(h1, settings);
  const currentPrice = round(m5.at(-1)?.close);
  const meaningful = buildMeaningfulLevels(m15, currentPrice, settings, local);
  const sweepSetup = findSweepSetup(m15, meaningful.levels, biasObj, settings);
  const confirmation = findM5Confirmation(m5, sweepSetup, settings, local);
  const trade = buildTrade(sweepSetup, confirmation, settings);

  const liveSession = schedule.london ? 'LONDON' : schedule.newYork ? 'NEW_YORK' : 'OFF';
  const currentCount = liveSession === 'OFF' ? 0 : await countSessionIdeas(supabase, liveSession, local);
  const sessionCap = liveSession === 'LONDON' ? settings.maxLondonTradeIdeas : liveSession === 'NEW_YORK' ? settings.maxNewYorkTradeIdeas : 0;
  const withinCap = liveSession === 'OFF' ? true : currentCount < sessionCap;

  const summaryState = buildSummaryAndState(schedule, biasObj, sweepSetup, confirmation, trade, withinCap);
  const checklist = buildChecklist(schedule, biasObj, sweepSetup, confirmation, trade, withinCap);
  const progressPercent = computeProgress(checklist);

  const pullbackContext = sweepSetup?.found
    ? `${sweepSetup.direction} sweep of ${sweepSetup.levelName} at ${round(sweepSetup.levelPrice)}`
    : 'No valid sweep reclaimed on M15';
  const confirmationContext = confirmation?.confirmed
    ? confirmation.reason
    : confirmation?.reason || 'Waiting for confirmation';
  const reasoning = [
    `Bias: ${biasObj.reason}.`,
    sweepSetup?.found
      ? `Sweep: ${sweepSetup.direction} setup through ${sweepSetup.levelName}, reclaim close ${round(sweepSetup.reclaimClose)}.`
      : `Sweep: ${sweepSetup?.reason || 'No valid sweep.'}`,
    `Confirmation: ${confirmationContext}.`,
    trade
      ? `Trade: entry ${trade.entry}, stop ${trade.stop}, target ${trade.target}, Set RR ${trade.rr}.`
      : 'Trade: no valid trade structure yet.',
    liveSession !== 'OFF'
      ? `Session cap: ${currentCount}/${sessionCap} used in ${liveSession}.`
      : 'Session cap: outside active creation window.',
  ].join(' ');

  const keyLevels = {
    currentPrice,
    h1Ema50: biasObj.ema50,
    h1Atr: biasObj.atr,
    m15Atr: sweepSetup?.atr ?? null,
    sweepLevel: sweepSetup?.levelPrice ?? null,
    sweepExtreme: sweepSetup?.sweepExtreme == null ? null : round(sweepSetup.sweepExtreme),
    previousDayHigh: meaningful.daily.prevDayHigh,
    previousDayLow: meaningful.daily.prevDayLow,
    asiaHigh: meaningful.daily.asiaHigh,
    asiaLow: meaningful.daily.asiaLow,
    recentSwingHigh: meaningful.levels.find((l) => l.name === 'Recent M15 Swing High')?.price ?? null,
    recentSwingLow: meaningful.levels.find((l) => l.name === 'Recent M15 Swing Low')?.price ?? null,
    roundNumber: meaningful.levels.find((l) => l.name === 'Nearest Round')?.price ?? null,
    trigger: trade?.entry ?? null,
  };

  const rawPayload = {
    trigger,
    runAt: local.toISO(),
    currentPrice,
    bias: biasObj.bias,
    session: liveSession,
    setRR: Number(settings.setRR || 1.5),
    pullbackContext,
    confirmationContext,
    keyLevels,
    trade,
    checklist,
    reasoning,
    progressPercent,
  };

  const stateRow = {
    id: 1,
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state: summaryState.state,
    direction: trade?.direction || null,
    bias: biasObj.bias,
    session: liveSession,
    entry: trade?.entry ?? null,
    stop: trade?.stop ?? null,
    target: trade?.target ?? null,
    rr: trade?.rr ?? null,
    progress_percent: progressPercent,
    summary: summaryState.summary,
    key_levels: keyLevels,
    checklist,
    reasoning,
    last_scan_time: local.toUTC().toISO(),
    raw_payload: rawPayload,
    updated_at: new Date().toISOString(),
  };

  const { error: stateError } = await supabase.from('scanner_state').upsert(stateRow);
  if (stateError) throw stateError;

  if ((summaryState.state === 'BUY_IDEA' || summaryState.state === 'SELL_IDEA') && trade && withinCap && schedule.activeWindow) {
    await upsertTradeIdea(supabase, local, liveSession, summaryState.state, biasObj, trade, summaryState.summary, checklist, sweepSetup, rawPayload);
  }

  const { error: runError } = await supabase.from('scanner_runs').insert({
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state: summaryState.state,
    progress_percent: progressPercent,
    summary: summaryState.summary,
    scan_time: local.toUTC().toISO(),
  });
  if (runError) throw runError;

  const { ideas, stats } = await loadIdeasAndStats(supabase);
  return {
    ok: true,
    dashboard: buildDashboardPayload(stateRow, settingsResult.isDefaultProfile ? 'DEFAULT' : 'CUSTOM', computeNextScanText(settings, local), ideas, stats).scanner,
  };
}

module.exports = {
  jsonHeaders,
  loadRuntimeSettings,
  saveRuntimeSettings,
  resetRuntimeSettings,
  loadDashboardState,
  runScan,
};
