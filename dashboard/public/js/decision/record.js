(() => {
  'use strict';
  const states = {IDLE:"未托管", RUNNING:"托管中", PAUSED:"已暂停", EXIT_PENDING:"退出中", SETTLED:"已结算"};
  const labels = {
    SHORTLIST_FULL:"入围名额已满",AI_INPUT_INVALID:"模型输入未通过校验，未派发",
    ...states, TARGET:"达到收益目标", LOSS:"触及亏损线", EXPIRY:"期限届满", MANUAL:"用户结束", USER_END:"用户结束",
    SYNCING:"正在核对行情", APPLIED:"提案已采纳", REJECTED:"已拒绝", UNKNOWN:"结果未知，不重发", SENT:"已派发，等待结果",
    SKIPPED:"本轮未派发", INTERRUPTED:"轮次中断", NO_PROPOSAL:"未产生提案", FAILED:"轮次失败",
    PENDING_ORDER_RETAINED:"目标仓位不变，保留原委托及其最早成交日",
    NO_COMPLETED_HISTORY:"没有可确认的已收盘日线", STALE_HISTORY:"行情已过期", SHORT_HISTORY:"有效收盘不足 21 个",
    ZERO_VOLUME:"最新交易日成交量为零", MISSING_VOLUME:"缺少最新成交量", NOT_COMPARABLE:"行情截止日不一致",
    INVALID_IDENTITY:"证券身份、市场或币种不符", HISTORY_VERSION_MISMATCH:"行情版本无法核对", SOURCE_TIME_INVALID:"行情时间无法核实",
    PROVIDER_UNAVAILABLE:"行情来源不可用", CATALOG_UNAVAILABLE:"目录不可用", READ_NOT_AUTHORIZED:"未授权读取行情",
    RATE_LIMITED:"行情源限流", CENTER_BUSY:"行情服务繁忙", SCAN_LIMIT:"未进入本轮扫描额度", REQUIRED_POSITION_OR_ORDER:"已有持仓或在途委托",
    TOP_20D_RETURN:"近 20 个交易日涨幅排名入围", CALL_BUDGET_EXHAUSTED:"模型调用额度用尽", NO_MODEL_AUTHORIZATION:"未授权模型",
    PROVIDER_AUTH_CHANGED:"模型身份与授权不符", NO_NEW_MARKET_DAY:"没有新交易日", WINDOW_ENDED:"错过当日决策时段",
    MARKET_HISTORY_REVISED:"历史行情已修订，本轮禁止新增风险", AI_RESULT_UNKNOWN:"模型结果未知，不会重发",
    AI_TIMEOUT:"模型超时，结果未知，不会重发", AI_AUTH_FAILED:"模型服务拒绝授权", AI_PROPOSAL_REJECTED:"提案未通过校验",
    AI_MODEL_MISMATCH:"返回的模型身份与授权不符", AI_RATE_LIMITED:"模型服务限流", MODEL_BUSY_NO_CALL:"模型繁忙，未发出新请求",
    PENDING:"等待后续可信开盘", FILLED:"已成交", CANCELLED:"已撤销", STRATEGY:"组合调整", EXIT:"退出平仓",
    BUY:"买入", SELL:"卖出", EXIT_LOCKED:"退出已锁定", RISK_LOCKED:"禁止新增风险", CASH_BUDGET:"受现金额度限制",
    OPEN_WEIGHT_LIMIT:"受单票仓位限制", OPEN_GROSS_LIMIT:"受总仓位限制", OPEN_TURNOVER_LIMIT:"受换手限制",
    INCOMPLETE_OPEN_VALUATION:"缺少共同开盘估值", POSITION_LIMIT:"受持仓数量限制", BELOW_UNIT:"可成交数量不足",
    TRIGGER_UNPRICED:"触发时缺少可信估值", OPEN_GAP_AND_EXECUTION_COSTS:"后续开盘价差、手续费与滑点",
    OPEN_GAP_ONLY:"后续开盘价差", EXECUTION_COSTS_ONLY:"手续费与滑点", NO_DIFFERENCE:"与触发时相同",
    MISSED:"错过运行", MISSED_WINDOW:"本机错过当日运行时段，不追补旧单", HOLD:"保持现有组合", CHOSE_NO_CHANGE:"比较后不调整持仓",
    RESTART_BEFORE_DISPATCH:"模型派发前服务重启", INTERRUPTED_NO_RESEND:"派发后中断，未重复请求",
    NO_MARKET_AUTHORIZATION:"缺少定时运行或行情权限", NO_ELIGIBLE_CANDIDATES:"没有合格候选", CALENDAR_UNAVAILABLE:"没有可信交易日历",
    STALE_AUTHORIZATION:"本轮期间授权已变更", STALE_AUTHORIZATION_OR_DATE:"授权或日期已变更，迟到提案未生效",
    WINDOW_OR_GOAL_CHANGED:"运行时段或目标已变更", REQUIRED_OVERFLOW:"必须保留的标的超过八个名额", INVALID_REQUIRED_SYMBOL:"已有仓位或委托无法核验身份",
    UNPRICED_REQUIRED_POSITION:"既有持仓或委托缺少可信估值", INCOMPLETE_OR_STALE_MARKET:"缺少同日可信行情，不能新增风险",
    ACCOUNT_DAY_ALREADY_USED:"该账户当天已占用一次决策名额", PROVIDER_RATE_LIMITED:"模型网关限流，未发出新请求",
    INELIGIBLE_NEW_EXPOSURE:"提案要求增加不合格标的仓位", REMOVED_FROM_CATALOG:"标的已移出目录，取消新买委托",
    PARTIAL_AVAILABLE_VOLUME:"受可用成交量限制，部分成交", NONOVERLAPPING_OR_OLDER_HISTORY:"行情历史无法与已冻结版本衔接",
    MARKET_READ_REVOKED:"读取行情授权已撤回", MARKET_PERMISSION_REVOKED:"读取行情授权已撤回", PROVIDER_TIMEOUT:"行情源超时",
    CENTER_CLOSING:"行情服务正在关闭", CENTER_DISABLED:"行情服务未启用", STORAGE_ERROR:"行情未成功保存",
    IDENTITY_MISMATCH:"证券身份不匹配", DATA_MODE_MISMATCH:"行情来源模式不符", INVALID_INSTRUMENT:"证券身份无效",
    INSTRUMENT_NOT_FOUND:"未找到已登记的证券", INVALID_HISTORY:"历史日线无效", HISTORY_INVALID:"历史日线无效",
    INVALID_QUOTE:"行情报价无效", QUOTE_UNTRUSTED:"报价未经核验", OUTDATED_QUOTE:"报价已过期",
    PROTECTION:"仅估值与退出保护", WAITING_FOR_MARKET_PERMISSION:"行情权限已撤回，缺价时等待恢复",
    MARKET_CLOSED:"交易所休市", UNPRICED_TARGET:"调仓标的没有可信估值",
  };
  const why = x => Object.hasOwn(labels,x) ? labels[x] : x || "未记录";

  // Match the engine's window for status text only. The service owns the trading calendar.
  function clock(mode,now=Date.now()){
    const parts=h=>new Date(now+h*3600000).toISOString();
    const bj=parts(8),day=parts(['jp','kr'].includes(mode)?9:8).slice(0,10);
    const before=bj.slice(11,16)<'18:30';
    return {day,before,inWindow:day===bj.slice(0,10)&&!before};
  }
  const dispatchRules='服务开启并获授权后，交易日北京时间 18:30 起，在市场与北京日期一致时检查行情和风控。同一账户在同一交易日或针对同一截止日的日线不重复派发，结果未知不重发。服务商可能计费或限流，不保证成交或盈利。';
  const count=n=>Number.isSafeInteger(n)&&n>=0;
  const numericCaps=x=>x?.dailyLimit>0&&count(x.dailyLimit)&&x.totalLimit>0&&count(x.totalLimit);
  const emptyCaps=x=>x?.dailyLimit===null&&x.totalLimit===null;
  function budget(a,desk){
    const auth=a?.auth||{},policy=desk?.fusionPolicy,cp=a?.callPolicy;
    // Exits still lock the ledger, but no longer bind a new account grant.
    const active=['RUNNING','PAUSED'].includes(a?.state);
    const frozen=active?a.goal?.frozenAuth:auth;
    const match=p=>['model','host','protocol'].every(k=>typeof p?.[k]==='string'&&p[k]&&p[k]===auth.provider?.[k]);
    const scheduled=desk?.enabled===false||policy?.backgroundScheduling===false?false:
      policy?.backgroundScheduling===true&&Array.isArray(policy.scheduledDesks)?policy.scheduledDesks.includes('autopilot'):null;
    // Only a verified server policy can lift a frozen cap. Older responses
    // without callPolicy can represent finite grants, never uncapped ones.
    const legacy=auth.quotaMode===undefined&&numericCaps(auth);
    const unlimitedGrant=cp?.mode==='unlimited'&&emptyCaps(cp)&&auth.quotaMode==='unlimited'&&emptyCaps(auth);
    const limited=legacy&&(cp===undefined?numericCaps(frozen)&&frozen.quotaMode===undefined:cp?.mode==='limited'&&numericCaps(cp));
    const off=auth.allowPaid===false||cp?.mode==='off'||desk?.dataMode==='demo';
    const issue=desk?.dataMode==='demo'?'演示模式 · 不派发模型':
      desk?.enabled===false?'托管服务未启用':
      off?'未授权指定模型':
      auth.allowPaid!==true||frozen?.allowPaid!==true?'模型授权待核对':
      desk?.dataMode!=='live'||desk.provider?.configured!==true?'本机未配置可用模型':
      !match(desk.provider)?'已授权身份与当前模型不一致':
      !match(frozen.provider)?'模型身份与本轮启动时不一致':
      !unlimitedGrant&&!limited?'模型授权策略待核对':'';
    const enabled=!issue,unlimited=enabled&&unlimitedGrant;
    const cap=key=>off?0:!limited?null:cp===undefined?Math.min(auth[key],frozen[key]):cp[key];
    const dailyLimit=cap('dailyLimit'),totalLimit=cap('totalLimit');
    const remaining=(max,used)=>max===0?0:max===null||!count(used)?null:Math.max(0,max-used);
    const daily=remaining(dailyLimit,a?.used?.today),total=remaining(totalLimit,a?.used?.total);
    const today=daily===0||total===0?0:daily===null||total===null?null:Math.min(daily,total);
    const times=n=>count(n)?n+' 次':'待核验';
    const used='今日已用 '+times(a?.used?.today)+' · 累计已用 '+times(a?.used?.total);
    const usage=unlimited?'不设次数上限 · '+used:enabled?'今日额度剩余 '+times(today)+' · 账户累计剩余 '+times(total):issue+' · '+used;
    return {today,total,dailyLimit,totalLimit,enabled,scheduled,unlimited,issue,usage};
  }
  function conclusion(r,book){
    const code=r.reason,whyLine=why(code||r.status);
    if(code==='AI_TIMEOUT')return ['模型超时，结果未知','未收到可用的调仓提案。本轮不再重发，已有委托按原规则处理。'];
    if(code==='AI_INPUT_INVALID')return ['模型输入未通过校验','尚未发出推理请求。请核对候选与行情依据。'];
    if(['AI_RATE_LIMITED','PROVIDER_RATE_LIMITED'].includes(code))return ['模型服务限流','没有可用提案。等待网关恢复，在下个有效窗口检查。'];
    if(code==='AI_AUTH_FAILED')return ['模型服务拒绝授权','本轮没有有效提案。请在系统设置核对模型，再检查账户授权。'];
    if(code==='AI_MODEL_MISMATCH')return ['模型身份不一致','返回的模型与授权不一致，结果未采纳。请核对服务配置。'];
    if(['STALE_AUTHORIZATION','STALE_AUTHORIZATION_OR_DATE'].includes(code))return ['授权或日期已变更','旧请求已失效，请核对当前授权与最新的轮次记录。'];
    if(code==='MARKET_CLOSED')return ['今日休市，跳过选股','交易所休市，本轮未派发模型。下一个交易日再检查。'];
    if(code==='CALL_BUDGET_EXHAUSTED')return ['当时模型调用额度已用尽','该次检查未派发模型。当前授权与用量请查看账户的检查条件。'];
    if(code==='NO_ELIGIBLE_CANDIDATES')return ['没有合格候选','本轮未派发模型，可在判断依据中查看排除原因。'];
    if(code==='NO_MODEL_AUTHORIZATION'||code==='PROVIDER_AUTH_CHANGED')return ['模型授权待确认',whyLine+'。请检查已授权的模型和当前配置。'];
    if(code==='NO_NEW_MARKET_DAY')return ['没有新的交易日','沿用已记录的处理结果，不重复请求模型。'];
    if(code==='NO_MARKET_AUTHORIZATION')return ['行情或定时权限未开启','请在托管管理中核对账户授权。'];
    if(code==='CALENDAR_UNAVAILABLE')return ['交易日历暂不可用','无法确认开市日期，暂不生成提案。'];
    if(code==='INCOMPLETE_OR_STALE_MARKET'||code==='UNPRICED_REQUIRED_POSITION')return ['行情待核验，暂不加仓',whyLine+'。待本机核对后再判断。'];
    switch(r.status){
      case 'HOLD':return [code==='PENDING_ORDER_RETAINED'?'保留原委托，等待成交':'本轮不调仓',r.proposal?.summary||whyLine];
      case 'APPLIED':return [book.orders?.some(o=>o.status==='PENDING')?'已登记委托，等待成交':'已采纳调仓提案',r.proposal?.summary||'请在下方核对模拟委托与实际成交。'];
      case 'SYNCING':return ['正在核对行情','本轮尚未完成，等待可信行情和候选名单。'];
      case 'SENT':return ['已派发，等待模型返回','请求尚无结果，当前不能视为调仓决定。'];
      case 'UNKNOWN':return ['模型结果未知',whyLine+'。本轮不会重复请求。'];
      case 'REJECTED':return ['提案未通过校验',whyLine+'。未按该提案生成新委托。'];
      case 'PROTECTION':return ['仅执行估值与退出保护',whyLine+'。没有新增模型提案。'];
      case 'MISSED':return ['错过检查时段','服务未在有效时段完成检查，不追补旧单。'];
      case 'FAILED':case 'INTERRUPTED':return ['本轮未完成',whyLine+'。请查看本机服务和轮次记录。'];
      case 'NO_PROPOSAL':return ['本轮没有可用提案',whyLine+'。不能据此认定模型建议空仓。'];
      default:return [whyLine,'本轮没有可核对的调仓决定。'];
    }
  }


  function story(a,desk,r,now=Date.now()){
    const {day,before,inWindow}=clock(a?.policy?.mode,now);
    const current=r?.day===day,book=a?.goal?.book||{},limits=budget(a,desk);
    const tell=(title,whyText)=>({title,why:whyText,day,current});
    if(!a?.goal)return tell('尚未启动目标','选择收益目标并确认授权后，模拟账户才会开始检查。');
    if(a.state==='SETTLED')return tell('本轮已结算','已结束模拟交易。查看最终净值与触发时的差额，或在托管管理中设置下一轮。');
    if(a.state==='EXIT_PENDING')return book.settlement?
      tell('策略已结算，等待基准退出','策略资金已经结算。等权对照组合尚未全部退出，本轮不再新增提案。'):
      tell('正在退出，等待平仓',a.auth?.allowMarket?'未成交委托已撤销，待后续可信开盘价确认后分笔模拟平仓。':'行情授权已撤回，仅能用本地已有数据核对平仓。');
    if(a.state==='PAUSED')return tell('托管已暂停','停止新增风险，仍会核对可验证的估值、期限与退出条件。');
    if(current)return tell(...conclusion(r,book));
    if(limits.scheduled===false)return tell('服务定时检查已关闭','账户授权不会启动后台服务。当前仅展示已保存的账本。');
    if(!a.auth?.scheduled||!a.auth?.allowMarket)return tell('账户授权待确认','请在托管管理中核对定时检查和读取行情两项授权。');
    if(desk?.dataMode==='live'&&!limits.enabled)return tell(limits.issue,'请在托管管理中核对当前授权和模型身份。');
    if(limits.total===0&&limits.enabled)return tell('累计模型额度已用尽','无法派发新请求，仍需核对估值和退出条件。');
    if(book.orders?.some(o=>o.status==='PENDING'))return tell('等待委托成交','按决策之后的可信开盘价模拟撮合，尚未成交的委托不计入持仓。');
    if(r?.reason==='MARKET_CLOSED'&&inWindow)return tell('等待今日检查结果','今日还没有轮次记录。上次休市不代表今天休市。');
    if(limits.scheduled===null)return tell('等待核对调度状态','本机未报告实际调度范围，暂时无法确认自动检查是否开启。');
    if(before)return tell('等待今日 18:30 检查','北京时间 18:30 起，服务会先核对交易日和行情，再决定是否选股。');
    return tell('等待今日检查结果',inWindow?'已进入检查时段，账本里还没有今天的记录。':'市场当地日期已切换，等待下个有效时段。');
  }

  // Only the liquidation engine carries a partial fill into another day.
  // Keep the original quantity and decision date; child rows are not new instructions.
  function instructions(orders,fills=[]){
    if(!Array.isArray(orders))return null;
    const parent=new Map(),receipts=new Map();
    for(const o of orders)if(o?.id)parent.set(o.id,o);
    for(const f of fills||[])if(f.orderId&&Number.isFinite(f.qty))
      receipts.set(f.orderId,(receipts.get(f.orderId)||0)+f.qty);
    const groups=new Map();
    for(const row of orders){
      let root=row;
      const seen=new Set();
      while(root?.parentOrderId&&!seen.has(root)){
        seen.add(root);
        const origin=parent.get(root.parentOrderId);
        if(!origin||origin.symbol!==row.symbol||origin.decisionDay!==row.decisionDay)break;
        root=origin;
      }
      if(!groups.has(root))groups.set(root,[]);
      groups.get(root).push(row);
    }
    return Array.from(groups,([root,rows])=>{
      const last=rows.find(o=>o.status==='PENDING')||rows.at(-1);
      const filledQty=rows.reduce((total,o)=>total+(o.filledQty??receipts.get(o.id)??0),0);
      const pendingQty=last.status==='PENDING'?last.qty:0;
      const partial=filledQty>0&&Number.isFinite(root.qty)&&filledQty+1e-8<root.qty;
      const result=partial?(pendingQty>0?'部分成交 · 待成交 '+Number(pendingQty.toFixed(8)):'部分成交 · 余量已结束'):
        rows.length>1&&last.status==='FILLED'?'分笔成交完毕':[last.status,last.reason].filter(Boolean).map(why).join(' · ');
      return {...root,filledQty,pendingQty,result,status:last.status,reason:last.reason};
    });
  }
  const api={states,why,clock,budget,dispatchRules,conclusion,story,instructions};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  if(typeof window!=='undefined')window.DecisionRecord=api;

})();
