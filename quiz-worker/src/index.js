// Live Quiz backend: Worker (routing + admin check) + QuizRoom Durable Object (authoritative timing/scoring).
const J = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', ...h } });

function cors(req, env) {
  const reqOrigin = req.headers.get('origin') || '';
  const allowed = (env.ALLOWED_ORIGIN || '').trim();
  let allowOrigin = allowed;
  if (!allowed || allowed.includes('your-domain.com') || allowed === '*') {
    allowOrigin = /^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin) ? reqOrigin : '*';
  }
  return {
    'access-control-allow-origin': allowOrigin,
    'access-control-allow-headers': 'authorization,content-type',
    vary: 'Origin',
  };
}

async function isAdmin(env, token) {
  if (!token) return false;
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/is_admin`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_ANON_KEY, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: '{}',
  });
  return r.ok && (await r.json()) === true;
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url), h = cors(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { headers: h });
    if (u.pathname === '/api/create' && req.method === 'POST') {
      const token = (req.headers.get('authorization') || '').slice(7);
      if (!(await isAdmin(env, token))) return J({ error: 'forbidden' }, 403, h);
      const cfg = await req.json().catch(() => null);
      if (!cfg?.title || !Array.isArray(cfg.qs) || !cfg.qs.length || cfg.qs.length > 20) return J({ error: 'bad_quiz' }, 400, h);
      for (let n = 0; n < 5; n++) {
        const pin = String(100000 + Math.floor(Math.random() * 900000));
        const r = await env.ROOM.get(env.ROOM.idFromName(pin)).fetch('https://room/init', { method: 'POST', body: JSON.stringify(cfg) });
        if (r.ok) return J({ pin }, 200, h);
      }
      return J({ error: 'pin_busy' }, 500, h);
    }
    if (u.pathname === '/ws' && req.headers.get('upgrade') === 'websocket') {
      const pin = u.searchParams.get('pin') || '', role = u.searchParams.get('role') === 'host' ? 'host' : 'player';
      if (!/^\d{6}$/.test(pin)) return new Response('bad pin', { status: 400 });
      if (role === 'host' && !(await isAdmin(env, u.searchParams.get('t')))) return new Response('forbidden', { status: 403 });
      const o = new URL(req.url); o.pathname = '/ws'; o.search = '?role=' + role;
      return env.ROOM.get(env.ROOM.idFromName(pin)).fetch(new Request(o, req));
    }
    return J({ error: 'not_found' }, 404, h);
  },
};

export class QuizRoom {
  constructor(ctx) { this.ctx = ctx; this.s = null; this.rl = new Map(); }
  async load() { if (!this.s) this.s = (await this.ctx.storage.get('s')) || null; return this.s; }
  save() { return this.ctx.storage.put('s', this.s); }

  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/init') {
      if (await this.load()) return new Response('exists', { status: 409 });
      const c = await req.json();
      this.s = {
        cfg: {
          title: String(c.title).slice(0, 120),
          names: c.names !== false,
          lateJoin: c.lateJoin !== false,
          tiers: c.tiers || 'tier',
          qs: c.qs.slice(0, 20).map((q) => ({
            t: String(q.t).slice(0, 500),
            o: q.o.slice(0, 6).map((x) => String(x).slice(0, 200)),
            a: +q.a,
            e: String(q.e || '').slice(0, 500),
            d: Math.min(120, Math.max(5, +q.d || 30)),
          })),
        },
        ph: 'lobby',
        i: -1,
        t0: 0,
        P: {},
        A: {},
        prevRanks: {},
      };
      await this.save();
      return new Response('ok');
    }
    if (!(await this.load())) return new Response('no such quiz', { status: 404 });
    const [c, sv] = Object.values(new WebSocketPair());
    const role = u.searchParams.get('role') === 'host' ? 'host' : 'player';
    this.ctx.acceptWebSocket(sv, [role]);
    sv.serializeAttachment({ role, pid: null });
    sv.send(JSON.stringify(this.view({ role })));
    return new Response(null, { status: 101, webSocket: c });
  }

  left() { const q = this.s.cfg.qs[this.s.i]; return q ? Math.max(0, q.d * 1000 - (Date.now() - this.s.t0)) : 0; }
  pts(ms, d) {
    const sec = (ms / 1000) * 30 / d;
    return this.s.cfg.tiers === 'cont'
      ? Math.round(100 - 50 * Math.min(1, sec / 30))
      : Math.max(50, 100 - 10 * (Math.ceil(Math.max(sec, 0.001) / 5) - 1));
  }
  rank() { return Object.entries(this.s.P).sort(([, a], [, b]) => b.sc - a.sc || b.c - a.c || a.ms - b.ms).map(([id]) => id); }
  stats() {
    const cnt = Array(6).fill(0); let c = 0, w = 0;
    for (const [k, a] of Object.entries(this.s.A)) if (k.startsWith(this.s.i + ':')) { cnt[a.o]++; a.ok ? c++ : w++; }
    const n = Object.keys(this.s.P).length;
    return { n, cnt, c, w, u: Math.max(0, n - c - w) };
  }
  view(a) {
    const s = this.s, q = s.cfg.qs[s.i], rev = s.ph === 'res' || s.ph === 'lb' || s.ph === 'end';
    const v = { title: s.cfg.title, ph: s.ph, i: s.i, total: s.cfg.qs.length, n: Object.keys(s.P).length };
    if (q && s.ph !== 'lobby') { v.q = { t: q.t, o: q.o, d: q.d }; v.left = s.ph === 'q' ? this.left() : 0; }
    if (q && rev) { v.q.a = q.a; v.q.e = q.e; }
    if (rev) v.stats = this.stats();

    const rankedIds = rev ? this.rank() : [];
    const names = (ids) => ids.map((id, k) => {
      const prev = s.prevRanks?.[id];
      const delta = s.i > 0 && prev ? prev - (k + 1) : null;
      return {
        r: k + 1,
        delta,
        name: s.cfg.names || a.role === 'host' ? s.P[id].name : 'Player ' + id,
        sc: s.P[id].sc,
        c: s.P[id].c,
        w: s.P[id].w,
        avg: s.P[id].c + s.P[id].w ? +(s.P[id].ms / (s.P[id].c + s.P[id].w) / 1000).toFixed(1) : 0,
      };
    });
    if (s.ph === 'end' || (a.role === 'host' && (s.ph === 'res' || s.ph === 'lb'))) {
      v.board = names(rankedIds.slice(0, a.role === 'host' ? 25 : 10));
    }
    if (a.role === 'host') {
      v.answered = Object.keys(s.A).filter((k) => k.startsWith(s.i + ':')).length;
      v.pin = true;
      v.namesOn = s.cfg.names;
      if (rev) {
        v.rows = Object.entries(s.P).map(([id, p]) => {
          const x = s.A[s.i + ':' + id];
          return { name: p.name, mobile: p.m.slice(0, 3) + '•••••' + p.m.slice(-2), o: x?.o ?? null, ok: x?.ok ?? null, ms: x?.ms ?? null, pts: x?.pts ?? 0 };
        });
      }
      if (s.ph === 'end') {
        const answeredCount = Math.max(1, s.i + 1);
        v.finalRows = rankedIds.map((id, k) => {
          const p = s.P[id], u = Math.max(0, answeredCount - p.c - p.w);
          return {
            rank: k + 1,
            name: p.name,
            mobile: p.m,
            score: p.sc,
            correct: p.c,
            wrong: p.w,
            unanswered: u,
            accuracy: Math.round((p.c * 100) / answeredCount),
            totalTimeSec: +(p.ms / 1000).toFixed(1),
          };
        });
      }
    } else if (a.pid && s.P[a.pid]) {
      const p = s.P[a.pid], x = s.A[s.i + ':' + a.pid];
      v.me = {
        name: p.name,
        sc: p.sc,
        c: p.c,
        w: p.w,
        rank: s.ph === 'end' ? rankedIds.indexOf(a.pid) + 1 : null,
        answered: !!x,
      };
      if (rev && x) v.me.last = { o: x.o, ok: x.ok, pts: x.pts, ms: x.ms };
    }
    return v;
  }

  pushHosts() {
    const payload = JSON.stringify(this.view({ role: 'host' }));
    for (const h of this.ctx.getWebSockets('host')) {
      try { h.send(payload); } catch { /* ignore closed */ }
    }
  }

  push() {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() || {};
      try { ws.send(JSON.stringify(this.view(a))); } catch { /* ignore closed */ }
    }
  }

  async webSocketMessage(ws, raw) {
    if (!(await this.load()) || typeof raw !== 'string' || raw.length > 600) return;
    const a = ws.deserializeAttachment() || {}, now = Date.now();
    const last = this.rl.get(ws) || 0;
    if (now - last < 150) return;
    this.rl.set(ws, now);
    let m; try { m = JSON.parse(raw); } catch { return; }
    const s = this.s;

    if (a.role === 'host') {
      const qn = s.cfg.qs.length;
      if (m.t === 'start' && s.ph === 'lobby') { s.i = 0; await this.begin(); }
      else if (m.t === 'next' && (s.ph === 'res' || s.ph === 'lb') && s.i < qn - 1) { s.i++; await this.begin(); }
      else if (m.t === 'results' && (s.ph === 'q' || s.ph === 'locked')) { s.ph = 'res'; await this.ctx.storage.deleteAlarm(); }
      else if (m.t === 'board' && s.ph === 'res') s.ph = 'lb';
      else if (m.t === 'end') { s.ph = 'end'; await this.ctx.storage.deleteAlarm(); }
      else if (m.t === 'names') s.cfg.names = !s.cfg.names;
      else if (m.t === 'export') {
        return ws.send(JSON.stringify({
          export: Object.values(s.P).map((p) => ({
            name: p.name,
            mobile: p.m,
            score: p.sc,
            correct: p.c,
            wrong: p.w,
            total_time_s: +(p.ms / 1000).toFixed(1),
          })),
        }));
      } else return;
      await this.save();
      return this.push();
    }

    if (m.t === 'join') {
      const name = String(m.name || '').trim().slice(0, 40), mob = String(m.mobile || '').trim();
      if (name.length < 2 || !/^01\d{9}$/.test(mob)) return ws.send(JSON.stringify({ err: 'bad_input' }));
      if (s.ph === 'end' || (s.ph !== 'lobby' && s.cfg.lateJoin === false)) return ws.send(JSON.stringify({ err: 'closed' }));
      if (Object.values(s.P).some((p) => p.m === mob)) return ws.send(JSON.stringify({ err: 'duplicate' }));
      if (Object.keys(s.P).length >= 300) return ws.send(JSON.stringify({ err: 'full' }));
      const id = String(Object.keys(s.P).length + 1), tok = crypto.randomUUID();
      s.P[id] = { name, m: mob, tok, sc: 0, c: 0, w: 0, ms: 0 };
      ws.serializeAttachment({ role: 'player', pid: id });
      await this.save();
      ws.send(JSON.stringify({ token: tok, ...this.view({ role: 'player', pid: id }) }));
      return this.pushHosts();
    }

    if (m.t === 'resume') {
      const id = Object.keys(s.P).find((k) => s.P[k].tok === m.token);
      if (!id) return ws.send(JSON.stringify({ err: 'bad_token' }));
      ws.serializeAttachment({ role: 'player', pid: id });
      return ws.send(JSON.stringify(this.view({ role: 'player', pid: id })));
    }

    if (m.t === 'answer' && a.pid && s.ph === 'q') {
      const q = s.cfg.qs[s.i], key = s.i + ':' + a.pid, rawMs = now - s.t0;
      if (!q || s.A[key] || rawMs < 0 || rawMs > q.d * 1000 + 800 || !Number.isInteger(m.o) || m.o < 0 || m.o >= q.o.length) return;
      const ms = Math.min(rawMs, q.d * 1000);
      const ok = m.o === q.a, p = s.P[a.pid], pts = ok ? this.pts(ms, q.d) : 0;
      s.A[key] = { o: m.o, ok, ms, pts };
      p.sc += pts;
      if (ok) p.c++; else p.w++;
      p.ms += ms;
      await this.save();
      ws.send(JSON.stringify(this.view({ role: 'player', pid: a.pid })));
      this.pushHosts();
    }
  }

  async begin() {
    this.s.prevRanks = {};
    if (this.s.i > 0) this.rank().forEach((id, idx) => { this.s.prevRanks[id] = idx + 1; });
    this.s.ph = 'q';
    this.s.t0 = Date.now();
    await this.ctx.storage.setAlarm(this.s.t0 + this.s.cfg.qs[this.s.i].d * 1000);
  }

  async alarm() {
    if (await this.load()) {
      if (this.s.ph === 'q') {
        this.s.ph = 'res';
        await this.save();
        this.push();
      }
    }
  }

  webSocketClose(ws) { this.rl.delete(ws); }
}
