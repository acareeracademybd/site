// Admin → Live Quiz: create a quiz (JSON/CSV) and run the live session from one screen.
import { adminInit, toast, $, esc } from '../admin.js';
import { CONFIG } from '../config.js';
import { connect, hostHtml, secs } from '../quiz/view.js';
const { sb, content } = await adminInit('quiz', 'Live Quiz');
const token = async () => (await sb.auth.getSession()).data.session.access_token;
let conn = null, v = null, at = 0, pin = '';
const SAMPLE = JSON.stringify({ title: 'Accounting MCQ Contest', names: true, tiers: 'tier', qs: [{ t: 'Drawings অ্যাকাউন্ট কোন ধরনের?', o: ['সম্পদ', 'মালিকানাস্বত্ব', 'আয়', 'দায়'], a: 1, e: 'Drawings Capital কমায়।', d: 30 }] }, null, 1);
content.innerHTML = `<div class="card" id="setup"><h2>নতুন কুইজ</h2><p class="muted">নিচে কুইজ JSON দিন (a = সঠিক অপশনের নম্বর, ০ থেকে শুরু; d = সেকেন্ড)। অথবা CSV দিন: প্রশ্ন,অপশন১,অপশন২,অপশন৩,অপশন৪,সঠিক(১-৪),ব্যাখ্যা,সেকেন্ড</p><textarea id="cfg" rows="12" style="width:100%;font-family:monospace">${esc(SAMPLE)}</textarea><p><button class="btn btn-primary" id="mk">Create quiz &amp; get PIN</button> <input id="pinIn" placeholder="অথবা আগের PIN" maxlength="6" style="width:150px"> <button class="btn btn-ghost" id="rs">Open existing</button></p></div><div id="live" hidden><p id="bar"></p><div class="qz-ctl"></div><div class="qz-host" id="scr"></div><div id="rows"></div></div>`;
const parse = (t) => {
  t = t.trim(); if (t[0] === '{') return JSON.parse(t);
  const qs = t.split(/\r?\n/).filter(Boolean).map((l) => { const c = l.split(','); return { t: c[0], o: c.slice(1, 5), a: +c[5] - 1, e: c[6] || '', d: +c[7] || 30 }; });
  return { title: 'Quiz', names: true, tiers: 'tier', qs };
};
const run = async (p) => {
  pin = p; $('#setup').hidden = true; $('#live').hidden = false;
  $('#bar').innerHTML = `PIN <b>${p}</b> · Join link: <code>${location.origin}/quiz/?pin=${p}</code>`;
  $('.qz-ctl').innerHTML = [['start', '▶ Start'], ['results', 'Show results'], ['board', 'Show leaderboard'], ['next', 'Next question'], ['end', 'End quiz'], ['names', 'Toggle names'], ['export', 'Export CSV']].map(([a, l]) => `<button class="btn btn-ghost" data-c="${a}">${l}</button>`).join(' ');
  conn = connect(p, 'host', await token(), (m) => {
    if (m.export) return download(m.export);
    if (m.ph) { v = m; v.pinText = p; at = performance.now(); } draw();
  });
};
const download = (rows) => {
  const csv = Object.keys(rows[0] || { name: 1 }).join(',') + '\n' + rows.map((r) => Object.values(r).map((x) => `"${String(x).replace(/"/g, '""')}"`).join(',')).join('\n');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv' })); a.download = `quiz-${pin}.csv`; a.click();
};
const draw = () => {
  $('#scr').innerHTML = hostHtml(v, at);
  $('#rows').innerHTML = v?.rows ? `<table class="table"><tr><th>Name</th><th>Mobile</th><th>Answer</th><th>Result</th><th>Time</th><th>Points</th></tr>${v.rows.map((r) => `<tr><td>${esc(r.name)}</td><td>${r.mobile}</td><td>${r.o == null ? '—' : 'ABCDEF'[r.o]}</td><td>${r.ok == null ? 'Unanswered' : r.ok ? '✓' : '✗'}</td><td>${r.ms == null ? '—' : (r.ms / 1000).toFixed(1) + 's'}</td><td>${r.pts}</td></tr>`).join('')}</table>` : '';
};
content.addEventListener('click', async (e) => {
  const c = e.target.dataset.c; if (c) return conn.send({ t: c });
  if (e.target.id === 'rs') { const p = $('#pinIn').value.trim(); if (/^\d{6}$/.test(p)) run(p); }
  if (e.target.id === 'mk') {
    try {
      const r = await fetch(CONFIG.QUIZ_API + '/api/create', { method: 'POST', headers: { authorization: 'Bearer ' + (await token()), 'content-type': 'application/json' }, body: JSON.stringify(parse($('#cfg').value)) });
      const txt = await r.text(); let j = {}; try { j = JSON.parse(txt); } catch { /* not JSON */ }
      if (!r.ok || !j.pin) throw new Error(j.error || `server replied ${r.status} from ${new URL(CONFIG.QUIZ_API).host} — QUIZ_API in js/config.js is probably wrong or the Worker is not deployed`);
      run(j.pin);
    } catch (x) { toast('Could not create quiz: ' + x.message); }
  }
});
setInterval(() => v && v.ph === 'q' && draw(), 500);
