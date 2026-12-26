'use strict';
// Standalone, no credential profile loader, no legacy app/Bridge or live feeds.
const path=require('node:path');
const { cleanEnvironment, isolatedDirectory } = require('./preview-fusion');
function paperOptions(value, root) {
  const port=Number(value);
  if(!Number.isInteger(port)||port<1024||port>65535||port===3134)throw Error('Choose a dedicated preview port.');
  return {port,dataMode:'demo',dataRoot:isolatedDirectory(root,port===3146?'autopilot-preview':'autopilot-preview-'+port),
    autopilotAutoTick:false, profitAutoTick:false,
    legacy:false,warmBridge:false,aiConfig:{enabled:false},shadowAutoTick:false,mandateAutoTick:false,marketDataEnabled:true,autopilotEnabled:true,autopilotPreviewSession:true};
}
async function main(){
  cleanEnvironment();
  const options = paperOptions(process.argv[2]||3147, path.resolve(__dirname, '../..'));
  const system=await require('../server').start(options);
  let stopping=false;
  const stop=async()=>{if(stopping)return;stopping=true;await system.stop();};
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
}
if(require.main===module)main().catch(()=>{console.error('Isolated preview could not start; check the selected port and data directory.');process.exitCode=1;});
module.exports = { paperOptions };
