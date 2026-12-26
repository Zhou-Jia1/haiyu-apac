'use strict';

// Regenerate presentation only. The reviewed JSON is the single input to each renderer.
const fs=require('node:fs');
const path=require('node:path');
const pages={
  cadence:require('../lib/profit-cadence-page').reportPage,
  layers:require('../lib/profit-layers-page').layersPage,
  cross:require('../lib/profit-cross-page').crossPage
};
for(const [name,render] of Object.entries(pages)){
  const input=path.resolve(__dirname,'../../examples/synthetic/'+name+'.json');
  const output=path.join(__dirname,'../public/profit-'+name+'.html');
  const html=render(JSON.parse(fs.readFileSync(input,'utf8'))).trim();
  fs.writeFileSync(output,html+'\n','utf8');
}
