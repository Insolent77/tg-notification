import test from 'node:test';
import assert from 'node:assert/strict';
import {openStore} from '../src/store.js';
import {nextOccurrence} from '../src/recurrence.js';

test('repeat rules keep calendar anchors, skip weekends, and accept custom intervals',()=>{
  const next=(day,unit,interval,anchor)=>nextOccurrence(day+'T09:00:00Z',{unit,interval},anchor,'Europe/Moscow').slice(0,10);
  assert.equal(next('2027-01-31','month',1,31),'2027-02-28');
  assert.equal(next('2027-02-28','month',1,31),'2027-03-31');
  assert.equal(next('2027-02-28','year',1,29),'2028-02-29');
  assert.equal(next('2026-12-04','weekday',1,4),'2026-12-07');
  assert.equal(next('2026-12-04','week',2,4),'2026-12-18');
  assert.equal(next('2026-12-04','day',3,4),'2026-12-07');
});

test('existing tasks can acquire, change and stop an actual recurring schedule',t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-30T08:00Z')});
  const store=openStore(':memory:',1);
  t.after(()=>store.close());
  const dueAt='2026-12-01T09:00:00.000Z';
  const task=store.create({title:'План',dueAt,recurrence:'weekly'});
  const daily=store.edit(task.id,{revision:task.revision,recurrence:{unit:'day',interval:2}});
  assert.equal(store.list()[0].repeat_interval,2);
  store.edit(task.id,{revision:daily.revision,title:'Новый план'});
  t.mock.timers.setTime(Date.parse('2026-12-03T09:00Z'));
  store.advanceRecurring();store.advanceRecurring();
  const copy=store.list().find(row=>row.id!==task.id);
  assert.equal(copy.title,'Новый план');assert.equal(copy.due_at,'2026-12-03T09:00:00.000Z');
  store.edit(copy.id,{revision:copy.revision,recurrence:null});
  t.mock.timers.setTime(Date.parse('2026-12-10T09:00Z'));store.advanceRecurring();
  assert.equal(store.list().length,2);assert.ok(store.list().every(row=>row.series_id===null));
});
