'use strict';
function registerAutopilotRoutes(app,{desk,interactive,dataMode,fusionPolicy}){
  const root='/api/v5/autopilot', accounts=root+'/accounts';
  app.use(root,interactive);
  const handle=fn=>async(req,res)=>{
    if(Object.keys(req.query).length)return res.status(400).json({ok:false,error:{code:'INVALID_ARGUMENT',message:'不接受查询参数。'}});
    if(!desk)return res.status(404).json({ok:false,error:{code:'AUTOPILOT_DISABLED',message:'全自动模拟账户未启用。'}});
    try {return res.json({ok:true,data:await fn(req)});}
    catch(e){const known=[400,403,404,409,422,429,503].includes(e.httpStatus);
      return res.status(known?e.httpStatus:500).json({ok:false,error:known?{code:e.code,message:e.message}:{code:'AUTOPILOT_UNAVAILABLE',message:'托管服务暂时无法完成操作。'}});}
  };
  const key=req=>req.get('Idempotency-Key');
  app.get(root,(req,res,next)=>!desk&&!Object.keys(req.query).length?
    res.json({ok:true,data:{enabled:false,dataMode,accounts:[],markets:[],provider:null,fusionPolicy}}):next(),
    handle(()=>({...desk.status(),accounts:desk.list(),fusionPolicy})));
  app.get(accounts+'/:id',handle(req=>({account:desk.account(req.params.id)})));
  app.post(accounts,handle(req=>({account:desk.create(req.body,key(req))})));
  for(const op of ['authorize','start','end','pause','resume'])
    app.post(accounts+'/:id/'+op,handle(req=>({account:desk.change(req.params.id,op,req.body,key(req))})));
}
module.exports={registerAutopilotRoutes};
