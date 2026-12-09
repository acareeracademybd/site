// Shared live-quiz rendering + WebSocket / Supabase Realtime helper (no inline scripts: site CSP).
import { CONFIG, IS_CONFIGURED } from '../config.js';
import { getClient } from '../supabase.js';
import qrcode from '../vendor/qrcode.js';

export const L = 'ABCDEF';
export const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function qrSvg(text) {
  const qr = qrcode(0, 'M');
  qr.addData(String(text || ''));
  qr.make();
  const n = qr.getModuleCount();
  const m = 2;
  const sz = n + m * 2;
  let rects = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) rects += `<rect x="${c + m}" y="${r + m}" width="1" height="1"/>`;
    }
  }
  return `<svg viewBox="0 0 ${sz} ${sz}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Join Quiz QR Code">${rects}</svg>`;
}

const hasExternalWorker = () => Boolean(CONFIG.QUIZ_API && !CONFIG.QUIZ_API.includes('YOUR-NAME'));
export const quizBase = () => (hasExternalWorker() ? CONFIG.QUIZ_API.replace(/\/$/, '') : location.origin);
export const quizCreateUrl = () => (hasExternalWorker() ? quizBase() + '/api/create' : quizBase() + '/api/quiz/create');
export const quizRoomsUrl = () => quizBase() + '/api/quiz/rooms';

// Create a quiz room: uses external Worker, built-in Node server, or auto-falls back to Supabase Realtime (Cloudflare Pages).
export async function createQuizRoom(payload, token) {
  const cleanPayload = { ...payload, qs: (payload.qs || []).slice(0, 20) };
  const r = await fetch(quizCreateUrl(), {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(cleanPayload),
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

  const rankedIds = rev ? rtRank(s) : [];
  if (s.ph === 'end' || (forHost && (s.ph === 'res' || s.ph === 'lb'))) {
    v.board = rankedIds.slice(0, forHost ? 25 : 10).map((id, k) => {
      const prev = s.prevRanks?.[id];
      const delta = s.i > 0 && prev ? prev - (k + 1) : null;
      return {
        r: k + 1,
        delta,
        name: s.cfg.names || forHost ? s.P[id].name : 'Player ' + id,
        sc: s.P[id].sc,
        c: s.P[id].c,
        w: s.P[id].w,
        avg: s.P[id].c + s.P[id].w ? +(s.P[id].ms / (s.P[id].c + s.P[id].w) / 1000).toFixed(1) : 0,
      };
    });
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
    if (s.ph === 'end') {
      const answeredCount = Math.max(1, s.i + 1);
      v.finalRows = rankedIds.map((id, k) => {
        const p = s.P[id];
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
  }
  return v;
}

function rtPlayerMe(s, pid, rankedIds) {
  const p = s.P[pid];
  if (!p) return null;
  const rev = s.ph === 'res' || s.ph === 'lb' || s.ph === 'end';
  const x = s.A[s.i + ':' + pid];
  const me = {
    name: p.name,
    sc: p.sc,
    c: p.c,
    w: p.w,
    // Students only see their rank after the exam finishes
    rank: s.ph === 'end' ? rankedIds.indexOf(pid) + 1 : null,
    answered: !!x,
  };
  if (rev && x) me.last = { o: x.o, ok: x.ok, pts: x.pts, ms: x.ms };
  return me;
}

function connectRealtimeHost(pin, cfg, onMsg) {
  let ch = null;
  let sb = null;
  let dead = false;
  const s = { cfg, ph: 'lobby', i: -1, t0: 0, P: {}, A: {}, prevRanks: {}, timer: null };

  let lobbyBroadcastTimer = null;
  const pushAll = () => {
    clearTimeout(lobbyBroadcastTimer);
    lobbyBroadcastTimer = null;
    const pub = rtPublicView(s, false);
    const rankedIds = (s.ph === 'res' || s.ph === 'lb' || s.ph === 'end') ? rtRank(s) : [];
    const meByCid = {};
    for (const [id, p] of Object.entries(s.P)) {
      if (p.cid) meByCid[p.cid] = rtPlayerMe(s, id, rankedIds);
    }
    ch?.send({ type: 'broadcast', event: 'state', payload: { ...pub, meByCid } });
    onMsg(rtPublicView(s, true));
  };

  const begin = () => {
    clearTimeout(s.timer);
    s.prevRanks = {};
    if (s.i > 0) {
      rtRank(s).forEach((id, idx) => { s.prevRanks[id] = idx + 1; });
    }
    s.ph = 'q';
    s.t0 = Date.now();
    s.timer = setTimeout(() => {
      if (s.ph === 'q') {
        s.ph = 'res';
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
          const joinedView = rtPublicView(s, false);
          ch.send({ type: 'broadcast', event: 'p_tok_' + cid, payload: { token: tok } });
          ch.send({ type: 'broadcast', event: 'p_state_' + cid, payload: { ...joinedView, me: rtPlayerMe(s, id, []) } });
          onMsg(rtPublicView(s, true));
          if (!lobbyBroadcastTimer) {
            lobbyBroadcastTimer = setTimeout(() => { if (!dead && s.ph === 'lobby') pushAll(); }, 1500);
          }
          return;
        }
        if (m.t === 'resume') {
          const id = Object.keys(s.P).find((k) => s.P[k].tok === m.token);
          if (!id) return ch.send({ type: 'broadcast', event: 'p_err_' + cid, payload: { err: 'bad_token' } });
          s.P[id].cid = cid;
          const rankedIds = (s.ph === 'res' || s.ph === 'lb' || s.ph === 'end') ? rtRank(s) : [];
          ch.send({ type: 'broadcast', event: 'p_state_' + cid, payload: { ...rtPublicView(s, false), me: rtPlayerMe(s, id, rankedIds) } });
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
          const rankedIds = [];
          ch.send({ type: 'broadcast', event: 'p_state_' + cid, payload: { ...rtPublicView(s, false), me: rtPlayerMe(s, id, rankedIds) } });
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
      else if (m.t === 'end') { s.ph = 'end'; clearTimeout(s.timer); }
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
      clearTimeout(lobbyBroadcastTimer);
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

function deltaBadge(d) {
  if (d == null) return '';
  if (d > 0) return `<span class="qz-mv up" title="উপরে উঠেছে">▲ +${d}</span>`;
  if (d < 0) return `<span class="qz-mv down" title="নিচে নেমেছে">▼ ${Math.abs(d)}</span>`;
  return '<span class="qz-mv same">•</span>';
}

function medal(r) {
  if (r === 1) return '<span class="qz-medal m1">🥇 1</span>';
  if (r === 2) return '<span class="qz-medal m2">🥈 2</span>';
  if (r === 3) return '<span class="qz-medal m3">🥉 3</span>';
  return `<span class="qz-medal">#${r}</span>`;
}

function decoratedBoardHtml(board, limit = 12) {
  if (!board?.length) return '<p class="qz-muted">এখনো কোনো স্কোর নেই।</p>';
  return `<div class="qz-lb-list">${board.slice(0, limit).map((r) => `
    <div class="qz-lb-row r${r.r}${r.delta > 0 ? ' moved-up' : r.delta < 0 ? ' moved-down' : ''}">
      <div class="qz-lb-left">
        ${medal(r.r)}
        <span class="qz-lb-name">${esc(r.name)}</span>
        ${deltaBadge(r.delta)}
      </div>
      <div class="qz-lb-right">
        <small>${r.c}✓</small>
        <b>${r.sc} pts</b>
      </div>
    </div>`).join('')}</div>`;
}

function confettiHtml() {
  const colors = ['#FFD166', '#4ADE80', '#60A5FA', '#F472B6', '#FB923C', '#A78BFA', '#FBBF24'];
  return `<div class="qz-confetti" aria-hidden="true">${Array.from({ length: 28 }, (_, i) => {
    const left = (i * 3.6 + (i % 3) * 1.1).toFixed(1);
    const delay = ((i * 0.27) % 3.5).toFixed(2);
    const dur = (3.0 + (i % 5) * 0.45).toFixed(2);
    const col = colors[i % colors.length];
    return `<i style="left:${left}%;background:${col};animation-delay:${delay}s;animation-duration:${dur}s"></i>`;
  }).join('')}</div>`;
}

export function hostHtml(v, at) {
  if (!v) return '<p>Connecting…</p>';
  const q = v.q;
  const s = v.stats;
  const pc = (x) => (s.n ? Math.round((x * 100) / s.n) : 0);

  if (v.ph === 'lobby') {
    const joinUrl = v.joinUrl || `${location.origin}/quiz/?pin=${v.pinText || ''}`;
    return `<div class="qz-lobby">
      <div class="qz-lobby-info">
        <p class="qz-eyebrow">Live Exam PIN</p>
        <div class="qz-pin">${esc(v.pinText || '')}</div>
        <h1>${esc(v.title)}</h1>
        <p class="qz-link-line">লিংক: <code>${esc(joinUrl)}</code></p>
        <div class="qz-join-pill">👥 <b>${v.n}</b> জন শিক্ষার্থী যোগ দিয়েছে</div>
      </div>
      <div class="qz-qr-box">
        <div class="qz-qr-plate">${qrSvg(joinUrl)}</div>
        <span>QR কোড স্ক্যান করে জয়েন করুন</span>
      </div>
    </div>`;
  }

  if (v.ph === 'q' || v.ph === 'locked') {
    const pct = q.d ? Math.max(0, Math.min(100, (secs(v, at) / q.d) * 100)) : 0;
    return `<div class="qz-q-top">
        <span>প্রশ্ন ${v.i + 1} / ${v.total}</span>
        <span class="qz-ans-pill">উত্তর দিয়েছে: <b>${v.answered ?? 0}</b> / ${v.n}</span>
      </div>
      <h1>${esc(q.t)}</h1>
      <div class="qz-bar"><div style="width:${pct}%"></div></div>
      <div class="qz-time">${v.ph === 'q' ? secs(v, at) + ' সেকেন্ড' : 'সময় শেষ'}</div>
      <div class="qz-opts">${q.o.map((o, k) => `<div class="qz-opt"><b>${L[k]}</b> <span>${esc(o)}</span></div>`).join('')}</div>`;
  }

  if (v.ph === 'res') {
    return `<div class="qz-res-split">
      <div class="qz-res-left">
        <p class="qz-eyebrow">প্রশ্ন ${v.i + 1} / ${v.total} · ${s.n} জন অংশগ্রহণকারী</p>
        <h1>${esc(q.t)}</h1>
        <div class="qz-opts qz-opts-stack">
          ${q.o.map((o, k) => `<div class="qz-opt ${k === q.a ? 'right' : ''}">
            <i style="width:${pc(s.cnt[k])}%"></i>
            <span><b>${L[k]}.</b> ${esc(o)} ${k === q.a ? '✓' : ''}</span>
            <b>${s.cnt[k]} (${pc(s.cnt[k])}%)</b>
          </div>`).join('')}
        </div>
        <div class="qz-stat">
          <div class="st-ok"><b>${pc(s.c)}%</b><span>সঠিক উত্তর (${s.c} জন)</span></div>
          <div class="st-bad"><b>${pc(s.w)}%</b><span>ভুল উত্তর (${s.w} জন)</span></div>
          <div class="st-miss"><b>${pc(s.u)}%</b><span>মিস করেছে (${s.u} জন)</span></div>
        </div>
        ${q.e ? `<p class="qz-exp">💡 ${esc(q.e)}</p>` : ''}
      </div>
      <aside class="qz-res-right">
        <div class="qz-lb-head">🏆 লাইভ লিডারবোর্ড</div>
        ${decoratedBoardHtml(v.board, 12)}
      </aside>
    </div>`;
  }

  if (v.ph === 'end') {
    const board = v.board || [];
    const podiumOrder = [1, 0, 2].filter((idx) => board[idx]);
    const medalMeta = { 0: { icon: '👑', cls: 'p1', lbl: '1st Place' }, 1: { icon: '🥈', cls: 'p2', lbl: '2nd Place' }, 2: { icon: '🥉', cls: 'p3', lbl: '3rd Place' } };
    return `<div class="qz-celebrate">
      ${confettiHtml()}
      <div class="qz-cel-head">
        <span class="qz-eyebrow">🎉 চূড়ান্ত ফলাফল ও বিজয়ী উৎসব 🎉</span>
        <h1>${esc(v.title)}</h1>
      </div>
      ${board.length ? `<div class="qz-podium">
        ${podiumOrder.map((idx) => {
          const r = board[idx];
          const meta = medalMeta[idx];
          return `<div class="qz-pod ${meta.cls}">
            <div class="qz-pod-ico">${meta.icon}</div>
            <div class="qz-pod-lbl">${meta.lbl}</div>
            <div class="qz-pod-name">${esc(r.name)}</div>
            <div class="qz-pod-score">${r.sc} pts</div>
            <div class="qz-pod-sub">${r.c}✓ · ${r.w}✗ · ${r.avg}s</div>
          </div>`;
        }).join('')}
      </div>` : '<p class="qz-muted">কোনো শিক্ষার্থী অংশগ্রহণ করেনি।</p>'}
      ${board.length > 3 ? `<div class="qz-cel-rest">
        <h3>অন্যান্য অবস্থান</h3>
        ${decoratedBoardHtml(board.slice(3), 25)}
      </div>` : ''}
    </div>`;
  }

  return `<h1>🏆 Leaderboard</h1>${decoratedBoardHtml(v.board, 15)}`;
}
