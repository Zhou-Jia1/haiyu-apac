'use strict';
const {ASTRA,isAstraIdentity}=require('./astra-responses');

const flags=['scheduled','allowMarket','allowPaid'];
const identity=['host','protocol','model'];
const fields=[...flags,'dailyLimit','totalLimit','provider'];
const exact=(o,keys)=>!!o&&typeof o==='object'&&!Array.isArray(o)&&
  Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const booleans=o=>flags.every(k=>typeof o[k]==='boolean');
const limited=o=>o.dailyLimit===1&&Number.isInteger(o.totalLimit)&&o.totalLimit>=1&&o.totalLimit<=1000;
const off=o=>o.dailyLimit===0&&o.totalLimit===0&&o.provider===null;
const uncapped=o=>o.quotaMode==='unlimited'&&o.allowPaid===true&&o.dailyLimit===null&&o.totalLimit===null;
const activeGoal=g=>g&&['RUNNING','PAUSED'].includes(g.book.state)?g:null;
const goalIdValid=id=>typeof id==='string'&&/^goal_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
const safeModel=s=>typeof s==='string'&&s.length<=128&&/^[a-z0-9][a-z0-9_.:-]*(?:\/[a-z0-9][a-z0-9_.:-]*)?$/i.test(s)&&!s.includes('..')&&!/(?:^(?:[a-z]:|bearer)|(?:sk-|oc_sk_)[A-Za-z0-9_-]{12,})/i.test(s);
const supportedProvider=p=>isAstraIdentity(p)||
  (p?.host==='opencode.ai'&&safeModel(p.model)&&p.model!==ASTRA.model&&p.protocol==='chat-completions');
const same=(a,b)=>!!a&&!!b&&identity.every(k=>a[k]===b[k]);

function grantMode(auth){
  if(!Number.isSafeInteger(auth?.version)||auth.version<0||!booleans(auth))return 'invalid';
  const legacy=exact(auth,[...fields,'version']);
  if(!auth.allowPaid)return legacy&&off(auth)?'off':'invalid';
  if(auth.version===0||!exact(auth.provider,identity)||!supportedProvider(auth.provider))return 'invalid';
  if(legacy)return limited(auth)?'limited':'invalid';
  if(!exact(auth,[...fields,'version','quotaMode','unlimitedGoalId'])||!uncapped(auth))return 'invalid';
  const id=auth.unlimitedGoalId;
  return id===null||goalIdValid(id)?'unlimited':'invalid';
}

function validOriginal(a,g,provider,readGrant){
  if(!goalIdValid(g.id)||g.id!==a.latest)return false;
  let original=g.authorization,version=a.auth.version;
  // A successor may inherit an exception from a previous goal. Follow its
  // actual owner-scoped grants, requiring strictly older versions at each hop.
  while(['limited','unlimited'].includes(grantMode(original))&&original.version<=version&&
    original.scheduled&&original.allowMarket&&same(original.provider,provider)){
    if(!uncapped(original)||original.unlimitedGoalId===null)return true;
    version=original.version-1;
    original=readGrant(a.id,original.unlimitedGoalId);
  }
  return false;
}

function allowLegacy(a,g,body,readGrant,firstAuthorization){
  const current=a.auth,mode=callPolicy(a,g,readGrant).mode;
  if(mode==='invalid'||!Number.isSafeInteger(current.version+1))return false;
  if(current.version===0){
    return mode==='off'&&!current.scheduled&&!current.allowMarket&&!g&&a.latest===null&&firstAuthorization(a.id);
  }
  // An unversioned older page cannot prove it saw the current settings.
  // Only strict reductions are safe, never a model or quota-mode replacement.
  if(flags.some(k=>body[k]&&!current[k]))return false;
  const reduced=flags.some(k=>current[k]&&!body[k]);
  if(!body.allowPaid)return reduced;
  return mode==='limited'&&same(body.provider,current.provider)&&body.dailyLimit<=current.dailyLimit&&
    body.totalLimit<=current.totalLimit&&(reduced||body.dailyLimit<current.dailyLimit||body.totalLimit<current.totalLimit);
}

// Called inside the command transaction, after checking the idempotency key.
function authorize(a,g,body,{provider,fail,readGrant,firstAuthorization}){
  const upgrade=body?.quotaMode==='unlimited',preserve=body?.quotaMode==='preserve';
  const snapshot=['expectedVersion','expectedGoalId'];
  const guardedOff=body?.allowPaid===false&&snapshot.some(k=>Object.hasOwn(body,k));
  const keys=preserve?[...flags,'provider']:[...fields];
  if(upgrade||preserve)keys.push('quotaMode');
  if(upgrade||preserve||guardedOff)keys.push(...snapshot);
  if(!exact(body,keys)||!booleans(body))fail('INVALID_ARGUMENT');
  if(body.allowPaid){
    if(!exact(body.provider,identity))fail('INVALID_ARGUMENT');
    const current=provider();
    if(!current.configured||!same(current,body.provider))fail('AUTH_CHANGED');
  }
  if(!upgrade&&!preserve){
    if(body.allowPaid?!limited(body):!off(body))fail('INVALID_ARGUMENT');
    if(!guardedOff){
      if(!allowLegacy(a,g,body,readGrant,firstAuthorization))fail('AUTH_CHANGED');
      return {...body,version:a.auth.version+1};
    }
  }else if(!body.allowPaid||(upgrade&&!uncapped(body)))fail('INVALID_ARGUMENT');
  const active=activeGoal(g),goalId=active?.id??null;
  if(!Number.isSafeInteger(body.expectedVersion)||body.expectedVersion<0||!Number.isSafeInteger(body.expectedVersion+1)||
    body.expectedVersion!==a.auth?.version||body.expectedGoalId!==goalId)fail('AUTH_CHANGED');
  if(guardedOff)return {scheduled:body.scheduled,allowMarket:body.allowMarket,allowPaid:false,
    dailyLimit:0,totalLimit:0,provider:null,version:a.auth.version+1};
  if(preserve){
    // Keeping an existing grant is not permission to recreate it. Copy the
    // account ceilings, not the potentially lower effective goal ceiling.
    if(!same(a.auth.provider,body.provider)||callPolicy(a,g,readGrant).mode!=='limited')fail('AUTH_CHANGED');
    return {...a.auth,scheduled:body.scheduled,allowMarket:body.allowMarket,version:a.auth.version+1};
  }
  if(active&&!validOriginal(a,active,body.provider,readGrant))fail('AUTH_CHANGED');
  return {scheduled:body.scheduled,allowMarket:body.allowMarket,allowPaid:true,provider:body.provider,
    quotaMode:'unlimited',dailyLimit:null,totalLimit:null,unlimitedGoalId:goalId,version:a.auth.version+1};
}

function callPolicy(a,g,readGrant){
  const auth=a.auth,mode=grantMode(auth);
  const invalid={mode:'invalid',dailyLimit:null,totalLimit:null};
  if(mode==='invalid')return invalid;
  const policy={mode,dailyLimit:auth.dailyLimit,totalLimit:auth.totalLimit};
  if(mode==='off')return policy;
  const bound=mode==='unlimited'&&auth.unlimitedGoalId!==null;
  const target=bound?g:activeGoal(g);
  if(!target)return bound?invalid:policy;
  if(!validOriginal(a,target,auth.provider,readGrant))return invalid;
  const original=target.authorization;
  if(mode==='limited'){
    if(limited(original))policy.totalLimit=Math.min(auth.totalLimit,original.totalLimit);
    return policy;
  }
  // New goals freeze explicit consent. Only a server-bound exception may
  // supersede a limited snapshot on the goal that was already running.
  if(uncapped(original)&&auth.unlimitedGoalId===original.unlimitedGoalId)return policy;
  return auth.unlimitedGoalId===target.id&&auth.version>original.version?policy:invalid;
}
function brokenPaidGrant(a,g,readGrant){
  if(a.auth.allowPaid!==true)return false;
  // A valid legacy grant for a different provider cannot run this goal,
  // but remains usable for a future goal after the old one has ended.
  if(grantMode(a.auth)==='limited'&&!same(a.auth.provider,g.authorization?.provider))return false;
  return callPolicy(a,g,readGrant).mode==='invalid';
}
module.exports={authorize,callPolicy,brokenPaidGrant,safeModel,same,supportedProvider};
