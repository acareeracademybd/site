// Admin → Live Quiz: Saved Custom Sets (max 20 Qs) + Live Host Controls (QR, Auto-Answer+Leaderboard, Top-3 Celebration) + Persistent Exam Records.
import { adminInit, toast, copyText, $, $$, esc, icon, friendly, fmtDate, openInfo } from '../admin.js';
import { connect, hostHtml, createQuizRoom, quizRoomsUrl, L } from '../quiz/view.js?v=1.0.4';

const { sb, content } = await adminInit('quiz', 'Live Quiz');
const token = async () => (await sb.auth.getSession()).data.session?.access_token || '';

const MAX_QS = 20;
const BUCKET = 'course-files';
const SETS_PATH = 'live-quiz/sets.json';
const RECORDS_PATH = 'live-quiz/records.json';

const emptyQ = () => ({ t: '', o: ['', '', '', ''], a: 0, e: '', d: 30 });

let savedSets = [];
let examRecords = [];
let activeTab = 'sets';

// Editor state (independent of site Question Bank, strict max 20 Qs)
let editingSetId = null;
let editorTitle = 'Accounting Live Quiz';
let editorTiers = 'tier';
let editorNames = true;
let editorLateJoin = true;
let editorQs = [
  { t: 'Drawings অ্যাকাউন্ট কোন ধরনের?', o: ['সম্পদ', 'মালিকানাস্বত্ব', 'আয়', 'দায়'], a: 1, e: 'Drawings মূলধন (Capital) কমায়, তাই এটি মালিকানাস্বত্ব।', d: 30 },
];

// Live host state
let conn = null;
let v = null;
let at = 0;
let pin = '';
let isRtMode = false;
let lastPhase = '';
const savedRecordPins = new Set();
const cancelledPins = new Set();

const PHASE_LABEL = {
  lobby: 'Lobby (অপেক্ষমাণ)',
  q: 'Question Live',
  locked: 'Time Up',
  res: 'Answer & Leaderboard',
  lb: 'Leaderboard',
  end: 'Final Celebration',
};

function confirmDialog({ title, message, confirmLabel = 'নিশ্চিত করুন', danger = true }) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'admin-modal';
    dlg.style.width = 'min(440px, calc(100% - 24px))';
    dlg.innerHTML = `<div style="display:flex;flex-direction:column">
      <div class="modal-head">
        <h2>${esc(title)}</h2>
        <button type="button" class="icon-btn" data-no aria-label="Close">${icon('x')}</button>
      </div>
      <div class="modal-body" style="display:block">
        <p style="margin:0;font-size:1rem;line-height:1.55">${esc(message)}</p>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn btn-ghost" data-no>না, থাকুক</button>
        <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-yes>${esc(confirmLabel)}</button>
      </div>
    </div>`;
    document.body.appendChild(dlg);
    const done = (val) => {
      dlg.close();
      dlg.remove();
      resolve(val);
    };
    $$('[data-no]', dlg).forEach((b) => b.addEventListener('click', () => done(false)));
    dlg.querySelector('[data-yes]').addEventListener('click', () => done(true));
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); done(false); });
    dlg.showModal();
  });
}

async function readJson(path, fallback) {
  try {
    const { data, error } = await sb.storage.from(BUCKET).download(path);
    if (error || !data) return fallback;
    const parsed = JSON.parse(await data.text());
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

async function writeJson(path, arr) {
  const blob = new Blob([JSON.stringify(arr)], { type: 'application/json' });
  const { error } = await sb.storage.from(BUCKET).upload(path, blob, {
    upsert: true,
    cacheControl: '0',
    contentType: 'application/json',
  });
  if (error) throw error;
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

function normalizeQs(qs) {
  return (qs || []).slice(0, MAX_QS).map((q) => ({
    t: String(q.t || '').trim(),
    o: [0, 1, 2, 3].map((i) => String(q.o?.[i] || '').trim()),
    a: Math.max(0, Math.min(3, Number(q.a) || 0)),
    e: String(q.e || '').trim(),
    d: Math.min(120, Math.max(5, Number(q.d) || 30)),
  }));
}

function syncEditorMetaFromDom() {
  if ($('#cust-title')) editorTitle = $('#cust-title').value;
  if ($('#cust-tiers')) editorTiers = $('#cust-tiers').value;
  if ($('#cust-names')) editorNames = $('#cust-names').checked;
  if ($('#cust-late')) editorLateJoin = $('#cust-late').checked;
}

function loadSetIntoEditor(setObj) {
  if (setObj) {
    editingSetId = setObj.id;
    editorTitle = setObj.title || 'Accounting Live Quiz';
    editorTiers = setObj.tiers === 'cont' ? 'cont' : 'tier';
    editorNames = setObj.names !== false;
    editorLateJoin = setObj.lateJoin !== false;
    editorQs = normalizeQs(setObj.qs);
    if (!editorQs.length) editorQs = [emptyQ()];
  } else {
    editingSetId = null;
    editorTitle = 'New Live Exam Set';
    editorTiers = 'tier';
    editorNames = true;
    editorLateJoin = true;
    editorQs = [emptyQ()];
  }
}

function buildPayloadFromEditor() {
  syncEditorMetaFromDom();
  const title = String(editorTitle || '').trim() || 'Accounting Live Quiz';
  if (!editorQs.length) throw new Error('অন্তত ১টি প্রশ্ন যোগ করুন।');
  if (editorQs.length > MAX_QS) throw new Error(`একটি কুইজে সর্বোচ্চ ${MAX_QS}টি প্রশ্ন রাখা যাবে।`);

  const qs = editorQs.map((q, idx) => {
    const t = String(q.t || '').trim();
    const o = (q.o || []).map((x) => String(x || '').trim());
    if (!t) throw new Error(`প্রশ্ন ${idx + 1}-এর লেখা খালি আছে।`);
    if (o.some((x) => !x)) throw new Error(`প্রশ্ন ${idx + 1}-এর ৪টি অপশনই পূরণ করুন।`);
    return {
      t,
      o,
      a: Math.max(0, Math.min(3, Number(q.a) || 0)),
      e: String(q.e || '').trim(),
      d: Math.min(120, Math.max(5, Number(q.d) || 30)),
    };
  });
  return { title, names: editorNames, tiers: editorTiers, lateJoin: editorLateJoin, qs };
}

function buildPayloadFromSet(setObj) {
  const qs = normalizeQs(setObj.qs);
  if (!qs.length) throw new Error('এই সেটে কোনো প্রশ্ন নেই।');
  return {
    title: String(setObj.title || 'Accounting Live Quiz').trim(),
    names: setObj.names !== false,
    tiers: setObj.tiers === 'cont' ? 'cont' : 'tier',
    lateJoin: setObj.lateJoin !== false,
    qs,
  };
}

function renderCustomCards() {
  const wrap = $('#q-cards');
  const countLbl = $('#editor-q-count');
  const addBtn = $('#btn-add-q');
  const tabBtn = $$('[data-tab="editor"]')[0];
  if (countLbl) countLbl.textContent = `প্রশ্ন: ${editorQs.length} / ${MAX_QS}`;
  if (addBtn) {
    addBtn.disabled = editorQs.length >= MAX_QS;
    addBtn.textContent = editorQs.length >= MAX_QS
      ? `সর্বোচ্চ ${MAX_QS}টি প্রশ্ন পূর্ণ হয়েছে`
      : `+ প্রশ্ন যোগ করুন (${editorQs.length}/${MAX_QS})`;
  }
  if (tabBtn) tabBtn.textContent = `✏️ প্রশ্ন সেট তৈরি / এডিট (${editorQs.length}/${MAX_QS})`;
  if (!wrap) return;

  if (!editorQs.length) {
    wrap.innerHTML = '<div class="empty"><p class="mb-0">এখনো কোনো প্রশ্ন যোগ করা হয়নি। নিচে "+ প্রশ্ন যোগ করুন" চাপুন।</p></div>';
    return;
  }

  wrap.innerHTML = editorQs.map((q, idx) => `
    <div class="qz-qcard" data-qidx="${idx}">
      <div class="qz-qcard-head">
        <b>প্রশ্ন ${idx + 1}</b>
        <div style="display:flex;gap:6px">
          <button type="button" class="btn btn-ghost btn-sm" data-qact="up" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="btn btn-ghost btn-sm" data-qact="down" ${idx === editorQs.length - 1 ? 'disabled' : ''}>↓</button>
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

function setsPanelHtml() {
  if (!savedSets.length) {
    return `<div class="empty">
      <p class="mb-2">এখনো কোনো কাস্টম প্রশ্ন সেট সেভ করা নেই।</p>
      <button type="button" class="btn btn-primary btn-sm" id="btn-new-set-empty">+ প্রথম প্রশ্ন সেট তৈরি করুন</button>
    </div>`;
  }
  return `<div class="qz-set-grid">
    ${savedSets.map((s) => `
      <div class="qz-set-card">
        <div class="qz-set-top">
          <div>
            <h3>${esc(s.title)}</h3>
            <div class="qz-set-meta">
              <span class="badge badge-success">${s.qs?.length || 0} / ${MAX_QS} প্রশ্ন</span>
              <span>${s.tiers === 'cont' ? 'Continuous Speed' : 'Speed Tiers'}</span>
              <span>${s.updatedAt ? fmtDate(s.updatedAt) : ''}</span>
            </div>
          </div>
        </div>
        <div class="qz-set-actions">
          <button type="button" class="btn btn-accent btn-sm" data-start-set="${esc(s.id)}">▶ লাইভ এক্সাম শুরু</button>
          <button type="button" class="btn btn-outline btn-sm" data-edit-set="${esc(s.id)}">${icon('edit')} এডিট</button>
          <button type="button" class="btn btn-ghost btn-sm" data-dup-set="${esc(s.id)}">${icon('copy')} কপি</button>
          <button type="button" class="btn btn-danger-outline btn-sm" data-del-set="${esc(s.id)}" style="margin-left:auto">${icon('trash')} ডিলিট</button>
        </div>
      </div>
    `).join('')}
  </div>`;
}

function recordsPanelHtml() {
  if (!examRecords.length) {
    return '<div class="empty"><p class="mb-0">এখনো কোনো এক্সাম রেকর্ড সংরক্ষিত হয়নি। লাইভ এক্সাম শেষ হলেই অংশগ্রহণকারীদের স্কোর ও তথ্য এখানে সেভ হবে।</p></div>';
  }
  return `<div class="table-wrap"><table class="table">
    <thead>
      <tr>
        <th>তারিখ</th>
        <th>এক্সামের শিরোনাম</th>
        <th>অংশগ্রহণকারী</th>
        <th>সর্বোচ্চ স্কোরার</th>
        <th class="actions-cell">অ্যাকশন</th>
      </tr>
    </thead>
    <tbody>
      ${examRecords.map((r) => {
        const top = r.participants?.[0];
        const dt = r.date ? new Date(r.date).toLocaleString('bn-BD', { dateStyle: 'medium', timeStyle: 'short' }) : '—';
        return `<tr>
          <td>${esc(dt)}</td>
          <td><b>${esc(r.title)}</b><small>PIN: ${esc(r.pin)} · ${r.totalQuestions || 0} প্রশ্ন</small></td>
          <td><span class="badge">${r.participantsCount ?? (r.participants?.length || 0)} জন</span></td>
          <td>${top ? `${esc(top.name)} <small>${top.score} pts (${top.accuracy}%)</small>` : '—'}</td>
          <td class="actions-cell">
            <div class="actions">
              <button type="button" class="btn btn-light btn-sm" data-view-rec="${esc(r.id)}">${icon('eye')} বিস্তারিত</button>
              <button type="button" class="btn btn-outline btn-sm" data-csv-rec="${esc(r.id)}">${icon('download')} CSV</button>
              <button type="button" class="icon-btn danger" data-del-rec="${esc(r.id)}" title="রেকর্ড ডিলিট করুন">${icon('trash')}</button>
            </div>
          </td>
        </tr>`;
      }).join('')}
    </tbody>
  </table></div>`;
}

function renderSetup() {
  content.innerHTML = `
    <div id="setup">
      <div id="active-rooms"></div>

      <div class="tabs" role="tablist">
        <button type="button" role="tab" data-tab="sets" aria-selected="${activeTab === 'sets'}">📚 সেভ করা প্রশ্ন সেট (${savedSets.length})</button>
        <button type="button" role="tab" data-tab="editor" aria-selected="${activeTab === 'editor'}">✏️ প্রশ্ন সেট তৈরি / এডিট (${editorQs.length}/${MAX_QS})</button>
        <button type="button" role="tab" data-tab="records" aria-selected="${activeTab === 'records'}">📊 এক্সাম রেকর্ড (${examRecords.length})</button>
      </div>

      <div class="panel" id="tab-sets" ${activeTab === 'sets' ? '' : 'hidden'}>
        <div class="panel-head">
          <div>
            <h2>সংরক্ষিত লাইভ এক্সাম সেটসমূহ</h2>
            <p class="small muted mb-0">আগে থেকে তৈরি করা আপনার নিজস্ব প্রশ্ন সেট (প্রতি সেটে সর্বোচ্চ ${MAX_QS}টি প্রশ্ন)।</p>
          </div>
          <button type="button" class="btn btn-primary btn-sm" id="btn-new-set">+ নতুন সেট তৈরি</button>
        </div>
        <div class="panel-body">${setsPanelHtml()}</div>
      </div>

      <div class="panel" id="tab-editor" ${activeTab === 'editor' ? '' : 'hidden'}>
        <div class="panel-head">
          <div>
            <h2>${editingSetId ? 'প্রশ্ন সেট এডিট করুন' : 'নতুন কাস্টম প্রশ্ন সেট তৈরি করুন'}</h2>
            <p class="small muted mb-0">এই প্রশ্নগুলো সম্পূর্ণ কাস্টম — সাইটের Question Bank-এর সাথে কোনো সম্পর্ক নেই। সর্বোচ্চ <b>${MAX_QS}টি</b> প্রশ্ন।</p>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <span class="badge" id="editor-q-count">প্রশ্ন: ${editorQs.length} / ${MAX_QS}</span>
            <label class="btn btn-light btn-sm file-btn">
              ${icon('file')} <span>CSV আপলোড</span>
              <input type="file" id="csv-file" accept=".csv,text/csv">
            </label>
          </div>
        </div>
        <div class="panel-body">
          <div class="settings-grid mb-3">
            <div class="field">
              <label for="cust-title">এক্সামের শিরোনাম</label>
              <input class="input" id="cust-title" value="${esc(editorTitle)}" placeholder="যেমন: Accounting Live Exam - Batch 12">
            </div>
            <div class="field">
              <label for="cust-tiers">পয়েন্ট সিস্টেম</label>
              <select class="select" id="cust-tiers">
                <option value="tier"${editorTiers === 'tier' ? ' selected' : ''}>Speed Tiers (দ্রুত উত্তরে বেশি পয়েন্ট, 50–100)</option>
                <option value="cont"${editorTiers === 'cont' ? ' selected' : ''}>Continuous Speed (প্রতি সেকেন্ড অনুযায়ী 50–100)</option>
              </select>
            </div>
            <div class="field full" style="display:flex;gap:18px;flex-wrap:wrap">
              <label class="check"><input type="checkbox" id="cust-names"${editorNames ? ' checked' : ''}> লিডারবোর্ডে শিক্ষার্থীর নাম দেখাবে</label>
              <label class="check"><input type="checkbox" id="cust-late"${editorLateJoin ? ' checked' : ''}> এক্সাম শুরু হওয়ার পরও জয়েন করা যাবে</label>
            </div>
          </div>
          <div id="q-cards"></div>
          <div class="btn-row mt-2">
            <button type="button" class="btn btn-outline" id="btn-add-q">+ প্রশ্ন যোগ করুন (${editorQs.length}/${MAX_QS})</button>
            <button type="button" class="btn btn-primary" id="btn-save-set">💾 সেট সেভ করুন</button>
            <button type="button" class="btn btn-accent" id="btn-cust-launch">🚀 সেভ করে লাইভ এক্সাম শুরু করুন</button>
          </div>
        </div>
      </div>

      <div class="panel" id="tab-records" ${activeTab === 'records' ? '' : 'hidden'}>
        <div class="panel-head">
          <div>
            <h2>এক্সাম রেকর্ড ও ফলাফল আর্কাইভ</h2>
            <p class="small muted mb-0">অংশগ্রহণকারী শিক্ষার্থীদের নাম, মোবাইল নম্বর ও স্কোর রেকর্ড — ডাউনলোড বা ডিলিট করা যাবে।</p>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-refresh-records">${icon('refresh')} রিফ্রেশ</button>
        </div>
        <div class="panel-body">${recordsPanelHtml()}</div>
      </div>

      <div class="panel">
        <div class="panel-body" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <span class="small muted">আগের চলমান এক্সাম খুলতে চাইলে PIN দিন:</span>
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
      </div>
      <div class="qz-ctl"></div>
      <div class="qz-host" id="scr"></div>
      <div id="rows" class="mt-3"></div>
    </div>
  `;

  renderCustomCards();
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
      <div class="panel-head"><h2>চলমান লাইভ এক্সাম (${list.length})</h2><button type="button" class="btn btn-ghost btn-sm" id="refresh-rooms">Refresh</button></div>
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

async function loadAllData() {
  const [sets, recs] = await Promise.all([
    readJson(SETS_PATH, []),
    readJson(RECORDS_PATH, []),
  ]);
  savedSets = sets;
  examRecords = recs;
  renderSetup();
  refreshActiveRooms();
}

async function saveCurrentEditorSet() {
  const payload = buildPayloadFromEditor();
  const now = new Date().toISOString();
  if (editingSetId) {
    const idx = savedSets.findIndex((s) => s.id === editingSetId);
    const updated = { id: editingSetId, ...payload, updatedAt: now };
    if (idx >= 0) savedSets[idx] = updated;
    else savedSets.unshift(updated);
  } else {
    editingSetId = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
    savedSets.unshift({ id: editingSetId, ...payload, updatedAt: now });
  }
  await writeJson(SETS_PATH, savedSets);
  return payload;
}

async function persistFinalExamRecord(viewState) {
  if (!pin || cancelledPins.has(pin) || savedRecordPins.has(pin)) return;
  const rows = viewState?.finalRows;
  if (!Array.isArray(rows) || !rows.length) return;
  savedRecordPins.add(pin);
  const record = {
    id: crypto.randomUUID ? crypto.randomUUID() : `${pin}-${Date.now()}`,
    pin,
    title: viewState.title || 'Live Exam',
    date: new Date().toISOString(),
    totalQuestions: Math.max(1, (viewState.i ?? 0) + 1),
    participantsCount: rows.length,
    participants: rows,
  };
  examRecords.unshift(record);
  try {
    await writeJson(RECORDS_PATH, examRecords);
    toast('এক্সাম রেকর্ড সফলভাবে সংরক্ষিত হয়েছে!');
  } catch (err) {
    savedRecordPins.delete(pin);
    toast('রেকর্ড সেভ করতে সমস্যা হয়েছে: ' + friendly(err), 'error', 6000);
  }
}

async function launchQuiz(payload) {
  const { pin: newPin, mode } = await createQuizRoom(payload, await token());
  toast(`লাইভ এক্সাম তৈরি হয়েছে — PIN: ${newPin}`);
  await run(newPin, mode === 'rt' ? payload : null);
}

function updateControls() {
  if (!v) return;
  const ctl = $('.qz-ctl');
  if (!ctl) return;
  const ph = v.ph;
  const hasNext = v.i < v.total - 1;
  const btns = [];

  if (ph === 'lobby') btns.push(['start', '▶ এক্সাম শুরু করুন', 'btn-accent']);
  if (ph === 'q' || ph === 'locked') btns.push(['results', 'এখনই উত্তর দেখান', 'btn-primary']);
  if (ph === 'res' || ph === 'lb') {
    if (hasNext) btns.push(['next', 'পরবর্তী প্রশ্ন →', 'btn-accent']);
    else btns.push(['end', '🏆 চূড়ান্ত ফলাফল ও উৎসব', 'btn-accent']);
  }
  if (ph !== 'end') {
    btns.push(['names', v.namesOn === false ? 'নাম: লুকানো (চালু করুন)' : 'নাম: দেখাচ্ছে (লুকান)', 'btn-ghost']);
  }
  if (ph !== 'lobby') {
    btns.push(['export', '⬇ CSV ডাউনলোড', 'btn-light']);
  }

  const dangerBtn = ph === 'end'
    ? '<button type="button" class="btn btn-danger btn-sm" id="btn-close-celebration">✖ সেলিব্রেশন বন্ধ করুন</button>'
    : '<button type="button" class="btn btn-danger btn-sm" id="btn-cancel-exam">✖ এক্সাম বাতিল (Cancel)</button>';

  ctl.innerHTML = `
    <div class="qz-ctl-main">
      ${btns.map(([a, l, cls]) => `<button type="button" class="btn ${cls} btn-sm" data-c="${a}">${l}</button>`).join('')}
    </div>
    <div class="qz-ctl-danger">
      ${dangerBtn}
    </div>
  `;
}

const draw = () => {
  const scr = $('#scr');
  const rows = $('#rows');
  if (!scr || !rows) return;
  scr.innerHTML = hostHtml(v, at);
  if (v && v.ph !== lastPhase) {
    lastPhase = v.ph;
    updateControls();
    if (v.ph === 'end') {
      persistFinalExamRecord(v);
    }
  }
  if (v?.ph === 'end' && v.finalRows?.length) {
    rows.innerHTML = `<div class="panel">
      <div class="panel-head"><h2>চূড়ান্ত স্কোর শীট (${v.finalRows.length} জন)</h2></div>
      <div class="table-wrap"><table class="table">
        <tr><th>Rank</th><th>Name</th><th>Mobile</th><th>Score</th><th>Correct</th><th>Wrong</th><th>Missed</th><th>Accuracy</th><th>Time</th></tr>
        ${v.finalRows.map((r) => `<tr>
          <td><b>#${r.rank}</b></td>
          <td>${esc(r.name)}</td>
          <td>${esc(r.mobile)}</td>
          <td><b>${r.score}</b></td>
          <td>${r.correct}</td>
          <td>${r.wrong}</td>
          <td>${r.unanswered}</td>
          <td>${r.accuracy}%</td>
          <td>${r.totalTimeSec}s</td>
        </tr>`).join('')}
      </table></div>
    </div>`;
  } else if (v?.rows) {
    rows.innerHTML = `<div class="panel"><div class="panel-head"><h2>এই প্রশ্নের ফলাফল (${v.rows.length} জন)</h2></div><div class="table-wrap"><table class="table"><tr><th>Name</th><th>Mobile</th><th>Answer</th><th>Result</th><th>Time</th><th>Points</th></tr>${v.rows
      .map(
        (r) =>
          `<tr><td>${esc(r.name)}</td><td>${esc(r.mobile)}</td><td>${r.o == null ? '—' : 'ABCDEF'[r.o]}</td><td>${
            r.ok == null ? 'মিস করেছে' : r.ok ? '✓ সঠিক' : '✗ ভুল'
          }</td><td>${r.ms == null ? '—' : (r.ms / 1000).toFixed(1) + 's'}</td><td><b>${r.pts}</b></td></tr>`
      )
      .join('')}</table></div></div>`;
  } else {
    rows.innerHTML = '';
  }
};

const downloadCsv = (rows, filename) => {
  if (!rows?.length) {
    toast('ডাউনলোড করার মতো কোনো ডেটা নেই।', 'error');
    return;
  }
  const csv =
    Object.keys(rows[0]).join(',') +
    '\n' +
    rows.map((r) => Object.values(r).map((x) => `"${String(x ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }));
  a.download = filename || `exam-${pin}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};

let drawTimer = null;
const scheduleDraw = () => {
  if (!v) return;
  if (v.ph !== lastPhase) {
    clearTimeout(drawTimer);
    drawTimer = null;
    return draw();
  }
  if (!drawTimer) {
    drawTimer = setTimeout(() => {
      drawTimer = null;
      draw();
    }, 250);
  }
};

const run = async (p, rtCfg = null) => {
  conn?.close();
  clearTimeout(drawTimer);
  drawTimer = null;
  pin = p;
  isRtMode = Boolean(rtCfg);
  v = null;
  lastPhase = '';
  cancelledPins.delete(p);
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
        toast('এই PIN-এর এক্সাম পাওয়া যায়নি বা সেশন শেষ হয়েছে।', 'error');
        conn = null;
        $('#live').hidden = true;
        $('#setup').hidden = false;
        refreshActiveRooms();
        return;
      }
      if (m.export) return downloadCsv(m.export, `exam-${pin}.csv`);
      if (m.ph) {
        v = m;
        v.pinText = p;
        v.joinUrl = joinUrl;
        at = performance.now();
        return scheduleDraw();
      }
      draw();
    },
    rtCfg ? { rtCfg } : {}
  );
};

function returnToSetup() {
  conn?.close();
  conn = null;
  v = null;
  lastPhase = '';
  renderSetup();
  refreshActiveRooms();
}

// Event delegation for setup & live screen
content.addEventListener('change', async (e) => {
  const t = e.target;
  if (t.id === 'cust-title' || t.id === 'cust-tiers' || t.id === 'cust-names' || t.id === 'cust-late') {
    syncEditorMetaFromDom();
  }
  const card = t.closest('[data-qidx]');
  if (card) {
    const idx = Number(card.dataset.qidx);
    const q = editorQs[idx];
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
      const start = rows[0] && /question|প্রশ্ন/i.test(rows[0][0]) ? 1 : 0;
      const parsed = rows.slice(start).filter((c) => c[0] && c[1] && c[2]).map((c) => ({
        t: c[0],
        o: [c[1] || '', c[2] || '', c[3] || '', c[4] || ''],
        a: Math.max(0, Math.min(3, (Number(c[5]) || 1) - 1)),
        e: c[6] || '',
        d: Math.min(120, Math.max(5, Number(c[7]) || 30)),
      }));
      if (!parsed.length) throw new Error('CSV ফাইলে সঠিক ফরম্যাটে কোনো প্রশ্ন পাওয়া যায়নি।');
      const over = parsed.length > MAX_QS;
      editorQs = parsed.slice(0, MAX_QS);
      renderCustomCards();
      toast(
        over
          ? `CSV থেকে প্রথম ${MAX_QS}টি প্রশ্ন নেওয়া হয়েছে (সর্বোচ্চ সীমা ${MAX_QS})`
          : `${editorQs.length}টি প্রশ্ন CSV থেকে লোড হয়েছে`
      );
    } catch (err) {
      toast(friendly(err), 'error');
    }
    t.value = '';
  }
});

content.addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'cust-title') editorTitle = t.value;
  const card = t.closest('[data-qidx]');
  if (card) {
    const idx = Number(card.dataset.qidx);
    const q = editorQs[idx];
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
    syncEditorMetaFromDom();
    activeTab = b.dataset.tab;
    $$('[data-tab]').forEach((tb) => tb.setAttribute('aria-selected', String(tb.dataset.tab === activeTab)));
    $('#tab-sets').hidden = activeTab !== 'sets';
    $('#tab-editor').hidden = activeTab !== 'editor';
    $('#tab-records').hidden = activeTab !== 'records';
    return;
  }

  if (b.id === 'btn-new-set' || b.id === 'btn-new-set-empty') {
    loadSetIntoEditor(null);
    activeTab = 'editor';
    renderSetup();
    return;
  }

  if (b.dataset.startSet) {
    const setObj = savedSets.find((s) => s.id === b.dataset.startSet);
    if (!setObj) return;
    b.disabled = true;
    try {
      await launchQuiz(buildPayloadFromSet(setObj));
    } catch (err) {
      toast(friendly(err), 'error', 6000);
    } finally {
      if (document.body.contains(b)) b.disabled = false;
    }
    return;
  }

  if (b.dataset.editSet) {
    const setObj = savedSets.find((s) => s.id === b.dataset.editSet);
    if (!setObj) return;
    loadSetIntoEditor(setObj);
    activeTab = 'editor';
    renderSetup();
    return;
  }

  if (b.dataset.dupSet) {
    const setObj = savedSets.find((s) => s.id === b.dataset.dupSet);
    if (!setObj) return;
    const copy = {
      ...setObj,
      id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
      title: setObj.title + ' (Copy)',
      updatedAt: new Date().toISOString(),
      qs: normalizeQs(setObj.qs),
    };
    savedSets.unshift(copy);
    try {
      await writeJson(SETS_PATH, savedSets);
      renderSetup();
      toast('সেট কপি করা হয়েছে');
    } catch (err) {
      toast(friendly(err), 'error');
    }
    return;
  }

  if (b.dataset.delSet) {
    const setObj = savedSets.find((s) => s.id === b.dataset.delSet);
    if (!setObj) return;
    const ok = await confirmDialog({
      title: 'প্রশ্ন সেট ডিলিট করুন',
      message: `"${setObj.title}" সেটটি স্থায়ীভাবে ডিলিট করতে চান?`,
      confirmLabel: 'হ্যাঁ, ডিলিট করুন',
    });
    if (!ok) return;
    savedSets = savedSets.filter((s) => s.id !== setObj.id);
    try {
      await writeJson(SETS_PATH, savedSets);
      renderSetup();
      toast('প্রশ্ন সেট ডিলিট করা হয়েছে');
    } catch (err) {
      toast(friendly(err), 'error');
    }
    return;
  }

  if (b.id === 'btn-add-q') {
    if (editorQs.length >= MAX_QS) {
      toast(`একটি কুইজে সর্বোচ্চ ${MAX_QS}টি প্রশ্ন রাখা যাবে।`, 'error');
      return;
    }
    editorQs.push(emptyQ());
    renderCustomCards();
    return;
  }

  const card = b.closest('[data-qidx]');
  if (card && b.dataset.qact) {
    const idx = Number(card.dataset.qidx);
    if (b.dataset.qact === 'del') editorQs.splice(idx, 1);
    else if (b.dataset.qact === 'up' && idx > 0) [editorQs[idx - 1], editorQs[idx]] = [editorQs[idx], editorQs[idx - 1]];
    else if (b.dataset.qact === 'down' && idx < editorQs.length - 1) [editorQs[idx + 1], editorQs[idx]] = [editorQs[idx], editorQs[idx + 1]];
    renderCustomCards();
    return;
  }

  if (b.id === 'btn-save-set') {
    b.disabled = true;
    try {
      await saveCurrentEditorSet();
      toast('প্রশ্ন সেট সফলভাবে সেভ হয়েছে!');
      activeTab = 'sets';
      renderSetup();
    } catch (err) {
      toast(friendly(err), 'error', 6000);
    } finally {
      if (document.body.contains(b)) b.disabled = false;
    }
    return;
  }

  if (b.id === 'btn-cust-launch') {
    b.disabled = true;
    const old = b.textContent;
    b.textContent = 'Starting…';
    try {
      const payload = await saveCurrentEditorSet();
      await launchQuiz(payload);
    } catch (err) {
      toast(friendly(err), 'error', 6000);
    } finally {
      if (document.body.contains(b)) { b.disabled = false; b.textContent = old; }
    }
    return;
  }

  if (b.id === 'btn-refresh-records') {
    b.disabled = true;
    try {
      examRecords = await readJson(RECORDS_PATH, []);
      renderSetup();
      toast('রেকর্ড আপডেট করা হয়েছে');
    } finally {
      if (document.body.contains(b)) b.disabled = false;
    }
    return;
  }

  if (b.dataset.viewRec) {
    const rec = examRecords.find((r) => r.id === b.dataset.viewRec);
    if (!rec) return;
    const rows = rec.participants || [];
    const html = rows.length
      ? `<div class="table-wrap"><table class="table">
          <thead><tr><th>Rank</th><th>Name</th><th>Mobile</th><th>Score</th><th>Correct</th><th>Wrong</th><th>Missed</th><th>Accuracy</th><th>Time</th></tr></thead>
          <tbody>${rows.map((r) => `<tr>
            <td><b>#${r.rank}</b></td>
            <td>${esc(r.name)}</td>
            <td>${esc(r.mobile)}</td>
            <td><b>${r.score}</b></td>
            <td>${r.correct}</td>
            <td>${r.wrong}</td>
            <td>${r.unanswered ?? 0}</td>
            <td>${r.accuracy}%</td>
            <td>${r.totalTimeSec}s</td>
          </tr>`).join('')}</tbody>
        </table></div>`
      : '<p class="muted">কোনো অংশগ্রহণকারীর তথ্য নেই।</p>';
    openInfo(`${rec.title} (PIN: ${rec.pin})`, html, { wide: true });
    return;
  }

  if (b.dataset.csvRec) {
    const rec = examRecords.find((r) => r.id === b.dataset.csvRec);
    if (!rec) return;
    downloadCsv(rec.participants || [], `exam-record-${rec.pin}.csv`);
    return;
  }

  if (b.dataset.delRec) {
    const rec = examRecords.find((r) => r.id === b.dataset.delRec);
    if (!rec) return;
    const ok = await confirmDialog({
      title: 'এক্সাম রেকর্ড ডিলিট করুন',
      message: `"${rec.title}" (PIN: ${rec.pin})-এর সম্পূর্ণ ফলাফল রেকর্ড ডিলিট করতে চান?`,
      confirmLabel: 'হ্যাঁ, ডিলিট করুন',
    });
    if (!ok) return;
    examRecords = examRecords.filter((r) => r.id !== rec.id);
    try {
      await writeJson(RECORDS_PATH, examRecords);
      renderSetup();
      toast('এক্সাম রেকর্ড ডিলিট করা হয়েছে');
    } catch (err) {
      toast(friendly(err), 'error');
    }
    return;
  }

  if (b.id === 'refresh-rooms') return refreshActiveRooms();
  if (b.dataset.openPin) return run(b.dataset.openPin);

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

  if (b.id === 'btn-cancel-exam') {
    const ok = await confirmDialog({
      title: 'লাইভ এক্সাম বাতিল করবেন?',
      message: 'আপনি কি নিশ্চিতভাবে এই লাইভ এক্সামটি বাতিল করতে চান? চলমান সেশন বন্ধ হয়ে যাবে।',
      confirmLabel: 'হ্যাঁ, বাতিল করুন',
    });
    if (!ok) return;
    cancelledPins.add(pin);
    conn?.send({ t: 'end' });
    setTimeout(() => {
      returnToSetup();
      toast('লাইভ এক্সাম বাতিল করা হয়েছে');
    }, 250);
    return;
  }

  if (b.id === 'btn-close-celebration') {
    const ok = await confirmDialog({
      title: 'সেলিব্রেশন বন্ধ করবেন?',
      message: 'আপনি কি নিশ্চিতভাবে বিজয়ী উৎসব বন্ধ করে সেটআপ পেজে ফিরে যেতে চান?',
      confirmLabel: 'হ্যাঁ, বন্ধ করুন',
      danger: false,
    });
    if (!ok) return;
    returnToSetup();
    return;
  }

  if (b.dataset.c) {
    conn?.send({ t: b.dataset.c });
  }
});

setInterval(() => v && v.ph === 'q' && draw(), 500);
await loadAllData();
