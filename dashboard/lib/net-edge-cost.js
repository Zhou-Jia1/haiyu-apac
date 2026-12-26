'use strict';
const positive=n=>Number.isFinite(n)&&n>0;
function invalid(){throw Object.assign(new Error('INVALID_ARGUMENT'),{code:'INVALID_ARGUMENT'});}

// Treat each input's shortest decimal representation as exact. Keep the
// coefficient and base-10 exponent separate through price * quantity.
function decimal(value){
  if(Number.isSafeInteger(value))return [BigInt(value),0];
  const [digits,exponent='0']=value.toString().split('e');
  const point=digits.indexOf('.');
  return [BigInt(digits.replace('.','')),Number(exponent)-(point<0?0:digits.length-point-1)];
}
const asNumber=(n,e)=>Number(n+'e'+e);

function feesFor(symbol,n,e,multiplier){
  if(typeof symbol!=='string'||!/^\d{5}$/.test(symbol)||symbol==='00000')invalid();
  const unit=e<0?10n**BigInt(-e):1n;
  if(e>0)n*=10n**BigInt(e);
  // Rates have denominator 10^7; round their exact products to cents,
  // except stamp duty which is rounded up to whole dollars.
  const divisor=unit*100000n,half=divisor/2n,thousand=unit*1000n;
  const levy=rate=>Number((n*rate+half)/divisor)/100;
  return {
    stamp:symbol==='02800'?0:Number((n+thousand-1n)/thousand),
    trading:levy(565n),sfc:levy(270n),afrc:levy(15n),settlement:levy(420n),
    commission:Math.max(3*multiplier,levy(3000n*BigInt(multiplier))),platform:5*multiplier,
  };
}

function charges(symbol,value,multiplier=1){
  if(!positive(value)||![1,2].includes(multiplier))invalid();
  const [n,e]=decimal(value);
  return feesFor(symbol,n,e,multiplier);
}

function execution(symbol,side,quantity,open,multiplier=1){
  if(!['buy','sell'].includes(side)||!positive(quantity)||!positive(open)||![1,2].includes(multiplier))invalid();
  const direction=side==='buy'?1:-1;
  const [p,pe]=decimal(open),[q,qe]=decimal(quantity);
  const slip=BigInt(5*multiplier),adjusted=p*BigInt(10000+direction*5*multiplier);
  const n=adjusted*q,e=pe+qe-4;
  const price=asNumber(adjusted,pe-4),value=asNumber(n,e);
  if(!positive(price)||!positive(value))invalid();
  const fees=feesFor(symbol,n,e,multiplier);
  const fee=Object.values(fees).reduce((sum,x)=>sum+Math.round(x*100),0)/100;
  // Slippage is a reporting amount only: value already includes it.
  const cashFlow=-direction*value-fee;
  if(!Number.isFinite(cashFlow))invalid();
  return {price,value,fees,fee,slippage:asNumber(p*q*slip,e),cashFlow};
}
module.exports={charges,execution};
