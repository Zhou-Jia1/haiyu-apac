'use strict';
// Public charts only. Frozen policy, cohorts and periods; no account context.
const {readPeriods}=require('../lib/profit-archive');
const {defaultPolicy}=require('../lib/profit-engine');
const {studyLayers,verifyBaseline}=require('../lib/profit-layers');
const file=require('node:path').resolve(__dirname,'../output/reference/cadence.json');
const previous=require('node:fs').existsSync(file)?require(file):null;

async function main(){
  if(process.argv.length!==2)throw Error('INVALID_MODE');
  const input=await readPeriods();
  const periods=['diagnostic','holdout'].map(id=>{
    const data=input[id];
    const pools=[12,24].map(size=>{
      const pool=studyLayers(data,data.symbols.slice(0,size),defaultPolicy);
      const matchesOriginal=previous&&id==='diagnostic'?
        verifyBaseline(pool,previous.pools.find(p=>p.size===size)):null;
      return {...pool,matchesOriginal};
    });
    return {id,days:data.days.length,archiveDigest:data.digest,pools};
  });
  console.log(JSON.stringify({version:'6.2',policy:defaultPolicy,periods}));
}
main().catch(e=>{
  console.error('五层研究中止：',e.period||'',e.code||e.message);
  process.exitCode=1;
});
