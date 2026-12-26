'use strict';
// No account, provider secret, mutable dashboard state or execution endpoints.
const {readPeriods,readEarlier}=require('../lib/profit-archive');
const {studyCross,verifyCrossBaseline,screenResearch}=require('../lib/profit-cross');
const {defaultPolicy:policy}=require('../lib/profit-engine');
const file=require('node:path').resolve(__dirname,'../output/reference/layers.json');
const previous=require('node:fs').existsSync(file)?require(file):null;

function study(data,id){
  const prior=previous?.periods.find(p=>p.id===id);
  const pools=[12,24].map(size=>{
    const p=studyCross(data,data.symbols.slice(0,size),policy);
    const matchesOriginal=prior?verifyCrossBaseline(p,prior.pools.find(r=>r.size===size)):null;
    return {...p,matchesOriginal};
  });
  return {id,days:data.days.length,archiveDigest:data.digest,pools,
    ...(id==='earlier'?{screen:screenResearch(pools)}:{})};
}
async function main(){
  const mode=process.argv[2];
  if(process.argv.length!==3||!['--diagnose','--earlier'].includes(mode))throw Error('INVALID_MODE');
  const earlier=mode==='--earlier';
  const data=earlier?{earlier:await readEarlier()}:await readPeriods();
  const periods=(earlier?['earlier']:['holdout','diagnostic']).map(id=>study(data[id],id));
  console.log(JSON.stringify({version:'6.3',policy,periods}));
}
main().catch(e=>{
  console.error('选股与时机研究中止：',e.period||'',e.code||e.message);
  process.exitCode=1;
});
