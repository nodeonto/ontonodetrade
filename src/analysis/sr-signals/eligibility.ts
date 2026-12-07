import type {
  ExecutionEligibilityStatus,
  InstrumentSymbol,
  SRSignalHistoryRecord,
  SRSignalSetupKind,
  SRStrategyEligibilityEntry,
  SmartTradeSetupAlert,
  Timeframe,
} from '../../shared/types/index.ts';
import { getMaxAllowedCostR } from './edge-filters.ts';
import { isStrictAPlusSRRecord, isStrictAPlusSRSetup } from './history.ts';

export const SR_STRATEGY_ELIGIBILITY_REGISTRY: Readonly<Record<string, SRStrategyEligibilityEntry>> = {
  breakout_retest: {
    strategyKey: 'breakout_retest',
    label: 'Breakout & Retest',
    category: 'signal_strategy',
    status: 'PAPER_ONLY',
    executionEligible: false,
    approvedTimeframes: [],
    approvedSymbols: [],
    reason:
      'Paper-research only: post-Step-2.5 entry-anchor and swing-TF walk-forward edge requires fresh forward validation before live execution.',
  },
  zone_flip: {
    strategyKey: 'zone_flip',
    label: 'S/R Zone Flip',
    category: 'signal_strategy',
    status: 'PAPER_ONLY',
    executionEligible: false,
    approvedTimeframes: [],
    approvedSymbols: [],
    reason:
      'Paper-research only: asymmetric BUY/SELL behavior and insufficient validated OOS trade count.',
  },
  trend_continuation: {
    strategyKey: 'trend_continuation',
    label: 'Trend Continuation',
    category: 'signal_strategy',
    status: 'PAPER_ONLY',
    executionEligible: false,
    approvedTimeframes: [],
    approvedSymbols: [],
    reason:
      'Paper-research only: pending statistically significant multi-fold walk-forward validation (n >= 30 OOS resolved).',
  },
  support_rejection_buy: {
    strategyKey: 'support_rejection_buy',
    label: 'Support Rejection BUY',
    category: 'signal_strategy',
    status: 'PAPER_ONLY',
    executionEligible: false,
    approvedTimeframes: [],
    approvedSymbols: [],
    reason:
      'Paper-research only: insufficient independent OOS sample size (< 30 resolved trades).',
  },
  resistance_rejection_sell: {
    strategyKey: 'resistance_rejection_sell',
    label: 'Resistance Rejection SELL',
    category: 'signal_strategy',
    status: 'PAPER_ONLY',
    executionEligible: false,
    approvedTimeframes: [],
    approvedSymbols: [],
    reason:
      'Paper-research only: insufficient independent OOS sample size (< 30 resolved trades).',
  },
  range_rejection: {
    strategyKey: 'range_rejection',
    label: 'Range Boundary Rejection',
    category: 'signal_strategy',
    status: 'PAPER_ONLY',
    executionEligible: false,
    approvedTimeframes: [],
    approvedSymbols: [],
    reason:
      'Paper-research only: requires bounded range regime and larger out-of-sample sample verification.',
  },
  trendline_retest: {
    strategyKey: 'trendline_retest',
    label: 'Trendline Retest',
    category: 'signal_strategy',
    status: 'PAPER_ONLY',
    executionEligible: false,
    approvedTimeframes: [],
    approvedSymbols: [],
    reason:
      'Paper-research only: causal trendline parity established, pending independent >= 30-trade OOS approval.',
  },
  confirmed_breakout: {
    strategyKey: 'confirmed_breakout',
    label: 'Confirmed Breakout',
    category: 'signal_strategy',
    status: 'BLOCKED',
    executionEligible: false,
    approvedTimeframes: [],
    approvedSymbols: [],
    reason:
      'Blocked from execution: failed OOS and Strict A+ walk-forward validation in quantitative audit.',
  },
  failed_breakout: {
    strategyKey: 'failed_breakout',
    label: 'Failed Breakout Trap',
    category: 'signal_strategy',
    status: 'BLOCKED',
    executionEligible: false,
    approvedTimeframes: [],
    approvedSymbols: [],
    reason:
      'Blocked from execution: negative Strict A+ OOS/Holdout expectancy and counter-trend exposure.',
  },
  liquidity_sweep_reversal: {
    strategyKey: 'liquidity_sweep_reversal',
    label: 'Liquidity Sweep Reversal',
    category: 'signal_strategy',
    status: 'BLOCKED',
    executionEligible: false,
    approvedTimeframes: [],
    approvedSymbols: [],
    reason:
      'Blocked from execution: severe Holdout/intraday drawdown and negative net expectancy in quantitative audit.',
  },
  bounce_reversal: {
    strategyKey: 'bounce_reversal',
    label: 'Zone Bounce / Sweep (Legacy Alias)',
    category: 'deprecated_alias',
    status: 'DEPRECATED',
    executionEligible: false,
    approvedTimeframes: [],
    approvedSymbols: [],
    reason:
      'Deprecated legacy alias superseded by specialized bounce/flip/sweep strategies; retained only for historical record decoding.',
  },
  dynamic_ema: {
    strategyKey: 'dynamic_ema',
    label: 'Dynamic EMA 20 / 50 / 200',
    category: 'display_only_indicator',
    status: 'DISPLAY_ONLY',
    executionEligible: false,
    approvedTimeframes: [],
    approvedSymbols: [],
    reason:
      'Display-only overlay: dynamic EMA levels are non-trading visual references without an audited causal signal generator.',
  },
  dynamic_vwap: {
    strategyKey: 'dynamic_vwap',
    label: 'Session / Weekly / Monthly VWAP & AVWAP',
    category: 'display_only_indicator',
    status: 'DISPLAY_ONLY',
    executionEligible: false,
    approvedTimeframes: [],
    approvedSymbols: [],
    reason:
      'Display-only overlay: VWAP/AVWAP anchors are chart references without an audited causal signal generator.',
  },
};

export interface SRStrategyEligibilityDecision {
  executionEligible: boolean;
  paperAllowed: boolean;
  status: ExecutionEligibilityStatus;
  reason: string;
  strategyKey: string;
}

export function getSRStrategyEligibilityCatalog(): SRStrategyEligibilityEntry[] {
  return Object.values(SR_STRATEGY_ELIGIBILITY_REGISTRY).map((entry) => ({
    ...entry,
    approvedTimeframes: [...entry.approvedTimeframes],
    approvedSymbols: [...entry.approvedSymbols],
  }));
}

export function evaluateSetupExecutionEligibility(params: {
  setupKind?: SRSignalSetupKind | 'approach_watch' | string | null;
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  strictAPlusPassed?: boolean;
  estimatedCostR?: number;
  setup?: SmartTradeSetupAlert;
  record?: SRSignalHistoryRecord;
}): SRStrategyEligibilityDecision {
  const key = (params.setupKind ?? 'breakout_retest').trim() || 'breakout_retest';

  if (key === 'approach_watch') {
    return {
      executionEligible: false,
      paperAllowed: false,
      status: 'DISPLAY_ONLY',
      strategyKey: key,
      reason: 'Approach alerts are pre-confirmation proximity watches, not tradable signals.',
    };
  }

  const registry = SR_STRATEGY_ELIGIBILITY_REGISTRY[key];
  if (!registry) {
    return {
      executionEligible: false,
      paperAllowed: false,
      status: 'BLOCKED',
      strategyKey: key,
      reason: `Unregistered strategy "${key}" is blocked from automated/live execution.`,
    };
  }

  if (registry.status === 'DEPRECATED' || registry.status === 'DISPLAY_ONLY') {
    return {
      executionEligible: false,
      paperAllowed: false,
      status: registry.status,
      strategyKey: key,
      reason: registry.reason,
    };
  }

  if (registry.status === 'BLOCKED') {
    return {
      executionEligible: false,
      paperAllowed: false,
      status: 'BLOCKED',
      strategyKey: key,
      reason: registry.reason,
    };
  }

  const isStrict =
    typeof params.strictAPlusPassed === 'boolean'
      ? params.strictAPlusPassed
      : params.setup
        ? isStrictAPlusSRSetup(params.setup)
        : params.record
          ? isStrictAPlusSRRecord(params.record)
          : false;

  if (!isStrict) {
    return {
      executionEligible: false,
      paperAllowed: false,
      status: 'BLOCKED',
      strategyKey: key,
      reason: 'Blocked: does not pass Strict A+ criteria (Strong S/A, MTF aligned, PA confirmed, clear room, net R:R >= 1.25).',
    };
  }

  const maxCost = getMaxAllowedCostR(params.timeframe);
  if (
    typeof params.estimatedCostR === 'number' &&
    Number.isFinite(params.estimatedCostR) &&
    params.estimatedCostR > maxCost
  ) {
    return {
      executionEligible: false,
      paperAllowed: false,
      status: 'BLOCKED',
      strategyKey: key,
      reason: `Blocked: estimated round-trip cost ${params.estimatedCostR.toFixed(2)}R exceeds ${maxCost.toFixed(2)}R ceiling on ${params.timeframe}.`,
    };
  }

  if (registry.executionEligible) {
    const tfOk = registry.approvedTimeframes.includes(params.timeframe);
    const symOk = registry.approvedSymbols.includes(params.symbol);
    if (tfOk && symOk) {
      return {
        executionEligible: true,
        paperAllowed: true,
        status: 'ELIGIBLE',
        strategyKey: key,
        reason: registry.reason,
      };
    }
  }

  // Currently all S&R strategies are strictly gated against live execution (`executionEligible: false`)
  // until full post-remediation OOS + walk-forward validation criteria are met.
  return {
    executionEligible: false,
    paperAllowed: true,
    status: 'PAPER_ONLY',
    strategyKey: key,
    reason: registry.reason,
  };
}

export function stampSetupEligibility(setup: SmartTradeSetupAlert): SmartTradeSetupAlert {
  const decision = evaluateSetupExecutionEligibility({
    setupKind: setup.stage === 'APPROACH' ? 'approach_watch' : setup.setupKind,
    symbol: setup.symbol,
    timeframe: setup.timeframe,
    estimatedCostR: setup.estimatedCostR,
    setup,
  });
  return {
    ...setup,
    executionEligible: decision.executionEligible,
    executionEligibilityStatus: decision.status,
    executionEligibilityReason: decision.reason,
  };
}

export function stampRecordEligibility(record: SRSignalHistoryRecord): SRSignalHistoryRecord {
  const decision = evaluateSetupExecutionEligibility({
    setupKind: record.setupKind,
    symbol: record.symbol,
    timeframe: record.timeframe,
    estimatedCostR: record.estimatedCostR,
    record,
  });
  return {
    ...record,
    executionEligible: decision.executionEligible,
    executionEligibilityStatus: decision.status,
    executionEligibilityReason: decision.reason,
  };
}
