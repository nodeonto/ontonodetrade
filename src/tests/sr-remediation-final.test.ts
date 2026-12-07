import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import fixtureCandles from './btcusdt_15m_fixture.json' with { type: 'json' };
import { runDeterministicAnalysis } from '../analysis/engine.ts';
import {
  buildCausalSRZonesAtBar,
  runCausalSRBacktest,
  type CompletedDaySummary,
  type PrecomputedCausalSwing,
} from '../analysis/sr-signals/causal-backtest.ts';
import {
  findUnconsumedCausalStructureBreak,
  isCostRatioAcceptable,
  isLowEfficiencyChopCausal,
  passesBreakoutVolumeOrPriceExpansion,
  passesRetestVolumeOrPriceConviction,
  precomputeCausalStructureBreaks,
  type CausalStructureSwing,
} from '../analysis/sr-signals/edge-filters.ts';
import {
  evaluateSetupExecutionEligibility,
  SR_STRATEGY_ELIGIBILITY_REGISTRY,
} from '../analysis/sr-signals/eligibility.ts';
import {
  computeOrthogonalSRScoreBreakdown,
  resolveBounceRejectionKind,
} from '../analysis/sr-signals/scoring.ts';
import { validateMultiFeedCausalSRSplits } from '../analysis/sr-signals/validation.ts';
import { buildAdvancedSRReport } from '../analysis/support-resistance/advanced.ts';
import { SR_UI_QUALITY_DISCLAIMER } from '../frontend/sr/SupportResistancePage.tsx';
import { SmartAlertManager } from '../monitoring/alerts/smart-alerts.ts';
import {
  DEFAULT_SMART_ALERT_CONFIG,
  DEFAULT_TECHNICAL_SETTINGS,
  getInstrumentMeta,
} from '../shared/constants/index.ts';
import type {
  AdvancedSRZone,
  Candle,
  InstrumentSymbol,
  ProviderStatus,
  SRSignalHistoryRecord,
  SRSignalSetupKind,
  SmartTradeSetupAlert,
  Timeframe,
} from '../shared/types/index.ts';

function makeProviderStatus(symbol: InstrumentSymbol): ProviderStatus {
  return {
    symbol,
    assetClass: getInstrumentMeta(symbol).assetClass,
    providerName: 'Final Remediation Test Feed',
    hasHistoricalCredentials: true,
    hasStreamingFeed: false,
    connectionStatus: 'CONNECTED',
    lastUpdateTime: Date.now(),
    feedDelaySeconds: 0,
  };
}

function makeSyntheticFixtureCandles(repeats = 3): Candle[] {
  const base = fixtureCandles as Candle[];
  const span = base[base.length - 1].time - base[0].time + 900;
  const out: Candle[] = [];
  for (let r = 0; r < repeats; r++) {
    for (const c of base) {
      out.push({
        ...c,
        time: c.time + span * r,
        isClosed: true,
      });
    }
  }
  return out;
}

function aggregateBars(candles: Candle[], groupSize: number): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i + groupSize <= candles.length; i += groupSize) {
    const slice = candles.slice(i, i + groupSize);
    out.push({
      time: slice[0].time,
      open: slice[0].open,
      high: Math.max(...slice.map((c) => c.high)),
      low: Math.min(...slice.map((c) => c.low)),
      close: slice[slice.length - 1].close,
      volume: slice.reduce((sum, c) => sum + c.volume, 0),
      isClosed: true,
    });
  }
  return out;
}

function makeSnapshot(symbol: InstrumentSymbol, timeframe: Timeframe, candles: Candle[], dailyCandles: Candle[]) {
  const closed = candles.filter((c) => c.isClosed !== false);
  const last = closed[closed.length - 1];
  const prev = closed[closed.length - 2] ?? last;
  return runDeterministicAnalysis({
    symbol,
    timeframe,
    candles,
    dailyCandles,
    htfTrend: 'consolidation',
    quote: {
      symbol,
      price: last.close,
      change24h: last.close - prev.close,
      changePercent24h: prev.close > 0 ? ((last.close - prev.close) / prev.close) * 100 : 0,
      direction: last.close >= prev.close ? 'bullish' : 'bearish',
      provider: 'Test Feed',
      lastUpdateTime: last.time * 1000,
      providerTimestamp: last.time * 1000,
      feedDelaySeconds: 0,
      connectionStatus: 'CONNECTED',
      marketOpen: true,
      stale: false,
    },
    providerStatus: makeProviderStatus(symbol),
    settings: DEFAULT_TECHNICAL_SETTINGS,
  });
}

function makeSetup(overrides: Partial<SmartTradeSetupAlert> = {}): SmartTradeSetupAlert {
  const now = 1_760_000_000_000;
  return {
    id: 'setup:1',
    dedupeKey: 'BTCUSDT:15m:z1:BUY:RETEST_CONFIRMED:1',
    symbol: 'BTCUSDT',
    timeframe: '15m',
    direction: 'BUY',
    stage: 'RETEST_CONFIRMED',
    status: 'TRIGGERED',
    setupKind: 'breakout_retest',
    retestOutcome: 'confirmed',
    sourceType: 'sr_zone',
    sourceId: 'z1',
    sourceLabel: 'Major Support A',
    levelStrength: 'Strong',
    levelTier: 'A',
    entryZone: { lower: 84900, upper: 85100 },
    entryPrice: 85000,
    stopLoss: 84500,
    tp1: 85900,
    tp2: 86600,
    riskRewardRatio: 1.8,
    tp2RiskReward: 3.2,
    netRiskRewardRatio: 1.55,
    estimatedCostR: 0.25,
    confluenceScore: 86,
    confirmationStatusLabel: 'BUY Ready',
    confirmationDetails: ['Engulfing Close'],
    marketStructureContext: 'BULLISH',
    mtfTrend: 'bullish',
    paPattern: 'Bullish Engulfing Close',
    volumeRatio: 1.35,
    hasTrendlineConfluence: false,
    breakoutTime: now - 1800_000,
    retestTime: now - 300_000,
    detectedAt: now - 1800_000,
    updatedAt: now - 300_000,
    triggeredAt: now - 300_000,
    expiredAt: null,
    ...overrides,
  };
}

function makeStrongZone(overrides: Partial<AdvancedSRZone> = {}): AdvancedSRZone {
  return {
    id: 'z:strong:1',
    symbol: 'BTCUSDT',
    timeframe: '15m',
    kind: 'support',
    originalKind: 'support',
    isFlip: false,
    flipDirection: null,
    flippedAtTime: null,
    label: 'Major Support A',
    upper: 85050,
    lower: 84950,
    midpoint: 85000,
    proximal: 85050,
    distal: 84950,
    invalidationPrice: 84850,
    strengthScore: 78,
    tier: 'A',
    freshness: 'Fresh',
    avgReactionAtr: 1.2,
    holdRatePercent: 80,
    lastReactionType: 'Pin Rejection',
    volumeBacked: true,
    mtfCount: 2,
    timeframes: ['15m', '1H'],
    confluenceSources: ['HTF 1H', 'PDH/PDL'],
    touches: 2,
    rejections: 2,
    breakouts: 0,
    sweeps: 0,
    touchTimes: [1_760_000_000],
    rejectionTimes: [1_760_000_900],
    breakoutTimes: [],
    sweepTimes: [],
    firstDetection: 1_760_000_000,
    lastTest: 1_760_000_900,
    distancePercent: 0.4,
    distanceAtr: 0.8,
    status: 'Approaching',
    ...overrides,
  };
}

function makeResolvedRecord(params: {
  id: string;
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  entryBar: number;
  exitBar: number;
  startSec: number;
  barSec: number;
  setupKind: SRSignalSetupKind;
  direction?: 'BUY' | 'SELL';
  realizedR: number;
  estimatedCostR?: number;
  levelTier?: 'S' | 'A' | 'B' | 'C';
}): SRSignalHistoryRecord {
  const {
    id,
    symbol,
    timeframe,
    entryBar,
    exitBar,
    startSec,
    barSec,
    setupKind,
    direction = 'BUY',
    realizedR,
    estimatedCostR = 0.15,
    levelTier = 'A',
  } = params;
  const entryTime = (startSec + entryBar * barSec) * 1000;
  const exitTime = (startSec + exitBar * barSec) * 1000;
  return {
    id,
    dedupeKey: `${symbol}:${timeframe}:${id}`,
    symbol,
    timeframe,
    direction,
    setupKind,
    sourceType: 'sr_zone',
    sourceId: `z:${id}`,
    sourceLabel: 'Major Level',
    levelStrength: levelTier === 'S' || levelTier === 'A' ? 'Strong' : 'Weak',
    levelTier,
    entryPrice: 100,
    entryZone: { lower: 99.5, upper: 100.5 },
    stopLoss: direction === 'BUY' ? 98 : 102,
    tp1: direction === 'BUY' ? 103 : 97,
    tp2: direction === 'BUY' ? 105 : 95,
    riskRewardRatio: 1.5,
    tp2RiskReward: 2.5,
    confluenceScore: 84,
    mtfAligned: true,
    mtfTrend: direction === 'BUY' ? 'bullish' : 'bearish',
    paPattern: 'Engulfing Close',
    clearToTp1: true,
    isAPlus: levelTier === 'S' || levelTier === 'A',
    entryTime,
    detectedAt: entryTime,
    updatedAt: exitTime,
    outcome: realizedR > 0 ? 'TP2_HIT' : 'SL_HIT',
    orderStage: 'ORDER_FILLED',
    orderType: 'LIMIT',
    limitPrice: 100,
    orderPlacedAt: entryTime,
    orderExpiryBars: 4,
    orderBarsTracked: 1,
    fillTime: entryTime,
    fillPrice: 100,
    fillStatus: 'FILLED',
    fillRateRatio: 1,
    remainingFillRatio: 0,
    unitCostR: estimatedCostR,
    invalidationBeforeFill: false,
    tp1Hit: realizedR > 0,
    tp1HitAt: realizedR > 0 ? exitTime : null,
    tp2HitAt: realizedR > 0 ? exitTime : null,
    slHitAt: realizedR <= 0 ? exitTime : null,
    exitTime,
    exitPrice: realizedR > 0 ? 105 : 98,
    realizedR,
    maxFavorableR: Math.max(0, realizedR),
    maxAdverseR: Math.min(0, realizedR),
    barsToOutcome: exitBar - entryBar,
    barsTracked: exitBar - entryBar,
    estimatedCostR,
    netRealizedR: Number((realizedR - estimatedCostR).toFixed(2)),
    outcomeSource: 'candle_replay',
    statusLabel: 'Resolved',
  };
}

describe('Gold BTC Terminal Final S&R Remediation Regression Suite', () => {
  const btc15m = makeSyntheticFixtureCandles(3);
  const btc1H = aggregateBars(btc15m, 4);
  const btc4H = aggregateBars(btc15m, 16);
  const btc1D = aggregateBars(btc15m, 96);

  it('1. Strips future/unconfirmed pivots and dealingRange fibs in buildAdvancedSRReport', () => {
    const slice = btc15m.slice(0, 180);
    const snap = makeSnapshot('BTCUSDT', '15m', slice, btc1D);
    const lastClosedTime = slice[slice.length - 1].time;

    const leakedSnap = {
      ...snap,
      dealingRange: {
        id: 'dr:future-leak',
        symbol: 'BTCUSDT' as const,
        timeframe: '15m' as const,
        sourceTimeframe: '15m' as const,
        rangeHigh: 99_999,
        rangeLow: 70_000,
        equilibrium: 84_999.5,
        fib62: 81_400,
        ote705: 78_850,
        fib79: 76_300,
        highTime: lastClosedTime + 900, // Future / unclosed bar pivot time!
        lowTime: lastClosedTime - 7200,
        currentPosition: 'equilibrium' as const,
        retracementPercent: 50,
        inOteZone: false,
      },
      supportResistance: [
        ...snap.supportResistance.map((sr) => ({ ...sr, confirmationTime: sr.firstDetection })),
        {
          id: 'future-pivot-leak',
          symbol: 'BTCUSDT' as const,
          timeframe: '15m' as const,
          label: 'Future Unconfirmed High',
          kind: 'resistance' as const,
          source: 'pivot' as const,
          lower: 99_900,
          upper: 100_000,
          midpoint: 99_950,
          strengthScore: 99,
          touches: 1,
          rejections: 0,
          breakouts: 0,
          firstDetection: lastClosedTime - 1800,
          formationTime: lastClosedTime - 1800,
          confirmationTime: lastClosedTime + 1800, // Confirmed AFTER lastClosedMainTime!
          detectionTime: lastClosedTime - 1800,
          invalidationTime: null,
          confirmationStatus: 'confirmed' as const,
          lastTest: lastClosedTime,
          distancePercent: 10,
          status: 'Approaching' as const,
          interactionState: 'Approaching' as const,
        },
      ],
    };

    const report = buildAdvancedSRReport({
      activeSnapshot: leakedSnap,
      mtfSnapshots: [],
      dailyCandles: btc1D,
      includeCausalBacktest: false,
    });

    // Future dealingRange must be rejected -> fibLevels returns empty []
    expect(report.fibLevels).toHaveLength(0);
    // Future pivot must not leak into clustered zones
    expect(report.zones.some((z) => z.midpoint > 99_000 && z.midpoint < 100_100)).toBe(false);
  });

  it('2. Maintains strict prefix invariance across runCausalSRBacktest and buildAdvancedSRReport', () => {
    const prefixEnd = 200;
    const prefix = btc15m.slice(0, prefixEnd);
    const cutoffSec = prefix[prefix.length - 1].time;
    const cutoffMs = cutoffSec * 1000;
    const causalDaily = btc1D.filter((c) => c.time + 86400 <= cutoffSec + 900);
    const causalMtf = [
      { timeframe: '1H' as const, candles: btc1H.filter((c) => c.time <= cutoffSec) },
      { timeframe: '4H' as const, candles: btc4H.filter((c) => c.time <= cutoffSec) },
    ];

    const prefixBt = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: prefix,
      dailyCandles: causalDaily,
      mtfCandles: causalMtf,
      config: { ...DEFAULT_SMART_ALERT_CONFIG, strictAPlusMode: false },
      aPlusOnly: false,
      maxRecords: 400,
    });
    const fullBt = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: btc15m,
      dailyCandles: btc1D,
      mtfCandles: [
        { timeframe: '1H', candles: btc1H },
        { timeframe: '4H', candles: btc4H },
      ],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, strictAPlusMode: false },
      aPlusOnly: false,
      maxRecords: 400,
    });

    const fullUpToCutoff = fullBt.signals.filter((s) => s.entryTime <= cutoffMs);
    expect(prefixBt.signals.map((s) => s.dedupeKey)).toEqual(
      fullUpToCutoff.map((s) => s.dedupeKey)
    );

    const prefixReport = buildAdvancedSRReport({
      activeSnapshot: makeSnapshot('BTCUSDT', '15m', prefix, causalDaily),
      mtfSnapshots: [],
      dailyCandles: causalDaily,
      backtestCandles: prefix,
      backtestDailyCandles: causalDaily,
      backtestMtfCandles: causalMtf,
      smartAlertConfig: { ...DEFAULT_SMART_ALERT_CONFIG, strictAPlusMode: false },
      includeCausalBacktest: true,
    });
    const prefixReportBarConfirmed = prefixReport.smartSetups.filter(
      (s) => s.stage === 'RETEST_CONFIRMED' && (s.retestTime ?? s.triggeredAt) === cutoffMs
    );
    const prefixBtBarSignals = prefixBt.signals.filter((s) => s.entryTime === cutoffMs);
    expect(prefixReportBarConfirmed.length).toBe(prefixBtBarSignals.length);
  });

  it('3. Isolates buildCausalSRZonesAtBar pre-bar Fresh, touches, and kind from barIdx mutations', () => {
    const startSec = 1_760_000_000;
    const tfSec = 900;
    const candlesA: Candle[] = Array.from({ length: 100 }, (_, i) => ({
      time: startSec + i * tfSec,
      open: 200 + Math.sin(i * 0.25) * 1.2,
      high: 201.5 + Math.sin(i * 0.25) * 1.2,
      low: 198.5 + Math.sin(i * 0.25) * 1.2,
      close: 200.3 + Math.sin(i * 0.25) * 1.2,
      volume: 1000,
      isClosed: true,
    }));
    const barIdx = 80;
    // Clone with barIdx violently piercing both 197.5 support & 202.8 resistance and closing at 186
    const candlesB: Candle[] = candlesA.map((c, idx) =>
      idx === barIdx
        ? { ...c, open: 200, high: 215, low: 185, close: 186, volume: 1000 }
        : c
    );

    const activeSwings: PrecomputedCausalSwing[] = [
      {
        price: 197.5,
        candleTime: candlesA[12].time,
        candleIndex: 12,
        confirmTime: candlesA[16].time,
        confirmIdx: 16,
        kind: 'low',
        scope: 'external',
      },
      {
        price: 202.8,
        candleTime: candlesA[28].time,
        candleIndex: 28,
        confirmTime: candlesA[32].time,
        confirmIdx: 32,
        kind: 'high',
        scope: 'external',
      },
    ];
    const completedDays: CompletedDaySummary[] = [
      {
        dayKey: '2025-10-08',
        startSec: startSec - 86400,
        open: 199,
        high: 203.5,
        low: 197.2,
        close: 200.5,
        poc: 200.1,
        vah: 201.8,
        val: 198.4,
      },
    ];

    const zonesA = buildCausalSRZonesAtBar({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      closedCandles: candlesA,
      barIdx,
      atr: 1.5,
      activeSwings,
      htfSwings: [],
      completedDays,
      currentDayOpen: 200,
      currentDayOpenTime: startSec,
      currentWeekOpen: 200,
      currentWeekOpenTime: startSec,
    });
    const zonesB = buildCausalSRZonesAtBar({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      closedCandles: candlesB,
      barIdx,
      atr: 1.5,
      activeSwings,
      htfSwings: [],
      completedDays,
      currentDayOpen: 200,
      currentDayOpenTime: startSec,
      currentWeekOpen: 200,
      currentWeekOpenTime: startSec,
    });

    const structuralA = zonesA.filter(
      (z) =>
        z.confluenceSources.includes('LTF Swing') ||
        z.confluenceSources.includes('PDH/PDL')
    );
    expect(structuralA.length).toBeGreaterThanOrEqual(2);
    for (const za of structuralA) {
      const zb = zonesB.find((z) => z.id === za.id);
      expect(zb).toBeDefined();
      expect(zb!.kind).toBe(za.kind);
      expect(zb!.freshness).toBe(za.freshness);
      expect(zb!.touches).toBe(za.touches);
      expect(zb!.rejections).toBe(za.rejections);
      expect(zb!.breakouts).toBe(za.breakouts);
    }
  });

  it('4. Ignores unclosed 4H and 1D higher-timeframe bar mutations in causal backtest and report', () => {
    const slice = btc15m.slice(0, 220);
    const cutoffSec = slice[slice.length - 1].time;
    const base4h = btc4H.filter((c) => c.time + 14400 <= cutoffSec);
    const base1d = btc1D.filter((c) => c.time + 86400 <= cutoffSec);
    const unclosed4h: Candle = {
      time: (base4h[base4h.length - 1]?.time ?? cutoffSec) + 14400,
      open: 85_000,
      high: 115_000,
      low: 55_000,
      close: 58_000,
      volume: 500_000,
      isClosed: false,
    };
    const unclosed1d: Candle = {
      time: (base1d[base1d.length - 1]?.time ?? cutoffSec) + 86400,
      open: 85_000,
      high: 120_000,
      low: 50_000,
      close: 52_000,
      volume: 1_000_000,
      isClosed: false,
    };

    const resClean = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: slice,
      dailyCandles: base1d,
      mtfCandles: [{ timeframe: '4H', candles: base4h }],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, strictAPlusMode: false },
      aPlusOnly: false,
      maxRecords: 400,
    });
    const resMutatedHtf = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: slice,
      dailyCandles: [...base1d, unclosed1d],
      mtfCandles: [{ timeframe: '4H', candles: [...base4h, unclosed4h] }],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, strictAPlusMode: false },
      aPlusOnly: false,
      maxRecords: 400,
    });

    expect(resMutatedHtf.htfTrendContext).toEqual(resClean.htfTrendContext);
    expect(resMutatedHtf.signals.map((s) => s.dedupeKey)).toEqual(
      resClean.signals.map((s) => s.dedupeKey)
    );
  });

  it('5. Enforces single-use causal StructureBreak consumption via consumedBreakIds', () => {
    const startSec = 1_760_000_000;
    const candles: Candle[] = Array.from({ length: 20 }, (_, i) => ({
      time: startSec + i * 900,
      open: 100 + i * 0.5,
      high: 101 + i * 0.5,
      low: 99 + i * 0.5,
      close: i === 12 ? 108.5 : 100.2 + i * 0.5,
      volume: 1000,
      isClosed: true,
    }));
    const swings: CausalStructureSwing[] = [
      {
        price: 104,
        candleTime: candles[4].time,
        confirmTime: candles[7].time,
        kind: 'high',
        scope: 'external',
      },
    ];

    const breaks = precomputeCausalStructureBreaks(candles, swings);
    expect(breaks.length).toBeGreaterThanOrEqual(1);
    const consumedIds = new Set<string>();

    const firstLookup = findUnconsumedCausalStructureBreak({
      breaks,
      consumedIds,
      direction: 'BUY',
      barTime: candles[13].time,
      lookbackSec: 12 * 900,
    });
    expect(firstLookup.hasConfirmedBreak).toBe(true);
    expect(firstLookup.breakEvent).not.toBeNull();
    consumedIds.add(firstLookup.breakEvent!.id);

    const secondLookup = findUnconsumedCausalStructureBreak({
      breaks,
      consumedIds,
      direction: 'BUY',
      barTime: candles[15].time,
      lookbackSec: 12 * 900,
    });
    expect(secondLookup.hasConfirmedBreak).toBe(false);
    expect(secondLookup.breakEvent).toBeNull();
  });

  it('6. Routes strong non-flipped support & resistance rejections cleanly without broken BOS dependency', () => {
    const buyZone = makeStrongZone({ kind: 'support', isFlip: false, freshness: 'Fresh' });
    const sellZone = makeStrongZone({ kind: 'resistance', isFlip: false, freshness: 'Fresh' });

    const buyKind = resolveBounceRejectionKind({
      direction: 'BUY',
      zone: buyZone,
      isSweepReclaim: false,
      isRangeRegime: false,
      htfAlignment: 'Aligned',
      hasConfirmedBosOrChoch: false,
      structureAligned: true,
    });
    const sellKind = resolveBounceRejectionKind({
      direction: 'SELL',
      zone: sellZone,
      isSweepReclaim: false,
      isRangeRegime: false,
      htfAlignment: 'Aligned',
      hasConfirmedBosOrChoch: false,
      structureAligned: true,
    });

    expect(buyKind).toBe('support_rejection_buy');
    expect(sellKind).toBe('resistance_rejection_sell');
  });

  it('7. Blocks low-efficiency chop when volRatio is null and only allows >=1.25x expansion override', () => {
    const startSec = 1_760_000_000;
    const chopCandles: Candle[] = Array.from({ length: 18 }, (_, i) => ({
      time: startSec + i * 900,
      open: i % 2 === 0 ? 100 : 102,
      high: 102.5,
      low: 99.5,
      close: i % 2 === 0 ? 102 : 100, // high zigzag pathSum, near-zero netMove
      volume: 1000,
      isClosed: true,
    }));

    expect(isLowEfficiencyChopCausal(chopCandles, 16, null)).toBe(true);
    expect(isLowEfficiencyChopCausal(chopCandles, 16, 1.1)).toBe(true);
    expect(isLowEfficiencyChopCausal(chopCandles, 16, 1.25)).toBe(false);
  });

  it('8. Rejects weak candles and admits strong displacement/pin candles when volRatio is null', () => {
    // Breakout expansion gate
    expect(
      passesBreakoutVolumeOrPriceExpansion({
        volRatio: null,
        requiredVolMult: 1.2,
        distBeyond: 0.5,
        breakoutBuffer: 0.5,
        bodyRatio: 0.35,
        closeLocation: 0.55,
      })
    ).toBe(false);
    expect(
      passesBreakoutVolumeOrPriceExpansion({
        volRatio: null,
        requiredVolMult: 1.2,
        distBeyond: 0.9,
        breakoutBuffer: 0.5,
        bodyRatio: 0.62,
        closeLocation: 0.78,
      })
    ).toBe(true);

    // Retest conviction gate
    expect(
      passesRetestVolumeOrPriceConviction({
        volRatio: null,
        rejWickRatio: 0.12,
        closeLocation: 0.5,
        bodyRatio: 0.22,
      })
    ).toBe(false);
    expect(
      passesRetestVolumeOrPriceConviction({
        volRatio: null,
        rejWickRatio: 0.5,
        closeLocation: 0.75,
        bodyRatio: 0.25,
      })
    ).toBe(true);
    expect(
      passesRetestVolumeOrPriceConviction({
        volRatio: null,
        rejWickRatio: 0.1,
        closeLocation: 0.72,
        bodyRatio: 0.58,
      })
    ).toBe(true);
  });

  it('9. Prevents same-impulse confirmed_breakout + breakout_retest double-firing', () => {
    const fullBt = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: btc15m,
      dailyCandles: btc1D,
      mtfCandles: [
        { timeframe: '1H', candles: btc1H },
        { timeframe: '4H', candles: btc4H },
      ],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, strictAPlusMode: false },
      aPlusOnly: false,
      maxRecords: 400,
    });

    // No single entryTime + sourceId should emit both confirmed_breakout and breakout_retest
    const seenImpulse = new Set<string>();
    for (const s of fullBt.signals) {
      if (s.impulseEventId) {
        const key = `${s.impulseEventId}:${s.direction}`;
        expect(seenImpulse.has(key)).toBe(false);
        seenImpulse.add(key);
      }
      if (s.setupKind === 'confirmed_breakout' || s.setupKind === 'breakout_retest') {
        const siblings = fullBt.signals.filter(
          (other) =>
            other.entryTime === s.entryTime &&
            other.sourceId === s.sourceId &&
            other.direction === s.direction
        );
        expect(siblings.length).toBe(1);
      }
    }

    // SmartAlertManager also deduplicates same impulseEventId + stage
    const mgr = new SmartAlertManager();
    mgr.updateConfig({ strictAPlusMode: false });
    const now = 1_760_000_000_000;
    const s1 = makeSetup({
      id: 'imp:1',
      dedupeKey: 'BTCUSDT:15m:z1:BUY:RETEST_CONFIRMED:imp1',
      setupKind: 'breakout_retest',
      impulseEventId: 'imp:btc:15m:100',
      triggeredAt: now,
    });
    const s2 = makeSetup({
      id: 'imp:2',
      dedupeKey: 'BTCUSDT:15m:z2:BUY:RETEST_CONFIRMED:imp2',
      sourceId: 'z2',
      setupKind: 'confirmed_breakout',
      impulseEventId: 'imp:btc:15m:100',
      triggeredAt: now,
    });
    mgr.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [s1, s2],
      nowMs: now,
    });
    expect(mgr.getAlerts({ status: 'TRIGGERED' })).toHaveLength(1);
  });

  it('10. Enforces opposing BUY/SELL cooldown arbitration on simultaneous or adjacent-bar conflicts', () => {
    const mgr = new SmartAlertManager();
    mgr.updateConfig({ strictAPlusMode: false });
    const now = 1_760_000_000_000;

    // Two opposing RETEST_CONFIRMED TRIGGERED alerts on the same (symbol, timeframe)
    // must arbitrate cleanly to a single winning direction
    const buyStrong = makeSetup({
      id: 'arb:buy',
      dedupeKey: 'BTCUSDT:15m:z1:BUY:RETEST_CONFIRMED:arb',
      direction: 'BUY',
      confluenceScore: 90,
      entryPrice: 85000,
      stopLoss: 84500,
      tp1: 86000,
      riskRewardRatio: 2.0,
      netRiskRewardRatio: 1.75,
      triggeredAt: now,
      retestTime: now,
    });
    const sellWeak = makeSetup({
      id: 'arb:sell',
      dedupeKey: 'BTCUSDT:15m:z2:SELL:RETEST_CONFIRMED:arb',
      direction: 'SELL',
      sourceId: 'z2',
      confluenceScore: 72,
      entryZone: { lower: 85400, upper: 85600 },
      entryPrice: 85500,
      stopLoss: 86000,
      tp1: 84600,
      riskRewardRatio: 1.8,
      netRiskRewardRatio: 1.5,
      triggeredAt: now,
      retestTime: now,
    });

    mgr.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [buyStrong, sellWeak],
      nowMs: now,
    });

    const triggered = mgr.getAlerts({ status: 'TRIGGERED', symbol: 'BTCUSDT', timeframe: '15m' });
    expect(triggered).toHaveLength(1);
    expect(triggered[0].direction).toBe('BUY');
  });

  it('11. Prioritizes horizontal S&R zone setups over conflicting standalone trendline alerts', () => {
    const mgr = new SmartAlertManager();
    mgr.updateConfig({ strictAPlusMode: false });
    const now = 1_760_000_000_000;

    const srZoneBuy = makeSetup({
      id: 'prio:sr',
      dedupeKey: 'BTCUSDT:15m:z1:BUY:RETEST_CONFIRMED:sr',
      sourceType: 'sr_zone',
      setupKind: 'breakout_retest',
      direction: 'BUY',
      confluenceScore: 86,
      levelTier: 'S',
      triggeredAt: now,
      retestTime: now,
    });
    const tlOpposeSell = makeSetup({
      id: 'prio:tl',
      dedupeKey: 'BTCUSDT:15m:tl1:SELL:RETEST_CONFIRMED:tl',
      sourceType: 'trendline',
      sourceId: 'tl1',
      setupKind: 'trendline_retest',
      direction: 'SELL',
      entryZone: { lower: 85300, upper: 85450 },
      entryPrice: 85380,
      stopLoss: 85780,
      tp1: 84680,
      levelTier: 'TL',
      confluenceScore: 76,
      triggeredAt: now,
      retestTime: now,
    });

    mgr.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [srZoneBuy, tlOpposeSell],
      nowMs: now,
    });

    const active = mgr.getAlerts({ status: 'TRIGGERED' });
    expect(active).toHaveLength(1);
    expect(active[0].sourceType).toBe('sr_zone');
    expect(active[0].direction).toBe('BUY');
  });

  it('12. Blocks incoming opposing APPROACH and BREAKOUT_CONFIRMED alerts against active non-expired opposite signal', () => {
    const mgr = new SmartAlertManager();
    mgr.updateConfig({ strictAPlusMode: false });
    const now = 1_760_000_000_000;

    const activeBuy = makeSetup({
      id: 'act:buy',
      dedupeKey: 'BTCUSDT:15m:z1:BUY:RETEST_CONFIRMED:act',
      direction: 'BUY',
      stage: 'RETEST_CONFIRMED',
      status: 'TRIGGERED',
      confluenceScore: 88,
      triggeredAt: now,
      retestTime: now,
    });
    mgr.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [activeBuy],
      currentPrice: 85020,
      nowMs: now,
    });

    const opposingApproach = makeSetup({
      id: 'opp:app',
      dedupeKey: 'BTCUSDT:15m:z9:SELL:APPROACH:opp',
      direction: 'SELL',
      sourceId: 'z9',
      stage: 'APPROACH',
      status: 'ACTIVE',
      setupKind: 'resistance_rejection_sell',
      entryZone: { lower: 85800, upper: 86000 },
      entryPrice: 85900,
      stopLoss: 86400,
      tp1: 84900,
      confluenceScore: 84,
      retestTime: null,
      triggeredAt: null,
    });
    const opposingBreakout = makeSetup({
      id: 'opp:bo',
      dedupeKey: 'BTCUSDT:15m:z9:SELL:BREAKOUT_CONFIRMED:opp',
      direction: 'SELL',
      sourceId: 'z9',
      stage: 'BREAKOUT_CONFIRMED',
      status: 'ACTIVE',
      retestOutcome: 'pending',
      setupKind: 'breakout_retest',
      entryZone: { lower: 84300, upper: 84500 },
      entryPrice: 84400,
      stopLoss: 84900,
      tp1: 83400,
      confluenceScore: 85,
      retestTime: null,
      triggeredAt: null,
    });

    mgr.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [activeBuy, opposingApproach, opposingBreakout],
      currentPrice: 85020,
      nowMs: now + 60_000,
    });

    const remainingActiveOrTriggered = [
      ...mgr.getAlerts({ status: 'TRIGGERED' }),
      ...mgr.getAlerts({ status: 'ACTIVE' }),
    ];
    expect(remainingActiveOrTriggered).toHaveLength(1);
    expect(remainingActiveOrTriggered[0].direction).toBe('BUY');
  });

  it('13. Enforces orthogonal scoring with zero fallback bonuses for missing volume/regime and no sweep double-counting', () => {
    const noVolNoRegime = computeOrthogonalSRScoreBreakdown({
      zoneStrengthScore: 76,
      zoneTier: 'A',
      zoneRole: 'major',
      zoneFreshness: 'Fresh',
      mtfCount: 2,
      htfAlignment: 'Aligned',
      structureAligned: true,
      hasConfirmedBosOrChoch: true,
      hasPaConfirmation: true,
      paScoreBoost: 6,
      isSweepReclaim: true,
      bodyRatio: 0.55,
      closeLocation: 0.74,
      volumeRatio: null,
      volumeBacked: false,
      regime: undefined,
      setupKind: 'liquidity_sweep_reversal',
      estimatedCostR: 0.1,
      netRiskRewardRatio: 2.0,
      clearRoomRR: 2.2,
    });

    expect(noVolNoRegime.volumeLiquidity).toBe(0);
    // Only Freshness (+5) contributes when regime is undefined
    expect(noVolNoRegime.regimeContext).toBe(5);

    const sweepWithVol = computeOrthogonalSRScoreBreakdown({
      zoneStrengthScore: 76,
      zoneTier: 'A',
      zoneRole: 'major',
      zoneFreshness: 'Fresh',
      mtfCount: 2,
      htfAlignment: 'Aligned',
      structureAligned: true,
      hasConfirmedBosOrChoch: true,
      hasPaConfirmation: true,
      paScoreBoost: 6,
      isSweepReclaim: true,
      bodyRatio: 0.55,
      closeLocation: 0.74,
      volumeRatio: 1.3,
      volumeBacked: false,
      regime: 'Trending',
      setupKind: 'liquidity_sweep_reversal',
      estimatedCostR: 0.1,
      netRiskRewardRatio: 2.0,
      clearRoomRR: 2.2,
    });

    // When isSweepReclaim=true, sweep bonus goes ONLY to reactionDisplacement, never also added to volumeLiquidity (+5 only for volRatio 1.3)
    expect(sweepWithVol.volumeLiquidity).toBe(5);
    expect(sweepWithVol.regimeContext).toBe(9); // +5 Fresh +4 Trending
  });

  it('14. Preserves per-feed IS, OOS, 4 Walk-Forward folds, and Holdout across unsynchronized multi-timeframe feeds', () => {
    const mkFeed = (symbol: InstrumentSymbol, timeframe: Timeframe, barSec: number, startSec: number) => {
      const candles: Candle[] = Array.from({ length: 500 }, (_, i) => ({
        time: startSec + i * barSec,
        open: 100,
        high: 101,
        low: 99,
        close: 100,
        volume: 1000,
        isClosed: true,
      }));
      // warmup=70, eval=430 -> start=70, oosStart=285, holdoutStart=392
      // Place clean trades safely inside IS, OOS (each WF fold), and Holdout
      const records: SRSignalHistoryRecord[] = [
        makeResolvedRecord({ id: `${symbol}:${timeframe}:is1`, symbol, timeframe, entryBar: 80, exitBar: 85, startSec, barSec, setupKind: 'breakout_retest', realizedR: 2.0 }),
        makeResolvedRecord({ id: `${symbol}:${timeframe}:is2`, symbol, timeframe, entryBar: 130, exitBar: 135, startSec, barSec, setupKind: 'breakout_retest', realizedR: -1.0 }),
        makeResolvedRecord({ id: `${symbol}:${timeframe}:is3`, symbol, timeframe, entryBar: 180, exitBar: 185, startSec, barSec, setupKind: 'breakout_retest', realizedR: 1.8 }),
        makeResolvedRecord({ id: `${symbol}:${timeframe}:oos1`, symbol, timeframe, entryBar: 290, exitBar: 295, startSec, barSec, setupKind: 'breakout_retest', realizedR: 2.0 }),
        makeResolvedRecord({ id: `${symbol}:${timeframe}:oos2`, symbol, timeframe, entryBar: 310, exitBar: 315, startSec, barSec, setupKind: 'breakout_retest', realizedR: 1.5 }),
        makeResolvedRecord({ id: `${symbol}:${timeframe}:ho1`, symbol, timeframe, entryBar: 410, exitBar: 415, startSec, barSec, setupKind: 'breakout_retest', realizedR: 1.6 }),
      ];
      return { symbol, timeframe, candles, records, warmupBars: 70 };
    };

    const report = validateMultiFeedCausalSRSplits({
      feeds: [
        mkFeed('BTCUSDT', '15m', 900, 1_760_000_000),
        mkFeed('ETHUSDT', '1H', 3600, 1_750_000_000),
        mkFeed('XAUUSD', '4H', 14400, 1_730_000_000),
      ],
      purgeGapBars: 72,
      minOosTradesRequired: 30,
    });

    expect(report.totalFeeds).toBe(3);
    expect(report.overallAllSplits.inSample.resolvedSignals).toBeGreaterThan(0);
    expect(report.overallAllSplits.outOfSample.resolvedSignals).toBeGreaterThan(0);
    expect(report.overallAllSplits.holdout.resolvedSignals).toBeGreaterThan(0);
    expect(report.overallAllSplits.walkForwardFolds).toHaveLength(4);
    expect(
      report.overallAllSplits.walkForwardFolds.reduce((s, f) => s + f.resolvedSignals, 0)
    ).toBeGreaterThan(0);
  });

  it('15. Classifies under-sampled (<10 / 10..29 OOS) and deprecated strategies honestly', () => {
    const startSec = 1_760_000_000;
    const barSec = 900;
    const candles: Candle[] = Array.from({ length: 500 }, (_, i) => ({
      time: startSec + i * barSec,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 1000,
      isClosed: true,
    }));

    // In 500 bars with warmup=70, eval=430: oosStart=285, holdoutStart=392
    // Place 4 OOS trades for breakout_retest (<10 => INSUFFICIENT DATA)
    // Place 12 OOS trades for zone_flip (10..29 => INCONCLUSIVE)
    const records: SRSignalHistoryRecord[] = [];
    for (let i = 0; i < 4; i++) {
      records.push(
        makeResolvedRecord({
          id: `br:${i}`,
          symbol: 'BTCUSDT',
          timeframe: '15m',
          entryBar: 286 + i * 6,
          exitBar: 289 + i * 6,
          startSec,
          barSec,
          setupKind: 'breakout_retest',
          realizedR: 2.0,
        })
      );
    }
    for (let i = 0; i < 12; i++) {
      records.push(
        makeResolvedRecord({
          id: `zf:${i}`,
          symbol: 'BTCUSDT',
          timeframe: '15m',
          entryBar: 286 + i * 2,
          exitBar: 287 + i * 2,
          startSec,
          barSec,
          setupKind: 'zone_flip',
          realizedR: 2.0,
        })
      );
    }

    const report = validateMultiFeedCausalSRSplits({
      feeds: [{ symbol: 'BTCUSDT', timeframe: '15m', candles, records, warmupBars: 70 }],
      purgeGapBars: 20,
      minOosTradesRequired: 30,
    });

    const byStrat = new Map(report.strategyBreakdownTable.map((r) => [r.strategy, r]));
    expect(byStrat.get('breakout_retest')?.classification).toBe('INSUFFICIENT DATA');
    expect(byStrat.get('zone_flip')?.classification).toBe('INCONCLUSIVE');
    expect(byStrat.get('bounce_reversal')?.classification).toBe('DISABLED');
  });

  it('16. Enforces monotonic 1.5x and 2.0x cost stress degradation and net R:R viability gating', () => {
    const startSec = 1_760_000_000;
    const barSec = 900;
    const candles: Candle[] = Array.from({ length: 300 }, (_, i) => ({
      time: startSec + i * barSec,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 1000,
      isClosed: true,
    }));
    const records = Array.from({ length: 10 }, (_, i) =>
      makeResolvedRecord({
        id: `stress:${i}`,
        symbol: 'BTCUSDT',
        timeframe: '15m',
        entryBar: 80 + i * 4,
        exitBar: 82 + i * 4,
        startSec,
        barSec,
        setupKind: 'breakout_retest',
        realizedR: i % 2 === 0 ? 1.8 : -1.0,
        estimatedCostR: 0.2,
      })
    );

    const report = validateMultiFeedCausalSRSplits({
      feeds: [{ symbol: 'BTCUSDT', timeframe: '15m', candles, records, warmupBars: 60 }],
    });
    const stress = report.overallAll.stressTests;
    expect(stress.base.netExpectancyR).toBeGreaterThan(stress.cost15x.netExpectancyR);
    expect(stress.cost15x.netExpectancyR).toBeGreaterThan(stress.cost20x.netExpectancyR);

    // Net R:R check rejects trade where gross R:R is 1.35 but costR (~0.27R on 0.5% risk at 13.5bps) drags netRR1 < 1.15
    const costGate = isCostRatioAcceptable('BTCUSDT', '15m', 100_000, 99_500, 100_675, 1.15);
    expect(costGate.ok).toBe(false);
    expect(costGate.netRR1).toBeLessThan(1.15);
  });

  it('17. Renders progressive-disclosure UI sections, quality disclaimer, BUY/SELL parity, and safety labels in SupportResistancePage', () => {
    expect(SR_UI_QUALITY_DISCLAIMER).toMatch(/quality rank/i);
    expect(SR_UI_QUALITY_DISCLAIMER).toMatch(/not win probability/i);

    const pagePath = path.resolve(process.cwd(), 'src/frontend/sr/SupportResistancePage.tsx');
    const source = fs.readFileSync(pagePath, 'utf8');

    expect(source).toContain('data-sr-section="overview"');
    expect(source).toContain('data-sr-section="active-setup"');
    expect(source).toContain('data-sr-section="evidence"');
    expect(source).toContain('data-sr-section="validation"');
    expect(source).toContain('BUY Parity');
    expect(source).toContain('SELL Parity');
    expect(source).toContain('PAPER ONLY · LIVE GUARDED');
    expect(source).toContain('BLOCKED · RESEARCH ONLY');
    expect(source).toContain('evaluateSetupExecutionEligibility');
    expect(source).toContain('SR_UI_QUALITY_DISCLAIMER');
  });

  it('18. Keeps automated/live MT5 execution blocked across BLOCKED, PAPER_ONLY, DEPRECATED, and DISPLAY_ONLY classes', () => {
    const strictSetup = makeSetup({
      setupKind: 'breakout_retest',
      levelStrength: 'Strong',
      levelTier: 'S',
      mtfTrend: 'bullish',
      direction: 'BUY',
      paPattern: 'Bullish Engulfing Close',
      riskRewardRatio: 2.0,
      netRiskRewardRatio: 1.75,
      estimatedCostR: 0.25,
      obstructionWarning: null,
    });

    for (const blockedKind of ['confirmed_breakout', 'failed_breakout', 'liquidity_sweep_reversal'] as const) {
      expect(SR_STRATEGY_ELIGIBILITY_REGISTRY[blockedKind].status).toBe('BLOCKED');
      const decision = evaluateSetupExecutionEligibility({
        setupKind: blockedKind,
        symbol: 'BTCUSDT',
        timeframe: '15m',
        setup: { ...strictSetup, setupKind: blockedKind },
      });
      expect(decision.status).toBe('BLOCKED');
      expect(decision.executionEligible).toBe(false);
      expect(decision.paperAllowed).toBe(false);
    }

    const paperDecision = evaluateSetupExecutionEligibility({
      setupKind: 'breakout_retest',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setup: strictSetup,
    });
    expect(paperDecision.status).toBe('PAPER_ONLY');
    expect(paperDecision.executionEligible).toBe(false);
    expect(paperDecision.paperAllowed).toBe(true);

    for (const displayKind of ['dynamic_ema', 'dynamic_vwap'] as const) {
      const displayDecision = evaluateSetupExecutionEligibility({
        setupKind: displayKind,
        symbol: 'BTCUSDT',
        timeframe: '15m',
      });
      expect(displayDecision.status).toBe('DISPLAY_ONLY');
      expect(displayDecision.executionEligible).toBe(false);
      expect(displayDecision.paperAllowed).toBe(false);
    }

    const depDecision = evaluateSetupExecutionEligibility({
      setupKind: 'bounce_reversal',
      symbol: 'BTCUSDT',
      timeframe: '15m',
    });
    expect(depDecision.status).toBe('DEPRECATED');
    expect(depDecision.executionEligible).toBe(false);
    expect(depDecision.paperAllowed).toBe(false);
  });
});
