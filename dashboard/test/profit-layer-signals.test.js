'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {quantSeries} = require('../lib/profit-quant');
const {layerSeries} = require('../lib/profit-layer-signals');

const policy = {capital:100000, singlePct:25, grossPct:80, turnoverPct:100, feeBps:10, slippageBps:5};
const weights = trend => ({trend, reversal:0, lowVol:0});
function stock(symbol, trend = 1, net = 1, prob = 0.6) {
  return {symbol, signals:{trend, reversal:0, lowVol:-1}, expectedNetPct:net, probability:prob,
    return20Pct:1, volatilityPct:1, eligible:false};
}
function series(n) {
  return Array.from({length:n}, (_,i) => ({
    date:String(i), regime:'insufficient', targets:{}, coverage:1, medianVolatilityPct:1,
    breadth:1, candidates:[stock('A')], weights:weights(25)
  }));
}

test('empty input keeps all five layers', () => {
  assert.deepEqual(layerSeries([],{}), {L0:[], L1:[], L2:[], L3:[], L4:[]});
});

test('L1 ranks only passing forecasts, combines ranks rather than magnitudes and breaks ties by code', () => {
  const candidates = [
    stock('A',10000,1,0.51), stock('B',3,2,0.9), stock('C',2,3,0.8), stock('D',1,4,0.7),
    stock('E',20000,10,0.5), stock('F',20000,0,1)
  ];
  const frame = {...series(1)[0], regime:'up', candidates, targets:{A:9}};
  const {L0,L1} = layerSeries([frame],policy);
  assert.deepEqual(L0[0], {date:'0',regime:'up',targets:{A:9}});
  // Scores in quarter-rank units: A=6, B=4, C=6, D=8. A and C tie.
  assert.deepEqual(Object.keys(L1[0].targets).sort(), ['A','B','C']);
  // C still beats D by code on raw trend, but D's forecast now displaces C.
  candidates[3].signals.trend = 2;
  candidates[3].probability = 0.95;
  assert.deepEqual(Object.keys(layerSeries([frame],policy).L1[0].targets).sort(), ['A','B','D']);
  frame.candidates = ['D','C','B','A'].map(s => stock(s));
  assert.deepEqual(Object.keys(layerSeries([frame],policy).L1[0].targets), ['A','B','C']);
  assert.deepEqual(layerSeries([{...frame,regime:'highRisk'}],policy).L1[0].targets, {});
});

test('three picks per strategy must come from the combined top eight and obey all caps', () => {
  const candidates = Array.from({length:9}, (_,i) => {
    const c = stock(String(i));
    c.signals = {trend:-i,reversal:-((i+6)%9),lowVol:-((i+3)%9)};
    return c;
  });
  const f = {...series(1)[0],regime:'up',candidates,weights:{trend:40,reversal:35,lowVol:25}};
  // Each strategy leads a different group of three; #8 has the worst combined rank.
  const targets = layerSeries([f],policy).L1[0].targets;
  assert.equal(Object.keys(targets).length, 8);
  assert.equal(targets['8'], undefined);
  assert.equal(targets['0'], 80*0.65/3);
  const one = {...f,candidates:[stock('X')]};
  assert.deepEqual(layerSeries([one],policy).L1[0].targets, {X:25});
  assert.deepEqual(layerSeries([one],{...policy,turnoverPct:10}).L1[0].targets, {X:10});
  assert.deepEqual(layerSeries([one],{...policy,feeBps:null}).L1[0].targets, {});
});

test('L2 uses just the latest 60 valid prior medians within 90 days, without relaxing current coverage', () => {
  const frames = series(92);
  for (const f of frames.slice(1,31)) f.medianVolatilityPct = null;
  frames[90].coverage = 0.8;
  const result = layerSeries(frames,policy);
  assert.deepEqual(result.L1[90].targets, {});
  assert.equal(result.L2[89].regime, 'insufficient');
  assert.deepEqual(result.L2[90], {date:'90',regime:'up',targets:{A:20}});
  frames[90].coverage = 0.79;
  const {L2} = layerSeries(frames,policy);
  assert.equal(L2[90].regime, 'insufficient');
  assert.deepEqual(L2[90].targets, {});
  assert.equal(L2[91].regime, 'insufficient');
  const spikes = series(71);
  for (const f of [...spikes.slice(0,10),...spikes.slice(64)]) f.medianVolatilityPct = 9;
  const last = layerSeries(spikes,policy).L2.at(-1);
  assert.equal(last.regime, 'highRisk');
  assert.deepEqual(last.targets, {});
});

test('volatility veto precedes direction; weak breadth or negative mean halves the budget', () => {
  function decision(returns, median = 1) {
    const frames = series(61), f = frames.at(-1);
    f.candidates = returns.map((r,i) => ({...stock(String(i)),return20Pct:r,expectedNetPct:i?0:1}));
    f.breadth = returns.filter(x => x>0).length/returns.length;
    f.medianVolatilityPct = median;
    const {regime,targets} = layerSeries(frames,policy).L2.at(-1);
    return [regime,targets];
  }
  assert.deepEqual(decision([4,4,-1,-1,-1]), ['down',{'0':10}]);
  assert.deepEqual(decision([1,1,1,-2,-2]), ['down',{'0':10}]);
  assert.deepEqual(decision([1,1,1,-2,-1]), ['range',{'0':20}]);
  assert.deepEqual(decision([1,1,1,-1,-1]), ['up',{'0':20}]);
  assert.deepEqual(decision([1,1,1,-2,-2],2), ['highRisk',{}]);
});

test('L3 skips missing warmup scores, smooths once per five days, zeros immediately and leaves cash', () => {
  const frames = series(81);
  for (const [i,f] of frames.entries()) {
    const raw = i<60 ? 0 : i<65 ? 20 : i<75 ? 40 : i<80 ? 0 : 50;
    f.weights = weights(raw);
    f.shadows = Object.fromEntries(Object.keys(f.weights).map(k=>[k,{score:i<60?null:f.weights[k]}]));
  }
  const {L2,L3} = layerSeries(frames,{...policy,singlePct:100});
  assert.deepEqual(L2[65].targets, {A:32});
  assert.deepEqual([60,65,69,70,75,80].map(i=>L3[i].targets), [{A:16},{A:24},{A:24},{A:28},{},{A:20}]);
});

test('L4 reduces only volatile targets and does not reallocate missing or saved budget', () => {
  const frames = series(61);
  frames.at(-1).candidates = [0,3,NaN].map((v,i)=>({...stock(String(i)),volatilityPct:v}));
  const {L3,L4} = layerSeries(frames,policy);
  const before = L3.at(-1).targets;
  assert.equal(Object.keys(before).length,3);
  assert.deepEqual(L4.at(-1).targets, {'0':before['0'],'1':before['1']/2});
});

test('synthetic quantSeries input is unchanged, baseline is exact and all outputs are prefix stable', () => {
  const days = Array.from({length:105},(_,i)=>new Date(Date.UTC(2020,0,1+i)).toISOString().slice(0,10));
  const symbols = ['A','B','C','D','E','F'];
  const bars = Object.fromEntries(symbols.map((s,k)=>[s,days.map((date,i)=>{
    const close = 100 + (k-1.5)*i/5;
    return {date,open:close,low:close,high:close,close,volume:100000};
  })]));
  const frames = quantSeries({days,symbols,bars,policy}), copy = structuredClone(frames);
  const short = layerSeries(frames.slice(0,96),policy);
  const layers = layerSeries(frames,policy);
  assert.deepEqual(frames,copy);
  assert.deepEqual(layers.L0,frames.map(({date,regime,targets})=>({date,regime,targets})));
  for (const [key,rows] of Object.entries(layers)) {
    assert.equal(rows.length,days.length);
    assert.deepEqual(rows.slice(0,96),short[key]);
    assert.ok(rows.some(row => Object.keys(row.targets).length>0));
  }
});
