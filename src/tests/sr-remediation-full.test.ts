import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateBreakoutRetestSystem } from '../analysis/breakout-retest/index.ts';
import { runCausalSRBacktest } from '../analysis/sr-signals/causal-backtest.ts';
import {
  buildSRSignalRecordFromSetup,
  gradeSRSignalAgainstBar,
  gradeSRSignalAgainstLivePrice,
  isStrictAPlusSRRecord,
  isStrictAPlusSRSetup,
} from '../analysis/sr-signals/history.ts';
import { validateOverextendedSetupIndependent } from '../analysis/sr-signals/overextension.ts';
import { runDeterministicAnalysis } from '../analysis/engine.ts';
import { buildAdvancedSRReport } from '../analysis/support-resistance/advanced.ts';
import { createCausalTrendlinePair } from '../analysis/trendlines/index.ts';
import {
  DEFAULT_SMART_ALERT_CONFIG,
  DEFAULT_TECHNICAL_SETTINGS,
} from '../shared/constants/index.ts';
import type {
  AdvancedSRZone,
  Candle,
  SmartTradeSetupAlert,
  Trendline,
} from '../shared/types/index.ts';
import { SRSignalHistoryManager } from '../monitoring/alerts/sr-signal-history.ts';
import { PlatformSqliteStore } from '../storage/platform-db.ts';

function makeBar(
  time: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 1200,
  isClosed = true
): Candle {
  return { time, open, high, low, close, volume, isClosed };
}

function makeMockSetup(overrides?: Partial<SmartTradeSetupAlert>): SmartTradeSetupAlert {
  return {
    id: 'test:remed:1',
    dedupeKey: 'BTCUSDT:15m:zone:remed:BUY:RETEST_CONFIRMED:1700000000',
    symbol: 'BTCUSDT',
    timeframe: '15m',
    direction: 'BUY',
    stage: 'RETEST_CONFIRMED',
    status: 'TRIGGERED',
    setupKind: 'breakout_retest',
    retestOutcome: 'confirmed',
    sourceType: 'sr_zone',
    sourceId: 'zone:remed',
    sourceLabel: 'Major Support S',
    levelStrength: 'Strong',
    levelTier: 'S',
    entryZone: { lower: 100.0, upper: 100.4 },
    entryPrice: 100.2,
    stopLoss: 99.0, // risk = 1.2
    tp1: 102.6, // 2.0R
    tp2: 105.0, // 4.0R
    riskRewardRatio: 2.0,
    tp2RiskReward: 4.0,
    netRiskRewardRatio: 1.88,
    netTp2RiskReward: 3.88,
    confluenceScore: 86,
    confirmationStatusLabel: 'BUY Confirmed',
    confirmationDetails: ['Confirmed Retest'],
    obstructionWarning: null,
    marketStructureContext: 'BULLISH',
    mtfTrend: 'bullish',
    paPattern: 'Bullish Pin Rejection',
    volumeRatio: 1.5,
    hasTrendlineConfluence: false,
    limitFillPrice: 100.2,
    limitFillValidated: true,
    breakoutTime: 1700000000000,
    retestTime: 1700000900000,
    detectedAt: 1700000900000,
    updatedAt: 1700000900000,
    triggeredAt: 1700000900000,
    expiredAt: null,
    ...overrides,
  };
}

function makeDescendingBreakoutSeries(): Candle[] {
  const start = 1700000000;
  const candles: Candle[] = [];
  // Generate 120 warmup bars establishing clear descending resistance highs around bars 75, 92, 106, then decisive breakout + retest
  for (let i = 0; i < 140; i++) {
    const t = start + i * 900;
    if (i < 70) {
      const base = 114 - i * 0.05 + Math.sin(i * 0.45) * 1.4;
      candles.push(makeBar(t, base - 0.3, base + 0.7, base - 0.7, base + 0.2, 1100));
    } else if (i === 75) {
      // Pivot High 1: 112.0
      candles.push(makeBar(t, 110.5, 112.0, 110.2, 111.0, 1300));
    } else if (i === 92) {
      // Pivot High 2: 108.6 (slope = -0.2 / bar => line(i) = 112.0 - 0.2 * (i - 75))
      candles.push(makeBar(t, 107.6, 108.6, 107.2, 107.9, 1350));
    } else if (i === 108) {
      // Touch 3 right along projected line = 112.0 - 0.2 * 33 = 105.4
      candles.push(makeBar(t, 104.5, 105.42, 104.1, 104.3, 1400));
    } else if (i >= 109 && i <= 114) {
      const lineP = 112.0 - 0.2 * (i - 75);
      const lowP = lineP - 1.8;
      candles.push(makeBar(t, lowP + 0.2, lineP - 0.5, lowP, lowP + 0.4, 1250));
    } else if (i === 115) {
      // Strong bullish breakout close above projected line = 112.0 - 0.2 * 40 = 104.0
      candles.push(makeBar(t, 103.3, 105.4, 103.2, 105.2, 2200));
    } else if (i === 116) {
      // Clean pullback retest onto broken descending TL = 103.8 -> Bullish Pin Close above line
      candles.push(makeBar(t, 104.6, 105.5, 103.75, 105.35, 1650));
    } else if (i > 116) {
      // Post-retest continuation up
      const climb = 105.35 + (i - 116) * 0.25;
      candles.push(makeBar(t, climb - 0.2, climb + 0.6, climb - 0.3, climb + 0.4, 1300));
    } else {
      const lineP = 112.0 - 0.2 * (i - 75);
      const mid = lineP - 2.2 - Math.sin(i * 0.6) * 0.6;
      candles.push(makeBar(t, mid - 0.2, Math.min(lineP - 0.9, mid + 0.6), mid - 0.7, mid + 0.1, 1050));
    }
  }
  return candles;
}

describe('Advanced S&R Engine Critical Remediation Verification', () => {
  it('Defect #1: causal trendline pairs and full backtest prefixes are strictly non-repainting', () => {
    const fullCandles = makeDescendingBreakoutSeries();
    const cutoffIdx = 120;
    const prefixCandles = fullCandles.slice(0, cutoffIdx);

    const p1 = { index: 75, time: fullCandles[75].time, price: fullCandles[75].high };
    const p2 = {
      index: 92,
      time: fullCandles[92].time,
      price: fullCandles[92].high,
      confirmIdx: 94,
      confirmTime: fullCandles[94].time,
    };

    const tlPrefix = createCausalTrendlinePair({
      candles: prefixCandles,
      p1,
      p2,
      kind: 'bearish_resistance',
      atrAtConfirm: 1.0,
      symbol: 'BTCUSDT',
      timeframe: '15m',
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const tlFull = createCausalTrendlinePair({
      candles: fullCandles,
      p1,
      p2,
      kind: 'bearish_resistance',
      atrAtConfirm: 1.0,
      symbol: 'BTCUSDT',
      timeframe: '15m',
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    expect(tlPrefix).not.toBeNull();
    expect(tlFull).not.toBeNull();
    expect(tlPrefix!.trendline.p1Price).toBe(tlFull!.trendline.p1Price);
    expect(tlPrefix!.slopePerBar).toBe(tlFull!.slopePerBar);
    expect(tlPrefix!.trendline.confirmationTime).toBe(tlFull!.trendline.confirmationTime);

    const btPrefix = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: prefixCandles,
      config: { ...DEFAULT_SMART_ALERT_CONFIG, requireMtfAlignment: false, includeWeakLevels: true },
    });
    const btFull = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: fullCandles,
      config: { ...DEFAULT_SMART_ALERT_CONFIG, requireMtfAlignment: false, includeWeakLevels: true },
    });

    const cutoffMs = prefixCandles[prefixCandles.length - 1].time * 1000;
    const prefixSigKeys = btPrefix.signals.map((s) => `${s.dedupeKey}:${s.entryPrice}:${s.stopLoss}`).sort();
    const fullUpToCutoffKeys = btFull.signals
      .filter((s) => s.entryTime <= cutoffMs)
      .map((s) => `${s.dedupeKey}:${s.entryPrice}:${s.stopLoss}`)
      .sort();
    expect(fullUpToCutoffKeys).toEqual(prefixSigKeys);

    const snapPrefix = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: prefixCandles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: {
        symbol: 'BTCUSDT',
        assetClass: 'CRYPTO',
        providerName: 'test',
        hasHistoricalCredentials: false,
        hasStreamingFeed: false,
        connectionStatus: 'CONNECTED',
        lastUpdateTime: null,
        feedDelaySeconds: 0,
      },
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const snapFull = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: fullCandles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: {
        symbol: 'BTCUSDT',
        assetClass: 'CRYPTO',
        providerName: 'test',
        hasHistoricalCredentials: false,
        hasStreamingFeed: false,
        connectionStatus: 'CONNECTED',
        lastUpdateTime: null,
        feedDelaySeconds: 0,
      },
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const reportPrefix = buildAdvancedSRReport({
      activeSnapshot: snapPrefix,
      mtfSnapshots: [],
      smartAlertConfig: { ...DEFAULT_SMART_ALERT_CONFIG, requireMtfAlignment: false, includeWeakLevels: true },
      includeCausalBacktest: true,
    });
    const reportFull = buildAdvancedSRReport({
      activeSnapshot: snapFull,
      mtfSnapshots: [],
      smartAlertConfig: { ...DEFAULT_SMART_ALERT_CONFIG, requireMtfAlignment: false, includeWeakLevels: true },
      includeCausalBacktest: true,
    });
    expect(reportFull.strictAPlusAccuracy).toBeDefined();
    for (const prevZ of reportPrefix.zones) {
      if (prevZ.invalidationTime) {
        const matchZ = reportFull.zones.find((z) => z.id === prevZ.id);
        if (matchZ) {
          expect(matchZ.invalidationTime).toBe(prevZ.invalidationTime);
        }
      }
    }
  });

  it('Defect #2 & #5: causal trendline_retest backtests causally and live engine strictly enforces minNetRiskReward', () => {
    const candles = makeDescendingBreakoutSeries();
    const btRes = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      config: { ...DEFAULT_SMART_ALERT_CONFIG, requireMtfAlignment: false, includeWeakLevels: true },
    });

    const hasCausalTlMarker = btRes.markers.some(
      (m) => m.kind === 'tl_breakout' || m.kind === 'tl_retest_confirmed' || m.kind === 'tl_retest_failed'
    );
    expect(hasCausalTlMarker).toBe(true);

    // Live trendline_retest must NOT bypass minNetRiskReward with Math.min(config, netRR1)
    const p1Idx = 75;
    const p2Idx = 92;
    const tl: Trendline = {
      id: 'BTCUSDT:15m:tl:bearish_resistance:test',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      kind: 'bearish_resistance',
      p1Time: candles[p1Idx].time,
      p1Price: candles[p1Idx].high,
      p2Time: candles[p2Idx].time,
      p2Price: candles[p2Idx].high,
      p1Index: p1Idx,
      p2Index: p2Idx,
      slopePerBar: -0.2,
      slopePerSecond: -0.2 / 900,
      qualityScore: 86,
      anchorType: 'wick',
      touches: 3,
      touchTimes: [candles[p1Idx].time, candles[p2Idx].time, candles[108].time],
      status: 'retested',
      breakoutTime: candles[115].time,
      retestTime: candles[116].time,
      currentProjectedPrice: 112.0 - 0.2 * (candles.length - 1 - p1Idx),
      formationTime: candles[p1Idx].time,
      confirmationTime: candles[94].time,
      detectionTime: candles[94].time,
      invalidationTime: null,
      confirmationStatus: 'confirmed',
    };
    // Place an opposing S&R resistance wall so net R:R sits below an intentionally strict minNetRiskReward = 1.85
    const wallZone: AdvancedSRZone = {
      id: 'zone:tightwall',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      kind: 'resistance',
      originalKind: 'resistance',
      zoneRole: 'major',
      isFlip: false,
      flipDirection: null,
      flippedAtTime: null,
      label: 'Tight Supply Wall',
      upper: 108.5,
      lower: 108.0,
      midpoint: 108.25,
      proximal: 108.0,
      distal: 108.5,
      invalidationPrice: 109.0,
      strengthScore: 88,
      tier: 'S',
      freshness: 'Fresh',
      avgReactionAtr: 1.5,
      holdRatePercent: 90,
      lastReactionType: 'Untested',
      volumeBacked: false,
      mtfCount: 2,
      timeframes: ['15m', '1H'],
      confluenceSources: ['HTF 1H'],
      touches: 1,
      rejections: 1,
      breakouts: 0,
      sweeps: 0,
      touchTimes: [],
      rejectionTimes: [],
      breakoutTimes: [],
      sweepTimes: [],
      firstDetection: candles[40].time,
      confirmationTime: candles[42].time,
      invalidationTime: null,
      lastTest: null,
      distancePercent: 2.0,
      distanceAtr: 2.0,
      status: 'Active',
    };

    const liveTight = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: candles.slice(0, 117),
      atr: 1.2,
      currentPrice: candles[116].close,
      zones: [wallZone],
      trendlines: [tl],
      config: {
        ...DEFAULT_SMART_ALERT_CONFIG,
        requireMtfAlignment: false,
        includeWeakLevels: true,
        minRiskReward: 1.5,
        minNetRiskReward: 2.4,
      },
      nowMs: candles[116].time * 1000,
    });
    const tlTriggered = liveTight.setups.filter(
      (s) => s.setupKind === 'trendline_retest' && s.status === 'TRIGGERED'
    );
    expect(tlTriggered).toHaveLength(0);
  });

  it('Defect #3 & #4: zero double slippage on limitFillPrice, stored R consistency, and symmetric partial-fill + TP1 bar grading', () => {
    const bar = makeBar(1700000900, 100.3, 100.7, 99.9, 100.5, 1400, true);
    const indep = validateOverextendedSetupIndependent({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      bar,
      atr: 1.0,
      boundaryLow: 100.0,
      boundaryHigh: 100.4,
      entryPrice: 100.2,
      entryZone: { lower: 100.0, upper: 100.4 },
      stopLoss: 99.0,
      tp1: 102.6,
      tp2: 105.0,
      blockedBeforeTp1: false,
      minNetRiskReward: 1.25,
      requireLimitZoneTouch: true,
    });
    expect(indep.ok).toBe(true);
    // Limit entry fills at the resting limit price cleanly without double-deducting slippage on entryPrice
    expect(indep.limitFillPrice).toBe(100.2);

    const setup = makeMockSetup({
      entryPrice: 100.2,
      limitFillPrice: 100.2,
      stopLoss: 99.0,
      tp1: 102.6,
      tp2: 105.0,
      riskRewardRatio: 2.0,
      netRiskRewardRatio: indep.netRR1,
    });
    const rec = buildSRSignalRecordFromSetup(setup, 'candle_replay', { orderExpiryBars: 4 });
    expect(rec.limitPrice).toBe(100.2);
    expect(rec.riskRewardRatio).toBe(2.0);
    expect(rec.netRiskRewardRatio).toBeCloseTo(indep.netRR1, 2);

    // Partial fill symmetry: bar 1 fills 50% (touch edge only), bar 2 sweeps low to full-fill remainder AND hits TP1 (above SL)
    const bar1 = makeBar(1700000900 + 900, 100.6, 100.9, 100.2, 100.7); // grazes limit 100.2 (50% partial fill)
    const step1 = gradeSRSignalAgainstBar(rec, bar1, 'candle_replay');
    expect(step1.record.fillStatus).toBe('PARTIALLY_FILLED');
    expect(step1.record.fillRateRatio).toBe(0.5);

    const bar2 = makeBar(1700000900 + 1800, 100.5, 102.9, 100.1, 102.7); // fills remainder & clears TP1 (102.6) without touching SL (99.0)
    const step2 = gradeSRSignalAgainstBar(step1.record, bar2, 'candle_replay');
    expect(step2.record.outcome).toBe('TP1_HIT');
    expect(step2.record.tp1Hit).toBe(true);
    // Remainder portion shouldn't retroactively claim intra-bar TP1 fill, so filled tranche stays 0.5 and unfilled portion cancels
    expect(step2.record.fillRateRatio).toBe(0.5);
    expect(step2.record.realizedR).toBeGreaterThan(0);
  });

  it('Defect #6: intra-bar live_quote updates never freeze or double-count closed-bar timeout tracking', () => {
    const setup = makeMockSetup({ retestTime: 1700000900000 });
    let rec = buildSRSignalRecordFromSetup(setup, 'live_candle', { orderExpiryBars: 4 });
    expect(rec.outcome).toBe('PENDING_FILL');

    // Interleave intra-bar live quote ticks at far future wall-clock updatedAt before closed bars arrive
    for (let barIdx = 1; barIdx <= 4; barIdx++) {
      const liveStep = gradeSRSignalAgainstLivePrice(rec, 100.7, 1700000900000 + barIdx * 900_000 + 5000);
      rec = liveStep.record;

      const closedMissBar = makeBar(1700000900 + barIdx * 900, 100.7, 101.2, 100.6, 100.8);
      const barStep = gradeSRSignalAgainstBar(rec, closedMissBar, 'live_candle');
      expect(barStep.changed).toBe(true);
      rec = barStep.record;

      // Re-processing the same closed bar must not double-increment orderBarsTracked
      const dupStep = gradeSRSignalAgainstBar(rec, closedMissBar, 'live_candle');
      expect(dupStep.record.orderBarsTracked).toBe(rec.orderBarsTracked);
    }
    expect(rec.outcome).toBe('MISSED');
    expect(rec.orderBarsTracked).toBe(4);

    // Filled live signal tracked through 48 closed bars with interleaved live quotes -> EXPIRED at 48 bars
    let liveOpen = buildSRSignalRecordFromSetup(makeMockSetup({ retestTime: 1700000900000 }), 'live_candle', {
      orderExpiryBars: 4,
    });
    const fillBar = makeBar(1700000900 + 900, 100.4, 100.6, 100.1, 100.5);
    liveOpen = gradeSRSignalAgainstBar(liveOpen, fillBar, 'live_candle').record;
    expect(liveOpen.outcome).toBe('OPEN');

    for (let barIdx = 2; barIdx <= 49; barIdx++) {
      liveOpen = gradeSRSignalAgainstLivePrice(liveOpen, 100.55, 1700000900000 + barIdx * 900_000 + 5000).record;
      const neutralBar = makeBar(1700000900 + barIdx * 900, 100.5, 100.8, 100.1, 100.6);
      liveOpen = gradeSRSignalAgainstBar(liveOpen, neutralBar, 'live_candle').record;
      // Duplicate replay of exact same closed bar must stay idempotent
      liveOpen = gradeSRSignalAgainstBar(liveOpen, neutralBar, 'live_candle').record;
    }
    expect(liveOpen.barsTracked).toBe(48);
    expect(liveOpen.outcome).toBe('EXPIRED');
  });

  it('Defect #7: strict A+ unified threshold (>= 1.25 net R:R) and same-bar opposing BUY/SELL mutual exclusion', () => {
    const borderlineSetup = makeMockSetup({
      netRiskRewardRatio: 1.21,
      riskRewardRatio: 1.5,
      confluenceScore: 84,
    });
    const strictSetup = makeMockSetup({
      netRiskRewardRatio: 1.28,
      riskRewardRatio: 1.5,
      confluenceScore: 84,
    });
    expect(isStrictAPlusSRSetup(borderlineSetup)).toBe(false);
    expect(isStrictAPlusSRSetup(strictSetup)).toBe(true);

    const borderlineRec = buildSRSignalRecordFromSetup(borderlineSetup, 'live_candle');
    const strictRec = buildSRSignalRecordFromSetup(strictSetup, 'live_candle');
    expect(isStrictAPlusSRRecord(borderlineRec)).toBe(false);
    expect(isStrictAPlusSRRecord(strictRec)).toBe(true);

    // Same-bar conflicting BUY & SELL records in SRSignalHistoryManager must resolve to only 1 highest-priority direction
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-remed-conflict-'));
    const store = new PlatformSqliteStore(path.join(tmpDir, 'platform.sqlite'));
    try {
      const mgr = new SRSignalHistoryManager(store);
      const tEntry = 1700000900;
      const closedBars = [makeBar(tEntry, 100.0, 100.6, 99.8, 100.2, 1300, true)];

      const buyConflict = makeMockSetup({
        id: 'c:buy',
        dedupeKey: 'BTCUSDT:15m:z1:BUY:RETEST_CONFIRMED:1700000000',
        direction: 'BUY',
        confluenceScore: 88,
        retestTime: tEntry * 1000,
        triggeredAt: tEntry * 1000,
        detectedAt: tEntry * 1000,
      });
      const sellConflict = makeMockSetup({
        id: 'c:sell',
        dedupeKey: 'BTCUSDT:15m:z2:SELL:RETEST_CONFIRMED:1700000000',
        direction: 'SELL',
        entryZone: { lower: 100.0, upper: 100.4 },
        entryPrice: 100.2,
        stopLoss: 101.4,
        tp1: 97.8,
        tp2: 95.4,
        mtfTrend: 'bullish', // counter-trend, lower priority
        confluenceScore: 76,
        retestTime: tEntry * 1000,
        triggeredAt: tEntry * 1000,
        detectedAt: tEntry * 1000,
      });

      mgr.recordConfirmedSetups({
        setups: [sellConflict, buyConflict],
        candles: closedBars,
      });
      const saved = mgr.getHistory({ symbol: 'BTCUSDT', timeframe: '15m' });
      expect(saved).toHaveLength(1);
      expect(saved[0].direction).toBe('BUY');
      expect(mgr.getHistory({ aPlusOnly: true })).toHaveLength(1);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
