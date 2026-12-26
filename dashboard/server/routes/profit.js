'use strict';
const messages={
  INVALID_ARGUMENT:'参数不符合本地实验约定。',NOT_FOUND:'找不到该轮实验。',KEY_CONFLICT:'此操作编号已被其他请求使用。',
  ACCOUNT_REQUIRED:'请选择港元模拟账户。',ACCOUNT_BUSY:'请选择已结算且未在前瞻实验中的模拟账户。',
  CONSENT_REQUIRED:'请重新核对本轮授权、具体模型和预算。',BUSY:'另一轮实验正在处理，请稍后查看。',
  WINDOW_CLOSED:'仅在港股交易日 18:30 后推进，不回填过去的决定。',STOPPED:'该轮已结束或正在停止。',
  PENDING:'前次模型派发尚未核清。',RATE_LIMITED:'公开行情限流，未使用替代价格。',
  SHORT_HISTORY:'历史数据不足以预热。',NO_HISTORY:'没有可核实的历史行情。',NO_NEW_SESSION:'尚无新的已完成日线。',
  CALENDAR_UNAVAILABLE:'港股日历覆盖不足，请调整期限。',STALE_HISTORY:'缺少完整的上个交易日日线。',
  HISTORY_GAP:'行情断档，无法核对未成交订单。',ROSTER_CHANGED:'目录改变，暂停本轮。'
};
function registerProfitRoutes(app,{lab,interactive,dataMode,fusionPolicy}){
  const root='/api/v6/profit';
  app.use(root,interactive);
  const handle=fn=>async(req,res)=>{
    try{
      if(!lab)return res.status(404).json({ok:false,error:{code:'DISABLED',message:'收益验证未启用。'}});
      if(Object.keys(req.query).length||req.method==='POST'&&!req.get('Idempotency-Key'))
        throw {code:'INVALID_ARGUMENT'};
      const data=await fn(req,req.get('Idempotency-Key'));
      return res.json({ok:true,data});
    }catch(e){
      const code=Object.hasOwn(messages,e.code)?e.code:'UNAVAILABLE';
      return res.status(({NOT_FOUND:404,INVALID_ARGUMENT:400,RATE_LIMITED:429,UNAVAILABLE:503})[code]||409)
        .json({ok:false,error:{code,message:messages[code]||'收益验证暂时不可用，请核对记录。'}});
    }
  };
  app.get(root,(req,res,next)=>lab?next():res.json({ok:true,data:{enabled:false,accounts:[],runs:[],dataMode,fusionPolicy}}),
    handle(()=>({...lab.status(),fusionPolicy})));
  app.get(root+'/:id',handle(req=>lab.get(req.params.id)));
  for(const mode of ['history','forward'])app.post(root+'/'+mode,handle((req,k)=>lab.create(mode,req.body,k)));
  app.post(root+'/events',handle((req,k)=>lab.ingest(req.body,k)));
  for(const op of ['advance','stop'])app.post(root+'/:id/'+op,handle((req,k)=>{
    if(!req.body||Array.isArray(req.body)||typeof req.body!=='object'||Object.keys(req.body).length)throw {code:'INVALID_ARGUMENT'};
    return lab[op](req.params.id,k);
  }));
}
module.exports={registerProfitRoutes};
