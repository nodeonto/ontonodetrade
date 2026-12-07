import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateBreakoutRetestSystem } from '../analysis/breakout-retest/index.ts';
import { runCausalSRBacktest } from '../analysis/sr-signals/causal-backtest.ts';
import {
  prepareCausalHtfDirectionTracker,
  validateOverextendedSetupIndependent,
} from '../analysis/sr-signals/overextension.ts';
import { SmartAlertManager } from '../monitoring/alerts/smart-alerts.ts';
import { DEFAULT_SMART_ALERT_CONFIG } from '../shared/constants/index.ts';
import type { AdvancedSRZone, Candle, SRZoneTier } from '../shared/types/index.ts';

function makeCandlesFromSpecs(
  specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }>,
  startSec = 1_700_000_000,
  stepSec = 900
): Candle[] {
  return specs.map((s, idx) => ({
    time: startSec + idx * stepSec,
    open: s.o,
    high: s.h,
    low: s.l,
    close: s.c,
    volume: s.v ?? 1000,
    isClosed: s.closed ?? true,
  }));
}

function makeDirectionalHtfSeries(params: {
  trend: 'bullish' | 'bearish' | 'ranging';
  count: number;
  startSec: number;
  stepSec: number;
  startPrice: number;
  stepMove: number;
}): Candle[] {
  const { trend, count, startSec, stepSec, startPrice, stepMove } = params;
  const out: Candle[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    // Deterministic swing cadence every 6 bars so external swings (left=4, right=2) confirm HH+HL or LH+LL
    const wave =
      trend === 'bullish'
        ? i % 6 === 2
          ? -stepMove * 0.45
          : stepMove * 1.15
        : trend === 'bearish'
          ? i % 6 === 2
            ? stepMove * 0.45
            : -stepMove * 1.15
          : Math.sin((i / 6) * Math.PI) * stepMove * 1.8;
    const o = price;
    const c = Math.max(10, o + wave);
    const wick = Math.max(Math.abs(stepMove) * 0.4, Math.abs(c - o) * 0.35);
    const h = Math.max(o, c) + wick;
    const l = Math.min(o, c) - wick;
    out.push({
      time: startSec + i * stepSec,
      open: Number(o.toFixed(2)),
      high: Number(h.toFixed(2)),
      low: Number(l.toFixed(2)),
      close: Number(c.toFixed(2)),
      volume: 2500 + (i % 5) * 300,
      isClosed: true,
    });
    price = c;
  }
  return out;
}

function makeZone(
  id: string,
  kind: 'support' | 'resistance',
  lower: number,
  upper: number,
  tier: SRZoneTier = 'A',
  label = `${kind.toUpperCase()} ${lower}-${upper}`
): AdvancedSRZone {
  const midpoint = (lower + upper) / 2;
  return {
    id,
    symbol: 'BTCUSDT',
    timeframe: '15m',
    kind,
    originalKind: kind,
    zoneRole: tier === 'S' || tier === 'A' ? 'major' : 'minor',
    isFlip: false,
    flipDirection: null,
    flippedAtTime: null,
    label,
    upper,
    lower,
    midpoint,
    proximal: kind === 'support' ? upper : lower,
    distal: kind === 'support' ? lower : upper,
    invalidationPrice: kind === 'support' ? lower - 0.8 : upper + 0.8,
    strengthScore: tier === 'S' ? 88 : tier === 'A' ? 80 : 62,
    tier,
    freshness: '1st Retest',
    avgReactionAtr: 1.5,
    holdRatePercent: 75,
    lastReactionType: 'Pin Rejection',
    volumeBacked: true,
    mtfCount: 2,
    timeframes: ['15m', '1H', '4H'],
    confluenceSources: ['LTF Swing', 'HTF 1H'],
    touches: 3,
    rejections: 2,
    breakouts: 0,
    sweeps: 0,
    touchTimes: [1_699_990_000],
    rejectionTimes: [1_699_990_000],
    breakoutTimes: [],
    sweepTimes: [],
    firstDetection: 1_699_900_000,
    confirmationTime: 1_699_950_000,
    invalidationTime: null,
    lastTest: 1_699_990_000,
    distancePercent: 0.2,
    distanceAtr: 0.4,
    status: 'Active',
  };
}

/**
 * Generates deterministic regime candles at 15m alongside aligned closed 4H and 1D series
 * for walk-forward & holdout benchmarking across Bullish, Bearish, Ranging, and High-Volatility regimes.
 */
function buildRegimeDataset(params: {
  regime: 'bullish' | 'bearish' | 'ranging' | 'high_volatility';
  bars: number;
  startSec?: number;
  basePrice?: number;
}) {
  const { regime, bars, startSec = 1_700_000_000, basePrice = 2000 } = params;
  const tf15m = 900;
  const tf4h = 14400;
  const tf1d = 86400;

  const warmupDays = 45;
  const totalDays = warmupDays + Math.ceil((bars * tf15m) / tf1d) + 3;
  const total4h = warmupDays * 6 + Math.ceil((bars * tf15m) / tf4h) + 6;
  const htfMode = regime === 'bullish' ? 'bullish' : regime === 'bearish' ? 'bearish' : 'ranging';

  const dailyCandles = makeDirectionalHtfSeries({
    trend: htfMode,
    count: totalDays,
    startSec: startSec - warmupDays * tf1d,
    stepSec: tf1d,
    startPrice: basePrice,
    stepMove: regime === 'high_volatility' ? 14 : 7,
  });
  const h4Candles = makeDirectionalHtfSeries({
    trend: htfMode,
    count: total4h,
    startSec: startSec - warmupDays * tf1d,
    stepSec: tf4h,
    startPrice: basePrice,
    stepMove: regime === 'high_volatility' ? 6 : 3,
  });

  let seed = regime === 'bullish' ? 101 : regime === 'bearish' ? 202 : regime === 'ranging' ? 303 : 404;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };

  const candles: Candle[] = [];
  let price = basePrice;
  const atr = regime === 'high_volatility' ? 9.5 : 4.2;

  // 34-bar cycles:
  // - Ranging uses wide 9-ATR corridor legs so opposing walls allow >= 1.8R room
  // - Bullish / Bearish alternate aligned breakouts & overextended pullbacks with periodic counter-trend traps
  // - High-Volatility injects wide-stop spikes and deeper swings
  const cycleLen = regime === 'ranging' ? 42 : 34;

  for (let i = 0; i < bars; i++) {
    const cycle = Math.floor(i / cycleLen);
    const step = i % cycleLen;
    const t = startSec + i * tf15m;

    let o = price;
    let c = o;
    let h = o + atr * 0.4;
    let l = o - atr * 0.4;
    let vol = 1150 + Math.round(rand() * 350);

    if (regime === 'ranging') {
      // Wide corridor: shelf bottom -> 8.5 ATR climb -> shelf top -> 8.5 ATR drop
      const dir = cycle % 2 === 0 ? 1 : -1;
      if (step < 14) {
        const swingBias = (step % 4 < 2 ? 1 : -1) * atr * 0.55;
        c = Math.max(100, o + swingBias + (rand() - 0.5) * atr * 0.2);
        h = Math.max(o, c) + atr * (step % 4 === 1 ? 0.65 : 0.25);
        l = Math.min(o, c) - atr * (step % 4 === 3 ? 0.65 : 0.25);
      } else if (step === 14) {
        // Breakout out of shelf into wide corridor
        c = Math.max(100, o + dir * atr * 1.9);
        h = dir > 0 ? c + atr * 0.1 : o + atr * 0.12;
        l = dir > 0 ? o - atr * 0.12 : c - atr * 0.1;
        vol = 2700;
      } else if (step === 15) {
        c = Math.max(100, o + dir * atr * 0.45);
        h = Math.max(o, c) + atr * 0.22;
        l = Math.min(o, c) - atr * 0.2;
        vol = 1500;
      } else if (step === 16 || step === 17) {
        c = Math.max(100, o - dir * atr * 0.95);
        h = Math.max(o, c) + atr * 0.2;
        l = Math.min(o, c) - atr * 0.2;
        vol = 950;
      } else if (step === 18) {
        c = Math.max(100, o + dir * atr * 1.15);
        l = dir > 0 ? o - atr * 0.72 : c - atr * 0.1;
        h = dir > 0 ? c + atr * 0.1 : o + atr * 0.72;
        vol = 2050;
      } else {
        c = Math.max(100, o + dir * atr * 0.34);
        h = Math.max(o, c) + atr * 0.25;
        l = Math.min(o, c) - atr * 0.25;
      }
    } else {
      const dir =
        regime === 'bullish'
          ? cycle % 4 === 3
            ? -1
            : 1
          : regime === 'bearish'
            ? cycle % 4 === 3
              ? 1
              : -1
            : cycle % 3 === 1
              ? -1
              : 1;
      const isOverextCycle = cycle % 2 === 0;
      const isWideStopTrap = (regime === 'high_volatility' && cycle % 3 === 2) || cycle % 5 === 4;

      if (step < 14) {
        const swingBias = (step % 4 < 2 ? 1 : -1) * atr * 0.55;
        c = Math.max(100, o + swingBias + (rand() - 0.5) * atr * 0.25);
        h = Math.max(o, c) + atr * (step % 4 === 1 ? 0.68 : 0.28);
        l = Math.min(o, c) - atr * (step % 4 === 3 ? 0.68 : 0.28);
        vol = 1200;
      } else if (step === 14) {
        // On overextended cycles push ~2.25 ATR so bar closes >1.35 ATR beyond the shelf boundary
        const mult = isOverextCycle ? 2.25 : 1.0;
        c = Math.max(100, o + dir * atr * mult);
        h = dir > 0 ? c + atr * 0.1 : o + atr * 0.12;
        l = dir > 0 ? o - atr * 0.12 : c - atr * 0.1;
        vol = 2850;
      } else if (step === 15) {
        c = Math.max(100, o + dir * atr * 0.45);
        h = Math.max(o, c) + atr * 0.25;
        l = Math.min(o, c) - atr * 0.2;
        vol = 1550;
      } else if (step === 16 || step === 17) {
        c = Math.max(100, o - dir * atr * (isOverextCycle ? 1.1 : 0.55));
        h = Math.max(o, c) + atr * 0.2;
        l = Math.min(o, c) - atr * 0.2;
        vol = 940;
      } else if (step === 18) {
        const move = isWideStopTrap ? atr * 1.45 : atr * 1.15;
        c = Math.max(100, o + dir * move);
        if (dir > 0) {
          l = o - atr * (isWideStopTrap ? 2.45 : 0.75);
          h = c + atr * 0.1;
        } else {
          h = o + atr * (isWideStopTrap ? 2.45 : 0.75);
          l = c - atr * 0.1;
        }
        vol = 2150;
      } else {
        const isCounter = (regime === 'bullish' && dir < 0) || (regime === 'bearish' && dir > 0);
        const follow = isCounter ? -dir : dir;
        c = Math.max(100, o + follow * atr * 0.52);
        h = Math.max(o, c) + atr * 0.28;
        l = Math.min(o, c) - atr * 0.28;
        vol = 1280;
      }
    }

    candles.push({
      time: t,
      open: Number(o.toFixed(2)),
      high: Number(h.toFixed(2)),
      low: Number(Math.min(o, c, l).toFixed(2)),
      close: Number(c.toFixed(2)),
      volume: vol,
      isClosed: true,
    });
    price = c;
  }

  return { candles, dailyCandles, h4Candles };
}

describe('Trend-Aware Overextension Management (S&R System)', () => {
  it('1. Detects closed 1D & 4H HTF direction strictly without unclosed/future candle leakage', () => {
    const baseStart = 1_700_000_000;
    const dailyClosed = makeDirectionalHtfSeries({
      trend: 'bullish',
      count: 30,
      startSec: baseStart,
      stepSec: 86400,
      startPrice: 100,
      stepMove: 2.0,
    });
    const h4Closed = makeDirectionalHtfSeries({
      trend: 'bullish',
      count: 60,
      startSec: baseStart,
      stepSec: 14400,
      startPrice: 100,
      stepMove: 0.8,
    });

    const evalTime = baseStart + 29 * 86400; // last closed daily already completed before evalTime + 900? Wait: bar at +28d closes at +29d!
    // Append unclosed crash candles + future closed crash candles
    const dailyWithUnclosedAndFuture: Candle[] = [
      ...dailyClosed,
      {
        time: baseStart + 30 * 86400,
        open: 160,
        high: 161,
        low: 60,
        close: 65,
        volume: 9000,
        isClosed: false,
      },
      {
        time: baseStart + 31 * 86400,
        open: 65,
        high: 70,
        low: 40,
        close: 45,
        volume: 9500,
        isClosed: true,
      },
    ];
    const h4WithUnclosedAndFuture: Candle[] = [
      ...h4Closed,
      {
        time: baseStart + 60 * 14400,
        open: 160,
        high: 161,
        low: 60,
        close: 65,
        volume: 9000,
        isClosed: false,
      },
    ];

    const baseCandle: Candle[] = [
      { time: evalTime, open: 150, high: 152, low: 149, close: 151, volume: 1200, isClosed: true },
    ];

    const trackerClean = prepareCausalHtfDirectionTracker({
      baseTimeframe: '15m',
      baseCandles: baseCandle,
      dailyCandles: dailyClosed,
      h4Candles: h4Closed,
    });
    const trackerWithUnclosedFuture = prepareCausalHtfDirectionTracker({
      baseTimeframe: '15m',
      baseCandles: baseCandle,
      dailyCandles: dailyWithUnclosedAndFuture,
      h4Candles: h4WithUnclosedAndFuture,
    });

    const dirClean = trackerClean.getDirectionAt(evalTime, 900, 'BUY');
    const dirDirty = trackerWithUnclosedFuture.getDirectionAt(evalTime, 900, 'BUY');

    expect(dirClean.daily).toBe('bullish');
    expect(dirClean.h4).toBe('bullish');
    expect(dirClean.combined).toBe('bullish');
    expect(dirClean.alignment).toBe('trend_aligned');
    // Strictly identical: unclosed/future candles have zero effect
    expect(dirDirty).toEqual(dirClean);
  });

  it('2. Rejects counter-trend overextended breakouts with COUNTER-TREND REJECTED (no chase, no watch)', () => {
    const startSec = 1_700_000_000;
    const dailyBear = makeDirectionalHtfSeries({
      trend: 'bearish',
      count: 32,
      startSec: startSec - 32 * 86400,
      stepSec: 86400,
      startPrice: 160,
      stepMove: 1.5,
    });
    const h4Bear = makeDirectionalHtfSeries({
      trend: 'bearish',
      count: 80,
      startSec: startSec - 32 * 86400,
      stepSec: 14400,
      startPrice: 140,
      stepMove: 0.7,
    });

    // 22 range bars below resistance [100.0..100.5], then ONE overextended (>1.25 ATR) bullish impulse bar to 102.6
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number }> = Array.from(
      { length: 22 },
      () => ({ o: 99.0, h: 99.7, l: 98.3, c: 99.2, v: 1000 })
    );
    specs.push({ o: 99.5, h: 102.9, l: 99.4, c: 102.6, v: 2200 });
    const candles = makeCandlesFromSpecs(specs, startSec, 900);

    const resistance = makeZone('res:ct', 'resistance', 100.0, 100.5, 'A', 'Major Resistance 100');
    const upperWall = makeZone('res:wall', 'resistance', 110.0, 111.0, 'B', 'Upper Target');

    const res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 102.6,
      zones: [resistance, upperWall],
      trendlines: [],
      dailyCandles: dailyBear,
      mtfCandles: [{ timeframe: '4H', candles: h4Bear }],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
      nowMs: candles[candles.length - 1].time * 1000,
    });

    expect(res.htfTrendContext?.combined).toBe('bearish');
    expect(res.setups.some((s) => s.direction === 'BUY' && s.status !== 'EXPIRED')).toBe(false);
    expect(res.pullbackWatchlist?.length ?? 0).toBe(0);
    const ctRej = res.rejectedSetups?.find((r) => r.overextensionReason === 'COUNTER-TREND REJECTED');
    expect(ctRej).toBeDefined();
    expect(ctRej?.reason).toContain('COUNTER-TREND REJECTED');
  });

  it('3. Transitions trend-aligned overextended breakout through WAITING FOR PULLBACK -> CONFIRMATION PENDING -> SETUP CONFIRMED', () => {
    const startSec = 1_700_000_000;
    const dailyBull = makeDirectionalHtfSeries({
      trend: 'bullish',
      count: 32,
      startSec: startSec - 32 * 86400,
      stepSec: 86400,
      startPrice: 70,
      stepMove: 1.2,
    });
    const h4Bull = makeDirectionalHtfSeries({
      trend: 'bullish',
      count: 80,
      startSec: startSec - 32 * 86400,
      stepSec: 14400,
      startPrice: 80,
      stepMove: 0.6,
    });

    const baseSpecs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 22 }, () => ({ o: 99.0, h: 99.7, l: 98.3, c: 99.2, v: 1000, closed: true }));

    // Bar 22: Overextended trend-aligned bullish breakout above 100.5 (>1.25 ATR extension)
    baseSpecs.push({ o: 99.6, h: 102.8, l: 99.5, c: 102.5, v: 2100, closed: true });
    // Bar 23: Continuation still extended (no pullback yet)
    baseSpecs.push({ o: 102.4, h: 103.0, l: 101.9, c: 102.7, v: 1200, closed: true });

    const resistance = makeZone('res:align', 'resistance', 100.0, 100.5, 'A', 'Aligned Resistance 100');
    const upperTarget = makeZone('res:tp', 'resistance', 108.5, 109.5, 'B', 'Upper Zone');

    // Step A: WAITING FOR PULLBACK
    const candlesPhase1 = makeCandlesFromSpecs(baseSpecs, startSec, 900);
    const phase1 = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: candlesPhase1,
      atr: 1.0,
      currentPrice: 102.7,
      zones: [resistance, upperTarget],
      trendlines: [],
      dailyCandles: dailyBull,
      mtfCandles: [{ timeframe: '4H', candles: h4Bull }],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
      nowMs: candlesPhase1[candlesPhase1.length - 1].time * 1000,
    });

    expect(phase1.setups.some((s) => s.stage === 'RETEST_CONFIRMED' && s.status === 'TRIGGERED')).toBe(false);
    expect(phase1.pullbackWatchlist?.length).toBe(1);
    const watch1 = phase1.pullbackWatchlist![0];
    expect(watch1.overextensionReason).toBe('WAITING FOR PULLBACK');
    expect(watch1.watchlistState).toBe('PULLBACK_WATCH');
    expect(watch1.stage).toBe('BREAKOUT_CONFIRMED');
    expect(watch1.status).toBe('ACTIVE');

    // Step B: Price pulls back into [100.0..100.5] WITHOUT fresh bullish confirmation (weak/indecisive close)
    const pendingSpecs = [
      ...baseSpecs,
      { o: 101.4, h: 101.5, l: 100.3, c: 100.45, v: 950, closed: true }, // bearish touch inside zone
    ];
    const candlesPhase2 = makeCandlesFromSpecs(pendingSpecs, startSec, 900);
    const phase2 = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: candlesPhase2,
      atr: 1.0,
      currentPrice: 100.45,
      zones: [resistance, upperTarget],
      trendlines: [],
      dailyCandles: dailyBull,
      mtfCandles: [{ timeframe: '4H', candles: h4Bull }],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
      nowMs: candlesPhase2[candlesPhase2.length - 1].time * 1000,
    });

    expect(phase2.setups.some((s) => s.stage === 'RETEST_CONFIRMED' && s.status === 'TRIGGERED')).toBe(false);
    expect(phase2.pullbackWatchlist?.length).toBe(1);
    expect(phase2.pullbackWatchlist![0].overextensionReason).toBe('CONFIRMATION PENDING');
    expect(phase2.pullbackWatchlist![0].watchlistState).toBe('CONFIRMATION_PENDING');

    // Step C: Fresh bullish price-action confirmation candle holding broken zone
    const confirmedSpecs = [
      ...pendingSpecs,
      { o: 100.45, h: 101.85, l: 100.15, c: 101.7, v: 1550, closed: true },
    ];
    const candlesPhase3 = makeCandlesFromSpecs(confirmedSpecs, startSec, 900);
    const phase3 = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: candlesPhase3,
      atr: 1.0,
      currentPrice: 101.7,
      zones: [resistance, upperTarget],
      trendlines: [],
      dailyCandles: dailyBull,
      mtfCandles: [{ timeframe: '4H', candles: h4Bull }],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
      nowMs: candlesPhase3[candlesPhase3.length - 1].time * 1000,
    });

    const confirmedSetup = phase3.setups.find(
      (s) => s.stage === 'RETEST_CONFIRMED' && s.status === 'TRIGGERED'
    );
    expect(confirmedSetup).toBeDefined();
    expect(confirmedSetup?.overextensionReason).toBe('SETUP CONFIRMED');
    expect(confirmedSetup?.limitFillValidated).toBe(true);
    expect(confirmedSetup?.limitFillPrice).toBeDefined();
    expect(confirmedSetup?.stopDistanceAtr).toBeLessThanOrEqual(2.5);
  });

  it('4. Independently validates STOP DISTANCE TOO WIDE, PRICE OVEREXTENDED, limit fills, invalidation & fees', () => {
    const bar: Candle = {
      time: 1_700_010_000,
      open: 100.4,
      high: 101.8,
      low: 100.2,
      close: 101.6,
      volume: 1400,
      isClosed: true,
    };

    const wideSl = validateOverextendedSetupIndependent({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      bar,
      atr: 1.0,
      boundaryLow: 100.0,
      boundaryHigh: 100.5,
      entryPrice: 101.6,
      entryZone: { lower: 100.0, upper: 100.5 },
      stopLoss: 98.2, // risk = 3.4 ATR > 2.5 ATR
      tp1: 108.4,
      tp2: 112.0,
      blockedBeforeTp1: false,
      minNetRiskReward: 1.15,
    });
    expect(wideSl.ok).toBe(false);
    expect(wideSl.reasonCode).toBe('STOP DISTANCE TOO WIDE');
    expect(wideSl.stopDistanceAtr).toBeGreaterThan(2.5);

    const overext = validateOverextendedSetupIndependent({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      bar: { ...bar, close: 102.7, high: 102.9 },
      atr: 1.0,
      boundaryLow: 100.0,
      boundaryHigh: 100.5,
      entryPrice: 102.7, // 2.2 ATR beyond boundaryHigh > 1.85 ATR
      entryZone: { lower: 100.0, upper: 100.5 },
      stopLoss: 100.4,
      tp1: 107.3,
      tp2: 110.0,
      blockedBeforeTp1: false,
      minNetRiskReward: 1.15,
    });
    expect(overext.ok).toBe(false);
    expect(overext.reasonCode).toBe('PRICE OVEREXTENDED');

    const unreachableLimit = validateOverextendedSetupIndependent({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      bar: { ...bar, low: 101.2 }, // never reached entryZone [100.0..100.5] + 0.1*ATR
      atr: 1.0,
      boundaryLow: 100.0,
      boundaryHigh: 100.5,
      entryPrice: 101.6,
      entryZone: { lower: 100.0, upper: 100.5 },
      stopLoss: 99.6,
      tp1: 105.6,
      tp2: 108.0,
      blockedBeforeTp1: false,
      minNetRiskReward: 1.15,
      requireLimitZoneTouch: true,
    });
    expect(unreachableLimit.ok).toBe(false);
    expect(unreachableLimit.limitFillValidated).toBe(false);

    const validFill = validateOverextendedSetupIndependent({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      bar,
      atr: 1.0,
      boundaryLow: 100.0,
      boundaryHigh: 100.5,
      entryPrice: 101.6,
      entryZone: { lower: 100.0, upper: 100.5 },
      stopLoss: 99.7,
      tp1: 105.4,
      tp2: 108.0,
      blockedBeforeTp1: false,
      minNetRiskReward: 1.25,
    });
    expect(validFill.ok).toBe(true);
    expect(validFill.reasonCode).toBe('SETUP CONFIRMED');
    expect(validFill.limitFillValidated).toBe(true);
    expect(validFill.netRR1).toBeGreaterThanOrEqual(1.25);
  });

  it('5. Groups single impulse candle breaching multiple stacked S&R zones into ONE event & zero duplicate alerts', () => {
    const startSec = 1_700_000_000;
    const dailyBull = makeDirectionalHtfSeries({
      trend: 'bullish',
      count: 32,
      startSec: startSec - 32 * 86400,
      stepSec: 86400,
      startPrice: 70,
      stepMove: 1.2,
    });
    const h4Bull = makeDirectionalHtfSeries({
      trend: 'bullish',
      count: 80,
      startSec: startSec - 32 * 86400,
      stepSec: 14400,
      startPrice: 80,
      stepMove: 0.6,
    });

    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number }> = Array.from(
      { length: 22 },
      () => ({ o: 99.2, h: 99.8, l: 98.5, c: 99.4, v: 1000 })
    );
    // Single wide bullish impulse breaching ALL 3 stacked resistance zones [100..100.3], [100.7..101.0], [101.4..101.8]
    specs.push({ o: 99.5, h: 103.6, l: 99.4, c: 103.4, v: 2600 });
    const candles = makeCandlesFromSpecs(specs, startSec, 900);

    const z1 = makeZone('res:s1', 'resistance', 100.0, 100.3, 'B', 'Minor Res 100.0');
    const z2 = makeZone('res:s2', 'resistance', 100.7, 101.0, 'A', 'Major Res 100.7');
    const z3 = makeZone('res:s3', 'resistance', 101.4, 101.8, 'S', 'HTF Key Res 101.4');
    const farTarget = makeZone('res:far', 'resistance', 112.0, 113.0, 'B', 'Upper Target');

    const res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 103.4,
      zones: [z1, z2, z3, farTarget],
      trendlines: [],
      dailyCandles: dailyBull,
      mtfCandles: [{ timeframe: '4H', candles: h4Bull }],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
      nowMs: candles[candles.length - 1].time * 1000,
    });

    const activeWatches = res.pullbackWatchlist ?? [];
    expect(activeWatches.length).toBe(1);
    const groupedWatch = activeWatches[0];
    expect(groupedWatch.impulseEventId).toBeDefined();
    expect(groupedWatch.breachedLevels?.length).toBe(3);
    // Primary zone must be highest tier ('S')
    expect(groupedWatch.sourceId).toBe('res:s3');

    // SmartAlertManager must also prevent duplicates even if multiple setups sharing impulseEventId arrive
    const mgr = new SmartAlertManager();
    mgr.updateConfig({
      ...DEFAULT_SMART_ALERT_CONFIG,
      strictAPlusMode: false,
      notifyStages: { APPROACH: true, BREAKOUT_CONFIRMED: true, RETEST_CONFIRMED: true },
    });
    const dupCopy = { ...groupedWatch, id: `${groupedWatch.id}:dup`, dedupeKey: `${groupedWatch.dedupeKey}:dup`, sourceId: 'res:s2' };
    const sync = mgr.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [groupedWatch, dupCopy],
      currentPrice: 103.4,
      nowMs: candles[candles.length - 1].time * 1000,
    });
    expect(sync.newlyTriggeredNotifications.length).toBe(1);
    expect(mgr.getAlerts({ status: 'ACTIVE' }).length).toBe(1);
  });

  it('6. Walk-forward multi-regime & untouched holdout comparison (Legacy vs Trend-Aware Overextension)', () => {
    const regimes: Array<{ name: 'bullish' | 'bearish' | 'ranging' | 'high_volatility'; label: string }> = [
      { name: 'bullish', label: 'Bullish Trend' },
      { name: 'bearish', label: 'Bearish Trend' },
      { name: 'ranging', label: 'Ranging Corridor' },
      { name: 'high_volatility', label: 'High Volatility' },
    ];

    const summaryRows: Array<Record<string, unknown>> = [];

    const evalCfg = { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true };

    for (const r of regimes) {
      const ds = buildRegimeDataset({ regime: r.name, bars: 1400 });
      const legacy = runCausalSRBacktest({
        symbol: 'XAUUSD',
        timeframe: '15m',
        candles: ds.candles,
        dailyCandles: ds.dailyCandles,
        mtfCandles: [{ timeframe: '4H', candles: ds.h4Candles }],
        config: evalCfg,
        overextensionFilterMode: 'legacy',
      });
      const trendAware = runCausalSRBacktest({
        symbol: 'XAUUSD',
        timeframe: '15m',
        candles: ds.candles,
        dailyCandles: ds.dailyCandles,
        mtfCandles: [{ timeframe: '4H', candles: ds.h4Candles }],
        config: evalCfg,
        overextensionFilterMode: 'trend_aware',
      });

      // Verify validation invariants on both runs
      expect(trendAware.validationSummary?.holdoutIsolated).toBe(true);
      expect(trendAware.validationSummary?.purgeGapBars).toBeGreaterThanOrEqual(6);
      expect(trendAware.barsEvaluated).toBe(legacy.barsEvaluated);
      expect(trendAware.overextensionStats).toBeDefined();

      // Event-level deduplication check: no two signals share the same entryTime + direction or same impulseEventId
      const seenKeys = new Set<string>();
      for (const sig of trendAware.signals) {
        const k = `${sig.entryTime}:${sig.direction}`;
        expect(seenKeys.has(k)).toBe(false);
        seenKeys.add(k);
        if (sig.outcome !== 'OPEN') {
          expect(typeof sig.estimatedCostR).toBe('number');
          expect(sig.estimatedCostR!).toBeGreaterThan(0);
        }
      }

      summaryRows.push({
        regime: r.label,
        legacySignals: legacy.accuracy.totalSignals,
        legacyWinRate: legacy.accuracy.winRate,
        legacyNetAvgR: legacy.accuracy.netAvgRealizedR,
        legacyHoldoutSignals: legacy.validationSummary?.holdout.totalSignals ?? 0,
        legacyHoldoutWR: legacy.validationSummary?.holdout.winRate ?? 0,
        trendAwareSignals: trendAware.accuracy.totalSignals,
        trendAwareWinRate: trendAware.accuracy.winRate,
        trendAwareNetAvgR: trendAware.accuracy.netAvgRealizedR,
        trendAwareHoldoutSignals: trendAware.validationSummary?.holdout.totalSignals ?? 0,
        trendAwareHoldoutWR: trendAware.validationSummary?.holdout.winRate ?? 0,
        ctRejected: trendAware.overextensionStats?.counterTrendRejected ?? 0,
        priceExtRejected: trendAware.overextensionStats?.priceOverextendedRejected ?? 0,
        slWideRejected: trendAware.overextensionStats?.stopDistanceTooWideRejected ?? 0,
        groupedSuppressed: trendAware.overextensionStats?.duplicateZonesSuppressed ?? 0,
        pullbackWatches: trendAware.overextensionStats?.pullbackWatchesCreated ?? 0,
      });
    }

    // Real BTCUSDT 15m fixture benchmark (no fabrication)
    const fixtureRaw = readFileSync(
      resolve(process.cwd(), 'src/tests/btcusdt_15m_fixture.json'),
      'utf-8'
    );
    const fixtureCandles = JSON.parse(fixtureRaw) as Candle[];
    const btcLegacy = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: fixtureCandles,
      config: evalCfg,
      overextensionFilterMode: 'legacy',
    });
    const btcTrendAware = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: fixtureCandles,
      config: evalCfg,
      overextensionFilterMode: 'trend_aware',
    });

    expect(btcTrendAware.validationSummary?.holdoutIsolated).toBe(true);
    summaryRows.push({
      regime: 'BTCUSDT 15m Fixture',
      legacySignals: btcLegacy.accuracy.totalSignals,
      legacyWinRate: btcLegacy.accuracy.winRate,
      legacyNetAvgR: btcLegacy.accuracy.netAvgRealizedR,
      legacyHoldoutSignals: btcLegacy.validationSummary?.holdout.totalSignals ?? 0,
      legacyHoldoutWR: btcLegacy.validationSummary?.holdout.winRate ?? 0,
      trendAwareSignals: btcTrendAware.accuracy.totalSignals,
      trendAwareWinRate: btcTrendAware.accuracy.winRate,
      trendAwareNetAvgR: btcTrendAware.accuracy.netAvgRealizedR,
      trendAwareHoldoutSignals: btcTrendAware.validationSummary?.holdout.totalSignals ?? 0,
      trendAwareHoldoutWR: btcTrendAware.validationSummary?.holdout.winRate ?? 0,
      ctRejected: btcTrendAware.overextensionStats?.counterTrendRejected ?? 0,
      priceExtRejected: btcTrendAware.overextensionStats?.priceOverextendedRejected ?? 0,
      slWideRejected: btcTrendAware.overextensionStats?.stopDistanceTooWideRejected ?? 0,
      groupedSuppressed: btcTrendAware.overextensionStats?.duplicateZonesSuppressed ?? 0,
      pullbackWatches: btcTrendAware.overextensionStats?.pullbackWatchesCreated ?? 0,
    });

    console.info('[OVEREXTENSION_WALK_FORWARD_BENCHMARK]', JSON.stringify(summaryRows, null, 2));
    expect(summaryRows.length).toBe(5);
  }, 15_000);
});
