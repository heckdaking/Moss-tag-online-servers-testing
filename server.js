const express = require('express');
const { WebSocketServer } = require('ws');
const app = express();
app.use(express.static('public'));
const server = app.listen(process.env.PORT || 3000);
const wss = new WebSocketServer({ server, maxPayload: 2048 });

// The server owns these: who is in each room, who is "it", NPC spawns and speed limits.
let nextId = 1;
const rooms = { 1: newRoom(), 2: newRoom(), 3: newRoom() };
function newRoom() { return { loose: new Map(), players: new Map(), it: 0, tagAt: 0, npcs: [-3, -1, 1, 3].map(x => ({ id: nextId++, p: [x, 0, -85], f: 0 })) }; }
const send = (ws, msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));
const all = (room, msg, except) => room.players.forEach(p => p !== except && send(p.ws, msg));
const vec = a => Array.isArray(a) && a.length === 3 && a.every(Number.isFinite);
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function setIt(room, id) {
  room.it = id;
  room.tagAt = Date.now();
  all(room, { t: 'it', id, name: room.players.get(id)?.name || '' });
}

function allowed(p, to) {
  const now = Date.now();
  const dt = Math.min(1, (now - p.time) / 1000);
  p.time = now;
  p.budget = Math.min(6, p.budget + 14 * dt);
  if (!p.pos) return true;
  // teleports: between the lab and the map, or back to the lab start
  const jump = (to[0] > 400) !== (p.pos[0] > 400) || Math.hypot(to[0], to[2] + 78) < 3;
  const flat = Math.hypot(to[0] - p.pos[0], to[2] - p.pos[2]);
  if (jump && flat > p.budget && now - p.tpAt > 1500) { p.tpAt = now; return true; }
  if (flat > p.budget || to[1] - p.pos[1] > p.budget) return false;
  p.budget -= flat;
  return true;
}

const WEAPONS = { // damage, seconds between hits, range
  bat: [25, 0.3, 3.5], katana: [40, 0.25, 3.5], hammer: [60, 0.6, 3.5],
  pistol: [20, 0.25, 40], rifle: [15, 0.1, 40], shotgun: [50, 0.7, 16], rocket: [80, 1, 60],
};
const nums = (a, n) => Array.isArray(a) && a.length === n && a.every(Number.isFinite);

// PvP only: a shot has an even chance to knock someone out; only knocked-out players can be killed or pulled apart
function knock(room, o, ms) {
  o.ragUntil = Date.now() + ms;
  all(room, { t: 'down', id: o.id });
  clearTimeout(o.timer);
  o.timer = setTimeout(() => { o.ragUntil = 0; all(room, { t: 'up', id: o.id }); }, ms);
}
function die(room, o, part) {
  clearTimeout(o.timer);
  o.ragUntil = 0;
  o.deadUntil = Date.now() + 2000;
  all(room, { t: 'die', id: o.id, part });
  o.timer = setTimeout(() => all(room, { t: 'up', id: o.id }), 2100);
}
const fit = (p, now) => !(p.ragUntil > now) && !(p.deadUntil > now);

function hit(room, p, d) {
  const w = WEAPONS[d.w], o = room.players.get(d.id), now = Date.now();
  if (!w || !o || o === p || o.god || !p.pvp || !o.pvp || !p.pos || !o.pos) return;
  if (!fit(p, now) || o.deadUntil > now) return;
  if (d.w !== 'rocket' && p.weapon !== d.w) return;
  if ((now - p.hitAt < w[1] * 1000 && !(d.w === 'rocket' && now - p.hitAt < 100)) || dist(p.pos, o.pos) > w[2]) return;
  p.hitAt = now;
  all(room, { t: 'blood', p: [o.pos[0], o.pos[1] + 0.8, o.pos[2]], ko: o.ragUntil > now });
  if (o.ragUntil > now) die(room, o, 'waist');
  else if (d.w === 'rocket') { // set on fire: burns for 6 seconds, then dies
    knock(room, o, 9000);
    all(room, { t: 'burn', id: o.id });
    clearTimeout(o.timer);
    o.timer = setTimeout(() => die(room, o, 'burn'), 6000);
  } else if (Math.random() < 0.5) knock(room, o, 6000);
}

function pull(room, p, d) {
  const o = room.players.get(d.id), now = Date.now();
  if (!o || o === p || o.god || !p.pvp || !o.pvp || !p.pos || !o.pos) return;
  if (!fit(p, now) || !(o.ragUntil > now) || dist(p.pos, o.pos) > 4) return;
  if (d.part === 'armL' || d.part === 'armR') { // survives, but blacks out for 12 seconds
    if (o.blackUntil > now) return;
    o.blackUntil = now + 12000;
    knock(room, o, 12000);
    send(o.ws, { t: 'arm', part: d.part });
  } else if (d.part === 'head' || d.part === 'waist') die(room, o, d.part);
}

// animation, looks and mods: only known fields are passed on
const LIMB_NAMES = ['head', 'armL', 'armR', 'handL', 'handR'];
const MOD_NAMES = ['big', 'tiny', 'head', 'long', 'flat', 'spin', 'tumble', 'rainbow', 'faces', 'god', 'disco', 'bright', 'army'];
function look(a) {
  if (!a || typeof a !== 'object') return undefined;
  const n = v => Number.isFinite(v) ? v : 0;
  const pick = (list, from) => Array.isArray(list) ? from.filter(k => list.includes(k)) : [];
  return { sp: n(a.sp), gr: !!a.gr, cl: !!a.cl, vy: n(a.vy), ph: n(a.ph), e: n(a.e), k: n(a.k), sw: n(a.sw), c: n(a.c),
    cs: pick(a.cs, ['cane', 'cone', 'santa', 'shades', 'handL', 'handR']),
    md: String(a.md || '').slice(0, 10), m: pick(a.m, MOD_NAMES), cut: pick(a.cut, LIMB_NAMES) };
}

function move(room, p, d) {
  if (!vec(d.p)) return;
  p.name = String(d.name || 'Player').slice(0, 14);
  if (!allowed(p, d.p)) return send(p.ws, { t: 'fix', p: p.pos });
  p.pos = d.p;
  const a = look(d.a);
  p.god = !!a?.m.includes('god');
  // hands must be within arm's reach of the body
  const chest = [d.p[0], d.p[1] + 1, d.p[2]];
  p.hands = Array.isArray(d.h) && d.h.length === 2 && d.h.every(h => vec(h) && dist(h, chest) < 2.5) ? d.h : null;
  p.weapon = Object.hasOwn(WEAPONS, d.w) ? d.w : null;
  // head and hand rotations, so others see your real pose
  const full = p.hands && vec(d.hd) && dist(d.hd, chest) < 2 && nums(d.hq, 4) && Array.isArray(d.q) && d.q.length === 2 && d.q.every(q => nums(q, 4));
  all(room, { id: p.id, fg: nums(d.fg, 2) ? d.fg : undefined, p: p.pos, f: +d.f || 0, name: p.name, w: p.weapon, ts: +d.ts || 0, a, ...(full ? { h: p.hands, hd: d.hd, hq: d.hq, q: d.q } : {}) }, p);
  if (!room.it && room.players.size > 1) return setIt(room, p.id);
  if (room.it !== p.id || Date.now() - room.tagAt < 3000) return;
  for (const o of room.players.values()) {
    if (o === p || !o.pos) continue;
    const body = [o.pos[0], o.pos[1] + 0.8, o.pos[2]];
    if (dist(p.pos, o.pos) < 1.2 || p.hands?.some(h => dist(h, body) < 0.7)) return setIt(room, o.id);
  }
}

// one player at a time controls a ragdoll; a held one can't be stolen
function rag(room, p, d) {
  const n = room.npcs.find(n => n.id === d.id), now = Date.now();
  if (!n) return;
  if (n.held && n.owner !== p.id && now - n.at < 500) return;
  const msg = { t: 'rag', id: n.id };
  if (d.gone) { room.npcs = room.npcs.filter(x => x !== n); msg.gone = true; }
  else if (vec(d.stand)) { n.p = msg.stand = d.stand; n.held = false; n.last = null; }
  else if (Array.isArray(d.pts) && d.pts.length === 10 && d.pts.every(vec)) {
    Object.assign(n, { owner: p.id, held: !!d.held, at: now, p: [d.pts[0][0], 0, d.pts[0][2]] });
    msg.pts = d.pts;
    msg.cut = Array.isArray(d.cut) ? d.cut.filter(k => ['head', 'armL', 'armR', 'handL', 'handR'].includes(k)) : [];
    n.last = msg;
  } else return;
  all(room, msg, p);
}

// gore, weapons on the ground, balls and balloons
function event(room, p, d) {
  if (d.t === 'fx' && ['hurt', 'sever', 'ripApart', 'burst3', 'openUp', 'splat'].includes(d.n) && Array.isArray(d.a)) all(room, { t: 'fx', n: d.n, id: d.id, a: d.a.slice(0, 2) }, p);
  if (d.t === 'drop' && Object.hasOwn(WEAPONS, d.k) && vec(d.p) && vec(d.v)) {
    const w = { t: 'drop', wid: String(d.wid).slice(0, 12), k: d.k, p: d.p, v: d.v, spin: +d.spin || 0 };
    room.loose.set(w.wid, w);
    if (room.loose.size > 24) room.loose.delete(room.loose.keys().next().value);
    all(room, w, p);
  }
  if (d.t === 'take') { room.loose.delete(d.wid); all(room, { t: 'take', wid: d.wid }, p); }
  if (d.t === 'loon' && Number.isInteger(d.i) && d.i >= 0 && d.i < 14) all(room, { t: 'loon', i: d.i }, p);
  if (d.t === 'ball' && [0, 1, 2, 3].includes(d.i) && vec(d.p) && vec(d.v)) all(room, { t: 'ball', i: d.i, p: d.p, v: d.v }, p);
  if (d.t === 'shot' && Object.hasOwn(WEAPONS, d.k) && vec(d.p) && (d.k === 'rocket' ? vec(d.v) : vec(d.to))) all(room, { t: 'shot', k: d.k, p: d.p, v: d.v, to: d.to, sid: String(d.sid).slice(0, 30) }, p);
  if (d.t === 'boom' && vec(d.p)) all(room, { t: 'boom', p: d.p, sid: String(d.sid).slice(0, 30) }, p);
  if (d.t === 'army' && Array.isArray(d.c) && d.c.length <= 18 && d.c.every(c => nums(c, 5))) all(room, { t: 'army', id: p.id, c: d.c }, p);
  if (d.t === 'mfx' && ['nuke', 'horn'].includes(d.n) && Date.now() - (p.mfxAt || 0) > 1000) { p.mfxAt = Date.now(); all(room, { t: 'mfx', n: d.n }, p); }
  if (d.t === 'clear') { room.npcs.forEach(n => all(room, { t: 'rag', id: n.id, gone: true }, p)); room.npcs = []; }
}

function npc(room, p, d) {
  if (!vec(d.p) || !p.pos || dist(d.p, p.pos) > 4 || Date.now() - p.npcAt < 1000) return;
  p.npcAt = Date.now();
  const n = { id: nextId++, p: d.p, f: +d.f || 0 };
  room.npcs.push(n);
  if (room.npcs.length > 8) all(room, { t: 'rag', id: room.npcs.shift().id, gone: true });
  all(room, { t: 'npc', ...n });
}

wss.on('connection', (ws, req) => {
  const room = rooms[new URL(req.url, 'http://x').searchParams.get('room')];
  if (!room) return ws.close();
  const p = { ws, id: nextId++, name: 'Player', pos: null, budget: 6, time: Date.now(), tpAt: 0, npcAt: 0, hp: 100, hitAt: 0, weapon: null };
  room.players.set(p.id, p);
  send(ws, { t: 'hi', id: p.id, now: Date.now() });
  room.loose.forEach(w => send(ws, w));
  room.npcs.forEach(n => {
    send(ws, { t: 'npc', id: n.id, p: n.p, f: n.f });
    if (n.last) send(ws, n.last); // late joiners see bodies and missing limbs too
  });
  send(ws, { t: 'it', id: room.it, name: room.players.get(room.it)?.name || '' });
  ws.on('error', () => {});
  ws.on('message', data => {
    try {
      const d = JSON.parse(data);
      if (d.t === 'npc') npc(room, p, d);
      else if (d.t === 'hit') hit(room, p, d);
      else if (d.t === 'rag') rag(room, p, d);
      else if (d.t === 'pvp') p.pvp = !!d.on;
      else if (d.t === 'pull') pull(room, p, d);
      else if (d.t) event(room, p, d);
      else move(room, p, d);
    } catch {}
  });
  ws.on('close', () => {
    clearTimeout(p.timer);
    room.players.delete(p.id);
    all(room, { id: p.id, bye: true });
    if (room.it === p.id) setIt(room, room.players.size > 1 ? room.players.keys().next().value : 0);
  });
});
