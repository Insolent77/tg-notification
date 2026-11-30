import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createBot} from '../src/bot.js';
import {openStore} from '../src/store.js';
import {rankTasks,morningBrief,eveningBrief,behavioralHint} from '../src/secretary.js';

test('personal assistant flow persists priorities and reschedules without completing',()=>{
  const dir=mkdtempSync(join(tmpdir(),'tg-notification-'));
  let store;
  try{
    store=openStore(join(dir,'test.sqlite'),123);
    const due=new Date(Date.now()+3600000).toISOString();
    const urgent=store.create({title:'Сдать презентацию',priority:'high',category:'Работа',dueAt:due});
    const minor=store.create({title:'Купить лампочку',priority:'low'});
    assert.equal(rankTasks(store.list())[0].id,urgent.id);
    assert.equal(store.started(urgent.id).status,'active');
    assert.equal(store.progress(urgent.id).progress_count,1);
    assert.equal(store.noteBlocker(urgent.id,'busy').last_reason,'busy');
    const later=new Date(Date.now()+7200000).toISOString();
    const moved=store.reschedule(urgent.id,later,'busy');
    assert.equal(moved.postponed_count,1);
    assert.equal(moved.due_at,later);
    assert.equal(moved.next_notify_at,later);
    assert.ok(store.recentEvents().some(e=>e.action==='reschedule'&&e.reason==='busy'));
    store.reschedule(urgent.id,new Date(Date.now()+10800000).toISOString(),'busy');
    const again=store.reschedule(urgent.id,new Date(Date.now()+14400000).toISOString(),'busy');
    assert.match(behavioralHint(again,store.recentEvents()),/несколько раз/);
    assert.equal(store.done(urgent.id).status,'done');
    assert.equal(store.done(urgent.id),null);
    assert.equal(store.list().length,2);
    assert.equal(store.setPriority(minor.id,'medium').priority,'medium');
    assert.equal(store.dailyClaim('2026-11-22','morning'),true);
    assert.equal(store.dailyClaim('2026-11-22','morning'),false);
    store.dailyUnclaim('2026-11-22','morning');
    assert.equal(store.dailyClaim('2026-11-22','morning'),true);
  }finally{store?.close();rmSync(dir,{recursive:true,force:true});}
});
test('daily messages do not invent tasks',()=>{
  assert.match(morningBrief([],'Europe/Moscow'),/задач.*нет/);
  assert.match(eveningBrief([],'Europe/Moscow'),/выполнено 0/);
});
test('ranked tasks always prioritize high over low without due dates',()=>{
  const ts=[{id:1,status:'active',priority:'low',due_at:null},{id:2,status:'active',priority:'high',due_at:null}];
  assert.deepEqual(rankTasks(ts).map(t=>t.id),[2,1]);
});

test('scheduled evening message is sent only for completed or outstanding tasks',async()=>{
  let tasks=[];
  const store={list:()=>tasks,eventsSince:()=>[]};
  const messages=[];
  const {sendDaily}=createBot({botToken:'1:test',owner:1,timeZone:'Europe/Moscow'},store,{client:{
    fetch:async(url,init)=>{messages.push(JSON.parse(init.body).text);return Response.json({ok:true,result:true});}
  }});
  await sendDaily('evening');
  tasks=[{status:'active',due_at:'2100-01-01T00:00:00Z'},{status:'active',due_at:null}];
  await sendDaily('evening');
  assert.equal(messages.length,0);
  tasks=[{status:'done',completed_at:new Date().toISOString()}];
  await sendDaily('evening');
  tasks=[{id:1,title:'Задача',status:'active',due_at:'2020-01-01T00:00:00Z'}];
  await sendDaily('evening');
  assert.equal(messages.length,2);
  assert.match(messages[0],/выполнено 1, осталось 0/);
  assert.match(messages[1],/выполнено 0, осталось 1/);
});

test('reopening restores the original reminder and also works for unscheduled tasks',()=>{
  const store=openStore(':memory:',123);
  try{
    for(const dueAt of [null,new Date(Date.now()+3600000).toISOString()]){
      const task=store.create({title:'Гараж',dueAt});
      const done=store.done(task.id);
      const reopened=store.reopen(done.id,done.revision);
      assert.equal(reopened.status,'active');
      assert.equal(reopened.completed_at,null);
      assert.equal(reopened.next_notify_at,dueAt);
      assert.equal(store.reopen(done.id,done.revision),null);
      store.done(task.id);
      assert.equal(store.reopen(done.id,done.revision),null);
    }
  }finally{store.close();}
});
