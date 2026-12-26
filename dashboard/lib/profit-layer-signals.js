'use strict';

const strategies = ['trend', 'reversal', 'lowVol'];
const byCode = (a,b) => a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
const positive = x => Number.isFinite(x) && x > 0;

function rankings(candidates) {
  // eligible includes the old regime veto. Only reuse the forecast gates here:
  // a recovered market state must be able to use those same predictions.
  const rows = candidates.filter(c => positive(c.expectedNetPct) && Number.isFinite(c.probability) && c.probability > 0.5);
  return rows.map(c => {
    // Number strictly ahead = zero-based competition rank, including ties.
    // Keep quarter ranks as integers so an exact tie is resolved by code.
    const forecast = rows.filter(r => r.expectedNetPct > c.expectedNetPct).length
      + rows.filter(r => r.probability > c.probability).length;
    const ranks = {};
    for (const name of strategies) {
      ranks[name] = 2 * rows.filter(r => r.signals[name] > c.signals[name]).length + forecast;
    }
    return {symbol:c.symbol, ranks};
  });
}

function allocate(rows, regime, weights, limits) {
  const budget = Math.min(limits.grossPct * (regime === 'down' ? 0.5 : 1), limits.turnoverPct);
  if (!weights || !budget || !limits.singlePct || regime === 'insufficient' || regime === 'highRisk') return {};
  const active = strategies.filter(k => positive(weights[k]));
  const ranked = rows.map(row => ({
    ...row, rank:active.reduce((sum,k) => sum + weights[k] * row.ranks[k],0)
  }));
  const allowed = ranked.sort((a,b) => a.rank-b.rank || byCode(a,b)).slice(0,8);
  const targets = {};
  for (const k of active) {
    const picks = allowed.sort((a,b) => a.ranks[k]-b.ranks[k] || byCode(a,b)).slice(0,3);
    for (const {symbol} of picks) {
      const amount = budget * weights[k] / (100*picks.length);
      targets[symbol] = Math.min(limits.singlePct, (targets[symbol] ?? 0) + amount);
    }
  }
  return targets;
}

function market(frame, history) {
  const {coverage, medianVolatilityPct, breadth, candidates} = frame;
  const current = coverage >= 0.8 && Number.isFinite(medianVolatilityPct) ? medianVolatilityPct : null;
  const prior = history.filter(Number.isFinite).slice(-60);
  history.push(current);
  if (history.length > 90) history.shift();
  if (current === null || prior.length < 60) return 'insufficient';
  if (current > prior.sort((a,b) => a-b)[Math.ceil(0.9*60)-1]) return 'highRisk';
  // quantSeries only emits candidates with continuous 20-session technicals.
  const mean = candidates.reduce((sum,c) => sum+c.return20Pct,0)/candidates.length;
  if (!Number.isFinite(mean) || !Number.isFinite(breadth)) return 'insufficient';
  if (breadth <= 0.4 || mean < 0) return 'down';
  return breadth >= 0.6 && mean > 0 ? 'up' : 'range';
}

function smooth(previous, {weights,shadows}) {
  // The initial zero weights are placeholders until competition has a full
  // history. Once initialized, a zero (including a gap) always resets to zero.
  if (!previous && shadows && !strategies.every(k => Number.isFinite(shadows[k].score))) return null;
  const next = {};
  for (const k of strategies) {
    const raw = weights[k];
    next[k] = positive(raw) ? Math.min(50,previous ? (raw+previous[k])/2 : raw) : 0;
  }
  return next;
}

function size(targets,candidates) {
  const scaled = {};
  for (const {symbol,volatilityPct:v} of candidates) {
    if (targets[symbol] > 0 && Number.isFinite(v) && v >= 0) {
      scaled[symbol] = targets[symbol] * (v > 1.5 ? 1.5/v : 1);
    }
  }
  return scaled;
}

function layerSeries(frames,policy) {
  const layers = {L0:[],L1:[],L2:[],L3:[],L4:[]};
  const validCosts = [policy.feeBps,policy.slippageBps].every(v => Number.isFinite(v) && v >= 0 && v < 10000);
  const limit = (v,max) => validCosts && positive(v) ? Math.min(v,max) : 0;
  const limits = {singlePct:limit(policy.singlePct,100),grossPct:limit(policy.grossPct,100),
    turnoverPct:limit(policy.turnoverPct,200)};
  const history = [];
  let smoothed = null;
  for (const [i,frame] of frames.entries()) {
    const {date,weights,candidates} = frame;
    const rows = rankings(candidates);
    const regime = market(frame,history);
    if (i % 5 === 0) smoothed = smooth(smoothed,frame);
    const targets = allocate(rows,regime,smoothed,limits);
    layers.L0.push({date,regime:frame.regime,targets:{...frame.targets}});
    layers.L1.push({date,regime:frame.regime,targets:allocate(rows,frame.regime,weights,limits)});
    layers.L2.push({date,regime,targets:allocate(rows,regime,weights,limits)});
    layers.L3.push({date,regime,targets});
    layers.L4.push({date,regime,targets:size(targets,candidates)});
  }
  return layers;
}

module.exports = {layerSeries};
