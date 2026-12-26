'use strict';
const {loadPrivateProfile}=require('./windows-ai-key');
const PROFILE = Object.freeze({enabled:true,baseUrl:'https://opencode.ai/inference/go/v1',
  model:'deepseek-v4.1-flash',protocol:'chat-completions'});
function invalid() {
  return Object.assign(new Error('OpenCode Go 本机配置无效或无法由当前 Windows 用户解密。请检查环境变量或重新运行 set-opencode-go.ps1；未转用其他供应商。'),
    {code:'OPENCODE_GO_PROFILE_INVALID'});
}
function loadOpenCodeGoProfile({root,env=process.env}) {
  return loadPrivateProfile({root,name:'opencode-go',metadata:PROFILE,invalid,envKey:env.APAC_OPENCODE_GO_API_KEY});
}
module.exports = {loadOpenCodeGoProfile};
