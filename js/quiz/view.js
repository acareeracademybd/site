// Shared live-quiz rendering + WebSocket helper (no inline scripts: site CSP).
import { CONFIG } from '../config.js';
export const L = 'ABCDEF';
export const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const hasExternalWorker = () => Boolean(CONFIG.QUIZ_API && !CONFIG.QUIZ_API.includes('YOUR-NAME'));
export const quizBase = () => (hasExternalWorker() ? CONFIG.QUIZ_API.replace(/\/$/, '') : location.origin);
export const quizCreateUrl = () => (hasExternalWorker() ? quizBase() + '/api/create' : quizBase() + '/api/quiz/create');
export const quizRoomsUrl = () => quizBase() + '/api/quiz/rooms';

export function connect(pin, role, token, onMsg) {
  const u = new URL(quizBase());
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = hasExternalWorker() ? '/ws' : '/quiz-ws';
  u.search = `?pin=${encodeURIComponent(pin)}&role=${encodeURIComponent(role)}` + (token ? `&t=${encodeURIComponent(token)}` : '');

  let ws;
  let dead = false;
  let openedOnce = false;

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
      if (!dead && !handshakeFailed) setTimeout(open, 1500);
      if (handshakeFailed) dead = true;
      onMsg({ conn: false, code: e.code, handshakeFailed });
    };
  };
  open();

  return {
    send: (o) => ws?.readyState === 1 && ws.send(JSON.stringify(o)),
    close: () => {
      dead = true;
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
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
