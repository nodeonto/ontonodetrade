import { describe, expect, it } from 'vitest';
import type { Candle, SmartTradeSetupAlert } from '../shared/types/index.ts';
import {
  buildSRSignalRecordFromSetup,
  gradeSRSignalAgainstBar,
  gradeSRSignalAgainstCandles,
  computeSRAccuracyStats,
  isResolvedSignalOutcome,
  isTerminalRecordOutcome,
  getRecordGrossR,
  getRecordNetR,
} from '../analysis/sr-signals/history.ts';
import {
  validateOverextendedSetupIndependent,
  prepareCausalHtfDirectionTracker,
} from '../analysis/sr-signals/overextension.ts';

function createMockSetup(overrides?: Partial<SmartTradeSetupAlert>): SmartTradeSetupAlert {
  return {
    id: 'test:setup:1',
    dedupeKey: 'BTCUSDT:15m:zone:1:BUY:RETEST_CONFIRMED:1700000000',
    symbol: 'BTCUSDT',
    timeframe: '15m',
    direction: 'BUY',
    stage: 'RETEST_CONFIRMED',
    status: 'TRIGGERED',
    setupKind: 'breakout_retest',
    retestOutcome: 'confirmed',
    sourceType: 'sr_zone',
    sourceId: 'zone:1',
    sourceLabel: 'Support Zone',
    levelStrength: 'Strong',
    levelTier: 'S',
    entryZone: { lower: 90000, upper: 90200 },
    entryPrice: 90100,
    stopLoss: 89000, // 1100 risk
    tp1: 92300,
    tp2: 94500,
    riskRewardRatio: 2.0,
    tp2RiskReward: 4.0,
    netRiskRewardRatio: 1.88,
    netTp2RiskReward: 3.88,
    confluenceScore: 85,
    confirmationStatusLabel: 'BUY Confirmed',
    confirmationDetails: ['Confirmed Retest'],
    obstructionWarning: null,
    marketStructureContext: 'BULLISH',
    mtfTrend: 'bullish',
    paPattern: 'Bullish Pin Rejection',
    volumeRatio: 1.5,
    hasTrendlineConfluence: false,
    limitFillPrice: 90100,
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

describe('Backtest Execution & Signal Consistency Remediation', () => {
  const t0 = 1700000900; // setup confirmation bar timestamp

  it('1. Limit Fills: resting limit order fills cleanly when price trades through entry zone', () => {
    const setup = createMockSetup({ entryPrice: 90100, limitFillPrice: 90100 });
    const record = buildSRSignalRecordFromSetup(setup, 'candle_replay', { orderExpiryBars: 4 });

    expect(record.outcome).toBe('PENDING_FILL');
    expect(record.fillStatus).toBe('PENDING');
    expect(record.orderStage).toBe('ORDER_PLACED');

    // Candle t+1 trades through limit price (low reaches 89800, well below 90100, above SL 89000)
    const fillBar: Candle = {
      time: t0 + 900,
      open: 90300,
      high: 90400,
      low: 89800,
      close: 90250,
      volume: 100,
      isClosed: true,
    };

    const step = gradeSRSignalAgainstBar(record, fillBar, 'candle_replay');
    expect(step.changed).toBe(true);
    expect(step.record.outcome).toBe('OPEN');
    expect(step.record.fillStatus).toBe('FILLED');
    expect(step.record.orderStage).toBe('ORDER_FILLED');
    expect(step.record.fillPrice).toBe(90100);
    expect(step.record.fillTime).toBe((t0 + 900) * 1000);
    expect(step.record.fillRateRatio).toBe(1.0);
  });

  it('2. Missed Orders: order expires unfilled after 4 bars and is never recorded as a completed trade', () => {
    const setup = createMockSetup({ entryPrice: 90100, limitFillPrice: 90100 });
    const record = buildSRSignalRecordFromSetup(setup, 'candle_replay', { orderExpiryBars: 4 });

    // 4 subsequent candles that never retrace to limit order (price runs away upwards: lows remain 90300+)
    const runawayBars: Candle[] = [
      { time: t0 + 900, open: 90300, high: 91000, low: 90250, close: 90800, volume: 100, isClosed: true },
      { time: t0 + 1800, open: 90800, high: 91500, low: 90700, close: 91400, volume: 100, isClosed: true },
      { time: t0 + 2700, open: 91400, high: 92000, low: 91200, close: 91900, volume: 100, isClosed: true },
      { time: t0 + 3600, open: 91900, high: 92500, low: 91700, close: 92400, volume: 100, isClosed: true },
    ];

    const result = gradeSRSignalAgainstCandles(record, runawayBars, 'candle_replay');
    expect(result.changed).toBe(true);
    expect(result.record.outcome).toBe('MISSED');
    expect(result.record.fillStatus).toBe('MISSED');
    expect(result.record.orderStage).toBe('ORDER_MISSED');
    expect(result.record.fillPrice).toBeNull();
    expect(result.record.realizedR).toBeNull();
    expect(result.record.netRealizedR).toBeNull();
    expect(isResolvedSignalOutcome(result.record.outcome)).toBe(false);
    expect(isTerminalRecordOutcome(result.record.outcome)).toBe(true);

    // Accuracy stats must NOT count missed orders as resolved trades
    const stats = computeSRAccuracyStats([result.record]);
    expect(stats.totalSignals).toBe(1);
    expect(stats.ordersPlaced).toBe(1);
    expect(stats.ordersFilled).toBe(0);
    expect(stats.ordersMissed).toBe(1);
    expect(stats.fillRate).toBe(0);
    expect(stats.resolvedSignals).toBe(0);
    expect(stats.closedSignals).toBe(0);
  });

  it('3. Partial Fills: extreme wick graze at exact limit price yields partial fill with proportional sizing', () => {
    const setup = createMockSetup({ entryPrice: 90100, limitFillPrice: 90100 });
    const record = buildSRSignalRecordFromSetup(setup, 'candle_replay', { orderExpiryBars: 4 });

    // Candle t+1 grazes the exact low of 90100 without penetrating
    const grazeBar: Candle = {
      time: t0 + 900,
      open: 90300,
      high: 90450,
      low: 90100, // exact tip touch
      close: 90350,
      volume: 50,
      isClosed: true,
    };

    const step = gradeSRSignalAgainstBar(record, grazeBar, 'candle_replay');
    expect(step.changed).toBe(true);
    expect(step.record.outcome).toBe('OPEN');
    expect(step.record.fillStatus).toBe('PARTIALLY_FILLED');
    expect(step.record.orderStage).toBe('ORDER_PARTIALLY_FILLED');
    expect(step.record.fillRateRatio).toBe(0.5);
    expect(step.record.fillPrice).toBe(90100);

    const stats = computeSRAccuracyStats([step.record]);
    expect(stats.ordersPartiallyFilled).toBe(1);
    expect(stats.ordersFilled).toBe(1);
  });

  it('4. Order Expiry: order stays PENDING_FILL until exact expiry threshold, then terminates cleanly', () => {
    const setup = createMockSetup({ entryPrice: 90100 });
    let record = buildSRSignalRecordFromSetup(setup, 'candle_replay', { orderExpiryBars: 3 });

    for (let i = 1; i <= 2; i++) {
      const nonFillBar: Candle = {
        time: t0 + i * 900,
        open: 90500,
        high: 90600,
        low: 90200, // above 90100
        close: 90400,
        volume: 100,
        isClosed: true,
      };
      record = gradeSRSignalAgainstBar(record, nonFillBar, 'candle_replay').record;
      expect(record.outcome).toBe('PENDING_FILL');
      expect(record.orderBarsTracked).toBe(i);
    }

    // Bar 3 reaches expiry
    const expiryBar: Candle = {
      time: t0 + 3 * 900,
      open: 90500,
      high: 90600,
      low: 90200,
      close: 90400,
      volume: 100,
      isClosed: true,
    };
    record = gradeSRSignalAgainstBar(record, expiryBar, 'candle_replay').record;
    expect(record.outcome).toBe('MISSED');
    expect(record.orderBarsTracked).toBe(3);
  });

  it('5. Stop-Loss Before Fill: market drops below SL without touching limit price -> CANCELLED_INVALIDATED (0 trades)', () => {
    // For a BUY setup with limit price 90100 and SL 89000, market gaps down below SL directly
    const setup = createMockSetup({ entryPrice: 90100, stopLoss: 89000 });
    const record = buildSRSignalRecordFromSetup(setup, 'candle_replay');

    const gapDownBar: Candle = {
      time: t0 + 900,
      open: 88900, // opened below SL 89000
      high: 88950,
      low: 88200,
      close: 88500,
      volume: 500,
      isClosed: true,
    };

    const step = gradeSRSignalAgainstBar(record, gapDownBar, 'candle_replay');
    expect(step.changed).toBe(true);
    expect(step.record.outcome).toBe('CANCELLED_INVALIDATED');
    expect(step.record.fillStatus).toBe('INVALIDATED');
    expect(step.record.invalidationBeforeFill).toBe(true);
    expect(step.record.orderStage).toBe('ORDER_CANCELLED');
    expect(step.record.realizedR).toBeNull();
    expect(step.record.netRealizedR).toBeNull();

    // Never recorded as a trade!
    const stats = computeSRAccuracyStats([step.record]);
    expect(stats.resolvedSignals).toBe(0);
    expect(stats.ordersCancelledInvalidated).toBe(1);
    expect(stats.losses).toBe(0);
  });

  it('6. Same-Bar Ambiguity: when bar touches both limit fill and stop loss, conservative stop-first execution records SL_HIT', () => {
    const setup = createMockSetup({ entryPrice: 90100, stopLoss: 89000 });
    const record = buildSRSignalRecordFromSetup(setup, 'candle_replay');

    // Bar opens at 90200 (above entry), plunges down to 88500 (breaches entry 90100 AND stopLoss 89000 on same candle)
    const flashCrashBar: Candle = {
      time: t0 + 900,
      open: 90200,
      high: 90250,
      low: 88500,
      close: 88600,
      volume: 1000,
      isClosed: true,
    };

    const step = gradeSRSignalAgainstBar(record, flashCrashBar, 'candle_replay');
    expect(step.changed).toBe(true);
    expect(step.record.outcome).toBe('SL_HIT');
    expect(step.record.fillStatus).toBe('FILLED');
    expect(step.record.fillPrice).toBe(90100);
    expect(step.record.realizedR).toBe(-1);
    expect(step.record.netRealizedR).toBeLessThan(-1); // includes cost

    const stats = computeSRAccuracyStats([step.record]);
    expect(stats.resolvedSignals).toBe(1);
    expect(stats.losses).toBe(1);
    expect(stats.winRate).toBe(0);
  });

  it('7. Counter-Trend Retests: tight non-overextended counter-trend retests with reversal confirmation are permitted', () => {
    // 1D and 4H both bearish
    const htfTracker = prepareCausalHtfDirectionTracker({
      baseTimeframe: '15m',
      baseCandles: [],
    });
    const htfContext = htfTracker.getDirectionAt(t0, 900, 'BUY');
    // Force a confirmed bearish HTF context
    const bearishHtf = {
      ...htfContext,
      daily: 'bearish' as const,
      h4: 'bearish' as const,
      combined: 'bearish' as const,
      alignment: 'counter_trend' as const,
    };

    const bar: Candle = {
      time: t0,
      open: 90050,
      high: 90200,
      low: 89950,
      close: 90150,
      volume: 200,
      isClosed: true,
    };

    // Case 7A: Tight non-overextended retest (0.2 ATR from zone) with allowCounterTrend: true
    const tightResult = validateOverextendedSetupIndependent({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      bar,
      atr: 300,
      boundaryLow: 89900,
      boundaryHigh: 90100,
      entryPrice: 90150,
      entryZone: { lower: 89900, upper: 90100 },
      stopLoss: 89600,
      tp1: 91000,
      tp2: 91800,
      blockedBeforeTp1: false,
      minNetRiskReward: 1.1,
      volatilitySpreadScale: 1.0,
      maxExtensionAtr: 1.85,
      maxStopAtr: 2.9,
      requireLimitZoneTouch: true,
      htfContext: bearishHtf,
      allowCounterTrend: true, // permitted because not overextended
    });

    expect(tightResult.ok).toBe(true);
    expect(tightResult.reasonCode).toBe('SETUP CONFIRMED');

    // Case 7B: Genuinely dangerous overextended counter-trend retest (>1.25 ATR extension)
    const overextendedResult = validateOverextendedSetupIndependent({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      bar: { ...bar, close: 90700 }, // 2.0 ATR beyond zone
      atr: 300,
      boundaryLow: 89900,
      boundaryHigh: 90100,
      entryPrice: 90700,
      entryZone: { lower: 89900, upper: 90100 },
      stopLoss: 89600,
      tp1: 92000,
      tp2: 93500,
      blockedBeforeTp1: false,
      minNetRiskReward: 1.1,
      volatilitySpreadScale: 1.0,
      maxExtensionAtr: 1.85,
      maxStopAtr: 2.9,
      requireLimitZoneTouch: true,
      htfContext: bearishHtf,
      allowCounterTrend: false, // rejected because overextended counter-trend
    });

    expect(overextendedResult.ok).toBe(false);
    expect(overextendedResult.reasonCode).toBe('COUNTER-TREND REJECTED');
  });

  it('8. Expired-Trade Accounting: gross realizedR, netRealizedR, win rate, and profit factor use consistent definitions', () => {
    const setup = createMockSetup({
      entryPrice: 90000,
      limitFillPrice: 90000,
      entryZone: { lower: 89900, upper: 90100 },
      stopLoss: 89000,
      tp1: 92000,
      tp2: 94000,
    });
    const record = buildSRSignalRecordFromSetup(setup, 'candle_replay');

    // Bar 1 fills the order at 90000
    const fillBar: Candle = {
      time: t0 + 900,
      open: 90100,
      high: 90200,
      low: 89900, // fills at 90000
      close: 90050,
      volume: 100,
      isClosed: true,
    };
    let current = gradeSRSignalAgainstBar(record, fillBar, 'candle_replay').record;
    expect(current.outcome).toBe('OPEN');

    // Run 48 bars without hitting SL (89000) or TP1 (92000), ending with bar 48 closing at 90350 (+0.35R gross)
    for (let i = 2; i <= 48; i++) {
      const candle: Candle = {
        time: t0 + i * 900,
        open: 90050,
        high: 90400,
        low: 89700,
        close: i === 48 ? 90350 : 90080,
        volume: 100,
        isClosed: true,
      };
      current = gradeSRSignalAgainstBar(current, candle, 'candle_replay').record;
    }

    expect(current.outcome).toBe('EXPIRED');
    expect(current.realizedR).toBe(0.35); // gross MTM R
    expect(current.netRealizedR).toBeLessThan(0.35); // net of cost
    expect(current.netRealizedR).toBeGreaterThan(0.2);

    expect(getRecordGrossR(current)).toBe(0.35);
    expect(getRecordNetR(current)).toBe(current.netRealizedR);

    // Verify accuracy stats consistency
    const stats = computeSRAccuracyStats([current]);
    expect(stats.totalSignals).toBe(1);
    expect(stats.resolvedSignals).toBe(1);
    expect(stats.closedSignals).toBe(1);
    expect(stats.expiredCount).toBe(1);
    // Because netRealizedR > 0, it counts as a positive return trade
    expect(stats.winRate).toBe(100);
    expect(stats.losses).toBe(0);
    expect(stats.avgRealizedR).toBe(0.35);
    expect(stats.netAvgRealizedR).toBe(current.netRealizedR);
    expect(stats.netTotalR).toBe(current.netRealizedR);
    expect(stats.grossTotalR).toBe(0.35);
  });

  it('9. Partial-Fill Remainder Fills on Subsequent Candle -> scales back up to 1.0x position cleanly', () => {
    const setup = createMockSetup({
      entryPrice: 90100,
      limitFillPrice: 90100,
      stopLoss: 89100, // risk 1000
      tp1: 92100, // r1 = 2.0
      tp2: 94100, // r2 = 4.0
    });
    const record = buildSRSignalRecordFromSetup(setup, 'candle_replay', { orderExpiryBars: 4 });
    const fullUnitCostR = record.estimatedCostR!;

    // Bar 1: grazing wick at 90100 -> 50% fill, 50% remaining
    const grazeBar: Candle = {
      time: t0 + 900,
      open: 90300,
      high: 90450,
      low: 90100,
      close: 90350,
      volume: 100,
      isClosed: true,
    };
    let current = gradeSRSignalAgainstBar(record, grazeBar, 'candle_replay').record;
    expect(current.fillStatus).toBe('PARTIALLY_FILLED');
    expect(current.fillRateRatio).toBe(0.5);
    expect(current.remainingFillRatio).toBe(0.5);
    expect(current.estimatedCostR).toBeCloseTo(fullUnitCostR * 0.5, 3);

    // Bar 2: deeper dip to 89900 fills remaining 50% -> 100% FILLED
    const fullFillBar: Candle = {
      time: t0 + 1800,
      open: 90350,
      high: 90400,
      low: 89900,
      close: 90250,
      volume: 150,
      isClosed: true,
    };
    current = gradeSRSignalAgainstBar(current, fullFillBar, 'candle_replay').record;
    expect(current.outcome).toBe('OPEN');
    expect(current.fillStatus).toBe('FILLED');
    expect(current.orderStage).toBe('ORDER_FILLED');
    expect(current.fillRateRatio).toBe(1.0);
    expect(current.remainingFillRatio).toBe(0);
    expect(current.estimatedCostR).toBeCloseTo(fullUnitCostR, 3);

    // Bar 3 hits TP2 -> full 1.0x reward (0.5*2 + 0.5*4 = 3.0R)
    const tp2Bar: Candle = {
      time: t0 + 2700,
      open: 90300,
      high: 94200,
      low: 90250,
      close: 94150,
      volume: 200,
      isClosed: true,
    };
    current = gradeSRSignalAgainstBar(current, tp2Bar, 'candle_replay').record;
    expect(current.outcome).toBe('TP2_HIT');
    expect(current.realizedR).toBe(3.0);
    expect(current.estimatedCostR).toBeCloseTo(fullUnitCostR, 3);
    expect(current.netRealizedR).toBe(Number((3.0 - fullUnitCostR).toFixed(2)));
  });

  it('10. Partial-Fill Remainder Expires -> SL, TP2, and costs strictly scale by actual 0.5x filled size', () => {
    const setup = createMockSetup({
      entryPrice: 90100,
      limitFillPrice: 90100,
      stopLoss: 89100, // risk 1000
      tp1: 92100, // r1 = 2.0
      tp2: 94100, // r2 = 4.0
    });
    const base = buildSRSignalRecordFromSetup(setup, 'candle_replay', { orderExpiryBars: 3 });
    const fullUnitCostR = base.estimatedCostR!;
    const halfCostR = Number((fullUnitCostR * 0.5).toFixed(3));

    const grazeBar: Candle = {
      time: t0 + 900,
      open: 90300,
      high: 90450,
      low: 90100,
      close: 90350,
      volume: 100,
      isClosed: true,
    };

    // Case 10A: Bars 2 & 3 stay above limit -> remainder expires cleanly, Bar 4 hits TP2 on 0.5x size
    let winPartial = gradeSRSignalAgainstBar(base, grazeBar, 'candle_replay').record;
    for (let k = 2; k <= 3; k++) {
      winPartial = gradeSRSignalAgainstBar(
        winPartial,
        { time: t0 + k * 900, open: 90400, high: 91000, low: 90300, close: 90900, volume: 100, isClosed: true },
        'candle_replay'
      ).record;
    }
    expect(winPartial.fillStatus).toBe('PARTIALLY_FILLED');
    expect(winPartial.fillRateRatio).toBe(0.5);
    expect(winPartial.remainingFillRatio).toBe(0);

    winPartial = gradeSRSignalAgainstBar(
      winPartial,
      { time: t0 + 4 * 900, open: 91000, high: 94300, low: 90900, close: 94200, volume: 150, isClosed: true },
      'candle_replay'
    ).record;
    expect(winPartial.outcome).toBe('TP2_HIT');
    expect(winPartial.realizedR).toBe(1.5); // 0.5 * (0.5*2 + 0.5*4)
    expect(winPartial.estimatedCostR).toBe(halfCostR);
    expect(winPartial.netRealizedR).toBe(Number((1.5 - halfCostR).toFixed(2)));

    // Case 10B: Bars 2 & 3 expire remainder, Bar 4 hits SL on 0.5x size -> -0.50R gross, 0.5x cost
    let lossPartial = gradeSRSignalAgainstBar(base, grazeBar, 'candle_replay').record;
    for (let k = 2; k <= 3; k++) {
      lossPartial = gradeSRSignalAgainstBar(
        lossPartial,
        { time: t0 + k * 900, open: 90400, high: 90800, low: 90300, close: 90400, volume: 100, isClosed: true },
        'candle_replay'
      ).record;
    }
    expect(lossPartial.remainingFillRatio).toBe(0);
    lossPartial = gradeSRSignalAgainstBar(
      lossPartial,
      { time: t0 + 4 * 900, open: 90200, high: 90250, low: 89000, close: 89050, volume: 200, isClosed: true },
      'candle_replay'
    ).record;
    expect(lossPartial.outcome).toBe('SL_HIT');
    expect(lossPartial.fillStatus).toBe('PARTIALLY_FILLED');
    expect(lossPartial.realizedR).toBe(-0.5);
    expect(lossPartial.estimatedCostR).toBe(halfCostR);
    expect(lossPartial.netRealizedR).toBe(Number((-0.5 - halfCostR).toFixed(2)));
  });

  it('11. 72-Bar TP1-Runner Timeout Accounting: realizedR includes secured TP1 + runner MTM and stays >= netRealizedR', () => {
    const setup = createMockSetup({
      entryPrice: 90000,
      limitFillPrice: 90000,
      entryZone: { lower: 89900, upper: 90100 },
      stopLoss: 89000, // risk = 1000
      tp1: 92000, // r1 = 2.0
      tp2: 94000, // r2 = 4.0
    });
    let current = buildSRSignalRecordFromSetup(setup, 'candle_replay');

    // Bar 1 fills at 90000
    current = gradeSRSignalAgainstBar(
      current,
      { time: t0 + 900, open: 90100, high: 90200, low: 89800, close: 90150, volume: 100, isClosed: true },
      'candle_replay'
    ).record;
    // Bar 2 reaches TP1 (92000) without touching TP2 (94000)
    current = gradeSRSignalAgainstBar(
      current,
      { time: t0 + 1800, open: 90200, high: 92100, low: 90150, close: 91900, volume: 150, isClosed: true },
      'candle_replay'
    ).record;
    expect(current.outcome).toBe('TP1_HIT');

    // Bars 3..72 hold above BE (90000) and below TP2 (94000), closing at 91500 (+1.5R runner) on bar 72
    for (let k = 3; k <= 72; k++) {
      current = gradeSRSignalAgainstBar(
        current,
        {
          time: t0 + k * 900,
          open: 91400,
          high: 91900,
          low: 90500,
          close: k === 72 ? 91500 : 91450,
          volume: 100,
          isClosed: true,
        },
        'candle_replay'
      ).record;
    }

    // Gross R = 0.5*2.0 (secured TP1) + 0.5*1.5 (runner MTM) = 1.75R
    expect(current.outcome).toBe('BE_AFTER_TP1');
    expect(current.exitPrice).toBe(91500);
    expect(current.realizedR).toBe(1.75);
    expect(current.netRealizedR).toBeLessThan(current.realizedR!);
    expect(current.netRealizedR).toBe(Number((1.75 - (current.estimatedCostR ?? 0)).toFixed(2)));
  });

  it('12. Execution Chronology: fill candle never simultaneously credits TP1 or TP2', () => {
    const setup = createMockSetup({
      entryPrice: 90000,
      limitFillPrice: 90000,
      stopLoss: 89000,
      tp1: 92000,
      tp2: 94000,
    });
    const record = buildSRSignalRecordFromSetup(setup, 'candle_replay');

    // Huge candle whose low fills limit 90000 and high also spikes above TP2 94000 (above SL)
    const wildBar: Candle = {
      time: t0 + 900,
      open: 90100,
      high: 94500,
      low: 89800,
      close: 91000,
      volume: 500,
      isClosed: true,
    };
    const step = gradeSRSignalAgainstBar(record, wildBar, 'candle_replay');
    expect(step.record.outcome).toBe('OPEN');
    expect(step.record.tp1Hit).toBe(false);
    expect(step.record.realizedR).toBeNull();
  });

  it('13. Live Ledger & Stats Separation: live_candle starts PENDING_FILL and unfilled orders are excluded from cost/MFE/MAE averages', () => {
    const setupA = createMockSetup({
      dedupeKey: 'BTCUSDT:15m:z1:BUY:RETEST_CONFIRMED:100',
      entryPrice: 90000,
      limitFillPrice: 90000,
      stopLoss: 89000,
      tp1: 92000,
      tp2: 94000,
    });
    const setupB = createMockSetup({
      dedupeKey: 'BTCUSDT:15m:z2:BUY:RETEST_CONFIRMED:200',
      entryPrice: 80000,
      limitFillPrice: 80000,
      stopLoss: 79900, // tighter stop -> high unit cost if filled, but will be MISSED
      tp1: 80200,
      tp2: 80400,
      retestTime: (t0 + 1800) * 1000,
    });

    const liveRec = buildSRSignalRecordFromSetup(setupA, 'live_candle');
    expect(liveRec.outcome).toBe('PENDING_FILL');
    expect(liveRec.fillStatus).toBe('PENDING');

    const filledA = gradeSRSignalAgainstCandles(
      liveRec,
      [
        { time: t0 + 900, open: 90100, high: 90200, low: 89800, close: 90150, volume: 100, isClosed: true },
        { time: t0 + 1800, open: 90150, high: 94200, low: 90100, close: 94100, volume: 200, isClosed: true },
      ],
      'live_candle'
    ).record;

    const missedB = gradeSRSignalAgainstCandles(
      buildSRSignalRecordFromSetup(setupB, 'live_candle', { orderExpiryBars: 2 }),
      [
        { time: t0 + 2700, open: 80500, high: 80600, low: 80400, close: 80550, volume: 100, isClosed: true },
        { time: t0 + 3600, open: 80550, high: 80700, low: 80450, close: 80650, volume: 100, isClosed: true },
      ],
      'live_candle'
    ).record;
    expect(missedB.outcome).toBe('MISSED');

    const stats = computeSRAccuracyStats([filledA, missedB]);
    expect(stats.ordersPlaced).toBe(2);
    expect(stats.ordersFilled).toBe(1);
    expect(stats.ordersMissed).toBe(1);
    expect(stats.resolvedSignals).toBe(1);
    expect(stats.avgEstimatedCostR).toBe(filledA.estimatedCostR);
    expect(stats.avgMfeR).toBe(filledA.maxFavorableR);
    expect(stats.avgMaeR).toBe(filledA.maxAdverseR);
  });

  it('14. Live vs Backtest Parity: evaluateBreakoutRetestSystem evaluates without error with ActiveZoneBreakoutEvent.isOverextendedBreakout', async () => {
    const { evaluateBreakoutRetestSystem } = await import('../analysis/breakout-retest/index.ts');
    const { DEFAULT_SMART_ALERT_CONFIG } = await import('../shared/constants/index.ts');

    const candles: Candle[] = Array.from({ length: 40 }, (_, idx) => {
      const base = idx < 22 ? 99 : idx === 22 ? 102 : idx === 24 ? 100.8 : 101.2 + idx * 0.1;
      return {
        time: t0 + idx * 900,
        open: base - 0.2,
        high: idx === 22 ? 103.5 : base + 0.5,
        low: idx === 24 ? 99.9 : base - 0.4,
        close: base,
        volume: idx === 22 ? 2500 : 1000,
        isClosed: true,
      };
    });

    const result = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: candles[candles.length - 1].close,
      zones: [
        {
          id: 'zone:res:test',
          symbol: 'BTCUSDT',
          timeframe: '15m',
          kind: 'resistance',
          originalKind: 'resistance',
          isFlip: false,
          flipDirection: null,
          flippedAtTime: null,
          label: 'Test Resistance',
          upper: 100.4,
          lower: 99.8,
          midpoint: 100.1,
          proximal: 99.8,
          distal: 100.4,
          invalidationPrice: 99.0,
          strengthScore: 85,
          tier: 'S',
          freshness: 'Fresh',
          avgReactionAtr: 1.5,
          holdRatePercent: 80,
          lastReactionType: 'Pin Rejection',
          volumeBacked: true,
          mtfCount: 2,
          timeframes: ['15m'],
          confluenceSources: ['LTF Swing'],
          touches: 3,
          rejections: 2,
          breakouts: 0,
          sweeps: 0,
          touchTimes: [candles[0].time, candles[5].time, candles[10].time],
          rejectionTimes: [candles[5].time, candles[10].time],
          breakoutTimes: [],
          sweepTimes: [],
          firstDetection: candles[0].time,
          confirmationTime: candles[10].time,
          invalidationTime: null,
          lastTest: candles[10].time,
          distancePercent: 1.0,
          distanceAtr: 1.0,
          status: 'Broken',
        },
      ],
      trendlines: [],
      config: DEFAULT_SMART_ALERT_CONFIG,
      nowMs: candles[candles.length - 1].time * 1000,
    });

    expect(Array.isArray(result.historicalSignals)).toBe(true);
    expect(Array.isArray(result.rejectedSetups)).toBe(true);
  });
});
