import { SR_STRATEGY_ELIGIBILITY_REGISTRY } from './eligibility.ts';
import type {
  Candle,
  InstrumentSymbol,
  MarketRegimeType,
  SRAccuracyBreakdownRow,
  SRCalibrationSummary,
  SRSessionBucket,
  SRSignalHistoryRecord,
  SRSignalSetupKind,
  SRSplitMetricsSummary,
  SRSplitValidationReport,
  SRZoneTier,
  Timeframe,
} from '../../shared/types/index.ts';
import {
  computeExpectancy95CI,
  computeWilson95CI,
  getRecordGrossR,
  getRecordNetR,
  isResolvedSignalOutcome,
  isStrictAPlusSRRecord,
} from './history.ts';
import { computeSetupCostR } from './edge-filters.ts';
import { classifyTradingSessionBucket } from './scoring.ts';

function round2(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function round4(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(4)) : 1;
}

/**
 * Normal CDF approximation (Abramowitz & Stegun 7.1.26) for two-sided expectancy p-values.
 */
function normalCdf(z: number): number {
  const absZ = Math.abs(z);
  const t = 1 / (1 + 0.2316419 * absZ);
  const d = 0.3989422804014327 * Math.exp((-absZ * absZ) / 2);
  const poly =
    t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const tail = d * poly;
  return z >= 0 ? 1 - tail : tail;
}

/**
 * Computes two-sided p-value testing H0: E[netR] = 0 across resolved signals.
 */
export function computeExpectancyPValue(netRs: number[]): number | null {
  if (netRs.length < 5) return null;
  const n = netRs.length;
  const mean = netRs.reduce((s, v) => s + v, 0) / n;
  const variance = netRs.reduce((s, v) => s + (v - mean) * (v - mean), 0) / (n - 1);
  if (!(variance > 1e-10)) return mean === 0 ? 1 : 0.0001;
  const tStat = mean / Math.sqrt(variance / n);
  // Small-sample conservative penalty for n < 30
  const effectiveZ = n < 30 ? tStat * Math.sqrt((n - 1) / (n + 1.5)) : tStat;
  const twoSided = 2 * (1 - normalCdf(Math.abs(effectiveZ)));
  return round4(Math.max(0, Math.min(1, twoSided)));
}

/**
 * Benjamini-Hochberg false discovery rate adjustment across tested strategy/signal families.
 */
export function computeBenjaminiHochbergQValues(
  pValues: Array<number | null>
): Array<number | null> {
  const indexed = pValues
    .map((p, idx) => ({ p, idx }))
    .filter((item): item is { p: number; idx: number } => item.p !== null && Number.isFinite(item.p));

  const out: Array<number | null> = new Array(pValues.length).fill(null);
  const m = indexed.length;
  if (m === 0) return out;

  indexed.sort((a, b) => a.p - b.p);
  const qTemp = new Array<number>(m);
  let minSoFar = 1;
  for (let i = m - 1; i >= 0; i--) {
    const rank = i + 1;
    const rawQ = (indexed[i].p * m) / rank;
    minSoFar = Math.min(minSoFar, rawQ);
    qTemp[i] = round4(Math.min(1, Math.max(0, minSoFar)));
  }

  for (let i = 0; i < m; i++) {
    out[indexed[i].idx] = qTemp[i];
  }
  return out;
}

export function attachFdrToBreakdownRows(
  rows: SRAccuracyBreakdownRow[],
  recordsByGroup: Map<string, SRSignalHistoryRecord[]>
): SRAccuracyBreakdownRow[] {
  const pVals = rows.map((row) => {
    const group = recordsByGroup.get(row.key) ?? [];
    const resolvedNetRs = group
      .filter((r) => isResolvedSignalOutcome(r.outcome))
      .map(getRecordNetR);
    return computeExpectancyPValue(resolvedNetRs);
  });
  const qVals = computeBenjaminiHochbergQValues(pVals);
  return rows.map((row, idx) => ({
    ...row,
    pValue: pVals[idx],
    fdrQValue: qVals[idx],
  }));
}

function summarizeSplit(
  splitName: SRSplitMetricsSummary['splitName'],
  records: SRSignalHistoryRecord[],
  purgeGapBars: number
): SRSplitMetricsSummary {
  const ordered = [...records].sort((a, b) => a.entryTime - b.entryTime);
  const resolved = ordered.filter((r) => isResolvedSignalOutcome(r.outcome));
  const wins = resolved.filter(
    (r) =>
      r.outcome === 'TP2_HIT' ||
      r.outcome === 'BE_AFTER_TP1' ||
      (r.outcome === 'EXPIRED' && getRecordNetR(r) > 0)
  ).length;
  const netRs = resolved.map(getRecordNetR);
  const grossRs = resolved.map(getRecordGrossR);

  const netWinR = netRs.filter((v) => v > 0).reduce((s, v) => s + v, 0);
  const netLossR = Math.abs(netRs.filter((v) => v < 0).reduce((s, v) => s + v, 0));

  let cumR = 0;
  let peakR = 0;
  let maxDd = 0;
  for (const r of netRs) {
    cumR += r;
    if (cumR > peakR) peakR = cumR;
    maxDd = Math.max(maxDd, peakR - cumR);
  }

  const ordersPlaced = ordered.length;
  const ordersFilled = ordered.filter(
    (r) =>
      r.fillStatus === 'FILLED' ||
      r.fillStatus === 'PARTIALLY_FILLED' ||
      r.outcome === 'OPEN' ||
      isResolvedSignalOutcome(r.outcome)
  ).length;
  const missedTrades = ordered.filter((r) => r.outcome === 'MISSED' || r.fillStatus === 'MISSED').length;
  const fillRate = ordersPlaced > 0 ? round2((ordersFilled / ordersPlaced) * 100) : 0;

  return {
    splitName,
    startTime: ordered.length > 0 ? ordered[0].entryTime : null,
    endTime: ordered.length > 0 ? ordered[ordered.length - 1].entryTime : null,
    purgeGapBars,
    totalSignals: ordered.length,
    resolvedSignals: resolved.length,
    ordersPlaced,
    ordersFilled,
    fillRate,
    missedTrades,
    winRate: resolved.length > 0 ? round2((wins / resolved.length) * 100) : 0,
    netAvgR: netRs.length > 0 ? round2(netRs.reduce((s, v) => s + v, 0) / netRs.length) : 0,
    grossAvgR: grossRs.length > 0 ? round2(grossRs.reduce((s, v) => s + v, 0) / grossRs.length) : 0,
    netProfitFactor:
      resolved.length === 0
        ? null
        : netLossR > 0
          ? round2(netWinR / netLossR)
          : netWinR > 0
            ? round2(netWinR)
            : null,
    maxDrawdownR: round2(maxDd),
    pValue: computeExpectancyPValue(netRs),
    fdrQValue: null,
    passesMinSample: resolved.length >= 30,
  };
}

interface PartitionedFeedBuckets {
  isRecords: SRSignalHistoryRecord[];
  oosRecords: SRSignalHistoryRecord[];
  holdoutRecords: SRSignalHistoryRecord[];
  preHoldoutRecords: SRSignalHistoryRecord[];
  walkForwardBuckets: SRSignalHistoryRecord[][];
}

function partitionFeedRecordsCausally(params: {
  records: SRSignalHistoryRecord[];
  candles: Candle[];
  warmupBars: number;
  effectivePurgeBars: number;
}): PartitionedFeedBuckets {
  const { records, candles, warmupBars, effectivePurgeBars } = params;
  const sorted = [...records].sort((a, b) => a.entryTime - b.entryTime);
  const closedCandles = candles.filter((c) => c.isClosed);

  const inferredBarMs = (() => {
    if (closedCandles.length >= 2) {
      const diffs: number[] = [];
      for (let i = 1; i < Math.min(closedCandles.length, 20); i++) {
        const d = (closedCandles[i].time - closedCandles[i - 1].time) * 1000;
        if (d > 0) diffs.push(d);
      }
      if (diffs.length > 0) {
        diffs.sort((a, b) => a - b);
        return diffs[Math.floor(diffs.length / 2)];
      }
    }
    return 900_000;
  })();

  const getEffectiveExitMs = (r: SRSignalHistoryRecord): number => {
    if (typeof r.exitTime === 'number' && Number.isFinite(r.exitTime)) {
      return r.exitTime;
    }
    if (typeof r.slHitAt === 'number' && Number.isFinite(r.slHitAt)) {
      return r.slHitAt;
    }
    if (typeof r.tp2HitAt === 'number' && Number.isFinite(r.tp2HitAt)) {
      return r.tp2HitAt;
    }
    return r.entryTime + Math.max(effectivePurgeBars, 72) * inferredBarMs;
  };

  let isRecords: SRSignalHistoryRecord[] = [];
  let oosRecords: SRSignalHistoryRecord[] = [];
  let holdoutRecords: SRSignalHistoryRecord[] = [];
  let preHoldoutRecords: SRSignalHistoryRecord[] = [];
  const walkForwardBuckets: SRSignalHistoryRecord[][] = [];

  if (closedCandles.length >= warmupBars + 40) {
    const startIdx = Math.min(warmupBars, closedCandles.length - 1);
    const evalSpan = closedCandles.length - startIdx;
    const oosStartIdx = Math.min(
      closedCandles.length - 1,
      startIdx + Math.floor(evalSpan * 0.5)
    );
    const holdoutStartIdx = Math.min(
      closedCandles.length - 1,
      Math.max(oosStartIdx + 1, startIdx + Math.floor(evalSpan * 0.75))
    );

    const isSpanBars = Math.max(1, oosStartIdx - startIdx);
    const oosSpanBars = Math.max(1, holdoutStartIdx - oosStartIdx);
    const isPurgeIdxGap = Math.min(effectivePurgeBars, Math.max(0, isSpanBars - 1));
    const oosPurgeIdxGap = Math.min(effectivePurgeBars, Math.max(0, oosSpanBars - 1));

    const isCutoffIdx = Math.max(startIdx, oosStartIdx - 1 - isPurgeIdxGap);
    const oosCutoffIdx = Math.max(oosStartIdx, holdoutStartIdx - 1 - oosPurgeIdxGap);

    const startMs = closedCandles[startIdx].time * 1000;
    const isCutoffMs = closedCandles[isCutoffIdx].time * 1000;
    const oosStartMs = closedCandles[oosStartIdx].time * 1000;
    const oosCutoffMs = closedCandles[oosCutoffIdx].time * 1000;
    const holdoutStartMs = closedCandles[holdoutStartIdx].time * 1000;

    isRecords = sorted.filter(
      (r) => r.entryTime >= startMs && r.entryTime <= isCutoffMs && getEffectiveExitMs(r) < oosStartMs
    );
    oosRecords = sorted.filter(
      (r) => r.entryTime >= oosStartMs && r.entryTime <= oosCutoffMs && getEffectiveExitMs(r) < holdoutStartMs
    );
    holdoutRecords = sorted.filter((r) => r.entryTime >= holdoutStartMs);
    preHoldoutRecords = sorted.filter(
      (r) => r.entryTime <= oosCutoffMs && getEffectiveExitMs(r) < holdoutStartMs
    );

    const preLen = Math.max(5, holdoutStartIdx - startIdx);
    for (let f = 0; f < 4; f++) {
      const fStartIdx = startIdx + Math.floor((preLen * (f + 1)) / 5);
      const nextBoundaryIdx =
        f < 3
          ? startIdx + Math.floor((preLen * (f + 2)) / 5)
          : holdoutStartIdx;
      if (nextBoundaryIdx <= fStartIdx + 1) continue;
      const fEndIdx = nextBoundaryIdx - 1;
      const fStartMs = closedCandles[Math.min(closedCandles.length - 1, fStartIdx)].time * 1000;
      const fEndMs = closedCandles[Math.min(closedCandles.length - 1, fEndIdx)].time * 1000;
      const nextBoundaryMs = closedCandles[Math.min(closedCandles.length - 1, nextBoundaryIdx)].time * 1000;
      const foldRecs = sorted.filter(
        (r) =>
          r.entryTime >= fStartMs &&
          r.entryTime <= fEndMs &&
          getEffectiveExitMs(r) < nextBoundaryMs &&
          getEffectiveExitMs(r) < holdoutStartMs
      );
      walkForwardBuckets.push(foldRecs);
    }
  } else {
    const n = sorted.length;
    const isEnd = Math.floor(n * 0.5);
    const oosEnd = Math.floor(n * 0.75);
    const purgeSkip = n >= 24 ? 1 : 0;
    const oosStartTimeBoundary = sorted[isEnd]?.entryTime ?? Infinity;
    const holdoutStartTimeBoundary = sorted[oosEnd]?.entryTime ?? Infinity;

    isRecords = sorted
      .slice(0, Math.max(0, isEnd - purgeSkip))
      .filter((r) => getEffectiveExitMs(r) < oosStartTimeBoundary);
    oosRecords = sorted
      .slice(isEnd, Math.max(isEnd, oosEnd - purgeSkip))
      .filter((r) => getEffectiveExitMs(r) < holdoutStartTimeBoundary);
    holdoutRecords = sorted.slice(oosEnd);
    preHoldoutRecords = sorted
      .slice(0, Math.max(0, oosEnd - purgeSkip))
      .filter((r) => getEffectiveExitMs(r) < holdoutStartTimeBoundary);

    if (preHoldoutRecords.length >= 4) {
      const foldSize = Math.max(1, Math.floor(preHoldoutRecords.length / 4));
      for (let f = 0; f < 4; f++) {
        const startPos = f * foldSize;
        if (startPos >= preHoldoutRecords.length) break;
        const slice =
          f === 3
            ? preHoldoutRecords.slice(startPos)
            : preHoldoutRecords.slice(startPos, (f + 1) * foldSize);
        walkForwardBuckets.push(slice);
      }
    }
  }

  return {
    isRecords,
    oosRecords,
    holdoutRecords,
    preHoldoutRecords,
    walkForwardBuckets,
  };
}

function finalizeSplitValidationReport(params: {
  buckets: PartitionedFeedBuckets;
  effectivePurgeBars: number;
  minOosTradesRequired: number;
}): SRSplitValidationReport {
  const { buckets, effectivePurgeBars, minOosTradesRequired } = params;
  const inSample = summarizeSplit('in_sample', buckets.isRecords, effectivePurgeBars);
  const outOfSample = summarizeSplit('out_of_sample', buckets.oosRecords, effectivePurgeBars);
  const holdout = summarizeSplit('holdout', buckets.holdoutRecords, effectivePurgeBars);
  const walkForwardFolds = buckets.walkForwardBuckets.map((foldRecs) =>
    summarizeSplit('walk_forward', foldRecs, effectivePurgeBars)
  );

  // BH-FDR multiple-testing check across distinct setupKind families on pre-holdout OOS/all-pre records
  const familyPool = buckets.oosRecords.length >= 12 ? buckets.oosRecords : buckets.preHoldoutRecords;
  const familyBuckets = new Map<string, number[]>();
  for (const r of familyPool) {
    if (!isResolvedSignalOutcome(r.outcome)) continue;
    const list = familyBuckets.get(r.setupKind) ?? [];
    list.push(getRecordNetR(r));
    familyBuckets.set(r.setupKind, list);
  }
  const familyEntries = Array.from(familyBuckets.entries());
  const familyPValues = familyEntries.map(([, vals]) => computeExpectancyPValue(vals));
  const familyQValues = computeBenjaminiHochbergQValues(familyPValues);
  const fdrSignificantFamilies = familyQValues.filter(
    (q, idx) => q !== null && q <= 0.1 && (familyBuckets.get(familyEntries[idx][0])?.length ?? 0) >= 15
  ).length;

  let overfitWarning: string | null = null;
  if (outOfSample.resolvedSignals < minOosTradesRequired) {
    overfitWarning = `Provisional sample: ${outOfSample.resolvedSignals}/${minOosTradesRequired} resolved OOS signals — statistical confidence incomplete.`;
  } else if (inSample.netAvgR > 0.2 && outOfSample.netAvgR <= 0) {
    overfitWarning = `Potential IS/OOS degradation: IS net ${inSample.netAvgR >= 0 ? '+' : ''}${inSample.netAvgR.toFixed(2)}R vs OOS ${outOfSample.netAvgR.toFixed(2)}R.`;
  }

  return {
    minOosTradesRequired,
    purgeGapBars: effectivePurgeBars,
    holdoutIsolated: true,
    inSample,
    outOfSample,
    walkForwardFolds,
    holdout,
    fdrSignificantFamilies,
    totalFamiliesTested: familyEntries.length,
    overfitWarning,
  };
}

/**
 * Purged chronological In-Sample (50%), Out-of-Sample (25%), Walk-Forward (4 rolling pre-holdout OOS folds),
 * and strictly locked Final Holdout (newest 25%) validation with exit-boundary purging and
 * Benjamini-Hochberg FDR multiple-testing control.
 */
export function validateCausalSRSplits(params: {
  records: SRSignalHistoryRecord[];
  candles?: Candle[];
  warmupBars?: number;
  purgeGapBars?: number;
  minOosTradesRequired?: number;
}): {
  validationSummary: SRSplitValidationReport;
  preHoldoutRecords: SRSignalHistoryRecord[];
} {
  const {
    records,
    candles = [],
    warmupBars = 70,
    purgeGapBars = 72,
    minOosTradesRequired = 30,
  } = params;

  const effectivePurgeBars = Math.max(0, Math.round(purgeGapBars));
  const buckets = partitionFeedRecordsCausally({
    records,
    candles,
    warmupBars,
    effectivePurgeBars,
  });

  return {
    preHoldoutRecords: buckets.preHoldoutRecords,
    validationSummary: finalizeSplitValidationReport({
      buckets,
      effectivePurgeBars,
      minOosTradesRequired,
    }),
  };
}

export interface MultiFeedValidationFeedInput {
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  records: SRSignalHistoryRecord[];
  candles: Candle[];
  warmupBars?: number;
}

export type StrategyHonestClassification =
  | 'VALIDATED'
  | 'RESEARCH ONLY'
  | 'INCONCLUSIVE'
  | 'INSUFFICIENT DATA'
  | 'DISABLED';

export interface MultiFeedValidationMetricsBlock {
  totalSignals: number;
  executedTrades: number;
  resolvedTrades: number;
  unresolvedTrades: number;
  buyCount: number;
  sellCount: number;
  resolvedBuys: number;
  resolvedSells: number;
  wins: number;
  losses: number;
  winRate: number;
  winRateCI: [number, number];
  grossProfitFactor: number;
  netProfitFactor: number;
  grossExpectancyR: number;
  netExpectancyR: number;
  netExpectancyCI: [number, number];
  avgWinR: number;
  avgLossR: number;
  maxDrawdownR: number;
  maxConsecutiveLosses: number;
  avgHoldingBars: number;
  costAsPctOfGrossProfit: number;
  stressTests: {
    base: { netExpectancyR: number; netProfitFactor: number };
    cost15x: { netExpectancyR: number; netProfitFactor: number };
    cost20x: { netExpectancyR: number; netProfitFactor: number };
  };
}

export interface MultiFeedStrategyReportEntry {
  strategy: SRSignalSetupKind;
  classification: StrategyHonestClassification;
  classificationReason: string;
  passesMinOosSample: boolean;
  fdrQValue: number | null;
  pValue: number | null;
  allConfirmed: {
    total: MultiFeedValidationMetricsBlock;
    buy: MultiFeedValidationMetricsBlock;
    sell: MultiFeedValidationMetricsBlock;
    splits: SRSplitValidationReport;
  };
  strictAPlus: {
    total: MultiFeedValidationMetricsBlock;
    buy: MultiFeedValidationMetricsBlock;
    sell: MultiFeedValidationMetricsBlock;
    splits: SRSplitValidationReport;
  };
}

export interface MultiFeedCausalValidationReport {
  totalFeeds: number;
  purgeGapBars: number;
  minOosTradesRequired: number;
  holdoutIsolated: true;
  overallAll: MultiFeedValidationMetricsBlock;
  overallStrict: MultiFeedValidationMetricsBlock;
  overallAllSplits: SRSplitValidationReport;
  overallStrictSplits: SRSplitValidationReport;
  directionalSummary: {
    allConfirmed: {
      buy: MultiFeedValidationMetricsBlock;
      sell: MultiFeedValidationMetricsBlock;
    };
    strictAPlus: {
      buy: MultiFeedValidationMetricsBlock;
      sell: MultiFeedValidationMetricsBlock;
    };
  };
  regimeSummary: Array<{
    regime: MarketRegimeType;
    all: MultiFeedValidationMetricsBlock;
    strict: MultiFeedValidationMetricsBlock;
  }>;
  sessionSummary: Array<{
    session: SRSessionBucket;
    all: MultiFeedValidationMetricsBlock;
    strict: MultiFeedValidationMetricsBlock;
  }>;
  strategyBreakdownTable: MultiFeedStrategyReportEntry[];
  fullPairResults: Array<{
    symbol: InstrumentSymbol;
    timeframe: Timeframe;
    allConfirmed: {
      metrics: MultiFeedValidationMetricsBlock;
      splits: SRSplitValidationReport;
    };
    strictAPlus: {
      metrics: MultiFeedValidationMetricsBlock;
      splits: SRSplitValidationReport;
    };
  }>;
}

export const ALL_SR_VALIDATION_STRATEGIES: SRSignalSetupKind[] = [
  'breakout_retest',
  'confirmed_breakout',
  'failed_breakout',
  'liquidity_sweep_reversal',
  'zone_flip',
  'trendline_retest',
  'support_rejection_buy',
  'resistance_rejection_sell',
  'range_rejection',
  'trend_continuation',
  'bounce_reversal',
];

function computeValidationMetricsBlock(records: SRSignalHistoryRecord[]): MultiFeedValidationMetricsBlock {
  const ordered = [...records].sort((a, b) => a.entryTime - b.entryTime);
  const executed = ordered.filter(
    (r) =>
      r.fillStatus === 'FILLED' ||
      r.fillStatus === 'PARTIALLY_FILLED' ||
      r.outcome === 'OPEN' ||
      r.outcome === 'TP1_HIT' ||
      isResolvedSignalOutcome(r.outcome)
  );
  const resolved = executed.filter((r) => isResolvedSignalOutcome(r.outcome));
  const unresolvedTrades = ordered.filter(
    (r) => r.outcome === 'OPEN' || r.outcome === 'TP1_HIT' || r.outcome === 'PENDING_FILL'
  ).length;

  const buys = ordered.filter((r) => r.direction === 'BUY');
  const sells = ordered.filter((r) => r.direction === 'SELL');
  const resolvedBuys = resolved.filter((r) => r.direction === 'BUY');
  const resolvedSells = resolved.filter((r) => r.direction === 'SELL');

  const wins = resolved.filter(
    (r) =>
      r.outcome === 'TP2_HIT' ||
      r.outcome === 'BE_AFTER_TP1' ||
      (r.outcome === 'EXPIRED' && getRecordNetR(r) > 0)
  ).length;
  const losses = resolved.filter(
    (r) =>
      r.outcome === 'SL_HIT' ||
      (r.outcome === 'EXPIRED' && getRecordNetR(r) < 0)
  ).length;

  const grossRs = resolved.map(getRecordGrossR);
  const computeStressedNetR = (r: SRSignalHistoryRecord, mult: number): number => {
    const gross = getRecordGrossR(r);
    const baseCost =
      typeof r.estimatedCostR === 'number' && Number.isFinite(r.estimatedCostR)
        ? r.estimatedCostR
        : computeSetupCostR(r.symbol, r.entryPrice, r.stopLoss);
    return round2(gross - baseCost * mult);
  };

  const netRs = resolved.map(getRecordNetR);
  const netRs15x = resolved.map((r) => computeStressedNetR(r, 1.5));
  const netRs20x = resolved.map((r) => computeStressedNetR(r, 2.0));

  const calcPf = (vals: number[]): number => {
    if (vals.length === 0) return 0;
    const w = vals.filter((v) => v > 0).reduce((s, v) => s + v, 0);
    const l = Math.abs(vals.filter((v) => v < 0).reduce((s, v) => s + v, 0));
    if (l === 0) return w > 0 ? 99 : 0;
    return round2(w / l);
  };

  const grossWinSum = grossRs.filter((v) => v > 0).reduce((s, v) => s + v, 0);
  const totalCostSum = resolved.reduce((s, r) => {
    const c =
      typeof r.estimatedCostR === 'number' && Number.isFinite(r.estimatedCostR)
        ? r.estimatedCostR
        : computeSetupCostR(r.symbol, r.entryPrice, r.stopLoss);
    return s + c;
  }, 0);

  const netWins = netRs.filter((v) => v > 0);
  const netLosses = netRs.filter((v) => v < 0);

  let cumR = 0;
  let peakR = 0;
  let maxDrawdownR = 0;
  let consecLoss = 0;
  let maxConsecutiveLosses = 0;
  for (const r of netRs) {
    cumR += r;
    if (cumR > peakR) peakR = cumR;
    maxDrawdownR = Math.max(maxDrawdownR, peakR - cumR);
    if (r < 0) {
      consecLoss++;
      maxConsecutiveLosses = Math.max(maxConsecutiveLosses, consecLoss);
    } else if (r > 0) {
      consecLoss = 0;
    }
  }

  const holdingBars = resolved
    .map((r) => r.barsToOutcome)
    .filter((b): b is number => typeof b === 'number' && Number.isFinite(b));

  const winCI = computeWilson95CI(wins, resolved.length);
  const expCI = computeExpectancy95CI(netRs);
  const singleMean = netRs.length === 1 ? round2(netRs[0]) : 0;

  return {
    totalSignals: ordered.length,
    executedTrades: executed.length,
    resolvedTrades: resolved.length,
    unresolvedTrades,
    buyCount: buys.length,
    sellCount: sells.length,
    resolvedBuys: resolvedBuys.length,
    resolvedSells: resolvedSells.length,
    wins,
    losses,
    winRate: resolved.length > 0 ? round2((wins / resolved.length) * 100) : 0,
    winRateCI: winCI ? [winCI.lower, winCI.upper] : [0, 0],
    grossProfitFactor: calcPf(grossRs),
    netProfitFactor: calcPf(netRs),
    grossExpectancyR: grossRs.length > 0 ? round2(grossRs.reduce((s, v) => s + v, 0) / grossRs.length) : 0,
    netExpectancyR: netRs.length > 0 ? round2(netRs.reduce((s, v) => s + v, 0) / netRs.length) : 0,
    netExpectancyCI: expCI ? [expCI.lower, expCI.upper] : [singleMean, singleMean],
    avgWinR: netWins.length > 0 ? round2(netWins.reduce((s, v) => s + v, 0) / netWins.length) : 0,
    avgLossR: netLosses.length > 0 ? round2(Math.abs(netLosses.reduce((s, v) => s + v, 0) / netLosses.length)) : 0,
    maxDrawdownR: round2(maxDrawdownR),
    maxConsecutiveLosses,
    avgHoldingBars:
      holdingBars.length > 0 ? round2(holdingBars.reduce((s, v) => s + v, 0) / holdingBars.length) : 0,
    costAsPctOfGrossProfit: grossWinSum > 0 ? round2((totalCostSum / grossWinSum) * 100) : 0,
    stressTests: {
      base: {
        netExpectancyR: netRs.length > 0 ? round2(netRs.reduce((s, v) => s + v, 0) / netRs.length) : 0,
        netProfitFactor: calcPf(netRs),
      },
      cost15x: {
        netExpectancyR: netRs15x.length > 0 ? round2(netRs15x.reduce((s, v) => s + v, 0) / netRs15x.length) : 0,
        netProfitFactor: calcPf(netRs15x),
      },
      cost20x: {
        netExpectancyR: netRs20x.length > 0 ? round2(netRs20x.reduce((s, v) => s + v, 0) / netRs20x.length) : 0,
        netProfitFactor: calcPf(netRs20x),
      },
    },
  };
}

function classifyHonestStrategyStatus(params: {
  strategy: SRSignalSetupKind;
  allMetrics: MultiFeedValidationMetricsBlock;
  splits: SRSplitValidationReport;
  fdrQValue: number | null;
  minOosTradesRequired: number;
}): { classification: StrategyHonestClassification; reason: string } {
  const { strategy, allMetrics, splits, fdrQValue, minOosTradesRequired } = params;
  const elig = SR_STRATEGY_ELIGIBILITY_REGISTRY[strategy];
  const oosN = splits.outOfSample.resolvedSignals;
  const oosAvgR = splits.outOfSample.netAvgR;
  const holdAvgR = splits.holdout.netAvgR;

  if (elig?.status === 'DEPRECATED' || strategy === 'bounce_reversal') {
    return {
      classification: 'DISABLED',
      reason: 'Deprecated legacy alias suppressed by canonical rejection routing.',
    };
  }

  if (oosN < 10) {
    return {
      classification: 'INSUFFICIENT DATA',
      reason: `Only ${oosN}/${minOosTradesRequired} resolved OOS trades (<10); statistical inference blocked.`,
    };
  }

  if (oosN < minOosTradesRequired) {
    return {
      classification: 'INCONCLUSIVE',
      reason: `Underpowered OOS sample (${oosN}/${minOosTradesRequired} resolved trades, OOS ${oosAvgR >= 0 ? '+' : ''}${oosAvgR.toFixed(2)}R).`,
    };
  }

  if (oosAvgR <= 0 || (splits.holdout.resolvedSignals >= 15 && holdAvgR <= -0.1)) {
    return {
      classification: elig?.status === 'BLOCKED' ? 'DISABLED' : 'RESEARCH ONLY',
      reason: `Negative expectancy at >=${minOosTradesRequired} OOS trades (OOS ${oosAvgR.toFixed(2)}R, Holdout ${holdAvgR.toFixed(2)}R, Net PF ${allMetrics.netProfitFactor}).`,
    };
  }

  if (
    elig?.executionEligible &&
    oosAvgR > 0 &&
    holdAvgR > 0 &&
    allMetrics.stressTests.cost20x.netExpectancyR > 0 &&
    allMetrics.netProfitFactor >= 1.1 &&
    (fdrQValue === null || fdrQValue <= 0.15)
  ) {
    return {
      classification: 'VALIDATED',
      reason: `Passes OOS (${oosN} trades, +${oosAvgR.toFixed(2)}R), Holdout (+${holdAvgR.toFixed(2)}R), and 2x cost stress.`,
    };
  }

  return {
    classification: 'RESEARCH ONLY',
    reason: `Positive OOS (+${oosAvgR.toFixed(2)}R over ${oosN} trades) in ${elig?.status ?? 'PAPER_ONLY'} research status.`,
  };
}

function poolSplitBuckets(
  perFeedPartitions: PartitionedFeedBuckets[],
  predicate?: (r: SRSignalHistoryRecord) => boolean
): PartitionedFeedBuckets {
  const pass = (r: SRSignalHistoryRecord) => (predicate ? predicate(r) : true);
  const walkForwardBuckets: SRSignalHistoryRecord[][] = [[], [], [], []];

  for (const part of perFeedPartitions) {
    for (let f = 0; f < 4; f++) {
      const items = part.walkForwardBuckets[f] ?? [];
      for (const r of items) {
        if (pass(r)) walkForwardBuckets[f].push(r);
      }
    }
  }

  return {
    isRecords: perFeedPartitions.flatMap((p) => p.isRecords.filter(pass)),
    oosRecords: perFeedPartitions.flatMap((p) => p.oosRecords.filter(pass)),
    holdoutRecords: perFeedPartitions.flatMap((p) => p.holdoutRecords.filter(pass)),
    preHoldoutRecords: perFeedPartitions.flatMap((p) => p.preHoldoutRecords.filter(pass)),
    walkForwardBuckets,
  };
}

/**
 * Multi-feed strictly purged chronological validation:
 * Partitions EVERY `(symbol, timeframe)` feed on its OWN timeline (`50% IS` / `>=72b purge` /
 * `25% OOS` / `4 WF folds` / `>=72b purge` / `25% Holdout`) BEFORE pooling across feeds.
 * Eliminates the cross-feed timeline misalignment that previously dumped pooled signals into Holdout.
 */
export function validateMultiFeedCausalSRSplits(params: {
  feeds: MultiFeedValidationFeedInput[];
  purgeGapBars?: number;
  minOosTradesRequired?: number;
}): MultiFeedCausalValidationReport {
  const { feeds, purgeGapBars = 72, minOosTradesRequired = 30 } = params;
  const effectivePurgeBars = Math.max(0, Math.round(purgeGapBars));

  const perFeedData = feeds.map((feed) => {
    const partitions = partitionFeedRecordsCausally({
      records: feed.records,
      candles: feed.candles,
      warmupBars: feed.warmupBars ?? 70,
      effectivePurgeBars,
    });
    const strictFeedRecords = feed.records.filter(isStrictAPlusSRRecord);
    const strictPartitions = partitionFeedRecordsCausally({
      records: strictFeedRecords,
      candles: feed.candles,
      warmupBars: feed.warmupBars ?? 70,
      effectivePurgeBars,
    });
    return { feed, partitions, strictFeedRecords, strictPartitions };
  });

  const allRecords = feeds.flatMap((f) => f.records);
  const strictRecords = allRecords.filter(isStrictAPlusSRRecord);

  const allPartitionsList = perFeedData.map((d) => d.partitions);
  const strictPartitionsList = perFeedData.map((d) => d.strictPartitions);

  const pooledAllBuckets = poolSplitBuckets(allPartitionsList);
  const pooledStrictBuckets = poolSplitBuckets(strictPartitionsList);

  const overallAllSplits = finalizeSplitValidationReport({
    buckets: pooledAllBuckets,
    effectivePurgeBars,
    minOosTradesRequired,
  });
  const overallStrictSplits = finalizeSplitValidationReport({
    buckets: pooledStrictBuckets,
    effectivePurgeBars,
    minOosTradesRequired,
  });

  // Compute BH-FDR across all 11 strategy families on pooled OOS/pre-holdout records
  const strategyRawP = ALL_SR_VALIDATION_STRATEGIES.map((strategy) => {
    const stratOos = pooledAllBuckets.oosRecords.filter((r) => r.setupKind === strategy);
    const stratPool = stratOos.length >= 5 ? stratOos : pooledAllBuckets.preHoldoutRecords.filter((r) => r.setupKind === strategy);
    const netRs = stratPool.filter((r) => isResolvedSignalOutcome(r.outcome)).map(getRecordNetR);
    return computeExpectancyPValue(netRs);
  });
  const strategyQValues = computeBenjaminiHochbergQValues(strategyRawP);

  const strategyBreakdownTable: MultiFeedStrategyReportEntry[] = ALL_SR_VALIDATION_STRATEGIES.map(
    (strategy, idx) => {
      const stratAll = allRecords.filter((r) => r.setupKind === strategy);
      const stratStrict = strictRecords.filter((r) => r.setupKind === strategy);

      const allBuckets = poolSplitBuckets(allPartitionsList, (r) => r.setupKind === strategy);
      const strictBuckets = poolSplitBuckets(strictPartitionsList, (r) => r.setupKind === strategy);

      const allSplits = finalizeSplitValidationReport({
        buckets: allBuckets,
        effectivePurgeBars,
        minOosTradesRequired,
      });
      const strictSplits = finalizeSplitValidationReport({
        buckets: strictBuckets,
        effectivePurgeBars,
        minOosTradesRequired,
      });

      const allTotalMetrics = computeValidationMetricsBlock(stratAll);
      const honesty = classifyHonestStrategyStatus({
        strategy,
        allMetrics: allTotalMetrics,
        splits: allSplits,
        fdrQValue: strategyQValues[idx],
        minOosTradesRequired,
      });

      return {
        strategy,
        classification: honesty.classification,
        classificationReason: honesty.reason,
        passesMinOosSample: allSplits.outOfSample.resolvedSignals >= minOosTradesRequired,
        pValue: strategyRawP[idx],
        fdrQValue: strategyQValues[idx],
        allConfirmed: {
          total: allTotalMetrics,
          buy: computeValidationMetricsBlock(stratAll.filter((r) => r.direction === 'BUY')),
          sell: computeValidationMetricsBlock(stratAll.filter((r) => r.direction === 'SELL')),
          splits: allSplits,
        },
        strictAPlus: {
          total: computeValidationMetricsBlock(stratStrict),
          buy: computeValidationMetricsBlock(stratStrict.filter((r) => r.direction === 'BUY')),
          sell: computeValidationMetricsBlock(stratStrict.filter((r) => r.direction === 'SELL')),
          splits: strictSplits,
        },
      };
    }
  );

  const regimes: MarketRegimeType[] = [
    'Trending',
    'Ranging',
    'Transitional',
    'High Volatility',
    'Low Volatility',
  ];
  const sessions: SRSessionBucket[] = ['London', 'New York', 'Asian', 'Off-Hours'];

  return {
    totalFeeds: feeds.length,
    purgeGapBars: effectivePurgeBars,
    minOosTradesRequired,
    holdoutIsolated: true,
    overallAll: computeValidationMetricsBlock(allRecords),
    overallStrict: computeValidationMetricsBlock(strictRecords),
    overallAllSplits,
    overallStrictSplits,
    directionalSummary: {
      allConfirmed: {
        buy: computeValidationMetricsBlock(allRecords.filter((r) => r.direction === 'BUY')),
        sell: computeValidationMetricsBlock(allRecords.filter((r) => r.direction === 'SELL')),
      },
      strictAPlus: {
        buy: computeValidationMetricsBlock(strictRecords.filter((r) => r.direction === 'BUY')),
        sell: computeValidationMetricsBlock(strictRecords.filter((r) => r.direction === 'SELL')),
      },
    },
    regimeSummary: regimes.map((regime) => ({
      regime,
      all: computeValidationMetricsBlock(allRecords.filter((r) => r.marketRegime === regime)),
      strict: computeValidationMetricsBlock(strictRecords.filter((r) => r.marketRegime === regime)),
    })),
    sessionSummary: sessions.map((session) => ({
      session,
      all: computeValidationMetricsBlock(
        allRecords.filter(
          (r) => (r.sessionName ?? classifyTradingSessionBucket(Math.floor(r.entryTime / 1000))) === session
        )
      ),
      strict: computeValidationMetricsBlock(
        strictRecords.filter(
          (r) => (r.sessionName ?? classifyTradingSessionBucket(Math.floor(r.entryTime / 1000))) === session
        )
      ),
    })),
    strategyBreakdownTable,
    fullPairResults: perFeedData.map(({ feed, partitions, strictFeedRecords, strictPartitions }) => ({
      symbol: feed.symbol,
      timeframe: feed.timeframe,
      allConfirmed: {
        metrics: computeValidationMetricsBlock(feed.records),
        splits: finalizeSplitValidationReport({
          buckets: partitions,
          effectivePurgeBars,
          minOosTradesRequired,
        }),
      },
      strictAPlus: {
        metrics: computeValidationMetricsBlock(strictFeedRecords),
        splits: finalizeSplitValidationReport({
          buckets: strictPartitions,
          effectivePurgeBars,
          minOosTradesRequired,
        }),
      },
    })),
  };
}

/**
 * Computes empirical tier calibration metrics strictly over pre-holdout signals so
 * the final Holdout slice never leaks into calibration or threshold tuning.
 */
export function computeSRCalibrationSummary(
  preHoldoutRecords: SRSignalHistoryRecord[],
  minRequiredSampleSize = 30
): SRCalibrationSummary {
  const resolved = preHoldoutRecords.filter((r) => isResolvedSignalOutcome(r.outcome));
  const tiers: SRZoneTier[] = ['S', 'A', 'B', 'C'];

  const tierCalibration = tiers.map((tier) => {
    const group = resolved.filter((r) => r.levelTier === tier);
    const wins = group.filter(
      (r) =>
        r.outcome === 'TP2_HIT' ||
        r.outcome === 'BE_AFTER_TP1' ||
        (r.outcome === 'EXPIRED' && getRecordNetR(r) > 0)
    ).length;
    const netRs = group.map(getRecordNetR);
    const netAvgR = netRs.length > 0 ? round2(netRs.reduce((s, v) => s + v, 0) / netRs.length) : 0;
    return {
      tier,
      resolvedCount: group.length,
      winRate: group.length > 0 ? round2((wins / group.length) * 100) : 0,
      netAvgR,
      calibrated: group.length >= minRequiredSampleSize && netAvgR > 0,
    };
  });

  return {
    provisional: resolved.length < minRequiredSampleSize,
    resolvedSampleSize: resolved.length,
    minRequiredSampleSize,
    calibrationWindow: 'Pre-Holdout IS + OOS Only (Holdout Isolated)',
    tierCalibration,
  };
}

