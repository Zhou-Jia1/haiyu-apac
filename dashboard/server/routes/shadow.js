'use strict';
const {MARKETS}=require('../../lib/shadow-desk');
function bad(){throw Object.assign(new Error('请核对市场、日期和操作参数。'),{code:'INVALID_ARGUMENT',httpStatus:400});}
function fields(obj,expected){
  if(!obj||typeof obj!=='object'||Array.isArray(obj)||Object.keys(obj).length!==expected.length||
      expected.some(k=>!Object.hasOwn(obj,k)))bad();
  if(expected.includes('mode')&&!MARKETS.includes(obj.mode))bad();
  if(expected.includes('day')&&(typeof obj.day!=='string'||!/^20\d\d-\d\d-\d\d$/.test(obj.day)||
    !Number.isFinite(Date.parse(obj.day))||new Date(obj.day).toISOString().slice(0,10)!==obj.day))bad();
  if(expected.includes('symbol')&&(typeof obj.symbol!=='string'||!/^[A-Za-z0-9._-]{1,32}$/.test(obj.symbol)))bad();
  return obj;
}
function found(v){if(v!=null)return v;throw Object.assign(new Error('未找到这条冻结的影子盘记录。'),{code:'SHADOW_NOT_FOUND',httpStatus:404});}
function registerShadowRoutes(app,{desk,dataMode,interactive}){
  const base='/api/v5/shadow';
  app.use(base,interactive);
  function route(verb,suffix,keys,fn){
    app[verb](base+suffix,async(req,res)=>{
      try{
        if(!desk&&suffix!=='/status')return res.status(404).json({ok:false,error:{code:'SHADOW_DISABLED',message:'影子盘已关闭。'}});
        if(verb==='post')fields(req.query,[]);
        const obj=fields(verb==='get'?req.query:req.body,keys);
        return res.json({ok:true,data:await fn(obj,req.get('Idempotency-Key'))});
      }catch(e){
        const known=[400,404,409,503].includes(e.httpStatus);
        return res.status(known?e.httpStatus:500).json({ok:false,error:known?{code:e.code,message:e.message}:
          {code:'SHADOW_UNAVAILABLE',message:'影子盘未能完成该操作。未执行模拟或真实订单。'}});
      }
    });
  }
  route('get','/status',[],()=>desk?desk.status():{enabled:false,dataMode,busy:false,schedule:{enabled:false,time:'18:30',timezone:'Asia/Shanghai'}});
  route('get','/reports',['mode'],o=>({reports:desk.list(o.mode)}));
  route('get','/report',['mode','day'],o=>({report:found(desk.report(o.mode,o.day))}));
  route('get','/input',['mode','day','symbol'],o=>({input:found(desk.input(o.mode,o.day,o.symbol))}));
  route('post','/scan',['mode'],async(o,key)=>({report:await desk.scan(o.mode,key)}));
  route('post','/schedule',['enabled'],(o,key)=>({schedule:desk.schedule(o.enabled,key)}));
}
module.exports={registerShadowRoutes};
