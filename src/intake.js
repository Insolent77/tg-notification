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
  let response;
  try {
    response=await fetch('https://api.openai.com/v1/audio/transcriptions',{method:'POST',headers:{Authorization:'Bearer '+config.openaiApiKey},body:form,signal:AbortSignal.timeout(45000)});
  } catch {throw new VoiceError('Сервис распознавания не ответил. Попробуй ещё раз чуть позже.');}
  const result=await response.json().catch(()=>null);
  if(!response.ok){
    if(response.status===401)throw new VoiceError('OpenAI отклонил ключ распознавания. Проверь OPENAI_API_KEY в Railway.');
    if(result?.error?.code==='insufficient_quota')throw new VoiceError('Исчерпана квота OpenAI API. Проверь баланс и лимиты проекта.');
    if(response.status===403)throw new VoiceError('OpenAI запретил доступ к распознаванию для этого запроса.');
    if(response.status===429)throw new VoiceError('Сервис ограничил частоту запросов. Попробуй чуть позже.');
    throw new VoiceError('Сервис распознавания вернул ошибку HTTP '+response.status+'.');
  }
  const text=result?.text?.trim();
  if(!text)throw new VoiceError('В записи не удалось разобрать речь. Попробуй записать ещё раз.');
  return text;
}
