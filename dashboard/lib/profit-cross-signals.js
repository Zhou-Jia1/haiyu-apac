'use strict';
const {relativeSeries}=require('./profit-relative');

const positive=x=>Number.isFinite(x)&&x>0;
const byCode=(a,b)=>a.symbol<b.symbol?-1:a.symbol>b.symbol?1:0;
function indexMean(prices,symbol,i){
  if(i<19||!symbol)return null;
  let sum=0;
  for(let k=i-19;k<=i;k++){
    const q=prices[k]?.[symbol];
    if(!positive(q?.close)||!positive(q.volume)||q.suspended)return null;
    sum+=q.close;
  }
  return sum/20;
}
function clock(regime,breadth,close,mean){
  if(regime==='highRisk')return {regime,seat:0};
  if(regime==='insufficient'||mean===null||!Number.isFinite(breadth))return {regime:'insufficient',seat:0};
  if(close<=mean&&breadth<=.4)return {regime:'highRisk',seat:0};
  if(close<=mean||breadth<=.4)return {regime,seat:0};
  return {regime,seat:regime==='up'&&breadth>=.6?15:7.5};
}
function place(rows,slots){
  if(rows.length<slots.length)throw Error('SLOT_COUNT_MISMATCH');
  return Object.fromEntries(slots.map((weight,i)=>[rows[i].symbol,weight]));
}

function crossSeries(frames,l4,quotes,policy,proxy,size){
  const result={B:[],S:[],T:[],X:[]};
  const relative=relativeSeries(frames,quotes,policy,size);
  for(const [i,f] of frames.entries()){
    const {date,breadth,candidates}=f;
    if(l4[i]?.date!==date)throw Error('CROSS_CLOCK_MISMATCH');
    const {regime,targets}=l4[i];
    const {scores,...fit}=relative[i];
    const rows=candidates.filter(c=>positive(c.expectedNetPct)&&Number.isFinite(c.probability)&&c.probability>.5);
    rows.sort((a,b)=>{
      const left=targets[a.symbol]||0,right=targets[b.symbol]||0;
      if(left||right)return right-left||byCode(a,b);
      // Only unallocated candidates compete for extra seats on forecasts.
      return b.expectedNetPct-a.expectedNetPct||b.probability-a.probability||byCode(a,b);
    });
    const ranked=scores?[...rows].sort((a,b)=>scores[b.symbol]-scores[a.symbol]||byCode(a,b)):rows;
    const slots=Object.values(targets).filter(positive).sort((a,b)=>b-a);
    const mean=indexMean(quotes,proxy,i),close=quotes[i]?.[proxy]?.close??null;
    const t=clock(regime,breadth,close,mean);
    const n=Math.min(rows.length,4);
    const weight=Math.min(t.seat,policy.singlePct,policy.grossPct/n,policy.turnoverPct/n);
    const scaled=n&&weight>0?Array(n).fill(weight):[];
    const timed=place(rows,scaled),both=place(ranked,scaled);
    const extra=targetsForDay=>Object.keys(targetsForDay).filter(s=>!(targets[s]>0));
    const timing={date,regime:t.regime,mean,close};
    result.B.push({date,regime,targets,eligible:rows.length});
    result.S.push({date,regime,targets:place(ranked,slots),fallback:!scores,fit});
    result.T.push({...timing,targets:timed,extra:extra(timed)});
    result.X.push({...timing,targets:both,fallback:!scores,fit,extra:extra(both)});
  }
  return result;
}
module.exports={crossSeries};
