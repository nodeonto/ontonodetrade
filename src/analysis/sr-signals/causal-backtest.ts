import { TIMEFRAME_SECONDS, DEFAULT_SMART_ALERT_CONFIG, DEFAULT_TECHNICAL_SETTINGS } from '../../shared/constants/index.ts';
import type {
  AdvancedSRZone,
  BreakoutRetestMarker,
  Candle,
  HTFTrendDirectionContext,
  ImpulseBreachedLevelInfo,
  InstrumentSymbol,
  OverextensionReasonCode,
  OverextensionWatchlistState,
  SRAccuracyStats,
  SRCalibrationSummary,
  SRConfluenceSource,
  SRRejectedSetup,
  SRSignalHistoryRecord,
  SRSignalSetupKind,
  SRSplitValidationReport,
  SRZoneFreshness,
  SRZoneTier,
  SignalDirection,
  SmartAlertConfig,
  SmartAlertTimeframeConfig,
  SmartTradeSetupAlert,
  TechnicalSettings,
  Timeframe,
  Trendline,
  TrendlineSRConfluence,
} from '../../shared/types/index.ts';
import {
  buildSRSignalRecordFromSetup,
  computeSRAccuracyStats,
  gradeSRSignalAgainstCandles,
  isStrictAPlusSRRecord,
  isTerminalRecordOutcome,
} from './history.ts';
import {
  getSRStrategyEligibilityCatalog,
  stampRecordEligibility,
  stampSetupEligibility,
} from './eligibility.ts';
import {
  createCausalTrendlinePair,
  type CausalTrendlineTrackerEntry,
} from '../trendlines/index.ts';
import {
  computeCausalRegimeSeriesSafe,
  computeCausalStructureTrendSeries,
  computeNetRiskReward,
  findUnconsumedCausalStructureBreak,
  isCostRatioAcceptable,
  isLowEfficiencyChopCausal,
  isRegimeCompatibleForSR,
  passesBreakoutVolumeOrPriceExpansion,
  passesRetestVolumeOrPriceConviction,
  precomputeCausalStructureBreaks,
} from './edge-filters.ts';
import {
  classifyHtfAlignment,
  classifyTradingSessionBucket,
  computeOrthogonalSRScoreBreakdown,
  formatSRSetupKindLabel,
  resolveBounceRejectionKind,
} from './scoring.ts';
import {
  attachFdrToBreakdownRows,
  computeSRCalibrationSummary,
  validateCausalSRSplits,
} from './validation.ts';
import {
  classifyOverextensionTrendAlignment,
  groupImpulseBreaches,
  prepareCausalHtfDirectionTracker,
  validateOverextendedSetupIndependent,
  type RawImpulseZoneBreach,
} from './overextension.ts';

export interface CausalSRBacktestInput {
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  candles: Candle[];
  dailyCandles?: Candle[];
  mtfCandles?: Array<{ timeframe: Timeframe; candles: Candle[] }>;
  settings?: TechnicalSettings;
  config?: SmartAlertConfig;
  aPlusOnly?: boolean;
  maxRecords?: number;
  overextensionFilterMode?: 'legacy' | 'trend_aware';
}

export interface CausalOverextensionStats {
  counterTrendRejected: number;
  priceOverextendedRejected: number;
  stopDistanceTooWideRejected: number;
  limitFillRejected: number;
  pullbackWatchesCreated: number;
  groupedImpulseEvents: number;
  duplicateZonesSuppressed: number;
}

export interface CausalSRBacktestResult {
  signals: SRSignalHistoryRecord[];
  strictAPlusSignals: SRSignalHistoryRecord[];
  totalSignalsCount: number;
  strictTotalSignalsCount: number;
  signalsTruncated: boolean;
  activeSetups: SmartTradeSetupAlert[];
  pullbackWatchlist: SmartTradeSetupAlert[];
  markers: BreakoutRetestMarker[];
  rejectedSetups?: SRRejectedSetup[];
  htfTrendContext?: HTFTrendDirectionContext;
  pullbackWatchlistCount?: number;
  overextensionStats?: CausalOverextensionStats;
  accuracy: SRAccuracyStats;
  strictAPlusAccuracy: SRAccuracyStats;
  validationSummary?: SRSplitValidationReport;
  calibration?: SRCalibrationSummary;
  strictValidationSummary?: SRSplitValidationReport;
  strictCalibration?: SRCalibrationSummary;
  strategyEligibilitySummary: ReturnType<typeof getSRStrategyEligibilityCatalog>;
  barsEvaluated: number;
  warmupBars: number;
}

interface RawCausalCandidate {
  price: number;
  upper?: number;
  lower?: number;
  time: number;
  timeframe: Timeframe;
  source: SRConfluenceSource;
  originFamily?: string;
  label: string;
  weight: number;
}

export interface PrecomputedCausalSwing {
  price: number;
  candleTime: number;
  candleIndex: number;
  confirmTime: number;
  confirmIdx: number;
  kind: 'high' | 'low';
  scope: 'external' | 'internal';
}

function roundPrice(value: number, referencePrice: number): number {
  if (!Number.isFinite(value)) return referencePrice;
  const abs = Math.abs(referencePrice);
  const decimals = abs >= 1000 ? 2 : abs >= 10 ? 2 : 4;
  return Number(value.toFixed(decimals));
}

function getCanonicalZoneKey(symbol: InstrumentSymbol, timeframe: Timeframe, midpoint: number): string {
  const safePrice = Math.max(1e-6, Math.abs(midpoint));
  const priceUnit = Math.pow(10, Math.floor(Math.log10(safePrice)) - 3);
  const stableStep = Math.max(1e-5, priceUnit * 5);
  const stableBucket = Math.round(midpoint / stableStep);
  return `${symbol}:${timeframe}:lvl:${stableBucket}`;
}

interface CausalActiveBreakout {
  zoneId: string;
  canonicalKey: string;
  zoneIds: string[];
  canonicalKeys: string[];
  impulseEventId: string;
  breachedLevels: ImpulseBreachedLevelInfo[];
  idx: number;
  direction: SignalDirection;
  boundary: number;
  zoneLower: number;
  zoneUpper: number;
  zoneMidpoint: number;
  volumeRatio: number | null;
  bodyRatio: number;
  paLabel: string;
  extensionDistanceAtr: number;
  isOverextendedBreakout: boolean;
  watchlistState: OverextensionWatchlistState;
  overextensionReason: OverextensionReasonCode;
  htfDirectionContext: HTFTrendDirectionContext;
}

interface CausalLoopSnapshot {
  lastClosedIdx: number;
  closedLen: number;
  closedPrefix: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }>;
  dailySig: string;
  mtfSig: string;
  activeBreakouts: Map<string, CausalActiveBreakout>;
  lastBounceIdxByZone: Map<string, number>;
  zoneDirSlCooldownUntilIdx: Map<string, number>;
  openTradesForCausalCooldown: Array<{ zoneDirKey: string; record: SRSignalHistoryRecord }>;
  cachedZones: AdvancedSRZone[];
  lastZoneRebuildIdx: number;
  lastZoneDayKey: string;
  currentDayOpen: number | null;
  currentDayOpenTime: number | null;
  currentWeekOpen: number | null;
  currentWeekOpenTime: number | null;
  lastWeekStart: number;
  seenSwingPtr: number;
  tlConfirmedHighs: Array<{ index: number; time: number; price: number; confirmIdx: number; confirmTime: number }>;
  tlConfirmedLows: Array<{ index: number; time: number; price: number; confirmIdx: number; confirmTime: number }>;
  seenTlPivotKeys: Set<string>;
  causalTrendlines: CausalTrendlineTrackerEntry[];
  causalTlSwingPtr: number;
  consumedBreakIds: Set<string>;
  emittedCandidates: Array<{ setup: SmartTradeSetupAlert; entryIdx: number; marker: BreakoutRetestMarker }>;
  contextMarkers: BreakoutRetestMarker[];
  rejectedSetups: SRRejectedSetup[];
  overextensionStats: CausalOverextensionStats;
  gradedCache: Map<string, { record: SRSignalHistoryRecord; gradedUpToIdx: number }>;
  allGradedFull: SRSignalHistoryRecord[];
  strictListFull: SRSignalHistoryRecord[];
  fullResultWithoutSlice: Omit<CausalSRBacktestResult, 'signals' | 'strictAPlusSignals' | 'signalsTruncated'>;
}

const MAX_CAUSAL_SESSION_CACHE = 24;
const CAUSAL_SESSION_CACHE = new Map<string, CausalLoopSnapshot>();

function buildCandleFeedSignature(candles: Candle[]): string {
  const closed = candles.filter((c) => c.isClosed);
  if (closed.length === 0) return '0';
  const first = closed[0];
  const last = closed[closed.length - 1];
  const mid = closed[Math.floor(closed.length / 2)];
  return `${closed.length}:${first.time}:${mid.time}:${mid.close}:${last.time}:${last.close}`;
}

function getUtcDayKey(epochSec: number): string {
  return new Date(epochSec * 1000).toISOString().slice(0, 10);
}

function getUtcWeekStartSec(epochSec: number): number {
  const d = new Date(epochSec * 1000);
  const diffToMon = (d.getUTCDay() + 6) % 7;
  return Math.floor(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon) / 1000
  );
}

function getUtcMonthStartSec(epochSec: number): number {
  const d = new Date(epochSec * 1000);
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000);
}

/**
 * Strictly causal swing detector:
 * A swing at index `i` is confirmed at `i + confirmRight` checking ONLY
 * `[i - left .. i - 1]` and `[i + 1 .. i + confirmRight]`, so future bars
 * after `i + confirmRight` can never retroactively alter or erase the swing.
 */
function precomputeCausalSwings(
  candles: Candle[],
  leftExt: number,
  confirmRight: number
): PrecomputedCausalSwing[] {
  const out: PrecomputedCausalSwing[] = [];
  if (candles.length < leftExt + confirmRight + 2) return out;

  const scan = (left: number, right: number, scope: 'external' | 'internal') => {
    for (let i = left; i < candles.length - right; i++) {
      const cand = candles[i];
      let isHigh = true;
      let isLow = true;
      for (let j = i - left; j < i; j++) {
        if (candles[j].high >= cand.high) isHigh = false;
        if (candles[j].low <= cand.low) isLow = false;
        if (!isHigh && !isLow) break;
      }
      if (!isHigh && !isLow) continue;
      for (let j = i + 1; j <= i + right; j++) {
        if (candles[j].high > cand.high) isHigh = false;
        if (candles[j].low < cand.low) isLow = false;
        if (!isHigh && !isLow) break;
      }
      if (!isHigh && !isLow) continue;
      const confirmIdx = i + right;
      const confirmTime = candles[confirmIdx].time;
      if (isHigh) {
        out.push({
          price: cand.high,
          candleTime: cand.time,
          candleIndex: i,
          confirmTime,
          confirmIdx,
          kind: 'high',
          scope,
        });
      }
      if (isLow) {
        out.push({
          price: cand.low,
          candleTime: cand.time,
          candleIndex: i,
          confirmTime,
          confirmIdx,
          kind: 'low',
          scope,
        });
      }
    }
  };

  scan(leftExt, confirmRight, 'external');
  const intLeft = Math.max(2, Math.floor(leftExt / 2));
  if (intLeft < leftExt) {
    scan(intLeft, Math.max(1, Math.min(confirmRight, intLeft)), 'internal');
  }
  return out.sort((a, b) => a.confirmTime - b.confirmTime || a.candleIndex - b.candleIndex);
}

function computeCausalAtrSeries(candles: Candle[], period = 14): number[] {
  const out = new Array<number>(candles.length);
  if (candles.length === 0) return out;
  const trs = new Array<number>(candles.length);
  trs[0] = Math.max(1e-8, candles[0].high - candles[0].low);
  for (let i = 1; i < candles.length; i++) {
    const prevClose = candles[i - 1].close;
    trs[i] = Math.max(
      1e-8,
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - prevClose),
      Math.abs(candles[i].low - prevClose)
    );
  }
  let rollingSum = 0;
  for (let i = 0; i < candles.length; i++) {
    rollingSum += trs[i];
    if (i >= period) {
      rollingSum -= trs[i - period];
    }
    const denom = Math.min(period, i + 1);
    out[i] = Math.max(candles[i].close * 0.0005, rollingSum / denom);
  }
  return out;
}

function getAdaptiveCausalLanes(
  tf: Timeframe,
  customCfg?: SmartAlertTimeframeConfig
): Timeframe[] {
  if (customCfg) {
    const customList = [
      customCfg.setupTf,
      customCfg.htfBias,
      customCfg.htfMajor,
      customCfg.confirmTf,
      customCfg.refineTf,
    ].filter((x): x is Timeframe => Boolean(x));
    if (customList.length >= 2) {
      return Array.from(new Set([tf, ...customList]));
    }
  }
  if (tf === '1m' || tf === '3m' || tf === '5m') return ['1m', '5m', '15m', '1H', '4H'];
  if (tf === '15m' || tf === '30m' || tf === '1H' || tf === '2H') return ['15m', '1H', '4H', '1D'];
  if (tf === '4H' || tf === '6H' || tf === '12H' || tf === '1D') return ['1H', '4H', '1D', '1W'];
  return ['4H', '1D', '1W', '1M'];
}

function laneWeight(tf: Timeframe): number {
  if (tf === '1M') return 3.5;
  if (tf === '1W') return 3;
  if (tf === '1D') return 2.5;
  if (tf === '4H') return 2;
  if (tf === '1H') return 1.25;
  return 0.75;
}

function htfSourceForTf(tf: Timeframe): SRConfluenceSource | null {
  if (tf === '1H') return 'HTF 1H';
  if (tf === '4H') return 'HTF 4H';
  if (tf === '1D') return 'HTF 1D';
  if (tf === '1W') return 'HTF 1W';
  if (tf === '1M') return 'HTF 1M';
  return null;
}

function roundStepForInstrument(
  symbol: InstrumentSymbol,
  price: number,
  timeframe: Timeframe
): number {
  const isScalp = timeframe === '1m' || timeframe === '3m' || timeframe === '5m';
  const isIntraday = timeframe === '15m' || timeframe === '30m' || timeframe === '1H' || timeframe === '2H';
  switch (symbol) {
    case 'XAUUSD':
      if (isScalp) return price > 2000 ? 10 : 5;
      if (isIntraday) return price > 2000 ? 25 : 20;
      return 50;
    case 'XAGUSD':
      if (isScalp) return 0.5;
      if (isIntraday) return 1;
      return 2;
    case 'BTCUSDT':
      if (isScalp) return price > 50000 ? 500 : 250;
      if (isIntraday) return price > 50000 ? 1000 : 500;
      return price > 50000 ? 2500 : 1000;
    case 'ETHUSDT':
      if (isScalp) return price > 2000 ? 25 : 20;
      if (isIntraday) return price > 2000 ? 50 : 25;
      return price > 2000 ? 100 : 50;
    default:
      return Math.max(1, Number((price * (isScalp ? 0.005 : 0.01)).toPrecision(1)));
  }
}

function computeCausalProfileSlice(
  windowCandles: Candle[],
  binCount = 32
): { poc: number; vah: number; val: number; hvnLevels: number[] } {
  if (windowCandles.length === 0) return { poc: 0, vah: 0, val: 0, hvnLevels: [] };
  let minLow = Infinity;
  let maxHigh = -Infinity;
  for (const c of windowCandles) {
    if (c.low < minLow) minLow = c.low;
    if (c.high > maxHigh) maxHigh = c.high;
  }
  if (!Number.isFinite(minLow) || !Number.isFinite(maxHigh) || maxHigh <= minLow) {
    const p = windowCandles[windowCandles.length - 1]?.close ?? 0;
    return { poc: p, vah: p, val: p, hvnLevels: [] };
  }
  const step = (maxHigh - minLow) / binCount;
  const vols = new Float64Array(binCount);
  let totalVol = 0;

  for (const c of windowCandles) {
    const rawVol = c.volume > 0 ? c.volume : Math.max(1, (c.high - c.low) * 100);
    const bodyLow = Math.min(c.open, c.close);
    const bodyHigh = Math.max(c.open, c.close);
    const bStart = Math.max(0, Math.min(binCount - 1, Math.floor((bodyLow - minLow) / step)));
    const bEnd = Math.max(0, Math.min(binCount - 1, Math.floor((bodyHigh - minLow) / step)));
    const wStart = Math.max(0, Math.min(binCount - 1, Math.floor((c.low - minLow) / step)));
    const wEnd = Math.max(0, Math.min(binCount - 1, Math.floor((c.high - minLow) / step)));
    const bodySlice = (rawVol * 0.7) / Math.max(1, bEnd - bStart + 1);
    const wickSlice = (rawVol * 0.3) / Math.max(1, wEnd - wStart + 1);
    for (let b = wStart; b <= wEnd; b++) vols[b] += wickSlice;
    for (let b = bStart; b <= bEnd; b++) vols[b] += bodySlice;
    totalVol += rawVol;
  }

  let pocIdx = 0;
  for (let i = 1; i < binCount; i++) {
    if (vols[i] > vols[pocIdx]) pocIdx = i;
  }
  const targetArea = totalVol * 0.7;
  let area = vols[pocIdx];
  let lo = pocIdx;
  let hi = pocIdx;
  while (area < targetArea && (lo > 0 || hi < binCount - 1)) {
    const pv = lo > 0 ? vols[lo - 1] : -1;
    const nv = hi < binCount - 1 ? vols[hi + 1] : -1;
    if (nv >= pv && hi < binCount - 1) {
      hi++;
      area += vols[hi];
    } else if (lo > 0) {
      lo--;
      area += vols[lo];
    } else {
      break;
    }
  }

  const avgBin = totalVol / binCount;
  const hvnLevels: number[] = [];
  for (let i = 1; i < binCount - 1; i++) {
    if (i === pocIdx) continue;
    if (vols[i] >= avgBin * 1.35 && vols[i] >= vols[i - 1] && vols[i] >= vols[i + 1]) {
      hvnLevels.push(minLow + (i + 0.5) * step);
    }
  }

  return {
    poc: minLow + (pocIdx + 0.5) * step,
    vah: minLow + (hi + 1) * step,
    val: minLow + lo * step,
    hvnLevels,
  };
}

export interface CompletedDaySummary {
  dayKey: string;
  startSec: number;
  open: number;
  high: number;
  low: number;
  close: number;
  poc: number;
  vah: number;
  val: number;
}

export function buildCausalSRZonesAtBar(params: {
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  closedCandles: Candle[];
  barIdx: number;
  atr: number;
  activeSwings: PrecomputedCausalSwing[];
  htfSwings: Array<{ timeframe: Timeframe; tfSec: number; swings: PrecomputedCausalSwing[] }>;
  completedDays: CompletedDaySummary[];
  currentDayOpen: number | null;
  currentDayOpenTime: number | null;
  currentWeekOpen: number | null;
  currentWeekOpenTime: number | null;
}): AdvancedSRZone[] {
  const {
    symbol,
    timeframe,
    closedCandles,
    barIdx,
    atr,
    activeSwings,
    htfSwings,
    completedDays,
    currentDayOpen,
    currentDayOpenTime,
    currentWeekOpen,
    currentWeekOpenTime,
  } = params;

  const currentBar = closedCandles[barIdx];
  const currentPrice = currentBar.close;
  const currentTime = currentBar.time;
  const safePrice = Math.max(1e-8, currentPrice);
  const safeAtr = Math.max(safePrice * 0.0005, atr);
  const barSec = TIMEFRAME_SECONDS[timeframe] ?? 900;
  const firstTime = closedCandles[0].time;

  const candidates: RawCausalCandidate[] = [];

  // 1. Causal confirmed active-TF swings up to currentTime
  for (let i = activeSwings.length - 1; i >= 0; i--) {
    const sw = activeSwings[i];
    if (sw.confirmTime > currentTime) continue;
    candidates.push({
      price: sw.price,
      time: sw.candleTime,
      timeframe,
      source: 'LTF Swing',
      originFamily: 'swing',
      label: sw.scope === 'external' ? 'Major Swing' : 'Swing',
      weight: sw.scope === 'external' ? 24 : 13,
    });
    if (candidates.length >= 36) break;
  }

  // 2. Causal confirmed HTF swings whose confirming candle closed <= currentTime + barSec
  for (const htf of htfSwings) {
    if (htf.timeframe === timeframe) continue;
    const htfSource = htfSourceForTf(htf.timeframe) ?? 'LTF Swing';
    const w =
      htf.timeframe === '1D'
        ? 34
        : htf.timeframe === '4H'
          ? 28
          : htf.timeframe === '1H'
            ? 23
            : 15;
    let added = 0;
    for (let i = htf.swings.length - 1; i >= 0; i--) {
      const sw = htf.swings[i];
      if (sw.confirmTime + htf.tfSec > currentTime + barSec) continue;
      candidates.push({
        price: sw.price,
        time: Math.max(firstTime, sw.candleTime),
        timeframe: htf.timeframe,
        source: htfSource,
        originFamily: 'swing',
        label: `${htf.timeframe} ${sw.scope === 'external' ? 'Major Swing' : 'Swing'}`,
        weight: sw.scope === 'external' ? w : Math.round(w * 0.65),
      });
      added++;
      if (added >= 16) break;
    }
  }

  // Classify volume quality strictly over causal trailing window
  const vpLookback = barSec <= 300 ? 360 : 200;
  const vpStartIdx = Math.max(0, barIdx - vpLookback + 1);
  const vpWindow = closedCandles.slice(vpStartIdx, barIdx + 1);
  const vpStartTime = closedCandles[vpStartIdx].time;
  const realVolCount = vpWindow.filter((b) => Number.isFinite(b.volume) && b.volume > 0).length;
  const realVolRatio = vpWindow.length > 0 ? realVolCount / vpWindow.length : 0;
  const causalVolQuality: 'real_exchange' | 'tick_estimated' | 'synthetic_range' =
    realVolRatio < 0.25
      ? 'synthetic_range'
      : (symbol === 'BTCUSDT' || symbol === 'ETHUSDT') && realVolRatio >= 0.75
        ? 'real_exchange'
        : 'tick_estimated';
  const causalVpScale = causalVolQuality === 'real_exchange' ? 1 : causalVolQuality === 'tick_estimated' ? 0.35 : 0;

  // 3. Causal Completed Daily / Weekly / Monthly Anchors & Pivots (strictly BEFORE current UTC day)
  if (completedDays.length >= 1) {
    const prevDay = completedDays[completedDays.length - 1];
    candidates.push(
      { price: prevDay.high, time: prevDay.startSec, timeframe: '1D', source: 'PDH/PDL', originFamily: 'anchor:pdh', label: 'PDH', weight: 28 },
      { price: prevDay.low, time: prevDay.startSec, timeframe: '1D', source: 'PDH/PDL', originFamily: 'anchor:pdl', label: 'PDL', weight: 28 }
    );
    const pp = (prevDay.high + prevDay.low + prevDay.close) / 3;
    candidates.push(
      { price: pp, time: prevDay.startSec, timeframe: '1D', source: 'Pivot', originFamily: 'pivot:pp', label: 'Daily Pivot', weight: 20 },
      { price: 2 * pp - prevDay.low, time: prevDay.startSec, timeframe: '1D', source: 'Pivot', originFamily: 'pivot:r1', label: 'Pivot R1', weight: 18 },
      { price: 2 * pp - prevDay.high, time: prevDay.startSec, timeframe: '1D', source: 'Pivot', originFamily: 'pivot:s1', label: 'Pivot S1', weight: 18 }
    );

    if (causalVpScale > 0 && prevDay.poc > 0) {
      candidates.push(
        { price: prevDay.poc, time: prevDay.startSec, timeframe: '1D', source: 'Prior Day VA', originFamily: 'prior_period_poc', label: 'Prior Day POC', weight: Math.round(24 * causalVpScale) },
        { price: prevDay.vah, time: prevDay.startSec, timeframe: '1D', source: 'Prior Day VA', originFamily: 'prior_period_vah', label: 'Prior Day VAH', weight: Math.round(18 * causalVpScale) },
        { price: prevDay.val, time: prevDay.startSec, timeframe: '1D', source: 'Prior Day VA', originFamily: 'prior_period_val', label: 'Prior Day VAL', weight: Math.round(18 * causalVpScale) }
      );
    }

    // Causal Naked POCs: completed prior days whose POC was NEVER touched in subsequent bars up to barIdx
    if (causalVpScale > 0) {
      let npocCount = 0;
      for (let d = completedDays.length - 2; d >= 0 && npocCount < 3; d--) {
        const candDay = completedDays[d];
        if (!(candDay.poc > 0)) continue;
        const nextDayStart = completedDays[d + 1].startSec;
        let touched = false;
        for (let k = barIdx; k >= 0; k--) {
          const b = closedCandles[k];
          if (b.time < nextDayStart) break;
          if (b.low <= candDay.poc && b.high >= candDay.poc) {
            touched = true;
            break;
          }
        }
        if (!touched) {
          candidates.push({
            price: candDay.poc,
            time: candDay.startSec,
            timeframe: '1D',
            source: 'Naked POC',
            originFamily: 'prior_period_poc',
            label: 'Naked POC (nPOC)',
            weight: Math.round(30 * causalVpScale),
          });
          npocCount++;
        }
      }
    }

    const thisWeekStart = getUtcWeekStartSec(currentTime);
    const prevWeekStart = thisWeekStart - 7 * 86400;
    const prevWeekDays = completedDays.filter(
      (d) => d.startSec >= prevWeekStart && d.startSec < thisWeekStart
    );
    if (prevWeekDays.length > 0) {
      const pwh = Math.max(...prevWeekDays.map((d) => d.high));
      const pwl = Math.min(...prevWeekDays.map((d) => d.low));
      candidates.push(
        { price: pwh, time: prevWeekStart, timeframe: '1W', source: 'PWH/PWL', originFamily: 'anchor:pwh', label: 'PWH', weight: 32 },
        { price: pwl, time: prevWeekStart, timeframe: '1W', source: 'PWH/PWL', originFamily: 'anchor:pwl', label: 'PWL', weight: 32 }
      );
    }

    const thisMonthStart = getUtcMonthStartSec(currentTime);
    const dObj = new Date(currentTime * 1000);
    const prevMonthStart = Math.floor(Date.UTC(dObj.getUTCFullYear(), dObj.getUTCMonth() - 1, 1) / 1000);
    const prevMonthDays = completedDays.filter(
      (d) => d.startSec >= prevMonthStart && d.startSec < thisMonthStart
    );
    if (prevMonthDays.length > 0) {
      const pmh = Math.max(...prevMonthDays.map((d) => d.high));
      const pml = Math.min(...prevMonthDays.map((d) => d.low));
      candidates.push(
        { price: pmh, time: prevMonthStart, timeframe: '1M', source: 'PMH/PML', originFamily: 'anchor:pmh', label: 'PMH', weight: 34 },
        { price: pml, time: prevMonthStart, timeframe: '1M', source: 'PMH/PML', originFamily: 'anchor:pml', label: 'PML', weight: 34 }
      );
    }
  }

  if (currentDayOpen !== null && currentDayOpenTime !== null) {
    candidates.push({
      price: currentDayOpen,
      time: Math.max(firstTime, currentDayOpenTime),
      timeframe: '1D',
      source: 'Daily/Weekly Open',
      originFamily: 'anchor:daily_open',
      label: 'Daily Open',
      weight: 19,
    });
  }
  if (currentWeekOpen !== null && currentWeekOpenTime !== null) {
    candidates.push({
      price: currentWeekOpen,
      time: Math.max(firstTime, currentWeekOpenTime),
      timeframe: '1W',
      source: 'Daily/Weekly Open',
      originFamily: 'anchor:weekly_open',
      label: 'Weekly Open',
      weight: 21,
    });
  }

  // 4. Causal Rolling Volume Profile strictly up to barIdx (omitted on synthetic/zero volume)
  if (causalVpScale > 0) {
    const vp = computeCausalProfileSlice(vpWindow, 36);
    if (vp.poc > 0) {
      candidates.push({
        price: vp.poc,
        time: vpStartTime,
        timeframe,
        source: 'Volume POC',
        originFamily: 'volume_poc',
        label: 'Volume POC',
        weight: Math.round(28 * causalVpScale),
      });
    }
    for (const hvn of vp.hvnLevels) {
      candidates.push({
        price: hvn,
        time: vpStartTime,
        timeframe,
        source: 'High-Vol Node',
        originFamily: 'hvn',
        label: 'High-Vol Node',
        weight: Math.round(18 * causalVpScale),
      });
    }
  }

  // 5. Causal Round Numbers near currentPrice
  const stepSize = roundStepForInstrument(symbol, currentPrice, timeframe);
  const rnBase = Math.floor(currentPrice / stepSize) * stepSize;
  const rnPrices: number[] = [];
  for (let m = -2; m <= 3; m++) {
    const p = rnBase + m * stepSize;
    if (p > 0) rnPrices.push(p);
  }

  // Canonical origin deduplication BEFORE clustering
  const originPriceStep = Math.max(1e-6, safeAtr * 0.08);
  const canonicalByOrigin = new Map<string, RawCausalCandidate>();
  for (const cand of candidates) {
    const family = cand.originFamily ?? cand.source;
    const timeBucket = Math.floor(cand.time / Math.max(60, barSec));
    const priceBucket = Math.round(cand.price / originPriceStep);
    const key = `${family}:${cand.timeframe}:${timeBucket}:${priceBucket}`;
    const existing = canonicalByOrigin.get(key);
    if (!existing || cand.weight > existing.weight) {
      canonicalByOrigin.set(key, cand);
    }
  }
  const deduplicatedCandidates = Array.from(canonicalByOrigin.values());

  // Cluster candidates cleanly without look-ahead
  const clusterRadius = Math.max(safePrice * 0.001, safeAtr * 0.55);
  const sorted = [...deduplicatedCandidates].sort((a, b) => b.weight - a.weight || a.price - b.price);
  const clusters: Array<{ seedPrice: number; items: RawCausalCandidate[] }> = [];
  for (const cand of sorted) {
    let best: { seedPrice: number; items: RawCausalCandidate[] } | null = null;
    let bestDist = Infinity;
    for (const cl of clusters) {
      const d = Math.abs(cand.price - cl.seedPrice);
      if (d <= clusterRadius && d < bestDist) {
        bestDist = d;
        best = cl;
      }
    }
    if (best) best.items.push(cand);
    else clusters.push({ seedPrice: cand.price, items: [cand] });
  }

  const maxZoneThickness = Math.max(safePrice * 0.0045, safeAtr * 0.95);
  const halfZoneMin = Math.max(safePrice * 0.0005, safeAtr * 0.18);
  const zones: AdvancedSRZone[] = [];

  const traceStartIdx = Math.max(0, barIdx - 180);

  for (const cl of clusters) {
    const group = cl.items;
    const totalWeight = group.reduce((s, c) => s + c.weight, 0);
    const uniqueSources = Array.from(new Set(group.map((g) => g.source)));
    const uniqueTfs = Array.from(new Set(group.map((g) => g.timeframe)));
    if (group.length === 1 && totalWeight < 20) continue;

    const midpoint = group.reduce((s, g) => s + g.price * g.weight, 0) / Math.max(1, totalWeight);
    let lower = Math.min(...group.map((g) => g.lower ?? g.price), midpoint - halfZoneMin);
    let upper = Math.max(...group.map((g) => g.upper ?? g.price), midpoint + halfZoneMin);
    if (upper - lower > maxZoneThickness) {
      lower = midpoint - maxZoneThickness / 2;
      upper = midpoint + maxZoneThickness / 2;
    }

    const firstDetection = Math.min(...group.map((g) => g.time));
    let touches = 0;
    let rejections = 0;
    let breakouts = 0;
    let sweeps = 0;
    let postFlipRetests = 0;
    let flippedAtTime: number | null = null;
    let consecutiveOutside = 0;

    let origIdx = traceStartIdx;
    while (origIdx < barIdx && closedCandles[origIdx].time < firstDetection) origIdx++;
    const originalKind: 'support' | 'resistance' =
      (closedCandles[origIdx]?.close ?? currentPrice) >= midpoint ? 'support' : 'resistance';
    let rollingRole: 'support' | 'resistance' = originalKind;

    for (let k = origIdx; k < barIdx; k++) {
      const c = closedCandles[k];
      const rng = Math.max(1e-8, c.high - c.low);
      const bodyRatio = Math.abs(c.close - c.open) / rng;
      const overlaps = c.low <= upper && c.high >= lower;
      if (overlaps) {
        touches++;
        if (rollingRole === 'support') {
          if (c.low < lower - safeAtr * 0.05 && c.close > lower) {
            sweeps++;
            rejections++;
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (c.close > upper) {
            rejections++;
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (c.close < lower - safeAtr * 0.22 && (bodyRatio >= 0.3 || consecutiveOutside >= 1)) {
            breakouts++;
            rollingRole = 'resistance';
            flippedAtTime = c.time;
            consecutiveOutside = 0;
          } else if (c.close < lower) {
            consecutiveOutside++;
          } else {
            consecutiveOutside = 0;
          }
        } else {
          if (c.high > upper + safeAtr * 0.05 && c.close < upper) {
            sweeps++;
            rejections++;
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (c.close < lower) {
            rejections++;
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (c.close > upper + safeAtr * 0.22 && (bodyRatio >= 0.3 || consecutiveOutside >= 1)) {
            breakouts++;
            rollingRole = 'support';
            flippedAtTime = c.time;
            consecutiveOutside = 0;
          } else if (c.close > upper) {
            consecutiveOutside++;
          } else {
            consecutiveOutside = 0;
          }
        }
      } else {
        if (rollingRole === 'support' && c.close < lower - safeAtr * 0.22 && c.open >= lower) {
          breakouts++;
          rollingRole = 'resistance';
          flippedAtTime = c.time;
          consecutiveOutside = 0;
        } else if (rollingRole === 'resistance' && c.close > upper + safeAtr * 0.22 && c.open <= upper) {
          breakouts++;
          rollingRole = 'support';
          flippedAtTime = c.time;
          consecutiveOutside = 0;
        }
      }
    }

    const preBarClose = barIdx > 0 ? closedCandles[barIdx - 1].close : currentPrice;
    const kind: 'support' | 'resistance' = preBarClose >= midpoint ? 'support' : 'resistance';
    const isFlip = flippedAtTime !== null && kind === rollingRole && kind !== originalKind;
    const flipDirection = isFlip ? (originalKind === 'support' ? 'S_TO_R' : 'R_TO_S') : null;
    const holdRatePercent =
      rejections + breakouts > 0 ? Math.round((rejections / (rejections + breakouts)) * 100) : 100;
    const isRepeatedlyBroken =
      (breakouts >= 4 && rejections === 0) ||
      (breakouts >= 3 && holdRatePercent < 35 && (!isFlip || postFlipRetests === 0));
    if (isRepeatedlyBroken) continue;

    const volumeBacked =
      causalVolQuality === 'real_exchange' &&
      (uniqueSources.includes('Volume POC') ||
        uniqueSources.includes('High-Vol Node') ||
        uniqueSources.includes('Naked POC') ||
        uniqueSources.includes('Prior Day VA'));
    if (rnPrices.some((rp) => rp >= lower && rp <= upper) && !uniqueSources.includes('Round Number')) {
      uniqueSources.push('Round Number');
    }

    const freshness: SRZoneFreshness =
      touches === 0 ? 'Fresh' : touches === 1 ? '1st Retest' : touches <= 3 ? 'Tested' : 'Exhausted';
    const freshnessBonus =
      freshness === 'Fresh' ? 6 : freshness === '1st Retest' ? 5 : freshness === 'Exhausted' ? -12 : 1;
    const rejectionScore =
      freshness === 'Exhausted' ? Math.min(4, rejections * 2) : Math.min(12, rejections * 4);
    const sweepScore =
      freshness === 'Exhausted' ? Math.min(4, sweeps * 2) : Math.min(10, sweeps * 5);
    const exhaustionDecay = freshness === 'Exhausted' ? Math.min(10, Math.max(0, touches - 3) * 2) : 0;

    const rawStrength =
      Math.min(28, totalWeight * 0.28) +
      Math.min(18, uniqueSources.length * 4.5) +
      Math.min(14, Math.max(0, uniqueTfs.length - 1) * 7) +
      rejectionScore +
      sweepScore +
      freshnessBonus +
      (isFlip && postFlipRetests > 0 ? 8 : isFlip ? 4 : 0) +
      (volumeBacked ? 6 : 0) -
      Math.max(0, breakouts - 1) * 7 -
      (rejections + breakouts >= 2 && holdRatePercent < 50 ? 10 : 0) -
      exhaustionDecay;

    const strengthScore = Math.max(20, Math.min(100, Math.round(rawStrength)));
    const rawTier: SRZoneTier =
      strengthScore >= 82 ? 'S' : strengthScore >= 68 ? 'A' : strengthScore >= 52 ? 'B' : 'C';
    const tier: SRZoneTier = freshness === 'Exhausted' && rawTier === 'S' ? 'A' : rawTier;
    const zoneRole: 'major' | 'minor' =
      tier === 'S' || tier === 'A' || uniqueTfs.length >= 2 || uniqueSources.length >= 3
        ? 'major'
        : 'minor';

    const distAbs =
      currentPrice > upper ? currentPrice - upper : currentPrice < lower ? lower - currentPrice : 0;
    const leadCandidate = group.find((g) => g.source !== 'LTF Swing') ?? group[0];
    const baseName = isFlip
      ? `${flipDirection === 'R_TO_S' ? 'R→S Flip' : 'S→R Flip'} · ${leadCandidate.label}`
      : leadCandidate.label;
    const priceUnit = Math.pow(10, Math.floor(Math.log10(Math.max(1e-6, safePrice))) - 3);
    const stableStep = Math.max(1e-5, priceUnit * 5);
    const stableBucket = Math.round(midpoint / stableStep);

    zones.push({
      id: `${symbol}:${timeframe}:advsr:${kind}:${stableBucket}:${Math.abs(Math.round(midpoint * 100)) % 100000}`,
      symbol,
      timeframe,
      kind,
      originalKind,
      zoneRole,
      isFlip,
      flipDirection,
      flippedAtTime,
      label: uniqueSources.length > 1 ? `${baseName} (+${uniqueSources.length - 1})` : baseName,
      upper,
      lower,
      midpoint,
      proximal: kind === 'support' ? upper : lower,
      distal: kind === 'support' ? lower : upper,
      invalidationPrice: kind === 'support' ? lower - safeAtr * 0.25 : upper + safeAtr * 0.25,
      strengthScore,
      tier,
      freshness,
      avgReactionAtr: 0,
      holdRatePercent,
      lastReactionType: isFlip ? 'Flip Retest' : rejections > 0 ? 'Pin Rejection' : 'Untested',
      volumeBacked,
      volumeQuality: causalVolQuality,
      mtfCount: uniqueTfs.length,
      timeframes: uniqueTfs,
      confluenceSources: uniqueSources,
      touches,
      rejections,
      breakouts,
      sweeps,
      touchTimes: [],
      rejectionTimes: [],
      breakoutTimes: [],
      sweepTimes: [],
      firstDetection,
      lastTest: null,
      distancePercent: Number(((distAbs / safePrice) * 100).toFixed(3)),
      distanceAtr: Number((distAbs / safeAtr).toFixed(2)),
      status: isFlip ? 'Flip Confirmed' : 'Active',
    });
  }

  zones.sort(
    (a, b) =>
      (b.isFlip ? 1 : 0) - (a.isFlip ? 1 : 0) ||
      b.strengthScore - a.strengthScore ||
      a.distanceAtr - b.distanceAtr
  );

  const separated: AdvancedSRZone[] = [];
  const minAnyDist = Math.max(safePrice * 0.0015, safeAtr * 0.85);
  const minSameKindDist = Math.max(safePrice * 0.0022, safeAtr * 1.15);
  const minEdgeGap = Math.max(safePrice * 0.0003, safeAtr * 0.12);
  for (const z of zones) {
    const tooClose = separated.some((kept) => {
      const intervalsOverlap = !(z.lower > kept.upper + minEdgeGap || z.upper < kept.lower - minEdgeGap);
      if (intervalsOverlap) return true;
      const dist = Math.abs(kept.midpoint - z.midpoint);
      if (dist < minAnyDist) return true;
      if (kept.kind === z.kind && !kept.isFlip && !z.isFlip && dist < minSameKindDist) return true;
      return false;
    });
    if (!tooClose) separated.push(z);
  }

  const scoreRank = (z: AdvancedSRZone) =>
    z.strengthScore + (z.isFlip ? 10 : 0) + (z.distanceAtr <= 4 ? 8 : 0) - Math.min(18, z.distanceAtr * 1.2);
  const sups = separated.filter((z) => z.kind === 'support').sort((a, b) => scoreRank(b) - scoreRank(a)).slice(0, 7);
  const ress = separated.filter((z) => z.kind === 'resistance').sort((a, b) => scoreRank(b) - scoreRank(a)).slice(0, 7);
  const seen = new Set<string>();
  const out: AdvancedSRZone[] = [];
  for (const z of [...sups, ...ress]) {
    if (!seen.has(z.id)) {
      seen.add(z.id);
      out.push(z);
    }
  }
  return out.sort((a, b) => b.midpoint - a.midpoint);
}

function getCandleConviction(bar: Candle, direction: SignalDirection) {
  const isBuy = direction === 'BUY';
  const range = Math.max(1e-8, bar.high - bar.low);
  const bodyRatio = Math.abs(bar.close - bar.open) / range;
  const closeLocation = isBuy ? (bar.close - bar.low) / range : (bar.high - bar.close) / range;
  const lowerWick = Math.min(bar.open, bar.close) - bar.low;
  const upperWick = bar.high - Math.max(bar.open, bar.close);
  const rejRatio = (isBuy ? lowerWick : upperWick) / range;
  const isPinWithStrongClose =
    closeLocation >= 0.58 &&
    ((rejRatio >= 0.45 && closeLocation >= 0.65) || (rejRatio >= 0.36 && bodyRatio >= 0.16));
  const hasStrongConviction = closeLocation >= 0.58 && (bodyRatio >= 0.32 || isPinWithStrongClose);
  return { bodyRatio, closeLocation, hasStrongConviction };
}

function findCausalPaPattern(
  candles: Candle[],
  barIdx: number,
  direction: SignalDirection
): { label: string; scoreBoost: number } | null {
  const bar = candles[barIdx];
  if (!bar) return null;
  const range = Math.max(1e-8, bar.high - bar.low);
  const body = Math.abs(bar.close - bar.open);
  const bodyRatio = body / range;
  const upperWick = bar.high - Math.max(bar.open, bar.close);
  const lowerWick = Math.min(bar.open, bar.close) - bar.low;
  const prev = barIdx > 0 ? candles[barIdx - 1] : null;

  if (direction === 'BUY') {
    if (prev && prev.close < prev.open && bar.close > bar.open && bar.close >= prev.open && bar.open <= prev.close) {
      return { label: 'Bullish Engulfing Close', scoreBoost: 7 };
    }
    if (lowerWick / range >= 0.42 && bar.close >= bar.open - range * 0.1) {
      return { label: 'Bullish Pin Rejection', scoreBoost: 6 };
    }
    if (bar.close > bar.open && bodyRatio >= 0.65) {
      return { label: 'Bullish Displacement', scoreBoost: 5 };
    }
  } else {
    if (prev && prev.close > prev.open && bar.close < bar.open && bar.close <= prev.open && bar.open >= prev.close) {
      return { label: 'Bearish Engulfing Close', scoreBoost: 7 };
    }
    if (upperWick / range >= 0.42 && bar.close <= bar.open + range * 0.1) {
      return { label: 'Bearish Pin Rejection', scoreBoost: 6 };
    }
    if (bar.close < bar.open && bodyRatio >= 0.65) {
      return { label: 'Bearish Displacement', scoreBoost: 5 };
    }
  }
  return null;
}

function isLowEfficiencyChop(candles: Candle[], idx: number, volRatio: number | null): boolean {
  return isLowEfficiencyChopCausal(candles, idx, volRatio);
}

function computeCausalTargets(params: {
  direction: SignalDirection;
  entryPrice: number;
  boundaryLow: number;
  boundaryHigh: number;
  retestWickExtreme: number;
  atr: number;
  zones: AdvancedSRZone[];
  minRiskReward: number;
  referencePrice: number;
  capToOppositeWall?: boolean;
}) {
  const {
    direction,
    entryPrice,
    boundaryLow,
    boundaryHigh,
    retestWickExtreme,
    atr,
    zones,
    minRiskReward,
    referencePrice,
    capToOppositeWall = false,
  } = params;
  const safeAtr = Math.max(1e-8, atr);
  const isBuy = direction === 'BUY';

  const rawSl = isBuy
    ? Math.min(boundaryLow, retestWickExtreme) - safeAtr * 0.45
    : Math.max(boundaryHigh, retestWickExtreme) + safeAtr * 0.45;
  const risk = Math.max(safeAtr * 0.48, isBuy ? entryPrice - rawSl : rawSl - entryPrice);
  const stopLoss = isBuy ? entryPrice - risk : entryPrice + risk;

  let ezLower: number;
  let ezUpper: number;
  if (isBuy) {
    const core = Math.max(boundaryLow, Math.min(entryPrice, boundaryHigh));
    ezUpper = core + safeAtr * 0.22;
    if (entryPrice > core && entryPrice <= core + safeAtr * 0.35) {
      ezUpper = Math.max(ezUpper, entryPrice + safeAtr * 0.06);
    }
    ezLower = Math.max(boundaryLow, core - safeAtr * 0.24, ezUpper - safeAtr * 0.55);
    ezUpper = Math.max(ezLower, ezUpper);
  } else {
    const core = Math.min(boundaryHigh, Math.max(entryPrice, boundaryLow));
    ezLower = core - safeAtr * 0.22;
    if (entryPrice < core && entryPrice >= core - safeAtr * 0.35) {
      ezLower = Math.min(ezLower, entryPrice - safeAtr * 0.06);
    }
    ezUpper = Math.min(boundaryHigh, core + safeAtr * 0.24, ezLower + safeAtr * 0.55);
    ezLower = Math.min(ezLower, ezUpper);
  }

  const distFromProximal = isBuy ? Math.max(0, entryPrice - boundaryHigh) : Math.max(0, boundaryLow - entryPrice);
  const isOverextended = distFromProximal > safeAtr * 1.9 || risk > safeAtr * 2.9;

  const nearestOpposingWall = zones
    .filter((z) =>
      isBuy
        ? z.status !== 'Invalidated' && z.kind === 'resistance' && z.lower > entryPrice + safeAtr * 0.25
        : z.status !== 'Invalidated' && z.kind === 'support' && z.upper < entryPrice - safeAtr * 0.25
    )
    .sort((a, b) => (isBuy ? a.lower - b.lower : b.upper - a.upper))[0];

  const wallEdge = nearestOpposingWall ? (isBuy ? nearestOpposingWall.lower : nearestOpposingWall.upper) : null;
  const rawWallClearRR = wallEdge !== null ? Math.abs(wallEdge - entryPrice) / risk : null;

  const candidateTargets = zones
    .filter((z) =>
      isBuy
        ? z.status !== 'Invalidated' && z.lower > entryPrice + risk * minRiskReward * 0.85
        : z.status !== 'Invalidated' && z.upper < entryPrice - risk * minRiskReward * 0.85
    )
    .map((z) => (isBuy ? z.lower : z.upper))
    .sort((a, b) => (isBuy ? a - b : b - a));

  const minTp1RR = Math.max(minRiskReward, 1.5);
  const minTp1 = isBuy ? entryPrice + risk * minTp1RR : entryPrice - risk * minTp1RR;
  const tp1CapRR = Math.max(2.5, minRiskReward);
  const tp1Cap = isBuy ? entryPrice + risk * tp1CapRR : entryPrice - risk * tp1CapRR;

  let blockedBeforeTp1 = false;
  let tp1: number;

  if (nearestOpposingWall && wallEdge !== null && rawWallClearRR !== null && rawWallClearRR < 1.1) {
    blockedBeforeTp1 = true;
    const structuralTp1 = candidateTargets.find((p) => (isBuy ? p >= minTp1 : p <= minTp1));
    tp1 = structuralTp1 ? (isBuy ? Math.min(structuralTp1, tp1Cap) : Math.max(structuralTp1, tp1Cap)) : minTp1;
  } else if (
    nearestOpposingWall &&
    wallEdge !== null &&
    rawWallClearRR !== null &&
    (rawWallClearRR < minTp1RR || capToOppositeWall)
  ) {
    const minAllowedTp1 = isBuy ? entryPrice + risk * 1.15 : entryPrice - risk * 1.15;
    const preWallTarget = isBuy ? wallEdge - safeAtr * 0.1 : wallEdge + safeAtr * 0.1;
    tp1 = isBuy ? Math.max(minAllowedTp1, preWallTarget) : Math.min(minAllowedTp1, preWallTarget);
  } else {
    const structuralTp1 = candidateTargets.find((p) => (isBuy ? p >= minTp1 : p <= minTp1));
    tp1 = structuralTp1 ? (isBuy ? Math.min(structuralTp1, tp1Cap) : Math.max(structuralTp1, tp1Cap)) : minTp1;
  }

  const rawRr1 = Math.abs(tp1 - entryPrice) / risk;
  const tp2CapRR = Math.max(3.5, rawRr1 + 0.75);
  const tp2Cap = isBuy ? entryPrice + risk * tp2CapRR : entryPrice - risk * tp2CapRR;
  const minTp2Raw = isBuy
    ? Math.max(tp1 + risk * 0.75, entryPrice + risk * Math.max(rawRr1 * 1.5, 2.2))
    : Math.min(tp1 - risk * 0.75, entryPrice - risk * Math.max(rawRr1 * 1.5, 2.2));
  const minTp2 = isBuy ? Math.min(minTp2Raw, tp2Cap) : Math.max(minTp2Raw, tp2Cap);

  const structuralTp2 = candidateTargets.find((p) => (isBuy ? p >= minTp2 : p <= minTp2));
  const tp2 = structuralTp2 ? (isBuy ? Math.min(structuralTp2, tp2Cap) : Math.max(structuralTp2, tp2Cap)) : minTp2;

  const rr1 = Number(rawRr1.toFixed(2));
  const rr2 = Number((Math.abs(tp2 - entryPrice) / risk).toFixed(2));

  const obstructingZone = blockedBeforeTp1
    ? nearestOpposingWall
    : zones
        .filter((z) =>
          isBuy
            ? z.status !== 'Invalidated' &&
              z.kind === 'resistance' &&
              z.lower > entryPrice + safeAtr * 0.25 &&
              z.lower < tp1 - safeAtr * 0.15
            : z.status !== 'Invalidated' &&
              z.kind === 'support' &&
              z.upper < entryPrice - safeAtr * 0.25 &&
              z.upper > tp1 + safeAtr * 0.15
        )
        .sort((a, b) => (isBuy ? a.lower - b.lower : b.upper - a.upper))[0];

  const obstructEdge = obstructingZone ? (isBuy ? obstructingZone.lower : obstructingZone.upper) : null;
  const clearRoomRR = obstructEdge !== null ? Number((Math.abs(obstructEdge - entryPrice) / risk).toFixed(2)) : null;

  return {
    entryZone: { lower: roundPrice(ezLower, referencePrice), upper: roundPrice(ezUpper, referencePrice) },
    entryPrice: roundPrice(entryPrice, referencePrice),
    stopLoss: roundPrice(stopLoss, referencePrice),
    tp1: roundPrice(tp1, referencePrice),
    tp2: roundPrice(tp2, referencePrice),
    riskRewardRatio: rr1,
    tp2RiskReward: rr2,
    clearRoomRR,
    obstructionWarning:
      obstructingZone && obstructEdge !== null && clearRoomRR !== null
        ? `${obstructingZone.label} (${obstructingZone.tier}-Tier) sits at ${roundPrice(obstructEdge, referencePrice)} (${clearRoomRR}:1 clear before TP1)`
        : null,
    blockedBeforeTp1,
    isOverextended,
  };
}

/**
 * 100% Strictly Causal Walk-Forward S&R-Only Backtest.
 * - Uses ONLY Support & Resistance zones (no trendlines, no future candles, no end-of-chart labels).
 * - At every bar `t`, zones, swings, anchors, volume profile, ATR, and MTF trend are computed strictly from bars `<= t`.
 * - Every confirmed BUY/SELL signal is graded forward against bars `[t+1 ..]` using conservative SL-first grading.
 */
export function runCausalSRBacktest(input: CausalSRBacktestInput): CausalSRBacktestResult {
  const {
    symbol,
    timeframe,
    candles,
    dailyCandles = [],
    mtfCandles = [],
    settings = DEFAULT_TECHNICAL_SETTINGS,
    maxRecords = 500,
    overextensionFilterMode = 'trend_aware',
  } = input;
  const isTrendAware = overextensionFilterMode === 'trend_aware';

  const config: SmartAlertConfig = {
    ...DEFAULT_SMART_ALERT_CONFIG,
    ...(input.config ?? {}),
    notifyStages: {
      ...DEFAULT_SMART_ALERT_CONFIG.notifyStages,
      ...(input.config?.notifyStages ?? {}),
    },
  };

  const closedCandles = candles.filter((c) => c.isClosed);
  if (closedCandles.length < 80) {
    const empty = computeSRAccuracyStats([]);
    return {
      signals: [],
      strictAPlusSignals: [],
      totalSignalsCount: 0,
      strictTotalSignalsCount: 0,
      signalsTruncated: false,
      activeSetups: [],
      pullbackWatchlist: [],
      markers: [],
      rejectedSetups: [],
      pullbackWatchlistCount: 0,
      overextensionStats: {
        counterTrendRejected: 0,
        priceOverextendedRejected: 0,
        stopDistanceTooWideRejected: 0,
        limitFillRejected: 0,
        pullbackWatchesCreated: 0,
        groupedImpulseEvents: 0,
        duplicateZonesSuppressed: 0,
      },
      accuracy: empty,
      strictAPlusAccuracy: empty,
      strategyEligibilitySummary: getSRStrategyEligibilityCatalog(),
      barsEvaluated: 0,
      warmupBars: closedCandles.length,
    };
  }

  // Fixed warmup index so prefix truncation never shifts bar evaluation boundaries
  const warmupBars = 70;
  const lastClosedIdx = closedCandles.length - 1;
  const barSec = TIMEFRAME_SECONDS[timeframe] ?? 900;

  const dailySig = buildCandleFeedSignature(dailyCandles);
  const mtfSig = mtfCandles
    .map((m) => `${m.timeframe}=${buildCandleFeedSignature(m.candles)}`)
    .sort()
    .join('|');
  const cacheKey = `${symbol}:${timeframe}:${overextensionFilterMode}:${JSON.stringify(config)}:${JSON.stringify(settings)}`;
  const cachedEntry = CAUSAL_SESSION_CACHE.get(cacheKey);

  let prefixMatchesCache = false;
  if (
    cachedEntry &&
    closedCandles.length >= cachedEntry.closedLen &&
    dailySig === cachedEntry.dailySig &&
    mtfSig === cachedEntry.mtfSig
  ) {
    prefixMatchesCache = true;
    for (let k = 0; k < cachedEntry.closedLen; k++) {
      const a = closedCandles[k];
      const b = cachedEntry.closedPrefix[k];
      if (
        a.time !== b.time ||
        a.open !== b.open ||
        a.high !== b.high ||
        a.low !== b.low ||
        a.close !== b.close ||
        a.volume !== b.volume
      ) {
        prefixMatchesCache = false;
        break;
      }
    }
  }

  // O(1) fast path when closed candle series and HTF feeds are identical (live intrabar price ticks)
  if (prefixMatchesCache && cachedEntry && closedCandles.length === cachedEntry.closedLen) {
    // Refresh LRU position
    CAUSAL_SESSION_CACHE.delete(cacheKey);
    CAUSAL_SESSION_CACHE.set(cacheKey, cachedEntry);
    const displaySignals = cachedEntry.allGradedFull.slice(0, maxRecords);
    const displayStrict = cachedEntry.strictListFull.slice(0, maxRecords);
    return {
      ...cachedEntry.fullResultWithoutSlice,
      signals: displaySignals,
      strictAPlusSignals: displayStrict,
      signalsTruncated:
        cachedEntry.allGradedFull.length > displaySignals.length ||
        cachedEntry.strictListFull.length > displayStrict.length,
    };
  }

  const atrSeries = computeCausalAtrSeries(closedCandles, 14);
  const leftExt = Math.max(2, settings.swingSensitivity);
  const confirmRight = Math.max(1, settings.pivotConfirmationCandles);
  const activeSwings = precomputeCausalSwings(closedCandles, leftExt, confirmRight);
  const activeTrendSeries = computeCausalStructureTrendSeries(closedCandles, activeSwings);
  const causalStructureBreaks = precomputeCausalStructureBreaks(
    closedCandles,
    activeSwings.map((s) => ({
      price: s.price,
      candleTime: s.candleTime,
      confirmTime: s.confirmTime,
      kind: s.kind,
      scope: s.scope,
    }))
  );
  const regimeSeries = computeCausalRegimeSeriesSafe(closedCandles);

  const minNetRR = config.minNetRiskReward ?? 1.25;
  const laneTfs = getAdaptiveCausalLanes(timeframe, config.timeframes);
  const htfPrepared = mtfCandles
    .map((entry) => {
      const closed = entry.candles.filter((c) => c.isClosed);
      const swings = precomputeCausalSwings(closed, leftExt, confirmRight);
      return {
        timeframe: entry.timeframe,
        tfSec: TIMEFRAME_SECONDS[entry.timeframe] ?? 900,
        candles: closed,
        trendSeries: computeCausalStructureTrendSeries(closed, swings),
        swings,
      };
    })
    .filter((h) => h.candles.length >= 20);

  const htfDirectionTracker = prepareCausalHtfDirectionTracker({
    baseTimeframe: timeframe,
    baseCandles: closedCandles,
    dailyCandles,
    mtfCandles,
  });
  const incrementalResume =
    prefixMatchesCache && cachedEntry && closedCandles.length > cachedEntry.closedLen
      ? cachedEntry
      : null;

  const overextensionStats: CausalOverextensionStats = incrementalResume
    ? structuredClone(incrementalResume.overextensionStats)
    : {
        counterTrendRejected: 0,
        priceOverextendedRejected: 0,
        stopDistanceTooWideRejected: 0,
        limitFillRejected: 0,
        pullbackWatchesCreated: 0,
        groupedImpulseEvents: 0,
        duplicateZonesSuppressed: 0,
      };

  // Precompute UTC day summaries from dailyCandles or closedCandles (used ONLY once a day is strictly completed)
  const dayBuckets = new Map<string, Candle[]>();
  const sourceForDays = dailyCandles.length >= 5 ? dailyCandles.filter((c) => c.isClosed) : closedCandles;
  const usingDailyFeed = dailyCandles.length >= 5;
  for (const c of sourceForDays) {
    const dk = getUtcDayKey(c.time);
    const arr = dayBuckets.get(dk) ?? [];
    arr.push(c);
    dayBuckets.set(dk, arr);
  }
  const allDaySummaries: CompletedDaySummary[] = [];
  for (const dk of Array.from(dayBuckets.keys()).sort()) {
    const bars = dayBuckets.get(dk)!;
    const prof = usingDailyFeed
      ? { poc: (bars[0].high + bars[0].low + bars[0].close) / 3, vah: bars[0].high, val: bars[0].low }
      : computeCausalProfileSlice(bars, 24);
    allDaySummaries.push({
      dayKey: dk,
      startSec: bars[0].time,
      open: bars[0].open,
      high: Math.max(...bars.map((b) => b.high)),
      low: Math.min(...bars.map((b) => b.low)),
      close: bars[bars.length - 1].close,
      poc: prof.poc,
      vah: prof.vah,
      val: prof.val,
    });
  }

  // Track active breakouts & pullback watches keyed by impulseEventId (and checked by canonical level key)
  const activeBreakouts: Map<string, CausalActiveBreakout> = incrementalResume
    ? structuredClone(incrementalResume.activeBreakouts)
    : new Map<string, CausalActiveBreakout>();
  const isZoneCoveredByActiveBreakout = (zone: AdvancedSRZone): boolean => {
    const zId = zone.id;
    const cKey = getCanonicalZoneKey(symbol, timeframe, zone.midpoint);
    if (activeBreakouts.has(zId) || activeBreakouts.has(cKey)) return true;
    for (const bo of activeBreakouts.values()) {
      if (bo.zoneIds.includes(zId) || bo.canonicalKeys.includes(cKey)) return true;
    }
    return false;
  };
  const lastBounceIdxByZone: Map<string, number> = incrementalResume
    ? structuredClone(incrementalResume.lastBounceIdxByZone)
    : new Map<string, number>();
  const zoneDirSlCooldownUntilIdx: Map<string, number> = incrementalResume
    ? structuredClone(incrementalResume.zoneDirSlCooldownUntilIdx)
    : new Map<string, number>();
  const openTradesForCausalCooldown: Array<{ zoneDirKey: string; record: SRSignalHistoryRecord }> =
    incrementalResume
      ? structuredClone(incrementalResume.openTradesForCausalCooldown)
      : [];

  const getCausalMtfConsensus = (barIdx: number, barTime: number): 'bullish' | 'bearish' | 'consolidation' => {
    let bull = 0;
    let bear = 0;
    let availableLanes = 0;
    let h1Trend: 'bullish' | 'bearish' | 'consolidation' | null = null;
    let h4Trend: 'bullish' | 'bearish' | 'consolidation' | null = null;
    for (const laneTf of laneTfs) {
      if (laneTf === timeframe) {
        availableLanes++;
        const tr = activeTrendSeries[barIdx];
        const w = laneWeight(laneTf);
        if (tr === 'bullish') bull += w;
        else if (tr === 'bearish') bear += w;
        continue;
      }
      const prep = htfPrepared.find((h) => h.timeframe === laneTf);
      if (!prep) continue;
      let lo = 0;
      let hi = prep.candles.length - 1;
      let best = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (prep.candles[mid].time + prep.tfSec <= barTime + barSec) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (best >= 24) {
        availableLanes++;
        const tr = prep.trendSeries[best];
        const w = laneWeight(laneTf);
        if (tr === 'bullish') bull += w;
        else if (tr === 'bearish') bear += w;
        if (timeframe === '5m' || timeframe === '15m') {
          if (laneTf === '1H' && tr !== 'consolidation') h1Trend = tr;
          if (laneTf === '4H' && tr !== 'consolidation') h4Trend = tr;
        }
      }
    }
    if (availableLanes === 0) return activeTrendSeries[barIdx];
    const rawConsensus: 'bullish' | 'bearish' | 'consolidation' =
      bull >= bear + 1.5
        ? 'bullish'
        : bear >= bull + 1.5
          ? 'bearish'
          : bull > bear
            ? 'bullish'
            : bear > bull
              ? 'bearish'
              : activeTrendSeries[barIdx];
    if ((timeframe === '5m' || timeframe === '15m') && h1Trend && h4Trend && h1Trend !== h4Trend) {
      return 'consolidation';
    }
    const htfAnchorTrend = h4Trend ?? h1Trend;
    // Prevent short-term 5m/15m whipsaw bounces from overriding a clear opposing 1H/4H anchor
    if ((timeframe === '5m' || timeframe === '15m') && htfAnchorTrend && rawConsensus !== htfAnchorTrend) {
      return 'consolidation';
    }
    return rawConsensus;
  };

  let cachedZones: AdvancedSRZone[] = incrementalResume
    ? structuredClone(incrementalResume.cachedZones)
    : [];
  let lastZoneRebuildIdx = incrementalResume ? incrementalResume.lastZoneRebuildIdx : -100;
  let lastZoneDayKey = incrementalResume ? incrementalResume.lastZoneDayKey : '';
  let currentDayOpen: number | null = incrementalResume ? incrementalResume.currentDayOpen : null;
  let currentDayOpenTime: number | null = incrementalResume ? incrementalResume.currentDayOpenTime : null;
  let currentWeekOpen: number | null = incrementalResume ? incrementalResume.currentWeekOpen : null;
  let currentWeekOpenTime: number | null = incrementalResume ? incrementalResume.currentWeekOpenTime : null;
  let lastWeekStart = incrementalResume ? incrementalResume.lastWeekStart : -1;
  let seenSwingPtr = incrementalResume ? incrementalResume.seenSwingPtr : 0;
  if (!incrementalResume) {
    while (seenSwingPtr < activeSwings.length && activeSwings[seenSwingPtr].confirmTime <= closedCandles[warmupBars - 1].time) {
      seenSwingPtr++;
    }
  }

  const emittedCandidates: Array<{ setup: SmartTradeSetupAlert; entryIdx: number; marker: BreakoutRetestMarker }> =
    incrementalResume ? structuredClone(incrementalResume.emittedCandidates) : [];
  const contextMarkers: BreakoutRetestMarker[] =
    incrementalResume ? structuredClone(incrementalResume.contextMarkers) : [];
  const rejectedSetups: SRRejectedSetup[] =
    incrementalResume ? structuredClone(incrementalResume.rejectedSetups) : [];
  const tfMs = barSec * 1000;

  // Strictly causal incremental trendline state machine (prefix-invariant at every bar `i`)
  const tlConfirmedHighs: Array<{ index: number; time: number; price: number; confirmIdx: number; confirmTime: number }> =
    incrementalResume ? structuredClone(incrementalResume.tlConfirmedHighs) : [];
  const tlConfirmedLows: Array<{ index: number; time: number; price: number; confirmIdx: number; confirmTime: number }> =
    incrementalResume ? structuredClone(incrementalResume.tlConfirmedLows) : [];
  const seenTlPivotKeys: Set<string> = incrementalResume
    ? structuredClone(incrementalResume.seenTlPivotKeys)
    : new Set<string>();
  const causalTrendlines: CausalTrendlineTrackerEntry[] = incrementalResume
    ? structuredClone(incrementalResume.causalTrendlines)
    : [];
  let causalTlSwingPtr = incrementalResume ? incrementalResume.causalTlSwingPtr : 0;
  const consumedBreakIds: Set<string> = incrementalResume
    ? structuredClone(incrementalResume.consumedBreakIds)
    : new Set<string>();
  const breakLookbackSec = barSec * 24;

  const stepCausalTrendlines = (
    barIdx: number,
    emitSignals: boolean,
    barZones: AdvancedSRZone[],
    barTrend: 'bullish' | 'bearish' | 'consolidation',
    barVolRatio: number | null,
    isChopBar: boolean
  ) => {
    const c = closedCandles[barIdx];
    const barAtr = atrSeries[barIdx];
    const barRange = Math.max(1e-8, c.high - c.low);
    const barBody = Math.abs(c.close - c.open);
    const barBodyRatio = barBody / barRange;
    const barRetestTol = barAtr * config.retestToleranceAtr;
    const barBreakoutBuffer = barAtr * config.breakoutCloseBufferAtr;
    const tlMinTouches = Math.max(2, settings.trendlineMinTouches);
    const tlTol = Math.max(1e-8, barAtr * Math.max(0.18, settings.zoneTouchToleranceAtr));

    while (causalTlSwingPtr < activeSwings.length && activeSwings[causalTlSwingPtr].confirmIdx <= barIdx) {
      const sw = activeSwings[causalTlSwingPtr];
      causalTlSwingPtr++;
      const pKey = `${sw.kind}:${sw.candleIndex}`;
      if (seenTlPivotKeys.has(pKey)) continue;
      seenTlPivotKeys.add(pKey);

      const pivotObj = {
        index: sw.candleIndex,
        time: sw.candleTime,
        price: sw.price,
        confirmIdx: sw.confirmIdx,
        confirmTime: sw.confirmTime,
      };
      const pool = sw.kind === 'high' ? tlConfirmedHighs : tlConfirmedLows;
      const tlKind: Trendline['kind'] = sw.kind === 'high' ? 'bearish_resistance' : 'bullish_support';
      const recentStart = Math.max(0, pool.length - 8);
      for (let pIdx = pool.length - 1; pIdx >= recentStart; pIdx--) {
        const entry = createCausalTrendlinePair({
          candles: closedCandles,
          p1: pool[pIdx],
          p2: pivotObj,
          kind: tlKind,
          atrAtConfirm: atrSeries[sw.confirmIdx] ?? barAtr,
          symbol,
          timeframe,
          settings,
        });
        if (!entry) continue;
        const projNew = entry.trendline.p1Price + entry.slopePerBar * (barIdx - entry.p1Idx);
        const dup = causalTrendlines.some((existing) => {
          if (existing.kind !== entry.kind || existing.invalidatedAt !== null) return false;
          const projOld = existing.trendline.p1Price + existing.slopePerBar * (barIdx - existing.p1Idx);
          return Math.abs(projOld - projNew) < barAtr * 0.85 && Math.abs(existing.p1Idx - entry.p1Idx) < 12;
        });
        if (!dup) {
          causalTrendlines.push(entry);
          const sameKindActive = causalTrendlines.filter((t) => t.kind === tlKind && t.invalidatedAt === null);
          if (sameKindActive.length > 6) {
            const oldest = sameKindActive[0];
            oldest.invalidatedAt = c.time;
            oldest.trendline.status = 'invalidated';
            oldest.trendline.invalidationTime = c.time;
          }
        }
      }
      pool.push(pivotObj);
    }

    for (const tlEntry of causalTrendlines) {
      if (tlEntry.invalidatedAt !== null || barIdx <= tlEntry.confirmIdx) continue;
      const linePrice = tlEntry.trendline.p1Price + tlEntry.slopePerBar * (barIdx - tlEntry.p1Idx);
      const tlLabel = tlEntry.kind === 'bullish_support' ? 'Ascending Support TL' : 'Descending Resistance TL';

      const findMatchedSrZone = (): AdvancedSRZone | null => {
        if (barZones.length === 0) return null;
        return (
          barZones.find(
            (z) =>
              z.status !== 'Invalidated' &&
              ((linePrice >= z.lower - barAtr * 0.35 && linePrice <= z.upper + barAtr * 0.35) ||
                Math.abs(linePrice - z.midpoint) <= barAtr * 0.85)
          ) ?? null
        );
      };

      if (tlEntry.breakoutIdx === null) {
        const expectedDir: SignalDirection = tlEntry.kind === 'bearish_resistance' ? 'BUY' : 'SELL';
        const isBuyBreak = expectedDir === 'BUY';
        const crossed = isBuyBreak
          ? c.close > linePrice + barBreakoutBuffer && c.close > c.open && barBodyRatio >= config.breakoutMinBodyRatio
          : c.close < linePrice - barBreakoutBuffer && c.close < c.open && barBodyRatio >= config.breakoutMinBodyRatio;
        const wickOnlyPoke = isBuyBreak
          ? c.high > linePrice + barAtr * 0.14 && c.close <= linePrice + barAtr * 0.04
          : c.low < linePrice - barAtr * 0.14 && c.close >= linePrice - barAtr * 0.04;

        if (!crossed) {
          const dist = tlEntry.kind === 'bullish_support' ? Math.abs(c.low - linePrice) : Math.abs(c.high - linePrice);
          const bodyRespected =
            tlEntry.kind === 'bullish_support'
              ? Math.min(c.open, c.close) >= linePrice - tlTol * 0.35
              : Math.max(c.open, c.close) <= linePrice + tlTol * 0.35;
          const lastTouchIdx = tlEntry.touchIndices[tlEntry.touchIndices.length - 1];
          if (barIdx - lastTouchIdx >= 4 && dist <= tlTol * 0.85 && bodyRespected) {
            tlEntry.touchIndices.push(barIdx);
            tlEntry.touchTimes.push(c.time);
            tlEntry.trendline.touches = tlEntry.touchTimes.length;
            if (tlEntry.trendline.touches >= tlMinTouches && tlEntry.trendline.status === 'provisional') {
              tlEntry.trendline.status = 'confirmed';
              tlEntry.trendline.confirmationTime = c.time;
            }
            const spanBonus = Math.min(24, (barIdx - tlEntry.p1Idx) * 0.25);
            tlEntry.trendline.qualityScore = Math.round(
              Math.max(20, Math.min(100, tlEntry.trendline.touches * 18 + 18 + spanBonus + 8))
            );
          }
          if (emitSignals && !isChopBar && wickOnlyPoke && tlEntry.trendline.touches >= tlMinTouches) {
            const matchedZone = findMatchedSrZone();
            const tlStrength: 'Strong' | 'Weak' =
              tlEntry.trendline.touches >= 3 &&
              (tlEntry.trendline.qualityScore ?? 0) >= 75 &&
              (!matchedZone || matchedZone.tier === 'S' || matchedZone.tier === 'A')
                ? 'Strong'
                : 'Weak';
            contextMarkers.push({
              id: `${symbol}:${timeframe}:mk:tlsweep:${tlEntry.trendline.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'false_breakout_sweep',
              direction: isBuyBreak ? 'SELL' : 'BUY',
              sourceType: 'trendline',
              sourceId: tlEntry.trendline.id,
              sourceLabel: tlLabel,
              levelStrength: tlStrength,
              stage: 'APPROACH',
              time: c.time,
              price: roundPrice(isBuyBreak ? c.high : c.low, c.close),
              levelPrice: roundPrice(linePrice, c.close),
              volumeRatio: barVolRatio,
              bodyRatio: Number(barBodyRatio.toFixed(2)),
              paConfirmation: 'Trendline Wick Sweep Filtered',
              mtfTrend: barTrend,
              structureContext: `${barTrend.toUpperCase()} (Causal TL)`,
              confluenceScore: 42,
              detail: `Filtered wick-only break against ${tlLabel}`,
            });
          }
        } else {
          tlEntry.breakoutIdx = barIdx;
          tlEntry.breakoutTime = c.time;
          tlEntry.trendline.breakoutTime = c.time;
          const isConfirmedTl = tlEntry.trendline.touches >= tlMinTouches;
          if (isConfirmedTl) {
            tlEntry.trendline.status = 'broken';
            const paMatch = findCausalPaPattern(closedCandles, barIdx, expectedDir);
            const paText = paMatch?.label ?? `Trendline ${expectedDir} Close`;
            const matchedZone = findMatchedSrZone();
            const tlStrength: 'Strong' | 'Weak' =
              tlEntry.trendline.touches >= 3 &&
              (tlEntry.trendline.qualityScore ?? 0) >= 75 &&
              (!matchedZone || matchedZone.tier === 'S' || matchedZone.tier === 'A')
                ? 'Strong'
                : 'Weak';
            if (emitSignals && !isChopBar) {
              contextMarkers.push({
                id: `${symbol}:${timeframe}:mk:tlbo:${tlEntry.trendline.id}:${c.time}`,
                symbol,
                timeframe,
                kind: 'tl_breakout',
                direction: expectedDir,
                sourceType: matchedZone ? 'confluence' : 'trendline',
                sourceId: tlEntry.trendline.id,
                sourceLabel: matchedZone ? `${tlLabel} + ${matchedZone.label}` : tlLabel,
                levelStrength: tlStrength,
                stage: 'BREAKOUT_CONFIRMED',
                retestOutcome: 'pending',
                time: c.time,
                price: roundPrice(c.close, c.close),
                levelPrice: roundPrice(linePrice, c.close),
                volumeRatio: barVolRatio,
                bodyRatio: Number(barBodyRatio.toFixed(2)),
                paConfirmation: paText,
                mtfTrend: barTrend,
                structureContext: `${barTrend.toUpperCase()} (Causal TL)`,
                confluenceScore: Math.min(95, 56 + (tlStrength === 'Strong' ? 12 : 6) + (matchedZone ? 10 : 0)),
                detail: `${tlLabel} broken (${paText})`,
              });
            }
            tlEntry.activeBreak = {
              idx: barIdx,
              direction: expectedDir,
              linePrice,
              volumeRatio: barVolRatio,
              bodyRatio: barBodyRatio,
              paLabel: paText,
            };
          }
        }
        continue;
      }

      if (tlEntry.activeBreak) {
        const ab = tlEntry.activeBreak;
        const barsSince = barIdx - ab.idx;
        if (barsSince > config.retestMaxBars) {
          tlEntry.activeBreak = null;
        } else {
          const isBuy = ab.direction === 'BUY';
          const failed = isBuy ? c.close < linePrice - barAtr * 0.28 : c.close > linePrice + barAtr * 0.28;
          const matchedZone = findMatchedSrZone();
          const tlTier: SRZoneTier | 'TL' = matchedZone?.tier ?? 'TL';
          const tlStrength: 'Strong' | 'Weak' =
            tlEntry.trendline.touches >= 3 &&
            (tlEntry.trendline.qualityScore ?? 0) >= 75 &&
            (!matchedZone || matchedZone.tier === 'S' || matchedZone.tier === 'A')
              ? 'Strong'
              : 'Weak';

          if (failed) {
            if (emitSignals) {
              contextMarkers.push({
                id: `${symbol}:${timeframe}:mk:tlretfail:${tlEntry.trendline.id}:${c.time}`,
                symbol,
                timeframe,
                kind: 'tl_retest_failed',
                direction: ab.direction,
                sourceType: matchedZone ? 'confluence' : 'trendline',
                sourceId: tlEntry.trendline.id,
                sourceLabel: tlLabel,
                levelStrength: tlStrength,
                stage: 'BREAKOUT_CONFIRMED',
                retestOutcome: 'failed',
                time: c.time,
                price: roundPrice(c.close, c.close),
                levelPrice: roundPrice(linePrice, c.close),
                volumeRatio: barVolRatio,
                bodyRatio: Number(barBodyRatio.toFixed(2)),
                paConfirmation: 'TL Retest Failed',
                mtfTrend: barTrend,
                structureContext: `${barTrend.toUpperCase()} (Causal TL)`,
                confluenceScore: 34,
                detail: `${tlLabel} retest failed back across trendline`,
              });
            }
            tlEntry.activeBreak = null;
            tlEntry.invalidatedAt = c.time;
            tlEntry.trendline.status = 'invalidated';
            tlEntry.trendline.invalidationTime = c.time;
            continue;
          }

          const touchedTl = isBuy
            ? c.low <= linePrice + barRetestTol && c.low >= linePrice - barRetestTol * 0.75
            : c.high >= linePrice - barRetestTol && c.high <= linePrice + barRetestTol * 0.75;

          if (touchedTl && emitSignals && !isChopBar) {
            const paMatch = findCausalPaPattern(closedCandles, barIdx, ab.direction);
            const conviction = getCandleConviction(c, ab.direction);
            const lowerWick = Math.min(c.open, c.close) - c.low;
            const upperWick = c.high - Math.max(c.open, c.close);
            const rejWickRatio = (isBuy ? lowerWick : upperWick) / barRange;
            const wickConfirm = rejWickRatio >= 0.36 && conviction.closeLocation >= 0.65;
            const strictBodyOrPin = isBuy
              ? (c.close > c.open && barBodyRatio >= 0.34) || (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68)
              : (c.close < c.open && barBodyRatio >= 0.34) || (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68);
            const retestVolOk = passesRetestVolumeOrPriceConviction({
              volRatio: barVolRatio,
              rejWickRatio,
              closeLocation: conviction.closeLocation,
              bodyRatio: barBodyRatio,
            });
            const paOk = !config.requirePaConfirmationOnRetest || Boolean(paMatch) || wickConfirm;
            const directionalHold = isBuy
              ? c.close > linePrice + barAtr * 0.02 && strictBodyOrPin
              : c.close < linePrice - barAtr * 0.02 && strictBodyOrPin;

            if (directionalHold && conviction.hasStrongConviction && retestVolOk && paOk) {
              const tlZoneDirKey = `${tlEntry.trendline.id}:${ab.direction}`;
              const tlSlCooldown = zoneDirSlCooldownUntilIdx.get(tlZoneDirKey) ?? -1;
              if (
                barIdx >= tlSlCooldown &&
                !openTradesForCausalCooldown.some((ot) => ot.zoneDirKey === tlZoneDirKey)
              ) {
                const paText = paMatch?.label ?? (wickConfirm ? 'Wick Rejection Retest' : 'Trendline Flip Retest Hold');
                const htfAlign = classifyHtfAlignment(ab.direction, barTrend);
                const mtfMatch = (isBuy && barTrend === 'bullish') || (!isBuy && barTrend === 'bearish');
                const tlStruct = findUnconsumedCausalStructureBreak({
                  breaks: causalStructureBreaks,
                  consumedIds: consumedBreakIds,
                  direction: ab.direction,
                  barTime: c.time,
                  lookbackSec: breakLookbackSec,
                });
                const tierIncluded = config.includeWeakLevels || (tlStrength === 'Strong' && tlTier !== 'B' && tlTier !== 'C');
                const bandLow = linePrice - barAtr * 0.2;
                const bandHigh = linePrice + barAtr * 0.2;
                const targets = computeCausalTargets({
                  direction: ab.direction,
                  entryPrice: c.close,
                  boundaryLow: bandLow,
                  boundaryHigh: bandHigh,
                  retestWickExtreme: isBuy ? c.low : c.high,
                  atr: barAtr,
                  zones: barZones,
                  minRiskReward: config.minRiskReward,
                  referencePrice: c.close,
                });
                const barRegimeFeat = regimeSeries.length > barIdx ? regimeSeries[barIdx] : null;
                const spreadScale = barRegimeFeat?.regime === 'High Volatility' ? 1.2 : 1.0;
                const tlCost = isCostRatioAcceptable(
                  symbol,
                  timeframe,
                  targets.entryPrice,
                  targets.stopLoss,
                  targets.tp1,
                  minNetRR,
                  spreadScale
                );
                const tlRegOk =
                  !barRegimeFeat ||
                  barIdx < 35 ||
                  isRegimeCompatibleForSR({
                    regime: barRegimeFeat.regime,
                    setupKind: 'trendline_retest',
                    timeframe,
                    adx: barRegimeFeat.adx,
                    efficiencyRatio: barRegimeFeat.efficiencyRatio,
                  }).allowed;
                const tlHtfCtx = htfDirectionTracker.getDirectionAt(c.time, barSec, ab.direction);
                const tlHtfAlign = classifyOverextensionTrendAlignment(ab.direction, tlHtfCtx);
                const tlDistAtr = isBuy
                  ? Math.max(0, c.close - bandHigh) / Math.max(1e-8, barAtr)
                  : Math.max(0, bandLow - c.close) / Math.max(1e-8, barAtr);
                const tlIndep = isTrendAware
                  ? validateOverextendedSetupIndependent({
                      symbol,
                      timeframe,
                      direction: ab.direction,
                      bar: c,
                      atr: barAtr,
                      boundaryLow: bandLow,
                      boundaryHigh: bandHigh,
                      entryPrice: targets.entryPrice,
                      entryZone: targets.entryZone,
                      stopLoss: targets.stopLoss,
                      tp1: targets.tp1,
                      tp2: targets.tp2,
                      blockedBeforeTp1: targets.blockedBeforeTp1,
                      minNetRiskReward: minNetRR,
                      volatilitySpreadScale: spreadScale,
                      maxExtensionAtr: 1.85,
                      maxStopAtr: 2.5,
                      requireLimitZoneTouch: true,
                      htfContext: tlHtfCtx,
                      allowCounterTrend: !(tlHtfAlign === 'counter_trend' && tlDistAtr > 1.25),
                    })
                  : null;

                const passedAll =
                  tierIncluded &&
                  (!config.requireMtfAlignment || mtfMatch) &&
                  !targets.isOverextended &&
                  !targets.blockedBeforeTp1 &&
                  tlCost.ok &&
                  tlRegOk &&
                  (!isTrendAware || Boolean(tlIndep?.ok));

                if (passedAll) {
                  if (tlStruct.breakEvent) consumedBreakIds.add(tlStruct.breakEvent.id);
                  const netCalc = computeNetRiskReward({
                    entryPrice: targets.entryPrice,
                    stopLoss: targets.stopLoss,
                    tp1: targets.tp1,
                    tp2: targets.tp2,
                    costR: tlCost.costR,
                  });
                  const breakdown = computeOrthogonalSRScoreBreakdown({
                    zoneTier: tlTier,
                    zoneRole: matchedZone ? 'major' : 'minor',
                    mtfCount: matchedZone ? 2 : 1,
                    htfAlignment: htfAlign,
                    structureAligned: mtfMatch || tlStruct.hasConfirmedBreak,
                    hasConfirmedBosOrChoch: tlStruct.hasConfirmedBreak,
                    isChochOrMssReversal: tlStruct.isChochOrMss,
                    hasTrendlineConfluence: true,
                    hasPaConfirmation: true,
                    paScoreBoost: paMatch?.scoreBoost ?? 5,
                    bodyRatio: barBodyRatio,
                    closeLocation: conviction.closeLocation,
                    volumeRatio: barVolRatio ?? ab.volumeRatio,
                    regime: barRegimeFeat?.regime,
                    setupKind: 'trendline_retest',
                    estimatedCostR: tlCost.costR,
                    netRiskRewardRatio: netCalc.netRR1,
                    clearRoomRR: targets.clearRoomRR,
                  });
                  const tlConfObj: TrendlineSRConfluence | null = matchedZone
                    ? {
                        id: `${symbol}:${timeframe}:tlconf:${tlEntry.trendline.id}:${matchedZone.id}`,
                        symbol,
                        timeframe,
                        trendlineId: tlEntry.trendline.id,
                        trendlineKind: tlEntry.kind,
                        trendlineStatus: tlEntry.trendline.status,
                        srZoneId: matchedZone.id,
                        srLabel: matchedZone.label,
                        srKind: matchedZone.kind,
                        srTier: matchedZone.tier,
                        projectedPrice: roundPrice(linePrice, c.close),
                        distanceAtr: Number((Math.abs(linePrice - matchedZone.midpoint) / Math.max(1e-8, barAtr)).toFixed(2)),
                        hasBreakoutConfluence: true,
                        scoreBoost: 14,
                      }
                    : null;
                  const boTimeSec = closedCandles[ab.idx].time;
                  const tlSetup: SmartTradeSetupAlert = stampSetupEligibility({
                    id: `${symbol}:${timeframe}:causal:${tlEntry.trendline.id}:${ab.direction}:RETEST_CONFIRMED:${c.time}`,
                    dedupeKey: `${symbol}:${timeframe}:${tlEntry.trendline.id}:${ab.direction}:RETEST_CONFIRMED:${boTimeSec}`,
                    symbol,
                    timeframe,
                    direction: ab.direction,
                    stage: 'RETEST_CONFIRMED',
                    status: 'TRIGGERED',
                    setupKind: 'trendline_retest',
                    retestOutcome: 'confirmed',
                    sourceType: tlConfObj ? 'confluence' : 'trendline',
                    sourceId: tlEntry.trendline.id,
                    sourceLabel: tlConfObj ? `${tlLabel} + ${tlConfObj.srLabel}` : tlLabel,
                    levelStrength: tlStrength,
                    levelTier: tlTier,
                    zoneRole: tlConfObj ? 'major' : 'minor',
                    htfAlignment: htfAlign,
                    sessionName: classifyTradingSessionBucket(c.time),
                    entryZone: targets.entryZone,
                    entryPrice: targets.entryPrice,
                    stopLoss: targets.stopLoss,
                    tp1: targets.tp1,
                    tp2: targets.tp2,
                    riskRewardRatio: targets.riskRewardRatio,
                    tp2RiskReward: targets.tp2RiskReward,
                    netRiskRewardRatio: netCalc.netRR1,
                    netTp2RiskReward: netCalc.netRR2,
                    confluenceScore: breakdown.netTotal,
                    scoreBreakdown: breakdown,
                    confirmationStatusLabel: isTrendAware
                      ? `SETUP CONFIRMED — ${ab.direction} Trendline Retest Ready`
                      : `${ab.direction} Trendline Retest Confirmed`,
                    confirmationDetails: [`${tlLabel} (${tlEntry.trendline.touches} touches)`, `PA: ${paText}`, `Net R:R 1:${netCalc.netRR1.toFixed(2)}`],
                    obstructionWarning: targets.obstructionWarning,
                    marketStructureContext: `${barTrend.toUpperCase()} (Causal TL)`,
                    mtfTrend: barTrend,
                    paPattern: paText,
                    volumeRatio: barVolRatio ?? ab.volumeRatio,
                    hasTrendlineConfluence: true,
                    marketRegime: barRegimeFeat?.regime,
                    estimatedCostR: tlCost.costR,
                    executionEntryAnchor: 'CANDLE_CLOSE',
                    ...(isTrendAware && tlIndep
                      ? {
                          overextensionReason: 'SETUP CONFIRMED' as OverextensionReasonCode,
                          htfDirectionContext: tlHtfCtx,
                          stopDistanceAtr: tlIndep.stopDistanceAtr,
                          extensionDistanceAtr: tlIndep.extensionDistanceAtr,
                          limitFillValidated: tlIndep.limitFillValidated,
                          limitFillPrice: tlIndep.limitFillPrice,
                        }
                      : {}),
                    breakoutTime: boTimeSec * 1000,
                    retestTime: c.time * 1000,
                    detectedAt: boTimeSec * 1000,
                    updatedAt: c.time * 1000,
                    triggeredAt: c.time * 1000,
                    expiredAt: null,
                  });
                  const tlMarker: BreakoutRetestMarker = {
                    id: `${symbol}:${timeframe}:mk:tlretok:${tlEntry.trendline.id}:${c.time}`,
                    symbol,
                    timeframe,
                    kind: 'tl_retest_confirmed',
                    direction: ab.direction,
                    sourceType: tlConfObj ? 'confluence' : 'trendline',
                    sourceId: tlEntry.trendline.id,
                    sourceLabel: tlConfObj ? `${tlLabel} + ${tlConfObj.srLabel}` : tlLabel,
                    levelStrength: tlStrength,
                    stage: 'RETEST_CONFIRMED',
                    retestOutcome: 'confirmed',
                    time: c.time,
                    price: roundPrice(isBuy ? c.low : c.high, c.close),
                    levelPrice: roundPrice(linePrice, c.close),
                    volumeRatio: barVolRatio ?? ab.volumeRatio,
                    bodyRatio: Number(barBodyRatio.toFixed(2)),
                    paConfirmation: paText,
                    mtfTrend: barTrend,
                    structureContext: `${barTrend.toUpperCase()} (Causal TL)`,
                    confluenceScore: breakdown.netTotal,
                    detail: `${tlLabel} retest confirmed (${paText})`,
                  };
                  emittedCandidates.push({ setup: tlSetup, entryIdx: barIdx, marker: tlMarker });
                  openTradesForCausalCooldown.push({
                    zoneDirKey: tlZoneDirKey,
                    record: buildSRSignalRecordFromSetup(tlSetup, 'candle_replay'),
                  });
                } else if (isTrendAware && tlIndep && !tlIndep.ok) {
                  if (tlIndep.reasonCode === 'COUNTER-TREND REJECTED') overextensionStats.counterTrendRejected++;
                  else if (tlIndep.reasonCode === 'STOP DISTANCE TOO WIDE') overextensionStats.stopDistanceTooWideRejected++;
                  else if (tlIndep.reasonCode === 'PRICE OVEREXTENDED') {
                    overextensionStats.priceOverextendedRejected++;
                    if (!tlIndep.limitFillValidated) overextensionStats.limitFillRejected++;
                  }
                  rejectedSetups.push({
                    id: `crej:tl:${tlEntry.trendline.id}:${c.time}`,
                    symbol,
                    timeframe,
                    direction: ab.direction,
                    setupKind: 'trendline_retest',
                    sourceLabel: tlLabel,
                    time: c.time,
                    price: targets.entryPrice,
                    score: 0,
                    reason: tlIndep.detailReason ?? tlIndep.reasonCode,
                    overextensionReason: tlIndep.reasonCode,
                    htfDirectionContext: tlHtfCtx,
                    stopDistanceAtr: tlIndep.stopDistanceAtr,
                    extensionDistanceAtr: tlIndep.extensionDistanceAtr,
                    category: tlIndep.rejectionCategory ?? 'confirmation',
                  });
                }
              }
              tlEntry.retestTime = c.time;
              tlEntry.trendline.retestTime = c.time;
              tlEntry.trendline.status = 'retested';
              tlEntry.activeBreak = null;
              continue;
            }
          }
        }
      }

      if (tlEntry.breakoutIdx !== null) {
        if (
          (tlEntry.kind === 'bullish_support' && c.close > linePrice + barAtr * 1.35) ||
          (tlEntry.kind === 'bearish_resistance' && c.close < linePrice - barAtr * 1.35) ||
          (tlEntry.retestTime === null && barIdx - tlEntry.breakoutIdx > 32)
        ) {
          tlEntry.invalidatedAt = c.time;
          tlEntry.activeBreak = null;
          tlEntry.trendline.status = 'invalidated';
          tlEntry.trendline.invalidationTime = c.time;
        }
      }
    }
  };

  if (!incrementalResume) {
    for (let preIdx = 15; preIdx < warmupBars; preIdx++) {
      stepCausalTrendlines(preIdx, false, [], activeTrendSeries[preIdx] ?? 'consolidation', null, false);
    }
  }

  const hasCausalCorridor = (barZones: AdvancedSRZone[], price: number, atrVal: number): boolean => {
    const sup = barZones
      .filter((z) => z.status !== 'Invalidated' && z.kind === 'support' && z.upper <= price + atrVal * 0.5)
      .sort((a, b) => b.upper - a.upper)[0];
    const res = barZones
      .filter((z) => z.status !== 'Invalidated' && z.kind === 'resistance' && z.lower >= price - atrVal * 0.5)
      .sort((a, b) => a.lower - b.lower)[0];
    if (!sup || !res) return false;
    const widthAtr = (res.lower - sup.upper) / Math.max(1e-8, atrVal);
    return widthAtr >= 1.6 && widthAtr <= 6.5;
  };

  const loopStartIdx = incrementalResume ? incrementalResume.lastClosedIdx + 1 : warmupBars;
  for (let i = loopStartIdx; i <= lastClosedIdx; i++) {
    const c = closedCandles[i];
    const prev = closedCandles[i - 1];
    const safeAtr = atrSeries[i];

    // Causally advance open tracked trades at bar `i` so a stopped-out zone enters cooldown strictly after SL occurs
    for (let tIdx = openTradesForCausalCooldown.length - 1; tIdx >= 0; tIdx--) {
      const ot = openTradesForCausalCooldown[tIdx];
      const graded = gradeSRSignalAgainstCandles(ot.record, [c], 'candle_replay');
      ot.record = graded.record;
      if (ot.record.outcome === 'SL_HIT') {
        zoneDirSlCooldownUntilIdx.set(ot.zoneDirKey, i + 24);
        openTradesForCausalCooldown.splice(tIdx, 1);
      } else if (
        ot.record.outcome === 'TP2_HIT' ||
        ot.record.outcome === 'BE_AFTER_TP1' ||
        ot.record.outcome === 'EXPIRED' ||
        ot.record.outcome === 'MISSED' ||
        ot.record.outcome === 'CANCELLED_INVALIDATED'
      ) {
        openTradesForCausalCooldown.splice(tIdx, 1);
      }
    }

    const dayKey = getUtcDayKey(c.time);
    const weekStart = getUtcWeekStartSec(c.time);

    if (dayKey !== lastZoneDayKey) {
      currentDayOpen = c.open;
      currentDayOpenTime = c.time;
    }
    if (weekStart !== lastWeekStart) {
      currentWeekOpen = c.open;
      currentWeekOpenTime = c.time;
      lastWeekStart = weekStart;
    }

    let newSwingConfirmed = false;
    while (seenSwingPtr < activeSwings.length && activeSwings[seenSwingPtr].confirmTime <= c.time) {
      seenSwingPtr++;
      newSwingConfirmed = true;
    }

    const prevTouchedCachedZone = cachedZones.some((z) => prev.low <= z.upper && prev.high >= z.lower);
    if (i - lastZoneRebuildIdx >= 4 || dayKey !== lastZoneDayKey || newSwingConfirmed || prevTouchedCachedZone) {
      const completedDays = allDaySummaries.filter((d) => d.dayKey < dayKey);
      cachedZones = buildCausalSRZonesAtBar({
        symbol,
        timeframe,
        closedCandles,
        barIdx: i,
        atr: safeAtr,
        activeSwings,
        htfSwings: htfPrepared.map((h) => ({ timeframe: h.timeframe, tfSec: h.tfSec, swings: h.swings })),
        completedDays,
        currentDayOpen,
        currentDayOpenTime,
        currentWeekOpen,
        currentWeekOpenTime,
      });
      lastZoneRebuildIdx = i;
      lastZoneDayKey = dayKey;
    }

    const zones = cachedZones;
    if (zones.length === 0) continue;

    const barRegimeFeat = regimeSeries.length > i ? regimeSeries[i] : null;
    const barTrend = getCausalMtfConsensus(i, c.time);
    const retestTol = safeAtr * config.retestToleranceAtr;
    const breakoutBuffer = safeAtr * config.breakoutCloseBufferAtr;

    const range = Math.max(1e-8, c.high - c.low);
    const body = Math.abs(c.close - c.open);
    const bodyRatio = body / range;

    let volSum = 0;
    let volCount = 0;
    for (let k = Math.max(0, i - 20); k < i; k++) {
      if (closedCandles[k].volume > 0) {
        volSum += closedCandles[k].volume;
        volCount++;
      }
    }
    const avgVol = volCount >= 5 ? volSum / volCount : 0;
    const volRatio = avgVol > 0 && c.volume > 0 ? Number((c.volume / avgVol).toFixed(2)) : null;

    const isChopBar = isLowEfficiencyChop(closedCandles, i, volRatio);
    stepCausalTrendlines(i, true, zones, barTrend, volRatio, isChopBar);

    if (isChopBar) {
      for (const [zk, bo] of activeBreakouts.entries()) {
        if (i - bo.idx > config.retestMaxBars) activeBreakouts.delete(zk);
      }
      continue;
    }

    const zoneIdsWithSignalThisBar = new Set<string>();

    // 1. Evaluate existing pending breakouts & pullback watches for retest confirmation or failure
    for (const [boKey, bo] of Array.from(activeBreakouts.entries())) {
      const zId = bo.zoneId;
      if (i - bo.idx > config.retestMaxBars) {
        activeBreakouts.delete(boKey);
        continue;
      }
      const matchedZone = zones.find((z) => z.id === zId) ?? zones.find((z) => Math.abs(z.midpoint - bo.zoneMidpoint) <= safeAtr * 0.6);
      const zoneTier: SRZoneTier = matchedZone?.tier ?? 'A';
      const levelStrength: 'Strong' | 'Weak' = zoneTier === 'S' || zoneTier === 'A' ? 'Strong' : 'Weak';
      const isBuy = bo.direction === 'BUY';
      const failedRetest = isBuy
        ? c.close < bo.zoneLower - breakoutBuffer
        : c.close > bo.zoneUpper + breakoutBuffer;

      if (failedRetest) {
        contextMarkers.push({
          id: `${symbol}:${timeframe}:mk:retfail:${zId}:${c.time}`,
          symbol,
          timeframe,
          kind: 'retest_failed',
          direction: bo.direction,
          sourceType: 'sr_zone',
          sourceId: zId,
          sourceLabel:
            bo.breachedLevels.length > 1
              ? `${matchedZone?.label ?? 'Causal S&R Zone'} (+${bo.breachedLevels.length - 1} grouped)`
              : matchedZone?.label ?? 'Causal S&R Zone',
          levelStrength,
          stage: 'BREAKOUT_CONFIRMED',
          retestOutcome: 'failed',
          time: c.time,
          price: roundPrice(c.close, c.close),
          levelPrice: roundPrice(bo.boundary, c.close),
          volumeRatio: volRatio,
          bodyRatio: Number(bodyRatio.toFixed(2)),
          paConfirmation: 'Failed to hold broken level',
          mtfTrend: barTrend,
          structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
          confluenceScore: 35,
          detail: `${matchedZone?.label ?? 'Causal S&R Zone'} ${bo.direction} retest failed`,
        });

        // Signal Type 5: FAILED BREAKOUT TRAP (`failed_breakout`)
        const trapDir: SignalDirection = isBuy ? 'SELL' : 'BUY';
        const trapConviction = getCandleConviction(c, trapDir);
        const trapPa = findCausalPaPattern(closedCandles, i, trapDir);
        const trapCanonicalKey = bo.canonicalKey ?? getCanonicalZoneKey(symbol, timeframe, bo.zoneMidpoint);
        const trapZoneDirKey = `${trapCanonicalKey}:${trapDir}`;
        const trapSlCooldown = zoneDirSlCooldownUntilIdx.get(trapZoneDirKey) ?? -1;
        const trapHtfAlign = classifyHtfAlignment(trapDir, barTrend);
        if (
          i - bo.idx <= 5 &&
          i >= trapSlCooldown &&
          !openTradesForCausalCooldown.some((ot) => ot.zoneDirKey === trapZoneDirKey) &&
          (config.includeWeakLevels || levelStrength === 'Strong') &&
          trapConviction.hasStrongConviction &&
          trapConviction.closeLocation >= 0.62 &&
          bodyRatio >= 0.36 &&
          (!config.requireMtfAlignment || trapHtfAlign === 'Aligned' || trapHtfAlign === 'Neutral')
        ) {
          const trapTargets = computeCausalTargets({
            direction: trapDir,
            entryPrice: c.close,
            boundaryLow: bo.zoneLower,
            boundaryHigh: bo.zoneUpper,
            retestWickExtreme: trapDir === 'BUY' ? Math.min(c.low, closedCandles[bo.idx].low) : Math.max(c.high, closedCandles[bo.idx].high),
            atr: safeAtr,
            zones,
            minRiskReward: config.minRiskReward,
            referencePrice: c.close,
          });
          const spreadScale = barRegimeFeat?.regime === 'High Volatility' ? 1.2 : 1.0;
          const trapCost = isCostRatioAcceptable(
            symbol,
            timeframe,
            trapTargets.entryPrice,
            trapTargets.stopLoss,
            trapTargets.tp1,
            minNetRR,
            spreadScale
          );
          const trapRegimeOk =
            !barRegimeFeat ||
            i < 35 ||
            isRegimeCompatibleForSR({
              regime: barRegimeFeat.regime,
              setupKind: 'failed_breakout',
              timeframe,
              adx: barRegimeFeat.adx,
              efficiencyRatio: barRegimeFeat.efficiencyRatio,
            }).allowed;

          const trapHtfCtx = htfDirectionTracker.getDirectionAt(c.time, barSec, trapDir);
          const trapIndep = isTrendAware
            ? validateOverextendedSetupIndependent({
                symbol,
                timeframe,
                direction: trapDir,
                bar: c,
                atr: safeAtr,
                boundaryLow: bo.zoneLower,
                boundaryHigh: bo.zoneUpper,
                entryPrice: trapTargets.entryPrice,
                entryZone: trapTargets.entryZone,
                stopLoss: trapTargets.stopLoss,
                tp1: trapTargets.tp1,
                tp2: trapTargets.tp2,
                blockedBeforeTp1: trapTargets.blockedBeforeTp1,
                minNetRiskReward: minNetRR,
                volatilitySpreadScale: spreadScale,
                maxExtensionAtr: 1.85,
                maxStopAtr: 2.5,
                requireLimitZoneTouch: false,
                htfContext: trapHtfCtx,
                allowCounterTrend: false,
              })
            : null;

          const trapPassed = isTrendAware
            ? Boolean(trapIndep?.ok) && !trapTargets.isOverextended && !trapTargets.blockedBeforeTp1 && trapCost.ok && trapRegimeOk
            : !trapTargets.isOverextended && !trapTargets.blockedBeforeTp1 && trapCost.ok && trapRegimeOk;

          if (trapPassed) {
            const trapStruct = findUnconsumedCausalStructureBreak({
              breaks: causalStructureBreaks,
              consumedIds: consumedBreakIds,
              direction: trapDir,
              barTime: c.time,
              lookbackSec: breakLookbackSec,
            });
            if (trapStruct.breakEvent) consumedBreakIds.add(trapStruct.breakEvent.id);
            const trapNet = computeNetRiskReward({
              entryPrice: trapTargets.entryPrice,
              stopLoss: trapTargets.stopLoss,
              tp1: trapTargets.tp1,
              tp2: trapTargets.tp2,
              costR: trapCost.costR,
            });
            const trapBreakdown = computeOrthogonalSRScoreBreakdown({
              zoneStrengthScore: matchedZone?.strengthScore ?? 75,
              zoneTier,
              zoneRole: matchedZone?.zoneRole ?? (levelStrength === 'Strong' ? 'major' : 'minor'),
              zoneFreshness: matchedZone?.freshness ?? 'Tested',
              mtfCount: matchedZone?.mtfCount ?? 1,
              htfAlignment: trapHtfAlign,
              structureAligned: trapHtfAlign === 'Aligned' || trapStruct.hasConfirmedBreak,
              hasConfirmedBosOrChoch: trapStruct.hasConfirmedBreak,
              isChochOrMssReversal: trapStruct.isChochOrMss || true,
              hasPaConfirmation: true,
              paScoreBoost: trapPa?.scoreBoost ?? 6,
              isSweepReclaim: true,
              bodyRatio,
              closeLocation: trapConviction.closeLocation,
              volumeRatio: volRatio,
              volumeBacked: matchedZone?.volumeBacked,
              regime: barRegimeFeat?.regime,
              setupKind: 'failed_breakout',
              estimatedCostR: trapCost.costR,
              netRiskRewardRatio: trapNet.netRR1,
              clearRoomRR: trapTargets.clearRoomRR,
            });
            const paText = `${trapDir === 'BUY' ? 'Bear Trap Reversal' : 'Bull Trap Reversal'}${trapPa ? ` · ${trapPa.label}` : ''}`;
            const trapSetup: SmartTradeSetupAlert = stampSetupEligibility({
              id: `${symbol}:${timeframe}:causal:${zId}:${trapDir}:FAILED_BO:${c.time}`,
              dedupeKey: `${symbol}:${timeframe}:${zId}:${trapDir}:RETEST_CONFIRMED:failed_bo:${c.time}`,
              symbol,
              timeframe,
              direction: trapDir,
              stage: 'RETEST_CONFIRMED',
              status: 'TRIGGERED',
              setupKind: 'failed_breakout',
              retestOutcome: 'confirmed',
              sourceType: 'sr_zone',
              sourceId: zId,
              sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
              levelStrength,
              levelTier: zoneTier,
              zoneRole: matchedZone?.zoneRole ?? (levelStrength === 'Strong' ? 'major' : 'minor'),
              zoneFreshness: matchedZone?.freshness,
              htfAlignment: trapHtfAlign,
              sessionName: classifyTradingSessionBucket(c.time),
              entryZone: trapTargets.entryZone,
              entryPrice: trapTargets.entryPrice,
              stopLoss: trapTargets.stopLoss,
              tp1: trapTargets.tp1,
              tp2: trapTargets.tp2,
              riskRewardRatio: trapTargets.riskRewardRatio,
              tp2RiskReward: trapTargets.tp2RiskReward,
              netRiskRewardRatio: trapNet.netRR1,
              netTp2RiskReward: trapNet.netRR2,
              confluenceScore: trapBreakdown.netTotal,
              scoreBreakdown: trapBreakdown,
              confirmationStatusLabel: isTrendAware
                ? `SETUP CONFIRMED — ${trapDir} Failed Breakout Trap`
                : `${trapDir} Failed Breakout Trap Reversal`,
              confirmationDetails: [`Causal ${zoneTier}-Tier Trap`, `PA: ${paText}`, `Net R:R 1:${trapNet.netRR1.toFixed(2)}`],
              obstructionWarning: trapTargets.obstructionWarning,
              marketStructureContext: `${barTrend.toUpperCase()} (Trap Reversal)`,
              mtfTrend: barTrend,
              paPattern: paText,
              volumeRatio: volRatio,
              hasTrendlineConfluence: false,
              marketRegime: barRegimeFeat?.regime,
              estimatedCostR: trapCost.costR,
              executionEntryAnchor: 'CANDLE_CLOSE',
              ...(isTrendAware && trapIndep
                ? {
                    overextensionReason: 'SETUP CONFIRMED' as OverextensionReasonCode,
                    htfDirectionContext: trapHtfCtx,
                    impulseEventId: bo.impulseEventId,
                    breachedLevels: bo.breachedLevels,
                    stopDistanceAtr: trapIndep.stopDistanceAtr,
                    extensionDistanceAtr: trapIndep.extensionDistanceAtr,
                    limitFillValidated: trapIndep.limitFillValidated,
                    limitFillPrice: trapIndep.limitFillPrice,
                  }
                : {}),
              breakoutTime: closedCandles[bo.idx].time * 1000,
              retestTime: c.time * 1000,
              detectedAt: closedCandles[bo.idx].time * 1000,
              updatedAt: c.time * 1000,
              triggeredAt: c.time * 1000,
              expiredAt: null,
            });
            const trapMarker: BreakoutRetestMarker = {
              id: `${symbol}:${timeframe}:mk:trap:${zId}:${c.time}`,
              symbol,
              timeframe,
              kind: 'bounce_confirmed',
              direction: trapDir,
              sourceType: 'sr_zone',
              sourceId: zId,
              sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
              levelStrength,
              stage: 'RETEST_CONFIRMED',
              retestOutcome: 'confirmed',
              time: c.time,
              price: roundPrice(trapDir === 'BUY' ? c.low : c.high, c.close),
              levelPrice: roundPrice(bo.boundary, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: paText,
              mtfTrend: barTrend,
              structureContext: `${barTrend.toUpperCase()} (Trap Reversal)`,
              confluenceScore: trapBreakdown.netTotal,
              detail: `${matchedZone?.label ?? 'Causal S&R Zone'} ${trapDir} failed breakout reversal`,
            };
            emittedCandidates.push({ setup: trapSetup, entryIdx: i, marker: trapMarker });
            openTradesForCausalCooldown.push({
              zoneDirKey: trapZoneDirKey,
              record: buildSRSignalRecordFromSetup(trapSetup, 'candle_replay'),
            });
            for (const coveredId of bo.zoneIds) zoneIdsWithSignalThisBar.add(coveredId);
          } else {
            if (isTrendAware && trapIndep && !trapIndep.ok) {
              if (trapIndep.reasonCode === 'COUNTER-TREND REJECTED') overextensionStats.counterTrendRejected++;
              else if (trapIndep.reasonCode === 'STOP DISTANCE TOO WIDE') overextensionStats.stopDistanceTooWideRejected++;
              else if (trapIndep.reasonCode === 'PRICE OVEREXTENDED') overextensionStats.priceOverextendedRejected++;
            }
            rejectedSetups.push({
              id: `crej:trap:${zId}:${c.time}`,
              symbol,
              timeframe,
              direction: trapDir,
              setupKind: 'failed_breakout',
              sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
              time: c.time,
              price: trapTargets.entryPrice,
              score: 0,
              reason: trapIndep && !trapIndep.ok
                ? trapIndep.detailReason ?? trapIndep.reasonCode
                : trapCost.reason ?? 'Blocked/Regime rejected failed breakout trap',
              ...(isTrendAware && trapIndep
                ? {
                    overextensionReason: trapIndep.reasonCode,
                    htfDirectionContext: trapHtfCtx,
                    stopDistanceAtr: trapIndep.stopDistanceAtr,
                    extensionDistanceAtr: trapIndep.extensionDistanceAtr,
                  }
                : {}),
              category: trapIndep && !trapIndep.ok
                ? trapIndep.rejectionCategory ?? 'confirmation'
                : !trapCost.ok
                  ? (trapCost.costR > trapCost.maxCostR ? 'cost' : 'rr')
                  : 'regime',
            });
          }
        }

        activeBreakouts.delete(boKey);
        continue;
      }

      const boCanonicalKey = bo.canonicalKey ?? getCanonicalZoneKey(symbol, timeframe, bo.zoneMidpoint);
      const zoneDirKey = `${boCanonicalKey}:${bo.direction}`;
      const slCooldown = zoneDirSlCooldownUntilIdx.get(zoneDirKey) ?? -1;
      if (i < slCooldown) continue;
      if (openTradesForCausalCooldown.some((ot) => ot.zoneDirKey === zoneDirKey)) continue;

      const touchTargets =
        isTrendAware && bo.breachedLevels.length > 0
          ? bo.breachedLevels.map((lvl) => ({ lower: lvl.lower, upper: lvl.upper }))
          : [{ lower: bo.zoneLower, upper: bo.zoneUpper }];

      const touchedRetestZone = touchTargets.some((lvl) =>
        isBuy
          ? c.low <= lvl.upper + retestTol && c.low >= lvl.lower - retestTol * 0.8
          : c.high >= lvl.lower - retestTol && c.high <= lvl.upper + retestTol * 0.8
      );

      if (!touchedRetestZone) continue;

      const paMatch = findCausalPaPattern(closedCandles, i, bo.direction);
      const conviction = getCandleConviction(c, bo.direction);
      const lowerWick = Math.min(c.open, c.close) - c.low;
      const upperWick = c.high - Math.max(c.open, c.close);
      const rejWickRatio = (isBuy ? lowerWick : upperWick) / range;
      const wickConfirm = rejWickRatio >= 0.36 && conviction.closeLocation >= 0.65;
      const strictBodyOrPin = isBuy
        ? (c.close > c.open && bodyRatio >= 0.34) ||
          (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68)
        : (c.close < c.open && bodyRatio >= 0.34) ||
          (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68);
      const directionalClose = isBuy
        ? c.close > bo.zoneUpper + safeAtr * 0.04 && strictBodyOrPin
        : c.close < bo.zoneLower - safeAtr * 0.04 && strictBodyOrPin;
      const retestVolOk = passesRetestVolumeOrPriceConviction({
        volRatio,
        rejWickRatio,
        closeLocation: conviction.closeLocation,
        bodyRatio,
      });
      const paOk =
        !config.requirePaConfirmationOnRetest ||
        Boolean(paMatch) ||
        wickConfirm;

      const mtfMatch = (isBuy && barTrend === 'bullish') || (!isBuy && barTrend === 'bearish');

      if (
        isTrendAware &&
        (!directionalClose || !conviction.hasStrongConviction || !retestVolOk || !paOk)
      ) {
        bo.watchlistState = 'CONFIRMATION_PENDING';
        bo.overextensionReason = 'CONFIRMATION PENDING';
        continue;
      }

      if (
        directionalClose &&
        conviction.hasStrongConviction &&
        retestVolOk &&
        paOk &&
        (config.includeWeakLevels || levelStrength === 'Strong') &&
        (!config.requireMtfAlignment || mtfMatch)
      ) {
        const targets = computeCausalTargets({
          direction: bo.direction,
          entryPrice: c.close,
          boundaryLow: bo.zoneLower,
          boundaryHigh: bo.zoneUpper,
          retestWickExtreme: isBuy ? c.low : c.high,
          atr: safeAtr,
          zones,
          minRiskReward: config.minRiskReward,
          referencePrice: c.close,
        });

        activeBreakouts.delete(boKey);
        const spreadScale = barRegimeFeat?.regime === 'High Volatility' ? 1.2 : 1.0;
        const retestHtfCtx = htfDirectionTracker.getDirectionAt(c.time, barSec, bo.direction);
        const retestHtfAlign = classifyOverextensionTrendAlignment(bo.direction, retestHtfCtx);
        const retestDistAtr = isBuy
          ? Math.max(0, c.close - bo.zoneUpper) / Math.max(1e-8, safeAtr)
          : Math.max(0, bo.zoneLower - c.close) / Math.max(1e-8, safeAtr);
        const indep = isTrendAware
          ? validateOverextendedSetupIndependent({
              symbol,
              timeframe,
              direction: bo.direction,
              bar: c,
              atr: safeAtr,
              boundaryLow: bo.zoneLower,
              boundaryHigh: bo.zoneUpper,
              entryPrice: targets.entryPrice,
              entryZone: targets.entryZone,
              stopLoss: targets.stopLoss,
              tp1: targets.tp1,
              tp2: targets.tp2,
              blockedBeforeTp1: targets.blockedBeforeTp1,
              minNetRiskReward: minNetRR,
              volatilitySpreadScale: spreadScale,
              maxExtensionAtr: 1.85,
              maxStopAtr: 2.9,
              requireLimitZoneTouch: true,
              htfContext: retestHtfCtx,
              allowCounterTrend: !(
                retestHtfAlign === 'counter_trend' &&
                (bo.isOverextendedBreakout || retestDistAtr > 1.25)
              ),
            })
          : null;

        if (isTrendAware && indep && !indep.ok) {
          if (indep.reasonCode === 'COUNTER-TREND REJECTED') overextensionStats.counterTrendRejected++;
          else if (indep.reasonCode === 'STOP DISTANCE TOO WIDE') overextensionStats.stopDistanceTooWideRejected++;
          else if (indep.reasonCode === 'PRICE OVEREXTENDED') {
            overextensionStats.priceOverextendedRejected++;
            if (!indep.limitFillValidated) overextensionStats.limitFillRejected++;
          }
          rejectedSetups.push({
            id: `crej:br:${zId}:${c.time}`,
            symbol,
            timeframe,
            direction: bo.direction,
            setupKind: 'breakout_retest',
            sourceLabel:
              bo.breachedLevels.length > 1
                ? `${matchedZone?.label ?? 'Causal S&R Zone'} (+${bo.breachedLevels.length - 1} grouped)`
                : matchedZone?.label ?? 'Causal S&R Zone',
            time: c.time,
            price: targets.entryPrice,
            score: 0,
            reason: indep.detailReason ?? indep.reasonCode,
            overextensionReason: indep.reasonCode,
            htfDirectionContext: retestHtfCtx,
            impulseEventId: bo.impulseEventId,
            breachedLevels: bo.breachedLevels,
            stopDistanceAtr: indep.stopDistanceAtr,
            extensionDistanceAtr: indep.extensionDistanceAtr,
            category: indep.rejectionCategory ?? 'confirmation',
          });
          continue;
        }

        if (targets.isOverextended || targets.blockedBeforeTp1) {
          if (isTrendAware && targets.isOverextended) overextensionStats.priceOverextendedRejected++;
          rejectedSetups.push({
            id: `crej:br:${zId}:${c.time}`,
            symbol,
            timeframe,
            direction: bo.direction,
            setupKind: 'breakout_retest',
            sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
            time: c.time,
            price: targets.entryPrice,
            score: 0,
            reason: targets.isOverextended
              ? 'PRICE OVEREXTENDED: Overextended retest candle'
              : 'Blocked before TP1',
            ...(isTrendAware
              ? {
                  overextensionReason: 'PRICE OVEREXTENDED' as OverextensionReasonCode,
                  htfDirectionContext: retestHtfCtx,
                }
              : {}),
            category: targets.blockedBeforeTp1 ? 'rr' : 'confirmation',
          });
          continue;
        }
        const costCheck = isCostRatioAcceptable(
          symbol,
          timeframe,
          targets.entryPrice,
          targets.stopLoss,
          targets.tp1,
          minNetRR,
          spreadScale
        );
        if (!costCheck.ok) {
          rejectedSetups.push({
            id: `crej:brcost:${zId}:${c.time}`,
            symbol,
            timeframe,
            direction: bo.direction,
            setupKind: 'breakout_retest',
            sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
            time: c.time,
            price: targets.entryPrice,
            score: 0,
            reason: costCheck.reason ?? 'Execution cost/net RR rejected',
            category: costCheck.costR > costCheck.maxCostR ? 'cost' : 'rr',
          });
          continue;
        }
        if (barRegimeFeat && i >= 35) {
          const regCheck = isRegimeCompatibleForSR({
            regime: barRegimeFeat.regime,
            setupKind: 'breakout_retest',
            timeframe,
            adx: barRegimeFeat.adx,
            efficiencyRatio: barRegimeFeat.efficiencyRatio,
          });
          if (!regCheck.allowed) {
            rejectedSetups.push({
              id: `crej:brreg:${zId}:${c.time}`,
              symbol,
              timeframe,
              direction: bo.direction,
              setupKind: 'breakout_retest',
              sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
              time: c.time,
              price: targets.entryPrice,
              score: 0,
              reason: regCheck.reason ?? 'Regime mismatch',
              category: 'regime',
            });
            continue;
          }
        }

        const retStruct = findUnconsumedCausalStructureBreak({
          breaks: causalStructureBreaks,
          consumedIds: consumedBreakIds,
          direction: bo.direction,
          barTime: c.time,
          lookbackSec: breakLookbackSec,
        });
        if (retStruct.breakEvent) consumedBreakIds.add(retStruct.breakEvent.id);
        const netCalc = computeNetRiskReward({
          entryPrice: targets.entryPrice,
          stopLoss: targets.stopLoss,
          tp1: targets.tp1,
          tp2: targets.tp2,
          costR: costCheck.costR,
        });
        const htfAlign = classifyHtfAlignment(bo.direction, barTrend);
        const breakdown = computeOrthogonalSRScoreBreakdown({
          zoneStrengthScore: matchedZone?.strengthScore ?? 75,
          zoneTier,
          zoneRole: matchedZone?.zoneRole ?? (levelStrength === 'Strong' ? 'major' : 'minor'),
          zoneFreshness: matchedZone?.freshness ?? 'Tested',
          mtfCount: matchedZone?.mtfCount ?? 1,
          htfAlignment: htfAlign,
          structureAligned: mtfMatch || retStruct.hasConfirmedBreak,
          hasConfirmedBosOrChoch: retStruct.hasConfirmedBreak,
          isChochOrMssReversal: retStruct.isChochOrMss,
          hasPaConfirmation: true,
          paScoreBoost: paMatch?.scoreBoost ?? 5,
          bodyRatio,
          closeLocation: conviction.closeLocation,
          volumeRatio: volRatio ?? bo.volumeRatio,
          volumeBacked: matchedZone?.volumeBacked,
          regime: barRegimeFeat?.regime,
          setupKind: 'breakout_retest',
          estimatedCostR: costCheck.costR,
          netRiskRewardRatio: netCalc.netRR1,
          clearRoomRR: targets.clearRoomRR,
        });

        const paText = paMatch?.label ?? (wickConfirm ? 'Wick Rejection Retest' : 'Directional Hold Close');
        const boTimeSec = closedCandles[bo.idx].time;
        const setup: SmartTradeSetupAlert = stampSetupEligibility({
          id: `${symbol}:${timeframe}:causal:${zId}:${bo.direction}:RETEST_CONFIRMED:${c.time}`,
          dedupeKey: `${symbol}:${timeframe}:${zId}:${bo.direction}:RETEST_CONFIRMED:${boTimeSec}`,
          symbol,
          timeframe,
          direction: bo.direction,
          stage: 'RETEST_CONFIRMED',
          status: 'TRIGGERED',
          setupKind: 'breakout_retest',
          retestOutcome: 'confirmed',
          sourceType: 'sr_zone',
          sourceId: zId,
          sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
          levelStrength,
          levelTier: zoneTier,
          zoneRole: matchedZone?.zoneRole ?? (levelStrength === 'Strong' ? 'major' : 'minor'),
          zoneFreshness: matchedZone?.freshness,
          htfAlignment: htfAlign,
          sessionName: classifyTradingSessionBucket(c.time),
          entryZone: targets.entryZone,
          entryPrice: targets.entryPrice,
          stopLoss: targets.stopLoss,
          tp1: targets.tp1,
          tp2: targets.tp2,
          riskRewardRatio: targets.riskRewardRatio,
          tp2RiskReward: targets.tp2RiskReward,
          netRiskRewardRatio: netCalc.netRR1,
          netTp2RiskReward: netCalc.netRR2,
          confluenceScore: breakdown.netTotal,
          scoreBreakdown: breakdown,
          confirmationStatusLabel: isTrendAware
            ? `SETUP CONFIRMED — ${bo.direction} Breakout & Pullback Hold`
            : `${bo.direction} Breakout & Retest Confirmed`,
          confirmationDetails: [`Causal ${zoneTier}-Tier S&R`, `PA: ${paText}`, `Net R:R 1:${netCalc.netRR1.toFixed(2)}`],
          obstructionWarning: targets.obstructionWarning,
          marketStructureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
          mtfTrend: barTrend,
          paPattern: paText,
          volumeRatio: volRatio ?? bo.volumeRatio,
          hasTrendlineConfluence: false,
          marketRegime: barRegimeFeat?.regime,
          estimatedCostR: costCheck.costR,
          executionEntryAnchor: 'CANDLE_CLOSE',
          ...(isTrendAware && indep
            ? {
                overextensionReason: 'SETUP CONFIRMED' as OverextensionReasonCode,
                watchlistState: 'CONFIRMED' as OverextensionWatchlistState,
                htfDirectionContext: retestHtfCtx,
                impulseEventId: bo.impulseEventId,
                breachedLevels: bo.breachedLevels,
                stopDistanceAtr: indep.stopDistanceAtr,
                extensionDistanceAtr: indep.extensionDistanceAtr,
                limitFillValidated: indep.limitFillValidated,
                limitFillPrice: indep.limitFillPrice,
              }
            : {}),
          breakoutTime: boTimeSec * 1000,
          retestTime: c.time * 1000,
          detectedAt: boTimeSec * 1000,
          updatedAt: c.time * 1000,
          triggeredAt: c.time * 1000,
          expiredAt: null,
        });
        const retestMarker: BreakoutRetestMarker = {
          id: `${symbol}:${timeframe}:mk:retok:${zId}:${c.time}`,
          symbol,
          timeframe,
          kind: 'retest_confirmed',
          direction: bo.direction,
          sourceType: 'sr_zone',
          sourceId: zId,
          sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
          levelStrength,
          stage: 'RETEST_CONFIRMED',
          retestOutcome: 'confirmed',
          time: c.time,
          price: roundPrice(isBuy ? c.low : c.high, c.close),
          levelPrice: roundPrice(bo.boundary, c.close),
          volumeRatio: volRatio ?? bo.volumeRatio,
          bodyRatio: Number(bodyRatio.toFixed(2)),
          paConfirmation: paText,
          mtfTrend: barTrend,
          structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
          confluenceScore: breakdown.netTotal,
          detail: `${matchedZone?.label ?? 'Causal S&R Zone'} ${bo.direction} retest confirmed (${paText})`,
        };
        emittedCandidates.push({ setup, entryIdx: i, marker: retestMarker });
        openTradesForCausalCooldown.push({
          zoneDirKey,
          record: buildSRSignalRecordFromSetup(setup, 'candle_replay'),
        });
        for (const coveredId of bo.zoneIds) zoneIdsWithSignalThisBar.add(coveredId);
      }
    }

    // 2. Scan S&R zones for new Breakouts (grouped per impulse candle in trend_aware mode) OR Bounce/Reversal setups
    const barRawBreaches: RawImpulseZoneBreach[] = [];
    for (const zone of zones) {
      if (zoneIdsWithSignalThisBar.has(zone.id)) continue;

      if (!isZoneCoveredByActiveBreakout(zone)) {
        const piercedAbove = c.high > zone.upper + safeAtr * 0.08 && prev.close <= zone.upper + safeAtr * 0.12;
        if (piercedAbove) {
          const upperWick = c.high - Math.max(c.open, c.close);
          const buyCloseLoc = (c.close - c.low) / range;
          const closedDecisivelyAbove =
            c.close > zone.upper + breakoutBuffer &&
            c.close > c.open &&
            bodyRatio >= config.breakoutMinBodyRatio &&
            buyCloseLoc >= 0.58;
          const volPass = passesBreakoutVolumeOrPriceExpansion({
            volRatio,
            requiredVolMult: config.breakoutVolumeMultiplier,
            distBeyond: c.close - zone.upper,
            breakoutBuffer,
            bodyRatio,
            closeLocation: buyCloseLoc,
          });

          if (closedDecisivelyAbove && volPass && upperWick / range < 0.45) {
            const paMatch = findCausalPaPattern(closedCandles, i, 'BUY');
            const boLabel = paMatch?.label ?? 'Decisive Bullish Close';
            const zoneTier: SRZoneTier = zone.tier;
            const zoneStrength: 'Strong' | 'Weak' = zoneTier === 'S' || zoneTier === 'A' ? 'Strong' : 'Weak';
            const zoneCanonicalKey = getCanonicalZoneKey(symbol, timeframe, zone.midpoint);
            const boZoneDirKey = `${zoneCanonicalKey}:BUY`;
            const distBeyondAtr = (c.close - zone.upper) / Math.max(1e-8, safeAtr);
            const isOverextendedBreakout = distBeyondAtr > 1.25;
            const isExplosiveAlignedCandidate =
              bodyRatio >= 0.68 &&
              buyCloseLoc >= 0.72 &&
              distBeyondAtr <= 1.25 &&
              barTrend === 'bullish' &&
              (volRatio !== null ? volRatio >= 1.45 : bodyRatio >= 0.76 && distBeyondAtr >= 0.45) &&
              (config.includeWeakLevels || zoneStrength === 'Strong') &&
              i >= (zoneDirSlCooldownUntilIdx.get(boZoneDirKey) ?? -1) &&
              !openTradesForCausalCooldown.some((ot) => ot.zoneDirKey === boZoneDirKey);

            if (isTrendAware) {
              const boHtfCtx = htfDirectionTracker.getDirectionAt(c.time, barSec, 'BUY');
              barRawBreaches.push({
                zone,
                direction: 'BUY',
                boundary: zone.upper,
                zoneLower: zone.lower,
                zoneUpper: zone.upper,
                zoneMidpoint: zone.midpoint,
                volumeRatio: volRatio,
                bodyRatio,
                closeLocation: buyCloseLoc,
                paLabel: boLabel,
                paScoreBoost: paMatch?.scoreBoost ?? 6,
                distBeyondAtr,
                isOverextendedBreakout,
                isExplosiveAlignedCandidate,
                htfContext: boHtfCtx,
                trendAlignment: classifyOverextensionTrendAlignment('BUY', boHtfCtx),
                barTrend,
                barAtr: safeAtr,
              });
              continue;
            }

            // Legacy mode: per-zone confirmed_breakout OR pending retest (never both for the same impulse!)
            let emittedLegacyBuyBo = false;
            if (isExplosiveAlignedCandidate) {
              const boTargets = computeCausalTargets({
                direction: 'BUY',
                entryPrice: c.close,
                boundaryLow: zone.lower,
                boundaryHigh: zone.upper,
                retestWickExtreme: Math.min(c.low, zone.lower),
                atr: safeAtr,
                zones,
                minRiskReward: config.minRiskReward,
                referencePrice: c.close,
              });
              const spreadScale = barRegimeFeat?.regime === 'High Volatility' ? 1.2 : 1.0;
              const boCost = isCostRatioAcceptable(
                symbol,
                timeframe,
                boTargets.entryPrice,
                boTargets.stopLoss,
                boTargets.tp1,
                minNetRR,
                spreadScale
              );
              const boRegOk =
                !barRegimeFeat ||
                i < 35 ||
                isRegimeCompatibleForSR({
                  regime: barRegimeFeat.regime,
                  setupKind: 'confirmed_breakout',
                  timeframe,
                  adx: barRegimeFeat.adx,
                  efficiencyRatio: barRegimeFeat.efficiencyRatio,
                }).allowed;
              if (!boTargets.isOverextended && !boTargets.blockedBeforeTp1 && boCost.ok && boRegOk) {
                const boStruct = findUnconsumedCausalStructureBreak({
                  breaks: causalStructureBreaks,
                  consumedIds: consumedBreakIds,
                  direction: 'BUY',
                  barTime: c.time,
                  lookbackSec: breakLookbackSec,
                });
                if (boStruct.breakEvent) consumedBreakIds.add(boStruct.breakEvent.id);
                const netBo = computeNetRiskReward({
                  entryPrice: boTargets.entryPrice,
                  stopLoss: boTargets.stopLoss,
                  tp1: boTargets.tp1,
                  tp2: boTargets.tp2,
                  costR: boCost.costR,
                });
                const boBreakdown = computeOrthogonalSRScoreBreakdown({
                  zoneStrengthScore: zone.strengthScore,
                  zoneTier,
                  zoneRole: zone.zoneRole,
                  zoneFreshness: zone.freshness,
                  mtfCount: zone.mtfCount,
                  htfAlignment: 'Aligned',
                  structureAligned: true,
                  hasConfirmedBosOrChoch: boStruct.hasConfirmedBreak,
                  isChochOrMssReversal: boStruct.isChochOrMss,
                  hasPaConfirmation: true,
                  paScoreBoost: paMatch?.scoreBoost ?? 6,
                  bodyRatio,
                  closeLocation: buyCloseLoc,
                  volumeRatio: volRatio,
                  volumeBacked: zone.volumeBacked,
                  regime: barRegimeFeat?.regime,
                  setupKind: 'confirmed_breakout',
                  estimatedCostR: boCost.costR,
                  netRiskRewardRatio: netBo.netRR1,
                  clearRoomRR: boTargets.clearRoomRR,
                });
                const confBoSetup: SmartTradeSetupAlert = stampSetupEligibility({
                  id: `${symbol}:${timeframe}:causal:${zone.id}:BUY:CONF_BO:${c.time}`,
                  dedupeKey: `${symbol}:${timeframe}:${zone.id}:BUY:RETEST_CONFIRMED:cbo:${c.time}`,
                  symbol,
                  timeframe,
                  direction: 'BUY',
                  stage: 'RETEST_CONFIRMED',
                  status: 'TRIGGERED',
                  setupKind: 'confirmed_breakout',
                  retestOutcome: 'confirmed',
                  sourceType: 'sr_zone',
                  sourceId: zone.id,
                  sourceLabel: zone.label,
                  levelStrength: zoneStrength,
                  levelTier: zoneTier,
                  zoneRole: zone.zoneRole,
                  zoneFreshness: zone.freshness,
                  htfAlignment: 'Aligned',
                  sessionName: classifyTradingSessionBucket(c.time),
                  entryZone: boTargets.entryZone,
                  entryPrice: boTargets.entryPrice,
                  stopLoss: boTargets.stopLoss,
                  tp1: boTargets.tp1,
                  tp2: boTargets.tp2,
                  riskRewardRatio: boTargets.riskRewardRatio,
                  tp2RiskReward: boTargets.tp2RiskReward,
                  netRiskRewardRatio: netBo.netRR1,
                  netTp2RiskReward: netBo.netRR2,
                  confluenceScore: boBreakdown.netTotal,
                  scoreBreakdown: boBreakdown,
                  confirmationStatusLabel: 'BUY Confirmed Breakout',
                  confirmationDetails: [`${zoneTier}-Tier ${zone.label} broken cleanly`, `Net R:R 1:${netBo.netRR1.toFixed(2)}`],
                  obstructionWarning: boTargets.obstructionWarning,
                  marketStructureContext: `${barTrend.toUpperCase()} (Confirmed Breakout)`,
                  mtfTrend: barTrend,
                  paPattern: boLabel,
                  volumeRatio: volRatio,
                  hasTrendlineConfluence: false,
                  marketRegime: barRegimeFeat?.regime,
                  estimatedCostR: boCost.costR,
                  executionEntryAnchor: 'CANDLE_CLOSE',
                  breakoutTime: c.time * 1000,
                  retestTime: c.time * 1000,
                  detectedAt: c.time * 1000,
                  updatedAt: c.time * 1000,
                  triggeredAt: c.time * 1000,
                  expiredAt: null,
                });
                const boConfMarker: BreakoutRetestMarker = {
                  id: `${symbol}:${timeframe}:mk:bo:${zone.id}:BUY:${c.time}`,
                  symbol,
                  timeframe,
                  kind: 'breakout_confirmed',
                  direction: 'BUY',
                  sourceType: 'sr_zone',
                  sourceId: zone.id,
                  sourceLabel: zone.label,
                  levelStrength: zoneStrength,
                  stage: 'RETEST_CONFIRMED',
                  retestOutcome: 'confirmed',
                  time: c.time,
                  price: roundPrice(c.close, c.close),
                  levelPrice: roundPrice(zone.upper, c.close),
                  volumeRatio: volRatio,
                  bodyRatio: Number(bodyRatio.toFixed(2)),
                  paConfirmation: boLabel,
                  mtfTrend: barTrend,
                  structureContext: `${barTrend.toUpperCase()} (Confirmed Breakout)`,
                  confluenceScore: boBreakdown.netTotal,
                  detail: `Confirmed bullish breakout above ${zone.label} (${boLabel})`,
                };
                emittedCandidates.push({ setup: confBoSetup, entryIdx: i, marker: boConfMarker });
                openTradesForCausalCooldown.push({
                  zoneDirKey: boZoneDirKey,
                  record: buildSRSignalRecordFromSetup(confBoSetup, 'candle_replay'),
                });
                zoneIdsWithSignalThisBar.add(zone.id);
                emittedLegacyBuyBo = true;
              }
            }

            if (!emittedLegacyBuyBo) {
              contextMarkers.push({
                id: `${symbol}:${timeframe}:mk:bo:${zone.id}:BUY:${c.time}`,
                symbol,
                timeframe,
                kind: 'breakout_confirmed',
                direction: 'BUY',
                sourceType: 'sr_zone',
                sourceId: zone.id,
                sourceLabel: zone.label,
                levelStrength: zoneStrength,
                stage: 'BREAKOUT_CONFIRMED',
                retestOutcome: 'pending',
                time: c.time,
                price: roundPrice(c.close, c.close),
                levelPrice: roundPrice(zone.upper, c.close),
                volumeRatio: volRatio,
                bodyRatio: Number(bodyRatio.toFixed(2)),
                paConfirmation: boLabel,
                mtfTrend: barTrend,
                structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
                confluenceScore: Math.min(92, 52 + (zoneStrength === 'Strong' ? 14 : 6)),
                detail: `Confirmed bullish breakout above ${zone.label} (${boLabel})`,
              });
              activeBreakouts.set(zone.id, {
                zoneId: zone.id,
                canonicalKey: zoneCanonicalKey,
                zoneIds: [zone.id],
                canonicalKeys: [zoneCanonicalKey],
                impulseEventId: `${symbol}:${timeframe}:impulse:BUY:${c.time}:${zone.id}`,
                breachedLevels: [],
                idx: i,
                direction: 'BUY',
                boundary: zone.upper,
                zoneLower: zone.lower,
                zoneUpper: zone.upper,
                zoneMidpoint: zone.midpoint,
                volumeRatio: volRatio,
                bodyRatio,
                paLabel: boLabel,
                extensionDistanceAtr: Number(distBeyondAtr.toFixed(2)),
                isOverextendedBreakout,
                watchlistState: 'PULLBACK_WATCH',
                overextensionReason: 'WAITING FOR PULLBACK',
                htfDirectionContext: htfDirectionTracker.getDirectionAt(c.time, barSec, 'BUY'),
              });
            }
            continue;
          } else {
            contextMarkers.push({
              id: `${symbol}:${timeframe}:mk:sweep:${zone.id}:SELL:${c.time}`,
              symbol,
              timeframe,
              kind: 'false_breakout_sweep',
              direction: 'SELL',
              sourceType: 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength: zone.tier === 'S' || zone.tier === 'A' ? 'Strong' : 'Weak',
              stage: 'APPROACH',
              time: c.time,
              price: roundPrice(c.high, c.close),
              levelPrice: roundPrice(zone.upper, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: 'Wick-Only Sweep Filtered',
              mtfTrend: barTrend,
              structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
              confluenceScore: 45,
              detail: `Filtered false upside breakout / sweep above ${zone.label}`,
            });
          }
        }

        const piercedBelow = c.low < zone.lower - safeAtr * 0.08 && prev.close >= zone.lower - safeAtr * 0.12;
        if (piercedBelow) {
          const lowerWick = Math.min(c.open, c.close) - c.low;
          const sellCloseLoc = (c.high - c.close) / range;
          const closedDecisivelyBelow =
            c.close < zone.lower - breakoutBuffer &&
            c.close < c.open &&
            bodyRatio >= config.breakoutMinBodyRatio &&
            sellCloseLoc >= 0.58;
          const volPass = passesBreakoutVolumeOrPriceExpansion({
            volRatio,
            requiredVolMult: config.breakoutVolumeMultiplier,
            distBeyond: zone.lower - c.close,
            breakoutBuffer,
            bodyRatio,
            closeLocation: sellCloseLoc,
          });

          if (closedDecisivelyBelow && volPass && lowerWick / range < 0.45) {
            const paMatch = findCausalPaPattern(closedCandles, i, 'SELL');
            const boLabel = paMatch?.label ?? 'Decisive Bearish Close';
            const zoneTier: SRZoneTier = zone.tier;
            const zoneStrength: 'Strong' | 'Weak' = zoneTier === 'S' || zoneTier === 'A' ? 'Strong' : 'Weak';
            const zoneCanonicalKey = getCanonicalZoneKey(symbol, timeframe, zone.midpoint);
            const boZoneDirKey = `${zoneCanonicalKey}:SELL`;
            const distBeyondAtr = (zone.lower - c.close) / Math.max(1e-8, safeAtr);
            const isOverextendedBreakout = distBeyondAtr > 1.25;
            const isExplosiveAlignedCandidate =
              bodyRatio >= 0.68 &&
              sellCloseLoc >= 0.72 &&
              distBeyondAtr <= 1.25 &&
              barTrend === 'bearish' &&
              (volRatio !== null ? volRatio >= 1.45 : bodyRatio >= 0.76 && distBeyondAtr >= 0.45) &&
              (config.includeWeakLevels || zoneStrength === 'Strong') &&
              i >= (zoneDirSlCooldownUntilIdx.get(boZoneDirKey) ?? -1) &&
              !openTradesForCausalCooldown.some((ot) => ot.zoneDirKey === boZoneDirKey);

            if (isTrendAware) {
              const boHtfCtx = htfDirectionTracker.getDirectionAt(c.time, barSec, 'SELL');
              barRawBreaches.push({
                zone,
                direction: 'SELL',
                boundary: zone.lower,
                zoneLower: zone.lower,
                zoneUpper: zone.upper,
                zoneMidpoint: zone.midpoint,
                volumeRatio: volRatio,
                bodyRatio,
                closeLocation: sellCloseLoc,
                paLabel: boLabel,
                paScoreBoost: paMatch?.scoreBoost ?? 6,
                distBeyondAtr,
                isOverextendedBreakout,
                isExplosiveAlignedCandidate,
                htfContext: boHtfCtx,
                trendAlignment: classifyOverextensionTrendAlignment('SELL', boHtfCtx),
                barTrend,
                barAtr: safeAtr,
              });
              continue;
            }

            let emittedLegacySellBo = false;
            if (isExplosiveAlignedCandidate) {
              const boTargets = computeCausalTargets({
                direction: 'SELL',
                entryPrice: c.close,
                boundaryLow: zone.lower,
                boundaryHigh: zone.upper,
                retestWickExtreme: Math.max(c.high, zone.upper),
                atr: safeAtr,
                zones,
                minRiskReward: config.minRiskReward,
                referencePrice: c.close,
              });
              const spreadScale = barRegimeFeat?.regime === 'High Volatility' ? 1.2 : 1.0;
              const boCost = isCostRatioAcceptable(
                symbol,
                timeframe,
                boTargets.entryPrice,
                boTargets.stopLoss,
                boTargets.tp1,
                minNetRR,
                spreadScale
              );
              const boRegOk =
                !barRegimeFeat ||
                i < 35 ||
                isRegimeCompatibleForSR({
                  regime: barRegimeFeat.regime,
                  setupKind: 'confirmed_breakout',
                  timeframe,
                  adx: barRegimeFeat.adx,
                  efficiencyRatio: barRegimeFeat.efficiencyRatio,
                }).allowed;
              if (!boTargets.isOverextended && !boTargets.blockedBeforeTp1 && boCost.ok && boRegOk) {
                const boStruct = findUnconsumedCausalStructureBreak({
                  breaks: causalStructureBreaks,
                  consumedIds: consumedBreakIds,
                  direction: 'SELL',
                  barTime: c.time,
                  lookbackSec: breakLookbackSec,
                });
                if (boStruct.breakEvent) consumedBreakIds.add(boStruct.breakEvent.id);
                const netBo = computeNetRiskReward({
                  entryPrice: boTargets.entryPrice,
                  stopLoss: boTargets.stopLoss,
                  tp1: boTargets.tp1,
                  tp2: boTargets.tp2,
                  costR: boCost.costR,
                });
                const boBreakdown = computeOrthogonalSRScoreBreakdown({
                  zoneStrengthScore: zone.strengthScore,
                  zoneTier,
                  zoneRole: zone.zoneRole,
                  zoneFreshness: zone.freshness,
                  mtfCount: zone.mtfCount,
                  htfAlignment: 'Aligned',
                  structureAligned: true,
                  hasConfirmedBosOrChoch: boStruct.hasConfirmedBreak,
                  isChochOrMssReversal: boStruct.isChochOrMss,
                  hasPaConfirmation: true,
                  paScoreBoost: paMatch?.scoreBoost ?? 6,
                  bodyRatio,
                  closeLocation: sellCloseLoc,
                  volumeRatio: volRatio,
                  volumeBacked: zone.volumeBacked,
                  regime: barRegimeFeat?.regime,
                  setupKind: 'confirmed_breakout',
                  estimatedCostR: boCost.costR,
                  netRiskRewardRatio: netBo.netRR1,
                  clearRoomRR: boTargets.clearRoomRR,
                });
                const confBoSetup: SmartTradeSetupAlert = stampSetupEligibility({
                  id: `${symbol}:${timeframe}:causal:${zone.id}:SELL:CONF_BO:${c.time}`,
                  dedupeKey: `${symbol}:${timeframe}:${zone.id}:SELL:RETEST_CONFIRMED:cbo:${c.time}`,
                  symbol,
                  timeframe,
                  direction: 'SELL',
                  stage: 'RETEST_CONFIRMED',
                  status: 'TRIGGERED',
                  setupKind: 'confirmed_breakout',
                  retestOutcome: 'confirmed',
                  sourceType: 'sr_zone',
                  sourceId: zone.id,
                  sourceLabel: zone.label,
                  levelStrength: zoneStrength,
                  levelTier: zoneTier,
                  zoneRole: zone.zoneRole,
                  zoneFreshness: zone.freshness,
                  htfAlignment: 'Aligned',
                  sessionName: classifyTradingSessionBucket(c.time),
                  entryZone: boTargets.entryZone,
                  entryPrice: boTargets.entryPrice,
                  stopLoss: boTargets.stopLoss,
                  tp1: boTargets.tp1,
                  tp2: boTargets.tp2,
                  riskRewardRatio: boTargets.riskRewardRatio,
                  tp2RiskReward: boTargets.tp2RiskReward,
                  netRiskRewardRatio: netBo.netRR1,
                  netTp2RiskReward: netBo.netRR2,
                  confluenceScore: boBreakdown.netTotal,
                  scoreBreakdown: boBreakdown,
                  confirmationStatusLabel: 'SELL Confirmed Breakdown',
                  confirmationDetails: [`${zoneTier}-Tier ${zone.label} broken cleanly`, `Net R:R 1:${netBo.netRR1.toFixed(2)}`],
                  obstructionWarning: boTargets.obstructionWarning,
                  marketStructureContext: `${barTrend.toUpperCase()} (Confirmed Breakdown)`,
                  mtfTrend: barTrend,
                  paPattern: boLabel,
                  volumeRatio: volRatio,
                  hasTrendlineConfluence: false,
                  marketRegime: barRegimeFeat?.regime,
                  estimatedCostR: boCost.costR,
                  executionEntryAnchor: 'CANDLE_CLOSE',
                  breakoutTime: c.time * 1000,
                  retestTime: c.time * 1000,
                  detectedAt: c.time * 1000,
                  updatedAt: c.time * 1000,
                  triggeredAt: c.time * 1000,
                  expiredAt: null,
                });
                const boConfMarker: BreakoutRetestMarker = {
                  id: `${symbol}:${timeframe}:mk:bo:${zone.id}:SELL:${c.time}`,
                  symbol,
                  timeframe,
                  kind: 'breakout_confirmed',
                  direction: 'SELL',
                  sourceType: 'sr_zone',
                  sourceId: zone.id,
                  sourceLabel: zone.label,
                  levelStrength: zoneStrength,
                  stage: 'RETEST_CONFIRMED',
                  retestOutcome: 'confirmed',
                  time: c.time,
                  price: roundPrice(c.close, c.close),
                  levelPrice: roundPrice(zone.lower, c.close),
                  volumeRatio: volRatio,
                  bodyRatio: Number(bodyRatio.toFixed(2)),
                  paConfirmation: boLabel,
                  mtfTrend: barTrend,
                  structureContext: `${barTrend.toUpperCase()} (Confirmed Breakdown)`,
                  confluenceScore: boBreakdown.netTotal,
                  detail: `Confirmed bearish breakout below ${zone.label} (${boLabel})`,
                };
                emittedCandidates.push({ setup: confBoSetup, entryIdx: i, marker: boConfMarker });
                openTradesForCausalCooldown.push({
                  zoneDirKey: boZoneDirKey,
                  record: buildSRSignalRecordFromSetup(confBoSetup, 'candle_replay'),
                });
                zoneIdsWithSignalThisBar.add(zone.id);
                emittedLegacySellBo = true;
              }
            }

            if (!emittedLegacySellBo) {
              contextMarkers.push({
                id: `${symbol}:${timeframe}:mk:bo:${zone.id}:SELL:${c.time}`,
                symbol,
                timeframe,
                kind: 'breakout_confirmed',
                direction: 'SELL',
                sourceType: 'sr_zone',
                sourceId: zone.id,
                sourceLabel: zone.label,
                levelStrength: zoneStrength,
                stage: 'BREAKOUT_CONFIRMED',
                retestOutcome: 'pending',
                time: c.time,
                price: roundPrice(c.close, c.close),
                levelPrice: roundPrice(zone.lower, c.close),
                volumeRatio: volRatio,
                bodyRatio: Number(bodyRatio.toFixed(2)),
                paConfirmation: boLabel,
                mtfTrend: barTrend,
                structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
                confluenceScore: Math.min(92, 52 + (zoneStrength === 'Strong' ? 14 : 6)),
                detail: `Confirmed bearish breakout below ${zone.label} (${boLabel})`,
              });
              activeBreakouts.set(zone.id, {
                zoneId: zone.id,
                canonicalKey: zoneCanonicalKey,
                zoneIds: [zone.id],
                canonicalKeys: [zoneCanonicalKey],
                impulseEventId: `${symbol}:${timeframe}:impulse:SELL:${c.time}:${zone.id}`,
                breachedLevels: [],
                idx: i,
                direction: 'SELL',
                boundary: zone.lower,
                zoneLower: zone.lower,
                zoneUpper: zone.upper,
                zoneMidpoint: zone.midpoint,
                volumeRatio: volRatio,
                bodyRatio,
                paLabel: boLabel,
                extensionDistanceAtr: Number(distBeyondAtr.toFixed(2)),
                isOverextendedBreakout,
                watchlistState: 'PULLBACK_WATCH',
                overextensionReason: 'WAITING FOR PULLBACK',
                htfDirectionContext: htfDirectionTracker.getDirectionAt(c.time, barSec, 'SELL'),
              });
            }
            continue;
          } else {
            contextMarkers.push({
              id: `${symbol}:${timeframe}:mk:sweep:${zone.id}:BUY:${c.time}`,
              symbol,
              timeframe,
              kind: 'false_breakout_sweep',
              direction: 'BUY',
              sourceType: 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength: zone.tier === 'S' || zone.tier === 'A' ? 'Strong' : 'Weak',
              stage: 'APPROACH',
              time: c.time,
              price: roundPrice(c.low, c.close),
              levelPrice: roundPrice(zone.lower, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: 'Wick-Only Sweep Filtered',
              mtfTrend: barTrend,
              structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
              confluenceScore: 45,
              detail: `Filtered false downside breakout / sweep below ${zone.label}`,
            });
          }
        }
      }

      // Strong S/A S&R Bounce / Sweep / Flip / Trend Continuation / Range Rejection Check
      const levelStrength: 'Strong' | 'Weak' = zone.tier === 'S' || zone.tier === 'A' ? 'Strong' : 'Weak';
      if (levelStrength !== 'Strong') continue;
      const bounceCanonicalKey = getCanonicalZoneKey(symbol, timeframe, zone.midpoint);
      const lastBounce = lastBounceIdxByZone.get(bounceCanonicalKey) ?? -100;
      if (i - lastBounce < 6) continue;

      const bounceDir: SignalDirection = zone.kind === 'support' ? 'BUY' : 'SELL';
      const bounceZoneDirKey = `${bounceCanonicalKey}:${bounceDir}`;
      const bounceSlCooldown = zoneDirSlCooldownUntilIdx.get(bounceZoneDirKey) ?? -1;
      if (i < bounceSlCooldown) continue;
      if (openTradesForCausalCooldown.some((ot) => ot.zoneDirKey === bounceZoneDirKey)) continue;

      const paMatch = findCausalPaPattern(closedCandles, i, bounceDir);
      const conviction = getCandleConviction(c, bounceDir);

      const isSweepReclaim =
        bounceDir === 'BUY'
          ? c.low < zone.lower && c.close > zone.upper && c.close > c.open
          : c.high > zone.upper && c.close < zone.lower && c.close < c.open;

      const touchedAndRejected =
        bounceDir === 'BUY'
          ? c.low <= zone.upper + retestTol * 0.4 &&
            c.low >= zone.lower - safeAtr * 1.1 &&
            c.close > c.open &&
            c.close > zone.upper &&
            conviction.hasStrongConviction &&
            (isSweepReclaim || Boolean(paMatch))
          : c.high >= zone.lower - retestTol * 0.4 &&
            c.high <= zone.upper + safeAtr * 1.1 &&
            c.close < c.open &&
            c.close < zone.lower &&
            conviction.hasStrongConviction &&
            (isSweepReclaim || Boolean(paMatch));

      if (!touchedAndRejected) continue;

      const htfAlign = classifyHtfAlignment(bounceDir, barTrend);
      const boundedCorridor = hasCausalCorridor(zones, c.close, safeAtr);
      const isRangeRegime =
        boundedCorridor &&
        (barRegimeFeat?.regime === 'Ranging' ||
          barRegimeFeat?.regime === 'Low Volatility' ||
          barTrend === 'consolidation');

      const bounceStruct = findUnconsumedCausalStructureBreak({
        breaks: causalStructureBreaks,
        consumedIds: consumedBreakIds,
        direction: bounceDir,
        barTime: c.time,
        lookbackSec: breakLookbackSec,
      });

      const specificSetupKind = resolveBounceRejectionKind({
        direction: bounceDir,
        zone,
        isSweepReclaim,
        isRangeRegime,
        htfAlignment: htfAlign,
        hasConfirmedBosOrChoch: bounceStruct.hasConfirmedBreak,
        structureAligned: htfAlign === 'Aligned' || bounceStruct.hasConfirmedBreak,
      });

      const mtfMatch = htfAlign === 'Aligned';
      const allowCounterReversal =
        specificSetupKind === 'liquidity_sweep_reversal' ||
        specificSetupKind === 'range_rejection';
      const allowNeutralStrongRejection =
        (specificSetupKind === 'support_rejection_buy' ||
          specificSetupKind === 'resistance_rejection_sell') &&
        htfAlign === 'Neutral';
      if (
        config.requireMtfAlignment &&
        !mtfMatch &&
        !allowNeutralStrongRejection &&
        !(allowCounterReversal && (htfAlign === 'Neutral' || isSweepReclaim || bounceStruct.isChochOrMss))
      ) {
        continue;
      }

      const targets = computeCausalTargets({
        direction: bounceDir,
        entryPrice: c.close,
        boundaryLow: zone.lower,
        boundaryHigh: zone.upper,
        retestWickExtreme: bounceDir === 'BUY' ? c.low : c.high,
        atr: safeAtr,
        zones,
        minRiskReward: config.minRiskReward,
        referencePrice: c.close,
        capToOppositeWall: specificSetupKind === 'range_rejection',
      });
      const spreadScale = barRegimeFeat?.regime === 'High Volatility' ? 1.2 : 1.0;
      const bounceHtfCtx = htfDirectionTracker.getDirectionAt(c.time, barSec, bounceDir);
      const bounceIndep = isTrendAware
        ? validateOverextendedSetupIndependent({
            symbol,
            timeframe,
            direction: bounceDir,
            bar: c,
            atr: safeAtr,
            boundaryLow: zone.lower,
            boundaryHigh: zone.upper,
            entryPrice: targets.entryPrice,
            entryZone: targets.entryZone,
            stopLoss: targets.stopLoss,
            tp1: targets.tp1,
            tp2: targets.tp2,
            blockedBeforeTp1: targets.blockedBeforeTp1,
            minNetRiskReward: minNetRR,
            volatilitySpreadScale: spreadScale,
            maxExtensionAtr: 1.85,
            maxStopAtr: 2.5,
            requireLimitZoneTouch: true,
            htfContext: bounceHtfCtx,
            allowCounterTrend: false,
          })
        : null;

      if (isTrendAware && bounceIndep && !bounceIndep.ok) {
        if (bounceIndep.reasonCode === 'COUNTER-TREND REJECTED') overextensionStats.counterTrendRejected++;
        else if (bounceIndep.reasonCode === 'STOP DISTANCE TOO WIDE') overextensionStats.stopDistanceTooWideRejected++;
        else if (bounceIndep.reasonCode === 'PRICE OVEREXTENDED') {
          overextensionStats.priceOverextendedRejected++;
          if (!bounceIndep.limitFillValidated) overextensionStats.limitFillRejected++;
        }
        rejectedSetups.push({
          id: `crej:bt:${zone.id}:${c.time}`,
          symbol,
          timeframe,
          direction: bounceDir,
          setupKind: specificSetupKind,
          sourceLabel: zone.label,
          time: c.time,
          price: targets.entryPrice,
          score: 0,
          reason: bounceIndep.detailReason ?? bounceIndep.reasonCode,
          overextensionReason: bounceIndep.reasonCode,
          htfDirectionContext: bounceHtfCtx,
          stopDistanceAtr: bounceIndep.stopDistanceAtr,
          extensionDistanceAtr: bounceIndep.extensionDistanceAtr,
          category: bounceIndep.rejectionCategory ?? 'confirmation',
        });
        continue;
      }

      if (targets.isOverextended || targets.blockedBeforeTp1) {
        if (isTrendAware && targets.isOverextended) overextensionStats.priceOverextendedRejected++;
        rejectedSetups.push({
          id: `crej:bt:${zone.id}:${c.time}`,
          symbol,
          timeframe,
          direction: bounceDir,
          setupKind: specificSetupKind,
          sourceLabel: zone.label,
          time: c.time,
          price: targets.entryPrice,
          score: 0,
          reason: targets.isOverextended ? 'Overextended candle' : 'Blocked by opposing zone',
          ...(isTrendAware
            ? {
                overextensionReason: 'PRICE OVEREXTENDED' as OverextensionReasonCode,
                htfDirectionContext: bounceHtfCtx,
              }
            : {}),
          category: targets.blockedBeforeTp1 ? 'rr' : 'confirmation',
        });
        continue;
      }
      const bounceCostCheck = isCostRatioAcceptable(
        symbol,
        timeframe,
        targets.entryPrice,
        targets.stopLoss,
        targets.tp1,
        minNetRR,
        spreadScale
      );
      if (!bounceCostCheck.ok) {
        rejectedSetups.push({
          id: `crej:bcost:${zone.id}:${c.time}`,
          symbol,
          timeframe,
          direction: bounceDir,
          setupKind: specificSetupKind,
          sourceLabel: zone.label,
          time: c.time,
          price: targets.entryPrice,
          score: 0,
          reason: bounceCostCheck.reason ?? 'Cost/Net RR rejected',
          category: bounceCostCheck.costR > bounceCostCheck.maxCostR ? 'cost' : 'rr',
        });
        continue;
      }
      if (barRegimeFeat && i >= 35) {
        const regCheck = isRegimeCompatibleForSR({
          regime: barRegimeFeat.regime,
          setupKind: specificSetupKind,
          timeframe,
          adx: barRegimeFeat.adx,
          efficiencyRatio: barRegimeFeat.efficiencyRatio,
          hasBoundedRange: boundedCorridor,
        });
        if (!regCheck.allowed) {
          rejectedSetups.push({
            id: `crej:breg:${zone.id}:${c.time}`,
            symbol,
            timeframe,
            direction: bounceDir,
            setupKind: specificSetupKind,
            sourceLabel: zone.label,
            time: c.time,
            price: targets.entryPrice,
            score: 0,
            reason: regCheck.reason ?? 'Regime blocked',
            category: 'regime',
          });
          continue;
        }
      }

      lastBounceIdxByZone.set(bounceCanonicalKey, i);
      if (bounceStruct.breakEvent) consumedBreakIds.add(bounceStruct.breakEvent.id);
      const netCalc = computeNetRiskReward({
        entryPrice: targets.entryPrice,
        stopLoss: targets.stopLoss,
        tp1: targets.tp1,
        tp2: targets.tp2,
        costR: bounceCostCheck.costR,
      });
      const breakdown = computeOrthogonalSRScoreBreakdown({
        zoneStrengthScore: zone.strengthScore,
        zoneTier: zone.tier,
        zoneRole: zone.zoneRole,
        zoneFreshness: zone.freshness,
        mtfCount: zone.mtfCount,
        htfAlignment: htfAlign,
        structureAligned: mtfMatch || bounceStruct.hasConfirmedBreak,
        hasConfirmedBosOrChoch: bounceStruct.hasConfirmedBreak || isSweepReclaim,
        isChochOrMssReversal: bounceStruct.isChochOrMss || isSweepReclaim,
        hasPaConfirmation: true,
        paScoreBoost: paMatch?.scoreBoost ?? 5,
        isSweepReclaim,
        bodyRatio,
        closeLocation: conviction.closeLocation,
        volumeRatio: volRatio,
        volumeBacked: zone.volumeBacked,
        regime: barRegimeFeat?.regime,
        setupKind: specificSetupKind,
        estimatedCostR: bounceCostCheck.costR,
        netRiskRewardRatio: netCalc.netRR1,
        clearRoomRR: targets.clearRoomRR,
      });

      const paText = isSweepReclaim
        ? `${bounceDir === 'BUY' ? 'Sweep & Reclaim' : 'Upside Sweep & Rejection'}${paMatch ? ` · ${paMatch.label}` : ''}`
        : paMatch?.label ?? `${bounceDir === 'BUY' ? 'Support' : 'Resistance'} Pin Rejection`;

      const setup: SmartTradeSetupAlert = stampSetupEligibility({
        id: `${symbol}:${timeframe}:causal:${zone.id}:${bounceDir}:BOUNCE:${c.time}`,
        dedupeKey: `${symbol}:${timeframe}:${zone.id}:${bounceDir}:RETEST_CONFIRMED:bounce:${c.time}`,
        symbol,
        timeframe,
        direction: bounceDir,
        stage: 'RETEST_CONFIRMED',
        status: 'TRIGGERED',
        setupKind: specificSetupKind,
        retestOutcome: 'confirmed',
        sourceType: 'sr_zone',
        sourceId: zone.id,
        sourceLabel: zone.label,
        levelStrength,
        levelTier: zone.tier,
        zoneRole: zone.zoneRole,
        zoneFreshness: zone.freshness,
        htfAlignment: htfAlign,
        sessionName: classifyTradingSessionBucket(c.time),
        entryZone: targets.entryZone,
        entryPrice: targets.entryPrice,
        stopLoss: targets.stopLoss,
        tp1: targets.tp1,
        tp2: targets.tp2,
        riskRewardRatio: targets.riskRewardRatio,
        tp2RiskReward: targets.tp2RiskReward,
        netRiskRewardRatio: netCalc.netRR1,
        netTp2RiskReward: netCalc.netRR2,
        confluenceScore: breakdown.netTotal,
        scoreBreakdown: breakdown,
        confirmationStatusLabel: isTrendAware
          ? `SETUP CONFIRMED — ${bounceDir} ${formatSRSetupKindLabel(specificSetupKind)}`
          : `${bounceDir} ${formatSRSetupKindLabel(specificSetupKind)}`,
        confirmationDetails: [`Causal ${zone.tier}-Tier ${zone.label}`, `Reaction: ${paText}`, `Net R:R 1:${netCalc.netRR1.toFixed(2)}`],
        obstructionWarning: targets.obstructionWarning,
        marketStructureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
        mtfTrend: barTrend,
        paPattern: paText,
        volumeRatio: volRatio,
        hasTrendlineConfluence: false,
        marketRegime: barRegimeFeat?.regime,
        estimatedCostR: bounceCostCheck.costR,
        executionEntryAnchor: 'CANDLE_CLOSE',
        ...(isTrendAware && bounceIndep
          ? {
              overextensionReason: 'SETUP CONFIRMED' as OverextensionReasonCode,
              htfDirectionContext: bounceHtfCtx,
              stopDistanceAtr: bounceIndep.stopDistanceAtr,
              extensionDistanceAtr: bounceIndep.extensionDistanceAtr,
              limitFillValidated: bounceIndep.limitFillValidated,
              limitFillPrice: bounceIndep.limitFillPrice,
            }
          : {}),
        breakoutTime: null,
        retestTime: c.time * 1000,
        detectedAt: c.time * 1000,
        updatedAt: c.time * 1000,
        triggeredAt: c.time * 1000,
        expiredAt: null,
      });
      const bounceMarker: BreakoutRetestMarker = {
        id: `${symbol}:${timeframe}:mk:bounce:${zone.id}:${c.time}`,
        symbol,
        timeframe,
        kind: 'bounce_confirmed',
        direction: bounceDir,
        sourceType: 'sr_zone',
        sourceId: zone.id,
        sourceLabel: zone.label,
        levelStrength,
        stage: 'RETEST_CONFIRMED',
        retestOutcome: 'confirmed',
        time: c.time,
        price: roundPrice(bounceDir === 'BUY' ? c.low : c.high, c.close),
        levelPrice: roundPrice(zone.midpoint, c.close),
        volumeRatio: volRatio,
        bodyRatio: Number(bodyRatio.toFixed(2)),
        paConfirmation: paText,
        mtfTrend: barTrend,
        structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
        confluenceScore: breakdown.netTotal,
        detail: `${zone.label} ${formatSRSetupKindLabel(specificSetupKind)} (${paText})`,
      };
      emittedCandidates.push({ setup, entryIdx: i, marker: bounceMarker });
      openTradesForCausalCooldown.push({
        zoneDirKey: bounceZoneDirKey,
        record: buildSRSignalRecordFromSetup(setup, 'candle_replay'),
      });
      zoneIdsWithSignalThisBar.add(zone.id);
    }

    // 2B. Process grouped impulse breach events on bar `i` (trend_aware mode only)
    if (isTrendAware && barRawBreaches.length > 0) {
      const groupedEvents = groupImpulseBreaches({
        symbol,
        timeframe,
        barTime: c.time,
        breaches: barRawBreaches,
      });

      for (const evt of groupedEvents) {
        const primary = evt.primary;
        const zone = primary.zone;
        const dir = evt.direction;
        const isBuy = dir === 'BUY';
        const zoneTier: SRZoneTier = zone.tier;
        const zoneStrength: 'Strong' | 'Weak' = zoneTier === 'S' || zoneTier === 'A' ? 'Strong' : 'Weak';

        overextensionStats.groupedImpulseEvents++;
        if (evt.breachedLevels.length > 1) {
          overextensionStats.duplicateZonesSuppressed += evt.breachedLevels.length - 1;
        }

        // Counter-trend overextended impulse -> immediately reject (no chase, no pullback watch)
        if (primary.isOverextendedBreakout && primary.trendAlignment === 'counter_trend') {
          overextensionStats.counterTrendRejected++;
          rejectedSetups.push({
            id: `crej:ct:${evt.impulseEventId}`,
            symbol,
            timeframe,
            direction: dir,
            setupKind: 'breakout_retest',
            sourceLabel:
              evt.breachedLevels.length > 1
                ? `${zone.label} (+${evt.breachedLevels.length - 1} grouped)`
                : zone.label,
            time: c.time,
            price: roundPrice(c.close, c.close),
            score: 0,
            reason: `COUNTER-TREND REJECTED: ${dir} impulse opposes confirmed 1D/4H direction (1D ${primary.htfContext.daily.toUpperCase()} / 4H ${primary.htfContext.h4.toUpperCase()})`,
            overextensionReason: 'COUNTER-TREND REJECTED',
            htfDirectionContext: primary.htfContext,
            impulseEventId: evt.impulseEventId,
            breachedLevels: evt.breachedLevels,
            extensionDistanceAtr: Number(primary.distBeyondAtr.toFixed(2)),
            category: 'mtf_conflict',
          });
          continue;
        }

        const isExplosiveConfirmed =
          primary.isExplosiveAlignedCandidate &&
          !primary.isOverextendedBreakout &&
          primary.trendAlignment !== 'counter_trend';

        let emittedTrendAwareImmediate = false;
        if (isExplosiveConfirmed) {
          const boTargets = computeCausalTargets({
            direction: dir,
            entryPrice: c.close,
            boundaryLow: evt.combinedLower,
            boundaryHigh: evt.combinedUpper,
            retestWickExtreme: isBuy ? Math.min(c.low, evt.combinedLower) : Math.max(c.high, evt.combinedUpper),
            atr: safeAtr,
            zones,
            minRiskReward: config.minRiskReward,
            referencePrice: c.close,
          });
          const spreadScale = barRegimeFeat?.regime === 'High Volatility' ? 1.2 : 1.0;
          const boIndep = validateOverextendedSetupIndependent({
            symbol,
            timeframe,
            direction: dir,
            bar: c,
            atr: safeAtr,
            boundaryLow: evt.combinedLower,
            boundaryHigh: evt.combinedUpper,
            entryPrice: boTargets.entryPrice,
            entryZone: boTargets.entryZone,
            stopLoss: boTargets.stopLoss,
            tp1: boTargets.tp1,
            tp2: boTargets.tp2,
            blockedBeforeTp1: boTargets.blockedBeforeTp1,
            minNetRiskReward: minNetRR,
            volatilitySpreadScale: spreadScale,
            maxExtensionAtr: 1.25,
            maxStopAtr: 2.5,
            requireLimitZoneTouch: false,
            htfContext: primary.htfContext,
            allowCounterTrend: false,
          });
          const boCost = isCostRatioAcceptable(
            symbol,
            timeframe,
            boTargets.entryPrice,
            boTargets.stopLoss,
            boTargets.tp1,
            minNetRR,
            spreadScale
          );
          const boRegOk =
            !barRegimeFeat ||
            i < 35 ||
            isRegimeCompatibleForSR({
              regime: barRegimeFeat.regime,
              setupKind: 'confirmed_breakout',
              timeframe,
              adx: barRegimeFeat.adx,
              efficiencyRatio: barRegimeFeat.efficiencyRatio,
            }).allowed;

          if (boIndep.ok && !boTargets.isOverextended && !boTargets.blockedBeforeTp1 && boCost.ok && boRegOk) {
            const taBoStruct = findUnconsumedCausalStructureBreak({
              breaks: causalStructureBreaks,
              consumedIds: consumedBreakIds,
              direction: dir,
              barTime: c.time,
              lookbackSec: breakLookbackSec,
            });
            if (taBoStruct.breakEvent) consumedBreakIds.add(taBoStruct.breakEvent.id);
            const netBo = computeNetRiskReward({
              entryPrice: boTargets.entryPrice,
              stopLoss: boTargets.stopLoss,
              tp1: boTargets.tp1,
              tp2: boTargets.tp2,
              costR: boCost.costR,
            });
            const boBreakdown = computeOrthogonalSRScoreBreakdown({
              zoneStrengthScore: zone.strengthScore,
              zoneTier,
              zoneRole: zone.zoneRole,
              zoneFreshness: zone.freshness,
              mtfCount: zone.mtfCount,
              htfAlignment: 'Aligned',
              structureAligned: true,
              hasConfirmedBosOrChoch: taBoStruct.hasConfirmedBreak,
              isChochOrMssReversal: taBoStruct.isChochOrMss,
              hasPaConfirmation: true,
              paScoreBoost: primary.paScoreBoost,
              bodyRatio,
              closeLocation: primary.closeLocation,
              volumeRatio: volRatio,
              volumeBacked: zone.volumeBacked,
              regime: barRegimeFeat?.regime,
              setupKind: 'confirmed_breakout',
              estimatedCostR: boCost.costR,
              netRiskRewardRatio: netBo.netRR1,
              clearRoomRR: boTargets.clearRoomRR,
            });
            const confBoSetup: SmartTradeSetupAlert = stampSetupEligibility({
              id: `${symbol}:${timeframe}:causal:${zone.id}:${dir}:CONF_BO:${c.time}`,
              dedupeKey: `${symbol}:${timeframe}:${zone.id}:${dir}:RETEST_CONFIRMED:cbo:${c.time}`,
              symbol,
              timeframe,
              direction: dir,
              stage: 'RETEST_CONFIRMED',
              status: 'TRIGGERED',
              setupKind: 'confirmed_breakout',
              retestOutcome: 'confirmed',
              sourceType: 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength: zoneStrength,
              levelTier: zoneTier,
              zoneRole: zone.zoneRole,
              zoneFreshness: zone.freshness,
              htfAlignment: 'Aligned',
              sessionName: classifyTradingSessionBucket(c.time),
              entryZone: boTargets.entryZone,
              entryPrice: boTargets.entryPrice,
              stopLoss: boTargets.stopLoss,
              tp1: boTargets.tp1,
              tp2: boTargets.tp2,
              riskRewardRatio: boTargets.riskRewardRatio,
              tp2RiskReward: boTargets.tp2RiskReward,
              netRiskRewardRatio: netBo.netRR1,
              netTp2RiskReward: netBo.netRR2,
              confluenceScore: boBreakdown.netTotal,
              scoreBreakdown: boBreakdown,
              confirmationStatusLabel: `SETUP CONFIRMED — ${dir} Confirmed ${isBuy ? 'Breakout' : 'Breakdown'}`,
              confirmationDetails: [`${zoneTier}-Tier ${zone.label} broken cleanly`, `Net R:R 1:${netBo.netRR1.toFixed(2)}`],
              obstructionWarning: boTargets.obstructionWarning,
              marketStructureContext: `${barTrend.toUpperCase()} (Confirmed ${isBuy ? 'Breakout' : 'Breakdown'})`,
              mtfTrend: barTrend,
              paPattern: primary.paLabel,
              volumeRatio: volRatio,
              hasTrendlineConfluence: false,
              marketRegime: barRegimeFeat?.regime,
              estimatedCostR: boCost.costR,
              executionEntryAnchor: 'CANDLE_CLOSE',
              overextensionReason: 'SETUP CONFIRMED',
              htfDirectionContext: primary.htfContext,
              impulseEventId: evt.impulseEventId,
              breachedLevels: evt.breachedLevels,
              stopDistanceAtr: boIndep.stopDistanceAtr,
              extensionDistanceAtr: boIndep.extensionDistanceAtr,
              limitFillValidated: boIndep.limitFillValidated,
              limitFillPrice: boIndep.limitFillPrice,
              breakoutTime: c.time * 1000,
              retestTime: c.time * 1000,
              detectedAt: c.time * 1000,
              updatedAt: c.time * 1000,
              triggeredAt: c.time * 1000,
              expiredAt: null,
            });
            const boConfMarker: BreakoutRetestMarker = {
              id: `${symbol}:${timeframe}:mk:bo:${zone.id}:${dir}:${c.time}`,
              symbol,
              timeframe,
              kind: 'breakout_confirmed',
              direction: dir,
              sourceType: 'sr_zone',
              sourceId: zone.id,
              sourceLabel:
                evt.breachedLevels.length > 1
                  ? `${zone.label} (+${evt.breachedLevels.length - 1} grouped)`
                  : zone.label,
              levelStrength: zoneStrength,
              stage: 'RETEST_CONFIRMED',
              retestOutcome: 'confirmed',
              time: c.time,
              price: roundPrice(c.close, c.close),
              levelPrice: roundPrice(primary.boundary, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: primary.paLabel,
              mtfTrend: barTrend,
              structureContext: `${barTrend.toUpperCase()} (Confirmed ${isBuy ? 'Breakout' : 'Breakdown'})`,
              confluenceScore: boBreakdown.netTotal,
              detail: `Confirmed ${isBuy ? 'bullish breakout' : 'bearish breakdown'} (${primary.paLabel})`,
            };
            emittedCandidates.push({ setup: confBoSetup, entryIdx: i, marker: boConfMarker });
            openTradesForCausalCooldown.push({
              zoneDirKey: `${getCanonicalZoneKey(symbol, timeframe, zone.midpoint)}:${dir}`,
              record: buildSRSignalRecordFromSetup(confBoSetup, 'candle_replay'),
            });
            for (const lvl of evt.breachedLevels) zoneIdsWithSignalThisBar.add(lvl.zoneId);
            emittedTrendAwareImmediate = true;
          } else if (!boIndep.ok) {
            if (boIndep.reasonCode === 'COUNTER-TREND REJECTED') overextensionStats.counterTrendRejected++;
            else if (boIndep.reasonCode === 'STOP DISTANCE TOO WIDE') overextensionStats.stopDistanceTooWideRejected++;
            else if (boIndep.reasonCode === 'PRICE OVEREXTENDED') overextensionStats.priceOverextendedRejected++;
            rejectedSetups.push({
              id: `crej:cbo:${evt.impulseEventId}`,
              symbol,
              timeframe,
              direction: dir,
              setupKind: 'confirmed_breakout',
              sourceLabel: zone.label,
              time: c.time,
              price: boTargets.entryPrice,
              score: 0,
              reason: boIndep.detailReason ?? boIndep.reasonCode,
              overextensionReason: boIndep.reasonCode,
              htfDirectionContext: primary.htfContext,
              impulseEventId: evt.impulseEventId,
              breachedLevels: evt.breachedLevels,
              stopDistanceAtr: boIndep.stopDistanceAtr,
              extensionDistanceAtr: boIndep.extensionDistanceAtr,
              category: boIndep.rejectionCategory ?? 'confirmation',
            });
          }
        }

        if (!emittedTrendAwareImmediate) {
          // Single Pullback Watch / Pending Retest entry ONLY when immediate breakout confirmation did not fire
          if (primary.isOverextendedBreakout) {
            overextensionStats.pullbackWatchesCreated++;
          }
          contextMarkers.push({
            id: `${symbol}:${timeframe}:mk:bo:${evt.impulseEventId}`,
            symbol,
            timeframe,
            kind: 'breakout_confirmed',
            direction: dir,
            sourceType: 'sr_zone',
            sourceId: zone.id,
            sourceLabel:
              evt.breachedLevels.length > 1
                ? `${zone.label} (+${evt.breachedLevels.length - 1} grouped)`
                : zone.label,
            levelStrength: zoneStrength,
            stage: 'BREAKOUT_CONFIRMED',
            retestOutcome: 'pending',
            time: c.time,
            price: roundPrice(c.close, c.close),
            levelPrice: roundPrice(primary.boundary, c.close),
            volumeRatio: volRatio,
            bodyRatio: Number(bodyRatio.toFixed(2)),
            paConfirmation: primary.isOverextendedBreakout
              ? `WAITING FOR PULLBACK (${primary.distBeyondAtr.toFixed(2)} ATR)`
              : primary.paLabel,
            mtfTrend: barTrend,
            structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
            confluenceScore: Math.min(92, 52 + (zoneStrength === 'Strong' ? 14 : 6)),
            detail: primary.isOverextendedBreakout
              ? `WAITING FOR PULLBACK after ${evt.breachedLevels.length} zone impulse breach`
              : `Confirmed ${isBuy ? 'bullish breakout' : 'bearish breakdown'} (${primary.paLabel})`,
          });

          activeBreakouts.set(evt.impulseEventId, {
            zoneId: zone.id,
            canonicalKey: getCanonicalZoneKey(symbol, timeframe, (evt.combinedLower + evt.combinedUpper) / 2),
            zoneIds: evt.breachedLevels.map((l) => l.zoneId),
            canonicalKeys: evt.breachedLevels.map((l) => getCanonicalZoneKey(symbol, timeframe, (l.lower + l.upper) / 2)),
            impulseEventId: evt.impulseEventId,
            breachedLevels: evt.breachedLevels,
            idx: i,
            direction: dir,
            boundary: primary.boundary,
            zoneLower: evt.combinedLower,
            zoneUpper: evt.combinedUpper,
            zoneMidpoint: (evt.combinedLower + evt.combinedUpper) / 2,
            volumeRatio: volRatio,
            bodyRatio,
            paLabel: primary.paLabel,
            extensionDistanceAtr: Number(primary.distBeyondAtr.toFixed(2)),
            isOverextendedBreakout: primary.isOverextendedBreakout,
            watchlistState: 'PULLBACK_WATCH',
            overextensionReason: 'WAITING FOR PULLBACK',
            htfDirectionContext: primary.htfContext,
          });
        }
      }
    }
  }

  // Per-bar causal opposing-direction & horizontal-vs-trendline arbitration, then chronological ascending cooldown dedup
  const causalBarPriority = (s: SmartTradeSetupAlert): number => {
    let score = s.scoreBreakdown?.netTotal ?? s.confluenceScore;
    if (
      (s.direction === 'BUY' && s.mtfTrend === 'bullish') ||
      (s.direction === 'SELL' && s.mtfTrend === 'bearish')
    ) {
      score += 55;
    }
    if (s.sourceType === 'confluence') score += 22;
    else if (s.sourceType === 'sr_zone') score += 16;
    else score += 4;
    if (s.zoneRole === 'major') score += 10;
    if (s.levelTier === 'S') score += 18;
    else if (s.levelTier === 'A') score += 12;
    if (s.setupKind === 'breakout_retest' || s.setupKind === 'zone_flip') score += 8;
    return score + Math.min(18, (s.netRiskRewardRatio ?? s.riskRewardRatio) * 4.5);
  };
  const bestByBar = new Map<number, { setup: SmartTradeSetupAlert; entryIdx: number; marker: BreakoutRetestMarker }>();
  for (const cand of emittedCandidates) {
    const prevBarCand = bestByBar.get(cand.entryIdx);
    if (!prevBarCand) {
      bestByBar.set(cand.entryIdx, cand);
      continue;
    }
    if (causalBarPriority(cand.setup) > causalBarPriority(prevBarCand.setup)) {
      bestByBar.set(cand.entryIdx, cand);
    }
  }

  const deduped: Array<{ setup: SmartTradeSetupAlert; entryIdx: number; marker: BreakoutRetestMarker }> = [];
  const sorted = Array.from(bestByBar.values()).sort(
    (a, b) => a.entryIdx - b.entryIdx || b.setup.confluenceScore - a.setup.confluenceScore
  );
  for (const cand of sorted) {
    const risk = Math.abs(cand.setup.entryPrice - cand.setup.stopLoss);
    const tol = Math.max(cand.setup.entryPrice * 0.005, risk * 1.1);
    const sameDirDup = deduped.some(
      (kept) =>
        kept.setup.direction === cand.setup.direction &&
        Math.abs(kept.entryIdx - cand.entryIdx) <= 2 &&
        Math.abs(kept.setup.entryPrice - cand.setup.entryPrice) <= tol
    );
    if (sameDirDup) continue;

    // Cross-bar opposing cooldown: prevent rapid 1-2 bar BUY->SELL / SELL->BUY flip-flops unless higher-priority reversal
    const recentOpposing = deduped.find(
      (kept) =>
        kept.setup.direction !== cand.setup.direction &&
        cand.entryIdx - kept.entryIdx <= 2
    );
    if (recentOpposing) {
      const isGenuineReversalOverride =
        (cand.setup.setupKind === 'failed_breakout' || cand.setup.setupKind === 'liquidity_sweep_reversal') &&
        causalBarPriority(cand.setup) > causalBarPriority(recentOpposing.setup) + 6;
      if (!isGenuineReversalOverride) continue;
    }

    deduped.push(cand);
  }

  // Strictly causal forward grading on ALL deduped signals BEFORE display truncation!
  const priorGradedCache =
    incrementalResume?.gradedCache ??
    new Map<string, { record: SRSignalHistoryRecord; gradedUpToIdx: number }>();
  const nextGradedCache = new Map<string, { record: SRSignalHistoryRecord; gradedUpToIdx: number }>();
  const gradedByCandidateId = new Map<string, SRSignalHistoryRecord>();

  const allGradedFull: SRSignalHistoryRecord[] = deduped
    .map((cand) => {
      const cachedGrad = priorGradedCache.get(cand.setup.id);
      let finalRecord: SRSignalHistoryRecord;
      if (cachedGrad) {
        if (isTerminalRecordOutcome(cachedGrad.record.outcome)) {
          finalRecord = cachedGrad.record;
        } else {
          const deltaBars = closedCandles.slice(cachedGrad.gradedUpToIdx + 1);
          finalRecord =
            deltaBars.length > 0
              ? gradeSRSignalAgainstCandles(cachedGrad.record, deltaBars, 'candle_replay').record
              : cachedGrad.record;
        }
      } else {
        const base = buildSRSignalRecordFromSetup(cand.setup, 'candle_replay');
        const forwardBars = closedCandles.slice(cand.entryIdx + 1);
        finalRecord = gradeSRSignalAgainstCandles(base, forwardBars, 'candle_replay').record;
      }
      finalRecord = stampRecordEligibility(finalRecord);
      nextGradedCache.set(cand.setup.id, { record: finalRecord, gradedUpToIdx: lastClosedIdx });
      gradedByCandidateId.set(cand.setup.id, finalRecord);
      return finalRecord;
    })
    .sort((a, b) => b.entryTime - a.entryTime);

  const strictListFull = allGradedFull.filter((r) => isStrictAPlusSRRecord(r));

  // Compute statistical validation & BH-FDR across full un-truncated signal set
  const accuracy = computeSRAccuracyStats(allGradedFull);
  const setupKindBuckets = new Map<string, SRSignalHistoryRecord[]>();
  const tierBuckets = new Map<string, SRSignalHistoryRecord[]>();
  for (const r of allGradedFull) {
    const sk = setupKindBuckets.get(r.setupKind) ?? [];
    sk.push(r);
    setupKindBuckets.set(r.setupKind, sk);
    const tk = tierBuckets.get(String(r.levelTier)) ?? [];
    tk.push(r);
    tierBuckets.set(String(r.levelTier), tk);
  }
  accuracy.bySetupKind = attachFdrToBreakdownRows(accuracy.bySetupKind, setupKindBuckets);
  accuracy.byTier = attachFdrToBreakdownRows(accuracy.byTier, tierBuckets);

  const strictAPlusAccuracy = computeSRAccuracyStats(strictListFull);
  const strictSetupKindBuckets = new Map<string, SRSignalHistoryRecord[]>();
  const strictTierBuckets = new Map<string, SRSignalHistoryRecord[]>();
  for (const r of strictListFull) {
    const sk = strictSetupKindBuckets.get(r.setupKind) ?? [];
    sk.push(r);
    strictSetupKindBuckets.set(r.setupKind, sk);
    const tk = strictTierBuckets.get(String(r.levelTier)) ?? [];
    tk.push(r);
    strictTierBuckets.set(String(r.levelTier), tk);
  }
  strictAPlusAccuracy.bySetupKind = attachFdrToBreakdownRows(strictAPlusAccuracy.bySetupKind, strictSetupKindBuckets);
  strictAPlusAccuracy.byTier = attachFdrToBreakdownRows(strictAPlusAccuracy.byTier, strictTierBuckets);

  const { validationSummary, preHoldoutRecords } = validateCausalSRSplits({
    records: allGradedFull,
    candles: closedCandles,
    warmupBars,
    purgeGapBars: 72,
  });
  const calibration = computeSRCalibrationSummary(preHoldoutRecords);

  const {
    validationSummary: strictValidationSummary,
    preHoldoutRecords: strictPreHoldoutRecords,
  } = validateCausalSRSplits({
    records: strictListFull,
    candles: closedCandles,
    warmupBars,
    purgeGapBars: 72,
  });
  const strictCalibration = computeSRCalibrationSummary(strictPreHoldoutRecords);

  const activeSetups: SmartTradeSetupAlert[] = deduped
    .filter((cand) => {
      if (lastClosedIdx - cand.entryIdx > 12) return false;
      const graded = gradedByCandidateId.get(cand.setup.id);
      return graded ? !isTerminalRecordOutcome(graded.outcome) : cand.entryIdx === lastClosedIdx;
    })
    .map((cand) => cand.setup)
    .sort((a, b) => (b.retestTime ?? b.detectedAt) - (a.retestTime ?? a.detectedAt))
    .slice(0, 14);

  const lastBar = closedCandles[lastClosedIdx];
  const lastAtr = atrSeries[lastClosedIdx] ?? Math.max(1e-8, lastBar.close * 0.003);
  const lastTrend = getCausalMtfConsensus(lastClosedIdx, lastBar.time);
  const pullbackWatchlist: SmartTradeSetupAlert[] = Array.from(activeBreakouts.values())
    .sort((a, b) => b.idx - a.idx)
    .slice(0, 10)
    .map((bo) => {
      const boTargets = computeCausalTargets({
        direction: bo.direction,
        entryPrice: bo.boundary,
        boundaryLow: bo.zoneLower,
        boundaryHigh: bo.zoneUpper,
        retestWickExtreme: bo.direction === 'BUY' ? bo.zoneLower : bo.zoneUpper,
        atr: lastAtr,
        zones: cachedZones,
        minRiskReward: config.minRiskReward,
        referencePrice: lastBar.close,
      });
      const boTimeMs = closedCandles[bo.idx].time * 1000;
      return {
        id: `${symbol}:${timeframe}:causal:watch:${bo.impulseEventId}`,
        dedupeKey: `${symbol}:${timeframe}:${bo.zoneId}:${bo.direction}:BREAKOUT_CONFIRMED:${closedCandles[bo.idx].time}`,
        symbol,
        timeframe,
        direction: bo.direction,
        stage: 'BREAKOUT_CONFIRMED',
        status: 'ACTIVE',
        setupKind: 'breakout_retest',
        retestOutcome: 'pending',
        sourceType: 'sr_zone',
        sourceId: bo.zoneId,
        sourceLabel:
          bo.breachedLevels.length > 1
            ? `${bo.breachedLevels[0]?.label ?? 'S&R Zone'} (+${bo.breachedLevels.length - 1})`
            : bo.breachedLevels[0]?.label ?? 'Causal S&R Zone',
        levelStrength: 'Strong',
        levelTier: 'A',
        zoneRole: 'major',
        entryZone: boTargets.entryZone,
        entryPrice: boTargets.entryPrice,
        stopLoss: boTargets.stopLoss,
        tp1: boTargets.tp1,
        tp2: boTargets.tp2,
        riskRewardRatio: boTargets.riskRewardRatio,
        tp2RiskReward: boTargets.tp2RiskReward,
        confluenceScore: 68,
        confirmationStatusLabel: bo.isOverextendedBreakout
          ? `WAITING FOR PULLBACK (${bo.extensionDistanceAtr.toFixed(2)} ATR)`
          : `${bo.direction} Breakout Confirmed · Awaiting Retest`,
        confirmationDetails: [
          `Breakout PA: ${bo.paLabel}`,
          `Entry pullback zone ${boTargets.entryZone.lower} – ${boTargets.entryZone.upper}`,
        ],
        marketStructureContext: `${lastTrend.toUpperCase()} (Causal Pullback Watch)`,
        mtfTrend: lastTrend,
        paPattern: bo.paLabel,
        volumeRatio: bo.volumeRatio,
        hasTrendlineConfluence: false,
        overextensionReason: bo.overextensionReason,
        watchlistState: bo.watchlistState,
        htfDirectionContext: bo.htfDirectionContext,
        impulseEventId: bo.impulseEventId,
        breachedLevels: bo.breachedLevels,
        extensionDistanceAtr: bo.extensionDistanceAtr,
        executionEligible: false,
        executionEligibilityStatus: 'DISPLAY_ONLY',
        executionEligibilityReason: 'Breakout pullback watch awaiting retest confirmation.',
        breakoutTime: boTimeMs,
        retestTime: null,
        detectedAt: boTimeMs,
        updatedAt: lastBar.time * 1000,
        triggeredAt: null,
        expiredAt: null,
      };
    });

  const recentDeduped = deduped.slice(-maxRecords);
  const displaySignals = allGradedFull.slice(0, maxRecords);
  const displayStrict = strictListFull.slice(0, maxRecords);

  const markerPriority = (k: BreakoutRetestMarker['kind']) => {
    switch (k) {
      case 'retest_confirmed':
      case 'bounce_confirmed':
        return 7;
      case 'tl_retest_confirmed':
        return 6;
      case 'breakout_confirmed':
        return 5;
      case 'tl_breakout':
        return 4;
      case 'retest_failed':
      case 'tl_retest_failed':
        return 3;
      case 'false_breakout_sweep':
        return 2;
      default:
        return 1;
    }
  };
  const causalMarkersByBarDir = new Map<string, BreakoutRetestMarker>();
  for (const mk of [...contextMarkers, ...recentDeduped.map((d) => d.marker)]) {
    const key = `${mk.time}:${mk.direction}`;
    const prevMk = causalMarkersByBarDir.get(key);
    if (
      !prevMk ||
      markerPriority(mk.kind) > markerPriority(prevMk.kind) ||
      (markerPriority(mk.kind) === markerPriority(prevMk.kind) && mk.confluenceScore > prevMk.confluenceScore)
    ) {
      causalMarkersByBarDir.set(key, mk);
    }
  }
  const causalMarkers = Array.from(causalMarkersByBarDir.values())
    .sort((a, b) => a.time - b.time)
    .slice(-80);

  void tfMs;

  const liveHtfTrendContext = htfDirectionTracker.getDirectionAt(
    closedCandles[lastClosedIdx].time,
    barSec
  );
  const strategyEligibilitySummary = getSRStrategyEligibilityCatalog();
  const fullResultWithoutSlice: Omit<
    CausalSRBacktestResult,
    'signals' | 'strictAPlusSignals' | 'signalsTruncated'
  > = {
    totalSignalsCount: allGradedFull.length,
    strictTotalSignalsCount: strictListFull.length,
    activeSetups,
    pullbackWatchlist,
    markers: causalMarkers,
    rejectedSetups: rejectedSetups.slice(-40).reverse(),
    htfTrendContext: liveHtfTrendContext,
    pullbackWatchlistCount: activeBreakouts.size,
    overextensionStats,
    accuracy,
    strictAPlusAccuracy,
    validationSummary,
    calibration,
    strictValidationSummary,
    strictCalibration,
    strategyEligibilitySummary,
    barsEvaluated: Math.max(0, lastClosedIdx - warmupBars + 1),
    warmupBars,
  };

  if (CAUSAL_SESSION_CACHE.size >= MAX_CAUSAL_SESSION_CACHE && !CAUSAL_SESSION_CACHE.has(cacheKey)) {
    const oldestKey = CAUSAL_SESSION_CACHE.keys().next().value;
    if (oldestKey) CAUSAL_SESSION_CACHE.delete(oldestKey);
  }
  CAUSAL_SESSION_CACHE.set(cacheKey, {
    lastClosedIdx,
    closedLen: closedCandles.length,
    closedPrefix: closedCandles.map((bar) => ({
      time: bar.time,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
    })),
    dailySig,
    mtfSig,
    activeBreakouts: structuredClone(activeBreakouts),
    lastBounceIdxByZone: structuredClone(lastBounceIdxByZone),
    zoneDirSlCooldownUntilIdx: structuredClone(zoneDirSlCooldownUntilIdx),
    openTradesForCausalCooldown: structuredClone(openTradesForCausalCooldown),
    cachedZones: structuredClone(cachedZones),
    lastZoneRebuildIdx,
    lastZoneDayKey,
    currentDayOpen,
    currentDayOpenTime,
    currentWeekOpen,
    currentWeekOpenTime,
    lastWeekStart,
    seenSwingPtr,
    tlConfirmedHighs: structuredClone(tlConfirmedHighs),
    tlConfirmedLows: structuredClone(tlConfirmedLows),
    seenTlPivotKeys: structuredClone(seenTlPivotKeys),
    causalTrendlines: structuredClone(causalTrendlines),
    causalTlSwingPtr,
    consumedBreakIds: structuredClone(consumedBreakIds),
    emittedCandidates: structuredClone(emittedCandidates),
    contextMarkers: structuredClone(contextMarkers),
    rejectedSetups: structuredClone(rejectedSetups),
    overextensionStats: structuredClone(overextensionStats),
    gradedCache: nextGradedCache,
    allGradedFull,
    strictListFull,
    fullResultWithoutSlice,
  });

  return {
    ...fullResultWithoutSlice,
    signals: displaySignals,
    strictAPlusSignals: displayStrict,
    signalsTruncated:
      allGradedFull.length > displaySignals.length ||
      strictListFull.length > displayStrict.length,
  };
}
