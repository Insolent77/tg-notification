import {repeatRule,nextOccurrence} from './recurrence.js';
import {createHash,randomBytes} from 'node:crypto';
import {parseVoiceTask} from './intake.js';
import Database from 'better-sqlite3';
import {localDate, localTime, localToIso, shiftLocalDate} from './dates.js';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openStore(path, ownerId, timeZone = 'Europe/Moscow') {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS keyboard_devices (
      owner_id INTEGER NOT NULL, ticket_hash TEXT NOT NULL, device_hash TEXT NOT NULL, confirmed_at INTEGER NOT NULL,
      PRIMARY KEY(owner_id,ticket_hash,device_hash)
    );
    CREATE TABLE IF NOT EXISTS keyboard_logins (
      owner_id INTEGER PRIMARY KEY, ticket_hash TEXT NOT NULL, device_hash TEXT, issued_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recurring_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER NOT NULL,
      title TEXT NOT NULL, category TEXT NOT NULL, priority TEXT NOT NULL,
      next_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS message_tasks (chat INTEGER, message INTEGER, task_id INTEGER NOT NULL, PRIMARY KEY(chat,message));
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Личное',
      due_at TEXT,
      next_notify_at TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','done')),
      created_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS task_due_idx ON tasks(owner_id, status, next_notify_at);
    CREATE TABLE IF NOT EXISTS task_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS daily_messages (
      owner_id INTEGER NOT NULL,
      day TEXT NOT NULL,
      kind TEXT NOT NULL,
      PRIMARY KEY (owner_id,day,kind)
    );
  `);
  const seriesColumns=db.prepare('PRAGMA table_info(recurring_tasks)').all().map(c=>c.name);
  if(!seriesColumns.includes('unit'))db.exec("ALTER TABLE recurring_tasks ADD COLUMN unit TEXT NOT NULL DEFAULT 'week'");
  if(!seriesColumns.includes('interval'))db.exec('ALTER TABLE recurring_tasks ADD COLUMN interval INTEGER NOT NULL DEFAULT 1');
  if(!seriesColumns.includes('anchor_day'))db.exec('ALTER TABLE recurring_tasks ADD COLUMN anchor_day INTEGER NOT NULL DEFAULT 1');
  const columns=db.prepare("PRAGMA table_info(tasks)").all().map(x=>x.name);
  if(!columns.includes('priority')) db.exec("ALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'medium'");
  if(!columns.includes('progress_count')) db.exec("ALTER TABLE tasks ADD COLUMN progress_count INTEGER NOT NULL DEFAULT 0");
  if(!columns.includes('postponed_count')) db.exec("ALTER TABLE tasks ADD COLUMN postponed_count INTEGER NOT NULL DEFAULT 0");
  if(!columns.includes('last_reason')) db.exec("ALTER TABLE tasks ADD COLUMN last_reason TEXT");
  if(!columns.includes('started_at')) db.exec("ALTER TABLE tasks ADD COLUMN started_at TEXT");
  if(!columns.includes('reminder_count')) db.exec("ALTER TABLE tasks ADD COLUMN reminder_count INTEGER NOT NULL DEFAULT 0");
  if(!columns.includes('revision')) db.exec('ALTER TABLE tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
  if(!columns.includes('followup')) db.exec("ALTER TABLE tasks ADD COLUMN followup TEXT NOT NULL DEFAULT 'due'");
  if(!columns.includes('series_id')) db.exec('ALTER TABLE tasks ADD COLUMN series_id INTEGER');
  const now = () => new Date().toISOString();
  const event=(id,action,reason=null)=>db.prepare('INSERT INTO task_events(task_id,action,reason,created_at) VALUES (?,?,?,?)').run(id,action,reason,now());
  const retentionCutoff = () => new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const expired = "SELECT id FROM tasks WHERE status='done' AND completed_at <= ?";
  const removeEvents = db.prepare(`DELETE FROM task_events WHERE task_id IN (${expired})`);
  const removeMessages = db.prepare(`DELETE FROM message_tasks WHERE task_id IN (${expired})`);
  const removeTasks = db.prepare(`DELETE FROM tasks WHERE id IN (${expired})`);
  const purgeCompleted = db.transaction(() => {
    const cutoff = retentionCutoff();
    removeEvents.run(cutoff);
    removeMessages.run(cutoff);
    removeTasks.run(cutoff);
  });
  const getStatement = db.prepare('SELECT * FROM tasks WHERE id = ? AND owner_id = ?');
  const insert = db.prepare("INSERT INTO tasks (owner_id,title,category,due_at,next_notify_at,status,created_at,priority) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)");
  const updateDone = db.prepare("UPDATE tasks SET status='done', next_notify_at=NULL, completed_at=? WHERE id=? AND owner_id=? AND status='active'");
  const updateSchedule = db.prepare("UPDATE tasks SET revision=revision+1,followup='due',due_at=?, next_notify_at=?,reminder_count=0 WHERE id=? AND owner_id=? AND status='active'");
  const selectDue = db.prepare("SELECT * FROM tasks WHERE owner_id=? AND status='active' AND due_at IS NOT NULL AND (? IS NULL OR (due_at>=? AND due_at<?)) AND next_notify_at IS NOT NULL AND next_notify_at<=? AND (?=0 OR (reminder_count=0 AND followup='due')) ORDER BY next_notify_at LIMIT 25");
  const claim = db.prepare("UPDATE tasks SET next_notify_at=? WHERE id=? AND owner_id=? AND status='active' AND next_notify_at=?");
  function scheduleSeries(task,due,rule){
    const anchor=Number(localDate(new Date(due),timeZone).slice(-2));
    const next=nextOccurrence(due,rule,anchor,timeZone);
    if(task.series_id && db.prepare('SELECT 1 FROM recurring_tasks WHERE id=? AND owner_id=?').get(task.series_id,ownerId)){
      db.prepare('UPDATE recurring_tasks SET title=?,unit=?,interval=?,anchor_day=?,next_at=? WHERE id=? AND owner_id=?')
        .run(task.title,rule.unit,rule.interval,anchor,next,task.series_id,ownerId);
    }else{
      const series=db.prepare('INSERT INTO recurring_tasks(owner_id,title,category,priority,next_at,unit,interval,anchor_day) VALUES(?,?,?,?,?,?,?,?)')
        .run(ownerId,task.title,task.category,task.priority,next,rule.unit,rule.interval,anchor);
      db.prepare('UPDATE tasks SET series_id=? WHERE id=?').run(series.lastInsertRowid,task.id);
    }
  }
  const digest = value=>createHash('sha256').update(value).digest('hex');
  // Repair only the two reported, unedited Telegram records from the November 30 rollout.
  // Compare fingerprints so private task titles do not go into the repository.
  const reportedTitles=new Set(["12e0a1383d0604bf13c6276466edb4581cf83981d604b9b4d2dd4e081ac1edbf","d50e86181eefcf7dd00a6ff6ec6209ab725525c46c0b523afd92f1f8b7e91457"]);
  db.transaction(()=>{
    const rows=db.prepare(`SELECT id,title,created_at FROM tasks WHERE owner_id=? AND revision=0 AND status='active'
      AND due_at IS NULL AND created_at>=? AND created_at<? AND id IN (SELECT task_id FROM message_tasks)`)
      .all(ownerId,'2026-11-29T21:00:00.000Z','2026-11-30T21:00:00.000Z');
    for(const row of rows){
      if(!reportedTitles.has(digest(row.title.trim().toLowerCase())))continue;
      const parsed=parseVoiceTask(row.title,timeZone,new Date(row.created_at));
      if(parsed?.dueAt)db.prepare('UPDATE tasks SET title=?,due_at=?,next_notify_at=?,revision=revision+1 WHERE id=? AND owner_id=?')
        .run(parsed.title,parsed.dueAt,parsed.dueAt,row.id,ownerId);
    }
  })();
  const store = {
    confirmKeyboardDevice(ticketHash,deviceHash) {
      if (![ticketHash,deviceHash].every(v=>typeof v==='string' && /^[0-9a-f]{64}$/.test(v))) return false;
      return db.prepare(`INSERT OR REPLACE INTO keyboard_devices(owner_id,ticket_hash,device_hash,confirmed_at)
        SELECT owner_id,ticket_hash,?,? FROM keyboard_logins WHERE owner_id=? AND ticket_hash=?`)
        .run(deviceHash,Date.now(),ownerId,ticketHash).changes===1;
    },
    issueKeyboard() {
      const ticket=randomBytes(32).toString('hex');
      db.prepare('INSERT OR REPLACE INTO keyboard_logins(owner_id,ticket_hash,issued_at) VALUES(?,?,?)')
        .run(ownerId,digest(ticket),Date.now());
      return ticket;
    },
    acceptsKeyboard(ticket,device) {
      if (![ticket,device].every(value=>typeof value==='string' && /^[0-9a-f]{64}$/.test(value))) return false;
      const ticketHash=digest(ticket), deviceHash=digest(device);
      const login=db.prepare('SELECT device_hash,issued_at FROM keyboard_logins WHERE owner_id=? AND ticket_hash=?')
        .get(ownerId,ticketHash);
      if (!login) return false;
      if (db.prepare('SELECT 1 FROM keyboard_devices WHERE owner_id=? AND ticket_hash=? AND device_hash=? AND confirmed_at>?')
        .get(ownerId,ticketHash,deviceHash,Date.now()-90*86400000)) return true;
      if (login.device_hash) return login.device_hash===deviceHash && Date.now()-login.issued_at<90*86400000;
      // Only the first device opening this private keyboard within 15 minutes can bind it.
      return db.prepare('UPDATE keyboard_logins SET device_hash=? WHERE owner_id=? AND ticket_hash=? AND device_hash IS NULL AND issued_at>=?')
        .run(deviceHash,ownerId,ticketHash,Date.now()-15*60000).changes===1;
    },
    advanceRecurring: db.transaction(() => {
      const rows=db.prepare('SELECT * FROM recurring_tasks WHERE owner_id=? AND next_at<=?').all(ownerId,now());
      for(const series of rows) {
        const due=series.next_at;
        const result=insert.run(ownerId,series.title,series.category,due,due,now(),series.priority);
        db.prepare('UPDATE tasks SET series_id=? WHERE id=?').run(series.id,result.lastInsertRowid);
        let next=nextOccurrence(due,series,series.anchor_day,timeZone);
        while(next<=now()) next=nextOccurrence(next,series,series.anchor_day,timeZone);
        db.prepare('UPDATE recurring_tasks SET next_at=? WHERE id=? AND owner_id=?').run(next,series.id,ownerId);
      }
    }),
    edit(id, changes) {
      const task=store.get(id);
      if(!task || task.status!=='active' || task.revision!==changes.revision) return null;
      const title=changes.title===undefined ? task.title : String(changes.title).trim();
      if(!title || title.length>200) throw new Error('Название задачи должно содержать 1–200 символов');
      const due=changes.dueAt===undefined ? task.due_at : changes.dueAt;
      if(changes.dueAt!==undefined && due!==task.due_at && due && (!Number.isFinite(Date.parse(due)) || Date.parse(due)<=Date.now())) throw new Error('Время должно быть в будущем');
      return db.transaction(()=>{
        db.prepare('UPDATE tasks SET title=?,due_at=?,next_notify_at=CASE WHEN ? THEN ? ELSE next_notify_at END,revision=revision+1 WHERE id=? AND owner_id=?').run(title,due,Number(due!==task.due_at),due,id,ownerId);
        const series=task.series_id && db.prepare('SELECT * FROM recurring_tasks WHERE id=? AND owner_id=?').get(task.series_id,ownerId);
        const rule=changes.recurrence===undefined ? series : repeatRule(changes.recurrence);
        if(rule && (due!==task.due_at || changes.recurrence!==undefined)){
          if(!due)throw new Error('Укажите дату для повтора');
          scheduleSeries({...task,title},due,rule);
        }else if(series && changes.recurrence===null){
          db.prepare('DELETE FROM recurring_tasks WHERE owner_id=? AND id=?').run(ownerId,task.series_id);
          db.prepare('UPDATE tasks SET series_id=NULL WHERE owner_id=? AND series_id=?').run(ownerId,task.series_id);
        }else if(series && changes.title!==undefined){
          db.prepare('UPDATE recurring_tasks SET title=? WHERE id=? AND owner_id=?').run(title,task.series_id,ownerId);
        }
        return store.get(id);
      })();
    },
    create({ title, category='Личное', dueAt=null, priority='medium', recurrence=null }) {
      const cleanTitle = String(title || '').trim();
      const cleanCategory = String(category || 'Личное').trim();
      if (!cleanTitle || cleanTitle.length > 200) throw new Error('Название задачи должно содержать 1–200 символов');
      if (!cleanCategory || cleanCategory.length > 40) throw new Error('Категория должна содержать 1–40 символов');
      if (!['high','medium','low'].includes(priority)) throw new Error('Неверный приоритет');
      let iso = null;
      if (dueAt != null && dueAt !== '') {
        if (typeof dueAt !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(dueAt)) throw new Error('Укажите дату ISO 8601 с часовым поясом');
        const timestamp = Date.parse(dueAt);
        if (!Number.isFinite(timestamp)) throw new Error('Неверная дата');
        if (timestamp <= Date.now()) throw new Error('Напоминание должно быть в будущем');
        iso = new Date(timestamp).toISOString();
      }
      const rule=repeatRule(recurrence);
      if(rule && !iso)throw new Error('Укажите дату для повтора');
      return db.transaction(() => {
        const result = insert.run(ownerId, cleanTitle, cleanCategory, iso, iso, now(), priority);
        const id = Number(result.lastInsertRowid);
        if(rule)scheduleSeries(store.get(id),iso,rule);
        return store.get(id);
      })();
    },
    createFromMessage: db.transaction((chat,message,input)=>{
      const existing=db.prepare('SELECT task_id FROM message_tasks WHERE chat=? AND message=?').get(chat,message);
      if(existing)return store.get(existing.task_id);
      const task=store.create(input);
      db.prepare('INSERT INTO message_tasks VALUES (?,?,?)').run(chat,message,task.id);
      return task;
    }),
    get(id) { return getStatement.get(Number(id), ownerId) || null; },
    purgeCompleted,
    list() { return db.prepare("SELECT tasks.*,r.unit AS repeat_unit,r.interval AS repeat_interval FROM tasks LEFT JOIN recurring_tasks r ON tasks.series_id=r.id AND tasks.owner_id=r.owner_id WHERE tasks.owner_id=? AND (status='active' OR completed_at > ?) ORDER BY status ASC, CASE WHEN due_at IS NULL THEN 1 ELSE 0 END, due_at ASC, created_at DESC").all(ownerId,retentionCutoff()); },
    delete(id) {
      return db.transaction(()=>{
        const task=store.get(id);
        if(!task || task.status!=='active') return false;
        if(task.series_id) db.prepare('DELETE FROM recurring_tasks WHERE id=? AND owner_id=?').run(task.series_id,ownerId);
        return db.prepare("DELETE FROM tasks WHERE id=? AND owner_id=? AND status='active'").run(Number(id),ownerId).changes > 0;
      })();
    },
    reopen: db.transaction((id,revision)=>{
      const result=db.prepare("UPDATE tasks SET status='active',completed_at=NULL,next_notify_at=due_at,reminder_count=0,followup='due',revision=revision+1 WHERE owner_id=? AND id=? AND status='done' AND revision=?").run(ownerId,Number(id),revision);
      if(!result.changes)return null;
      event(Number(id),'reopen');
      return store.get(id);
    }),
    done(id) {
      const result = updateDone.run(now(), Number(id), ownerId);
      if(result.changes)event(Number(id),'done');
      return result.changes ? store.get(id) : null;
    },
    snooze(id, minutes) {
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('Неверное время откладывания');
      const nextAt = new Date(Date.now() + minutes * 60000).toISOString();
      return store.reschedule(id,nextAt,'unspecified');
    },
    reschedule(id, dueAt, reason='busy') {
      if (typeof dueAt !== 'string' || !Number.isFinite(Date.parse(dueAt))) throw new Error('Неверная дата');
      const timestamp = Date.parse(dueAt);
      if (timestamp <= Date.now()) throw new Error('Время должно быть в будущем');
      const iso = new Date(timestamp).toISOString();
      const result = updateSchedule.run(iso, iso, Number(id), ownerId);
      if(result.changes){
        db.prepare("UPDATE tasks SET postponed_count=postponed_count+1,last_reason=? WHERE id=? AND owner_id=?").run(reason,Number(id),ownerId);
        event(Number(id),'reschedule',reason);
      }
      return result.changes ? store.get(id) : null;
    },
    unschedule: db.transaction(id=>{
      const changed=db.prepare("UPDATE tasks SET due_at=NULL,next_notify_at=NULL,revision=revision+1,followup='due',reminder_count=0 WHERE id=? AND owner_id=? AND status='active'").run(id,ownerId);
      if(changed.changes)event(id,'unschedule');
      return changed.changes>0;
    }),
    setPriority(id,priority) {
      if(!['high','medium','low'].includes(priority))throw new Error('Неверный приоритет');
      const result=db.prepare("UPDATE tasks SET priority=? WHERE id=? AND owner_id=? AND status='active'").run(priority,Number(id),ownerId);
      if(result.changes)event(Number(id),'priority',priority);
      return result.changes?store.get(id):null;
    },
    planFinish(id, dueAt, revision) {
      if(typeof dueAt!=='string' || !/(Z|[+-]\d\d:\d\d)$/.test(dueAt) || !(Date.parse(dueAt)>Date.now()))throw new Error('Время завершения должно быть в будущем');
      const iso=new Date(dueAt).toISOString();
      const result=db.prepare("UPDATE tasks SET due_at=?,next_notify_at=?,followup='finish',reminder_count=0,revision=revision+1 WHERE owner_id=? AND id=? AND revision=? AND status='active' AND followup IN ('started','progress','finish')").run(iso,iso,ownerId,id,revision);
      return result.changes?store.get(id):null;
    },
    started(id) {
      const next=new Date(Date.now()+20*60000).toISOString();
      const result=db.prepare("UPDATE tasks SET revision=revision+1,followup=CASE WHEN followup='finish' THEN followup ELSE 'started' END,started_at=?,next_notify_at=CASE WHEN followup='finish' THEN next_notify_at WHEN due_at IS NOT NULL THEN ? END,reminder_count=0 WHERE id=? AND owner_id=? AND status='active'").run(now(),next,Number(id),ownerId);
      if(result.changes)event(Number(id),'started');
      return result.changes?store.get(id):null;
    },
    progress(id) {
      const next=new Date(Date.now()+30*60000).toISOString();
      const result=db.prepare("UPDATE tasks SET revision=revision+1,followup=CASE WHEN followup='finish' THEN followup ELSE 'progress' END,progress_count=progress_count+1,next_notify_at=CASE WHEN followup='finish' THEN next_notify_at WHEN due_at IS NOT NULL THEN ? END,reminder_count=0 WHERE id=? AND owner_id=? AND status='active'").run(next,Number(id),ownerId);
      if(result.changes)event(Number(id),'progress');
      return result.changes?store.get(id):null;
    },
    noteBlocker(id,reason) {
      const allowed=['busy','tired','stuck','avoid'];
      if(!allowed.includes(reason))throw new Error('Неверная причина');
      const result=db.prepare("UPDATE tasks SET last_reason=? WHERE id=? AND owner_id=? AND status='active'").run(reason,Number(id),ownerId);
      if(result.changes)event(Number(id),'blocker',reason);
      return result.changes?store.get(id):null;
    },
    dailyClaim(day,kind) {
      const result=db.prepare("INSERT OR IGNORE INTO daily_messages(owner_id,day,kind) VALUES (?,?,?)").run(ownerId,day,kind);
      return result.changes>0;
    },
    dailyUnclaim(day,kind) {
      db.prepare("DELETE FROM daily_messages WHERE owner_id=? AND day=? AND kind=?").run(ownerId,day,kind);
    },
    eventsSince(since) {
      return db.prepare('SELECT e.* FROM task_events e JOIN tasks t ON t.id=e.task_id WHERE t.owner_id=? AND e.created_at>=?').all(ownerId,since);
    },
    recentEvents(limit=100) {
      return db.prepare("SELECT e.*,t.title,t.category FROM task_events e INNER JOIN tasks t ON t.id=e.task_id WHERE t.owner_id=? ORDER BY e.created_at DESC LIMIT ?").all(ownerId,limit);
    },
    markNotified(id,expected) {
      db.prepare("UPDATE tasks SET reminder_count=reminder_count+1 WHERE id=? AND owner_id=? AND status='active' AND next_notify_at=?").run(Number(id),ownerId,expected);
    },
    due(quiet=false,window=null) { return selectDue.all(ownerId,window?.start??null,window?.start??null,window?.end??null,now(),Number(quiet)); },
    claim(id, currentNext, nextTime) { return claim.run(nextTime, Number(id), ownerId, currentNext).changes > 0; },
    restoreClaim(id, expectedNext, previousNext) {
      db.prepare("UPDATE tasks SET next_notify_at=? WHERE id=? AND owner_id=? AND status='active' AND next_notify_at=?").run(previousNext, Number(id), ownerId, expectedNext);
    },
    close() { db.close(); }
  };
  for (const method of ['reschedule','progress','started','done','setPriority','noteBlocker']) store[method]=db.transaction(store[method]);
  return store;
}
