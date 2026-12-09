// Participant page (/quiz): join with PIN, name, mobile → play on phone.
import { connect, L, esc, secs } from './view.js?v=1.0.4';
const root = document.getElementById('qz');
const qs = new URLSearchParams(location.search);
const forceRt = qs.get('rt') === '1';
let pin = qs.get('pin') || '', conn = null, v = null, at = 0, err = '';
const KEY = 'aca-quiz-';

const draw = () => {
  if (!conn) {
    root.innerHTML = `<h1>লাইভ এক্সামে যোগ দিন</h1>
      <label>Quiz PIN<input id="pin" inputmode="numeric" maxlength="6" placeholder="৬ সংখ্যার PIN" value="${esc(pin)}"></label>
      <label>পূর্ণ নাম<input id="nm" maxlength="40" placeholder="আপনার নাম লিখুন"></label>
      <label>মোবাইল নম্বর<input id="mb" inputmode="numeric" maxlength="11" placeholder="01XXXXXXXXX"></label>
      <button class="btn btn-primary" id="go">Join Exam</button>
      <p class="qz-err">${esc(err)}</p>`;
    return;
  }
  if (!v) return (root.innerHTML = '<p>Connecting…</p>');
  const m = v.me, q = v.q;
  if (!m) return (root.innerHTML = '<p>Joining…</p>');
  if (v.ph === 'lobby') {
    root.innerHTML = `<h1>স্বাগতম, ${esc(m.name)}!</h1>
      <p>অ্যাডমিন এক্সাম শুরু করার অপেক্ষায়… এখন পর্যন্ত <b>${v.n}</b> জন যোগ দিয়েছে।</p>`;
    return;
  }
  if (v.ph === 'q') {
    root.innerHTML = m.answered
      ? `<h2>উত্তর লক হয়েছে ✔</h2><p>সময় শেষ হলে ফলাফল দেখা যাবে।</p><div class="qz-big">${secs(v, at)}s</div>`
      : `<p>প্রশ্ন ${v.i + 1}/${v.total} · ${secs(v, at)}s</p><h2>${esc(q.t)}</h2>${q.o.map((o, k) => `<button class="qz-pb" data-o="${k}">${L[k]}. ${esc(o)}</button>`).join('')}`;
    return;
  }
  if (v.ph === 'locked') {
    root.innerHTML = `<h2>সময় শেষ</h2><p>${m.answered ? 'আপনার উত্তর জমা হয়েছে।' : 'আপনি উত্তর দেননি (0 পয়েন্ট)।'}</p>`;
    return;
  }

  const l = m.last;
  const answerBanner = `<div class="qz-res ${l?.ok ? 'ok' : 'bad'}"><b>${
    l ? (l.ok ? 'সঠিক উত্তর! +' + l.pts + ' পয়েন্ট' : 'ভুল উত্তর · 0 পয়েন্ট') : 'সময় শেষ (উত্তর দেওয়া হয়নি) · 0 পয়েন্ট'
  }</b></div>
  <p>সঠিক উত্তর: <b>${L[q.a]}. ${esc(q.o[q.a])}</b>${q.e ? '<br><span class="qz-exp-inline">💡 ' + esc(q.e) + '</span>' : ''}</p>`;

  if (v.ph === 'end') {
    const answeredQ = Math.max(1, v.i + 1);
    const miss = Math.max(0, answeredQ - m.c - m.w);
    const acc = Math.round((m.c * 100) / answeredQ);
    const winMeta = {
      1: { ico: '👑🥇', title: 'অভিনন্দন! আপনি ১ম স্থান অর্জন করেছেন!' },
      2: { ico: '🥈', title: 'অভিনন্দন! আপনি ২য় স্থান অর্জন করেছেন!' },
      3: { ico: '🥉', title: 'অভিনন্দন! আপনি ৩য় স্থান অর্জন করেছেন!' },
    }[m.rank];
    const topBoard = (v.board || []).slice(0, 3);
    root.innerHTML = `
      ${winMeta ? `<div class="qz-win-banner r${m.rank}"><span>${winMeta.ico}</span><b>${winMeta.title}</b></div>` : ''}
      <h2>এক্সাম সম্পন্ন হয়েছে!</h2>
      <div class="qz-final-rank">আপনার চূড়ান্ত অবস্থান: <b>#${m.rank || '—'}</b> <span>/ ${v.n} জন</span></div>
      <div class="qz-big">${m.sc} <small style="font-size:16px;font-weight:500">পয়েন্ট</small></div>
      <p class="qz-final-stats">${m.c}টি সঠিক · ${m.w}টি ভুল · ${miss}টি মিস · সঠিকতা ${acc}%</p>
      ${q ? answerBanner : ''}
      ${topBoard.length ? `<div class="qz-player-top3">
        <h3>🏆 সেরা ৩ জন</h3>
        ${topBoard.map((r) => `<div class="qz-ptop-row"><span>${r.r === 1 ? '🥇' : r.r === 2 ? '🥈' : '🥉'} ${esc(r.name)}</span><b>${r.sc} pts</b></div>`).join('')}
      </div>` : ''}
    `;
    return;
  }

  // Between questions ('res' or 'lb'): hide student rank until exam finishes
  root.innerHTML = `${answerBanner}
    <div class="qz-big">${m.sc} <small style="font-size:16px;font-weight:500">পয়েন্ট</small></div>
    <p class="qz-wait-note">পরবর্তী প্রশ্নের জন্য অপেক্ষা করুন… (সবার অবস্থান একসাথে এক্সাম শেষে দেখা যাবে)</p>`;
};

function start(p, joinMsg) {
  pin = p;
  v = null;
  conn = connect(pin, 'player', null, (m) => {
    if (m.conn === true) {
      const t = sessionStorage.getItem(KEY + pin);
      if (t) conn.send({ t: 'resume', token: t });
      else if (joinMsg) conn.send(joinMsg);
      return;
    }
    if (m.conn === false && m.handshakeFailed) {
      sessionStorage.removeItem(KEY + pin);
      conn = null;
      v = null;
      err = 'এই PIN-এর কোনো লাইভ এক্সাম খুঁজে পাওয়া যায়নি। অনুগ্রহ করে সঠিক PIN দিন।';
      return draw();
    }
    if (m.token) sessionStorage.setItem(KEY + pin, m.token);
    if (m.err) {
      err = {
        duplicate: 'এই নম্বর দিয়ে আগেই যোগ দেওয়া হয়েছে।',
        bad_input: 'নাম ও সঠিক ১১ ডিজিটের মোবাইল নম্বর দিন।',
        closed: 'এক্সামটি শেষ হয়েছে অথবা বন্ধ আছে।',
        full: 'এক্সাম পূর্ণ হয়ে গেছে।',
        bad_token: 'পূর্বের সেশন পাওয়া যায়নি। আবার নাম ও মোবাইল নম্বর দিয়ে যোগ দিন।',
      }[m.err] || 'ত্রুটি হয়েছে।';
      if (m.err === 'bad_token') sessionStorage.removeItem(KEY + pin);
      conn?.close();
      conn = null;
      return draw();
    }
    if (m.ph) {
      v = m;
      at = performance.now();
    }
    draw();
  }, { forceRt });
}

root.addEventListener('click', (e) => {
  if (e.target.id === 'go') {
    const p = document.getElementById('pin').value.trim();
    if (!/^\d{6}$/.test(p)) {
      err = '৬ ডিজিটের সঠিক PIN দিন।';
      return draw();
    }
    err = '';
    start(p, {
      t: 'join',
      name: document.getElementById('nm').value,
      mobile: document.getElementById('mb').value.trim(),
    });
  } else if (e.target.dataset.o !== undefined) {
    conn?.send({ t: 'answer', o: +e.target.dataset.o });
  }
});

setInterval(() => v && v.ph === 'q' && draw(), 500);
if (sessionStorage.getItem(KEY + pin) && /^\d{6}$/.test(pin)) start(pin);
else draw();
