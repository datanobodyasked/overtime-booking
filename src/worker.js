// Overtime booking: Cloudflare Worker + D1. Email goes through a small Google Apps Script.
// Secrets: ADMIN_EMAIL, MAIL_URL, MAIL_KEY. Test copies only: RESET_NIGHTLY, PUBLIC_DEMO
const TZ = 'Europe/London';
const DAY = 86400000;

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, role TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1)',
  'CREATE TABLE IF NOT EXISTS avail (user_id TEXT, date TEXT, state TEXT, not_before TEXT, PRIMARY KEY (user_id, date))',
  'CREATE TABLE IF NOT EXISTS shifts (id TEXT PRIMARY KEY, user_id TEXT, start TEXT, hours REAL, status TEXT, finish TEXT, note TEXT, from_ms INTEGER, to_ms INTEGER)',
  'CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user_id TEXT, expires INTEGER)',
  'CREATE TABLE IF NOT EXISTS codes (email TEXT PRIMARY KEY, hash TEXT, expires INTEGER, tries INTEGER, sent INTEGER, day TEXT, count INTEGER)',
  'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)',
  'CREATE TABLE IF NOT EXISTS log (time TEXT, who TEXT, action TEXT)'
];
let ready = false;

class Fail extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

async function prepare(env) {
  if (!ready) { await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s))); ready = true; }
}

export default {
  // Runs every hour; resets at local midnight, only on installations with RESET_NIGHTLY = yes (test copies)
  async scheduled(event, env) {
    if (env.RESET_NIGHTLY !== 'yes' || local(event.scheduledTime).slice(11, 13) !== '00') return;
    await prepare(env);
    const db = env.DB;
    await db.batch(['DELETE FROM shifts', 'DELETE FROM avail', 'DELETE FROM log', "DELETE FROM users WHERE email LIKE '%@example.com'"].map(s => db.prepare(s)));
    await manager.loadDemo({ env, db });
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/api' || request.method !== 'POST') return new Response('Not found', { status: 404 });
    try {
      await prepare(env);
      const { action, args = [] } = await request.json();
      const ctx = { env, db: env.DB, app: url.origin };
      if (Object.hasOwn(open, action)) return Response.json({ result: await open[action](ctx, ...args) });
      ctx.token = (request.headers.get('Authorization') || '').replace('Bearer ', '');
      ctx.me = await auth(ctx);
      const role = Object.hasOwn(anyRole, action) ? anyRole
        : ctx.me.role === 'manager' && Object.hasOwn(manager, action) ? manager
        : ctx.me.role === 'worker' && Object.hasOwn(worker, action) ? worker : null;
      if (!role) throw new Fail('Not allowed.', 403);
      return Response.json({ result: (await role[action](ctx, ...args)) ?? null });
    } catch (e) {
      if (!(e instanceof Fail)) console.error(e);
      return Response.json({ error: e instanceof Fail ? e.message : 'Something went wrong.' }, { status: e.status || 500 });
    }
  }
};

// ---------- helpers ----------
const q = (db, sql, ...p) => db.prepare(sql).bind(...p);
const one = (db, sql, ...p) => q(db, sql, ...p).first();
const all = async (db, sql, ...p) => (await q(db, sql, ...p).all()).results;
const run = async (db, sql, ...p) => (await q(db, sql, ...p).run()).meta.changes;
const uid = () => crypto.randomUUID().slice(0, 12);
const clean = (s, n = 120) => String(s ?? '').trim().slice(0, n);
async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
const FORMAT = new Intl.DateTimeFormat('sv-SE', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
function local(ms) { // "YYYY-MM-DDTHH:MM" in TZ
  return FORMAT.format(new Date(ms)).replace(' ', 'T');
}
function toMs(s) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) throw new Fail('Pick a date and a time.');
  const utc = Date.parse(s + 'Z');
  if (Number.isNaN(utc)) throw new Fail('Bad date.');
  return utc - (Date.parse(local(utc) + 'Z') - utc);
}
const nice = s => s.replace('T', ' ');
const log = (c, action) => run(c.db, 'INSERT INTO log VALUES (?,?,?)', local(Date.now()), c.me.email, action);

// Public demo: anyone can get in without an email, as a shared visitor account
const isDemo = c => c.env.PUBLIC_DEMO === 'yes';
const visitor = c => c.me.email.endsWith('@example.com');
async function send(c, to, subject, text) {
  if (to.endsWith('@example.com')) return true; // demo people never get email
  // On a public demo strangers can press any button, so only the owner ever gets email
  if (isDemo(c) && to !== clean(c.env.ADMIN_EMAIL).toLowerCase()) return true;
  try {
    const r = await fetch(c.env.MAIL_URL, { method: 'POST', body: JSON.stringify({ key: c.env.MAIL_KEY, to, subject, text: text + '\n\n' + c.app }) });
    return (await r.json()).ok === true;
  } catch (e) { console.error('mail', e); return false; }
}
async function tell(c, userId, subject) {
  const u = userId && await one(c.db, 'SELECT * FROM users WHERE id=?', userId);
  if (u && u.active) await send(c, u.email, subject, 'Hi ' + u.name + ',\n\n' + subject);
}

// ---------- login: email + one-time code ----------
const open = {
  async config(c) { return { demo: isDemo(c) }; },
  async demo(c, role) {
    if (!isDemo(c)) throw new Fail('Not allowed.', 403);
    if (!await one(c.db, "SELECT 1 FROM users WHERE id='demo0'")) await manager.loadDemo(c).catch(e => console.error(e));
    const boss = role === 'manager', id = boss ? 'visit-manager' : 'visit-worker';
    const added = await run(c.db, 'INSERT OR IGNORE INTO users VALUES (?,?,?,?,1)', id, boss ? 'Demo Manager' : 'Demo Worker', (boss ? 'manager' : 'worker') + '@example.com', boss ? 'manager' : 'worker');
    await run(c.db, 'UPDATE users SET active=1 WHERE id=?', id);
    if (added && !boss) { // give the demo worker a history and one shift to confirm
      const start = local(Date.now() + DAY).slice(0, 10) + 'T10:00', from = toMs(start);
      await c.db.batch([demoHistory(c, [[id, 3]]), insert(c, { id: uid(), user_id: id, start, hours: 8, status: 'sent', finish: null, note: '', from_ms: from, to_ms: from + 8 * 3600000 })]);
    }
    const token = crypto.randomUUID() + crypto.randomUUID();
    await run(c.db, 'INSERT INTO sessions VALUES (?,?,?)', await sha(token), id, Date.now() + DAY);
    return token;
  },
  async requestCode(c, email) {
    email = clean(email).toLowerCase();
    let user = await one(c.db, 'SELECT * FROM users WHERE email=?', email);
    if (!user && email && email === clean(c.env.ADMIN_EMAIL).toLowerCase()) {
      await run(c.db, 'INSERT INTO users VALUES (?,?,?,?,1)', uid(), 'Manager', email, 'manager');
      user = { active: 1 };
    }
    if (!user || !user.active) return true; // same answer for unknown addresses
    const now = Date.now(), today = local(now).slice(0, 10);
    const old = await one(c.db, 'SELECT * FROM codes WHERE email=?', email);
    const count = old && old.day === today ? old.count : 0;
    if ((old && now - old.sent < 60000) || count >= 10) throw new Fail('Too many codes requested. Try again later.', 429);
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
    await run(c.db, 'INSERT OR REPLACE INTO codes VALUES (?,?,?,0,?,?,?)', email, await sha(email + code), now + 600000, now, today, count + 1);
    if (!await send(c, email, 'Your login code: ' + code, 'Your code is ' + code + '. It is valid for 10 minutes.')) throw new Fail('The email could not be sent.', 502);
    return true;
  },
  async login(c, email, code) {
    email = clean(email).toLowerCase();
    const row = await one(c.db, 'UPDATE codes SET tries=tries+1 WHERE email=? AND tries<5 AND expires>? RETURNING hash', email, Date.now());
    if (!row) throw new Fail('Code expired. Ask for a new one.');
    if (row.hash !== await sha(email + clean(code))) throw new Fail('Wrong code.');
    await run(c.db, 'UPDATE codes SET expires=0 WHERE email=?', email);
    const user = await one(c.db, 'SELECT * FROM users WHERE email=? AND active=1', email);
    if (!user) throw new Fail('Account not active.');
    const token = crypto.randomUUID() + crypto.randomUUID();
    await run(c.db, 'INSERT INTO sessions VALUES (?,?,?)', await sha(token), user.id, Date.now() + 30 * DAY);
    return token;
  }
};
async function auth(c) {
  const u = await one(c.db, 'SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires>? AND u.active=1', await sha(c.token), Date.now());
  if (!u) throw new Fail('LOGIN', 401);
  return u;
}

// ---------- everyone ----------
const anyRole = {
  async logout(c) { await run(c.db, 'DELETE FROM sessions WHERE hash=?', await sha(c.token)); },
  async getData(c) {
    const boss = c.me.role === 'manager', id = c.me.id;
    const shifts = boss ? await all(c.db, 'SELECT * FROM shifts ORDER BY from_ms')
      : await all(c.db, "SELECT * FROM shifts WHERE user_id=? OR status='open' ORDER BY from_ms", id);
    const min = await one(c.db, "SELECT value FROM settings WHERE key='minHours'");
    return {
      today: local(Date.now()).slice(0, 10),
      me: { id, name: c.me.name, role: c.me.role },
      visitor: visitor(c),
      people: boss ? (await all(c.db, 'SELECT id,name,email,role FROM users WHERE active=1 ORDER BY name')).map(u => visitor(c) ? { ...u, email: '' } : u) : [],
      names: boss ? Object.fromEntries((await all(c.db, 'SELECT id,name FROM users')).map(u => [u.id, u.name])) : {},
      availability: boss ? await all(c.db, 'SELECT * FROM avail') : await all(c.db, 'SELECT * FROM avail WHERE user_id=?', id),
      shifts: shifts.map(({ from_ms, to_ms, ...s }) => ({ ...s, worked: s.finish ? Math.round((to_ms - from_ms) / 36000) / 100 : 0 })),
      minHours: min ? Number(min.value) : 0
    };
  }
};

// Two shifts of one person can never overlap. Checked inside the same SQL statement, so no race.
const FREE = "NOT EXISTS (SELECT 1 FROM shifts o WHERE o.user_id=?1 AND o.id<>?2 AND o.status IN ('sent','confirmed','completed') AND o.from_ms<?4 AND o.to_ms>?3)";
async function take(c, id, userId, status) {
  const s = await one(c.db, 'SELECT * FROM shifts WHERE id=?', id);
  if (!s || s.status !== 'open') throw new Fail('Sorry, this shift is no longer open.', 409);
  const done = await run(c.db, `UPDATE shifts SET user_id=?1, status=?5 WHERE id=?2 AND status='open' AND ${FREE}`, userId, id, s.from_ms, s.to_ms, status);
  if (!done) throw new Fail('Already booked on a shift at that time (or this one has just gone).', 409);
  return s;
}

// ---------- worker ----------
const worker = {
  async setAvailability(c, date, state, notBefore) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Fail('Bad date.');
    if (!state) await run(c.db, 'DELETE FROM avail WHERE user_id=? AND date=?', c.me.id, date);
    else await run(c.db, 'INSERT OR REPLACE INTO avail VALUES (?,?,?,?)', c.me.id, date, state === 'no' ? 'no' : 'yes', clean(notBefore, 5));
  },
  async book(c, id) { await take(c, id, c.me.id, 'confirmed'); await log(c, 'booked ' + id); },
  async respond(c, id, accept) {
    const sql = accept ? "UPDATE shifts SET status='confirmed'" : "UPDATE shifts SET status='open', user_id=NULL";
    if (!await run(c.db, sql + " WHERE id=? AND user_id=? AND status='sent'", id, c.me.id)) throw new Fail('This shift has changed. Refresh.', 409);
    await log(c, (accept ? 'confirmed ' : 'declined ') + id);
  },
  /** A worker enters the finish time once. Later changes are for the manager only. */
  async finish(c, id, finish) {
    const s = await one(c.db, "SELECT * FROM shifts WHERE id=? AND user_id=? AND status='confirmed'", id, c.me.id);
    if (!s) throw new Fail('Only a manager can change this shift.', 409);
    const to = toMs(finish), h = (to - s.from_ms) / 3600000;
    if (!(h > 0 && h <= 48)) throw new Fail('Check the finish date and time.');
    await run(c.db, "UPDATE shifts SET finish=?, to_ms=?, status='completed' WHERE id=? AND status='confirmed'", finish, to, id);
    await log(c, 'finished ' + id + ' ' + finish);
  }
};

// ---------- demo history ----------
// About four months of finished shifts, 4-6 a week each, 9-12 hours long. Built inside the database,
// because a free Worker has very little CPU time.
function demoHistory(c, ids) {
  const today = local(Date.now()).slice(0, 10);
  const monday = -((new Date(today + 'T12:00Z').getUTCDay() + 6) % 7);
  const offset = toMs(today + 'T00:00') - Date.parse(today + 'T00:00Z'); // close enough for sample data
  return q(c.db, `
    WITH RECURSIVE weeks(w) AS (SELECT 0 UNION ALL SELECT w+1 FROM weeks WHERE w<16),
    nums(k) AS (SELECT 0 UNION ALL SELECT k+1 FROM nums WHERE k<5),
    people AS (SELECT json_extract(value,'$[0]') AS id, json_extract(value,'$[1]') AS i FROM json_each(?1)),
    days AS (SELECT id, ?3 - w*7 + (i+w+k)%7 AS n, i%5*4+6 AS hour, 540 + (i+w*2+k*3)%7*30 AS mins
             FROM people, weeks, nums WHERE k < 4 + (i*7+w*3)%3),
    t AS (SELECT id, mins, strftime('%Y-%m-%dT%H:%M', ?2, n || ' days', '+' || hour || ' hours') AS start FROM days WHERE n < 0),
    done AS (SELECT id, mins, start, CAST(strftime('%s', start) AS INTEGER)*1000 + ?4 AS from_ms FROM t)
    INSERT INTO shifts SELECT lower(hex(randomblob(6))), id, start, 8, 'completed',
      strftime('%Y-%m-%dT%H:%M', start, '+' || mins || ' minutes'), '', from_ms, from_ms + mins*60000
    FROM done WHERE from_ms + mins*60000 <= ?5`,
    JSON.stringify(ids), today, monday, offset, toMs(today + 'T00:00'));
}

// ---------- manager ----------
function length(hours) {
  const h = Number(hours);
  if (!(h > 0 && h <= 24)) throw new Fail('Length must be between 0 and 24 hours.');
  return h;
}
async function person(c, id) {
  const u = await one(c.db, "SELECT * FROM users WHERE id=? AND active=1 AND role='worker'", id);
  if (!u) throw new Fail('Unknown worker.');
  return u;
}
const insert = (c, s) => q(c.db, 'INSERT INTO shifts VALUES (?,?,?,?,?,?,?,?,?)', s.id, s.user_id, s.start, s.hours, s.status, s.finish, s.note, s.from_ms, s.to_ms);
const manager = {
  async addShift(c, start, hours, note, userId, count) {
    const h = length(hours), from = toMs(start), to = from + h * 3600000;
    note = clean(note);
    if (visitor(c) && (await one(c.db, "SELECT COUNT(*) n FROM shifts WHERE status<>'completed'")).n >= 600) throw new Fail('The demo is full until tonight.');
    if (userId) {
      const u = await person(c, userId), id = uid();
      const done = await run(c.db, `INSERT INTO shifts SELECT ?2,?1,?5,?6,'sent',NULL,?7,?3,?4 WHERE ${FREE}`, u.id, id, from, to, start, h, note);
      if (!done) throw new Fail(u.name + ' already has a shift at that time.', 409);
      await tell(c, u.id, 'New shift: ' + nice(start));
    } else {
      const n = Math.min(Math.max(parseInt(count, 10) || 1, 1), 20);
      await c.db.batch(Array.from({ length: n }, () => insert(c, { id: uid(), user_id: null, start, hours: h, status: 'open', finish: null, note, from_ms: from, to_ms: to })));
    }
    await log(c, 'added ' + start);
  },
  async allocate(c, id, userId) {
    const u = await person(c, userId), s = await take(c, id, u.id, 'sent');
    await tell(c, u.id, 'New shift: ' + nice(s.start));
    await log(c, 'allocated ' + id);
  },
  async unassign(c, id) {
    const s = await one(c.db, "SELECT * FROM shifts WHERE id=? AND status IN ('sent','confirmed')", id);
    if (!s) throw new Fail('Nothing to empty.');
    await run(c.db, "UPDATE shifts SET user_id=NULL, status='open' WHERE id=?", id);
    await tell(c, s.user_id, 'You were removed from the shift: ' + nice(s.start));
    await log(c, 'unassigned ' + id);
  },
  async cancel(c, id) {
    const s = await one(c.db, "SELECT * FROM shifts WHERE id=? AND status IN ('open','sent','confirmed')", id);
    if (!s) throw new Fail('This shift cannot be deleted.');
    await run(c.db, "UPDATE shifts SET status='cancelled' WHERE id=?", id);
    await tell(c, s.user_id, 'Shift cancelled: ' + nice(s.start));
    await log(c, 'deleted ' + id);
  },
  async editShift(c, id, start, hours, finish) {
    const s = await one(c.db, "SELECT * FROM shifts WHERE id=? AND status<>'cancelled'", id);
    if (!s) throw new Fail('Shift not found.');
    const h = length(hours), from = toMs(start);
    let to = from + h * 3600000, status = s.status === 'completed' ? 'confirmed' : s.status;
    if (finish) {
      if (!s.user_id) throw new Fail('Nobody is on this shift.');
      to = toMs(finish); status = 'completed';
      if (!(to > from && to - from <= 48 * 3600000)) throw new Fail('Check the finish date and time.');
    }
    const free = s.user_id ? ` AND ${FREE}` : ' AND ?1 IS NULL';
    const done = await run(c.db, `UPDATE shifts SET start=?5, hours=?6, finish=?7, status=?8, from_ms=?3, to_ms=?4 WHERE id=?2${free}`, s.user_id, id, from, to, start, h, finish || null, status);
    if (!done) throw new Fail('That would overlap another shift.', 409);
    await log(c, `edited ${id}: ${s.start} ${s.finish || ''} > ${start} ${finish || ''}`);
  },
  async addPerson(c, name, email, role) {
    name = clean(name, 60); email = clean(email).toLowerCase(); role = role === 'manager' ? 'manager' : 'worker';
    if (visitor(c)) { // visitors give a name only, so no real address is ever stored or shown
      if (!name) throw new Fail('Enter a name.');
      if ((await one(c.db, 'SELECT COUNT(*) n FROM users')).n >= 100) throw new Fail('The demo is full until tonight.');
      await run(c.db, 'INSERT INTO users VALUES (?,?,?,?,1)', uid(), name, 'v' + uid() + '@example.com', 'worker');
      return name + ' added';
    }
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Fail('Enter a name and a valid email.');
    const old = await one(c.db, 'SELECT * FROM users WHERE email=?', email);
    if (old && old.active) throw new Fail('This email is already on the list.');
    if (old) await run(c.db, 'UPDATE users SET name=?, role=?, active=1 WHERE id=?', name, role, old.id);
    else await run(c.db, 'INSERT INTO users VALUES (?,?,?,?,1)', uid(), name, email, role);
    await log(c, 'added person ' + email);
    const sent = await send(c, email, 'You have been added to overtime booking', `Hi ${name},\n\nOpen the link below, enter this email address (${email}) and you will get a login code.`);
    if (isDemo(c)) return 'Added. This is a public demo, so no email is sent.';
    return sent ? 'Invite sent to ' + email : 'Added, but the invite email could not be sent.';
  },
  async removePerson(c, id) {
    if (id === c.me.id) throw new Fail('You cannot remove yourself.');
    if (visitor(c) && !await one(c.db, "SELECT 1 FROM users WHERE id=? AND role='worker' AND id<>'visit-worker' AND email LIKE '%@example.com'", id)) throw new Fail('This account cannot be removed in the demo.', 403);
    await c.db.batch([
      q(c.db, 'UPDATE users SET active=0 WHERE id=?', id),
      q(c.db, 'DELETE FROM sessions WHERE user_id=?', id),
      q(c.db, "UPDATE shifts SET user_id=NULL, status='open' WHERE user_id=? AND status IN ('sent','confirmed') AND from_ms>?", id, Date.now())
    ]);
    await log(c, 'removed person ' + id);
  },
  async setMinHours(c, h) {
    h = Number(h);
    if (!(h >= 0 && h <= 24)) throw new Fail('Enter hours from 0 to 24.');
    await run(c.db, "INSERT OR REPLACE INTO settings VALUES ('minHours', ?)", String(h));
  },
  async loadDemo(c) {
    if (await one(c.db, "SELECT 1 FROM users WHERE id='demo0'")) throw new Fail('Demo people are already there.');
    const names = ['James Carter', 'Oliver Bennett', 'Harry Walker', 'Emily Hughes', 'Sophie Turner', 'Jack Morgan', 'Chloe Edwards', 'Liam Foster',
      'Piotr Nowak', 'Katarzyna Wiśniewska', 'Marek Zieliński', 'Agnieszka Kowalczyk', 'Andrei Popescu', 'Elena Ionescu', 'Mihai Dumitru',
      'Jonas Kazlauskas', 'Rūta Petrauskaitė', 'Jānis Bērziņš', 'Tomáš Novák', 'Petra Svobodová', 'Gábor Nagy', 'Ivan Dimitrov',
      'Oksana Shevchenko', 'Luka Horvat', 'Martin Kováč'];
    const people = names.map((name, i) => ({ id: 'demo' + i, name }));
    const work = people.map((p, i) => q(c.db, 'INSERT INTO users VALUES (?,?,?,?,1)', p.id, p.name, `demo${i}@example.com`, 'worker'));
    const now = Date.now(), date = n => local(now + n * DAY).slice(0, 10);
    const monday = -((new Date(date(0) + 'T12:00Z').getUTCDay() + 6) % 7);
    const add = (n, time, status, person) => {
      const start = date(n) + 'T' + time, from = toMs(start);
      work.push(insert(c, { id: uid(), user_id: person ? person.id : null, start, hours: 8, status, finish: null, note: '', from_ms: from, to_ms: from + 8 * 3600000 }));
    };
    work.push(demoHistory(c, people.map((p, i) => [p.id, i])));
    for (let n = 0; n < monday + 14; n++) {
      add(n, '06:00', 'confirmed', people[(n + 3) % 25]);
      add(n, '14:00', 'sent', people[(n + 11) % 25]);
      add(n, '22:00', 'open');
      for (let k = 0; k < 5; k++) work.push(q(c.db, 'INSERT OR REPLACE INTO avail VALUES (?,?,?,?)', people[(n * 3 + k * 5) % 25].id, date(n), 'yes', ''));
    }
    await c.db.batch(work);
  },
  async removeDemo(c) {
    if (visitor(c)) throw new Fail('Not available in the demo.', 403);
    const demo = "(SELECT id FROM users WHERE email LIKE '%@example.com')";
    await c.db.batch([
      q(c.db, `DELETE FROM shifts WHERE user_id IN ${demo}`),
      q(c.db, "DELETE FROM shifts WHERE status='open' AND note=''"),
      q(c.db, `DELETE FROM avail WHERE user_id IN ${demo}`),
      q(c.db, "DELETE FROM users WHERE email LIKE '%@example.com'")
    ]);
  }
};
