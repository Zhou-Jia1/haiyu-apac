'use strict';
// Offline analysis entry point. Never load server.js, a model profile or account state.
const {createMarketService}=require('../lib/market-service');
const {readUniverse}=require('../lib/profit-data');
const {shortStudy,poolStudy}=require('../lib/profit-cadence');
const {defaultPolicy}=require('../lib/profit-engine');

async function main(){
  const args=process.argv.slice(2);
  if(args.length>1||args.some(a=>!['--short','--archive'].includes(a)))throw Error('INVALID_MODE');
  const output={version:'6.1',asOf:'2026-12-11',policy:defaultPolicy,short:null,pools:[]};
  if(!args.includes('--archive')){
    const market=createMarketService({dataMode:'live'});
    try{
      const data=await readUniverse({dataMode:'live',market});
      output.short=shortStudy(data);
      const oldPath=require('node:path').resolve(__dirname,'../output/reference/history.json');
      const old=require('node:fs').existsSync(oldPath)?require(oldPath):null;
      output.short.matchesOriginal=old?old.digest===data.digest:null;
      const b=output.short.windows[1].B;
      if(output.short.matchesOriginal&&Math.abs(b.pnl-old.report.groups.B.pnl)>1e-6)throw Error('BASELINE_DRIFT');
    }finally{await market.close();}
  }
  if(!args.includes('--short')){
    const {readArchive}=require('../lib/profit-archive');
    const data=await readArchive();
    output.archiveDigest=data.digest;
    output.pools=[12,24].map(n=>poolStudy(data,data.symbols.slice(0,n)));
  }
  console.log(JSON.stringify(output));
}
main().catch(e=>{console.error('调仓频率研究未完成：',e.code||e.message);process.exitCode=1;});
