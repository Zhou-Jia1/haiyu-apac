'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {makeReport, markdown} = require('../lib/net-edge-report');

const usage = '用法：npm run profit:edge -- (--input output/行情.json | --public --snapshot output/新行情.json) ' +
  '[--ai-db 本地只读快照] [--out output/新目录 或 ../docs]';
const invalid = (code='INVALID_RESEARCH_INPUT') => { throw Object.assign(Error(code),{code}); };

// Build entire console lines from literals. Never append an exception field,
// filename, response, request identifier or server-supplied retry hint.
const failures = new Map(Object.entries({
  RATE_LIMITED:'行情源返回 HTTP 429 限流，已立即停止，不重试。',
  PROVIDER_TIMEOUT:'行情源请求超时，已停止。',
  PROVIDER_UNAVAILABLE:'行情源不可用，已停止。',
  INVALID_INSTRUMENT:'行情源无法识别指定证券。',
  CURRENCY_MISMATCH:'行情币种与港元不符。',
  IDENTITY_MISMATCH:'证券身份、市场或品种校验失败。',
  PROXY_IDENTITY:'02800 基准基金身份校验失败。',
  SOURCE_TIME_INVALID:'行情来源时间无效。',
  CALENDAR_UNAVAILABLE:'研究交易日历不可用。',
  CLOCK_MISMATCH:'信号与交易日历不一致。',
  HISTORY_INVALID:'日线时间、顺序或量价结构校验失败。',
  DUPLICATE_QUOTE:'同一交易日存在重复行情。',
  NO_HISTORY:'没有符合条件的历史行情。',
  SNAPSHOT_INVALID:'行情快照格式、时间或内容校验失败。',
  DIGEST_MISMATCH:'行情快照摘要不匹配，请核对冻结原件。',
  INVALID_AI_SNAPSHOT:'本地 AI 快照无效或无法只读打开。',
  INVALID_RESEARCH_INPUT:'参数或路径无效。'+usage,
  EEXIST:'目标已存在，未覆盖旧文件。请选用新名称或目录。',
  ENOENT:'所需文件或目录不存在。',
  EACCES:'文件或目录访问权限不足。',
  EPERM:'系统权限限制，无法完成文件操作。',
  EROFS:'输出位置只读，请检查写入权限。',
  ENOSPC:'输出位置的剩余空间不足。',
}).map(([code,text])=>[code,'研究中止 ['+code+']：'+text]));

function failureMessage(error) {
  // The ledger reader and path simulator throw bare Error(fixedCode).
  const unknown = '研究中止。请检查输入及运行条件。';
  try { return failures.get(error?.code ?? error?.message) ?? unknown; }
  catch { return unknown; }
}

function parse(args) {
  const opts = new Map();
  for (let i=0; i<args.length; i++) {
    const key = args[i];
    if (opts.has(key)) invalid();
    if (key === '--public') opts.set(key,true);
    else {
      if (!['--input','--snapshot','--out','--ai-db'].includes(key)) invalid();
      const value = args[++i];
      if (!value || value.startsWith('-') || value.trim() !== value) invalid();
      opts.set(key,value);
    }
  }
  const online = opts.has('--public');
  if (online !== opts.has('--snapshot') || online === opts.has('--input')) invalid();
  return {online, market:opts.get(online?'--snapshot':'--input'),
    ai:opts.get('--ai-db'), out:opts.get('--out')};
}

// Interpret both Windows and POSIX separators identically. Reject drive/UNC
// paths, NTFS streams, device names, traversal and Windows-normalized aliases.
function outputPath(root, value, snapshot = false) {
  const [base,...parts] = value.split(/[\\/]/);
  if (base !== 'output' || !parts.length || (snapshot && !/\.json$/i.test(value))) invalid();
  for (const part of parts) {
    if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part) || part.endsWith('.') ||
        /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)) invalid();
  }
  return path.join(root,base,...parts);
}

const stat = file => fs.lstatSync(file,{throwIfNoEntry:false});
function directory(dir, create = false) {
  const parent = path.dirname(dir);
  if (parent !== dir) directory(parent,create);
  let info = stat(dir);
  if (!info && create) {
    fs.mkdirSync(dir);
    info = stat(dir);
  }
  if (info && (!info.isDirectory() || info.isSymbolicLink())) invalid();
}

function existing(file) {
  directory(path.dirname(file));
  const info = stat(file);
  if (!info) invalid('ENOENT');
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) invalid();
  return file;
}

function localSnapshot(root,value) {
  if (/^[\\/]{2}|^[A-Za-z]:(?![\\/])/.test(value) ||
      value.replace(/^[A-Za-z]:[\\/]/,'').includes(':')) invalid('INVALID_AI_SNAPSHOT');
  const file = path.resolve(root,value);
  if (/^[\\/]{2}/.test(file)) invalid('INVALID_AI_SNAPSHOT');
  return existing(file);
}

function vacant(file) {
  directory(path.dirname(file));
  if (stat(file)) invalid('EEXIST');
}

function readJSON(file) {
  const body = fs.readFileSync(file,'utf8');
  try { return JSON.parse(body); }
  catch { invalid('SNAPSHOT_INVALID'); }
}

// Reserve every final name with exclusive create before writing any bytes.
// A collision (even after preflight) never truncates another run's results.
function publish(files) {
  const owned = [];
  try {
    for (const [file,body] of files) {
      directory(path.dirname(file),true);
      const fd = fs.openSync(file,'wx',0o600);
      const item = {file,fd,body};
      owned.push(item);
      item.info = fs.fstatSync(fd,{bigint:true});
    }
    for (const item of owned) {
      fs.writeFileSync(item.fd,item.body);
      fs.fsyncSync(item.fd);
      fs.closeSync(item.fd);
      item.fd = null;
    }
  } catch (error) {
    for (const {fd,file,info} of owned) {
      if (fd !== null) try { fs.closeSync(fd); } catch {}
      try {
        directory(path.dirname(file));
        // Windows lstat may report dev=0 even when fstat knows the volume.
        // NTFS file IDs exceed Number's exact integer range.
        const now = fs.lstatSync(file,{bigint:true});
        if (info && now.isFile() && now.ino === info.ino &&
            (now.dev === info.dev || (process.platform === 'win32' && now.dev === 0n))) fs.unlinkSync(file);
      } catch {} // Never fall back to deleting by name or a recursive cleanup.
    }
    throw error;
  }
}

async function run(args, dependencies = {}) {
  const options = parse(args);
  const root = dependencies.root ?? path.resolve(__dirname,'..');
  const market = outputPath(root,options.market,true);
  const generated = options.out ? null : 'net-edge-'+randomUUID();
  const out = /^\.\.[\\/]docs$/.test(options.out) ? path.resolve(root,'../docs') :
    outputPath(root,options.out ?? 'output/'+generated);
  const json = path.join(out,'net-edge-2026-12-15.json'), md = path.join(out,'net-edge.md');
  for (const file of [json,md]) vacant(file);
  if (options.online) {
    vacant(market);
    const lower = market.toLowerCase(), folder = out.toLowerCase();
    if (folder === lower || folder.startsWith(lower+path.sep) ||
        [json,md].some(file=>lower === file.toLowerCase() || lower.startsWith(file.toLowerCase()+path.sep))) invalid();
  } else existing(market);
  const aiPath = options.ai ? localSnapshot(root,options.ai) : null;
  const {readData,validateData} = require('../lib/net-edge-data');
  const data = options.online ? await (dependencies.readData ?? readData)() :
    validateData(readJSON(market));
  const ai = aiPath ? (dependencies.readAISnapshot ?? require('../lib/net-edge-ai').readAISnapshot)(existing(aiPath)) : null;
  const history = (dependencies.study ?? require('../lib/net-edge-study').study)(data);
  const report = makeReport(history,ai);
  const files = [[json,JSON.stringify(report)+'\n'],[md,markdown(report)]];
  if (options.online) files.unshift([market,JSON.stringify(data)+'\n']);
  publish(files);
  return {generated, status:history.verdict.status};
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') console.log(usage);
  else run(args).then(({generated,status})=>{
    console.log('V7.0 港股费后历史诊断：'+status+'。已写入'+(generated?' output/'+generated:'指定目录')+'。');
  }).catch(error=>{
    console.error(failureMessage(error));
    process.exitCode = 1;
  });
}
module.exports = {run,failureMessage};
