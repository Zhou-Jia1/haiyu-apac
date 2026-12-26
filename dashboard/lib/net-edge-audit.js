'use strict';
const {execution}=require('./net-edge-cost');
const positive=x=>Number.isFinite(x)&&x>0;
const sum=values=>values.reduce((n,v)=>n+v,0);
const mean=values=>values.length?sum(values)/values.length:null;
const excess=(stock,base)=>stock===null||base===null?null:stock-base;

// Each percentage starts from 100 * (open2/open1 - 1). At equal economic
// returns the ratios and pool mean can differ by a few floating-point units,
// even near a zero return. This tie rule applies only to selection spreads.
function selectionSpread(stock,base){
  if(stock===null||base===null)return null;
  const delta=stock-base,scale=Math.max(100,100+stock,100+base);
  return Math.abs(delta)<=4*Number.EPSILON*scale?0:delta;
}

// Build after execution. Index the common calendar, not the next available
// bar for a name: a suspension on the comparison day invalidates that pair.
function createAuditor({days,bars,symbols,proxy},multiplier=1){
  const index=new Map(days.map((day,i)=>[day,i]));
  const opens=new Map([...symbols,proxy].map(s=>[s,new Map((bars[s]??[])
    .filter(b=>positive(b.open)&&positive(b.volume)).map(b=>[b.date,b.open]))]));
  const open=(s,date)=>opens.get(s)?.get(date)??null;
  return function audit({symbol,date,side,qty,cashFlow},active=true){
    const delayedDate=days[index.get(date)+5]??null;
    const delayedOpen=open(symbol,delayedDate);
    const delayedCashFlow=delayedOpen===null?null:execution(symbol,side,qty,delayedOpen,multiplier).cashFlow;
    const timingHKD=excess(cashFlow,delayedCashFlow);
    let selection=null;
    if(active&&side==='buy'){
      const change=s=>{
        const a=open(s,date),b=open(s,delayedDate);
        return a===null||b===null?null:100*(b/a-1);
      };
      const returns=symbols.map(change);
      const missingSymbols=symbols.filter((s,i)=>returns[i]===null);
      const stockPct=change(symbol),proxyPct=change(proxy);
      // Center the equal-weight mean to preserve exact ties when all
      // constituents have the same non-binary return.
      const poolPct=missingSymbols.length||!returns.length?null:
        returns[0]+mean(returns.map(x=>x-returns[0]));
      selection={stockPct,poolPct,proxyPct,missingSymbols,
        vsPoolPp:selectionSpread(stockPct,poolPct),vsProxyPp:selectionSpread(stockPct,proxyPct)};
    }
    return {delayedDate,delayedOpen,delayedCashFlow,timingHKD,selection,
      reason:!delayedDate?'OUT_OF_RANGE':!delayedOpen?'NO_OPEN':null};
  };
}

function distribution(values){
  const observed=values.filter(Number.isFinite);
  return {total:values.length,valid:observed.length,missing:values.length-observed.length,
    positive:observed.filter(x=>x>0).length,negative:observed.filter(x=>x<0).length,
    flat:observed.filter(x=>x===0).length,mean:mean(observed)};
}

function attribution(fills){
  const picks=fills.map(f=>f.audit.selection).filter(Boolean);
  const timing=side=>distribution(fills.filter(f=>!side||f.side===side).map(f=>f.audit.timingHKD));
  return {timing:{all:timing(),buy:timing('buy'),sell:timing('sell')},
    selection:{stock:distribution(picks.map(p=>p.stockPct)),pool:distribution(picks.map(p=>p.vsPoolPp)),
      proxy:distribution(picks.map(p=>p.vsProxyPp))}};
}

const feeKeys=['stamp','trading','sfc','afrc','settlement','commission','platform'];

// A mixed sale has multiple sources but exactly one execution and one fee.
// Reprice every fill, then independently reconcile cash, contributions and
// gross less costs to the unrounded change in settled account balance.
function ledger({initial,final,fills},multiplier=1){
  const fees=Object.fromEntries(feeKeys.map(k=>[k,0])),flows={};
  let turnover=0,raw=0,slippage=0,fee=0,feesComplete=true;
  for(const f of fills){
    const expected=execution(f.symbol,f.side,f.qty,f.open,multiplier);
    for(const k of feeKeys){
      if(f.fees?.[k]!==expected.fees[k])feesComplete=false;
      fees[k]+=f.fees?.[k]??0;
    }
    if(['price','value','fee','slippage','cashFlow'].some(k=>f[k]!==expected[k]))feesComplete=false;
    turnover+=f.value;
    raw+=(f.side==='buy'?-1:1)*f.qty*f.open;
    slippage+=f.slippage;
    fee+=f.fee;
    flows[f.symbol]=(flows[f.symbol]??0)+f.cashFlow;
  }
  const settled=Number.isFinite(final),cost=fee+slippage;
  const net=settled?final-initial:null;
  const reconciliationError=settled?Math.max(Math.abs(net-sum(Object.values(flows))),
    Math.abs(net-(raw-cost)),Math.abs(fee-sum(Object.values(fees)))):null;
  return {initial,final,net,returnPct:settled&&initial>0?100*net/initial:null,
    gross:settled?raw:null,contributions:settled?flows:null,fillCount:fills.length,turnover,
    fees,fee,slippage,cost,feesComplete,reconciliationError,
    reconciled:settled&&feesComplete&&reconciliationError<=.01};
}
module.exports={createAuditor,attribution,ledger};
