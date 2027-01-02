'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {auditAI} = require('../lib/net-edge-ai');
const {study} = require('../lib/net-edge-study');
const {readData} = require('../lib/net-edge-data');
const {run,failureMessage} = require('../scripts/net-edge');
const {makeReport, markdown} = require('../lib/net-edge-report');

const jsonName = 'net-edge-2026-12-15.json';
const marker = 'sensitive-local-marker';
const read = file => fs.readFileSync(file, 'utf8');
const unexpected = () => { throw Error('unexpected access'); };

test('研究命令通过 profit:edge 显式启动', () => {
  const pkg = require('../package.json');
  assert.equal(pkg.scripts['profit:edge'], 'node scripts/net-edge.js');
});

test('社区版交付完整研究引擎和测试，不分发历史报告或私有 AI 快照', () => {
  assert.equal(require('../package.json').version,'6.5.0');
  const files = require('../../public-files.json');
  const shared = ['data','cost','book','path','audit','study','ai'];
  for (const file of [...[...shared,'report'].map(s=>'dashboard/lib/net-edge-'+s+'.js'),
    ...[...shared,'release'].map(s=>'dashboard/test/net-edge-'+s+'.test.js'),
    'dashboard/scripts/net-edge.js','docs/research.md']) {
    assert.ok(files.includes(file),file);
  }
  assert.ok(!files.some(f=>f.startsWith('docs/net-edge') || /\.(db|sqlite)(-|$)/.test(f)));
});

function sandbox(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'net-edge-'));
  t.after(() => fs.rmSync(base, {recursive:true, force:true}));
  const root = path.join(base, 'dashboard');
  const file = (...parts) => path.join(root, ...parts);
  fs.mkdirSync(root);
  return {root, file, readData:unexpected, readAISnapshot:unexpected, study:unexpected};
}

// Use the real public-data decoder and digest on a tiny fabricated response.
const market = () => readData({
  now: () => Date.parse('2026-12-15T00:00Z'),
  fetcher: async url => {
    const symbol = new URL(url).pathname.split('/').at(-1);
    const meta = {symbol, instrumentType:symbol === '2800.HK' ? 'ETF':'EQUITY',
      currency:'HKD', exchangeName:'HKG', dataGranularity:'1d'};
    const quote = {open:[10], high:[12], low:[9], close:[11], volume:[500]};
    const result = {meta, timestamp:[Date.parse('2024-01-03T09:30:00+08:00') / 1000], indicators:{quote:[quote]}};
    return Response.json({chart:{result:[result], error:null}});
  },
});

function research(gaps = false) {
  const days = Array.from({length:225}, (_, i) => new Date(Date.UTC(2020,0,1+i)).toISOString().slice(0,10));
  const symbols = ['00001','00002','00003','00004','00005','00006'], proxy = '02800';
  const bars = Object.fromEntries([...symbols, proxy].map((s,j) => [s, days.map((date,i) => {
    const p = 10 + i*.035 + .8*Math.sin(i*.15+j);
    return {date, open:p, close:p, high:p, low:p, volume:1000};
  })]));
  if (gaps) {
    bars['00001'].splice(125,1);
    bars[proxy].splice(210);
  }
  return study({days,symbols,bars,proxy,digest:'a'.repeat(64),
    source:{name:'合成行情',start:days[0],end:days.at(-1),receivedAt:Date.UTC(2026,11,15),
      coverage:1,proxyCoverage:1,missing:{},offCalendar:{},quarantine:{}}});
}

test('无参数、混用参数、路径越界或输出冲突时拒绝请求，命令错误不带路径和堆栈', async t => {
  const ctx = sandbox(t);
  let accessed = 0;
  ctx.readData = ctx.readAISnapshot = () => { accessed++; unexpected(); };
  const pub = ['--public','--snapshot','output/input.json'];
  for (const args of [[], ['--public'], ['--snapshot','output/data.json'], ['--input'], ['--input','../data.json'],
    [...pub,'--input','output/read.json'], [...pub,'--public'], [...pub,'--other'], [...pub,'--out','..'],
    [...pub,'--out','../docs/..'], [...pub,'--ai-db','file://somewhere/db'], [...pub,'--ai-db','\\\\host\\db'],
    ['--public','--snapshot','output/foo/net-edge.md/x.json','--out','output/foo'],
    ['--public','--snapshot','output/foo/NET-EDGE-2026-12-15.json/x.json','--out','output/foo'],
    ...['../docs/t.json','output/../../t.json','output/../output/t.json','output/x.json:alt.json',
      'output\\..\\t.json','output/NUL.json','output/t.txt'].map(s => ['--public','--snapshot',s])]) {
    await assert.rejects(run(args,ctx), undefined, args.join(' '));
  }
  assert.equal(accessed,0);
  const result = spawnSync(process.execPath,[require.resolve('../scripts/net-edge'),'--input',marker],{cwd:ctx.root, encoding:'utf8'});
  assert.equal(result.status,1);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,/INVALID_RESEARCH_INPUT.*参数/);
  assert.doesNotMatch(result.stderr,new RegExp(marker+'|Error:|[A-Z]:| at '));
  assert.deepEqual(fs.readdirSync(ctx.root),[]);
});

test('行情源错误可区分；429 立即停止，不重试、不回显响应、不产生文件', async t => {
  const ctx=sandbox(t);
  for (const [status,expected] of [[429,/RATE_LIMITED.*429.*限流.*停止.*不重试/],
    [504,/PROVIDER_TIMEOUT.*超时/],[503,/PROVIDER_UNAVAILABLE.*不可用/]]) {
    let calls=0;
    const read=()=>readData({fetcher:async()=>{
      calls++;
      return new Response(marker,{status,headers:{'Retry-After':'600'}});
    }});
    await assert.rejects(run(['--public','--snapshot','output/market.json'],{...ctx,readData:read}),err=>{
      const message=failureMessage(err);
      assert.match(message,expected);
      assert.ok(!message.includes(marker));
      return true;
    });
    assert.equal(calls,1);
    assert.deepEqual(fs.readdirSync(ctx.root),[]);
  }
});

test('仅严格匹配安全错误码，不回显未知码、路径、错误内容或堆栈', () => {
  for (const code of ['EACCES','EPERM','EEXIST','ENOENT','INVALID_AI_SNAPSHOT','DIGEST_MISMATCH',
    'SNAPSHOT_INVALID','HISTORY_INVALID','CURRENCY_MISMATCH','CALENDAR_UNAVAILABLE','SOURCE_TIME_INVALID',
    'NO_HISTORY','INVALID_INSTRUMENT','PROXY_IDENTITY','IDENTITY_MISMATCH','INVALID_RESEARCH_INPUT']) {
    const message=failureMessage({code,message:marker,stack:marker,path:marker});
    assert.ok(message.includes('['+code+']'),code);
    assert.ok(!message.includes(marker));
  }
  const generic=failureMessage(null);
  for (const code of [marker,'RATE_LIMITED\n'+marker,'toString','constructor','__proto__',{},undefined]) {
    assert.equal(failureMessage({code,message:marker,path:marker,stack:marker}),generic);
  }
  assert.match(failureMessage(Error('INVALID_AI_SNAPSHOT')),/INVALID_AI_SNAPSHOT.*快照/);
  assert.equal(failureMessage({get code(){throw Error(marker);}}),generic);
  assert.equal(failureMessage({code:marker,message:'RATE_LIMITED'}),generic);
});

test('一次冻结，多次离线复验；默认目录互异，默认不读库，无账户不能写成零次尝试', async t => {
  const ctx = sandbox(t), data = await market(), history = research();
  const result = await run(['--public','--snapshot','output/one.json'],{
    ...ctx,readData:async()=>data, study:()=>history,
  });
  assert.deepEqual(JSON.parse(read(ctx.file('output/one.json'))), data);
  const second = await run(['--input','output/one.json'], {...ctx, study:actual=>{
    assert.deepEqual(actual,data);
    assert.ok(Object.isFrozen(actual));
    return history;
  }});
  assert.notEqual(result.generated,second.generated);
  const first = ctx.file('output',result.generated);
  const json = read(path.join(first,jsonName));
  const md = read(path.join(first,'net-edge.md'));
  assert.equal(read(ctx.file('output',second.generated,jsonName)),json);
  assert.equal(read(ctx.file('output',second.generated,'net-edge.md')),md);
  const report = JSON.parse(json);
  assert.equal(report.version,'7.0');
  assert.equal(report.ai,null);
  assert.match(md,/未提供.*证据/);
  assert.equal(markdown(report),md);
  assert.deepEqual(report.history,JSON.parse(JSON.stringify(history)));
  assert.doesNotMatch(json,/"bars":|"volume":/);
  const changed = structuredClone(data);
  changed.bars['00001'][0].open = 10.5;
  fs.writeFileSync(ctx.file('output/changed.json'),JSON.stringify(changed));
  await assert.rejects(run(['--input','output/changed.json'],ctx),{code:'DIGEST_MISMATCH'});
});

test('旧结果或输入冲突一律拒绝；目录链接与硬链接不可绕过检查', async t => {
  const ctx = sandbox(t), {file} = ctx;
  fs.mkdirSync(file('output'));
  fs.mkdirSync(file('../docs'));
  fs.writeFileSync(file('../docs/net-edge.md'),marker);
  fs.writeFileSync(file('output/old.json'),marker);
  fs.symlinkSync(file('../docs'),file('output/link'),process.platform==='win32'?'junction':'dir');
  fs.linkSync(file('output/old.json'),file('output/hard.json'));
  const args = ['--public','--snapshot','output/new.json'];
  let reads = 0;
  ctx.readData = () => { reads++; unexpected(); };
  for (const argv of [[...args,'--out','../docs'], [...args,'--out','output/link/subdir'],
    ['--public','--snapshot','output/old.json'], ['--public','--snapshot','output/link/another.json'],
    ['--input','output/hard.json'], ['--input','output/link/net-edge.md']]) {
    const collision=argv.includes('../docs') || argv.includes('output/old.json');
    await assert.rejects(run(argv,ctx),{code:collision?'EEXIST':'INVALID_RESEARCH_INPUT'});
  }
  assert.equal(reads,0);
  assert.equal(read(file('../docs/net-edge.md')),marker);
  assert.equal(read(file('output/old.json')),marker);
  assert.deepEqual(fs.readdirSync(file('../docs')),['net-edge.md']);
  assert.ok(!fs.existsSync(file('output/new.json')));
});

test('损坏的离线 JSON 和缺少的快照有不同的安全错误', async t => {
  const ctx=sandbox(t);
  fs.mkdirSync(ctx.file('output'));
  fs.writeFileSync(ctx.file('output/bad.json'),marker);
  await assert.rejects(run(['--input','output/bad.json'],ctx),{code:'SNAPSHOT_INVALID'});
  await assert.rejects(run(['--input','output/missing.json'],ctx),{code:'ENOENT'});
});

test('预检后出现同名文件或写入中断：只撤回本次独占创建的文件', async t => {
  const ctx = sandbox(t), {file} = ctx;
  const args = ['--public','--snapshot','output/new.json','--out','../docs'];
  const history = research();
  fs.mkdirSync(file('../docs'));
  fs.writeFileSync(file('../docs/old.md'),marker);
  await assert.rejects(run(args,{...ctx,study:()=>history, readData:async()=>{
    fs.writeFileSync(file('../docs/net-edge.md'),marker);
    return market();
  }}),{code:'EEXIST'});
  assert.equal(read(file('../docs/net-edge.md')),marker);
  assert.ok(!fs.existsSync(file('../docs',jsonName)));
  assert.ok(!fs.existsSync(file('output/new.json')));
  const write = fs.writeFileSync;
  t.mock.method(fs,'writeFileSync',(fd,body,...rest)=>{
    if (typeof fd === 'number' && body.startsWith('# ')) throw Error('synthetic interruption');
    return write(fd,body,...rest);
  });
  await assert.rejects(run([...args.slice(0,4),'output/trial'],{...ctx,readData:market,study:()=>history}),
    /synthetic interruption/);
  assert.equal(read(file('../docs/old.md')),marker);
  assert.ok(!fs.existsSync(file('output/new.json')));
  assert.deepEqual(fs.readdirSync(file('output/trial')),[]);
});

test('明确指定 AI 快照才调用统计读取器；无配对和费用的事实不丢失，也不发布标识或原文', async t => {
  const ctx = sandbox(t), {file} = ctx;
  fs.mkdirSync(file('output'));
  fs.writeFileSync(file('output/one.json'),JSON.stringify(await market()));
  fs.writeFileSync(file(marker+'.db'),marker);
  const ai = auditAI({attempts:[{id:marker,source:'live',status:'UNKNOWN',reason:'AI_TIMEOUT'}]});
  let reads = 0;
  const history = research(true);
  await run(['--input','output/one.json','--ai-db',marker+'.db','--out','../docs'],{
    ...ctx,study:()=>history, readAISnapshot:actual=>{
      reads++;
      assert.equal(actual,file(marker+'.db'));
      return {...ai,internalPath:actual,summary:marker,body:marker,goals:marker};
    },
  });
  assert.equal(reads,1);
  const json = read(file('../docs',jsonName)), doc = JSON.parse(json), md = read(file('../docs/net-edge.md'));
  assert.deepEqual(doc.ai,ai);
  assert.equal(Object.keys(doc.ai).length,32);
  assert.equal(doc.ai.modelCostHKD,null);
  assert.equal(doc.ai.incrementHKD,null);
  assert.doesNotMatch(json+md,new RegExp(marker+'|internalPath|undefined|NaN|Infinity'));
  assert.equal(md,markdown(doc));
  assert.match(md,/有效决策 \/ 尝试 = 0 \/ 1/);
  assert.match(md,/含超时 1/);
  assert.match(md,/净增益和交易胜率不可算/);
  assert.match(md,/末轮未共同结清/);
  assert.equal(doc.history.main.groups.D.maxDrawdownPct,null);
  assert.ok(doc.history.main.groups.D.observedMaxDrawdownPct>0);
  for (const phrase of ['不含股息','可分割份额','假设费用','证据缺口','未调用模型','原池等权','有效 / 全部笔数',
    '观察到的最大回撤','完整最大回撤','缺估值日','缺口事件数','逐股净贡献','同轮差','结清达标',
    '2017–2021','2022–2023','2024–2026','双倍摩擦','偏移 4','没有行情原件','--input','--snapshot']) {
    assert.ok(md.includes(phrase),phrase);
  }
  assert.equal(md.match(/https:\/\/www\.hkex\.com\.hk\//g)?.length,3);
});

test('根据账本计算金额分组与最佳交易轮，不将 0 次尝试当成 0% 有效率', () => {
  const history = research(), ai = auditAI(), report = makeReport(history,ai);
  const md = markdown(report), {main} = history;
  const delta = main.rounds.map(r=>r.groups.N.net-r.groups.B.net);
  const up=delta.filter(n=>n>0), down=delta.filter(n=>n<0);
  const total=xs=>xs.reduce((a,b)=>a+b,0).toFixed(2);
  assert.ok(md.includes('N 领先 '+up.length+' 轮，合计 '+total(up)));
  assert.ok(md.includes('落后 '+down.length+' 轮，合计 '+total(down)));
  for (const k of ['N','B']) {
    const active=main.rounds.filter(r=>r.groups[k].fills.length);
    const wins=active.filter(r=>r.groups[k].net>0).length;
    const best=Math.max(...active.map(r=>r.groups[k].returnPct));
    assert.ok(md.includes(k+' 交易轮盈利 '+wins+'/'+active.length));
    assert.ok(md.includes('最好单轮 '+best.toFixed(2)+'%（相对 10% 目标：'+(best-10).toFixed(2)+' 个百分点）'));
  }
  assert.match(report.algorithm.sha256,/^[a-f0-9]{64}$/);
  assert.match(md,/有效率 不可算/);
  assert.ok(!md.includes('NaN'));
  // A future evidence reader may attach internal join keys to matched legs.
  const amounts = {aiNetHKD:4,modelCostHKD:1,controlNetHKD:2,incrementHKD:2};
  const projected = makeReport(history,{...ai,pairResults:[{...amounts,id:marker,amount:marker},null]});
  assert.deepEqual(projected.ai.pairResults,[amounts,null]);
  assert.ok(!JSON.stringify(projected).includes(marker));
});

test('稀疏合成行情贯通真实校验、研究、报告与离线重建，无交易不冒充盈利', async t => {
  const ctx = sandbox(t), data = await market();
  fs.mkdirSync(ctx.file('output'));
  fs.writeFileSync(ctx.file('output/sparse.json'),JSON.stringify(data));
  await run(['--input','output/sparse.json','--out','output/report'],{...ctx,study});
  const report = JSON.parse(read(ctx.file('output/report',jsonName)));
  const md = read(ctx.file('output/report/net-edge.md'));
  assert.equal(report.history.input.digest,data.digest);
  assert.equal(report.history.main.groups.N.tradedRounds,0);
  assert.equal(report.history.verdict.status,'不足');
  assert.equal(markdown(report),md);
  assert.match(md,/交易轮盈利 不可算/);
  assert.match(md,/无正净贡献股可剔除/);
  assert.doesNotMatch(md,/undefined|NaN|Infinity/);
});

test('剔股后 D 保持基金与规则，但共同清算日可能变化，不能承诺终值不变', () => {
  const result = research();
  assert.ok(result.removedSymbol);
  const md = markdown(makeReport(result));
  assert.match(md,/D 仍按原规则持有 02800，按该路径的共同清算日滚动/);
  assert.doesNotMatch(md,/D 不变/);
});

test('同进程修改一份报告的嵌套费用和算法文件顺序，不影响后续报告或其摘要', () => {
  const history = research();
  const first = makeReport(history);
  const baseline = structuredClone({rules:first.rules,algorithm:first.algorithm});
  first.rules.fees.minCommission = 999;
  first.algorithm.files.reverse();
  const {rules,algorithm} = makeReport(history);
  assert.deepEqual({rules,algorithm},baseline);
});
