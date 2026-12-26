'use strict';
// Read public instrument history only. No workbench, provider profile, scheduler or user ledger.
const {createMarketService}=require('../lib/market-service');
const {readUniverse}=require('../lib/profit-data');
const {replay,defaultPolicy}=require('../lib/profit-engine');
async function main(){
  const market=createMarketService({dataMode:'live'});
  try{
    const input=await readUniverse({dataMode:'live',market});
    const r=replay(input,defaultPolicy);
    const last=r.decisions.at(-1);
    console.log(JSON.stringify({kind:r.kind,source:r.source,digest:r.digest,policy:r.policy,
      start:r.startDay,end:r.endDate,asOf:r.asOf,observations:r.decisions.length,
      model:last.training,report:r.report},null,2));
  }finally{await market.close();}
}
main().catch(e=>{console.error('未完成公开历史回放：',e.code||'UNAVAILABLE');process.exitCode=1;});
