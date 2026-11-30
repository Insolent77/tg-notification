import {localDate, localToIso, shiftLocalDate} from './dates.js';

const dayOffsets={сегодня:0,завтра:1,послезавтра:2};

export function parseRequest(text, zone, now = new Date()) {
  const prefix = /^(?:\/task|(?:поставь|создай|добавь)(?: мне)? задач(?:у|ку)|напомни)\s*[:,]?\s+/iu;
  if (!prefix.test(text)) return null;
  const body = text.replace(prefix, '').trim();
  const schedule = body.match(/^(.+?)\s+(сегодня|завтра|послезавтра|\d{4}-\d{2}-\d{2})\s+(?:в\s+)?(\d{1,2}:\d{2})[.!]?$/iu);
  if (!schedule) {
    const plain = body.match(/^(.+?)\s+без напоминания[.!]?$/iu);
    if (plain) return {title: plain[1]};
    throw new Error('Например: «Поставь задачу купить масло завтра в 18:00». Можно также указать дату ГГГГ-ММ-ДД или написать «без напоминания».');
  }
  const [,title,day,time] = schedule;
  const date = /^\d/.test(day) ? day : shiftLocalDate(localDate(now, zone), dayOffsets[day.toLowerCase()]);
  return {title, dueAt: localToIso(date, time.padStart(5,'0'), zone)};
}

const numbers='ноль один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать'.split(' ');
function spokenNumber(words){
  if(/^\d{1,2}$/.test(words))return Number(words);
  const single=numbers.indexOf(words);
  if(single>=0)return single;
  const [tens,unit,...extra]=words.split(' ');
  const base={двадцать:20,тридцать:30,сорок:40,пятьдесят:50}[tens];
  const tail=unit?numbers.indexOf(unit):0;
  return base && !extra.length && tail>=0 && tail<=9?base+tail:NaN;
}
function spokenClock(value){
  const parts=value.toLowerCase().replace(/^(?:в|во)\s+/u,'').trim().split(/\s+/u);
  const period=['вечера','утра','ночи','дня'].includes(parts.at(-1))?parts.pop():null;
  for(let n=Math.min(2,parts.length);n>=1;n--){
    let hour=spokenNumber(parts.slice(0,n).join(' '));
    const rest=parts.slice(n).join(' ').replace(/^ноль /u,'');
    const minute=rest?spokenNumber(rest):0;
    if(!Number.isInteger(hour)||hour>23||!Number.isInteger(minute)||minute>59)continue;
    if(period && hour<=12)hour=hour%12+(['вечера','дня'].includes(period)?12:0);
    return String(hour).padStart(2,'0')+':'+String(minute).padStart(2,'0');
  }
}

export function parseVoiceTask(transcript,zone,now=new Date()) {
  const text=transcript.trim().replace(/[.!]+$/u,'').replace(/,\s*(?=(?:сегодня|завтра)\s)/giu,' ');
  if (text.endsWith('?')) return null;
  const body=text.replace(/^(?:напомни(?: мне)?|(?:поставь|добавь|создай)(?: мне)? задач(?:у|ку))[\s,:]+/iu,'');
  const date='(сего\\s*дня|завтра|послезавтра|\\d{4}-\\d{2}-\\d{2})';
  const time='(?:в\\s+)?(\\d{1,2})(?:[:.](\\d{2}))?';
  // Normalize "в 8.00 сегодня" to the same order as "сегодня в 8.00".
  const timeThenDay=new RegExp('(^|\\s)(в\\s+\\d{1,2}(?:[:.]\\d{2})?),?\\s+'+date+'(?=$|[,\\s])','iu');
  const ordered=body.replace(timeThenDay,'$1$3 $2');
  const first=ordered.match(new RegExp('^'+date+'\\s+'+time+'[,\\s]+(.+)$','iu'));
  const last=ordered.match(new RegExp('^(.+?)\\s+'+date+'\\s+'+time+'$','iu'));
  if(first || last){
    const [title,day,hour,minute]=first?[first[4],first[1],first[2],first[3]]:last.slice(1);
    const clock=hour.padStart(2,'0')+':'+(minute||'00');
    const task=parseRequest('Напомни '+title+' '+day.replace(/\s+/gu,'')+' в '+clock,zone,now);
    if(Date.parse(task.dueAt)<=now.getTime()){
      throw new Error('Время '+clock+' уже прошло. Повтори задачу с будущей датой и временем.');
    }
    return task;
  }
  if(/\sбез напоминания$/iu.test(body))return parseRequest('Напомни '+body,zone,now);
  // A relative day may appear inside the title: "сходить завтра в гараж, шесть вечера".
  const relative=body.match(/(?:^|[\s,])(сего\s*дня|завтра|послезавтра)(?=$|[\s,])/iu);
  if(relative){
    const words=body.replace(relative[0],' ').trim().split(/[,\s]+/u);
    for(let i=Math.max(1,words.length-6);i<words.length;i++){
      const suffix=words.slice(i).join(' ');
      const digital=suffix.match(/^(?:в )?([01]?\d|2[0-3])[:.]([0-5]\d)$/iu);
      const clock=digital?digital[1].padStart(2,'0')+':'+digital[2]:spokenClock(suffix);
      if(!clock)continue;
      const day=shiftLocalDate(localDate(now,zone),dayOffsets[relative[1].toLowerCase().replace(/\s+/gu,'')]);
      const dueAt=localToIso(day,clock,zone);
      if(Date.parse(dueAt)<=now.getTime())throw new Error('Время '+clock+' уже прошло. Повтори задачу с будущей датой и временем.');
      return {title:words.slice(0,i).join(' '),dueAt};
    }
  }
  const numeric=body.match(/^(.+?)[,\s]+(?:в\s+)?([01]?\d|2[0-3])[:.]([0-5]\d)$/iu);
  const spoken=body.match(/^(.+)[,\s]+((?:в|во)\s+.+)$/iu);
  const clock=numeric?numeric[2].padStart(2,'0')+':'+numeric[3]:spoken && spokenClock(spoken[2]);
  const title=(numeric||spoken)?.[1].replace(/[,\s]+$/u,'');
  if(clock && !/(?:^|\s)(?:сегодня|завтра|послезавтра|понедельник|вторник|среду|четверг|пятницу|субботу|воскресенье)(?:\s|$)/iu.test(title)){
    const today=localDate(now,zone);
    let dueAt=localToIso(today,clock,zone);
    if(Date.parse(dueAt)<=now.getTime())dueAt=localToIso(shiftLocalDate(today,1),clock,zone);
    return {title,dueAt};
  }
  return {title:body};
}

export class VoiceError extends Error {}

export async function transcribe(ctx, config) {
  if (!config.groqApiKey) throw new VoiceError('Распознавание не настроено. Добавь GROQ_API_KEY в Variables сервиса бота на Railway и примени изменения.');
  const voice=ctx.message.voice;
  const maxBytes=8_000_000;
  if (voice.file_size>maxBytes || voice.duration>120) throw new VoiceError('Пришли голосовое до двух минут и до 8 МБ.');
  let blob;
  try {
    const file=await ctx.getFile();
    if(!file.file_path || file.file_size>maxBytes) throw new Error();
    const download=await fetch('https://api.telegram.org/file/bot'+config.botToken+'/'+file.file_path,{signal:AbortSignal.timeout(20000)});
    if(!download.ok) throw new Error();
    blob=await download.blob();
  } catch {throw new VoiceError('Боту не удалось скачать запись из Telegram. Отправь голосовое ещё раз.');}
  if(!blob.size || blob.size>maxBytes) throw new VoiceError('Пришли непустую запись до 8 МБ.');
  const form=new FormData();
  form.set('file',blob.slice(0,blob.size,'audio/ogg'),'message.ogg');
  form.set('model','whisper-large-v3-turbo');
  form.set('language','ru');
  form.set('prompt','Русская речь. Личные задачи и напоминания. Время записывается цифрами, например 18:00 или 19:30.');
  for(let attempt=0;attempt<2;attempt++){
    let response;
    try {
      response=await fetch('https://api.groq.com/openai/v1/audio/transcriptions',{method:'POST',headers:{Authorization:'Bearer '+config.groqApiKey},body:form,signal:AbortSignal.timeout(45000)});
    } catch {throw new VoiceError('Сервис распознавания не ответил. Попробуй ещё раз чуть позже.');}
    const result=await response.json().catch(()=>null);
    if(response.ok){
      const text=result?.text?.trim();
      if(!text)throw new VoiceError('В записи не удалось разобрать речь. Попробуй записать ещё раз.');
      return text;
    }
    if(response.status===401)throw new VoiceError('Groq отклонил ключ распознавания. Проверь GROQ_API_KEY в Railway.');
    if(response.status===403)throw new VoiceError('Groq запретил доступ к распознаванию для этого запроса.');
    const error=result?.error;
    const codes=[error?.code,error?.type];
    if(response.status===429){
      const header=response.headers.get('retry-after');
      const seconds=header===null?null:/^\d+(?:\.\d+)?$/.test(header)?Number(header):Math.max(0,(Date.parse(header)-Date.now())/1000);
      if(!codes.includes('rate_limit_exceeded') && !Number.isFinite(seconds)){
        throw new VoiceError('Groq вернул HTTP 429 без уточнения причины. Попробуй позже или отправь задачу текстом.');
      }
      const delay=Number.isFinite(seconds)?Math.max(1,Math.ceil(seconds)):2;
      if(attempt===0 && delay<=8){
        await new Promise(resolve=>setTimeout(resolve,delay*1000));
        continue;
      }
      throw new VoiceError(Number.isFinite(seconds)?'Лимит запросов Groq. Повтори через '+delay+' сек. или отправь задачу текстом.':'Лимит запросов Groq. Попробуй позже или отправь задачу текстом.');
    }
    throw new VoiceError('Сервис распознавания вернул ошибку HTTP '+response.status+'.');
  }
}
