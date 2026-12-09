// Shared live-quiz rendering + WebSocket helper (no inline scripts: site CSP).
import { CONFIG } from '../config.js';
export const L = 'ABCDEF';
export const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export function connect(pin, role, token, onMsg) {
  const u = new URL(CONFIG.QUIZ_API); u.protocol = 'wss:'; u.pathname = '/ws'; u.search = `?pin=${pin}&role=${role}` + (token ? `&t=${encodeURIComponent(token)}` : '');
  let ws, dead = false;
  const open = () => { ws = new WebSocket(u); ws.onmessage = (e) => onMsg(JSON.parse(e.data)); ws.onclose = () => { if (!dead) setTimeout(open, 1500); onMsg({ conn: false }); }; ws.onopen = () => onMsg({ conn: true }); };
  open();
  return { send: (o) => ws?.readyState === 1 && ws.send(JSON.stringify(o)), close: () => { dead = true; ws.close(); } };
}
export const secs = (v, at) => Math.max(0, Math.ceil((v.left - (performance.now() - at)) / 1000));
export function hostHtml(v, at) {
  if (!v) return '<p>Connecting…</p>';
  const q = v.q, s = v.stats, pc = (x) => (s.n ? Math.round((x * 100) / s.n) : 0);
  if (v.ph === 'lobby') return `<p>Join with PIN</p><div class="qz-pin">${esc(v.pinText || '')}</div><h1>${esc(v.title)}</h1><p>${v.n} players joined</p>`;
  if (v.ph === 'q' || v.ph === 'locked') return `<p>Question ${v.i + 1} / ${v.total} · ${v.answered ?? 0}/${v.n} answered</p><h1>${esc(q.t)}</h1><div class="qz-bar"><div style="width:${(secs(v, at) / q.d) * 100}%"></div></div><div class="qz-time">${v.ph === 'q' ? secs(v, at) + ' s' : 'Time is up'}</div><div class="qz-opts">${q.o.map((o, k) => `<div class="qz-opt"><b>${L[k]}</b> ${esc(o)}</div>`).join('')}</div>`;
  if (v.ph === 'res') return `<p>Question ${v.i + 1} · ${s.n} participants</p><h1>${esc(q.t)}</h1><div class="qz-opts">${q.o.map((o, k) => `<div class="qz-opt ${k === q.a ? 'right' : ''}"><i style="width:${pc(s.cnt[k])}%"></i><span>${L[k]}. ${esc(o)}</span><b>${s.cnt[k]} (${pc(s.cnt[k])}%)</b></div>`).join('')}</div><div class="qz-stat"><div><b>${s.c}</b>Correct ${pc(s.c)}%</div><div><b>${s.w}</b>Incorrect ${pc(s.w)}%</div><div><b>${s.u}</b>Unanswered ${pc(s.u)}%</div></div><p>${esc(q.e)}</p>`;
  return `<h1>${v.ph === 'end' ? 'Final leaderboard' : 'Leaderboard'}</h1><table class="qz-lb"><tr><th>#</th><th>Name</th><th>Points</th><th>Correct</th><th>Wrong</th><th>Avg time</th></tr>${(v.board || []).map((r) => `<tr class="m${r.r}"><td>${r.r}</td><td>${esc(r.name)}</td><td>${r.sc}</td><td>${r.c}</td><td>${r.w}</td><td>${r.avg}s</td></tr>`).join('')}</table>`;
}
