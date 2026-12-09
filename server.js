import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import express from 'express';
import { WebSocketServer } from 'ws';
import { CONFIG } from './js/config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.disable('x-powered-by');
app.use(express.json({ limit: '512kb' }));

// Block direct web access to server/config/migration files
app.use(
  ['/server.js', '/package.json', '/package-lock.json', '/metadata.json', '/supabase', '/quiz-worker', '/_headers', '/_redirects'],
  (_req, res) => {
    res.status(404).sendFile(path.join(__dirname, '404.html'));
  }
);

// ---------------- Live Quiz Backend (in-memory + WebSocket) ----------------
const rooms = new Map();

async function isAdmin(token) {
  if (!token || typeof token !== 'string') return false;
  const url = (process.env.SUPABASE_URL || CONFIG.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_ANON_KEY || CONFIG.SUPABASE_ANON_KEY || '';
  if (!url || !key) return false;
  try {
    const r = await fetch(`${url}/rest/v1/rpc/is_admin`, {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    return r.ok && (await r.json()) === true;
  } catch {
    return false;
  }
}

class QuizRoom {
  constructor(pin, cfg) {
    this.pin = pin;
    this.cfg = cfg;
    this.ph = 'lobby';
    this.i = -1;
    this.t0 = 0;
    this.P = {};
    this.A = {};
    this.prevRanks = {};
    this.timer = null;
    this.clients = new Set();
    this.rl = new Map();
    this.createdAt = Date.now();
  }

  left() {
    const q = this.cfg.qs[this.i];
    if (!q) return 0;
    return Math.max(0, q.d * 1000 - (Date.now() - this.t0));
  }

  pts(ms, d) {
    const sec = (ms / 1000) * (30 / d);
    return this.cfg.tiers === 'cont'
      ? Math.round(100 - 50 * Math.min(1, sec / 30))
      : Math.max(50, 100 - 10 * (Math.ceil(Math.max(sec, 0.001) / 5) - 1));
  }

  rank() {
    return Object.entries(this.P)
      .sort(([, a], [, b]) => b.sc - a.sc || b.c - a.c || a.ms - b.ms)
      .map(([id]) => id);
  }

  stats() {
    const cnt = Array(6).fill(0);
    let c = 0;
    let w = 0;
    for (const [k, a] of Object.entries(this.A)) {
      if (k.startsWith(this.i + ':')) {
        cnt[a.o]++;
        if (a.ok) c++;
        else w++;
      }
    }
    const n = Object.keys(this.P).length;
    return { n, cnt, c, w, u: Math.max(0, n - c - w) };
  }

  view(client) {
    const q = this.cfg.qs[this.i];
    const rev = this.ph === 'res' || this.ph === 'lb' || this.ph === 'end';
    const v = {
      title: this.cfg.title,
      ph: this.ph,
      i: this.i,
      total: this.cfg.qs.length,
      n: Object.keys(this.P).length,
    };
    if (q && this.ph !== 'lobby') {
      v.q = { t: q.t, o: q.o, d: q.d };
      v.left = this.ph === 'q' ? this.left() : 0;
    }
    if (q && rev) {
      v.q.a = q.a;
      v.q.e = q.e;
    }
    if (rev) v.stats = this.stats();

    const rankedIds = rev ? this.rank() : [];
    const names = (ids) =>
      ids.map((id, k) => {
        const prev = this.prevRanks[id];
        const delta = this.i > 0 && prev ? prev - (k + 1) : null;
        return {
          r: k + 1,
          delta,
          name: this.cfg.names || client.role === 'host' ? this.P[id].name : 'Player ' + id,
          sc: this.P[id].sc,
          c: this.P[id].c,
          w: this.P[id].w,
          avg:
            this.P[id].c + this.P[id].w
              ? +(this.P[id].ms / (this.P[id].c + this.P[id].w) / 1000).toFixed(1)
              : 0,
        };
      });

    if (this.ph === 'end' || (client.role === 'host' && (this.ph === 'res' || this.ph === 'lb'))) {
      v.board = names(rankedIds.slice(0, client.role === 'host' ? 25 : 10));
    }

    if (client.role === 'host') {
      v.answered = Object.keys(this.A).filter((k) => k.startsWith(this.i + ':')).length;
      v.pin = true;
      v.namesOn = this.cfg.names;
      if (rev) {
        v.rows = Object.entries(this.P).map(([id, p]) => {
          const x = this.A[this.i + ':' + id];
          return {
            name: p.name,
            mobile: p.m.slice(0, 3) + '•••••' + p.m.slice(-2),
            o: x?.o ?? null,
            ok: x?.ok ?? null,
            ms: x?.ms ?? null,
            pts: x?.pts ?? 0,
          };
        });
      }
      if (this.ph === 'end') {
        const answeredCount = Math.max(1, this.i + 1);
        v.finalRows = rankedIds.map((id, k) => {
          const p = this.P[id];
          const u = Math.max(0, answeredCount - p.c - p.w);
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
    } else if (client.pid && this.P[client.pid]) {
      const p = this.P[client.pid];
      const x = this.A[this.i + ':' + client.pid];
      v.me = {
        name: p.name,
        sc: p.sc,
        c: p.c,
        w: p.w,
        // Students only see their rank after the exam finishes
        rank: this.ph === 'end' ? rankedIds.indexOf(client.pid) + 1 : null,
        answered: !!x,
      };
      if (rev && x) v.me.last = { o: x.o, ok: x.ok, pts: x.pts, ms: x.ms };
    }
    return v;
  }

  sendTo(client, payload) {
    if (client.ws.readyState === 1) {
      try {
        client.ws.send(JSON.stringify(payload));
      } catch {
        /* ignore closed socket */
      }
    }
  }

  pushHosts() {
    for (const client of this.clients) {
      if (client.role === 'host') this.sendTo(client, this.view(client));
    }
  }

  push() {
    for (const client of this.clients) {
      this.sendTo(client, this.view(client));
    }
  }

  begin() {
    clearTimeout(this.timer);
    this.prevRanks = {};
    if (this.i > 0) {
      this.rank().forEach((id, idx) => {
        this.prevRanks[id] = idx + 1;
      });
    }
    this.ph = 'q';
    this.t0 = Date.now();
    const durationMs = this.cfg.qs[this.i].d * 1000;
    this.timer = setTimeout(() => {
      if (this.ph === 'q') {
        this.ph = 'res';
        this.push();
      }
    }, durationMs);
  }

  clearTimer() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  attach(ws, role) {
    const client = { ws, role, pid: null };
    this.clients.add(client);
    this.sendTo(client, this.view(client));

    ws.on('message', (buf, isBinary) => {
      if (isBinary) return;
      const raw = buf.toString('utf8');
      if (raw.length > 1024) return;
      const now = Date.now();
      const last = this.rl.get(ws) || 0;
      if (now - last < 150) return;
      this.rl.set(ws, now);

      let m;
      try {
        m = JSON.parse(raw);
      } catch {
        return;
      }
      if (!m || typeof m !== 'object') return;

      if (client.role === 'host') {
        const qn = this.cfg.qs.length;
        if (m.t === 'start' && this.ph === 'lobby') {
          this.i = 0;
          this.begin();
        } else if (m.t === 'next' && (this.ph === 'res' || this.ph === 'lb') && this.i < qn - 1) {
          this.i++;
          this.begin();
        } else if (m.t === 'results' && (this.ph === 'q' || this.ph === 'locked')) {
          this.ph = 'res';
          this.clearTimer();
        } else if (m.t === 'board' && this.ph === 'res') {
          this.ph = 'lb';
        } else if (m.t === 'end') {
          this.ph = 'end';
          this.clearTimer();
        } else if (m.t === 'names') {
          this.cfg.names = !this.cfg.names;
        } else if (m.t === 'export') {
          return this.sendTo(client, {
            export: Object.entries(this.P).map(([, p]) => ({
              name: p.name,
              mobile: p.m,
              score: p.sc,
              correct: p.c,
              wrong: p.w,
              total_time_s: +(p.ms / 1000).toFixed(1),
            })),
          });
        } else {
          return;
        }
        return this.push();
      }

      if (m.t === 'join') {
        const name = String(m.name || '').trim().slice(0, 40);
        const mob = String(m.mobile || '').trim();
        if (name.length < 2 || !/^01\d{9}$/.test(mob)) {
          return this.sendTo(client, { err: 'bad_input' });
        }
        if (this.ph === 'end') {
          return this.sendTo(client, { err: 'closed' });
        }
        if (this.ph !== 'lobby' && this.cfg.lateJoin === false) {
          return this.sendTo(client, { err: 'closed' });
        }
        if (Object.values(this.P).some((p) => p.m === mob)) {
          return this.sendTo(client, { err: 'duplicate' });
        }
        if (Object.keys(this.P).length >= 300) {
          return this.sendTo(client, { err: 'full' });
        }
        const id = String(Object.keys(this.P).length + 1);
        const tok = crypto.randomUUID();
        this.P[id] = { name, m: mob, tok, sc: 0, c: 0, w: 0, ms: 0 };
        client.pid = id;
        this.sendTo(client, { token: tok, ...this.view(client) });
        return this.pushHosts();
      }

      if (m.t === 'resume') {
        const id = Object.keys(this.P).find((k) => this.P[k].tok === m.token);
        if (!id) return this.sendTo(client, { err: 'bad_token' });
        client.pid = id;
        return this.sendTo(client, this.view(client));
      }

      if (m.t === 'answer' && client.pid && this.ph === 'q') {
        const q = this.cfg.qs[this.i];
        if (!q) return;
        const key = this.i + ':' + client.pid;
        const rawMs = now - this.t0;
        if (
          this.A[key] ||
          rawMs < 0 ||
          rawMs > q.d * 1000 + 500 ||
          !Number.isInteger(m.o) ||
          m.o < 0 ||
          m.o >= q.o.length
        ) {
          return;
        }
        const ms = Math.min(rawMs, q.d * 1000);
        const ok = m.o === q.a;
        const p = this.P[client.pid];
        const pts = ok ? this.pts(ms, q.d) : 0;
        this.A[key] = { o: m.o, ok, ms, pts };
        p.sc += pts;
        if (ok) p.c++;
        else p.w++;
        p.ms += ms;

        this.sendTo(client, this.view(client));
        for (const c of this.clients) {
          if (c.role === 'host') this.sendTo(c, this.view(c));
        }
      }
    });

    const cleanup = () => {
      this.clients.delete(client);
      this.rl.delete(ws);
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }
}

function sanitizeQuizConfig(c) {
  if (!c || typeof c !== 'object') return null;
  const title = String(c.title || '').trim().slice(0, 120);
  if (!title || !Array.isArray(c.qs) || !c.qs.length || c.qs.length > 20) return null;
  const qs = [];
  for (const q of c.qs) {
    if (!q || typeof q !== 'object') return null;
    const t = String(q.t || '').trim().slice(0, 500);
    const o = Array.isArray(q.o)
      ? q.o.slice(0, 6).map((x) => String(x ?? '').trim().slice(0, 200)).filter(Boolean)
      : [];
    const a = Number(q.a);
    if (!t || o.length < 2 || !Number.isInteger(a) || a < 0 || a >= o.length) return null;
    qs.push({
      t,
      o,
      a,
      e: String(q.e || '').trim().slice(0, 500),
      d: Math.min(120, Math.max(5, Number(q.d) || 30)),
    });
  }
  return {
    title,
    names: c.names !== false,
    tiers: c.tiers === 'cont' ? 'cont' : 'tier',
    lateJoin: c.lateJoin !== false,
    qs,
  };
}

// Create a Live Quiz room (admin only)
app.post(['/api/quiz/create', '/api/create'], async (req, res) => {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!(await isAdmin(token))) return res.status(403).json({ error: 'forbidden' });

  const cfg = sanitizeQuizConfig(req.body);
  if (!cfg) return res.status(400).json({ error: 'bad_quiz' });

  for (let n = 0; n < 10; n++) {
    const pin = String(100000 + Math.floor(Math.random() * 900000));
    if (!rooms.has(pin)) {
      rooms.set(pin, new QuizRoom(pin, cfg));
      return res.json({ pin });
    }
  }
  return res.status(500).json({ error: 'pin_busy' });
});

// List active Live Quiz rooms in memory (admin only)
app.get('/api/quiz/rooms', async (req, res) => {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!(await isAdmin(token))) return res.status(403).json({ error: 'forbidden' });

  const list = Array.from(rooms.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((r) => ({
      pin: r.pin,
      title: r.cfg.title,
      ph: r.ph,
      players: Object.keys(r.P).length,
      i: r.i,
      total: r.cfg.qs.length,
      createdAt: r.createdAt,
    }));
  return res.json({ rooms: list });
});

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data) >>> 0;
    const comp = zlib.deflateRawSync(data);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    locals.push(local, comp);
    centrals.push(central);
    offset += local.length + comp.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

const EXPORT_FILES = [
  'admin/quiz.html',
  'quiz/index.html',
  'js/admin/quiz.js',
  'js/quiz/view.js',
  'js/quiz/play.js',
  'css/quiz.css',
  'js/config.js',
  'quiz-worker/src/index.js',
  'quiz-worker/wrangler.toml',
  'server.js',
  'package.json',
];

// Download updated Live Quiz files as ZIP (admin only)
app.get('/api/quiz/export-zip', async (req, res) => {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!(await isAdmin(token))) return res.status(403).json({ error: 'forbidden' });

  const entries = await Promise.all(
    EXPORT_FILES.map(async (rel) => ({
      name: rel,
      data: await fs.readFile(path.join(__dirname, rel)),
    }))
  );
  const zipBuf = buildZip(entries);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="aca-live-quiz-update.zip"');
  return res.send(zipBuf);
});

// Purge stale rooms periodically
setInterval(() => {
  const now = Date.now();
  for (const [pin, r] of rooms.entries()) {
    const age = now - r.createdAt;
    if ((r.clients.size === 0 && age > 6 * 3600 * 1000) || age > 24 * 3600 * 1000) {
      r.clearTimer();
      rooms.delete(pin);
    }
  }
}, 30 * 60 * 1000).unref();

// ---------------- Static Routes & Redirects ----------------
// Redirects from _redirects
app.get('/index', (_req, res) => res.redirect(301, '/'));
app.get('/home', (_req, res) => res.redirect(301, '/'));
app.get('/e-book', (_req, res) => res.redirect(301, '/ebooks'));

// Pretty detail page rewrites from _redirects
app.get('/course/:slug', (_req, res) => {
  res.sendFile(path.join(__dirname, 'course-details.html'));
});
app.get('/ebook/:slug', (_req, res) => {
  res.sendFile(path.join(__dirname, 'ebook-details.html'));
});
app.get('/blog/:slug', (_req, res) => {
  res.sendFile(path.join(__dirname, 'blog-details.html'));
});

// Serve static assets and extensionless HTML pages (e.g. /courses -> courses.html)
app.use(
  express.static(__dirname, {
    extensions: ['html'],
    index: 'index.html',
  })
);

// 404 fallback
app.use((_req, res) => {
  res.status(404).sendFile(path.join(__dirname, '404.html'));
});

// ---------------- HTTP + WebSocket Server ----------------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', async (req, socket, head) => {
  try {
    const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (u.pathname !== '/quiz-ws' && u.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    const pin = u.searchParams.get('pin') || '';
    const role = u.searchParams.get('role') === 'host' ? 'host' : 'player';
    if (!/^\d{6}$/.test(pin)) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    const room = rooms.get(pin);
    if (!room) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (role === 'host' && !(await isAdmin(u.searchParams.get('t')))) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      room.attach(ws, role);
    });
  } catch {
    socket.destroy();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Accounting Career Academy server running on http://0.0.0.0:${PORT}`);
});
