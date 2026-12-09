// Participant page (/quiz): join with PIN, name, mobile → play on phone.
import { connect, L, esc, secs } from './view.js';
const root = document.getElementById('qz');
const qs = new URLSearchParams(location.search);
let pin = qs.get('pin') || '', conn = null, v = null, at = 0, err = '';
const KEY = 'aca-quiz-';
const draw = () => {
  if (!conn) return (root.innerHTML = `<h1>কুইজে যোগ দিন</h1><label>Quiz PIN<input id="pin" inputmode="numeric" maxlength="6" value="${esc(pin)}"></label><label>পূর্ণ নাম<input id="nm" maxlength="40"></label><label>মোবাইল নম্বর<input id="mb" inputmode="numeric" maxlength="11" placeholder="01XXXXXXXXX"></label><button class="btn btn-primary" id="go">Join quiz</button><p class="qz-err">${esc(err)}</p>`);
  if (!v) return (root.innerHTML = '<p>Connecting…</p>');
  const m = v.me, q = v.q;
  if (!m) return (root.innerHTML = '<p>Joining…</p>');
  if (v.ph === 'lobby') return (root.innerHTML = `<h1>স্বাগতম, ${esc(m.name)}!</h1><p>Admin quiz শুরু করার অপেক্ষায়… ${v.n} জন যোগ দিয়েছে।</p>`);
  if (v.ph === 'q') return (root.innerHTML = m.answered ? `<h2>Answer locked ✔</h2><p>অন্যদের জন্য অপেক্ষা করুন।</p><div class="qz-big">${secs(v, at)}s</div>` : `<p>Q${v.i + 1}/${v.total} · ${secs(v, at)}s</p><h2>${esc(q.t)}</h2>${q.o.map((o, k) => `<button class="qz-pb" data-o="${k}">${L[k]}. ${esc(o)}</button>`).join('')}`);
  if (v.ph === 'locked') return (root.innerHTML = `<h2>Time is up</h2><p>${m.answered ? 'আপনার উত্তর জমা হয়েছে।' : 'আপনি উত্তর দেননি (0 points).'}</p>`);
  const l = m.last;
  root.innerHTML = `<div class="qz-res ${l?.ok ? 'ok' : 'bad'}"><b>${l ? (l.ok ? 'Correct! +' + l.pts : 'Incorrect · 0 points') : 'Unanswered · 0 points'}</b></div><p>সঠিক উত্তর: ${L[q.a]}. ${esc(q.o[q.a])}<br>${esc(q.e)}</p><div class="qz-big">${m.sc}</div><p>points · rank ${m.rank} of ${v.n}${v.ph === 'end' ? `<br>${m.c} correct · ${m.w} wrong · ${v.total - m.c - m.w} unanswered · accuracy ${Math.round((m.c * 100) / v.total)}%` : ''}</p>`;
};
function start(p, joinMsg) {
  pin = p;
  conn = connect(pin, 'player', null, (m) => {
    if (m.conn) { const t = sessionStorage.getItem(KEY + pin); if (t) conn.send({ t: 'resume', token: t }); else if (joinMsg) conn.send(joinMsg); return; }
    if (m.token) sessionStorage.setItem(KEY + pin, m.token);
    if (m.err) { err = { duplicate: 'এই নম্বর দিয়ে আগেই যোগ দেওয়া হয়েছে।', bad_input: 'নাম ও সঠিক মোবাইল নম্বর দিন।', closed: 'কুইজ শুরু হয়ে গেছে।', full: 'কুইজ পূর্ণ।', bad_token: 'সেশন পাওয়া যায়নি।' }[m.err] || 'ত্রুটি'; if (m.err !== 'bad_token') { conn.close(); conn = null; } else sessionStorage.removeItem(KEY + pin); return draw(); }
    if (m.ph) { v = m; at = performance.now(); } draw();
  });
}
root.addEventListener('click', (e) => {
  if (e.target.id === 'go') {
    const p = document.getElementById('pin').value.trim();
    if (!/^\d{6}$/.test(p)) { err = 'PIN সঠিক নয়।'; return draw(); }
    err = ''; start(p, { t: 'join', name: document.getElementById('nm').value, mobile: document.getElementById('mb').value.trim() });
  } else if (e.target.dataset.o !== undefined) conn.send({ t: 'answer', o: +e.target.dataset.o });
});
setInterval(() => v && (v.ph === 'q') && draw(), 500);
if (sessionStorage.getItem(KEY + pin) && pin) start(pin); else draw();
