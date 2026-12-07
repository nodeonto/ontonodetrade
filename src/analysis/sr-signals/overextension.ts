import { TIMEFRAME_SECONDS } from '../../shared/constants/index.ts';
import type {
  AdvancedSRZone,
  Candle,
  HTFTrendAlignment,
  HTFTrendDirection,
  HTFTrendDirectionContext,
  ImpulseBreachedLevelInfo,
  InstrumentSymbol,
  OverextensionReasonCode,
  SRRejectedSetup,
  SRZoneTier,
  SignalDirection,
  Timeframe,
} from '../../shared/types/index.ts';
import {
  computeCausalStructureTrendSeries,
  computeEstimatedRoundTripBps,
  computeNetRiskReward,
  isCostRatioAcceptable,
  type CausalStructureSwing,
} from './edge-filters.ts';

interface PreparedHtfStream {
  timeframe: '1D' | '4H';
  tfSec: number;
  candles: Candle[];
  trendSeries: Array<'bullish' | 'bearish' | 'consolidation'>;
}

export interface CausalHtfDirectionTracker {
  hasDaily: boolean;
  hasH4: boolean;
  getDirectionAt: (barTime: number, evalTfSec: number, direction?: SignalDirection) => HTFTrendDirectionContext;
}

function roundPrice(value: number, referencePrice: number): number {
  if (!Number.isFinite(value)) return referencePrice;
  const abs = Math.abs(referencePrice);
  const decimals = abs >= 1000 ? 2 : abs >= 10 ? 2 : 4;
  return Number(value.toFixed(decimals));
}

function aggregateCompletedHtfCandles(
  closedBaseCandles: Candle[],
  baseTfSec: number,
  targetTfSec: number
): Candle[] {
  if (baseTfSec >= targetTfSec || closedBaseCandles.length === 0) return [];
  const expectedBarsPerBucket = Math.max(1, Math.round(targetTfSec / baseTfSec));
  const minBarsRequired = Math.max(1, Math.floor(expectedBarsPerBucket * 0.75));
  const lastBaseTime = closedBaseCandles[closedBaseCandles.length - 1].time;

  const buckets = new Map<number, Candle[]>();
  for (const c of closedBaseCandles) {
    if (!c.isClosed) continue;
    const bucketStart = Math.floor(c.time / targetTfSec) * targetTfSec;
    const arr = buckets.get(bucketStart);
    if (arr) arr.push(c);
    else buckets.set(bucketStart, [c]);
  }

  const out: Candle[] = [];
  const sortedStarts = Array.from(buckets.keys()).sort((a, b) => a - b);
  for (const start of sortedStarts) {
    // Only emit strictly completed HTF buckets whose entire interval [start, start + targetTfSec) has closed
    if (start + targetTfSec > lastBaseTime + baseTfSec) continue;
    const bars = buckets.get(start)!;
    if (bars.length < minBarsRequired) continue;
    let high = -Infinity;
    let low = Infinity;
    let vol = 0;
    for (const b of bars) {
      if (b.high > high) high = b.high;
      if (b.low < low) low = b.low;
      vol += b.volume;
    }
    out.push({
      time: start,
      open: bars[0].open,
      high,
      low,
      close: bars[bars.length - 1].close,
      volume: vol,
      isClosed: true,
    });
  }
  return out;
}

function buildPreparedHtfStream(
  timeframe: '1D' | '4H',
  rawCandles: Candle[]
): PreparedHtfStream | null {
  const closed = rawCandles
    .filter((c) => c.isClosed)
    .sort((a, b) => a.time - b.time);
  // Deduplicate identical timestamps keeping the latest closed candle
  const deduped: Candle[] = [];
  for (const c of closed) {
    if (deduped.length > 0 && deduped[deduped.length - 1].time === c.time) {
      deduped[deduped.length - 1] = c;
    } else {
      deduped.push(c);
    }
  }
  if (deduped.length < 20) return null;

  const swings: CausalStructureSwing[] = [];
  const left = 4;
  const right = 2;
  for (let i = left; i < deduped.length - right; i++) {
    const cand = deduped[i];
    let isHigh = true;
    let isLow = true;
    for (let j = i - left; j < i; j++) {
      if (deduped[j].high >= cand.high) isHigh = false;
      if (deduped[j].low <= cand.low) isLow = false;
      if (!isHigh && !isLow) break;
    }
    for (let j = i + 1; j <= i + right; j++) {
      if (deduped[j].high > cand.high) isHigh = false;
      if (deduped[j].low < cand.low) isLow = false;
      if (!isHigh && !isLow) break;
    }
    if (isHigh) {
      swings.push({
        price: cand.high,
        candleTime: cand.time,
        confirmTime: deduped[i + right].time,
        kind: 'high',
        scope: 'external',
      });
    }
    if (isLow) {
      swings.push({
        price: cand.low,
        candleTime: cand.time,
        confirmTime: deduped[i + right].time,
        kind: 'low',
        scope: 'external',
      });
    }
  }

  return {
    timeframe,
    tfSec: TIMEFRAME_SECONDS[timeframe],
    candles: deduped,
    trendSeries: computeCausalStructureTrendSeries(deduped, swings),
  };
}

function lookupCausalHtfBar(
  stream: PreparedHtfStream | null,
  barTime: number,
  evalTfSec: number
): { direction: HTFTrendDirection; closedTime: number | null } {
  if (!stream || stream.candles.length < 20) {
    return { direction: 'unavailable', closedTime: null };
  }
  const targetCloseMax = barTime + evalTfSec;
  let lo = 0;
  let hi = stream.candles.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (stream.candles[mid].time + stream.tfSec <= targetCloseMax) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best < 19) {
    return { direction: 'unavailable', closedTime: null };
  }
  const raw = stream.trendSeries[best];
  return {
    direction: raw === 'consolidation' ? 'neutral' : raw,
    closedTime: stream.candles[best].time,
  };
}

export function prepareCausalHtfDirectionTracker(params: {
  baseTimeframe: Timeframe;
  baseCandles: Candle[];
  dailyCandles?: Candle[];
  h4Candles?: Candle[];
  mtfCandles?: Array<{ timeframe: Timeframe; candles: Candle[] }>;
}): CausalHtfDirectionTracker {
  const { baseTimeframe, baseCandles, dailyCandles, h4Candles, mtfCandles = [] } = params;
  const closedBase = baseCandles.filter((c) => c.isClosed);
  const baseTfSec = TIMEFRAME_SECONDS[baseTimeframe] ?? 900;

  const explicitDaily =
    dailyCandles && dailyCandles.length > 0
      ? dailyCandles
      : baseTimeframe === '1D'
        ? closedBase
        : mtfCandles.find((m) => m.timeframe === '1D')?.candles ?? [];
  const resolvedDailyCandles =
    explicitDaily.filter((c) => c.isClosed).length >= 20
      ? explicitDaily
      : aggregateCompletedHtfCandles(closedBase, baseTfSec, TIMEFRAME_SECONDS['1D']);

  const explicitH4 =
    h4Candles && h4Candles.length > 0
      ? h4Candles
      : baseTimeframe === '4H'
        ? closedBase
        : mtfCandles.find((m) => m.timeframe === '4H')?.candles ?? [];
  const resolvedH4Candles =
    explicitH4.filter((c) => c.isClosed).length >= 20
      ? explicitH4
      : aggregateCompletedHtfCandles(closedBase, baseTfSec, TIMEFRAME_SECONDS['4H']);

  const dailyStream = buildPreparedHtfStream('1D', resolvedDailyCandles);
  const h4Stream = buildPreparedHtfStream('4H', resolvedH4Candles);

  return {
    hasDaily: Boolean(dailyStream),
    hasH4: Boolean(h4Stream),
    getDirectionAt(barTime: number, evalTfSec: number, direction?: SignalDirection): HTFTrendDirectionContext {
      const d = lookupCausalHtfBar(dailyStream, barTime, evalTfSec);
      const h4 = lookupCausalHtfBar(h4Stream, barTime, evalTfSec);

      let combined: HTFTrendDirection = 'unavailable';
      if (d.direction === 'unavailable' && h4.direction === 'unavailable') {
        combined = 'unavailable';
      } else if (d.direction === 'bullish' && h4.direction === 'bullish') {
        combined = 'bullish';
      } else if (d.direction === 'bearish' && h4.direction === 'bearish') {
        combined = 'bearish';
      } else if (
        (d.direction === 'bullish' && h4.direction === 'bearish') ||
        (d.direction === 'bearish' && h4.direction === 'bullish')
      ) {
        // Explicit disagreement between Daily and 4H -> neutral / conflicting HTF regime
        combined = 'neutral';
      } else if (d.direction === 'bullish' || d.direction === 'bearish') {
        combined = d.direction;
      } else if (h4.direction === 'bullish' || h4.direction === 'bearish') {
        combined = h4.direction;
      } else {
        combined = 'neutral';
      }

      const ctx: HTFTrendDirectionContext = {
        daily: d.direction,
        h4: h4.direction,
        combined,
        dailyClosedTime: d.closedTime,
        h4ClosedTime: h4.closedTime,
      };
      if (direction) {
        ctx.alignment = classifyOverextensionTrendAlignment(direction, ctx);
      }
      return ctx;
    },
  };
}

export function classifyOverextensionTrendAlignment(
  direction: SignalDirection,
  htfContext: HTFTrendDirectionContext
): HTFTrendAlignment {
  const expected: HTFTrendDirection = direction === 'BUY' ? 'bullish' : 'bearish';
  const opposite: HTFTrendDirection = direction === 'BUY' ? 'bearish' : 'bullish';

  if (htfContext.combined === 'unavailable') {
    return 'neutral';
  }
  if (htfContext.daily === opposite && htfContext.h4 === opposite) {
    return 'counter_trend';
  }
  if (htfContext.combined === opposite) {
    return 'counter_trend';
  }
  if (
    (htfContext.daily === opposite && htfContext.h4 !== expected) ||
    (htfContext.h4 === opposite && htfContext.daily !== expected)
  ) {
    return 'counter_trend';
  }
  if (htfContext.daily === expected && htfContext.h4 === expected) {
    return 'trend_aligned';
  }
  if (htfContext.combined === expected && htfContext.daily !== opposite && htfContext.h4 !== opposite) {
    return 'trend_aligned';
  }
  return 'neutral';
}

export interface IndependentOverextensionValidationInput {
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  direction: SignalDirection;
  bar: Candle;
  atr: number;
  boundaryLow: number;
  boundaryHigh: number;
  entryPrice: number;
  entryZone: { lower: number; upper: number };
  stopLoss: number;
  tp1: number;
  tp2: number;
  blockedBeforeTp1: boolean;
  minNetRiskReward: number;
  volatilitySpreadScale?: number;
  maxExtensionAtr?: number;
  maxStopAtr?: number;
  requireLimitZoneTouch?: boolean;
  htfContext?: HTFTrendDirectionContext;
  allowCounterTrend?: boolean;
}

export interface IndependentOverextensionValidationResult {
  ok: boolean;
  reasonCode: OverextensionReasonCode;
  rejectionCategory?: SRRejectedSetup['category'];
  detailReason?: string;
  extensionDistanceAtr: number;
  stopDistanceAtr: number;
  limitFillValidated: boolean;
  limitFillPrice: number;
  costR: number;
  netRR1: number;
  netRR2: number;
}

export function validateOverextendedSetupIndependent(
  input: IndependentOverextensionValidationInput
): IndependentOverextensionValidationResult {
  const {
    symbol,
    timeframe,
    direction,
    bar,
    atr,
    boundaryLow,
    boundaryHigh,
    entryPrice,
    entryZone,
    stopLoss,
    tp1,
    tp2,
    blockedBeforeTp1,
    minNetRiskReward,
    volatilitySpreadScale = 1.0,
    maxExtensionAtr = 1.85,
    maxStopAtr = 2.9,
    requireLimitZoneTouch = true,
    htfContext,
    allowCounterTrend = false,
  } = input;

  const isBuy = direction === 'BUY';
  const safeAtr = Math.max(1e-8, atr);
  const distFromProximal = isBuy
    ? Math.max(0, entryPrice - boundaryHigh)
    : Math.max(0, boundaryLow - entryPrice);
  const extensionDistanceAtr = Number((distFromProximal / safeAtr).toFixed(2));
  const risk = Math.max(1e-8, Math.abs(entryPrice - stopLoss));
  const stopDistanceAtr = Number((risk / safeAtr).toFixed(2));
  const effectiveMaxStopAtr = extensionDistanceAtr > 1.25 ? Math.min(maxStopAtr, 2.5) : maxStopAtr;

  // Passive limit fill at confirmed entry price without double-charging slippage
  // (round-trip spread, slippage, and commission are charged once via costCheck / estimatedCostR).
  const limitFillPrice = roundPrice(entryPrice, entryPrice);

  // Confirm realistic limit order fill reachability & non-invalidation on confirmation bar
  const barReachedEntryZone = isBuy
    ? bar.low <= entryZone.upper + safeAtr * 0.1
    : bar.high >= entryZone.lower - safeAtr * 0.1;
  const invalidationClean = isBuy
    ? stopLoss < entryZone.lower &&
      bar.close > stopLoss &&
      bar.close > Math.min(boundaryLow, entryZone.lower) - safeAtr * 0.1
    : stopLoss > entryZone.upper &&
      bar.close < stopLoss &&
      bar.close < Math.max(boundaryHigh, entryZone.upper) + safeAtr * 0.1;
  const limitFillValidated = (!requireLimitZoneTouch || barReachedEntryZone) && invalidationClean;

  const costCheck = isCostRatioAcceptable(
    symbol,
    timeframe,
    limitFillPrice,
    stopLoss,
    tp1,
    minNetRiskReward,
    volatilitySpreadScale
  );
  const netCalc = computeNetRiskReward({
    entryPrice: limitFillPrice,
    stopLoss,
    tp1,
    tp2,
    costR: costCheck.costR,
  });

  // 1. Counter-trend check against confirmed 1D + 4H HTF direction
  if (!allowCounterTrend && htfContext) {
    const alignment = classifyOverextensionTrendAlignment(direction, htfContext);
    if (alignment === 'counter_trend') {
      return {
        ok: false,
        reasonCode: 'COUNTER-TREND REJECTED',
        rejectionCategory: 'mtf_conflict',
        detailReason: `COUNTER-TREND REJECTED: ${direction} opposes confirmed HTF direction (1D ${htfContext.daily.toUpperCase()} / 4H ${htfContext.h4.toUpperCase()})`,
        extensionDistanceAtr,
        stopDistanceAtr,
        limitFillValidated,
        limitFillPrice,
        costR: costCheck.costR,
        netRR1: netCalc.netRR1,
        netRR2: netCalc.netRR2,
      };
    }
  }

  // 2. Price extension beyond broken zone proximal boundary
  if (extensionDistanceAtr > maxExtensionAtr) {
    return {
      ok: false,
      reasonCode: 'PRICE OVEREXTENDED',
      rejectionCategory: 'confirmation',
      detailReason: `PRICE OVEREXTENDED: Overextended entry is ${extensionDistanceAtr.toFixed(2)} ATR beyond S&R zone (max ${maxExtensionAtr.toFixed(2)} ATR)`,
      extensionDistanceAtr,
      stopDistanceAtr,
      limitFillValidated,
      limitFillPrice,
      costR: costCheck.costR,
      netRR1: netCalc.netRR1,
      netRR2: netCalc.netRR2,
    };
  }

  // 3. Independent stop-loss distance check
  if (stopDistanceAtr > effectiveMaxStopAtr) {
    return {
      ok: false,
      reasonCode: 'STOP DISTANCE TOO WIDE',
      rejectionCategory: 'rr',
      detailReason: `STOP DISTANCE TOO WIDE: SL distance ${stopDistanceAtr.toFixed(2)} ATR exceeds ${effectiveMaxStopAtr.toFixed(2)} ATR safety cap`,
      extensionDistanceAtr,
      stopDistanceAtr,
      limitFillValidated,
      limitFillPrice,
      costR: costCheck.costR,
      netRR1: netCalc.netRR1,
      netRR2: netCalc.netRR2,
    };
  }

  // 4. Structural invalidation + realistic limit-order fill validation
  if (!invalidationClean) {
    return {
      ok: false,
      reasonCode: 'PRICE OVEREXTENDED',
      rejectionCategory: 'confirmation',
      detailReason: 'Structural invalidation violated before pullback confirmation',
      extensionDistanceAtr,
      stopDistanceAtr,
      limitFillValidated: false,
      limitFillPrice,
      costR: costCheck.costR,
      netRR1: netCalc.netRR1,
      netRR2: netCalc.netRR2,
    };
  }

  if (!limitFillValidated) {
    return {
      ok: false,
      reasonCode: 'PRICE OVEREXTENDED',
      rejectionCategory: 'confirmation',
      detailReason: 'Limit-order fill unreachable: price did not retest entry zone cleanly',
      extensionDistanceAtr,
      stopDistanceAtr,
      limitFillValidated: false,
      limitFillPrice,
      costR: costCheck.costR,
      netRR1: netCalc.netRR1,
      netRR2: netCalc.netRR2,
    };
  }

  // 5. Opposing wall before TP1 & fee/slippage net R:R validation
  if (blockedBeforeTp1) {
    return {
      ok: false,
      reasonCode: 'PRICE OVEREXTENDED',
      rejectionCategory: 'rr',
      detailReason: 'Blocked by opposing S&R wall under 1.1:1 R:R',
      extensionDistanceAtr,
      stopDistanceAtr,
      limitFillValidated,
      limitFillPrice,
      costR: costCheck.costR,
      netRR1: netCalc.netRR1,
      netRR2: netCalc.netRR2,
    };
  }

  if (!costCheck.ok) {
    return {
      ok: false,
      reasonCode: 'SETUP CONFIRMED',
      rejectionCategory: costCheck.costR > costCheck.maxCostR ? 'cost' : 'rr',
      detailReason: costCheck.reason ?? `Net R:R ${netCalc.netRR1.toFixed(2)} below ${minNetRiskReward.toFixed(2)} after fees/slippage`,
      extensionDistanceAtr,
      stopDistanceAtr,
      limitFillValidated,
      limitFillPrice,
      costR: costCheck.costR,
      netRR1: netCalc.netRR1,
      netRR2: netCalc.netRR2,
    };
  }

  return {
    ok: true,
    reasonCode: 'SETUP CONFIRMED',
    extensionDistanceAtr,
    stopDistanceAtr,
    limitFillValidated,
    limitFillPrice,
    costR: costCheck.costR,
    netRR1: netCalc.netRR1,
    netRR2: netCalc.netRR2,
  };
}

export interface RawImpulseZoneBreach {
  zone: AdvancedSRZone;
  direction: SignalDirection;
  boundary: number;
  zoneLower: number;
  zoneUpper: number;
  zoneMidpoint: number;
  volumeRatio: number | null;
  bodyRatio: number;
  closeLocation: number;
  paLabel: string;
  paScoreBoost: number;
  distBeyondAtr: number;
  isOverextendedBreakout: boolean;
  isExplosiveAlignedCandidate: boolean;
  htfContext: HTFTrendDirectionContext;
  trendAlignment: HTFTrendAlignment;
  barTrend: 'bullish' | 'bearish' | 'consolidation';
  barAtr: number;
}

export interface GroupedImpulseBreachEvent {
  impulseEventId: string;
  direction: SignalDirection;
  barTime: number;
  primary: RawImpulseZoneBreach;
  breachedLevels: ImpulseBreachedLevelInfo[];
  combinedLower: number;
  combinedUpper: number;
}

function tierRank(tier: SRZoneTier): number {
  switch (tier) {
    case 'S':
      return 4;
    case 'A':
      return 3;
    case 'B':
      return 2;
    default:
      return 1;
  }
}

export function groupImpulseBreaches(params: {
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  barTime: number;
  breaches: RawImpulseZoneBreach[];
}): GroupedImpulseBreachEvent[] {
  const { symbol, timeframe, barTime, breaches } = params;
  if (breaches.length === 0) return [];

  const byDir = new Map<SignalDirection, RawImpulseZoneBreach[]>();
  for (const b of breaches) {
    const arr = byDir.get(b.direction);
    if (arr) arr.push(b);
    else byDir.set(b.direction, [b]);
  }

  const events: GroupedImpulseBreachEvent[] = [];
  for (const [direction, group] of byDir.entries()) {
    const isBuy = direction === 'BUY';
    const sorted = [...group].sort((a, b) => {
      // Primary level: highest tier first, then highest strength, then outer broken boundary in impulse direction
      const tierDiff = tierRank(b.zone.tier) - tierRank(a.zone.tier);
      if (tierDiff !== 0) return tierDiff;
      const strengthDiff = b.zone.strengthScore - a.zone.strengthScore;
      if (strengthDiff !== 0) return strengthDiff;
      return isBuy ? b.zoneUpper - a.zoneUpper : a.zoneLower - b.zoneLower;
    });

    const primary = sorted[0];
    const breachedLevels: ImpulseBreachedLevelInfo[] = sorted.map((item) => ({
      zoneId: item.zone.id,
      label: item.zone.label,
      tier: item.zone.tier,
      zoneRole: item.zone.zoneRole ?? (item.zone.tier === 'S' || item.zone.tier === 'A' ? 'major' : 'minor'),
      kind: item.zone.kind,
      lower: item.zoneLower,
      upper: item.zoneUpper,
      midpoint: item.zoneMidpoint,
      proximal: item.zone.proximal,
      distal: item.zone.distal,
      invalidationPrice: item.zone.invalidationPrice,
      strengthScore: item.zone.strengthScore,
    }));

    const combinedLower = Math.min(...sorted.map((item) => item.zoneLower));
    const combinedUpper = Math.max(...sorted.map((item) => item.zoneUpper));

    events.push({
      impulseEventId: `${symbol}:${timeframe}:impulse:${direction}:${barTime}`,
      direction,
      barTime,
      primary,
      breachedLevels,
      combinedLower,
      combinedUpper,
    });
  }

  return events;
}
