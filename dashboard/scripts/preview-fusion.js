'use strict';
const fs = require('node:fs');
const path = require('node:path');

class PreviewError extends Error {}
const reserved = new Set([3134, 3135, 3146, 3147, 3151]);

function checkFiles(dir, artifactsAllowed) {
  for (const entry of fs.readdirSync(dir)) {
    const file = path.join(dir, entry);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw Error();
    if (artifactsAllowed && ['bridge-results', 'decision-evidence'].includes(entry)) {
      if (!stat.isDirectory()) throw Error();
      checkFiles(file, false);
    } else if (!stat.isFile() || stat.nlink !== 1) throw Error();
  }
}

function isolatedDirectory(root, name) {
  const dashboard = path.join(root, 'dashboard');
  const output = path.join(dashboard, 'output');
  const dataRoot = path.join(output, name);
  try {
    // Never follow a junction while creating a missing child. SQLite sidecars and
    // existing database files must not point at another instance either.
    for (const dir of [root, dashboard, output, dataRoot]) {
      if (dir === output || dir === dataRoot) {
        try { fs.mkdirSync(dir, { mode: 0o700 }); }
        catch (err) { if (err.code !== 'EEXIST') throw err; }
      }
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error();
    }
    checkFiles(dataRoot, true);
    return dataRoot;
  } catch {
    throw new PreviewError('独立数据目录不可用，请检查权限及文件、目录链接。');
  }
}

function astraProfile(root) {
  if (!require('../lib/astra-responses').endpointConfigured()) {
    throw new PreviewError('社区版未配置 Responses 服务和模型。请按 README 指引绑定自己的服务。');
  }
  try {
    const profile = require('../lib/astra-profile').loadAstraProfile({ root });
    if (require('../lib/astra-responses').isAstra(profile) &&
        require('../lib/mandate-model').createMandateModel({ config: profile }).status().configured)
      return profile;
  } catch { /* Don't pass through filesystem, DPAPI or credential details. */ }
  throw new PreviewError('未找到可用的 Astra 私有配置，已拒绝启动。请先运行 set-opencode-go.ps1 -Provider astra。');
}

function previewOptions(args, root) {
  const [value, flag, schedule] = args;
  const port = Number(value);
  const live = flag === '--astra';
  const fusionAutopilot = live && args.length === 3 && schedule === '--autopilot';
  if (typeof value !== 'string' || !/^[1-9]\d{3,4}$/.test(value) || port < 1024 || port > 65535 ||
      reserved.has(port) || !(args.length === 1 || (args.length === 2 && live) || fusionAutopilot))
    throw new PreviewError('请指定独立空闲端口。用法：node scripts/preview-fusion.js 端口 [--astra [--autopilot]]');
  const aiConfig = live ? astraProfile(root) : { enabled: false };
  const dataRoot = isolatedDirectory(root, (live ? 'fusion-live-' : 'fusion-preview-') + port);
  return {
    port, dataRoot, dataMode: live ? 'live' : 'demo', aiConfig,
    fusionSession: true, fusionAutopilot, legacy: false, warmBridge: true, marketDataEnabled: true, autopilotEnabled: true,
    shadowAutoTick: false, mandateAutoTick: false, autopilotAutoTick: false, profitAutoTick: false,
  };
}

function cleanEnvironment() {
  // The CLI owns this process. Keep the runtime essentials, not credentials, old
  // account locations, providers or session tokens, when the Bridge is spawned.
  const keep = new Set(['SYSTEMROOT', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'TMPDIR', 'COMSPEC', 'SYSTEMDRIVE',
    'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'TZ', 'PYTHON_EXE']);
  for (const key of Object.keys(process.env)) if (!keep.has(key.toUpperCase())) delete process.env[key];
  process.env.PYTHON_DOTENV_DISABLED = '1';
}

async function main() {
  cleanEnvironment();
  const options = previewOptions(process.argv.slice(2), path.resolve(__dirname, '../..'));
  const system = await require('../server').start(options);
  const stop = () => system.stop().catch(() => {
    console.error('融合工作台未能正常关闭。');
    process.exitCode = 1;
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (require.main === module) main().catch(err => {
  console.error(err instanceof PreviewError ? err.message : '融合工作台启动失败，请检查端口、依赖及独立数据目录。');
  process.exitCode = 1;
});
module.exports = { previewOptions, cleanEnvironment, isolatedDirectory };
