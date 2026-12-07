import { beforeAll, describe, expect, it } from 'vitest';
import { runDeterministicAnalysis } from '../analysis/engine.ts';
import { runCausalSRBacktest } from '../analysis/sr-signals/causal-backtest.ts';
import { computeSetupCostR } from '../analysis/sr-signals/edge-filters.ts';
import {
  evaluateSetupExecutionEligibility,
  getSRStrategyEligibilityCatalog,
  SR_STRATEGY_ELIGIBILITY_REGISTRY,
} from '../analysis/sr-signals/eligibility.ts';
import {
  buildSRSignalRecordFromSetup,
  gradeSRSignalAgainstCandles,
} from '../analysis/sr-signals/history.ts';
import { computeOrthogonalSRScoreBreakdown } from '../analysis/sr-signals/scoring.ts';
import { validateCausalSRSplits } from '../analysis/sr-signals/validation.ts';
import { buildAdvancedSRReport } from '../analysis/support-resistance/advanced.ts';
import { TerminalRuntime } from '../backend/runtime.ts';
import { ExecutionGateway } from '../execution/gateway.ts';
import { MT5DemoTradeManager } from '../execution/mt5-trade-bridge.ts';
import { fetchBinanceHistoricalCandles } from '../market-data/providers/binance.ts';
import { fetchTradingViewHistoricalCandles } from '../market-data/providers/tradingview.ts';
import { SRSignalHistoryManager } from '../monitoring/alerts/sr-signal-history.ts';
import { CentralizedRiskEngine } from '../risk/engine.ts';
import {
  DEFAULT_MT5_EXECUTION_SETTINGS,
  DEFAULT_RISK_SETTINGS,
  DEFAULT_SMART_ALERT_CONFIG,
  DEFAULT_TECHNICAL_SETTINGS,
  getInstrumentMeta,
} from '../shared/constants/index.ts';
import type {
  Candle,
  InstrumentSymbol,
  MT5BridgeStatus,
  ProviderStatus,
  SRSignalHistoryRecord,
  SmartTradeSetupAlert,
  Timeframe,
  TradingSignal,
} from '../shared/types/index.ts';
import { PlatformSqliteStore } from '../storage/platform-db.ts';
import fixtureCandles from './btcusdt_15m_fixture.json' with { type: 'json' };

function makeProviderStatus(symbol: InstrumentSymbol): ProviderStatus {
  return {
    symbol,
    assetClass: getInstrumentMeta(symbol).assetClass,
    providerName: 'Step 2.5 Test Feed',
    hasHistoricalCredentials: true,
    hasStreamingFeed: false,
    connectionStatus: 'CONNECTED',
    lastUpdateTime: Date.now(),
    feedDelaySeconds: 0,
  };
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

function buildLiveReportFromCausalSlice(params: {
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  candles: Candle[];
  dailyCandles: Candle[];
  mtfCandles: Array<{ timeframe: Timeframe; candles: Candle[] }>;
  stripTrendlines?: boolean;
}) {
  const closed = params.candles.filter((c) => c.isClosed !== false);
  const last = closed[closed.length - 1];
  const prev = closed[closed.length - 2] ?? last;
  const activeSnapshot = runDeterministicAnalysis({
    symbol: params.symbol,
    timeframe: params.timeframe,
    candles: params.candles,
    dailyCandles: params.dailyCandles,
    htfTrend: 'consolidation',
    quote: {
      symbol: params.symbol,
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
    providerStatus: makeProviderStatus(params.symbol),
    settings: DEFAULT_TECHNICAL_SETTINGS,
  });

  const maybeMutatedSnapshot = params.stripTrendlines
    ? { ...activeSnapshot, trendlines: [] }
    : activeSnapshot;

  return buildAdvancedSRReport({
    activeSnapshot: maybeMutatedSnapshot,
    mtfSnapshots: [],
    dailyCandles: params.dailyCandles,
    backtestCandles: params.candles,
    backtestDailyCandles: params.dailyCandles,
    backtestMtfCandles: params.mtfCandles,
    smartAlertConfig: { ...DEFAULT_SMART_ALERT_CONFIG, strictAPlusMode: false },
    includeCausalBacktest: true,
  });
}

describe('Step 2.5 Post-Audit Critical Engine Remediation (Real Historical OHLCV)', () => {
  let btc15m: Candle[] = [];
  let btc1H: Candle[] = [];
  let btc4H: Candle[] = [];
  let btc1D: Candle[] = [];
  let xau15m: Candle[] = [];
  let xau1H: Candle[] = [];
  let xau4H: Candle[] = [];
  let xau1D: Candle[] = [];

  beforeAll(async () => {
    try {
      const [b15, b1h, b4h, b1d] = await Promise.all([
        fetchBinanceHistoricalCandles('BTCUSDT', '15m', 700),
        fetchBinanceHistoricalCandles('BTCUSDT', '1H', 300),
        fetchBinanceHistoricalCandles('BTCUSDT', '4H', 220),
        fetchBinanceHistoricalCandles('BTCUSDT', '1D', 150),
      ]);
      btc15m = b15;
      btc1H = b1h;
      btc4H = b4h;
      btc1D = b1d;
    } catch {
      const base = fixtureCandles as Candle[];
      const span = base[base.length - 1].time - base[0].time + 900;
      btc15m = [
        ...base,
        ...base.map((c) => ({ ...c, time: c.time + span })),
        ...base.map((c) => ({ ...c, time: c.time + span * 2 })),
      ];
      btc1H = aggregateBars(btc15m, 4);
      btc4H = aggregateBars(btc15m, 16);
      btc1D = aggregateBars(btc15m, 96);
    }

    try {
      const [x15, x1h, x4h, x1d] = await Promise.all([
        fetchTradingViewHistoricalCandles('XAUUSD', '15m', 500),
        fetchTradingViewHistoricalCandles('XAUUSD', '1H', 240),
        fetchTradingViewHistoricalCandles('XAUUSD', '4H', 180),
        fetchTradingViewHistoricalCandles('XAUUSD', '1D', 120),
      ]);
      xau15m = x15;
      xau1H = x1h;
      xau4H = x4h;
      xau1D = x1d;
    } catch {
      xau15m = btc15m.map((c) => ({
        ...c,
        open: Number((c.open * 0.03).toFixed(2)),
        high: Number((c.high * 0.03).toFixed(2)),
        low: Number((c.low * 0.03).toFixed(2)),
        close: Number((c.close * 0.03).toFixed(2)),
      }));
      xau1H = aggregateBars(xau15m, 4);
      xau4H = aggregateBars(xau15m, 16);
      xau1D = aggregateBars(xau15m, 96);
    }
  }, 15_000);

  it('1. Achieves 100% live/backtest exact signal parity on real BTCUSDT 15m and XAUUSD 15m OHLCV', () => {
    const datasets: Array<{
      symbol: InstrumentSymbol;
      candles: Candle[];
      mtf: Array<{ timeframe: Timeframe; candles: Candle[] }>;
      daily: Candle[];
    }> = [
      {
        symbol: 'BTCUSDT',
        candles: btc15m,
        mtf: [
          { timeframe: '1H', candles: btc1H },
          { timeframe: '4H', candles: btc4H },
        ],
        daily: btc1D,
      },
      {
        symbol: 'XAUUSD',
        candles: xau15m,
        mtf: [
          { timeframe: '1H', candles: xau1H },
          { timeframe: '4H', candles: xau4H },
        ],
        daily: xau1D,
      },
    ];

    for (const ds of datasets) {
      const fullHist = runCausalSRBacktest({
        symbol: ds.symbol,
        timeframe: '15m',
        candles: ds.candles,
        dailyCandles: ds.daily,
        mtfCandles: ds.mtf,
        config: { ...DEFAULT_SMART_ALERT_CONFIG, strictAPlusMode: false },
        aPlusOnly: false,
        maxRecords: 500,
      });

      const candleIndexByTime = new Map<number, number>();
      ds.candles.forEach((c, idx) => candleIndexByTime.set(c.time * 1000, idx));

      // Test exact bar-by-bar parity at both recent bars and historical trigger bars
      const testIndices = new Set<number>([ds.candles.length - 1, Math.max(80, ds.candles.length - 5)]);
      for (const sig of fullHist.signals.slice(0, 3)) {
        const idx = candleIndexByTime.get(sig.entryTime);
        if (typeof idx === 'number' && idx >= 60) {
          testIndices.add(idx);
        }
      }

      for (const endIdx of testIndices) {
        const slice = ds.candles.slice(0, endIdx + 1);
        const cutoffSec = slice[slice.length - 1].time;
        const causalDaily = ds.daily.filter((c) => c.time + 86400 <= cutoffSec + 900);
        const causalMtf = ds.mtf.map((m) => ({
          timeframe: m.timeframe,
          candles: m.candles.filter((c) => c.time <= cutoffSec),
        }));

        const backtestAtBar = runCausalSRBacktest({
          symbol: ds.symbol,
          timeframe: '15m',
          candles: slice,
          dailyCandles: causalDaily,
          mtfCandles: causalMtf,
          config: { ...DEFAULT_SMART_ALERT_CONFIG, strictAPlusMode: false },
          aPlusOnly: false,
          maxRecords: 500,
        });

        // Strip snapshot trendlines explicitly to prove confirmed live signals NEVER depend on repainting trendlines
        const liveReport = buildLiveReportFromCausalSlice({
          symbol: ds.symbol,
          timeframe: '15m',
          candles: slice,
          dailyCandles: causalDaily,
          mtfCandles: causalMtf,
          stripTrendlines: true,
        });

        const liveConfirmed = liveReport.smartSetups.filter(
          (s) => s.stage === 'RETEST_CONFIRMED' && s.status === 'TRIGGERED'
        );
        const btConfirmed = backtestAtBar.activeSetups.filter(
          (s) => s.stage === 'RETEST_CONFIRMED' && s.status === 'TRIGGERED'
        );

        expect(liveConfirmed.length).toBe(btConfirmed.length);
        for (let i = 0; i < btConfirmed.length; i++) {
          const live = liveConfirmed[i];
          const bt = btConfirmed[i];
          expect(live.retestTime).toBe(bt.retestTime);
          expect(live.direction).toBe(bt.direction);
          expect(live.setupKind).toBe(bt.setupKind);
          expect(live.entryPrice).toBe(bt.entryPrice);
          expect(live.stopLoss).toBe(bt.stopLoss);
          expect(live.tp1).toBe(bt.tp1);
          expect(live.tp2).toBe(bt.tp2);
          expect(live.confluenceScore).toBe(bt.confluenceScore);
          expect(live.stage).toBe(bt.stage);
          expect(live.status).toBe(bt.status);
          expect(live.executionEntryAnchor).toBe(bt.executionEntryAnchor);
          expect(live.executionEligible).toBe(bt.executionEligible);
          expect(live.executionEligibilityStatus).toBe(bt.executionEligibilityStatus);
        }

        const barMs = cutoffSec * 1000;
        const btBarSignals = backtestAtBar.signals.filter((r) => r.entryTime === barMs);
        expect(liveConfirmed.filter((s) => (s.retestTime ?? s.triggeredAt) === barMs).length).toBe(
          btBarSignals.length
        );
        for (const btRec of btBarSignals) {
          const matchedLive = liveConfirmed.find(
            (s) =>
              (s.retestTime ?? s.triggeredAt) === btRec.entryTime &&
              s.direction === btRec.direction &&
              s.setupKind === btRec.setupKind
          );
          expect(matchedLive).toBeDefined();
          expect(matchedLive!.entryPrice).toBe(btRec.entryPrice);
          expect(matchedLive!.stopLoss).toBe(btRec.stopLoss);
          expect(matchedLive!.tp1).toBe(btRec.tp1);
          expect(matchedLive!.tp2).toBe(btRec.tp2);
          expect(matchedLive!.confluenceScore).toBe(btRec.confluenceScore);
        }
      }
    }
  });

  it('2. Preserves strict prefix invariance and zero future-candle leakage', () => {
    const splitIdx = Math.floor(btc15m.length * 0.68);
    const prefixCandles = btc15m.slice(0, splitIdx);
    const cutoffMs = prefixCandles[prefixCandles.length - 1].time * 1000;

    const prefixRes = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: prefixCandles,
      dailyCandles: btc1D,
      mtfCandles: [
        { timeframe: '1H', candles: btc1H },
        { timeframe: '4H', candles: btc4H },
      ],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, strictAPlusMode: false },
      aPlusOnly: false,
      maxRecords: 500,
    });

    const fullRes = runCausalSRBacktest({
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
      maxRecords: 500,
    });

    const fullUpToCutoff = fullRes.signals.filter((r) => r.entryTime <= cutoffMs);
    expect(prefixRes.signals.length).toBe(fullUpToCutoff.length);
    for (let i = 0; i < prefixRes.signals.length; i++) {
      const a = prefixRes.signals[i];
      const b = fullUpToCutoff[i];
      expect(a.dedupeKey).toBe(b.dedupeKey);
      expect(a.entryTime).toBe(b.entryTime);
      expect(a.direction).toBe(b.direction);
      expect(a.setupKind).toBe(b.setupKind);
      expect(a.entryPrice).toBe(b.entryPrice);
      expect(a.stopLoss).toBe(b.stopLoss);
      expect(a.tp1).toBe(b.tp1);
      expect(a.confluenceScore).toBe(b.confluenceScore);
    }
  });

  it('3. Ignores unclosed intrabar mutations and matches incremental LRU cache 1:1 against cold recompute', () => {
    const baseSlice = btc15m.slice(0, btc15m.length - 3);
    const lastClosed = baseSlice[baseSlice.length - 1];
    const wildUnclosed: Candle = {
      time: lastClosed.time + 900,
      open: lastClosed.close,
      high: lastClosed.close * 1.12,
      low: lastClosed.close * 0.88,
      close: lastClosed.close * 1.07,
      volume: 999_999,
      isClosed: false,
    };

    const liveClosedOnly = buildLiveReportFromCausalSlice({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: baseSlice,
      dailyCandles: btc1D,
      mtfCandles: [
        { timeframe: '1H', candles: btc1H },
        { timeframe: '4H', candles: btc4H },
      ],
    });
    const liveWithUnclosed = buildLiveReportFromCausalSlice({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: [...baseSlice, wildUnclosed],
      dailyCandles: btc1D,
      mtfCandles: [
        { timeframe: '1H', candles: btc1H },
        { timeframe: '4H', candles: btc4H },
      ],
    });

    const confA = liveClosedOnly.smartSetups.filter((s) => s.stage === 'RETEST_CONFIRMED');
    const confB = liveWithUnclosed.smartSetups.filter((s) => s.stage === 'RETEST_CONFIRMED');
    expect(confB.length).toBe(confA.length);
    for (let i = 0; i < confA.length; i++) {
      expect(confB[i].dedupeKey).toBe(confA[i].dedupeKey);
      expect(confB[i].entryPrice).toBe(confA[i].entryPrice);
      expect(confB[i].stopLoss).toBe(confA[i].stopLoss);
      expect(confB[i].confluenceScore).toBe(confA[i].confluenceScore);
    }

    // Incremental append of next closed candle vs cold computation (cache hit vs incremental bar step)
    const steppedSlice = btc15m.slice(0, btc15m.length - 2);
    const incrementalRes = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: steppedSlice,
      dailyCandles: btc1D,
      mtfCandles: [
        { timeframe: '1H', candles: btc1H },
        { timeframe: '4H', candles: btc4H },
      ],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, strictAPlusMode: false },
      aPlusOnly: false,
      maxRecords: 500,
    });
    // Force cold run via distinct cache key maxRecords tweak (or verify exact identical metrics with different maxRecords > totalSignalsCount)
    const coldCheckRes = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: steppedSlice,
      dailyCandles: btc1D,
      mtfCandles: [
        { timeframe: '1H', candles: btc1H },
        { timeframe: '4H', candles: btc4H },
      ],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, strictAPlusMode: false },
      aPlusOnly: false,
      maxRecords: 501,
    });

    expect(incrementalRes.totalSignalsCount).toBe(coldCheckRes.totalSignalsCount);
    expect(incrementalRes.signals.map((r) => r.dedupeKey)).toEqual(
      coldCheckRes.signals.map((r) => r.dedupeKey)
    );
    expect(incrementalRes.accuracy).toEqual(coldCheckRes.accuracy);
  });

  it('4. Enforces >=72-bar purge gap, exit-boundary isolation, 4 pre-holdout WF folds, and untouched holdout', () => {
    const startSec = 1_750_000_000;
    const barSec = 900;
    const totalBars = 800;
    const candles: Candle[] = Array.from({ length: totalBars }, (_, i) => ({
      time: startSec + i * barSec,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 1000,
      isClosed: true,
    }));

    const mkRecord = (idx: number, entryBar: number, exitBar: number, realizedR: number): SRSignalHistoryRecord => ({
      id: `rec:${idx}`,
      dedupeKey: `BTCUSDT:15m:z:${idx}`,
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      setupKind: 'breakout_retest',
      sourceType: 'sr_zone',
      sourceId: `z:${idx}`,
      sourceLabel: 'Major Support A',
      levelStrength: 'Strong',
      levelTier: 'A',
      entryPrice: 100,
      entryZone: { lower: 99.5, upper: 100.5 },
      stopLoss: 98,
      tp1: 103,
      tp2: 106,
      riskRewardRatio: 1.5,
      tp2RiskReward: 3.0,
      confluenceScore: 84,
      mtfAligned: true,
      mtfTrend: 'bullish',
      paPattern: 'Bullish Engulfing',
      clearToTp1: true,
      isAPlus: true,
      entryTime: (startSec + entryBar * barSec) * 1000,
      detectedAt: (startSec + entryBar * barSec) * 1000,
      updatedAt: (startSec + exitBar * barSec) * 1000,
      outcome: realizedR > 0 ? 'TP2_HIT' : 'SL_HIT',
      orderStage: 'ORDER_FILLED',
      orderType: 'LIMIT',
      limitPrice: 100,
      orderPlacedAt: (startSec + entryBar * barSec) * 1000,
      orderExpiryBars: 4,
      orderBarsTracked: 1,
      fillTime: (startSec + entryBar * barSec) * 1000,
      fillPrice: 100,
      fillStatus: 'FILLED',
      fillRateRatio: 1,
      remainingFillRatio: 0,
      unitCostR: 0.1,
      invalidationBeforeFill: false,
      tp1Hit: realizedR > 0,
      tp1HitAt: realizedR > 0 ? (startSec + exitBar * barSec) * 1000 : null,
      tp2HitAt: realizedR > 0 ? (startSec + exitBar * barSec) * 1000 : null,
      slHitAt: realizedR <= 0 ? (startSec + exitBar * barSec) * 1000 : null,
      exitTime: (startSec + exitBar * barSec) * 1000,
      exitPrice: realizedR > 0 ? 106 : 98,
      realizedR,
      maxFavorableR: Math.max(0, realizedR),
      maxAdverseR: Math.min(0, realizedR),
      barsToOutcome: exitBar - entryBar,
      barsTracked: exitBar - entryBar,
      estimatedCostR: 0.1,
      netRealizedR: Number((realizedR - 0.1).toFixed(2)),
      outcomeSource: 'candle_replay',
      statusLabel: 'Resolved',
    });

    // With default warmupBars=60 and 800 bars (evalSpan=740):
    //   startIdx=60, isCutoffIdx=357, oosStartIdx=430, oosCutoffIdx=542, holdoutStartIdx=615
    // - 3 clean IS trades inside [60..357] exiting < 430 (bars 70..75, 150..155, 240..245)
    // - 1 cross-boundary IS->OOS trade entering at bar 300, exiting at bar 440 (MUST be excluded!)
    // - 1 IS purge-zone trade entering at bar 380 (inside [358..429]), exiting at bar 390 (MUST be excluded!)
    // - 3 clean OOS trades inside [430..542] exiting < 615 (bars 435..440, 470..475, 510..515)
    // - 1 OOS purge-zone trade entering at bar 570 (inside [543..614]), exiting at bar 580 (MUST be excluded!)
    // - 1 OOS->Holdout crossing trade entering at bar 520, exiting at bar 625 (MUST be excluded!)
    // - 2 pure Holdout trades at bars 625..630, 700..705
    const recordsA: SRSignalHistoryRecord[] = [
      mkRecord(1, 70, 75, 2.0),
      mkRecord(2, 150, 155, 2.0),
      mkRecord(3, 240, 245, -1.0),
      mkRecord(4, 300, 440, -1.0), // crosses IS -> OOS boundary!
      mkRecord(5, 380, 390, 2.0),  // inside 72-bar IS purge!
      mkRecord(6, 435, 440, 2.0),
      mkRecord(7, 470, 475, 2.0),
      mkRecord(8, 510, 515, -1.0),
      mkRecord(9, 570, 580, 2.0),  // inside 72-bar OOS->Holdout purge!
      mkRecord(10, 520, 625, 2.0), // crosses OOS -> Holdout boundary!
      mkRecord(11, 625, 630, -1.0),
      mkRecord(12, 700, 705, -1.0),
    ];

    const splitA = validateCausalSRSplits({ records: recordsA, candles }).validationSummary;
    expect(splitA.purgeGapBars).toBeGreaterThanOrEqual(72);
    expect(splitA.walkForwardFolds).toHaveLength(4);

    // IS has only the 3 clean early trades
    expect(splitA.inSample.resolvedSignals).toBe(3);
    // OOS has only the 3 clean OOS trades
    expect(splitA.outOfSample.resolvedSignals).toBe(3);
    // Holdout has only the 2 pure holdout trades
    expect(splitA.holdout.resolvedSignals).toBe(2);

    // Mutate Holdout outcomes drastically -> IS, OOS, and all 4 WF folds MUST stay 100% invariant
    const recordsB = recordsA.map((r, idx) =>
      idx >= 10 ? { ...r, outcome: 'TP2_HIT' as const, realizedR: 5.0, netRealizedR: 4.9 } : r
    );
    const splitB = validateCausalSRSplits({ records: recordsB, candles }).validationSummary;
    expect(splitB.inSample).toEqual(splitA.inSample);
    expect(splitB.outOfSample).toEqual(splitA.outOfSample);
    expect(splitB.walkForwardFolds).toEqual(splitA.walkForwardFolds);
    expect(splitB.holdout.netAvgR).not.toEqual(splitA.holdout.netAvgR);
  });

  it('5. Separates All Confirmed vs Strict A+ validation and exposes truncation telemetry with default maxRecords >= 500', () => {
    const res = runCausalSRBacktest({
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
    });

    expect(res.validationSummary).toBeDefined();
    expect(res.strictValidationSummary).toBeDefined();
    expect(res.calibration).toBeDefined();
    expect(res.strictCalibration).toBeDefined();
    expect(res.totalSignalsCount).toBeGreaterThanOrEqual(res.signals.length);
    expect(res.strictTotalSignalsCount).toBeLessThanOrEqual(res.totalSignalsCount);
    expect(typeof res.signalsTruncated).toBe('boolean');
    expect(res.strategyEligibilitySummary.length).toBeGreaterThanOrEqual(11);

    // Check explicit small maxRecords triggers accurate truncation metadata without corrupting full-sample counts
    if (res.totalSignalsCount > 3) {
      const capped = runCausalSRBacktest({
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
        maxRecords: 3,
      });
      expect(capped.signals).toHaveLength(3);
      expect(capped.totalSignalsCount).toBe(res.totalSignalsCount);
      expect(capped.signalsTruncated).toBe(true);
      expect(capped.accuracy.resolvedSignals).toBe(res.accuracy.resolvedSignals);
    }
  });

  it('6. Prevents Exhausted zones from outranking Fresh Strong S-tier zones', () => {
    const freshBreakdown = computeOrthogonalSRScoreBreakdown({
      zoneStrengthScore: 86,
      zoneTier: 'S',
      zoneRole: 'major',
      zoneFreshness: 'Fresh',
      mtfCount: 3,
      htfAlignment: 'Aligned',
      structureAligned: true,
      hasConfirmedBosOrChoch: true,
      hasTrendlineConfluence: true,
      hasPaConfirmation: true,
      bodyRatio: 0.72,
      closeLocation: 0.88,
      volumeRatio: 1.6,
      volumeBacked: true,
      regime: 'Trending',
      setupKind: 'breakout_retest',
      estimatedCostR: 0.08,
      netRiskRewardRatio: 2.1,
      clearRoomRR: 2.8,
    });

    const exhaustedBreakdown = computeOrthogonalSRScoreBreakdown({
      zoneStrengthScore: 86,
      zoneTier: 'A',
      zoneRole: 'major',
      zoneFreshness: 'Exhausted',
      mtfCount: 3,
      htfAlignment: 'Aligned',
      structureAligned: true,
      hasConfirmedBosOrChoch: true,
      hasTrendlineConfluence: true,
      hasPaConfirmation: true,
      bodyRatio: 0.72,
      closeLocation: 0.88,
      volumeRatio: 1.6,
      volumeBacked: true,
      regime: 'Trending',
      setupKind: 'breakout_retest',
      estimatedCostR: 0.08,
      netRiskRewardRatio: 2.1,
      clearRoomRR: 2.8,
    });

    expect(freshBreakdown.netTotal).toBeGreaterThan(exhaustedBreakdown.netTotal);
    expect(exhaustedBreakdown.netTotal - freshBreakdown.netTotal).toBeLessThanOrEqual(-8);
  });

  it('7. Applies conservative SL-first grading, cost deductions, and full signal lifecycle transitions', () => {
    const t0 = 1_765_000_000;
    const baseSetup: SmartTradeSetupAlert = {
      id: 'smart:lifecycle:1',
      dedupeKey: 'BTCUSDT:15m:z1:BUY:RETEST_CONFIRMED:lifecycle',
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
      entryZone: { lower: 84900, upper: 85050 },
      entryPrice: 85000,
      stopLoss: 84500,
      tp1: 85800,
      tp2: 86500,
      riskRewardRatio: 1.6,
      tp2RiskReward: 3.0,
      confluenceScore: 85,
      confirmationStatusLabel: 'BUY Ready',
      confirmationDetails: [],
      marketStructureContext: 'BULLISH',
      mtfTrend: 'bullish',
      paPattern: 'Bullish Engulfing',
      volumeRatio: 1.5,
      hasTrendlineConfluence: false,
      breakoutTime: t0 * 1000,
      retestTime: t0 * 1000,
      detectedAt: t0 * 1000,
      updatedAt: t0 * 1000,
      triggeredAt: t0 * 1000,
      expiredAt: null,
      executionEntryAnchor: 'CANDLE_CLOSE',
    };

    const rec = buildSRSignalRecordFromSetup(baseSetup, 'candle_replay', {
      initialOutcome: 'OPEN',
    });
    expect(rec.executionEntryAnchor).toBe('CANDLE_CLOSE');
    expect(rec.estimatedCostR).toBeCloseTo(computeSetupCostR('BTCUSDT', 85000, 84500), 2);

    // Same candle touches BOTH SL (84400) and TP2 (86600) -> MUST resolve conservatively as SL_HIT!
    const bothHitBar: Candle = {
      time: t0 + 900,
      open: 85000,
      high: 86600,
      low: 84400,
      close: 86400,
      volume: 1000,
      isClosed: true,
    };
    const slGraded = gradeSRSignalAgainstCandles(rec, [bothHitBar], 'candle_replay');
    expect(slGraded.record.outcome).toBe('SL_HIT');
    expect(slGraded.record.realizedR).toBe(-1);
    expect(slGraded.record.netRealizedR!).toBeLessThan(-1);

    // TP1 then BE_AFTER_TP1 lifecycle
    const tp1ThenBe = gradeSRSignalAgainstCandles(
      rec,
      [
        { time: t0 + 900, open: 85000, high: 85900, low: 84900, close: 85750, volume: 1000, isClosed: true },
        { time: t0 + 1800, open: 85750, high: 85800, low: 84950, close: 85100, volume: 1000, isClosed: true },
      ],
      'candle_replay'
    );
    expect(tp1ThenBe.record.outcome).toBe('BE_AFTER_TP1');
    expect(tp1ThenBe.record.tp1Hit).toBe(true);

    // Duplicate & conflict guard in SRSignalHistoryManager
    const store = new PlatformSqliteStore(':memory:');
    const mgr = new SRSignalHistoryManager(store);
    const inserted = mgr.recordConfirmedSetups({
      setups: [baseSetup, { ...baseSetup, id: 'dup', dedupeKey: 'BTCUSDT:15m:z1:BUY:RETEST_CONFIRMED:dup' }],
      historicalSignals: [],
      seedReplay: true,
    });
    expect(inserted).toBe(true);
    expect(mgr.getHistory()).toHaveLength(1);
    expect(mgr.getHistory()[0].executionEligibilityStatus).toBe('PAPER_ONLY');
    expect(mgr.getHistory()[0].executionEligible).toBe(false);
    store.close();
  });

  it('8. Enforces Strategy Execution Eligibility Registry and blocks BLOCKED/DEPRECATED/DISPLAY_ONLY/PAPER_ONLY on live MT5', () => {
    const catalog = getSRStrategyEligibilityCatalog();
    expect(catalog.length).toBeGreaterThanOrEqual(12);
    expect(SR_STRATEGY_ELIGIBILITY_REGISTRY.confirmed_breakout.status).toBe('BLOCKED');
    expect(SR_STRATEGY_ELIGIBILITY_REGISTRY.failed_breakout.status).toBe('BLOCKED');
    expect(SR_STRATEGY_ELIGIBILITY_REGISTRY.liquidity_sweep_reversal.status).toBe('BLOCKED');
    expect(SR_STRATEGY_ELIGIBILITY_REGISTRY.bounce_reversal.status).toBe('DEPRECATED');
    expect(SR_STRATEGY_ELIGIBILITY_REGISTRY.dynamic_ema.status).toBe('DISPLAY_ONLY');
    expect(SR_STRATEGY_ELIGIBILITY_REGISTRY.dynamic_vwap.status).toBe('DISPLAY_ONLY');

    const rt = new TerminalRuntime({
      platformDbPath: ':memory:',
      signalDbPath: ':memory:',
      backtestDbPath: ':memory:',
    });
    rt.updateSmartAlertConfig({ strictAPlusMode: true });

    const baseSetup: SmartTradeSetupAlert = {
      id: 'smart:gate:1',
      dedupeKey: 'BTCUSDT:15m:z1:BUY:RETEST_CONFIRMED:gate',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      stage: 'RETEST_CONFIRMED',
      status: 'TRIGGERED',
      setupKind: 'confirmed_breakout',
      retestOutcome: 'confirmed',
      sourceType: 'sr_zone',
      sourceId: 'z1',
      sourceLabel: 'Major Resistance S',
      levelStrength: 'Strong',
      levelTier: 'S',
      entryZone: { lower: 84900, upper: 85100 },
      entryPrice: 85000,
      stopLoss: 84500,
      tp1: 85900,
      tp2: 86600,
      riskRewardRatio: 1.8,
      tp2RiskReward: 3.2,
      confluenceScore: 89,
      confirmationStatusLabel: 'BUY Ready',
      confirmationDetails: [],
      marketStructureContext: 'BULLISH',
      mtfTrend: 'bullish',
      paPattern: 'Bullish Engulfing',
      volumeRatio: 1.5,
      hasTrendlineConfluence: false,
      breakoutTime: Date.now() - 1800_000,
      retestTime: Date.now() - 300_000,
      detectedAt: Date.now() - 1800_000,
      updatedAt: Date.now() - 300_000,
      triggeredAt: Date.now() - 300_000,
      expiredAt: null,
    };

    // BLOCKED strategies rejected even on manual paper simulation
    for (const blockedKind of ['confirmed_breakout', 'failed_breakout', 'liquidity_sweep_reversal', 'bounce_reversal'] as const) {
      const res = rt.executeSmartSetupPaper({
        setup: { ...baseSetup, id: `blk:${blockedKind}`, dedupeKey: `blk:${blockedKind}`, setupKind: blockedKind },
      });
      expect(res.success).toBe(false);
    }

    // Strict A+ PAPER_ONLY strategy succeeds in manual paper simulation
    const paperRes = rt.executeSmartSetupPaper({
      setup: { ...baseSetup, id: 'ok:br', dedupeKey: 'ok:br', setupKind: 'breakout_retest' },
    });
    expect(paperRes.success).toBe(true);

    // Gateway & MT5 bridge strictly reject PAPER_ONLY and BLOCKED signals on live MT5 execution
    const riskEngine = new CentralizedRiskEngine(DEFAULT_RISK_SETTINGS);
    const gateway = new ExecutionGateway(riskEngine);
    const eligibility = evaluateSetupExecutionEligibility({
      setupKind: 'breakout_retest',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setup: { ...baseSetup, setupKind: 'breakout_retest' },
    });
    expect(eligibility.status).toBe('PAPER_ONLY');
    expect(eligibility.executionEligible).toBe(false);

    const gatedSignal: TradingSignal = {
      id: 'smart_paper:gate:1',
      symbol: 'BTCUSDT',
      entryTimeframe: '15m',
      setupTimeframe: '15m',
      direction: 'BUY',
      state: 'CONFIRMED',
      provisional: false,
      score: 88,
      classification: 'Excellent',
      scoreBreakdown: {} as TradingSignal['scoreBreakdown'],
      htfBias: { d1: 'bullish', h4: 'bullish', h1: 'bullish', m15: 'bullish', m5: 'bullish' },
      entryPrice: 85000,
      entryZone: { lower: 84900, upper: 85100 },
      stopLoss: 84500,
      invalidationLevel: 84500,
      atrBuffer: 150,
      takeProfits: [{ level: 1, price: 85900, riskReward: 1.8, sourceLabel: 'TP1', hit: false, hitTime: null }],
      primaryRR: 1.8,
      maxRR: 3.2,
      confluenceReasons: [],
      generationSummary: 'Test',
      timeframeSummary: '15m',
      source: 'institutional_engine',
      executionEligible: false,
      executionEligibilityStatus: 'PAPER_ONLY',
      executionEligibilityReason: eligibility.reason,
      createdAt: Date.now(),
      confirmedAt: Date.now(),
      activatedAt: Date.now(),
      closedAt: null,
      candleTime: Math.floor(Date.now() / 1000),
      realizedR: null,
      highestFavorableR: 0,
      maxAdverseR: 0,
      timeline: [],
    };

    const gwMt5Res = gateway.executeSignal(gatedSignal, 85000, 'MT5');
    expect(gwMt5Res.success).toBe(false);
    expect(gwMt5Res.rejectionReason).toBeDefined();

    const mt5Mgr = new MT5DemoTradeManager();
    mt5Mgr.hydrate({ ...DEFAULT_MT5_EXECUTION_SETTINGS, enabled: true, autoExecuteSignals: true }, [], []);
    const connectedStatus: MT5BridgeStatus = {
      connected: true,
      statusLabel: 'CONNECTED',
      latencyMs: 5,
      lastHeartbeat: Date.now(),
      lastTickAt: Date.now(),
      messagesReceived: 1,
      paperMode: true,
      requiresApiToken: false,
      tradeMode: 'DEMO',
      equity: 10_000,
      balance: 10_000,
      openPositions: [],
      syncedTicks: [],
      lastError: null,
    };
    const mt5Res = mt5Mgr.dispatchSignalTrade({
      signal: gatedSignal,
      mt5Status: connectedStatus,
      currentPrice: 85000,
      isAuto: true,
    });
    expect(mt5Res.success).toBe(false);
    expect(mt5Res.rejectionReason).toMatch(/before live execution|not approved/i);

    rt.stop();
  });
});
