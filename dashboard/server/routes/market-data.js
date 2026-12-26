'use strict';
const {responseFor} = require('../../lib/market-data-center');

function invalid() { throw Object.assign(new Error('参数无效'),{code:'INVALID_ARGUMENT'}); }
function fields(input, allowed) {
  if (!input || Array.isArray(input) || typeof input !== 'object') invalid();
  for (const [k,v] of Object.entries(input)) if (!allowed.includes(k) || typeof v !== 'string') invalid();
  return input;
}
function registerMarketDataRoutes(app,{center,interactive,dataMode}) {
  const root = '/api/market-data';
  app.use(root,interactive);
  app.get(root + '/status', (_req,res) => res.json({ok:true,data:center?.status() ?? {enabled:false,dataMode}}));
  const handle = fn => async (req,res) => {
    let result;
    try { result = center ? await fn(req) : responseFor('CENTER_DISABLED'); }
    catch (error) { result = responseFor(error?.code); }
    return res.status(result.status).json(result.body);
  };
  const read = data => ({status:200,body:{ok:true,data}});
  app.get(root + '/catalog',handle(req => {
    const q = {...fields(req.query,['mode','q','limit','offset'])};
    for (const k of ['limit','offset']) if (q[k] !== undefined) {
      if (!/^\d{1,9}$/.test(q[k])) invalid();
      q[k] = Number(q[k]);
    }
    return read(center.list(q));
  }));
  app.get(root + '/detail',handle(req => {
    const {mode,symbol} = fields(req.query,['mode','symbol']);
    return read(center.detail(mode,symbol));
  }));
  for (const action of ['verify','sync']) app.post(root + '/' + action,handle(req => {
    const key = req.get('Idempotency-Key') || '';
    if (!/^[\x21-\x7e]{8,128}$/.test(key) || Object.keys(req.query).length) invalid();
    return center.mutate(action,fields(req.body,action === 'verify' ? ['mode','symbol'] : ['mode','symbol','kind']),key);
  }));
}
module.exports = {registerMarketDataRoutes};
