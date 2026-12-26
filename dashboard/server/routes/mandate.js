'use strict';
function registerMandateRoutes(app,{desk,interactive,dataMode}){
  const root='/api/v5/mandates';
  app.use(root,interactive);
  const wrap=fn=>async(req,res)=>{
    try{
      if(Object.keys(req.query).length)return res.status(400).json({ok:false,error:{code:'INVALID_ARGUMENT',message:'不支持查询参数。'}});
      if(!desk)return res.status(404).json({ok:false,error:{code:'MANDATE_DISABLED',message:'目标模拟账户功能已关闭。'}});
      res.json({ok:true,data:await fn(req)});
    }catch(e){
      const known=[400,403,404,409,503].includes(e.httpStatus);
      res.status(known?e.httpStatus:500).json({ok:false,error:known?{code:e.code,message:e.message}:
        {code:'MANDATE_UNAVAILABLE',message:'目标模拟账户无法完成操作；请在本地查看轮次记录，不要重复提交。'}});
    }
  };
  const key=req=>req.get('Idempotency-Key');
  app.get(root,(req,res,next)=>!desk&&!Object.keys(req.query).length?res.json({ok:true,data:{tasks:[],dataMode,enabled:false,provider:null}}):next(),
    wrap(()=>({...desk.status(),tasks:desk.list()})));
  app.post(root,wrap(req=>({task:desk.create(req.body,key(req))})));
  app.get(root+'/:id',wrap(req=>({task:desk.task(req.params.id)})));
  app.get(root+'/:id/round/:day',wrap(req=>({round:desk.round(req.params.id,req.params.day)})));
  for(const op of ['start','pause','end'])app.post(root+'/:id/'+op,wrap(req=>({task:desk.change(req.params.id,op,req.body,key(req))})));
  app.post(root+'/:id/run',wrap(async req=>{
    if(!req.body||typeof req.body!=='object'||Array.isArray(req.body)||Object.keys(req.body).length)
      throw Object.assign(Error('运行轮次不接受客户端指定的行情、仓位或交易指令。'),{code:'INVALID_ARGUMENT',httpStatus:400});
    return {task:await desk.run(req.params.id,key(req))};
  }));
}
module.exports={registerMandateRoutes};
