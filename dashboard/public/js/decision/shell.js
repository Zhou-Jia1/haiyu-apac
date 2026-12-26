(function () {
'use strict';
const ico={
brief:'M4 5h16v15H4zM8 5V3h8v2M8 10h8m-8 5h6',
home:'M3 3h7v9H3zM14 3h7v5h-7zM3 16h7v5H3zM14 12h7v9h-7z',
markets:'M5 3v4m0 8v6M2 7h6v8H2zM13 2v2m0 7v7m-3-14h6v7h-6zM20 5v5m0 8v4m-2-12h4v8h-4z',
spark:'M12 3Q13 12 21 12Q13 13 12 21Q11 13 3 12Q11 11 12 3ZM19 2v5m-2.5-2.5h5M5 17v4m-2-2h4',
layers:'M12 3l10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5',
lab:'M8 3h8M10 3v7l-6 9q-1 2 1 2h14q2 0 1-2l-6-9V3M7 15h10',
shield:'M12 2l9 4v6q-1 6-9 10-8-4-9-10V6zM8 12l3 3 5-6',
history:'M3 11a9 9 0 1 1 2 7M3 4v7h7M12 7v6l4 2',
setting:'M4 5h3m4 0h9M4 12h9m4 0h3M4 19h3m4 0h9M7 5a2 2 0 1 0 4 0 2 2 0 0 0-4 0M13 12a2 2 0 1 0 4 0 2 2 0 0 0-4 0M7 19a2 2 0 1 0 4 0 2 2 0 0 0-4 0',
search:'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5',right:'m9 6 6 6-6 6',left:'m15 6-6 6 6 6',down:'m6 9 6 6 6-6',arrow:'M4 12h16m-7-7 7 7-7 7',close:'m6 6 12 12M6 18 18 6',clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 6v6l4 2',
sun:'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM12 2v1M2 12h1M12 21v1m9-10h1M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',moon:'M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z',
target:'M20 9a9 9 0 1 1-5-5M17 12a5 5 0 1 1-5-5M12 12l8-8m-4 4 1-5 2 2 2 2-5 1',check:'m4 12 5 5L20 6',up:'m4 17 6-7 4 4 7-9m-6 0h6v6',bars:'M4 20V10m6 10V5m6 15v-7m5 7V8',pause:'M8 5v14M16 5v14',scan:'M3 9V4h5m8 0h5v5M3 15v5h5m8 0h5v-5M3 12h18',act:'M2 12h5l3-8 4 16 3-8h5',eye:'M2 12q10-15 20 0-10 15-20 0ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z'};
const ic=(k,n=18)=>`<svg width="${n}" height="${n}" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ico[k]}"/></svg>`;
const mark=`<span class="hy-logo"><svg viewBox="0 0 36 36" width="34" height="34" fill="currentColor" aria-hidden="true"><path d="M2 27 12 9l5 9-5 9zM14 27 26 5l4 7-8 15z"/><path d="M25 27l6-11 4 7-2 4z" opacity=".56"/></svg></span>`;

  const $=s=>document.querySelector(s);
  const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const number=(n,digits=2)=>Number.isFinite(n)?n.toLocaleString('zh-CN',{minimumFractionDigits:digits,maximumFractionDigits:digits}):'—';
  const markets={hk:'港股',cn:'沪深 A 股',jp:'日股',kr:'韩股'};
  const zones=[
    ['home','账户总览','总览','/'],['markets','市场行情','行情','/workbench.html#market'],
    ['spark','AI 研究','研究','/workbench.html#openclaw'],['layers','模拟托管','托管','/autopilot.html','autonomous-paper-v1'],
    ['shield','风险控制','风控','/#limits'],['history','交易复盘','复盘','/#journal'],
    ['lab','策略实验','实验','/fusion.html'],['setting','系统设置','设置','/#settings'],
  ];
  const tools=[
    ['宏观资产','macro'],['资金期指','flow'],['自选与个股研究','watch'],['行情数据中心与质量','market-data','market-data-center'],
    ['当下推荐','now'],['每日精选','daily'],['决策驾驶舱','sim'],['独立名单目标','mandates','goal-mandate-v1'],
    ['影子盘','shadow','shadow-desk-v1'],['风险检查','risk'],['复盘中心','review'],['策略实验室','lab'],['策略进化','evolution']
  ];
  const extras=[
    ['收益验证与历史回放','/profit.html','adaptive-profit-lab-v1'],['调仓频率对照','/profit-cadence.html'],
    ['五层分组对照','/profit-layers.html'],['选股与时机交叉实验','/profit-cross.html'],
    ['研究终端与逐窗复盘','/fusion.html#desk?view=terminal'],['团队讨论','/team-discuss.html','team'],['知识库','/knowledge-base.html','knowledge']
  ];
  async function read(path,signal) {
    const res=await fetch(path,{mode:'same-origin',credentials:'same-origin',redirect:'error',cache:'no-store',signal:signal??AbortSignal.timeout(12000)});
    if(!res.ok)throw Error('无法读取本机数据');
    const body=await res.json();
    if(body.ok!==true||!body.data)throw Error('本机没有可用数据');
    return body.data;
  }
  let active,drawer,opener,health,indexEntries=()=>[],summary,results=[],cursor=0,searchRevision=0;
  const enabled=feature=>!feature||health?.features?.includes(feature);
  const theme=()=>{
    try{return localStorage.getItem('fusion.theme')==='light'?'light':'dark';}catch{return 'dark';}
  };
  // A deliberate market switch only. Never persist a search, ID or trading context.
  function marketPreference(mode){
    const allowed=value=>value==='fusion'||Object.hasOwn(markets,value);
    try{
      if(typeof mode==='string'&&allowed(mode))sessionStorage.setItem('hy.market',mode);
      const saved=sessionStorage.getItem('hy.market');
      if(allowed(saved))return saved;
    }catch{/* Storage is optional in a private tab. */}
    return 'cn';
  }
  function paintTheme(value){
    document.documentElement.dataset.theme=value;
    for(const btn of document.querySelectorAll('[data-hy-theme]')){
      btn.innerHTML=ic(value==='dark'?'sun':'moon',19);
      btn.title=value==='dark'?'切换浅色主题':'切换深色主题';
    }
  }
  function toggleTheme(){
    const value=document.documentElement.dataset.theme==='dark'?'light':'dark';
    try{localStorage.setItem('fusion.theme',value);}catch{/* No browser storage. */}
    paintTheme(value);
    document.dispatchEvent(new CustomEvent('hy-theme',{detail:value}));
  }
  function select(zone){
    active=zone;
    const nav=$('[data-main-nav]');
    if(!nav)return;
    for(const a of nav.querySelectorAll('[data-hy-zone]')){
      if(a.dataset.hyZone===zone)a.setAttribute('aria-current','page');
      else a.removeAttribute('aria-current');
    }
    nav.querySelector('button').classList.toggle('is-active',zones.findIndex(z=>z[0]===zone)>3);
  }
  function linkFor(zone){
    return zone[0]==='layers'&&health&&!enabled(zone[4])?'/workbench.html#sim':zone[3];
  }
  function close(){
    if(drawer?.open)drawer.close();
  }
  function show(title,html,focus='[data-hy-close]'){
    if(!drawer.open)opener=document.activeElement;
    drawer.innerHTML=`<div class="hy-dialog-head"><h2 id="hy-title">${esc(title)}</h2><button type="button" class="hy-icon" aria-label="关闭" data-hy-close>${ic('close')}</button></div>
      <div class="hy-dialog-body">${html}</div>`;
    if(!drawer.open)drawer.showModal();
    drawer.querySelector(focus)?.focus({preventScroll:true});
    drawer.scrollTop=0;
  }
  function more(){
    show('更多工作区',`<div class="hy-choices">${zones.slice(4).map(z=>`<a href="${linkFor(z)}">${ic(z[0])}<strong>${z[1]}</strong>${ic('right',15)}</a>`).join('')}</div>`);
  }



  function openSearch(){
    show('搜索交易台',`<label class="hy-finder">${ic('search')}<input type="text" role="combobox" id="hy-input" aria-label="搜索证券、功能或日期" aria-autocomplete="list" aria-controls="hy-hits" aria-expanded="true" autocomplete="off" placeholder="输入证券、功能或日期"><kbd>Esc</kbd></label>
      <p class="hy-hint" id="hy-search-info" role="status"></p><div role="listbox" aria-label="搜索匹配" id="hy-hits" class="hy-choices"></div>`,'input');
    $('#hy-input').addEventListener('input',find);
    find();
  }
  function highlight(n){
    if(!results.length)return;
    cursor=(n+results.length)%results.length;
    const selected=$('#hy-hit-'+cursor);
    $('#hy-hits [aria-selected=true]')?.setAttribute('aria-selected','false');
    selected.setAttribute('aria-selected','true');
    $('#hy-input').setAttribute('aria-activedescendant',selected.id);
    selected.scrollIntoView({block:'nearest'});
  }
  // Same-tab, one-use selection. Neither the URL nor browser preferences
  // contain an account id. Missing/expired matches must not select a default.
  const handoffKey='hy.handoff';
  let accountSource,opening=false;
  async function accountTag(salt,account){
    const input=JSON.stringify([salt,account.id,account.createdAt,account.policy?.mode,account.policy?.currency]);
    const tag=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(input));
    return Array.from(new Uint8Array(tag),x=>x.toString(16).padStart(2,'0')).join('');
  }
  async function openManagement(account){
    if(opening)return;
    opening=true;
    let saved=false;
    try{
      sessionStorage.removeItem(handoffKey);
      const salt=crypto.randomUUID(),tag=await accountTag(salt,account);
      if(accountSource()?.id!==account.id)return;
      sessionStorage.setItem(handoffKey,JSON.stringify({salt,tag,at:Date.now()}));
      saved=true;
    }catch{/* Storage may be unavailable. Require an explicit selection. */}
    finally{opening=false;}
    location.assign('/autopilot.html'+(saved?'#from-overview':'#choose'));
  }
  function handoff(href){
    if(href!=='/autopilot.html')return false;
    const account=accountSource?.();
    if(!account)return false;
    void openManagement(account);
    return true;
  }
  function takeHandoff(){
    const hash=location.hash;
    if(!['#from-overview','#choose'].includes(hash))return null;
    history.replaceState(null,'',location.pathname);
    const choose=async()=>null;
    try{
      const raw=sessionStorage.getItem(handoffKey);
      sessionStorage.removeItem(handoffKey);
      if(!raw||hash==='#choose')return choose;
      const {salt,tag,at}=JSON.parse(raw);
      return async accounts=>{
        const age=Date.now()-at;
        if(!(age>=0 && age<30000))return null;
        const matches=await Promise.all(accounts.map(a=>accountTag(salt,a)));
        return accounts[matches.indexOf(tag)] || null;
      };
    }catch{return choose;}
  }
  function choose(index){
    const item=results[index];
    if(!item)return;
    if(item.run)item.run();
    else if(item.href){close();if(!handoff(item.href))location.assign(item.href);}
  }
  function paintHits(hint){
    $('#hy-input').removeAttribute('aria-activedescendant');
    $('#hy-search-info').textContent=hint;
    $('#hy-hits').innerHTML=results.map((item,i)=>`<button role="option" aria-selected="false" id="hy-hit-${i}" data-hy-hit="${i}">${ic(item.icon||'right',16)}<b>${esc(item.title)}</b><small>${esc(item.meta)}</small></button>`).join('');
    highlight(0);
  }
  function destinations(){
    const functional=zones.map(z=>({icon:z[0],title:z[1],meta:'工作区',href:linkFor(z)}));
    for(const [title,href,feature] of [...tools,...extras]){
      if(enabled(feature))functional.push({title,meta:'功能',href:href.startsWith('/')?href:'/workbench.html#'+href});
    }
    return functional;
  }
  async function find(){
    const revision=++searchRevision;
    const value=$('#hy-input').value.trim().toLowerCase();
    results=[...destinations(),...(value?indexEntries():[])].filter(x=>
      [x.title,x.meta].some(s=>s?.toLowerCase().includes(value))).slice(0,35);
    cursor=0;
    const hint=()=>results.length?'↑ ↓ 选择 · Enter 打开 · Esc 返回':'未找到匹配项，试试证券代码或交易日期。';
    paintHits(hint());
    if(!/\d{2}/.test(value)||results.length>=35)return;
    try{
      summary??=read('/api/fusion/summary');
      const archive=await summary;
      if(revision!==searchRevision||!$('#hy-input')||!drawer.open)return;
      for(const period of archive.periods)for(const pool of period.pools)for(const w of pool.windows){
        if(results.length>=45)break;
        const date=w.start.includes(value)||w.end.includes(value);
        const group=Object.keys(w.groups).find(key=>w.groups[key]?.codes?.some(c=>c.toLowerCase().includes(value)));
        if(!date&&!group)continue;
        const symbol=group&&w.groups[group].codes.find(c=>c.toLowerCase().includes(value));
        const params=new URLSearchParams({view:'terminal',period:period.id,size:pool.size,start:w.start,group:group||'X',detail:group?'1':'0'});
        results.push({title:(symbol?symbol+' · ':'')+w.start+' 至 '+w.end,icon:'lab',meta:`公开归档 · ${pool.size} 只`,href:'/fusion.html#desk?'+params});
      }
      const selected=cursor;
      paintHits(hint());
      if(selected)highlight(selected);
    }catch{
      summary=null;
      if(revision===searchRevision&&$('#hy-input'))$('#hy-search-info').textContent='公开归档暂不可用，仍可查看本机结果。';
    }
  }



  function keys(event){
    if(event.isComposing||event.defaultPrevented)return;
    if(drawer.open&&event.key==='Escape'){
      event.preventDefault();close();
    }else if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){
      if(document.querySelector('dialog[open]:not(#hy-drawer)')||document.body.dataset.hyArchive)return;
      event.preventDefault();openSearch();
    }else if(event.target.id==='hy-input'&&['ArrowDown','ArrowUp','Enter'].includes(event.key)){
      event.preventDefault();
      if(event.key==='Enter')choose(cursor);
      else highlight(cursor+(event.key==='ArrowDown'?1:-1));
    }
  }
  function mount(zone){
    if(drawer){select(zone);return;}
    document.documentElement.classList.add('hy');
    const links=zones.map(([key,title,short,href])=>`<a href="${href}" data-hy-zone="${key}" aria-label="${title}"><span>${title}</span><span>${short}</span></a>`).join('');
    document.body.insertAdjacentHTML('afterbegin',`<header class="hy-bar">
      <div class="hy-bar-inner"><a href="/" class="hy-brand">${mark}海隅<span>亚太交易台</span></a>
      <nav data-main-nav aria-label="主要功能">${links}<button type="button" data-hy-more>更多${ic('down',14)}</button></nav>
      <button type="button" class="hy-icon" data-hy-search aria-label="搜索证券和功能" title="搜索证券、功能或记录 (Ctrl + K)">${ic('search',18)}</button>
      <span class="hy-sim">仅模拟</span>
      <button type="button" class="hy-icon" data-hy-theme aria-label="切换主题"></button></div>
    </header>`);
    document.body.insertAdjacentHTML('beforeend','<dialog id="hy-drawer" aria-labelledby="hy-title"></dialog>');
    drawer=$('#hy-drawer');
    drawer.addEventListener('close',()=>{
      if(drawer.open)return;
      searchRevision++;
      results=[];
      drawer.replaceChildren();
      if(opener?.isConnected)opener.focus({preventScroll:true});
      opener=null;
    });
    drawer.addEventListener('click',event=>{
      const btn=event.target.closest('[data-hy-hit]');
      if(btn)choose(Number(btn.dataset.hyHit));
      else if(event.target.closest('a,[data-hy-close]'))close();
      else if(event.target===drawer){
        const r=drawer.getBoundingClientRect();
        if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)close();
      }
    });
    $('[data-hy-more]').addEventListener('click',more);
    $('[data-hy-search]').addEventListener('click',openSearch);
    $('.hy-bar [data-hy-theme]').addEventListener('click',toggleTheme);
    document.addEventListener('click',event=>{
      if(event.defaultPrevented||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
      const a=event.target.closest('a[href]');
      if(a&&!a.target&&handoff(a.getAttribute('href')))event.preventDefault();
    },true);
    document.addEventListener('keydown',keys);
    select(zone);
    paintTheme(theme());
  }



  function setHealth(data){
    health=data;
    const entry=$('[data-main-nav] [data-hy-zone="layers"]');
    if(entry)entry.href=linkFor(zones[3]);
  }
  if(!$('#fusion-data')?.textContent.trim()&&location.protocol!=='file:'){
    paintTheme(theme());
    window.DecisionShell=Object.freeze({mount,select,show,close,read,esc,ic,number,markets,setHealth,
      setAccountSource(fn){accountSource=fn;},takeHandoff,
      setIndex(fn){indexEntries=fn;},destinations,marketPreference,toggleTheme,theme,paintTheme});
    if(document.body.dataset.hyZone)mount(document.body.dataset.hyZone);
  }

})();
