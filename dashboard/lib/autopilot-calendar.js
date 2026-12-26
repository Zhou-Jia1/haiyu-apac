'use strict';
// HKEX securities market circulars CT/075/25 and CT/077/26. A half day
// still has an opening auction; this is a session calendar, not a price feed.
const closed = {
  '2026':new Set('01-01 02-17 02-18 02-19 04-03 04-06 04-07 05-01 05-25 06-19 07-01 10-01 10-19 12-25'.split(' ')),
  '2027':new Set('01-01 02-08 02-09 03-26 03-29 04-05 05-13 06-09 07-01 09-16 10-01 10-08 12-27'.split(' ')),
};
function tradingSession(mode,day) {
  if(mode!=='hk'||typeof day!=='string'||!/^\d{4}-\d\d-\d\d$/.test(day))return null;
  const holidays=closed[day.slice(0,4)], d=new Date(day+'T00:00:00Z');
  if(!holidays||!Number.isFinite(d.getTime())||d.toISOString().slice(0,10)!==day)return null;
  return d.getUTCDay()!==0&&d.getUTCDay()!==6&&!holidays.has(day.slice(5));
}
module.exports={tradingSession};
