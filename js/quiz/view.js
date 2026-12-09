// Shared live-quiz rendering + WebSocket / Supabase Realtime helper (no inline scripts: site CSP).
import { CONFIG, IS_CONFIGURED } from '../config.js';
import { getClient } from '../supabase.js';

export const L = 'ABCDEF';
export const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const hasExternalWorker = () => Boolean(CONFIG.QUIZ_API && !CONFIG.QUIZ_API.includes('YOUR-NAME'));
export const quizBase = () => (hasExternalWorker() ? CONFIG.QUIZ_API.replace(/\/$/, '') : location.origin);
export const quizCreateUrl = () => (hasExternalWorker() ? quizBase() + '/api/create' : quizBase() + '/api/quiz/create');
export const quizRoomsUrl = () => quizBase() + '/api/quiz/rooms';

// Create a quiz room: uses external Worker, built-in Node server, or auto-falls back to Supabase Realtime (Cloudflare Pages).
export async function createQuizRoom(payload, token) {
  const r = await fetch(quizCreateUrl(), {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  }).catch(() => null);

  const txt = r ? await r.text().catch(() => '') : '';
  let j = {};
  try { j = JSON.parse(txt); } catch { /* ignore */ }
  if (r && r.ok && j?.pin) {
    return { pin: j.pin, mode: 'ws' };
  }
  if (r && r.status === 403) {
    throw new Error('Admin authorization failed. Please re-login.');
  }
  // If running on static hosting (Cloudflare Pages 404/405/HTML fallback) without a Worker, host directly over Supabase Realtime
  if (!hasExternalWorker() && IS_CONFIGURED && (!r || r.status === 404 || r.status === 405 || r.status === 501 || !j?.error)) {
    const pin = String(100000 + Math.floor(Math.random() * 900000));
    return { pin, mode: 'rt' };
  }
  throw new Error(j.error || `Server error (${r ? r.status : 'network'})`);
}

// ---------------- Supabase Realtime Room Engine (works on Cloudflare Pages / static hosts) ----------------
function rtPts(s, ms, d) {
  const sec = (ms / 1000) * (30 / d);
  return s.cfg.tiers === 'cont'
    ? Math.round(100 - 50 * Math.min(1, sec / 30))
    : Math.max(50, 100 - 10 * (Math.ceil(Math.max(sec, 0.001) / 5) - 1));
}

function rtRank(s) {
  return Object.entries(s.P)
    .sort(([, a], [, b]) => b.sc - a.sc || b.c - a.c || a.ms - b.ms)
    .map(([id]) => id);
}

function rtStats(s) {
  const cnt = Array(6).fill(0);
  let c = 0;
  let w = 0;
  for (const [k, a] of Object.entries(s.A)) {
    if (k.startsWith(s.i + ':')) {
      cnt[a.o]++;
      if (a.ok) c++;
      else w++;
    }
  }
  const n = Object.keys(s.P).length;
  return { n, cnt, c, w, u: Math.max(0, n - c - w) };
}

function rtPublicView(s, forHost = false) {
  const q = s.cfg.qs[s.i];
  const rev = s.ph === 'res' || s.ph === 'lb' || s.ph === 'end';
  const v = {
    title: s.cfg.title,
    ph: s.ph,
    i: s.i,
    total: s.cfg.qs.length,
    n: Object.keys(s.P).length,
  };
  if (q && s.ph !== 'lobby') {
    v.q = { t: q.t, o: q.o, d: q.d };
    v.left = s.ph === 'q' ? Math.max(0, q.d * 1000 - (Date.now() - s.t0)) : 0;
  }
  if (q && rev) {
    v.q.a = q.a;
    v.q.e = q.e;
  }
  if (rev) v.stats = rtStats(s);
  if (s.ph === 'lb' || s.ph === 'end') {
    v.board = rtRank(s).slice(0, 10).map((id, k) => ({
      r: k + 1,
      name: s.cfg.names || forHost ? s.P[id].name : 'Player ' + id,
      sc: s.P[id].sc,
      c: s.P[id].c,
      w: s.P[id].w,
      avg: s.P[id].c + s.P[id].w ? +(s.P[id].ms / (s.P[id].c + s.P[id].w) / 1000).toFixed(1) : 0,
    }));
  }
  if (forHost) {
    v.answered = Object.keys(s.A).filter((k) => k.startsWith(s.i + ':')).length;
    v.pin = true;
    v.namesOn = s.cfg.names;
    if (rev) {
      v.rows = Object.entries(s.P).map(([id, p]) => {
        const x = s.A[s.i + ':' + id];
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
  }
  return v;
}

function rtPlayerMe(s, pid) {
  const p = s.P[pid];
  if (!p) return null;
  const rev = s.ph === 'res' || s.ph === 'lb' || s.ph === 'end';
  const x = s.A[s.i + ':' + pid];
  const me = {
    name: p.name,
    sc: p.sc,
    c: p.c,
    w: p.w,
    rank: rtRank(s).indexOf(pid) + 1,
    answered: !!x,
  };
  if (rev && x) me.last = { o: x.o, ok: x.ok, pts: x.pts, ms: x.ms };
  return me;
}

function connectRealtimeHost(pin, cfg, onMsg) {
  let ch = null;
  let sb = null;
  let dead = false;
  const s = { cfg, ph: 'lobby', i: -1, t0: 0, P: {}, A: {}, timer: null };

  const pushAll = () => {
    const pub = rtPublicView(s, false);
    const meByCid = {};
    for (const [id, p] of Object.entries(s.P)) {
      if (p.cid) meByCid[p.cid] = rtPlayerMe(s, id);
    }
    ch?.send({ type: 'broadcast', event: 'state', payload: { ...pub, meByCid } });
    onMsg(rtPublicView(s, true));
  };

  const begin = () => {
    clearTimeout(s.timer);
    s.ph = 'q';
    s.t0 = Date.now();
    s.timer = setTimeout(() => {
      if (s.ph === 'q') {
        s.ph = 'locked';
        pushAll();
      }
    }, s.cfg.qs[s.i].d * 1000);
  };

  (async () => {
    try {
      sb = await getClient('admin');
      if (dead) return;
      ch = sb.channel('aca-quiz-' + pin, { config: { broadcast: { self: false } } });
      ch.on('broadcast', { event: 'p_msg' }, ({ payload }) => {
        if (!payload || !payload.cid || !payload.msg) return;
        const { cid, msg: m } = payload;
        if (m.t === 'ping') {
          ch.send({ type: 'broadcast', event: 'p_pong_' + cid, payload: { ok: true } });
          return;
        }
        if (m.t === 'join') {
          const name = String(m.name || '').trim().slice(0, 40);
          const mob = String(m.mobile || '').trim();
          if (name.length < 2 || !/^01\d{9}$/.test(mob)) {
            return ch.send({ type: 'broadcast', event: 'p_err_' + cid, payload: { err: 'bad_input' } });
          }
          if (s.ph === 'end' || (s.ph !== 'lobby' && s.cfg.lateJoin === false)) {
            return ch.send({ type: 'broadcast', event: 'p_err_' + cid, payload: { err: 'closed' } });
          }
          if (Object.values(s.P).some((p) => p.m === mob)) {
            return ch.send({ type: 'broadcast', event: 'p_err_' + cid, payload: { err: 'duplicate' } });
          }
          if (Object.keys(s.P).length >= 300) {
            return ch.send({ type: 'broadcast', event: 'p_err_' + cid, payload: { err: 'full' } });
          }
          const id = String(Object.keys(s.P).length + 1);
          const tok = crypto.randomUUID();
          s.P[id] = { name, m: mob, tok, cid, sc: 0, c: 0, w: 0, ms: 0 };
          ch.send({ type: 'broadcast', event: 'p_tok_' + cid, payload: { token: tok } });
          return pushAll();
        }
        if (m.t === 'resume') {
          const id = Object.keys(s.P).find((k) => s.P[k].tok === m.token);
          if (!id) return ch.send({ type: 'broadcast', event: 'p_err_' + cid, payload: { err: 'bad_token' } });
          s.P[id].cid = cid;
          ch.send({ type: 'broadcast', event: 'p_state_' + cid, payload: { ...rtPublicView(s, false), me: rtPlayerMe(s, id) } });
          return;
        }
        if (m.t === 'answer' && s.ph === 'q') {
          const id = Object.keys(s.P).find((k) => s.P[k].cid === cid);
          if (!id) return;
          const q = s.cfg.qs[s.i];
          const key = s.i + ':' + id;
          const rawMs = Date.now() - s.t0;
          if (!q || s.A[key] || rawMs < 0 || rawMs > q.d * 1000 + 800 || !Number.isInteger(m.o) || m.o < 0 || m.o >= q.o.length) return;
          const ms = Math.min(rawMs, q.d * 1000);
          const ok = m.o === q.a;
          const p = s.P[id];
          const pts = ok ? rtPts(s, ms, q.d) : 0;
          s.A[key] = { o: m.o, ok, ms, pts };
          p.sc += pts;
          if (ok) p.c++;
          else p.w++;
          p.ms += ms;
          ch.send({ type: 'broadcast', event: 'p_state_' + cid, payload: { ...rtPublicView(s, false), me: rtPlayerMe(s, id) } });
          onMsg(rtPublicView(s, true));
        }
      });

      ch.subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          onMsg({ conn: true });
          onMsg(rtPublicView(s, true));
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          onMsg({ conn: false });
        }
      });
    } catch {
      onMsg({ conn: false, handshakeFailed: true });
    }
  })();

  return {
    send: (m) => {
      if (!m || !ch) return;
      const qn = s.cfg.qs.length;
      if (m.t === 'start' && s.ph === 'lobby') { s.i = 0; begin(); }
      else if (m.t === 'next' && (s.ph === 'res' || s.ph === 'lb') && s.i < qn - 1) { s.i++; begin(); }
      else if (m.t === 'results' && (s.ph === 'q' || s.ph === 'locked')) { s.ph = 'res'; clearTimeout(s.timer); }
      else if (m.t === 'board' && s.ph === 'res') s.ph = 'lb';
      else if (m.t === 'end' && s.ph !== 'lobby') { s.ph = 'end'; clearTimeout(s.timer); }
      else if (m.t === 'names') s.cfg.names = !s.cfg.names;
      else if (m.t === 'export') {
        return onMsg({
          export: Object.values(s.P).map((p) => ({
            name: p.name,
            mobile: p.m,
            score: p.sc,
            correct: p.c,
            wrong: p.w,
            total_time_s: +(p.ms / 1000).toFixed(1),
          })),
        });
      } else return;
      pushAll();
    },
    close: () => {
      dead = true;
      clearTimeout(s.timer);
      if (sb && ch) sb.removeChannel(ch);
    },
  };
}

function connectRealtimePlayer(pin, onMsg) {
  let ch = null;
  let sb = null;
  let dead = false;
  let hostSeen = false;
  let timer = null;
  let myMe = null;
  const cid = crypto.randomUUID();

  const close = () => {
    dead = true;
    clearTimeout(timer);
    if (sb && ch) sb.removeChannel(ch);
  };

  (async () => {
    try {
      sb = await getClient('student');
      if (dead) return;
      ch = sb.channel('aca-quiz-' + pin, { config: { broadcast: { self: false } } });

      ch.on('broadcast', { event: 'p_pong_' + cid }, () => {
        hostSeen = true;
        clearTimeout(timer);
      });
      ch.on('broadcast', { event: 'p_tok_' + cid }, ({ payload }) => {
        hostSeen = true;
        clearTimeout(timer);
        if (payload?.token) onMsg({ token: payload.token });
      });
      ch.on('broadcast', { event: 'p_err_' + cid }, ({ payload }) => {
        hostSeen = true;
        clearTimeout(timer);
        if (payload?.err) onMsg({ err: payload.err });
      });
      ch.on('broadcast', { event: 'p_state_' + cid }, ({ payload }) => {
        hostSeen = true;
        clearTimeout(timer);
        if (payload?.me) myMe = payload.me;
        if (payload?.ph) onMsg(payload);
      });
      ch.on('broadcast', { event: 'state' }, ({ payload }) => {
        hostSeen = true;
        clearTimeout(timer);
        if (!payload?.ph) return;
        const me = payload.meByCid?.[cid] ?? myMe;
        if (payload.meByCid?.[cid]) myMe = payload.meByCid[cid];
        const { meByCid: _drop, ...pub } = payload;
        onMsg({ ...pub, me });
      });

      ch.subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          ch.send({ type: 'broadcast', event: 'p_msg', payload: { cid, msg: { t: 'ping' } } });
          onMsg({ conn: true });
          timer = setTimeout(() => {
            if (!hostSeen && !dead) {
              close();
              onMsg({ conn: false, handshakeFailed: true });
            }
          }, 6000);
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          onMsg({ conn: false });
        }
      });
    } catch {
      onMsg({ conn: false, handshakeFailed: true });
    }
  })();

  return {
    send: (msg) => {
      if (!dead && ch) ch.send({ type: 'broadcast', event: 'p_msg', payload: { cid, msg } });
    },
    close,
  };
}

// ---------------- Unified Connection Entry ----------------
export function connect(pin, role, token, onMsg, opts = {}) {
  if (role === 'host' && opts.rtCfg) {
    return connectRealtimeHost(pin, opts.rtCfg, onMsg);
  }
  if (role === 'player' && opts.forceRt && IS_CONFIGURED) {
    return connectRealtimePlayer(pin, onMsg);
  }

  const u = new URL(quizBase());
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = hasExternalWorker() ? '/ws' : '/quiz-ws';
  u.search = `?pin=${encodeURIComponent(pin)}&role=${encodeURIComponent(role)}` + (token ? `&t=${encodeURIComponent(token)}` : '');

  let ws;
  let dead = false;
  let openedOnce = false;
  let rtFallback = null;

  const open = () => {
    if (dead) return;
    let openedThisTry = false;
    ws = new WebSocket(u);
    ws.onopen = () => {
      openedOnce = true;
      openedThisTry = true;
      onMsg({ conn: true });
    };
    ws.onmessage = (e) => {
      try {
        onMsg(JSON.parse(e.data));
      } catch {
        /* ignore malformed frame */
      }
    };
    ws.onclose = (e) => {
      const handshakeFailed = !openedOnce && !openedThisTry;
      if (handshakeFailed) {
        dead = true;
        // On static hosts (Cloudflare Pages), automatically fall back to Supabase Realtime
        if (role === 'player' && !hasExternalWorker() && IS_CONFIGURED) {
          rtFallback = connectRealtimePlayer(pin, onMsg);
          return;
        }
        onMsg({ conn: false, code: e.code, handshakeFailed: true });
        return;
      }
      if (!dead) setTimeout(open, 1500);
      onMsg({ conn: false, code: e.code, handshakeFailed: false });
    };
  };
  open();

  return {
    send: (o) => (rtFallback ? rtFallback.send(o) : ws?.readyState === 1 && ws.send(JSON.stringify(o))),
    close: () => {
      dead = true;
      if (rtFallback) rtFallback.close();
      try { ws?.close(); } catch { /* ignore */ }
    },
  };
}

export const secs = (v, at) => Math.max(0, Math.ceil((v.left - (performance.now() - at)) / 1000));

export function hostHtml(v, at) {
  if (!v) return '<p>Connecting…</p>';
  const q = v.q;
  const s = v.stats;
  const pc = (x) => (s.n ? Math.round((x * 100) / s.n) : 0);
  if (v.ph === 'lobby') {
    return `<p>Join with PIN</p><div class="qz-pin">${esc(v.pinText || '')}</div><h1>${esc(v.title)}</h1><p>${v.n} players joined</p>`;
  }
  if (v.ph === 'q' || v.ph === 'locked') {
    return `<p>Question ${v.i + 1} / ${v.total} · ${v.answered ?? 0}/${v.n} answered</p><h1>${esc(q.t)}</h1><div class="qz-bar"><div style="width:${(secs(v, at) / q.d) * 100}%"></div></div><div class="qz-time">${v.ph === 'q' ? secs(v, at) + ' s' : 'Time is up'}</div><div class="qz-opts">${q.o.map((o, k) => `<div class="qz-opt"><b>${L[k]}</b> ${esc(o)}</div>`).join('')}</div>`;
  }
  if (v.ph === 'res') {
    return `<p>Question ${v.i + 1} · ${s.n} participants</p><h1>${esc(q.t)}</h1><div class="qz-opts">${q.o.map((o, k) => `<div class="qz-opt ${k === q.a ? 'right' : ''}"><i style="width:${pc(s.cnt[k])}%"></i><span>${L[k]}. ${esc(o)}</span><b>${s.cnt[k]} (${pc(s.cnt[k])}%)</b></div>`).join('')}</div><div class="qz-stat"><div><b>${s.c}</b>Correct ${pc(s.c)}%</div><div><b>${s.w}</b>Incorrect ${pc(s.w)}%</div><div><b>${s.u}</b>Unanswered ${pc(s.u)}%</div></div>${q.e ? `<p>${esc(q.e)}</p>` : ''}`;
  }
  return `<h1>${v.ph === 'end' ? 'Final leaderboard' : 'Leaderboard'}</h1><table class="qz-lb"><tr><th>#</th><th>Name</th><th>Points</th><th>Correct</th><th>Wrong</th><th>Avg time</th></tr>${(v.board || []).map((r) => `<tr class="m${r.r}"><td>${r.r}</td><td>${esc(r.name)}</td><td>${r.sc}</td><td>${r.c}</td><td>${r.w}</td><td>${r.avg}s</td></tr>`).join('')}</table>`;
}
