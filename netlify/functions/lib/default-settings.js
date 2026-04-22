const DEFAULT_SETTINGS = {
  pair: 'XAUUSD',
  symbol: 'XAU/USD',
  biasTimeframe: '1h',
  contextTimeframe: '15min',
  triggerTimeframe: '5min',
  londonSession: { start: '08:00', end: '10:00' },
  newYorkSession: { start: '13:30', end: '15:00' },
  activeScanIntervalMin: 5,
  weekendScanning: false,
  monitorEnabled: false,
  monitorStart: '17:00',
  monitorEnd: '22:00',
  monitorScanIntervalMin: 60,
  h1EmaLength: 50,
  h1FlatAtrFraction: 0.12,
  sweepLookbackCandles: 4,
  recentSwingLookback: 24,
  m5ConfirmationLookback: 6,
  m5EntryBuffer: 0.2,
  stopBuffer: 0.35,
  minSweepDistanceAtrFraction: 0.08,
  setRR: 1.5,
  maxLondonTradeIdeas: 1,
  maxNewYorkTradeIdeas: 1,
};

function clampRR(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.setRR;
  return Math.max(1.1, Math.min(5, Number(n.toFixed(1))));
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function mergeSettings(stored = {}) {
  const merged = {
    ...DEFAULT_SETTINGS,
    ...stored,
    londonSession: stored?.londonSession?.start && stored?.londonSession?.end ? stored.londonSession : DEFAULT_SETTINGS.londonSession,
    newYorkSession: stored?.newYorkSession?.start && stored?.newYorkSession?.end ? stored.newYorkSession : DEFAULT_SETTINGS.newYorkSession,
  };

  merged.activeScanIntervalMin = clampInt(merged.activeScanIntervalMin, 5, 1, 60);
  merged.monitorScanIntervalMin = clampInt(merged.monitorScanIntervalMin, 60, 5, 240);
  merged.h1EmaLength = clampInt(merged.h1EmaLength, 50, 10, 200);
  merged.sweepLookbackCandles = clampInt(merged.sweepLookbackCandles, 4, 1, 10);
  merged.recentSwingLookback = clampInt(merged.recentSwingLookback, 24, 8, 100);
  merged.m5ConfirmationLookback = clampInt(merged.m5ConfirmationLookback, 6, 2, 20);
  merged.setRR = clampRR(merged.setRR);
  merged.maxLondonTradeIdeas = clampInt(merged.maxLondonTradeIdeas, 1, 0, 10);
  merged.maxNewYorkTradeIdeas = clampInt(merged.maxNewYorkTradeIdeas, 1, 0, 10);
  merged.h1FlatAtrFraction = Number.isFinite(Number(merged.h1FlatAtrFraction)) ? Number(merged.h1FlatAtrFraction) : DEFAULT_SETTINGS.h1FlatAtrFraction;
  merged.m5EntryBuffer = Number.isFinite(Number(merged.m5EntryBuffer)) ? Number(merged.m5EntryBuffer) : DEFAULT_SETTINGS.m5EntryBuffer;
  merged.stopBuffer = Number.isFinite(Number(merged.stopBuffer)) ? Number(merged.stopBuffer) : DEFAULT_SETTINGS.stopBuffer;
  merged.minSweepDistanceAtrFraction = Number.isFinite(Number(merged.minSweepDistanceAtrFraction)) ? Number(merged.minSweepDistanceAtrFraction) : DEFAULT_SETTINGS.minSweepDistanceAtrFraction;

  return merged;
}

module.exports = {
  DEFAULT_SETTINGS,
  mergeSettings,
};
