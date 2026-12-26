'use strict';

// A date, not a stock, is the unit of weight in the training loss.
const factors=['return5Pct','return20Pct','volatilityPct','drawdownPct','volumeLogRatio'];
const P=factors.length,penalty=0.01,lookback=120;
const positive=x=>Number.isFinite(x)&&x>0;
const vector=()=>new Float64Array(P);
const matrix=()=>Array.from({length:P},vector);

function rankVector(rows){
  const columns=factors.map(k=>rows.map(c=>c[k]).filter(Number.isFinite));
  return rows.map(c=>columns.map((column,j)=>{
    const v=c[factors[j]];
    if(!Number.isFinite(v)||column.length<=1)return 0;
    let sum=0;
    // (# strictly below - # strictly above)/(n-1) is the scaled midrank.
    for(const x of column)sum+=Math.sign(v-x);
    return sum/(column.length-1);
  }));
}

function dayStats(frame,features,entry,exit,ratio,size,i){
  if(!(frame.coverage>=0.8&&size>0&&positive(ratio)))return null;
  const rows=[];
  for(const [j,{symbol}] of frame.candidates.entries()){
    const a=entry[symbol],b=exit[symbol];
    if(!positive(a?.open)||!positive(b?.open)||!positive(a.volume)||!positive(b.volume)||
       a.suspended||b.suspended)continue;
    const y=100*(ratio*b.open/a.open-1);
    if(Number.isFinite(y))rows.push({x:features[j],y});
  }
  const n=rows.length;
  if(n<size*0.8)return null;
  const mean=rows.reduce((s,r)=>s+r.y,0)/n,xx=matrix(),xy=vector();
  for(const {x,y} of rows){
    for(let j=0;j<P;j++){
      xy[j]+=x[j]*(y-mean)/n;
      for(let k=0;k<=j;k++)xx[j][k]+=x[j]*x[k]/n;
    }
  }
  return {i,n,xx,xy};
}

// Accumulate only the current window. The diagonal penalty makes X'X positive
// definite even for an entirely absent column; no intercept is fitted.
function solve(window){
  const a=matrix(),b=vector();
  for(const {xx,xy} of window){
    for(let j=0;j<P;j++){
      b[j]+=xy[j];
      for(let k=0;k<=j;k++)a[j][k]+=xx[j][k];
    }
  }
  for(let i=0;i<P;i++){
    a[i][i]+=penalty*window.length;
    for(let j=0;j<=i;j++){
      let v=a[i][j];
      for(let k=0;k<j;k++)v-=a[i][k]*a[j][k];
      a[i][j]=i===j?Math.sqrt(v):v/a[j][j];
    }
    for(let j=0;j<i;j++)b[i]-=a[i][j]*b[j];
    b[i]/=a[i][i];
  }
  for(let i=P-1;i>=0;i--){
    for(let j=i+1;j<P;j++)b[i]-=a[j][i]*b[j];
    b[i]/=a[i][i];
  }
  if(!b.every(Number.isFinite))throw Error('INVALID_RELATIVE_FIT');
  return b;
}

function relativeSeries(frames,quotes,policy,size){
  const fee=policy.feeBps/1e4,slip=policy.slippageBps/1e4;
  const ratio=(1-fee)*(1-slip)/((1+fee)*(1+slip));
  const features=[],window=[];
  return frames.map((frame,i)=>{
    const current=rankVector(frame.candidates);
    features.push(current);
    // Labels from d can first be known on d+7, never at d or at entry.
    if(i>=7){
      const stats=dayStats(frames[i-7],features[i-7],quotes[i-5],quotes[i],ratio,size,i);
      if(stats)window.push(stats);
    }
    while(window.length&&window[0].i<=i-lookback)window.shift();
    const samples=window.reduce((n,d)=>n+d.n,0);
    const beta=window.length>=60&&samples>=300?solve(window):null;
    const scores=beta?Object.fromEntries(frame.candidates.map(({symbol},j)=>
      [symbol,current[j].reduce((v,x,k)=>v+x*beta[k],0)])):null;
    return {dates:window.length,samples,firstExitDate:frames[window[0]?.i]?.date??null,
      lastExitDate:frames[window.at(-1)?.i]?.date??null,
      lastSignalDate:frames[window.at(-1)?.i-7]?.date??null,scores};
  });
}
module.exports={rankVector,relativeSeries};
