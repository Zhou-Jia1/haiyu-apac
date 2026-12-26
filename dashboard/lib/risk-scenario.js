'use strict';

const BPS_SCALE = 10_000n;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function riskError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function safeInteger(value, field, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw riskError('INVALID_ARGUMENT', `${field} must be a safe integer between ${min} and ${max}`);
  }
  return number;
}

function bps(value, field) {
  return safeInteger(value, field, { min: 0, max: 10_000 });
}

function safeBigIntNumber(value, field) {
  if (value > MAX_SAFE_BIGINT || value < -MAX_SAFE_BIGINT) {
    throw riskError('DATA_INTEGRITY_ERROR', `${field} exceeds the safe integer range`);
  }
  return Number(value);
}

function ratioBps(amountE6, equityE6) {
  if (equityE6 <= 0) return amountE6 > 0 ? 10_000 : 0;
  return Number((BigInt(Math.max(0, amountE6)) * BPS_SCALE + BigInt(equityE6) - 1n) / BigInt(equityE6));
}

function normalizePolicy(policy = {}) {
  const limits = policy.limits && typeof policy.limits === 'object' ? policy.limits : policy;
  return {
    id: String(policy.id || policy.versionId || '').trim(),
    maxGrossExposureBps: bps(limits.maxGrossExposureBps ?? 8_000, 'maxGrossExposureBps'),
    maxPositionBps: bps(limits.maxPositionBps ?? 2_500, 'maxPositionBps'),
    maxMarketBps: bps(limits.maxMarketBps ?? 6_000, 'maxMarketBps'),
    maxCurrencyBps: bps(limits.maxCurrencyBps ?? 6_000, 'maxCurrencyBps'),
    minCashBps: bps(limits.minCashBps ?? 1_000, 'minCashBps'),
    maxPlannedLossBps: bps(limits.maxPlannedLossBps ?? 200, 'maxPlannedLossBps')
  };
}

function positionKey(market, symbol) {
  return `${String(market || '').trim().toUpperCase()}:${String(symbol || '').trim().toUpperCase()}`;
}

function sumMap(map) {
  let total = 0n;
  for (const value of map.values()) total += value;
  return total;
}

function mapToObject(map) {
  return Object.fromEntries([...map.entries()].map(([key, value]) => [key, safeBigIntNumber(value, key)]));
}

function pushReason(reasons, code, severity, message, details = undefined) {
  reasons.push({ code, severity, message, ...(details ? { details } : {}) });
}

// Time: O(p), where p is the number of marked positions. Space: O(p).
function evaluateRiskScenario(input = {}) {
  const account = input.account && typeof input.account === 'object' ? input.account : {};
  const valuation = input.valuation && typeof input.valuation === 'object' ? input.valuation : {};
  const order = input.order && typeof input.order === 'object' ? input.order : {};
  const planRevision = input.planRevision && typeof input.planRevision === 'object' ? input.planRevision : {};
  const policy = normalizePolicy(input.policy || {});
  const actionRole = String(input.actionRole || '').trim().toUpperCase();
  const side = String(order.side || '').trim().toUpperCase();
  const market = String(order.market || '').trim().toUpperCase();
  const symbol = String(order.symbol || '').trim().toUpperCase();
  const tradeCurrency = String(order.tradeCurrency || account.baseCurrency || '').trim().toUpperCase();
  if (!['ENTRY', 'ADD', 'REDUCE', 'EXIT'].includes(actionRole)) throw riskError('INVALID_ARGUMENT', 'invalid actionRole');
  if (!['BUY', 'SELL'].includes(side)) throw riskError('INVALID_ARGUMENT', 'invalid order side');
  if ((['ENTRY', 'ADD'].includes(actionRole) && side !== 'BUY') || (['REDUCE', 'EXIT'].includes(actionRole) && side !== 'SELL')) {
    throw riskError('INVALID_ARGUMENT', 'actionRole does not match order side');
  }
  if (!market || !symbol || !/^[A-Z]{3}$/.test(tradeCurrency)) throw riskError('INVALID_ARGUMENT', 'order instrument metadata is incomplete');

  const accountVersion = safeInteger(account.version, 'account.version');
  const valuationAccountVersion = safeInteger(valuation.accountVersion, 'valuation.accountVersion');
  const valuationVersion = safeInteger(valuation.valuationVersion, 'valuation.valuationVersion');
  const equityE6 = safeInteger(valuation.equityE6, 'valuation.equityE6', { min: 1 });
  const cashE6 = safeInteger(valuation.cashE6, 'valuation.cashE6');
  const shares = safeInteger(order.shares, 'order.shares', { min: 1, max: 1_000_000_000 });
  const baseCashImpactE6 = safeInteger(order.baseCashImpactE6, 'order.baseCashImpactE6', { min: 1 });
  const baseExposureE6 = safeInteger(order.baseExposureE6, 'order.baseExposureE6', { min: 1 });
  const baseFeeE6 = safeInteger(order.baseFeeE6 ?? 0, 'order.baseFeeE6');
  const baseSlippageE6 = safeInteger(order.baseSlippageE6 ?? 0, 'order.baseSlippageE6');
  const coverageBps = bps(valuation.coverageBps ?? Math.round(Number(valuation.coveragePct ?? 0) * 100), 'valuation.coverageBps');
  const valuationStatus = String(valuation.status || '').trim().toUpperCase();
  const reasons = [];

  if (String(account.accountEntityId || account.id || '') !== String(valuation.accountEntityId || valuation.accountId || '')) {
    pushReason(reasons, 'ACCOUNT_BINDING_MISMATCH', 'DENY', '估值快照不属于当前账户');
  }
  if (accountVersion !== valuationAccountVersion) {
    pushReason(reasons, 'ACCOUNT_VERSION_STALE', 'DENY', '账户版本与估值快照不一致');
  }

  const marketValues = new Map();
  const currencyValues = new Map();
  const positionValues = new Map();
  const positionShares = new Map();
  const marks = Array.isArray(valuation.marks) ? valuation.marks : [];
  for (const mark of marks) {
    const markMarket = String(mark?.market || '').trim().toUpperCase();
    const markSymbol = String(mark?.symbol || '').trim().toUpperCase();
    const currency = String(mark?.currency || '').trim().toUpperCase();
    const valueE6 = BigInt(safeInteger(mark?.marketValueE6, 'mark.marketValueE6'));
    const markShares = safeInteger(mark?.shares, 'mark.shares', { max: 1_000_000_000 });
    const key = positionKey(markMarket, markSymbol);
    positionValues.set(key, valueE6);
    positionShares.set(key, markShares);
    marketValues.set(markMarket, (marketValues.get(markMarket) || 0n) + valueE6);
    currencyValues.set(currency, (currencyValues.get(currency) || 0n) + valueE6);
  }

  const targetKey = positionKey(market, symbol);
  const currentTargetValue = positionValues.get(targetKey) || 0n;
  const currentShares = positionShares.get(targetKey) || 0;
  const exposureDelta = BigInt(baseExposureE6);
  let projectedTargetValue;
  let projectedCash;
  if (side === 'BUY') {
    projectedTargetValue = currentTargetValue + exposureDelta;
    projectedCash = BigInt(cashE6) - BigInt(baseCashImpactE6);
  } else {
    if (shares > currentShares) pushReason(reasons, 'POSITION_NOT_ENOUGH', 'DENY', '卖出数量超过当前持仓');
    if (actionRole === 'EXIT' && shares !== currentShares) pushReason(reasons, 'EXIT_NOT_FULL', 'DENY', '退出动作必须关闭整个持仓周期');
    projectedTargetValue = currentTargetValue > exposureDelta ? currentTargetValue - exposureDelta : 0n;
    projectedCash = BigInt(cashE6) + BigInt(baseCashImpactE6);
  }

  const projectedPositionValues = new Map(positionValues);
  projectedPositionValues.set(targetKey, projectedTargetValue);
  const projectedMarketValues = new Map(marketValues);
  projectedMarketValues.set(market, (projectedMarketValues.get(market) || 0n) + (projectedTargetValue - currentTargetValue));
  const projectedCurrencyValues = new Map(currencyValues);
  projectedCurrencyValues.set(tradeCurrency, (projectedCurrencyValues.get(tradeCurrency) || 0n) + (projectedTargetValue - currentTargetValue));
  const projectedGross = sumMap(projectedPositionValues);
  const costDrag = BigInt(baseFeeE6) + BigInt(baseSlippageE6);
  const projectedEquity = BigInt(equityE6) > costDrag ? BigInt(equityE6) - costDrag : 1n;
  const projectedEquityE6 = safeBigIntNumber(projectedEquity, 'projected equity');
  const projectedCashE6 = safeBigIntNumber(projectedCash, 'projected cash');
  const projectedGrossE6 = safeBigIntNumber(projectedGross, 'projected gross exposure');
  const projectedPositionE6 = safeBigIntNumber(projectedTargetValue, 'projected position exposure');
  const projectedMarketE6 = safeBigIntNumber(projectedMarketValues.get(market) || 0n, 'projected market exposure');
  const projectedCurrencyE6 = safeBigIntNumber(projectedCurrencyValues.get(tradeCurrency) || 0n, 'projected currency exposure');
  const metrics = {
    equityE6,
    projectedEquityE6,
    cashE6,
    projectedCashE6,
    grossExposureE6: safeBigIntNumber(sumMap(positionValues), 'gross exposure'),
    projectedGrossExposureE6: projectedGrossE6,
    projectedGrossExposureBps: ratioBps(projectedGrossE6, projectedEquityE6),
    projectedPositionBps: ratioBps(projectedPositionE6, projectedEquityE6),
    projectedMarketBps: ratioBps(projectedMarketE6, projectedEquityE6),
    projectedCurrencyBps: ratioBps(projectedCurrencyE6, projectedEquityE6),
    projectedCashBps: projectedCashE6 <= 0 ? 0 : ratioBps(projectedCashE6, projectedEquityE6),
    estimatedFeeE6: baseFeeE6,
    estimatedSlippageE6: baseSlippageE6,
    positionValuesE6: mapToObject(projectedPositionValues),
    marketValuesE6: mapToObject(projectedMarketValues),
    currencyValuesE6: mapToObject(projectedCurrencyValues)
  };

  const isRiskIncreasing = side === 'BUY';
  if (isRiskIncreasing && (valuationStatus !== 'FRESH' || coverageBps !== 10_000)) {
    pushReason(reasons, 'VALUATION_NOT_FRESH', 'INCONCLUSIVE', '增加风险要求 FRESH 且 100% 覆盖的估值', { valuationStatus, coverageBps });
  }
  if (!isRiskIncreasing) {
    const targetMark = marks.find((mark) => positionKey(mark.market, mark.symbol) === targetKey);
    if (!targetMark || String(targetMark.quoteStatus || '').toUpperCase() !== 'FRESH') {
      pushReason(reasons, 'TARGET_QUOTE_NOT_FRESH', 'INCONCLUSIVE', '降低风险仍要求目标证券行情新鲜');
    }
    if (projectedGross >= sumMap(positionValues)) {
      pushReason(reasons, 'EXPOSURE_NOT_REDUCED', 'DENY', '卖出动作未能证明绝对敞口下降');
    }
  }
  if (projectedCash < 0n) pushReason(reasons, 'CASH_NOT_ENOUGH', 'DENY', '交易后现金将为负数');
  if (metrics.projectedGrossExposureBps > policy.maxGrossExposureBps) pushReason(reasons, 'GROSS_EXPOSURE_LIMIT', 'DENY', '交易后总敞口超过限制');
  if (metrics.projectedPositionBps > policy.maxPositionBps) pushReason(reasons, 'POSITION_LIMIT', 'DENY', '交易后单一证券占比超过限制');
  if (metrics.projectedMarketBps > policy.maxMarketBps) pushReason(reasons, 'MARKET_LIMIT', 'DENY', '交易后单一市场占比超过限制');
  if (metrics.projectedCurrencyBps > policy.maxCurrencyBps) pushReason(reasons, 'CURRENCY_LIMIT', 'DENY', '交易后单一币种占比超过限制');
  if (isRiskIncreasing && metrics.projectedCashBps < policy.minCashBps) pushReason(reasons, 'MIN_CASH_LIMIT', 'DENY', '交易后现金占比低于限制');

  const stopPriceE6 = planRevision.stopPriceE6 == null ? null : safeInteger(planRevision.stopPriceE6, 'planRevision.stopPriceE6', { min: 1 });
  const executionPriceE6 = safeInteger(order.executionPriceE6, 'order.executionPriceE6', { min: 1 });
  const fxRateE9 = safeInteger(order.fxRateE9 ?? 1_000_000_000, 'order.fxRateE9', { min: 1 });
  let plannedLossE6 = null;
  let plannedLossBps = null;
  if (isRiskIncreasing) {
    if (!stopPriceE6 || stopPriceE6 >= executionPriceE6) {
      pushReason(reasons, 'INVALIDATION_PRICE_REQUIRED', 'DENY', '增加风险必须提供低于执行价的失效价格');
    } else {
      const lossTradeE6 = BigInt(executionPriceE6 - stopPriceE6) * BigInt(shares);
      plannedLossE6 = safeBigIntNumber((lossTradeE6 * BigInt(fxRateE9) + 999_999_999n) / 1_000_000_000n, 'planned loss');
      plannedLossBps = ratioBps(plannedLossE6, equityE6);
      if (plannedLossBps > policy.maxPlannedLossBps) pushReason(reasons, 'PLANNED_LOSS_LIMIT', 'DENY', '失效价格对应的计划损失超过限制');
    }
  }
  metrics.plannedLossE6 = plannedLossE6;
  metrics.plannedLossBps = plannedLossBps;

  const result = reasons.some((reason) => reason.severity === 'DENY')
    ? 'DENY'
    : reasons.some((reason) => reason.severity === 'INCONCLUSIVE') ? 'INCONCLUSIVE' : 'ALLOW';
  return {
    result,
    accountVersion,
    valuationVersion,
    valuationStatus,
    coverageBps,
    actionRole,
    policyVersionId: policy.id || null,
    metrics,
    reasons
  };
}

module.exports = {
  evaluateRiskScenario,
  normalizePolicy,
  ratioBps
};
