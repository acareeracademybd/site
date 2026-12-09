// Admin → Live Quiz: Automated Question Bank generator + visual custom builder + live host controls.
import { adminInit, must, toast, copyText, $, $$, esc, icon, friendly } from '../admin.js';
import { connect, hostHtml, createQuizRoom, quizRoomsUrl, L } from '../quiz/view.js?v=1.0.2';

const { sb, content } = await adminInit('quiz', 'Live Quiz');
const token = async () => (await sb.auth.getSession()).data.session?.access_token || '';

let topics = [];
let bankQuestions = []; // active questions from exam_questions
let customQs = [
  { t: 'Drawings অ্যাকাউন্ট কোন ধরনের?', o: ['সম্পদ', 'মালিকানাস্বত্ব', 'আয়', 'দায়'], a: 1, e: 'Drawings মূলধন (Capital) কমায়, তাই এটি মালিকানাস্বত্ব।', d: 30 },
];
let activeTab = 'auto';
let conn = null;
let v = null;
let at = 0;
let pin = '';
let isRtMode = false;
let lastPhase = '';

const PHASE_LABEL = {
  lobby: 'Lobby (অপেক্ষমাণ)',
  q: 'Question Live',
  locked: 'Time Up',
  res: 'Results',
  lb: 'Leaderboard',
  end: 'Ended',
};

function shuffle(arr) {
  const copy = arr.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function parseCsvLine(text) {
  const rows = [];
  let row = [];
  let cur = '';
  let q = false;
  const clean = text.replace(/^\ufeff/, '');
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (q) {
      if (ch === '"' && clean[i + 1] === '"') { cur += '"'; i += 1; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cur.trim()); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && clean[i + 1] === '\n') i += 1;
      row.push(cur.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cur = '';
    } else cur += ch;
  }
  row.push(cur.trim());
  if (row.some(Boolean)) rows.push(row);
  return rows;
}

async function loadBankAndRooms() {
  try {
    const [tp, qs] = await Promise.all([
      sb.from('exam_topics').select('*').order('sort_order').order('id').then(must),
      sb.from('exam_questions').select('id,topic_id,difficulty,question,option_a,option_b,option_c,option_d,correct,explanation').eq('status', 'active').range(0, 9999).then(must),
    ]);
    topics = tp || [];
    bankQuestions = qs || [];
  } catch (err) {
    console.warn('Could not load Question Bank:', err);
  }
  renderSetup();
  refreshActiveRooms();
}

async function refreshActiveRooms() {
  const box = $('#active-rooms');
  if (!box) return;
  try {
    const r = await fetch(quizRoomsUrl(), { headers: { Authorization: 'Bearer ' + (await token()) } });
    if (!r.ok) { box.innerHTML = ''; return; }
    const data = await r.json();
    const list = data.rooms || [];
    if (!list.length) { box.innerHTML = ''; return; }
    box.innerHTML = `<div class="panel">
      <div class="panel-head"><h2>Active Live Quizzes (${list.length})</h2><button type="button" class="btn btn-ghost btn-sm" id="refresh-rooms">Refresh</button></div>
      <div class="panel-body">
        ${list.map((rm) => `<div class="qz-room-row">
          <div>
            <b>${esc(rm.title)}</b> <span class="badge">PIN: ${esc(rm.pin)}</span>
            <small class="muted" style="display:block">${esc(PHASE_LABEL[rm.ph] || rm.ph)} · ${rm.players} players · ${rm.total} questions</small>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn btn-primary btn-sm" data-open-pin="${esc(rm.pin)}">Open Live Screen</button>
          </div>
        </div>`).join('')}
      </div>
    </div>`;
  } catch {
    box.innerHTML = '';
  }
}

function getSelectedTopics() {
  return $$('input[name="auto-topic"]:checked').map((el) => Number(el.value));
}

function getMatchingBankQuestions() {
  const selTopics = getSelectedTopics();
  const diff = $('#auto-diff')?.value || '';
  return bankQuestions.filter((q) =>
    (!selTopics.length ? false : selTopics.includes(Number(q.topic_id))) &&
    (!diff || q.difficulty === diff)
  );
}

function updateAutoAvailability() {
  const info = $('#auto-avail');
  if (!info) return;
  const matched = getMatchingBankQuestions();
  const requested = Math.max(1, Number($('#auto-count')?.value || 10));
  if (!bankQuestions.length) {
    info.innerHTML = '<span style="color:var(--warning)">Question Bank-এ কোনো সক্রিয় প্রশ্ন নেই। প্রথমে Question Bank-এ প্রশ্ন যোগ করুন অথবা "Custom Questions" ট্যাব ব্যবহার করুন।</span>';
    return;
  }
  info.textContent = `নির্বাচিত টপিক ও লেভেলে ${matched.length}টি প্রশ্ন আছে (কুইজে নেওয়া হবে ${Math.min(requested, matched.length)}টি)।`;
}

function buildAutoPayload() {
  const title = ($('#auto-title')?.value || '').trim() || 'Accounting Live Quiz';
  const count = Math.min(100, Math.max(1, Number($('#auto-count')?.value || 10)));
  const sec = Math.min(120, Math.max(5, Number($('#auto-sec')?.value || 30)));
  const tiers = $('#auto-tiers')?.value || 'tier';
  const names = $('#auto-names')?.checked ?? true;
  const lateJoin = $('#auto-late')?.checked ?? true;

  const matched = getMatchingBankQuestions();
  if (!matched.length) {
    throw new Error('অন্তত একটি টপিক বেছে নিন যেখানে সক্রিয় প্রশ্ন আছে।');
  }
  const picked = shuffle(matched).slice(0, count);
  const qs = picked.map((row) => ({
    t: row.question,
    o: [row.option_a, row.option_b, row.option_c, row.option_d].map((x) => String(x || '').trim()),
    a: { a: 0, b: 1, c: 2, d: 3 }[row.correct] ?? 0,
    e: row.explanation || '',
    d: sec,
  }));
  return { title, names, tiers, lateJoin, qs };
}

function renderCustomCards() {
  const wrap = $('#q-cards');
  if (!wrap) return;
  if (!customQs.length) {
    wrap.innerHTML = '<div class="empty"><p class="mb-0">এখনো কোনো প্রশ্ন যোগ করা হয়নি। নিচে "+ Add Question" চাপুন।</p></div>';
    return;
  }
  wrap.innerHTML = customQs.map((q, idx) => `
    <div class="qz-qcard" data-qidx="${idx}">
      <div class="qz-qcard-head">
        <b>প্রশ্ন ${idx + 1}</b>
        <div style="display:flex;gap:6px">
          <button type="button" class="btn btn-ghost btn-sm" data-qact="up" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="btn btn-ghost btn-sm" data-qact="down" ${idx === customQs.length - 1 ? 'disabled' : ''}>↓</button>
          <button type="button" class="btn btn-ghost btn-sm" data-qact="del" style="color:var(--danger)">Delete</button>
        </div>
      </div>
      <div class="field">
        <label>প্রশ্ন</label>
        <input class="input" data-qfield="t" value="${esc(q.t)}" placeholder="প্রশ্ন লিখুন…">
      </div>
      <div class="qz-opt-grid">
        ${[0, 1, 2, 3].map((oi) => `
          <div class="field">
            <label>অপশন ${L[oi]}</label>
            <input class="input" data-qopt="${oi}" value="${esc(q.o[oi] || '')}" placeholder="অপশন ${L[oi]}">
          </div>
        `).join('')}
      </div>
      <div class="qz-meta-grid">
        <div class="field">
          <label>সঠিক উত্তর</label>
          <select class="select" data-qfield="a">
            ${[0, 1, 2, 3].map((oi) => `<option value="${oi}"${Number(q.a) === oi ? ' selected' : ''}>অপশন ${L[oi]}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label>সময় (সেকেন্ড)</label>
          <input class="input" type="number" min="5" max="120" data-qfield="d" value="${Number(q.d) || 30}">
        </div>
        <div class="field">
          <label>ব্যাখ্যা (ঐচ্ছিক)</label>
          <input class="input" data-qfield="e" value="${esc(q.e || '')}" placeholder="সঠিক উত্তরের সংক্ষিপ্ত ব্যাখ্যা">
        </div>
      </div>
    </div>
  `).join('');
}

function buildCustomPayload() {
  const title = ($('#cust-title')?.value || '').trim() || 'Accounting Live Quiz';
  const tiers = $('#cust-tiers')?.value || 'tier';
  const names = $('#cust-names')?.checked ?? true;
  const lateJoin = $('#cust-late')?.checked ?? true;

  if (!customQs.length) throw new Error('অন্তত একটি প্রশ্ন যোগ করুন।');
  const qs = customQs.map((q, idx) => {
    const t = String(q.t || '').trim();
    const o = (q.o || []).map((x) => String(x || '').trim());
    if (!t) throw new Error(`প্রশ্ন ${idx + 1}-এর লেখা খালি আছে।`);
    if (o.some((x) => !x)) throw new Error(`প্রশ্ন ${idx + 1}-এর ৪টি অপশনই পূরণ করুন।`);
    return {
      t,
      o,
      a: Number(q.a) || 0,
      e: String(q.e || '').trim(),
      d: Math.min(120, Math.max(5, Number(q.d) || 30)),
    };
  });
  return { title, names, tiers, lateJoin, qs };
}

async function launchQuiz(payload) {
  const { pin: newPin, mode } = await createQuizRoom(payload, await token());
  toast(`Live Quiz তৈরি হয়েছে — PIN: ${newPin}`);
  await run(newPin, mode === 'rt' ? payload : null);
}

function renderSetup() {
  const topicCounts = {};
  for (const q of bankQuestions) {
    topicCounts[q.topic_id] = (topicCounts[q.topic_id] || 0) + 1;
  }

  content.innerHTML = `
    <div id="setup">
      <div id="active-rooms"></div>

      <div class="tabs" role="tablist">
        <button type="button" role="tab" data-tab="auto" aria-selected="${activeTab === 'auto'}">⚡ Auto Quiz (Question Bank থেকে অটো তৈরি)</button>
        <button type="button" role="tab" data-tab="custom" aria-selected="${activeTab === 'custom'}">✏️ Custom Questions (${customQs.length})</button>
      </div>

      <div class="panel" id="tab-auto" ${activeTab === 'auto' ? '' : 'hidden'}>
        <div class="panel-head">
          <div>
            <h2>১ ক্লিকে অটো Live Quiz তৈরি করুন</h2>
            <p class="small muted mb-0">আপনার Question Bank থেকে টপিক ও প্রশ্নের সংখ্যা বেছে নিন — কোনো কোড লিখতে হবে না।</p>
          </div>
        </div>
        <div class="panel-body">
          <div class="settings-grid">
            <div class="field full">
              <label for="auto-title">কুইজের শিরোনাম (Quiz Title)</label>
              <input class="input" id="auto-title" value="Accounting Live Quiz">
            </div>
            <div class="field full">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px">
                <label style="margin:0">টপিক নির্বাচন করুন (Topics)</label>
                <span style="display:flex;gap:10px;font-size:.85rem">
                  <button type="button" class="link-btn" id="topic-all">সব নির্বাচন</button>
                  <button type="button" class="link-btn" id="topic-none">সব বাদ দিন</button>
                </span>
              </div>
              <div class="qz-topic-grid">
                ${topics.length ? topics.map((t) => `
                  <label class="qz-topic-item">
                    <input type="checkbox" name="auto-topic" value="${t.id}" checked>
                    <span>${esc(t.title)}</span>
                    <small>${topicCounts[t.id] || 0} টি</small>
                  </label>
                `).join('') : '<span class="muted small">কোনো টপিক পাওয়া যায়নি (Question Bank খালি)।</span>'}
              </div>
            </div>
            <div class="field">
              <label for="auto-diff">প্রশ্নের ধরন (Difficulty)</label>
              <select class="select" id="auto-diff">
                <option value="">All Levels (সব মিশিয়ে)</option>
                <option value="easy">Easy (জ্ঞানভিত্তিক)</option>
                <option value="practical">Practical (প্রয়োগ/হিসাব)</option>
                <option value="hard">Hard (কঠিন)</option>
              </select>
            </div>
            <div class="field">
              <label for="auto-count">মোট প্রশ্ন সংখ্যা</label>
              <input class="input" type="number" id="auto-count" min="1" max="100" value="10">
            </div>
            <div class="field">
              <label for="auto-sec">প্রতি প্রশ্নে সময়</label>
              <select class="select" id="auto-sec">
                <option value="15">15 সেকেন্ড</option>
                <option value="20">20 সেকেন্ড</option>
                <option value="30" selected>30 সেকেন্ড</option>
                <option value="45">45 সেকেন্ড</option>
                <option value="60">60 সেকেন্ড</option>
                <option value="90">90 সেকেন্ড</option>
              </select>
            </div>
            <div class="field">
              <label for="auto-tiers">পয়েন্ট সিস্টেম</label>
              <select class="select" id="auto-tiers">
                <option value="tier">Speed Tiers (দ্রুত উত্তরে বেশি পয়েন্ট, 50–100)</option>
                <option value="cont">Continuous Speed (প্রতি সেকেন্ড অনুযায়ী 50–100)</option>
              </select>
            </div>
            <div class="field full" style="display:flex;gap:18px;flex-wrap:wrap">
              <label class="check"><input type="checkbox" id="auto-names" checked> লিডারবোর্ডে শিক্ষার্থীর নাম দেখাবে</label>
              <label class="check"><input type="checkbox" id="auto-late" checked> কুইজ শুরু হওয়ার পরও শিক্ষার্থীরা জয়েন করতে পারবে</label>
            </div>
          </div>
          <p class="small muted mt-2 mb-0" id="auto-avail"></p>
          <div class="btn-row mt-3">
            <button type="button" class="btn btn-accent" id="btn-auto-launch">🚀 Auto-Create &amp; Start Live Quiz</button>
            <button type="button" class="btn btn-outline" id="btn-auto-preview">👁 প্রশ্ন প্রিভিউ / এডিট করুন</button>
          </div>
        </div>
      </div>

      <div class="panel" id="tab-custom" ${activeTab === 'custom' ? '' : 'hidden'}>
        <div class="panel-head">
          <div>
            <h2>নিজে প্রশ্ন তৈরি করুন</h2>
            <p class="small muted mb-0">সহজ ফর্মে প্রশ্ন যোগ করুন অথবা Excel থেকে CSV ফাইল আপলোড করুন।</p>
          </div>
          <label class="btn btn-light btn-sm file-btn">
            ${icon('file')} <span>CSV আপলোড</span>
            <input type="file" id="csv-file" accept=".csv,text/csv">
          </label>
        </div>
        <div class="panel-body">
          <div class="settings-grid mb-3">
            <div class="field">
              <label for="cust-title">কুইজের শিরোনাম</label>
              <input class="input" id="cust-title" value="Accounting Live Quiz">
            </div>
            <div class="field">
              <label for="cust-tiers">পয়েন্ট সিস্টেম</label>
              <select class="select" id="cust-tiers">
                <option value="tier">Speed Tiers (50–100)</option>
                <option value="cont">Continuous Speed (50–100)</option>
              </select>
            </div>
            <div class="field full" style="display:flex;gap:18px;flex-wrap:wrap">
              <label class="check"><input type="checkbox" id="cust-names" checked> লিডারবোর্ডে নাম দেখাবে</label>
              <label class="check"><input type="checkbox" id="cust-late" checked> শুরু হওয়ার পরও জয়েন করা যাবে</label>
            </div>
          </div>
          <div id="q-cards"></div>
          <div class="btn-row mt-2">
            <button type="button" class="btn btn-outline" id="btn-add-q">+ Add Question</button>
            <button type="button" class="btn btn-accent" id="btn-cust-launch">🚀 Create Quiz &amp; Get PIN</button>
          </div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-body" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <span class="small muted">আগের চলমান কুইজ খুলতে চাইলে PIN দিন:</span>
            <input class="input" id="pinIn" placeholder="6-digit PIN" maxlength="6" style="width:150px">
            <button type="button" class="btn btn-ghost btn-sm" id="rs">Open Existing</button>
          </div>
          <button type="button" class="btn btn-light btn-sm" id="btn-dl-zip">${icon('download')} Download GitHub Update (.zip)</button>
        </div>
      </div>
    </div>

    <div id="live" hidden>
      <div class="qz-live-bar">
        <div id="bar" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap"></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn btn-ghost btn-sm" id="back-setup">← Quiz Setup</button>
        </div>
      </div>
      <div class="qz-ctl"></div>
      <div class="qz-host" id="scr"></div>
      <div id="rows" class="mt-3"></div>
    </div>
  `;

  updateAutoAvailability();
  renderCustomCards();
}

function updateControls() {
  if (!v) return;
  const ctl = $('.qz-ctl');
  if (!ctl) return;
  const ph = v.ph;
  const hasNext = v.i < v.total - 1;
  const btns = [];
  if (ph === 'lobby') btns.push(['start', '▶ Start Quiz', 'btn-accent']);
  if (ph === 'q' || ph === 'locked') btns.push(['results', 'Show Results', 'btn-primary']);
  if (ph === 'res') {
    btns.push(['board', 'Show Leaderboard', 'btn-outline']);
    if (hasNext) btns.push(['next', 'Next Question →', 'btn-accent']);
  }
  if (ph === 'lb' && hasNext) btns.push(['next', 'Next Question →', 'btn-accent']);
  if (ph !== 'lobby' && ph !== 'end') btns.push(['end', 'End Quiz', 'btn-ghost']);
  btns.push(['names', v.namesOn === false ? 'Show Names (Off)' : 'Hide Names (On)', 'btn-ghost']);
  if (ph !== 'lobby') btns.push(['export', 'Export CSV', 'btn-light']);

  ctl.innerHTML = btns
    .map(([a, l, cls]) => `<button type="button" class="btn ${cls} btn-sm" data-c="${a}">${l}</button>`)
    .join('');
}

const draw = () => {
  const scr = $('#scr');
  const rows = $('#rows');
  if (!scr || !rows) return;
  scr.innerHTML = hostHtml(v, at);
  if (v && v.ph !== lastPhase) {
    lastPhase = v.ph;
    updateControls();
  }
  rows.innerHTML = v?.rows
    ? `<div class="panel"><div class="panel-head"><h2>অংশগ্রহণকারীদের ফলাফল (${v.rows.length})</h2></div><div class="table-wrap"><table class="table"><tr><th>Name</th><th>Mobile</th><th>Answer</th><th>Result</th><th>Time</th><th>Points</th></tr>${v.rows
        .map(
          (r) =>
            `<tr><td>${esc(r.name)}</td><td>${esc(r.mobile)}</td><td>${r.o == null ? '—' : 'ABCDEF'[r.o]}</td><td>${
              r.ok == null ? 'Unanswered' : r.ok ? '✓ Correct' : '✗ Wrong'
            }</td><td>${r.ms == null ? '—' : (r.ms / 1000).toFixed(1) + 's'}</td><td><b>${r.pts}</b></td></tr>`
        )
        .join('')}</table></div></div>`
    : '';
};

const download = (rows) => {
  const csv =
    Object.keys(rows[0] || { name: 1 }).join(',') +
    '\n' +
    rows.map((r) => Object.values(r).map((x) => `"${String(x).replace(/"/g, '""')}"`).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv' }));
  a.download = `quiz-${pin}.csv`;
  a.click();
};

const run = async (p, rtCfg = null) => {
  conn?.close();
  pin = p;
  isRtMode = Boolean(rtCfg);
  v = null;
  lastPhase = '';
  $('#setup').hidden = true;
  $('#live').hidden = false;
  const joinUrl = `${location.origin}/quiz/?pin=${p}${isRtMode ? '&rt=1' : ''}`;
  $('#bar').innerHTML = `
    <span class="badge" style="font-size:1rem">PIN: <b>${esc(p)}</b></span>
    <code style="font-size:.86rem">${esc(joinUrl)}</code>
    <button type="button" class="btn btn-light btn-sm" id="copy-join">${icon('copy')} Copy Link</button>
    <a class="btn btn-ghost btn-sm" href="${esc(joinUrl)}" target="_blank" rel="noopener">${icon('external')} Student View</a>
  `;
  $('.qz-ctl').innerHTML = '<span class="muted small">Connecting…</span>';

  conn = connect(
    p,
    'host',
    await token(),
    (m) => {
      if (m.conn === false && m.handshakeFailed) {
        toast('এই PIN-এর কুইজ পাওয়া যায়নি বা সেশন শেষ হয়েছে।', 'error');
        conn = null;
        $('#live').hidden = true;
        $('#setup').hidden = false;
        refreshActiveRooms();
        return;
      }
      if (m.export) return download(m.export);
      if (m.ph) {
        v = m;
        v.pinText = p;
        at = performance.now();
      }
      draw();
    },
    rtCfg ? { rtCfg } : {}
  );
};

// Event delegation for setup & live screen
content.addEventListener('change', async (e) => {
  const t = e.target;
  if (t.name === 'auto-topic' || t.id === 'auto-diff' || t.id === 'auto-count') {
    updateAutoAvailability();
  }
  const card = t.closest('[data-qidx]');
  if (card) {
    const idx = Number(card.dataset.qidx);
    const q = customQs[idx];
    if (!q) return;
    if (t.dataset.qfield === 't') q.t = t.value;
    else if (t.dataset.qfield === 'a') q.a = Number(t.value);
    else if (t.dataset.qfield === 'd') q.d = Number(t.value) || 30;
    else if (t.dataset.qfield === 'e') q.e = t.value;
    else if (t.dataset.qopt !== undefined) q.o[Number(t.dataset.qopt)] = t.value;
  }
  if (t.id === 'csv-file' && t.files[0]) {
    try {
      const txt = await t.files[0].text();
      const rows = parseCsvLine(txt);
      // Support optional header row
      const start = rows[0] && /question|প্রশ্ন/i.test(rows[0][0]) ? 1 : 0;
      const imported = rows.slice(start).filter((c) => c[0] && c[1] && c[2]).map((c) => ({
        t: c[0],
        o: [c[1] || '', c[2] || '', c[3] || '', c[4] || ''],
        a: Math.max(0, Math.min(3, (Number(c[5]) || 1) - 1)),
        e: c[6] || '',
        d: Math.min(120, Math.max(5, Number(c[7]) || 30)),
      }));
      if (!imported.length) throw new Error('CSV ফাইলে সঠিক ফরম্যাটে কোনো প্রশ্ন পাওয়া যায়নি।');
      customQs = imported;
      renderCustomCards();
      toast(`${imported.length}টি প্রশ্ন CSV থেকে লোড হয়েছে`);
    } catch (err) {
      toast(friendly(err), 'error');
    }
    t.value = '';
  }
});

content.addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'auto-count') updateAutoAvailability();
  const card = t.closest('[data-qidx]');
  if (card) {
    const idx = Number(card.dataset.qidx);
    const q = customQs[idx];
    if (!q) return;
    if (t.dataset.qfield === 't') q.t = t.value;
    else if (t.dataset.qfield === 'e') q.e = t.value;
    else if (t.dataset.qopt !== undefined) q.o[Number(t.dataset.qopt)] = t.value;
  }
});

content.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;

  if (b.dataset.tab) {
    activeTab = b.dataset.tab;
    $$('[data-tab]').forEach((tb) => tb.setAttribute('aria-selected', String(tb.dataset.tab === activeTab)));
    $('#tab-auto').hidden = activeTab !== 'auto';
    $('#tab-custom').hidden = activeTab !== 'custom';
    return;
  }
  if (b.id === 'topic-all') {
    $$('input[name="auto-topic"]').forEach((c) => { c.checked = true; });
    updateAutoAvailability();
    return;
  }
  if (b.id === 'topic-none') {
    $$('input[name="auto-topic"]').forEach((c) => { c.checked = false; });
    updateAutoAvailability();
    return;
  }
  if (b.id === 'refresh-rooms') return refreshActiveRooms();
  if (b.dataset.openPin) return run(b.dataset.openPin);

  if (b.id === 'btn-auto-launch') {
    b.disabled = true;
    const old = b.textContent;
    b.textContent = 'Creating…';
    try {
      await launchQuiz(buildAutoPayload());
    } catch (err) {
      toast(friendly(err), 'error', 6000);
    } finally {
      if (document.body.contains(b)) { b.disabled = false; b.textContent = old; }
    }
    return;
  }

  if (b.id === 'btn-auto-preview') {
    try {
      const payload = buildAutoPayload();
      customQs = payload.qs;
      activeTab = 'custom';
      $$('[data-tab]').forEach((tb) => tb.setAttribute('aria-selected', String(tb.dataset.tab === 'custom')));
      $('#tab-auto').hidden = true;
      $('#tab-custom').hidden = false;
      if ($('#cust-title')) $('#cust-title').value = payload.title;
      $$('[data-tab="custom"]')[0].textContent = `✏️ Custom Questions (${customQs.length})`;
      renderCustomCards();
      toast(`${customQs.length}টি প্রশ্ন এডিট ও রিভিউর জন্য লোড করা হয়েছে`);
    } catch (err) {
      toast(friendly(err), 'error');
    }
    return;
  }

  if (b.id === 'btn-add-q') {
    customQs.push({ t: '', o: ['', '', '', ''], a: 0, e: '', d: 30 });
    renderCustomCards();
    $$('[data-tab="custom"]')[0].textContent = `✏️ Custom Questions (${customQs.length})`;
    return;
  }

  const card = b.closest('[data-qidx]');
  if (card && b.dataset.qact) {
    const idx = Number(card.dataset.qidx);
    if (b.dataset.qact === 'del') customQs.splice(idx, 1);
    else if (b.dataset.qact === 'up' && idx > 0) [customQs[idx - 1], customQs[idx]] = [customQs[idx], customQs[idx - 1]];
    else if (b.dataset.qact === 'down' && idx < customQs.length - 1) [customQs[idx + 1], customQs[idx]] = [customQs[idx], customQs[idx + 1]];
    renderCustomCards();
    $$('[data-tab="custom"]')[0].textContent = `✏️ Custom Questions (${customQs.length})`;
    return;
  }

  if (b.id === 'btn-cust-launch') {
    b.disabled = true;
    const old = b.textContent;
    b.textContent = 'Creating…';
    try {
      await launchQuiz(buildCustomPayload());
    } catch (err) {
      toast(friendly(err), 'error', 6000);
    } finally {
      if (document.body.contains(b)) { b.disabled = false; b.textContent = old; }
    }
    return;
  }

  if (b.id === 'rs') {
    const p = $('#pinIn').value.trim();
    if (!/^\d{6}$/.test(p)) { toast('৬ ডিজিটের সঠিক PIN দিন।', 'error'); return; }
    return run(p);
  }

  if (b.id === 'btn-dl-zip') {
    b.disabled = true;
    try {
      const r = await fetch('/api/quiz/export-zip', { headers: { Authorization: 'Bearer ' + (await token()) } });
      if (!r.ok) throw new Error('Download failed (' + r.status + ')');
      const blob = await r.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'aca-live-quiz-update.zip';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast('ZIP ডাউনলোড শুরু হয়েছে!');
    } catch (err) {
      toast(friendly(err), 'error');
    } finally {
      if (document.body.contains(b)) b.disabled = false;
    }
    return;
  }

  if (b.id === 'copy-join') {
    return copyText(`${location.origin}/quiz/?pin=${pin}${isRtMode ? '&rt=1' : ''}`, 'Join link copied!');
  }

  if (b.id === 'back-setup') {
    conn?.close();
    conn = null;
    v = null;
    lastPhase = '';
    $('#live').hidden = true;
    $('#setup').hidden = false;
    refreshActiveRooms();
    return;
  }

  if (b.dataset.c) {
    conn?.send({ t: b.dataset.c });
  }
});

setInterval(() => v && v.ph === 'q' && draw(), 500);
await loadBankAndRooms();
