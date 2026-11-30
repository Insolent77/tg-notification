import test from 'node:test';
import assert from 'node:assert/strict';
import {interpretVoiceTask} from '../src/voice-task.js';
import {parseVoiceTask} from '../src/intake.js';

test('Groq interprets a conversational reminder, with local fallback and opt-out',async t=>{
  const config={groqApiKey:'test',timeZone:'Europe/Moscow'};
  const now=new Date('2026-11-30T13:00:00Z');
  const text='Сходить завтра в гараж, часов в шесть вечера';
  const local=parseVoiceTask(text,config.timeZone,now);
  const fetchMock=t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(JSON.parse(options.body).model,'openai/gpt-oss-120b');
    return Response.json({choices:[{message:{content:JSON.stringify({
      title:'Сходить в гараж',day:'2026-12-01',time:'18:00',time_quote:'часов в шесть вечера'
    })}}]});
  });
  assert.deepEqual(await interpretVoiceTask(text,config,now),{title:'Сходить в гараж',dueAt:'2026-12-01T15:00:00.000Z'});
  fetchMock.mock.mockImplementation(async()=>new Response(null,{status:429}));
  assert.deepEqual(await interpretVoiceTask(text,config,now),local);
  assert.deepEqual(await interpretVoiceTask(text,{...config,voiceAiParser:false},now),local);
  assert.equal(fetchMock.mock.callCount(),2);
});
