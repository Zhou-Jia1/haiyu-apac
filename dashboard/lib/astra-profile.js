'use strict';
const {loadPrivateProfile}=require('./windows-ai-key');
const {ASTRA}=require('./astra-responses');
function invalid() {
  return Object.assign(new Error('Astra 配置无效或当前 Windows 用户无法解密，未切换模型。请重新运行 set-opencode-go.ps1 -Provider astra。'),
    {code:'ASTRA_PROFILE_INVALID'});
}
function loadAstraProfile({root}) {
  return loadPrivateProfile({root,name:'astra',metadata:ASTRA,invalid});
}
module.exports={loadAstraProfile};
