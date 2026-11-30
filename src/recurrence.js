import {localDate,localTime,localToIso,shiftLocalDate} from './dates.js';

export function repeatRule(value){
  if(value==null)return null;
  if(value==='weekly')return {unit:'week',interval:1};
  const {unit,interval}=value;
  if(!['day','weekday','week','month','year'].includes(unit) || !Number.isSafeInteger(interval) ||
     interval<1 || interval>99 || (unit==='weekday' && interval!==1))throw new Error('Неверный интервал повтора');
  return {unit,interval};
}

export function nextOccurrence(iso,rule,anchorDay,zone){
  const date=new Date(iso),day=localDate(date,zone);
  let next;
  if(rule.unit==='month' || rule.unit==='year'){
    const [y,m]=day.split('-').map(Number);
    const last=new Date(Date.UTC(y,m-1+rule.interval*(rule.unit==='year'?12:1)+1,0));
    last.setUTCDate(Math.min(anchorDay,last.getUTCDate()));
    next=last.toISOString().slice(0,10);
  }else{
    next=shiftLocalDate(day,rule.interval*(rule.unit==='week'?7:1));
    if(rule.unit==='weekday'){
      const weekday=new Date(next+'T12:00Z').getUTCDay();
      if(weekday===6 || weekday===0)next=shiftLocalDate(next,weekday===6?2:1);
    }
  }
  return localToIso(next,localTime(date,zone),zone);
}
