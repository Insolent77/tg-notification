import {localDate, localToIso, shiftLocalDate} from './dates.js';

export function parseRequest(text, zone, now = new Date()) {
  const prefix = /^(?:\/task|(?:поставь|создай|добавь)(?: мне)? задач(?:у|ку)|напомни)\s*[:,]?\s+/iu;
  if (!prefix.test(text)) return null;
  const body = text.replace(prefix, '').trim();
  const schedule = body.match(/^(.+?)\s+(сегодня|завтра|\d{4}-\d{2}-\d{2})\s+(?:в\s+)?(\d{1,2}:\d{2})[.!]?$/iu);
  if (!schedule) {
    const plain = body.match(/^(.+?)\s+без напоминания[.!]?$/iu);
    if (plain) return {title: plain[1]};
    throw new Error('Например: «Поставь задачу купить масло завтра в 18:00». Можно также указать дату ГГГГ-ММ-ДД или написать «без напоминания».');
  }
  const [,title,day,time] = schedule;
  const date = /^\d/.test(day) ? day : shiftLocalDate(localDate(now, zone), Number(day.toLowerCase() === 'завтра'));
  return {title, dueAt: localToIso(date, time.padStart(5,'0'), zone)};
}

export class VoiceError extends Error {}

export async function transcribe(ctx, config) {
  if (!config.openaiApiKey) throw new VoiceError('Распознавание не настроено. Добавь OPENAI_API_KEY в Variables сервиса бота на Railway и примени изменения.');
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
  form.set('model','whisper-1');
  form.set('language','ru');
  for(let attempt=0;attempt<2;attempt++){
    let response;
    try {
      response=await fetch('https://api.openai.com/v1/audio/transcriptions',{method:'POST',headers:{Authorization:'Bearer '+config.openaiApiKey},body:form,signal:AbortSignal.timeout(45000)});
    } catch {throw new VoiceError('Сервис распознавания не ответил. Попробуй ещё раз чуть позже.');}
    const result=await response.json().catch(()=>null);
    if(response.ok){
      const text=result?.text?.trim();
      if(!text)throw new VoiceError('В записи не удалось разобрать речь. Попробуй записать ещё раз.');
      return text;
    }
    if(response.status===401)throw new VoiceError('OpenAI отклонил ключ распознавания. Проверь OPENAI_API_KEY в Railway.');
    if(response.status===403)throw new VoiceError('OpenAI запретил доступ к распознаванию для этого запроса.');
    const error=result?.error;
    const codes=[error?.code,error?.type];
    if(codes.some(code=>['insufficient_quota','billing_hard_limit_reached','billing_not_active'].includes(code)) ||
       (response.status===429 && /exceeded your current quota|billing hard limit|out of credits/i.test(error?.message||''))){
      throw new VoiceError('Для распознавания недоступна квота OpenAI API. Проверь баланс и лимит расходов API-проекта.');
    }
    if(response.status===429){
      const header=response.headers.get('retry-after');
      const seconds=header===null?null:/^\d+(?:\.\d+)?$/.test(header)?Number(header):Math.max(0,(Date.parse(header)-Date.now())/1000);
      if(!codes.includes('rate_limit_exceeded') && !Number.isFinite(seconds)){
        throw new VoiceError('OpenAI вернул HTTP 429 без уточнения причины. Проверь квоту и ограничения модели whisper-1 в API-проекте.');
      }
      const delay=Number.isFinite(seconds)?Math.max(1,Math.ceil(seconds)):2;
      if(attempt===0 && delay<=8){
        await new Promise(resolve=>setTimeout(resolve,delay*1000));
        continue;
      }
      throw new VoiceError(Number.isFinite(seconds)?'Лимит запросов OpenAI. Повтори через '+delay+' сек.':'Лимит запросов OpenAI. Попробуй позже.');
    }
    throw new VoiceError('Сервис распознавания вернул ошибку HTTP '+response.status+'.');
  }
}
