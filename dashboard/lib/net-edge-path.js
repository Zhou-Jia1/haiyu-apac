'use strict';
const {shift}=require('./profit-data');
const {newBook,confirm,decide}=require('./net-edge-book');

function schedule(days,start){
  if(start>=days.length)return null;
  const threshold=shift(days[start],30);
  const end=days.findIndex(d=>d>=threshold);
  return end>=0&&end+2<days.length?{start,end}:null;
}

function runPath({days,bars,symbols,proxy},signals,{offset=0,multiplier=1}={}){
  if(!Number.isInteger(offset)||offset<0||offset>4||![1,2].includes(multiplier))throw Error('INVALID_ARGUMENT');
  const rows=new Map(days.map(d=>[d,{}]));
  for(const symbol of [...symbols,proxy]){
    for(const bar of bars[symbol]??[]){
      const row=rows.get(bar.date);
      if(!row)continue;
      if(row[symbol])throw Error('DUPLICATE_QUOTE');
      row[symbol]=bar;
    }
  }

  const rounds=[];
  let start=120+offset,window;
  while((window=schedule(days,start))){
    const {end}=window,prior=rounds.at(-1)?.groups;
    const groups=Object.fromEntries(['N','B','C','D'].map(name=>[
      name,newBook(name,prior?.[name].final,prior?.[name]),
    ]));
    const books=Object.values(groups);
    const round={start:days[start],end:days[end],groups,complete:false,comparable:false,settledOn:null};
    rounds.push(round);
    for(let i=start;i<days.length;i++){
      const date=days[i-1],day=days[i],signal=signals[i-1];
      if(signal?.date!==date)throw Error('CLOCK_MISMATCH');
      const context={day,date,quotes:rows.get(date),signal,first:i===start,due:(i-start)%5===0,
        expiry:i>=end,symbols,proxy,multiplier};
      for(const b of books)confirm(b,context);
      for(const b of books)decide(b,context);
      if(i>=end&&books.every(b=>b.complete)){
        round.complete=true;
        round.comparable=books.every(b=>b.comparable);
        round.settledOn=day;
        start=i;
        break;
      }
    }
    if(!round.complete)break;
  }
  const unfinished=rounds.at(-1)?.complete===false;
  const tail=unfinished?[]:days.slice(start+(rounds.length?1:0));
  const complete=rounds.length>0&&!unfinished;
  return {offset,multiplier,rounds,tail,tailDays:tail.length,unfinished,complete,
    comparable:complete&&rounds.every(r=>r.comparable)};
}
module.exports={runPath};
