// claude-desk front end. Talks to server.py over /api and one WebSocket.
'use strict';
// append() that skips null/false, so optional bits can be written inline
const _append = Element.prototype.append;
Element.prototype.append = function (...k) { return _append.apply(this, k.flat().filter(x => x != null && x !== false)); };
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = MD.esc;
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}
async function api(path, opts = {}) {
  const o = { ...opts };
  if (o.body && typeof o.body !== 'string') { o.body = JSON.stringify(o.body); o.headers = { 'Content-Type': 'application/json' }; }
  let r;
  try { r = await fetch(path, o); } catch (e) { throw new Error('claude-desk server is not answering (is it running?)'); }
  let j = null;
  try { j = await r.json(); } catch { }
  if (!r.ok) { const e = new Error((j && (j.text || j.error)) || `HTTP ${r.status}`); e.status = r.status; e.data = j; throw e; }
  return j;
}
function toast(msg, kind = '', ms = 3500) {
  const t = h('div', { class: 'toast ' + kind }, msg);
  $('#toasts').append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, ms);
}
const ago = t => {
  if (!t) return '';
  const s = (Date.now() - (t > 1e12 ? t : t * 1000)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400) return Math.floor(s / 3600) + ' h ago';
  return Math.floor(s / 86400) + ' d ago';
};
const fmtSize = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const base = p => (p || '').split('/').filter(Boolean).pop() || p;
const tildify = p => S.info.home && p && p.startsWith(S.info.home) ? '~' + p.slice(S.info.home.length) : p;
const copy = t => navigator.clipboard.writeText(t).then(() => toast('Copied', 'ok', 1200));

const MODELS = [['', 'Model: default'], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku'], ['fable', 'Fable'],
  ['claude-opus-5-5', 'Opus 5.5'], ['claude-sonnet-5-5', 'Sonnet 5.5'], ['claude-haiku-5-5', 'Haiku 5.5'], ['claude-fable-5-2', 'Fable 5.2']];
const MODES = [['default', 'Ask before tools'], ['acceptEdits', 'Accept edits'], ['plan', 'Plan mode'], ['auto', 'Auto mode'],
  ['dontAsk', "Don't ask (deny unknown)"], ['bypassPermissions', 'Bypass all (dangerous)']];
const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];

const S = {
  info: {}, runs: [], sessions: [], presets: [], prefs: {},
  view: 'welcome', runId: null, sessId: null, sessData: null,
  lastSeq: 0, tools: {}, chain: Promise.resolve(),
  tab: localStorage.cdTab || 'changes', liveChanges: [], fsTouched: new Map(),
  fb: {}, watchRoots: [], refused: [], init: {}, prevStates: {},
  stream: null, images: [], workingSince: 0,
};

// ------------------------------------------------------------------ websocket
let ws = null;
function connect() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => { if (S.runId) sub(S.runId, S.lastSeq); S.watchRoots = []; updateWatch(); };
  ws.onmessage = e => onWs(JSON.parse(e.data));
  ws.onclose = ev => { if (ev.code === 4401) { document.body.innerHTML = '<p style="padding:40px">Open claude-desk with its launcher.</p>'; return; } setTimeout(connect, 1000); };
}
const wsend = o => ws && ws.readyState === 1 && ws.send(JSON.stringify(o));
function sub(rid, since = 0) { wsend({ type: 'sub', run: rid, since }); }

function onWs(m) {
  if (m.type === 'runs') return onRuns(m.runs);
  if (m.type === 'backlog') {
    if (m.run !== S.runId) return;
    S.init = m.init || {};
    const fresh = S.lastSeq === 0;
    queue(async () => {
      if (fresh) clearFeed();
      await bulk(m.events);
      renderDock(m.pending || []);
      scrollFeed(true);
      renderHeader();
    });
    return;
  }
  if (m.type === 'fs') return onFs(m);
  if (m.type === 'watching') { S.refused = m.refused || []; return; }
  if (m.type === 'pong') return;
  if (m.seq != null || m.type === 'delta' || m.type === 'state' || m.type === 'status' || m.type === 'context') queue(() => handleEv(m, true));
}
const queue = fn => (S.chain = S.chain.then(fn).catch(e => console.error(e)));

// ------------------------------------------------------------------ runs + sessions sidebar
function onRuns(runs) {
  for (const r of runs) {
    const prev = S.prevStates[r.id];
    if (prev && prev !== r.state) {
      if (r.state === 'waiting') notify('Claude needs your OK', r.title || base(r.cwd), r.id);
      else if (r.state === 'idle' && (prev === 'running' || prev === 'waiting')) notify('Claude finished', r.title || base(r.cwd), r.id);
      if (r.state === 'idle' && r.session_id) setTimeout(loadSessions, 800);
    }
    S.prevStates[r.id] = r.state;
  }
  S.runs = runs;
  renderRuns();
  if (S.view === 'run') { renderHeader(); updateWatch(); }
  const waiting = runs.filter(r => r.state === 'waiting').length;
  document.title = (waiting ? `(${waiting}!) ` : runs.some(r => r.state === 'running') ? '● ' : '') + 'Claude Desk';
}
function notify(title, body, rid) {
  if (!document.hidden && rid === S.runId) return;
  if ('Notification' in window && Notification.permission === 'granted') {
    const n = new Notification(title, { body, icon: 'icon.svg', tag: 'cd-' + rid });
    n.onclick = () => { window.focus(); openRun(rid); };
  }
}
function renderRuns() {
  const box = $('#runList');
  box.innerHTML = '';
  const live = S.runs.filter(r => r.state !== 'closed');
  $('#runCount').textContent = live.length || '';
  if (!live.length) box.append(h('div', { class: 'empty', style: { padding: '6px' } }, 'No open sessions'));
  for (const r of live) {
    box.append(h('div', { class: 'item' + (S.view === 'run' && S.runId === r.id ? ' on' : ''), onclick: () => openRun(r.id) },
      h('div', { class: 't' }, h('span', { class: 'dot ' + r.state }), h('span', {}, r.title || 'New session')),
      h('div', { class: 's' }, `${tildify(r.cwd)} · ${stateLabel(r)}`)));
  }
}
function stateLabel(r) {
  return { running: 'working', waiting: 'needs your OK', idle: 'ready', starting: 'starting', dead: 'stopped', closed: 'closed' }[r.state] || r.state;
}
async function loadSessions() {
  try { S.sessions = await api('/api/sessions?limit=400'); } catch (e) { toast(e.message, 'err'); }
  renderSessions();
}
function renderSessions() {
  const q = $('#sessSearch').value.trim().toLowerCase();
  const box = $('#sessList');
  box.innerHTML = '';
  const now = new Date(); const day = 86400000;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  let lastG = '';
  const rows = S.sessions.filter(s => !q || [s.summary, s.cwd, s.first_prompt, s.custom_title, s.tag, s.session_id].join(' ').toLowerCase().includes(q));
  for (const s of rows.slice(0, 300)) {
    const t = s.last_modified;
    const g = t >= start ? 'Today' : t >= start - day ? 'Yesterday' : t >= start - 6 * day ? 'This week' : t >= start - 30 * day ? 'This month' : 'Older';
    if (g !== lastG) { box.append(h('div', { class: 'grp' }, g)); lastG = g; }
    const on = (S.view === 'transcript' && S.sessId === s.session_id) || (S.view === 'run' && cur()?.session_id === s.session_id);
    box.append(h('div', { class: 'item' + (on ? ' on' : ''), title: s.first_prompt || '', onclick: () => openSession(s.session_id) },
      h('div', { class: 't' }, s.live ? h('span', { class: 'dot ' + (S.runs.find(r => r.id === s.live)?.state || 'idle') }) : null, h('span', {}, s.summary || s.session_id)),
      h('div', { class: 's' }, `${base(s.cwd) || '?'} · ${ago(t)}${s.tag ? ' · #' + s.tag : ''}`)));
  }
  if (!rows.length) box.append(h('div', { class: 'empty' }, q ? 'No match' : 'No sessions yet'));
}
const cur = () => S.runs.find(r => r.id === S.runId);

// ------------------------------------------------------------------ views
function setView(v) {
  S.view = v;
  $$('#sideNav .btn').forEach(b => b.classList.toggle('on', b.dataset.view === v));
  $('#app').classList.toggle('no-panel', !['run', 'transcript'].includes(v) || S.prefs.panelHidden);
  renderRuns(); renderSessions();
}
function openRun(rid) {
  $('#app').classList.remove('show-side');
  S.runId = rid; S.sessId = null; S.lastSeq = 0; S.liveChanges = []; S.fsTouched = new Map(); S.fb = {};
  setView('run');
  buildChat(false);
  sub(rid, 0);
  renderPanel();
  updateWatch();
}
async function openSession(sid) {
  $('#app').classList.remove('show-side');
  const live = S.runs.find(r => r.session_id === sid && !['dead', 'closed'].includes(r.state));
  if (live) return openRun(live.id);
  S.sessId = sid; S.runId = null; S.liveChanges = []; S.fsTouched = new Map(); S.fb = {};
  wsend({ type: 'sub', run: null });
  setView('transcript');
  buildChat(true);
  $('#feed .inner').append(h('div', { class: 'state' }, h('span', { class: 'spin lg' }), 'Loading transcript…'));
  try {
    const d = await api('/api/sessions/' + sid);
    S.sessData = d;
    clearFeed();
    await bulk(d.events);
    if (!d.events.length) $('#feed .inner').append(h('div', { class: 'empty' }, 'This session has no messages.'));
    renderHeader(); renderPanel(); updateWatch();
    scrollFeed(true);
  } catch (e) { clearFeed(); $('#feed .inner').append(h('div', { class: 'box-err' }, 'Could not load it: ' + e.message)); }
}

function buildChat(readOnly) {
  const m = $('#main');
  m.innerHTML = '';
  m.append(h('div', { class: 'bar', id: 'bar' }), h('div', { class: 'meta', id: 'meta' }),
    h('div', { id: 'feed' }, h('div', { class: 'inner' })),
    h('div', { id: 'dock' }));
  if (!readOnly) m.append(buildComposer());
  $('#feed').addEventListener('click', feedClick);
  renderHeader();
}
function clearFeed() { S.lastInit = null; $('#feed .inner').innerHTML = ''; S.tools = {}; S.stream = null; S.workEl = null; S.art = {}; }
function remember(path, a) { if (!path) return; S.art = S.art || {}; (S.art[path] = S.art[path] || []).push(a); }
const FILE_TOOLS = ['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

function renderHeader() {
  const bar = $('#bar'), meta = $('#meta');
  if (!bar) return;
  bar.innerHTML = ''; meta.innerHTML = '';
  if (S.view === 'run') {
    const r = cur();
    if (!r) { bar.append(h('div', { class: 'muted' }, 'This session is gone (server restarted?). Open it again from History.')); return; }
    const ttl = h('input', { class: 'ttl', value: r.title || '', placeholder: 'New session', title: 'Rename (Enter)' });
    ttl.addEventListener('keydown', e => { if (e.key === 'Enter') ttl.blur(); });
    ttl.addEventListener('change', () => api(`/api/runs/${r.id}/title`, { method: 'POST', body: { title: ttl.value } }).then(loadSessions));
    const model = sel(MODELS, r.model || '', v => runAct('model', { model: v }));
    const mode = sel(MODES, r.mode || 'default', v => setMode(v));
    const effort = sel(EFFORTS.map(e => [e, e ? 'Effort: ' + e : 'Effort: default']), r.effort || '', v => runAct('effort', { effort: v || 'auto' }).then(renderHeader));
    effort.title = 'How hard Claude thinks (this session only). Changes between steps.';
    mode.title = 'Permission mode (Shift+Tab cycles)';
    bar.append(menuBtn(), h('span', { class: 'dot ' + r.state, title: stateLabel(r) }), ttl, model, effort, mode,
      ['running', 'waiting'].includes(r.state) ? h('button', { class: 'btn danger sm', onclick: interrupt, title: 'Esc' }, 'Stop  Esc') : null,
      ['dead', 'closed'].includes(r.state) && r.session_id ? h('button', { class: 'btn lime sm', onclick: () => resume(r.session_id, r.cwd) }, 'Resume') : null,
      panelBtn(), h('button', { class: 'btn ghost sm', onclick: closeRun, title: 'End this session (it stays in History)' }, 'Close'));
    const c = r.context || {};
    const pct = c.percentage ?? (c.totalTokens && c.maxTokens ? 100 * c.totalTokens / c.maxTokens : null);
    meta.append(h('span', { class: 'cwd', title: 'Show files', onclick: () => setTab('files') }, tildify(r.cwd)),
      r.session_id ? h('span', { class: 'mono', style: { cursor: 'pointer' }, title: 'Copy session id', onclick: () => copy(r.session_id) }, r.session_id.slice(0, 8)) : null,
      h('span', {}, stateLabel(r)),
      r.cost ? h('span', { title: 'What this session would cost on the API (your plan covers it)' }, '$' + r.cost.toFixed(3)) : null,
      pct != null ? h('span', { class: 'meter' + (pct > 85 ? ' hot' : pct > 60 ? ' warn' : ''), title: `Context: ${c.totalTokens?.toLocaleString?.() || '?'} / ${c.maxTokens?.toLocaleString?.() || '?'} tokens` },
        'context', h('i', {}, h('b', { style: { width: Math.min(100, pct) + '%' } })), Math.round(pct) + '%') : null,
      rateText(r.rate));
  } else if (S.view === 'transcript') {
    const d = S.sessData, i = d?.info || {};
    bar.append(menuBtn(), h('div', { class: 'ttl', style: { cursor: 'default' } }, i.summary || S.sessId),
      h('button', { class: 'btn lime sm', onclick: () => resume(S.sessId, i.cwd), title: 'R' }, 'Resume'),
      h('button', { class: 'btn ghost sm', onclick: () => forkSess(S.sessId, i.cwd) }, 'Fork'),
      h('button', { class: 'btn ghost sm', onclick: () => renameSess(S.sessId, i.summary) }, 'Rename'),
      h('button', { class: 'btn ghost sm', onclick: () => tagSess(S.sessId, i.tag) }, 'Tag'),
      h('button', { class: 'btn ghost sm', onclick: () => deleteSess(S.sessId) }, 'Delete'), panelBtn());
    if (d) meta.append(h('span', { class: 'cwd', onclick: () => setTab('files') }, tildify(i.cwd || '')),
      h('span', { class: 'mono', style: { cursor: 'pointer' }, onclick: () => copy(S.sessId) }, S.sessId.slice(0, 8)),
      h('span', {}, 'last written ' + ago(d.mtime)), h('span', {}, fmtSize(d.size)), i.git_branch ? h('span', {}, '⎇ ' + i.git_branch) : null,
      Date.now() / 1000 - d.mtime < 120 ? h('span', { class: 'warn' }, 'written to in the last 2 min: it may be open in a terminal') : null);
  }
}
function menuBtn() {
  return innerWidth <= 1150 ? h('button', { class: 'btn ghost icon sm', title: 'Sessions (Ctrl+B)', onclick: () => $('#app').classList.toggle('show-side') }, '☰') : null;
}
function panelBtn() {
  return h('button', { class: 'btn ghost sm', title: 'Side panel: changes, files, scratchpad (Ctrl+J)', onclick: () => togglePanel() }, 'Panel');
}
function rateText(rt) {
  if (!rt || !rt.status) return null;
  const when = rt.resetsAt ? new Date(rt.resetsAt * 1000).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }) : '';
  const u = rt.utilization != null ? Math.round(rt.utilization * 100) + '% ' : '';
  const cls = rt.status === 'rejected' ? 'warn' : '';
  return h('span', { class: cls, title: JSON.stringify(rt) }, `${(rt.rateLimitType || 'limit').replace('_', ' ')}: ${u}${rt.status === 'allowed' ? 'ok' : rt.status}${when ? ' · resets ' + when : ''}`);
}
function sel(opts, value, onchange) {
  const s = h('select', { class: 'field' });
  let found = false;
  for (const o of opts) { const [v, l] = Array.isArray(o) ? o : [o, o || 'default']; s.append(h('option', { value: v }, l)); if (v === value) found = true; }
  if (!found && value) s.append(h('option', { value }, value));
  s.value = value;
  s.addEventListener('change', () => onchange(s.value));
  return s;
}
async function runAct(act, body = {}) {
  try { return await api(`/api/runs/${S.runId}/${act}`, { method: 'POST', body }); } catch (e) { toast(e.message, 'err'); }
}
async function setMode(v) {
  if (v === 'bypassPermissions' && !confirm('Bypass mode runs every tool with no checks at all. Turn it on for this session?')) { renderHeader(); return; }
  await runAct('mode', { mode: v });
}
async function interrupt() { if (S.runId) { await runAct('interrupt'); } }
async function closeRun() {
  const r = cur(); if (!r) return;
  if (['running', 'waiting'].includes(r.state) && !confirm('Claude is still working. End the session anyway?')) return;
  await runAct('stop', { forget: true });
  S.runId = null; welcome();
}

// ------------------------------------------------------------------ feed rendering
function nearBottom() { const f = $('#feed'); return !f || f.scrollHeight - f.scrollTop - f.clientHeight < 160; }
function scrollFeed(force) { const f = $('#feed'); if (f && (force || S.stick)) f.scrollTop = f.scrollHeight; }
function feedAppend(el, parent) {
  const box = parent || $('#feed .inner');
  if (!box) return;
  if (!S.bulk) S.stick = nearBottom();
  const work = !parent && S.workEl && S.workEl.parentNode === box ? S.workEl : null;
  const st = !parent && S.stream && S.stream.el.parentNode === box ? S.stream.el : null;
  const anchor = st || work;
  anchor ? box.insertBefore(el, anchor) : box.append(el);
  if (!S.bulk) scrollFeed();
}
async function bulk(events, map = e => e) {
  const prev = S.bulk; S.bulk = true;  // nested when a resumed session loads its history
  try { for (const ev of events) await handleEv(map(ev), false); } finally { S.bulk = prev; }
}

async function handleEv(ev, live) {
  if (ev.seq) S.lastSeq = Math.max(S.lastSeq, ev.seq);
  const t = ev.type;
  if (t === 'delta') return onDelta(ev);
  if (t === 'state') { setWorking(ev.state); return; }
  if (t === 'status') { if (S.workEl) $('.what', S.workEl).textContent = ev.status ? ' · ' + ev.status : ''; return; }
  if (t === 'context') return;
  if (t === 'history') {
    try {
      const d = await api('/api/sessions/' + ev.session_id);
      const mark = h('div', { class: 'line-sys' }, `Earlier in this session (${d.events.length} messages)`);
      feedAppend(mark);
      await bulk(d.events, e => ({ ...e, seq: 0, hist: true }));
      feedAppend(h('div', { class: 'line-sys' }, ev.fork ? 'Forked here: new messages go to a copy' : 'Resumed here'));
    } catch (e) { feedAppend(h('div', { class: 'box-err' }, 'Could not load the earlier messages: ' + e.message)); }
    return;
  }
  if (t === 'user') {
    const ct = cmdText(ev.text || '').trim();
    if (!(ev.images || []).length && /^\/[\w:-]+( [^\n]{0,80})?$/.test(ct) && /^\/(effort|model|compact|clear|context|usage|config|fast|color|output-style|rename|cost)\b/.test(ct)) {
      feedAppend(h('div', { class: 'line-sys' }, '⌘ ' + ct));
      return;
    }
    const el = h('div', { class: 'msg-user' });
    for (const im of ev.images || []) if (im.url || im.data) el.append(h('img', { loading: 'lazy', class: 'zoomable', src: im.url || `data:${im.media_type};base64,${im.data}` }));
    el.append(cmdText(ev.text || ''));
    if (ev.uuid && S.view === 'run') el.append(h('div', { class: 'acts' }, h('button', { class: 'btn ghost icon sm', title: 'Undo Claude\'s file edits back to this message', onclick: () => rewind(ev.uuid) }, '↶')));
    feedAppend(el);
    return;
  }
  if (t === 'assistant') {
    resetStream();
    const parentBox = ev.parent ? subBox(ev.parent) : null;
    for (const b of ev.blocks || []) {
      if (b.type === 'text' && b.text.trim()) feedAppend(mdEl(b.text), parentBox);
      else if (b.type === 'thinking' && b.text.trim()) feedAppend(h('details', { class: 'thinking' }, h('summary', {}, 'Thinking'), h('div', { class: 'msg-text', html: MD.render(b.text) })), parentBox);
      else if (b.type === 'tool_use') feedAppend(toolCard(b), parentBox);
    }
    if (ev.error) feedAppend(h('div', { class: 'box-err' }, 'API error: ' + ev.error), parentBox);
    return;
  }
  if (t === 'compact_summary') {
    feedAppend(h('details', { class: 'box-note compact' }, h('summary', {}, 'Summary Claude continued from (written when the conversation was compacted)'),
      h('div', { class: 'msg-text', html: MD.render(ev.text.replace(/^This session is being continued[^\n]*\n+/, '')) })));
    return;
  }
  if (t === 'tool_result') { toolResult(ev); return; }
  if (t === 'change') { onChange(ev, live); return; }
  if (t === 'perm') { if (live) { addPerm(ev); } return; }
  if (t === 'perm_done') {
    $(`#perm-${ev.id}`)?.remove();
    if (ev.behavior !== 'allow') feedAppend(h('div', { class: 'line-sys' }, 'You said no' + (ev.message ? ': ' + ev.message : '')));
    else if (ev.always) feedAppend(h('div', { class: 'line-sys' }, 'Allowed, and remembered as a rule'));
    return;
  }
  if (t === 'result') {
    resetStream(); setWorking('idle');
    if (/^aborted/.test(ev.reason || '')) { feedAppend(h('div', { class: 'line-res' }, `Stopped by you · ${((ev.duration_ms || 0) / 1000).toFixed(1)} s`)); if (live) loadChanges(); return; }
    const bits = [ev.is_error ? (ev.subtype || 'error') : 'Done', ev.duration_ms ? (ev.duration_ms / 1000).toFixed(1) + ' s' : '', ev.turns ? ev.turns + ' turns' : '', ev.cost ? '$' + ev.cost.toFixed(3) + ' total' : ''];
    feedAppend(h('div', { class: 'line-res' + (ev.is_error ? ' err' : '') }, bits.filter(Boolean).join(' · ')));
    if (ev.is_error && (ev.text || ev.errors?.length)) feedAppend(h('div', { class: 'box-err' }, [ev.text, ...(ev.errors || [])].filter(Boolean).join('\n')));
    if (live) loadChanges();
    return;
  }
  if (t === 'init') {
    S.init = ev;
    const key = `${ev.claude_code_version} · ${ev.model} · ${ev.permissionMode}`;
    if (!ev.hist && key !== S.lastInit) feedAppend(h('div', { class: 'line-sys' }, `Claude Code ${ev.claude_code_version || ''} · ${ev.model || ''} · ${ev.permissionMode || ''}`));
    S.lastInit = key;
    if (S.tab === 'info') renderPanel();
    return;
  }
  if (t === 'system') {
    const cb = ev.data || {};
    const txt = { compact_boundary: `Compacted here${cb.trigger ? ' (' + cb.trigger + ')' : ''}${cb.preTokens ? ' at ' + Math.round(cb.preTokens / 1000) + 'k tokens' : ''}: everything above was summarised, Claude only remembers the summary below`, interrupted: 'Interrupted', mode: 'Permission mode: ' + (ev.data?.mode || ''), model: 'Model: ' + (ev.data?.model || ''), rewound: 'Files rewound to an earlier message', note: ev.data?.text }[ev.subtype];
    if (txt) feedAppend(h('div', { class: 'line-sys' }, txt));
    else if (!['task_progress', 'hook_started', 'hook_response', 'files_persisted'].includes(ev.subtype)) feedAppend(h('div', { class: 'line-sys', title: JSON.stringify(ev.data).slice(0, 2000) }, ev.subtype.replace(/_/g, ' ')));
    return;
  }
  if (t === 'error') { setWorking('dead'); feedAppend(h('div', { class: 'box-err' }, ev.text)); return; }
  if (t === 'note') { feedAppend(h('div', { class: 'box-note' }, ev.text)); return; }
  if (t === 'scratch') { if (['scratch', 'info'].includes(S.tab)) renderPanel(); updateWatch(); return; }
}
const PATHISH = /^(~\/|\/[^\s/`'"<>|;]+\/)[^\s`'"<>|;]*$/;  // ~/x or /a/b…, not /command
function mdEl(text) {
  const el = h('div', { class: 'msg-text', html: MD.render(text) });
  for (const c of el.querySelectorAll('code')) if (!c.closest('pre') && PATHISH.test(c.textContent.trim().replace(/:\d+(:\d+)?$/, ''))) c.classList.add('plink');
  return el;
}
function cmdText(t) {
  const n = t.match(/<command-name>([^<]*)<\/command-name>/);
  if (!n) return t;
  const a = t.match(/<command-args>([^<]*)<\/command-args>/);
  return (n[1].startsWith('/') ? n[1] : '/' + n[1]) + (a && a[1].trim() ? ' ' + a[1].trim() : '');
}
function feedClick(e) {
  const c = e.target.closest('[data-copy]');
  if (c) { copy(c.closest('.code').querySelector('code').textContent); return; }
  const pl = e.target.closest('code.plink');
  if (pl) { openPath(pl.textContent.trim().replace(/:\d+(:\d+)?$/, '')); return; }
}
function setWorking(state) {
  const box = $('#feed .inner'); if (!box) return;
  if (state === 'running' || state === 'waiting') {
    if (!S.workEl || !S.workEl.isConnected) {
      if (!S.workSince) S.workSince = Date.now();
      S.workEl = h('div', { class: 'working' }, h('span', { class: 'spin' }), h('span', { class: 'tm' }, 'Working…'), h('span', { class: 'what' }));
      box.append(S.workEl); scrollFeed();
      clearInterval(S.workTimer);
      S.workTimer = setInterval(() => { if (S.workEl) $('.tm', S.workEl).textContent = (cur()?.state === 'waiting' ? 'Waiting for your answer… ' : 'Working… ') + `${Math.round((Date.now() - S.workSince) / 1000)} s`; }, 1000);
    }
    if (state === 'waiting') $('.tm', S.workEl).textContent = 'Waiting for your OK…';
  } else {
    S.workEl?.remove(); S.workEl = null; S.workSince = 0; clearInterval(S.workTimer);
  }
}

// ------------------------------------------------------------------ live streaming text
function resetStream() { if (S.stream) { S.stream.el.remove(); S.stream = null; } }
function onDelta(ev) {
  if (ev.parent) return; // subagent streams show up when their messages land
  if (ev.kind === 'start') { resetStream(); return; }
  if (!S.stream) {
    S.stream = { el: h('div', {}), text: '', think: '', tool: '' };
    const box = $('#feed .inner'); if (!box) return;
    S.stick = nearBottom();
    S.workEl && S.workEl.parentNode === box ? box.insertBefore(S.stream.el, S.workEl) : box.append(S.stream.el);
  }
  const st = S.stream;
  if (ev.kind === 'text') st.text += ev.text;
  else if (ev.kind === 'thinking') st.think += ev.text;
  else if (ev.kind === 'tool_input') st.tool += ev.text;
  if (!st.raf) st.raf = requestAnimationFrame(() => { st.raf = 0; paintStream(st); });
}
function paintStream(st) {
  if (!st.el.isConnected) return;
  st.el.innerHTML = '';
  if (st.think) st.el.append(h('div', { class: 'stream thinking' }, '💭 ' + st.think.slice(-700)));
  if (st.text) st.el.append(h('div', { class: 'msg-text', html: MD.render(st.text) }));
  if (st.tool) {
    const f = partialField(st.tool, 'file_path') || partialField(st.tool, 'notebook_path');
    const body = partialField(st.tool, 'content') ?? partialField(st.tool, 'new_string') ?? partialField(st.tool, 'command') ?? partialField(st.tool, 'prompt');
    st.el.append(h('div', { class: 'live-write' }, h('div', { class: 'lbl' }, `${f ? 'Writing ' + tildify(f) : 'Preparing a tool call'} · ${st.tool.length.toLocaleString()} chars`),
      body ? h('pre', { class: 'out code-bg', style: { maxHeight: '260px' }, html: HL.block(body.slice(-6000), f || (partialField(st.tool, 'command') != null ? 'sh' : '')) }) : null));
    const pre = $('pre', st.el); if (pre) pre.scrollTop = pre.scrollHeight;
  }
  scrollFeed();
}
function partialField(json, key) {
  const i = json.indexOf(`"${key}"`);
  if (i < 0) return null;
  let j = json.indexOf('"', json.indexOf(':', i + key.length + 2) + 1);
  if (j < 0) return null;
  let s = '', k = j + 1;
  for (; k < json.length; k++) {
    const c = json[k];
    if (c === '\\') {
      const n = json[k + 1]; if (n == null) break;
      if (n === 'n') s += '\n'; else if (n === 't') s += '\t'; else if (n === 'r') { } else if (n === 'u') { const hx = json.slice(k + 2, k + 6); if (hx.length < 4) break; s += String.fromCharCode(parseInt(hx, 16)); k += 4; } else s += n;
      k++;
    } else if (c === '"') break;
    else s += c;
  }
  return s;
}

// ------------------------------------------------------------------ tool cards
const EDITS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
function toolSummary(n, i = {}) {
  switch (n) {
    case 'Bash': return i.command;
    case 'Read': return tildify(i.file_path) + (i.offset ? ` :${i.offset}` : '');
    case 'Edit': case 'MultiEdit': case 'Write': return tildify(i.file_path);
    case 'NotebookEdit': return tildify(i.notebook_path);
    case 'Grep': return `${i.pattern}${i.path ? '  in ' + tildify(i.path) : ''}${i.glob ? '  ' + i.glob : ''}`;
    case 'Glob': return i.pattern + (i.path ? '  in ' + tildify(i.path) : '');
    case 'WebFetch': return i.url;
    case 'WebSearch': return i.query;
    case 'Task': case 'Agent': return (i.subagent_type ? i.subagent_type + ': ' : '') + (i.description || '');
    case 'TodoWrite': return `${(i.todos || []).filter(t => t.status === 'completed').length}/${(i.todos || []).length} done`;
    case 'Skill': return i.skill || i.command;
    default: { const v = Object.values(i).find(x => typeof x === 'string'); return v ? v.slice(0, 160) : ''; }
  }
}
function toolCard(b) {
  const i = b.input || {};
  const card = h('div', { class: 'tool pending', id: 'tool-' + b.id });
  const stat = h('span', { class: 'tst' });
  const fpath = FILE_TOOLS.includes(b.name) ? (i.file_path || i.notebook_path) : null;
  const head = h('div', { class: 'th', onclick: () => card.classList.toggle('open') },
    h('span', { class: 'tn' }, b.name.replace(/^mcp__/, '').replace(/__/g, ' › ')), h('span', { class: 'ts' }, toolSummary(b.name, i) || ''), stat,
    fpath ? h('button', { class: 'openp', title: 'Open this file in the side panel', onclick: e => { e.stopPropagation(); openPath(fpath); } }, 'open ↗') : null);
  const body = h('div', { class: 'tb' });
  card.append(head, body);
  const T = { card, body, stat, name: b.name, input: i, sub: null };
  S.tools[b.id] = T;
  // input
  if (b.name === 'Bash') {
    body.append(h('pre', { class: 'out code-bg', html: shHtml(i.command) }));
    if (i.description) body.append(h('div', { class: 'muted', style: { fontSize: '12px' } }, i.description + (i.run_in_background ? ' (background)' : '')));
  } else if (b.name === 'Edit' || b.name === 'MultiEdit') {
    const edits = b.name === 'MultiEdit' ? i.edits || [] : [i];
    T.diffBox = h('div', {});
    for (const e of edits) T.diffBox.append(opsDiff(lineDiff(e.old_string || '', e.new_string || ''), i.file_path));
    const a = edits.reduce((n, e) => n + countDiff(e).add, 0), r = edits.reduce((n, e) => n + countDiff(e).rem, 0);
    stat.innerHTML = `<span class="add">+${a}</span><span class="rem">-${r}</span>`;
    body.append(T.diffBox);
    if (S.prefs.openEdits !== false) card.classList.add('open');
  } else if (b.name === 'Write') {
    remember(i.file_path, { kind: 'write', text: i.content || '' });
    T.diffBox = h('div', {}, codeView(i.content || '', i.file_path, { cls: 'inline', max: 3000 }));
    stat.innerHTML = `<span class="add">${(i.content || '').split('\n').length} lines</span>`;
    body.append(T.diffBox);
  } else if (b.name === 'TodoWrite') {
    body.append(h('ul', { class: 'todo' }, (i.todos || []).map(t => h('li', { class: t.status }, (t.status === 'completed' ? '☑ ' : t.status === 'in_progress' ? '▶ ' : '☐ ') + (t.content || t.activeForm || '')))));
    card.classList.add('open');
  } else if (b.name === 'Task' || b.name === 'Agent') {
    body.append(h('div', { class: 'msg-text', html: MD.render(i.prompt || '') }));
  } else if (b.name === 'ExitPlanMode') {
    body.append(h('div', { class: 'plan msg-text', html: MD.render(i.plan || '') })); card.classList.add('open');
  } else if (b.name !== 'Read') {
    body.append(h('pre', { class: 'out' }, JSON.stringify(i, null, 2)));
  }
  return card;
}
function countDiff(e) {
  const ops = lineDiff(e.old_string || '', e.new_string || '');
  return { add: ops.filter(o => o[0] === '+').length, rem: ops.filter(o => o[0] === '-').length };
}
function subBox(parentId) {
  const T = S.tools[parentId];
  if (!T) return null;
  if (!T.sub) { T.sub = h('div', { class: 'sub' }); T.body.append(h('div', { class: 'lbl' }, 'Agent activity'), T.sub); }
  return T.sub;
}
function toolResult(ev) {
  const T = S.tools[ev.tool_use_id];
  if (!T) return;
  T.card.classList.remove('pending');
  if (ev.is_error) { T.card.classList.add('err'); T.card.classList.add('open'); }
  const c = ev.content;
  let text = '';
  const imgs = [];
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) for (const x of c) { if (x.type === 'text') text += x.text + '\n'; else if (x.type === 'image' && (x.source?.data || x.source?.url)) imgs.push(x.source); }
  if (T.name === 'Read' && !ev.is_error) {
    T.stat.textContent = imgs.length ? 'image' : text ? `${text.split('\n').length} lines` : '';
    T.result = text;
    const fp = T.input.file_path;
    if (text.trim()) { T.body.append(readView(text.slice(0, 400000), fp)); if (!imgs.length) remember(fp, { kind: 'read', text }); }
    for (const s of imgs) { const src = s.url || `data:${s.media_type};base64,${s.data}`; remember(fp, { kind: 'image', src }); T.body.append(h('img', { loading: 'lazy', src, 'data-path': fp, class: 'zoomable' })); }
  } else if (EDITS.includes(T.name) && !ev.is_error) {
    // the diff is the useful part; the "file updated" text is noise
  } else if (text.trim() || imgs.length) {
    if (T.name === 'Bash' && ev.extra?.backgroundTaskId) T.stat.textContent = 'background ' + ev.extra.backgroundTaskId;
    T.body.append(h('div', { class: 'lbl' }, ev.is_error ? 'Error' : 'Result'));
    if (text.trim()) T.body.append(h('pre', { class: 'out' + (ev.is_error ? ' err' : '') }, text.length > 60000 ? text.slice(0, 60000) + '\n…' : text));
    for (const s of imgs) T.body.append(h('img', { loading: 'lazy', src: s.url || `data:${s.media_type};base64,${s.data}`, class: 'zoomable' }));
    if (T.name === 'Bash' && !ev.is_error) T.stat.textContent = text.trim() ? `${text.trim().split('\n').length} lines out` : 'no output';
  } else if (T.name === 'Bash') T.stat.textContent = 'no output';
}
function onChange(ev, live) {
  const T = S.tools[ev.tool_use_id];
  if (T) {
    T.diffBox?.remove();
    T.diffBox = h('div', {}, renderDiff(ev.diff, ev.path));
    T.body.prepend(T.diffBox);
    T.stat.innerHTML = `${ev.created ? '<span class="add">new file</span>' : ''}<span class="add">+${ev.add}</span><span class="rem">-${ev.rem}</span>`;
    if (S.prefs.openEdits !== false) T.card.classList.add('open');
  }
  S.liveChanges.unshift(ev);
  if (live) { flashTab('changes'); if (S.tab === 'changes') loadChanges(); }
  else if (S.tab === 'changes') debounce('chg', loadChanges, 300);
}

// ------------------------------------------------------------------ diffs
function lineDiff(a, b) {
  const A = a.split('\n'), B = b.split('\n');
  const n = A.length, m = B.length;
  if (n * m > 400000) return [...A.map(l => ['-', l]), ...B.map(l => ['+', l])];
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = []; let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push([' ', A[i]]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push(['-', A[i++]]);
    else out.push(['+', B[j++]]);
  }
  while (i < n) out.push(['-', A[i++]]);
  while (j < m) out.push(['+', B[j++]]);
  return out;
}
const drow = (cls, na, nb, c) => `<div class="l ${cls}"><span class="n">${na}</span><span class="n">${nb}</span><span class="c">${c || ' '}</span></div>`;
function hlLine(text, lg, stRef) {
  if (!lg) return HL.esc(text);
  const r = HL.line(text, lg, stRef.st); stRef.st = r.st; return r.html;
}
function opsDiff(ops, name) {
  const box = h('div', { class: 'diff' });
  const lg = HL.langFor(name), ref = { st: {} };
  let a = 0, b = 0, html = '';
  for (const [k, l] of ops) {
    if (k !== '+') a++; if (k !== '-') b++;
    html += drow(k === '+' ? 'add' : k === '-' ? 'rem' : '', k === '+' ? '' : a, k === '-' ? '' : b, `<span class="mk">${k}</span>` + hlLine(l, lg, ref));
  }
  box.innerHTML = html;
  return box;
}
function renderDiff(text, name) {
  const box = h('div', { class: 'diff' });
  const lines = (text || '').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (!lines.length) { box.innerHTML = drow('meta-l', '', '', 'no difference'); return box; }
  let a = 0, b = 0, lg = HL.langFor(name), ref = { st: {} }, html = '', inHunk = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m;
    const header = !inHunk && /^(diff --git|index |new file|deleted file|similarity|rename |old mode|new mode|Binary)/.test(l)
      || (l.startsWith('--- ') && (lines[i + 1] || '').startsWith('+++ ')) || (l.startsWith('+++ ') && (lines[i - 1] || '').startsWith('--- '));
    if (l.startsWith('diff --git')) inHunk = false;
    if (header) {
      if ((m = l.match(/^\+\+\+ (?:b\/)?(.*)/))) { lg = HL.langFor(m[1]) || lg; ref.st = {}; }
      html += drow('meta-l', '', '', HL.esc(l)); continue;
    }
    if ((m = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/))) { a = +m[1]; b = +m[2]; ref.st = {}; inHunk = true; html += drow('hunk', '', '', HL.esc(l)); continue; }
    const k = l[0] || ' ', mk = `<span class="mk">${HL.esc(k)}</span>`, c = hlLine(l.slice(1), lg, ref);
    if (k === '+') html += drow('add', '', b++, mk + c);
    else if (k === '-') html += drow('rem', a++, '', mk + c);
    else if (k === '\\') html += drow('meta-l', '', '', HL.esc(l));
    else html += drow('', a++, b++, mk + c);
  }
  box.innerHTML = html;
  return box;
}
// numbered, highlighted code (file viewer, Write content, Read output)
function codeView(text, name, { start = 1, numbers = true, max = 20000, cls = '' } = {}) {
  const src = h('div', { class: 'src ' + cls + (S.prefs.wrap ? ' wrap' : '') });
  const lines = (text || '').split('\n');
  const lg = HL.langFor(name), ref = { st: {} };
  let html = '';
  const n = Math.min(lines.length, max);
  for (let k = 0; k < n; k++) html += `<div class="l"><span class="n">${numbers ? start + k : ''}</span><span class="c">${hlLine(lines[k], lg, ref) || ' '}</span></div>`;
  if (lines.length > max) html += `<div class="l"><span class="n"></span><span class="c t-com">… ${(lines.length - max).toLocaleString()} more lines</span></div>`;
  src.innerHTML = html;
  return src;
}
// Read results come as "   12\tcode" lines: show real line numbers + highlighting
function readView(text, name) {
  const lines = text.replace(/\n$/, '').split('\n');
  const m0 = (lines[0] || '').match(/^\s*(\d+)[\t→]/);
  if (!m0) return codeView(text, name, { numbers: false, cls: 'inline' });
  const body = lines.map(l => l.replace(/^\s*\d+[\t→]/, '')).join('\n');
  return codeView(body, name, { start: +m0[1], cls: 'inline' });
}
const shHtml = cmd => '<span class="t-op">$</span> ' + HL.block(cmd || '', 'sh');

// ------------------------------------------------------------------ permissions
function renderDock(pending) { $('#dock') && ($('#dock').innerHTML = ''); for (const p of pending) addPerm(p); }
function addPerm(p) {
  const dock = $('#dock'); if (!dock || $(`#perm-${p.id}`)) return;
  const card = h('div', { class: 'perm', id: 'perm-' + p.id });
  const i = p.input || {};
  const msg = h('input', { class: 'field', placeholder: 'Optional: tell Claude what to do instead (sent with "No")' });
  const answer = (body) => api(`/api/runs/${S.runId}/perm`, { method: 'POST', body: { id: p.id, ...body } }).catch(e => toast(e.message, 'err'));
  const allow = (extra = {}) => answer({ behavior: 'allow', ...extra });
  const deny = (interrupt = false) => answer({ behavior: 'deny', message: msg.value, interrupt });
  card._allow = allow; card._deny = deny;
  if (p.tool === 'AskUserQuestion') {
    card.append(h('h4', {}, '❓ Claude asks'));
    const answers = {};
    for (const q of i.questions || []) {
      const box = h('div', { class: 'q' }, h('b', {}, q.question));
      const opts = h('div', { class: 'opts' });
      for (const o of q.options || []) {
        const btn = h('button', { class: 'opt' }, o.label, o.description ? h('small', {}, o.description) : null);
        btn.onclick = () => {
          if (q.multiSelect) { btn.classList.toggle('on'); answers[q.question] = $$('.opt.on', opts).map(x => x.firstChild.textContent).join(', '); }
          else { $$('.opt', opts).forEach(x => x.classList.remove('on')); btn.classList.add('on'); answers[q.question] = o.label; }
        };
        opts.append(btn);
      }
      const other = h('input', { class: 'field', placeholder: 'Other (type your own answer)' });
      other.oninput = () => { if (other.value.trim()) { answers[q.question] = other.value.trim(); $$('.opt', opts).forEach(x => x.classList.remove('on')); } };
      box.append(opts, other); card.append(box);
    }
    card.append(h('div', { class: 'acts' }, h('button', { class: 'btn primary sm', onclick: () => allow({ input: { ...i, answers } }) }, 'Send answers'),
      h('button', { class: 'btn ghost sm', onclick: () => deny() }, 'Skip')));
  } else if (p.tool === 'ExitPlanMode') {
    card.append(h('h4', {}, '📋 Plan ready'), h('div', { class: 'plan msg-text', html: MD.render(i.plan || '') }),
      h('div', { class: 'acts' },
        h('button', { class: 'btn primary sm', onclick: async () => { await allow(); runAct('mode', { mode: 'acceptEdits' }); } }, 'Approve + auto-accept edits'),
        h('button', { class: 'btn lime sm', onclick: () => allow() }, 'Approve  A'),
        msg, h('button', { class: 'btn ghost sm', onclick: () => deny() }, 'Keep planning  D')));
  } else {
    card.append(h('h4', {}, '⚠ ' + (p.title || `Allow ${p.tool}?`)));
    if (p.reason || p.description || p.blocked) card.append(h('div', { class: 'why' }, [p.description, p.reason, p.blocked ? 'Path: ' + p.blocked : ''].filter(Boolean).join(' · ')));
    if (p.preview) card.append(h('div', { class: 'mono muted' }, tildify(p.preview.path)), renderDiff(p.preview.diff, p.preview.path));
    else if (p.tool === 'Bash') card.append(h('pre', { class: 'out code-bg', html: shHtml(i.command) }), i.description ? h('div', { class: 'why' }, i.description) : null);
    else card.append(h('pre', { class: 'out' }, JSON.stringify(i, null, 2).slice(0, 8000)));
    const sug = (p.suggestions || []).map(sugText).filter(Boolean);
    card.append(h('div', { class: 'acts' },
      h('button', { class: 'btn primary sm', onclick: () => allow(), title: 'Alt+A' }, 'Yes  A'),
      sug.length ? h('button', { class: 'btn lime sm', onclick: () => allow({ always: true }), title: sug.join('\n') }, 'Always  S') : null,
      msg,
      h('button', { class: 'btn ghost sm', onclick: () => deny(), title: 'Alt+D' }, 'No  D'),
      h('button', { class: 'btn danger sm', onclick: () => deny(true) }, 'No + stop')));
    if (sug.length) card.append(h('div', { class: 'why' }, '"Always" adds: ' + sug.join('; ')));
  }
  dock.append(card);
  scrollFeed(true);
}
function sugText(s) {
  if (s.type === 'addRules') return (s.rules || []).map(r => r.toolName + (r.ruleContent ? `(${r.ruleContent})` : '')).join(', ') + ` → ${s.destination || 'session'}`;
  if (s.type === 'setMode') return `switch to ${s.mode} mode`;
  if (s.type === 'addDirectories') return `allow folder ${(s.directories || []).join(', ')}`;
  return s.type;
}
async function rewind(uuid) {
  if (!confirm('Put every file Claude edited back the way it was at this message? (Only files changed with its Edit/Write tools; Bash changes are not undone.)')) return;
  const r = await runAct('rewind', { uuid });
  if (r?.ok) toast('Files rewound', 'ok');
}

// ------------------------------------------------------------------ composer
function buildComposer() {
  const ta = h('textarea', { id: 'input', rows: 2, placeholder: 'Message Claude…  (Enter sends, Shift+Enter new line, / for commands, paste images)' });
  const thumbs = h('div', { class: 'thumbs' });
  const slash = h('div', { class: 'slash', hidden: true });
  const file = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true });
  const box = h('div', { class: 'box', style: { position: 'relative' } }, slash, thumbs, ta,
    h('div', { class: 'row' }, h('button', { class: 'btn ghost icon sm', title: 'Attach image', onclick: () => file.click() }, '📎'),
      h('span', { class: 'hint', id: 'hint' }, ''), h('button', { class: 'btn primary sm', onclick: send }, 'Send')));
  S.images = [];
  const addFiles = files => { for (const f of files) if (f.type.startsWith('image/')) { const rd = new FileReader(); rd.onload = () => { S.images.push({ media_type: f.type, data: rd.result.split(',')[1] }); paintThumbs(thumbs); }; rd.readAsDataURL(f); } };
  file.onchange = () => addFiles(file.files);
  ta.addEventListener('paste', e => { const fs = [...e.clipboardData.files]; if (fs.length) { e.preventDefault(); addFiles(fs); } });
  box.addEventListener('dragover', e => e.preventDefault());
  box.addEventListener('drop', e => { e.preventDefault(); addFiles(e.dataTransfer.files); });
  ta.addEventListener('input', () => { autoGrow(ta); slashMenu(ta, slash); });
  ta.addEventListener('keydown', e => {
    if (!slash.hidden && ['ArrowDown', 'ArrowUp', 'Tab'].includes(e.key)) { e.preventDefault(); moveSlash(slash, e.key === 'ArrowUp' ? -1 : 1, e.key === 'Tab' ? ta : null); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      if (!slash.hidden && $('.on', slash)) { e.preventDefault(); pickSlash(ta, slash, $('.on', slash).textContent); return; }
      e.preventDefault(); send();
    }
    if (e.key === 'Escape' && !slash.hidden) { slash.hidden = true; e.stopPropagation(); }
  });
  setTimeout(() => ta.focus(), 50);
  return h('div', { id: 'composer' }, box, file);
}
function autoGrow(ta) { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, innerHeight * 0.4) + 'px'; }
function paintThumbs(box) {
  box.innerHTML = '';
  S.images.forEach((im, k) => box.append(h('div', { class: 'th' }, h('img', { src: `data:${im.media_type};base64,${im.data}` }), h('button', { class: 'x', onclick: () => { S.images.splice(k, 1); paintThumbs(box); } }, '×'))));
}
function slashMenu(ta, menu) {
  const v = ta.value;
  const cmds = (S.init.slash_commands || []);
  if (!v.startsWith('/') || v.includes(' ') || v.includes('\n') || !cmds.length) { menu.hidden = true; return; }
  const q = v.slice(1).toLowerCase();
  const list = cmds.filter(c => c.toLowerCase().includes(q)).slice(0, 40);
  menu.innerHTML = '';
  list.forEach((c, k) => menu.append(h('div', { class: k === 0 ? 'on' : '', onmousedown: e => { e.preventDefault(); pickSlash(ta, menu, '/' + c); } }, '/' + c)));
  menu.hidden = !list.length;
}
function moveSlash(menu, d, ta) {
  const items = $$('div', menu); let k = items.findIndex(x => x.classList.contains('on'));
  if (ta && k >= 0) { pickSlash(ta, menu, items[k].textContent); return; }
  items[k]?.classList.remove('on'); k = (k + d + items.length) % items.length; items[k].classList.add('on'); items[k].scrollIntoView({ block: 'nearest' });
}
function pickSlash(ta, menu, c) { ta.value = c + ' '; menu.hidden = true; ta.focus(); }
async function send() {
  const ta = $('#input'); if (!ta) return;
  const text = ta.value.trim();
  if (!text && !S.images.length) return;
  const r = cur();
  if (!r) return toast('No open session', 'err');
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  const images = S.images.slice();
  ta.value = ''; S.images = []; paintThumbs($('.thumbs')); autoGrow(ta);
  try { await api(`/api/runs/${r.id}/send`, { method: 'POST', body: { text, images } }); }
  catch (e) { toast(e.message, 'err'); ta.value = text; S.images = images; }
}

// ------------------------------------------------------------------ session actions
async function resume(sid, cwd, opts = {}) {
  try {
    const r = await api('/api/runs', { method: 'POST', body: { resume: sid, cwd, ...S.prefs.newDefaults, ...opts } });
    openRun(r.id);
  } catch (e) {
    if (e.status === 409 && e.data?.error === 'busy') {
      if (confirm(e.message + '\n\nOK = resume anyway, Cancel = do nothing (use Fork for a safe copy).')) return resume(sid, cwd, { ...opts, force: true });
      return;
    }
    toast(e.message, 'err', 6000);
  }
}
async function forkSess(sid, cwd) { await resume(sid, cwd, { fork: true }); }
async function renameSess(sid, old) {
  const t = prompt('New name for this session', old || ''); if (!t) return;
  await api(`/api/sessions/${sid}/rename`, { method: 'POST', body: { title: t } }).catch(e => toast(e.message, 'err'));
  await loadSessions(); if (S.view === 'transcript') openSession(sid);
}
async function tagSess(sid, old) {
  const t = prompt('Tag (empty to clear)', old || ''); if (t === null) return;
  await api(`/api/sessions/${sid}/tag`, { method: 'POST', body: { tag: t } }).catch(e => toast(e.message, 'err'));
  loadSessions();
}
async function deleteSess(sid) {
  if (!confirm('Move this session to claude-desk\'s Trash? You can restore it from Trash.')) return;
  try { await api(`/api/sessions/${sid}/delete`, { method: 'POST', body: {} }); toast('Moved to Trash', 'ok'); welcome(); loadSessions(); }
  catch (e) { toast(e.message, 'err'); }
}

// ------------------------------------------------------------------ right panel
const TABS = [['changes', 'Changes'], ['files', 'Files'], ['scratch', 'Scratch'], ['tasks', 'Tasks'], ['git', 'Git'], ['info', 'Info']];
function setTab(t) { S.tab = t; localStorage.cdTab = t; if ($('#app').classList.contains('no-panel') && ['run', 'transcript'].includes(S.view)) togglePanel(true); renderPanel(); }
function flashTab(t) { const b = $(`#tabs [data-t="${t}"]`); if (b && S.tab !== t) { b.querySelector('.badge')?.remove(); b.append(h('span', { class: 'badge' }, '•')); } }
function ctxInfo() {
  if (S.view === 'run') { const r = cur() || {}; return { cwd: r.cwd, scratch: r.scratch, scratchSure: r.scratch_sure, tasks: r.tasks_dir, sid: r.session_id }; }
  if (S.view === 'transcript' && S.sessData) {
    const cwd = S.sessData.info?.cwd;
    const blob = JSON.stringify(S.sessData.events).match(/\/tmp\/claude-\d+\/s\/\d+\/scratchpad/);
    return { cwd, scratch: blob && blob[0], scratchSure: !!blob, tasks: cwd ? `${S.info.tmproot}/${cwd.replace(/[^A-Za-z0-9]/g, '-')}/${S.sessId}/tasks` : null, sid: S.sessId };
  }
  return {};
}
function renderPanel() {
  const tabs = $('#tabs');
  tabs.innerHTML = '';
  for (const [k, l] of TABS) {
    const b = h('button', { 'data-t': k, class: S.tab === k ? 'on' : '', onclick: () => setTab(k), title: `Alt+${TABS.findIndex(x => x[0] === k) + 1}` }, l);
    if (k === 'changes' && S.liveChanges.length) b.append(h('span', { class: 'badge' }, new Set(S.liveChanges.map(c => c.path)).size));
    tabs.append(b);
  }
  tabs.append(h('span', { class: 'grow' }), h('button', { onclick: () => togglePanel(false), title: 'Hide panel (Ctrl+J)' }, '✕'));
  const body = $('#panelBody');
  body.innerHTML = '';
  const c = ctxInfo();
  if (S.tab === 'changes') return renderChanges(body);
  if (S.tab === 'files') return fileBrowser(body, 'files', c.cwd, 'Session folder');
  if (S.tab === 'scratch') {
    if (!c.scratch) {
      body.append(h('div', { class: 'empty' }, 'Claude hasn\'t used its scratchpad in this session yet. It shows up here the moment it does.'));
      return fileBrowser(body, 'tmpall', S.info.tmproot || '/tmp', 'All of Claude\'s temp folders');
    }
    if (!c.scratchSure) body.append(h('div', { class: 'warn' }, '? Guessed from timing: the newest scratchpad folder created when this session started.'));
    return fileBrowser(body, 'scratch', c.scratch, 'Scratchpad');
  }
  if (S.tab === 'tasks') {
    body.append(h('div', { class: 'muted', style: { fontSize: '12px' } }, 'Output files of background commands and agents. They update live while they run.'));
    return fileBrowser(body, 'tasks', c.tasks, 'Task output');
  }
  if (S.tab === 'git') return renderGit(body, c.cwd);
  if (S.tab === 'info') return renderInfo(body, c);
}
function togglePanel(show) {
  const hide = show === undefined ? !$('#app').classList.contains('no-panel') : !show;
  S.prefs.panelHidden = hide; savePrefs();
  $('#app').classList.toggle('no-panel', hide || !['run', 'transcript'].includes(S.view));
}

// changes tab
async function loadChanges() {
  if (S.tab !== 'changes') return;
  if (S.view === 'run' && S.runId) {
    try { S.changeList = await api(`/api/runs/${S.runId}/changes`); } catch { S.changeList = []; }
  } else S.changeList = null;
  renderPanel();
}
function renderChanges(body) {
  $(`#tabs [data-t="changes"] .badge`);
  if (S.view === 'transcript') {
    const files = {};
    for (const ev of S.sessData?.events || []) if (ev.type === 'assistant') for (const b of ev.blocks) if (EDITS.includes(b.name)) {
      const p = b.input.file_path || b.input.notebook_path; (files[p] = files[p] || []).push(b);
    }
    const keys = Object.keys(files);
    body.append(h('div', { class: 'muted', style: { fontSize: '12px' } }, keys.length ? `${keys.length} files edited in this session. Click a file to jump to its edits.` : 'No file edits in this session.'));
    for (const p of keys) body.append(h('div', { class: 'chg' }, h('div', { class: 'ch', onclick: () => { const id = files[p][0].id; const el = $('#tool-' + id); el?.classList.add('open'); el?.scrollIntoView({ block: 'center' }); } },
      pathEl(p), h('span', { class: 'muted' }, files[p].length + '×'), h('button', { class: 'link', onclick: e => { e.stopPropagation(); openPath(p); } }, 'open'))));
    return;
  }
  if (S.changeList === undefined) { loadChanges(); return; }
  const list = S.changeList || [];
  if (!list.length && !S.fsTouched.size) { body.append(h('div', { class: 'empty' }, 'No files changed yet. Every edit Claude makes shows up here live, with a diff from how the file was before this session touched it.')); }
  if (list.length) body.append(h('div', { class: 'sec-h', style: { padding: '2px 0' } }, `Files edited (${list.length})`, h('span', { class: 'grow' }), h('button', { class: 'link', onclick: loadChanges }, 'refresh')));
  for (const c of list) {
    const d = h('div', { hidden: !S.openChg?.has(c.path) }, renderDiff(c.diff, c.path));
    body.append(h('div', { class: 'chg' },
      h('div', { class: 'ch', onclick: () => { d.hidden = !d.hidden; S.openChg = S.openChg || new Set(); d.hidden ? S.openChg.delete(c.path) : S.openChg.add(c.path); } },
        pathEl(c.path), c.created ? h('span', { class: 'tag user' }, 'new') : null,
        h('span', { class: 'add' }, '+' + c.add), h('span', { class: 'rem' }, '-' + c.rem), h('span', { class: 'muted' }, c.n + '×'),
        c.changed_since ? h('span', { class: 'warn', title: 'Changed on disk after Claude\'s last edit (by a command, you, or another program)' }, '?') : null,
        h('button', { class: 'link', onclick: e => { e.stopPropagation(); openInFiles(c.path); } }, 'open')), d));
  }
  if (S.fsTouched.size) {
    body.append(h('div', { class: 'sec-h', style: { padding: '8px 0 2px' } }, 'Other files changed while Claude worked', h('span', { class: 'grow' })));
    body.append(h('div', { class: 'muted', style: { fontSize: '11.5px' } }, 'Changed by commands (Bash, builds, git…), not the edit tools, so there is no before-copy to diff. Use the Git tab for a diff when the folder is a repo.'));
    for (const [p, t] of [...S.fsTouched.entries()].sort((a, b) => b[1].t - a[1].t).slice(0, 200))
      body.append(h('div', { class: 'fe', onclick: () => openInFiles(p) }, h('span', { class: 'nm mono', title: p }, tildify(p)), h('span', { class: 'sz' }, t.kind)));
  }
}

// file browser (files / scratch / tasks / tmp)
function fileBrowser(body, key, root, label) {
  if (!root) { body.append(h('div', { class: 'empty' }, 'Nothing here yet.')); return; }
  const st = S.fb[key] = S.fb[key] && S.fb[key].root === root ? S.fb[key] : { root, path: root, open: null };
  const crumbs = h('div', { class: 'crumbs' });
  const rel = st.path.startsWith(root) ? st.path.slice(root.length).split('/').filter(Boolean) : [];
  crumbs.append(h('a', { onclick: () => { st.path = root; st.open = null; renderPanel(); }, title: root }, label + ' (' + tildify(root) + ')'));
  rel.forEach((p, k) => crumbs.append('/', h('a', { onclick: () => { st.path = root + '/' + rel.slice(0, k + 1).join('/'); st.open = null; renderPanel(); } }, p)));
  const live = !S.refused.includes(root) && S.watchRoots.includes(root);
  body.append(h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, crumbs, h('span', { class: 'grow' }),
    h('span', { class: 'liveflag ' + (live ? 'add' : 'muted'), style: { fontSize: '11px', color: live ? 'var(--lime)' : '' }, title: live ? 'Updates live' : 'Live updates are off for this folder (too big); press refresh' }, live ? '● live' : '○'),
    h('button', { class: 'link', onclick: () => renderPanel() }, 'refresh')));
  if (st.open) { body.append(fileViewer(st, key)); return; }
  const list = h('div', { class: 'fl' }, h('div', { class: 'muted' }, 'Loading…'));
  body.append(list);
  api('/api/fs/list?path=' + encodeURIComponent(st.path) + (S.prefs.hidden ? '&hidden=1' : '')).then(d => {
    list.innerHTML = '';
    if (st.path !== root) list.append(h('div', { class: 'fe dir', onclick: () => { st.path = d.parent; renderPanel(); } }, h('span', {}, '↰'), h('span', { class: 'nm' }, '..')));
    if (!d.entries.length) list.append(h('div', { class: 'empty' }, 'Empty folder'));
    const recent = S.recentFs || new Map();
    for (const e of d.entries) {
      const full = d.path + '/' + e.name;
      const el = h('div', { class: 'fe' + (e.dir ? ' dir' : '') + ((recent.get(full) || 0) > Date.now() - 2500 ? ' flash' : ''), 'data-p': full, onclick: () => { if (e.dir) { st.path = full; } else { st.open = full; } renderPanel(); } },
        h('span', {}, e.dir ? '📁' : fileIcon(e.name)), h('span', { class: 'nm', title: full }, e.name), h('span', { class: 'sz' }, e.dir ? '' : fmtSize(e.size)), h('span', { class: 'sz' }, ago(e.mtime)));
      list.append(el);
    }
    if (d.more) list.append(h('div', { class: 'muted' }, `…and ${d.more} more`));
  }).catch(e => { list.innerHTML = ''; if (e.status === 404) $('#panelBody .liveflag')?.remove(); list.append(e.status === 404 ? ghostFolder(st) : h('div', { class: 'empty' }, e.message)); });
}
function pathEl(p) {
  const t = tildify(p), i = t.lastIndexOf('/');
  return h('span', { class: 'p', title: p }, h('b', {}, t.slice(i + 1)), h('span', { class: 'muted' }, '  ' + t.slice(0, i + 1)));
}
const fileIcon = n => /\.(png|jpe?g|gif|webp|svg)$/i.test(n) ? '🖼' : /\.(mp4|webm|mkv|mov)$/i.test(n) ? '🎞' : /\.(md|txt)$/i.test(n) ? '📝' : /\.(py|js|ts|lua|sh|rs|go|c|cpp|h|css|html|json|toml|ya?ml)$/i.test(n) ? '📄' : '·';
function fileViewer(st, key) {
  const v = h('div', { class: 'viewer' });
  const p = st.open;
  v.append(h('div', { class: 'vh' }, h('button', { class: 'btn ghost sm', onclick: () => { st.open = null; renderPanel(); } }, '← back'),
    pathEl(p), h('button', { class: 'link', onclick: () => copy(p) }, 'copy path'),
    h('button', { class: 'link', onclick: () => { S.prefs.wrap = !S.prefs.wrap; savePrefs(); renderPanel(); } }, S.prefs.wrap ? 'no wrap' : 'wrap')));
  const box = h('div', {}, h('div', { class: 'muted' }, 'Loading…'));
  v.append(box);
  api('/api/fs/read?path=' + encodeURIComponent(p)).then(d => {
    box.innerHTML = '';
    const meta = h('div', { class: 'muted', style: { fontSize: '11px' } }, `${fmtSize(d.size)} · changed ${ago(d.mtime)}`);
    if (d.kind === 'text') {
      const src = codeView(d.text, p);
      box.append(meta, src);
      if (key === 'tasks' || st.follow) src.scrollTop = src.scrollHeight;
    } else if (d.kind === 'media') {
      const u = '/api/fs/raw?path=' + encodeURIComponent(p) + '&v=' + d.mtime;
      box.append(meta, d.mime.startsWith('image/') ? h('img', { src: u, class: 'zoomable', 'data-path': p }) : d.mime.startsWith('video/') ? h('video', { src: u, controls: true }) : h('a', { href: u, target: '_blank' }, 'Open'));
    } else box.append(meta, h('div', { class: 'empty' }, 'Binary file'));
  }).catch(e => { box.innerHTML = ''; box.append(e.status === 404 ? ghostFile(p) : h('div', { class: 'empty' }, e.message)); });
  return v;
}
function goneNote(p) {
  const tmp = p.startsWith('/tmp/');
  const boot = S.info.boot ? new Date(S.info.boot * 1000).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '';
  return h('div', { class: 'box-note' }, tmp
    ? `Not on disk any more. Claude's scratchpad and temp folders live in /tmp, which is RAM on this laptop: it is emptied on every reboot${boot ? ' (last boot: ' + boot + ')' : ''} and when a Claude Code session ends.`
    : 'Not on disk any more (moved or deleted after the session).');
}
function ghostFile(p) {
  const arts = (S.art || {})[p] || [];
  const box = h('div', { class: 'viewer' }, goneNote(p));
  if (!arts.length) { box.append(h('div', { class: 'empty' }, 'The transcript has no copy of this file either.')); return box; }
  box.append(h('div', { class: 'muted', style: { fontSize: '12px' } }, `From the transcript: ${arts.length} time${arts.length > 1 ? 's' : ''} Claude ${arts.length > 1 ? 'used' : 'used'} this file, newest first.`));
  arts.slice().reverse().forEach((a, k) => {
    const lbl = h('div', { class: 'lbl' }, `${a.kind === 'image' ? 'Image Claude looked at' : a.kind === 'write' ? 'Content Claude wrote' : 'Text Claude read'}${arts.length > 1 ? ' · version ' + (arts.length - k) : ''}`);
    if (a.kind === 'image') box.append(lbl, h('img', { src: a.src, class: 'zoomable', 'data-path': p, loading: 'lazy' }));
    else box.append(lbl, a.kind === 'read' ? readView(a.text, p) : codeView(a.text, p, { cls: 'inline' }));
  });
  return box;
}
function ghostFolder(st) {
  const pre = st.path + '/';
  const files = Object.keys(S.art || {}).filter(p => p.startsWith(pre)).sort();
  const box = h('div', { class: 'fl' }, goneNote(st.path));
  if (!files.length) { box.append(h('div', { class: 'empty' }, 'The transcript doesn\'t mention any files in this folder.')); return box; }
  box.append(h('div', { class: 'muted', style: { fontSize: '12px', margin: '6px 0' } }, `${files.length} files from this folder are kept in the transcript:`));
  for (const p of files) {
    const a = S.art[p];
    const kinds = [...new Set(a.map(x => x.kind))].map(k => ({ image: '🖼', write: '✎', read: '📄' })[k]).join(' ');
    box.append(h('div', { class: 'fe', onclick: () => { st.open = p; renderPanel(); } }, h('span', {}, kinds), h('span', { class: 'nm', title: p }, p.slice(pre.length)), h('span', { class: 'sz' }, a.length + '×')));
  }
  return box;
}
async function openPath(p) {
  if (p.startsWith('~/')) p = S.info.home + p.slice(1);
  p = p.replace(/\/+$/, '') || '/';
  let st = { exists: false, dir: false };
  try { st = await api('/api/fs/stat?path=' + encodeURIComponent(p)); } catch { }
  const c = ctxInfo();
  if (st.dir) { S.fb.files = { root: p, path: p, open: null }; setTab('files'); return; }
  if (st.exists) return openInFiles(p);
  const parent = p.slice(0, p.lastIndexOf('/')) || '/';
  const key = c.scratch && p.startsWith(c.scratch + '/') ? 'scratch' : 'files';
  S.fb[key] = { root: key === 'scratch' ? c.scratch : parent, path: parent, open: p };
  setTab(key);
}
function openInFiles(p) {
  const c = ctxInfo();
  const key = c.cwd && p.startsWith(c.cwd + '/') ? 'files' : c.scratch && p.startsWith(c.scratch) ? 'scratch' : 'files';
  const root = key === 'files' ? (p.startsWith((c.cwd || '') + '/') ? c.cwd : p.slice(0, p.lastIndexOf('/'))) : c.scratch;
  S.fb[key] = { root, path: p.slice(0, p.lastIndexOf('/')), open: p };
  setTab(key);
}
function updateWatch() {
  const c = ctxInfo();
  const roots = [c.cwd, c.scratch, c.tasks].filter(Boolean);
  if (JSON.stringify(roots) === JSON.stringify(S.watchRoots)) return;
  S.watchRoots = roots;
  wsend({ type: 'watch', roots });
}
function onFs(m) {
  S.recentFs = S.recentFs || new Map();
  const now = Date.now();
  const r = cur();
  for (const [kind, p] of m.changes) {
    S.recentFs.set(p, now);
    if (S.view === 'run' && r && ['running', 'waiting'].includes(r.state) && m.root === r.cwd && !(S.changeList || []).some(c => c.path === p) && !S.liveChanges.some(c => c.path === p))
      S.fsTouched.set(p, { kind, t: now });
  }
  // refresh what is on screen if it changed
  const st = Object.values(S.fb).find(s => s && (S.tab === 'files' && s === S.fb.files || S.tab === 'scratch' && s === S.fb.scratch || S.tab === 'tasks' && s === S.fb.tasks || S.tab === 'scratch' && s === S.fb.tmpall));
  const hit = st && m.changes.some(([, p]) => st.open ? p === st.open : p.startsWith(st.path + '/') && !p.slice(st.path.length + 1).includes('/') || p === st.path);
  if (hit) debounce('fsr', () => { const keep = $('#panelBody').scrollTop; const src = $('#panelBody .src'); const atEnd = src && src.scrollHeight - src.scrollTop - src.clientHeight < 40; if (st) st.follow = atEnd; renderPanel(); setTimeout(() => { $('#panelBody').scrollTop = keep; }, 60); }, 350);
  if (S.tab === 'changes' && S.fsTouched.size) debounce('fsc', renderPanel, 800);
  else if (S.fsTouched.size) flashTab('changes');
}
const timers = {};
function debounce(k, fn, ms) { clearTimeout(timers[k]); timers[k] = setTimeout(fn, ms); }

async function renderGit(body, cwd) {
  if (!cwd) { body.append(h('div', { class: 'empty' }, 'No folder')); return; }
  body.append(h('div', { class: 'muted' }, 'Loading git status…'));
  try {
    const g = await api('/api/git?cwd=' + encodeURIComponent(cwd));
    body.innerHTML = '';
    if (!g.git) { body.append(h('div', { class: 'empty' }, `${tildify(cwd)} is not a git repository. The Changes tab still tracks Claude's edits.`)); return; }
    body.append(h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, h('b', { class: 'mono' }, tildify(g.top)), h('span', { class: 'grow' }), h('button', { class: 'link', onclick: renderPanel }, 'refresh')),
      h('pre', { class: 'out' }, g.status || 'clean'), g.diff ? renderDiff(g.diff) : h('div', { class: 'empty' }, 'No uncommitted changes'));
  } catch (e) { body.innerHTML = ''; body.append(h('div', { class: 'empty' }, e.message)); }
}
function renderInfo(body, c) {
  const i = S.init || {};
  const r = S.view === 'run' ? cur() : null;
  const kv = h('dl', { class: 'kv' });
  const add = (k, v) => v && kv.append(h('dt', {}, k), h('dd', {}, v));
  add('Session', c.sid); add('Folder', c.cwd); add('Model', i.model || r?.model); add('Mode', r?.mode || i.permissionMode);
  add('Claude Code', i.claude_code_version || S.info.version); add('Scratchpad', c.scratch ? c.scratch + (c.scratchSure ? '' : '  (?)') : '');
  add('Task outputs', c.tasks); add('Output style', i.output_style);
  body.append(kv);
  const pills = (title, arr) => arr?.length && body.append(h('div', { class: 'lbl', style: { marginTop: '8px' } }, `${title} (${arr.length})`), h('div', { class: 'pills' }, arr.map(x => h('span', {}, typeof x === 'string' ? x : (x.name || JSON.stringify(x)) + (x.status ? ' · ' + x.status : '')))));
  pills('Tools', i.tools); pills('Skills', i.skills); pills('Agents', i.agents); pills('MCP servers', i.mcp_servers); pills('Slash commands', (i.slash_commands || []).map(s => '/' + s)); pills('Memory files', i.memory_paths && Object.values(i.memory_paths).flat());
  if (!i.tools && S.view === 'transcript') body.append(h('div', { class: 'empty' }, 'Resume the session to see its tools, skills and MCP servers.'));
  if (r) body.append(h('button', { class: 'btn ghost sm', onclick: async () => { const d = await api(`/api/runs/${r.id}/stderr`); alertBox('Claude Code stderr', d.lines.join('\n') || '(nothing)'); } }, 'Show CLI log'));
}
function alertBox(title, text) {
  const w = h('div', { class: 'modal-wrap', onclick: e => { if (e.target === w) w.remove(); } }, h('div', { class: 'modal' }, h('h3', {}, title), h('pre', { class: 'out' }, text), h('div', { class: 'acts' }, h('button', { class: 'btn primary sm', onclick: () => w.remove() }, 'Close'))));
  document.body.append(w);
}

// ------------------------------------------------------------------ welcome / new session
function welcome() {
  S.runId = null; S.sessId = null;
  wsend({ type: 'sub', run: null });
  setView('new');
  const m = $('#main');
  m.innerHTML = '';
  const d = { ...(S.prefs.newDefaults || {}) };
  const cwds = [...new Set([...(S.info.recent_cwds || []), ...(S.info.projects || [])])];
  const cwd = h('input', { class: 'field', list: 'cwds', value: S.prefs.lastCwd || S.info.home || '', spellcheck: false });
  if (S.prefs.lastCwd) api('/api/fs/stat?path=' + encodeURIComponent(S.prefs.lastCwd)).then(st => { if (!st.dir && cwd.value === S.prefs.lastCwd) cwd.value = S.info.home; }).catch(() => { });
  const dl = h('datalist', { id: 'cwds' }, cwds.map(c => h('option', { value: c })));
  const model = sel(MODELS, d.model || '', v => (d.model = v));
  const mode = sel([['', 'From your settings (' + (S.info.defaultMode || 'default') + ')'], ...MODES], d.mode || '', v => (d.mode = v));
  const effort = sel(EFFORTS.map(e => [e, e || 'From your settings']), d.effort || '', v => (d.effort = v));
  const presetSel = sel([['', 'None (just Claude Code + your CLAUDE.md)'], ...S.presets.map(p => [p.id, p.name + (p.replace ? ' (replaces prompt)' : '')])], d.prompt_id ?? (S.presets.find(p => p.isDefault)?.id || ''), v => (d.prompt_id = v));
  const think = h('input', { type: 'checkbox', checked: d.thinking !== false });
  const text = h('textarea', { class: 'field', placeholder: 'What should Claude do? (optional: you can also start empty)  Ctrl+Enter starts' });
  const start = async () => {
    const body = { cwd: cwd.value.trim(), model: d.model, mode: d.mode, effort: d.effort, prompt_id: presetSel.value, thinking: think.checked, text: text.value.trim() };
    S.prefs.lastCwd = body.cwd; S.prefs.newDefaults = { model: d.model, mode: d.mode, effort: d.effort, prompt_id: presetSel.value, thinking: think.checked }; savePrefs();
    btn.disabled = true; btn.textContent = 'Starting Claude Code…';
    try { const r = await api('/api/runs', { method: 'POST', body }); openRun(r.id); }
    catch (e) { toast(e.message, 'err', 6000); btn.disabled = false; btn.textContent = 'Start'; }
  };
  text.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); start(); } });
  const btn = h('button', { class: 'btn primary lg', onclick: start }, 'Start');
  m.append(h('div', { class: 'page' }, h('div', { class: 'inner', style: { maxWidth: '820px' } },
    h('h2', {}, menuBtn(), 'New session'),
    h('div', { class: 'muted' }, `Runs your own Claude Code (${S.info.version || 'claude'}) on this laptop: your tools, login, CLAUDE.md, skills, MCP servers and permission rules.`),
    h('div', { class: 'form' },
      h('label', {}, 'Folder'), h('div', { style: { display: 'flex', gap: '8px' } }, cwd, dl, h('button', { class: 'btn ghost sm', onclick: () => pickFolder(cwd) }, 'Browse')),
      h('label', {}, 'Model'), model, h('label', {}, 'Permissions'), mode, h('label', {}, 'Effort'), effort,
      h('label', {}, 'Extra instructions'), h('div', { style: { display: 'flex', gap: '8px' } }, presetSel, h('button', { class: 'btn ghost sm', onclick: () => showPrompts() }, 'Manage')),
      h('label', {}, 'Show thinking'), h('label', { class: 'switch' }, think, h('span', { class: 'muted' }, 'stream summaries of Claude\'s thinking')),
      h('label', {}, 'First message'), text),
    h('div', {}, btn),
    h('div', { class: 'muted', style: { fontSize: '12.5px', marginTop: '10px' } }, 'Shortcuts: Ctrl+N new · Ctrl+K search history · Esc stop Claude · Shift+Tab permission mode · Alt+A / Alt+S / Alt+D answer a permission (Yes / Always / No) · Alt+1…6 panel tabs · Ctrl+J panel · Ctrl+B sidebar'))));
  setTimeout(() => text.focus(), 30);
}
function pickFolder(input) {
  let path = input.value || S.info.home;
  const list = h('div', { class: 'fl', style: { maxHeight: '50vh', overflow: 'auto' } });
  const cr = h('div', { class: 'mono' });
  const load = async () => {
    try {
      const d = await api('/api/fs/list?path=' + encodeURIComponent(path));
      path = d.path; cr.textContent = tildify(path); list.innerHTML = '';
      list.append(h('div', { class: 'fe dir', onclick: () => { path = d.parent; load(); } }, h('span', {}, '↰'), h('span', { class: 'nm' }, '..')));
      for (const e of d.entries.filter(e => e.dir)) list.append(h('div', { class: 'fe dir', onclick: () => { path = d.path + '/' + e.name; load(); } }, h('span', {}, '📁'), h('span', { class: 'nm' }, e.name)));
    } catch (e) { toast(e.message, 'err'); }
  };
  const w = h('div', { class: 'modal-wrap', onclick: e => { if (e.target === w) w.remove(); } }, h('div', { class: 'modal' }, h('h3', {}, 'Pick a folder'), cr, list,
    h('div', { class: 'acts' }, h('button', { class: 'btn ghost sm', onclick: () => w.remove() }, 'Cancel'), h('button', { class: 'btn primary sm', onclick: () => { input.value = path; w.remove(); } }, 'Use this folder'))));
  document.body.append(w); load();
}

// ------------------------------------------------------------------ editors: skills / instructions / prompts / trash
function editorPane(file, opts = {}) {
  const pane = h('div', { class: 'editor' });
  const ta = h('textarea', { spellcheck: false, readonly: !file.editable });
  const under = h('pre', { class: 'hl-under', 'aria-hidden': 'true' });
  const lang = HL.langFor(file.path);
  const paintHl = () => { under.innerHTML = HL.block(ta.value, lang || '') + '\n'; under.scrollTop = ta.scrollTop; under.scrollLeft = ta.scrollLeft; };
  ta.addEventListener('scroll', () => { under.scrollTop = ta.scrollTop; under.scrollLeft = ta.scrollLeft; });
  ta.addEventListener('input', () => requestAnimationFrame(paintHl));
  let mtime = 0, dirty = false;
  const status = h('span', { class: 'muted', style: { fontSize: '12px' } });
  const save = async () => {
    if (!file.editable) return;
    try {
      const r = await api('/api/fs/write', { method: 'POST', body: { path: file.path, text: ta.value, mtime: mtime || null } });
      mtime = r.mtime; dirty = false; status.textContent = 'Saved (backup kept in ~/.local/share/claude-desk/backups)'; toast('Saved', 'ok', 1500); opts.onSave?.();
    } catch (e) { toast(e.message, 'err', 6000); }
  };
  const load = async () => {
    try { const d = await api('/api/fs/read?path=' + encodeURIComponent(file.path)); ta.value = d.text ?? ''; mtime = d.mtime; status.textContent = ''; }
    catch (e) { ta.value = opts.template || ''; mtime = 0; status.textContent = 'New file: it is created when you save.'; }
    dirty = false; paintHl();
  };
  ta.addEventListener('input', () => { dirty = true; status.textContent = 'Unsaved changes  (Ctrl+S)'; });
  ta.addEventListener('keydown', e => {
    if (e.key === 's' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
    if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); const s = ta.selectionStart; ta.setRangeText('  ', s, ta.selectionEnd, 'end'); dirty = true; paintHl(); }
  });
  pane.append(h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
    h('b', { class: 'mono', style: { fontSize: '12.5px' } }, tildify(file.path)), file.editable ? null : h('span', { class: 'tag' }, 'read-only'), h('span', { class: 'grow' }), status,
    h('button', { class: 'btn ghost sm', onclick: load }, 'Reload'),
    file.editable && opts.deletable ? h('button', { class: 'btn ghost sm', onclick: opts.onDelete }, 'Delete') : null,
    file.editable ? h('button', { class: 'btn primary sm', onclick: save }, 'Save') : null),
    file.note ? h('div', { class: 'warn' }, file.note) : null, h('div', { class: 'hl-edit' }, under, ta));
  pane.isDirty = () => dirty;
  load();
  return pane;
}
function projectPicker(onchange) {
  const cwds = [...new Set([...(cur() ? [cur().cwd] : []), ...(S.info.recent_cwds || [])])];
  const s = sel([[S.info.home, 'Global only (home)'], ...cwds.filter(c => c !== S.info.home).map(c => [c, tildify(c)])], S.docCwd || (cur()?.cwd) || S.info.home, v => { S.docCwd = v; onchange(); });
  return s;
}
async function showSkills() {
  setView('skills');
  const m = $('#main'); m.innerHTML = '';
  const kind = S.skillKind || 'skill';
  const cwd = S.docCwd || cur()?.cwd || S.info.home;
  let items = [];
  try { items = await api('/api/skills?cwd=' + encodeURIComponent(cwd)); } catch (e) { toast(e.message, 'err'); }
  const list = h('div', { class: 'list' });
  const edit = h('div', {}, h('div', { class: 'empty' }, 'Pick one on the left, or make a new one.'));
  const seg = h('div', { class: 'seg' }, [['skill', 'Skills'], ['agent', 'Agents'], ['command', 'Commands']].map(([k, l]) => h('button', { class: k === kind ? 'on' : '', onclick: () => { S.skillKind = k; showSkills(); } }, l + ` (${items.filter(i => i.kind === k).length})`)));
  const filt = h('input', { class: 'field', placeholder: 'Filter', style: { width: '100%' } });
  const paint = () => {
    list.innerHTML = '';
    const q = filt.value.toLowerCase();
    for (const it of items.filter(i => i.kind === kind && (!q || (i.name + i.description).toLowerCase().includes(q)))) {
      list.append(h('div', { class: 'item' + (S.skillOpen === it.path ? ' on' : ''), onclick: () => { S.skillOpen = it.path; paint(); open(it); } },
        h('div', { class: 't' }, h('span', { class: 'tag ' + it.scope }, it.scope), h('span', {}, it.name)),
        h('div', { class: 's', title: it.description }, it.description)));
    }
    if (!list.children.length) list.append(h('div', { class: 'empty' }, `No ${kind}s yet.`));
  };
  const open = it => {
    edit.innerHTML = '';
    const pane = editorPane(it, { deletable: it.editable, onSave: () => { }, onDelete: async () => {
      const target = it.kind === 'skill' ? it.dir : it.path;
      if (!confirm(`Move ${tildify(target)} to claude-desk's Trash?`)) return;
      await api('/api/fs/delete', { method: 'POST', body: { path: target } }).then(() => toast('Moved to Trash', 'ok')).catch(e => toast(e.message, 'err'));
      S.skillOpen = null; showSkills();
    } });
    edit.append(pane);
    if (it.files && it.files.length > 1) edit.append(h('div', { class: 'lbl', style: { marginTop: '8px' } }, 'Files in this skill'), h('div', { class: 'pills' }, it.files.map(f => h('span', { style: { cursor: 'pointer' }, onclick: () => { edit.innerHTML = ''; edit.append(editorPane({ path: it.dir + '/' + f, editable: it.editable })); } }, f))));
  };
  filt.oninput = paint;
  m.append(h('div', { class: 'page' }, h('div', { class: 'inner', style: { maxWidth: '1400px' } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } }, h('h2', {}, menuBtn(), 'Skills, agents & commands'), seg, h('span', { class: 'grow' }),
      h('span', { class: 'muted' }, 'Project:'), projectPicker(showSkills), h('button', { class: 'btn primary sm', onclick: () => newSkill(kind, cwd) }, '+ New')),
    h('div', { class: 'muted', style: { fontSize: '12.5px' } }, {
      skill: 'Skills are folders with a SKILL.md. Claude loads one when its description matches the task. User skills live in ~/.claude/skills, project skills in <project>/.claude/skills.',
      agent: 'Subagents Claude can hand work to (its Agent tool). One .md file each, in ~/.claude/agents or <project>/.claude/agents.',
      command: 'Your own slash commands: /name runs the prompt in the file. One .md file each, in ~/.claude/commands or <project>/.claude/commands.'
    }[kind] + ' Changes apply to sessions started after you save.'),
    h('div', { class: 'split' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, filt, list), edit))));
  paint();
  const it = items.find(i => i.path === S.skillOpen); if (it) open(it);
}
function newSkill(kind, cwd) {
  const name = h('input', { class: 'field', placeholder: 'name-with-dashes' });
  const desc = h('textarea', { class: 'field', style: { height: '70px', padding: '8px' }, placeholder: kind === 'command' ? 'What the command does' : 'What it does AND when Claude should use it (Claude decides from this text)' });
  const scope = sel([['user', 'Mine (all projects)'], ...(cwd !== S.info.home ? [['project', 'This project: ' + tildify(cwd)]] : [])], 'user', () => { });
  const w = h('div', { class: 'modal-wrap' }, h('div', { class: 'modal' }, h('h3', {}, 'New ' + kind),
    h('div', { class: 'form' }, h('label', {}, 'Name'), name, h('label', {}, 'Description'), desc, h('label', {}, 'Where'), scope),
    h('div', { class: 'acts' }, h('button', { class: 'btn ghost sm', onclick: () => w.remove() }, 'Cancel'), h('button', { class: 'btn primary sm', onclick: async () => {
      try { const r = await api('/api/skills', { method: 'POST', body: { kind, scope: scope.value, name: name.value, description: desc.value, cwd } }); S.skillOpen = r.path; w.remove(); showSkills(); }
      catch (e) { toast(e.message, 'err'); }
    } }, 'Create'))));
  document.body.append(w); name.focus();
}
async function showDocs() {
  setView('docs');
  const m = $('#main'); m.innerHTML = '';
  const cwd = S.docCwd || cur()?.cwd || S.info.home;
  let items = [];
  try { items = await api('/api/docs?cwd=' + encodeURIComponent(cwd)); } catch (e) { toast(e.message, 'err'); }
  const list = h('div', { class: 'list' });
  const edit = h('div', {}, h('div', { class: 'empty' }, 'Pick a file.'));
  let lastG = '';
  for (const it of items) {
    if (it.group !== lastG) { list.append(h('div', { class: 'grp' }, it.group)); lastG = it.group; }
    list.append(h('div', { class: 'item' + (S.docOpen === it.path ? ' on' : ''), onclick: () => { S.docOpen = it.path; showDocs(); } },
      h('div', { class: 't' }, h('span', {}, it.label), it.exists ? null : h('span', { class: 'tag' }, 'not created')), h('div', { class: 's' }, it.note || tildify(it.path))));
  }
  const it = items.find(i => i.path === S.docOpen);
  if (it) { edit.innerHTML = ''; edit.append(editorPane(it, { template: it.label.includes('CLAUDE') ? '# Notes for Claude\n\n' : '' })); }
  m.append(h('div', { class: 'page' }, h('div', { class: 'inner', style: { maxWidth: '1400px' } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } }, h('h2', {}, menuBtn(), 'Instructions & memory'), h('span', { class: 'grow' }), h('span', { class: 'muted' }, 'Project:'), projectPicker(showDocs)),
    h('div', { class: 'muted', style: { fontSize: '12.5px' } }, 'CLAUDE.md files are read at the start of every session (global, then the project\'s). Memory files are what Claude saved about a project. Saving keeps a backup of the old version.'),
    h('div', { class: 'split' }, list, edit))));
}
async function showPrompts() {
  setView('prompts');
  const m = $('#main'); m.innerHTML = '';
  S.presets = await api('/api/presets').catch(() => []);
  let curId = S.presetOpen || S.presets[0]?.id;
  const list = h('div', { class: 'list' });
  const edit = h('div', { class: 'editor' });
  const saveAll = async () => { await api('/api/presets', { method: 'PUT', body: S.presets }).then(() => toast('Saved', 'ok', 1500)).catch(e => toast(e.message, 'err')); paint(); };
  const paint = () => {
    list.innerHTML = '';
    for (const p of S.presets) list.append(h('div', { class: 'item' + (p.id === curId ? ' on' : ''), onclick: () => { curId = p.id; S.presetOpen = p.id; paint(); } },
      h('div', { class: 't' }, p.isDefault ? h('span', { class: 'tag user' }, 'default') : null, p.replace ? h('span', { class: 'tag project' }, 'replaces') : null, h('span', {}, p.name || 'Untitled')),
      h('div', { class: 's' }, (p.text || '').slice(0, 80))));
    if (!S.presets.length) list.append(h('div', { class: 'empty' }, 'No presets yet.'));
    edit.innerHTML = '';
    const p = S.presets.find(x => x.id === curId);
    if (!p) return;
    const name = h('input', { class: 'field', value: p.name || '' });
    const ta = h('textarea', { spellcheck: false }, p.text || '');
    const rep = h('input', { type: 'checkbox', checked: !!p.replace });
    const def = h('input', { type: 'checkbox', checked: !!p.isDefault });
    const apply = () => { p.name = name.value; p.text = ta.value; p.replace = rep.checked; if (def.checked) S.presets.forEach(x => (x.isDefault = x === p)); else p.isDefault = false; };
    ta.addEventListener('keydown', e => { if (e.key === 's' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); apply(); saveAll(); } });
    edit.append(h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, name, h('span', { class: 'grow' }),
      h('button', { class: 'btn ghost sm', onclick: () => { if (confirm('Delete this preset?')) { S.presets = S.presets.filter(x => x !== p); curId = S.presets[0]?.id; saveAll(); } } }, 'Delete'),
      h('button', { class: 'btn primary sm', onclick: () => { apply(); saveAll(); } }, 'Save')),
      h('label', { class: 'switch' }, def, 'Pre-select for new sessions'),
      h('label', { class: 'switch' }, rep, 'Replace Claude Code\'s whole system prompt (expert: Claude loses its built-in instructions for tools, git and safety; your CLAUDE.md still loads)'),
      ta);
  };
  m.append(h('div', { class: 'page' }, h('div', { class: 'inner', style: { maxWidth: '1400px' } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px' } }, h('h2', {}, menuBtn(), 'System prompt presets'), h('span', { class: 'grow' }),
      h('button', { class: 'btn primary sm', onclick: () => { const p = { id: Math.random().toString(36).slice(2, 10), name: 'New preset', text: '' }; S.presets.push(p); curId = p.id; paint(); } }, '+ New')),
    h('div', { class: 'muted', style: { fontSize: '12.5px' } }, 'A preset is extra text added to the end of Claude Code\'s system prompt for sessions you start with it (picked on the New session page). Use it for roles or rules you only want sometimes; things you want always belong in CLAUDE.md (Instructions). Ctrl+S saves.'),
    h('div', { class: 'split' }, list, edit))));
  paint();
}
async function showTrash() {
  setView('trash');
  const m = $('#main'); m.innerHTML = '';
  const items = await api('/api/trash').catch(() => []);
  const list = h('div', { class: 'list', style: { maxHeight: 'none' } });
  for (const t of items) list.append(h('div', { class: 'item' }, h('div', { class: 't' }, h('span', { class: 'grow' }, t.title || t.name),
    h('button', { class: 'btn ghost sm', onclick: async () => { await api('/api/trash', { method: 'POST', body: { name: t.name } }).then(() => toast('Restored', 'ok')).catch(e => toast(e.message, 'err')); showTrash(); loadSessions(); } }, 'Restore')),
    h('div', { class: 's' }, 'deleted ' + ago(t.deleted))));
  if (!items.length) list.append(h('div', { class: 'empty' }, 'Trash is empty.'));
  m.append(h('div', { class: 'page' }, h('div', { class: 'inner' }, h('h2', {}, menuBtn(), 'Trash'),
    h('div', { class: 'muted' }, 'Sessions, skills and files you deleted here. Nothing is ever hard-deleted by claude-desk; the folder is ~/.local/share/claude-desk/trash.'), list)));
}

// ------------------------------------------------------------------ look: code colours + fonts
const THEMES = {
  'flexoki-dark': { name: 'Flexoki Dark', bg: '#100F0F', fg: '#CECDC3', ln: '#575653', com: '#878580', kw: '#879A39', str: '#3AA99F', num: '#8B7EC8', fn: '#DA702C', ty: '#D0A215', con: '#CE5D97', var: '#4385BE', attr: '#4385BE', tag: '#4385BE', meta: '#CE5D97', op: '#878580', prop: '#CECDC3', add: '#879A39', rem: '#D14D41' },
  'flexoki-light': { name: 'Flexoki Light', bg: '#FFFCF0', fg: '#100F0F', ln: '#B7B5AC', com: '#878580', kw: '#66800B', str: '#24837B', num: '#5E409D', fn: '#BC5215', ty: '#AD8301', con: '#A02F6F', var: '#205EA6', attr: '#205EA6', tag: '#205EA6', meta: '#A02F6F', op: '#6F6E69', prop: '#100F0F', add: '#66800B', rem: '#AF3029' },
  'desk': { name: 'Claude Desk (app colours)', bg: '#0b0912', fg: '#f1eefa', ln: '#5a5274', com: '#7d7598', kw: '#a57bff', str: '#bdfe00', num: '#ffe500', fn: '#ffb86b', ty: '#ffe500', con: '#ff7ab6', var: '#7cc4ff', attr: '#7cc4ff', tag: '#a57bff', meta: '#ff7ab6', op: '#a49cbc', prop: '#e2dcf5', add: '#bdfe00', rem: '#ff4d5e' },
  'tokyo-night': { name: 'Tokyo Night', bg: '#1a1b26', fg: '#c0caf5', ln: '#3b4261', com: '#565f89', kw: '#bb9af7', str: '#9ece6a', num: '#ff9e64', fn: '#7aa2f7', ty: '#2ac3de', con: '#ff9e64', var: '#7dcfff', attr: '#73daca', tag: '#f7768e', meta: '#e0af68', op: '#89ddff', prop: '#73daca', add: '#9ece6a', rem: '#f7768e' },
  'catppuccin': { name: 'Catppuccin Mocha', bg: '#1e1e2e', fg: '#cdd6f4', ln: '#45475a', com: '#6c7086', kw: '#cba6f7', str: '#a6e3a1', num: '#fab387', fn: '#89b4fa', ty: '#f9e2af', con: '#fab387', var: '#eba0ac', attr: '#89dceb', tag: '#cba6f7', meta: '#f5c2e7', op: '#94e2d5', prop: '#b4befe', add: '#a6e3a1', rem: '#f38ba8' },
  'gruvbox': { name: 'Gruvbox Dark', bg: '#1d2021', fg: '#ebdbb2', ln: '#504945', com: '#928374', kw: '#fb4934', str: '#b8bb26', num: '#d3869b', fn: '#8ec07c', ty: '#fabd2f', con: '#d3869b', var: '#83a598', attr: '#fabd2f', tag: '#fb4934', meta: '#fe8019', op: '#fe8019', prop: '#83a598', add: '#b8bb26', rem: '#fb4934' },
  'one-dark': { name: 'One Dark', bg: '#282c34', fg: '#abb2bf', ln: '#4b5263', com: '#5c6370', kw: '#c678dd', str: '#98c379', num: '#d19a66', fn: '#61afef', ty: '#e5c07b', con: '#d19a66', var: '#e06c75', attr: '#d19a66', tag: '#e06c75', meta: '#c678dd', op: '#56b6c2', prop: '#e06c75', add: '#98c379', rem: '#e06c75' },
  'dracula': { name: 'Dracula', bg: '#282a36', fg: '#f8f8f2', ln: '#44475a', com: '#6272a4', kw: '#ff79c6', str: '#f1fa8c', num: '#bd93f9', fn: '#50fa7b', ty: '#8be9fd', con: '#bd93f9', var: '#f8f8f2', attr: '#50fa7b', tag: '#ff79c6', meta: '#50fa7b', op: '#ff79c6', prop: '#f8f8f2', add: '#50fa7b', rem: '#ff5555' },
  'kanagawa': { name: 'Kanagawa', bg: '#1f1f28', fg: '#dcd7ba', ln: '#54546d', com: '#727169', kw: '#957fb8', str: '#98bb6c', num: '#d27e99', fn: '#7e9cd8', ty: '#7aa89f', con: '#ffa066', var: '#e6c384', attr: '#e6c384', tag: '#e46876', meta: '#e46876', op: '#c0a36e', prop: '#e6c384', add: '#98bb6c', rem: '#e46876' },
  'nord': { name: 'Nord', bg: '#2e3440', fg: '#d8dee9', ln: '#4c566a', com: '#616e88', kw: '#81a1c1', str: '#a3be8c', num: '#b48ead', fn: '#88c0d0', ty: '#8fbcbb', con: '#b48ead', var: '#d8dee9', attr: '#8fbcbb', tag: '#81a1c1', meta: '#d08770', op: '#81a1c1', prop: '#d8dee9', add: '#a3be8c', rem: '#bf616a' },
  'rose-pine': { name: 'Rosé Pine', bg: '#191724', fg: '#e0def4', ln: '#403d52', com: '#6e6a86', kw: '#31748f', str: '#f6c177', num: '#eb6f92', fn: '#ebbcba', ty: '#9ccfd8', con: '#f6c177', var: '#e0def4', attr: '#c4a7e7', tag: '#9ccfd8', meta: '#c4a7e7', op: '#908caa', prop: '#c4a7e7', add: '#9ccfd8', rem: '#eb6f92' },
  'github-dark': { name: 'GitHub Dark', bg: '#0d1117', fg: '#e6edf3', ln: '#30363d', com: '#8b949e', kw: '#ff7b72', str: '#a5d6ff', num: '#79c0ff', fn: '#d2a8ff', ty: '#ffa657', con: '#79c0ff', var: '#ffa657', attr: '#79c0ff', tag: '#7ee787', meta: '#d2a8ff', op: '#ff7b72', prop: '#79c0ff', add: '#3fb950', rem: '#f85149' },
};
const LOOK = { codeTheme: 'flexoki-dark', codeFont: 'JetBrainsMono Nerd Font', uiFont: 'JetBrainsMono Nerd Font', codeSize: 13, uiSize: 14, ligatures: true };
const look = () => ({ ...LOOK, ...(S.prefs.look || {}) });
// The same font has different names per platform (Nerd Fonts v3 on Windows: "JetBrainsMono NF", "… NFM").
const CODE_FALLBACK = ['JetBrainsMono Nerd Font', 'JetBrainsMono NF', 'JetBrainsMono Nerd Font Mono', 'JetBrainsMono NFM',
  'JetBrains Mono', 'Cascadia Code', 'Cascadia Mono', 'Fira Code', 'Consolas', 'DejaVu Sans Mono', 'Menlo'];
const CANDIDATES = [...CODE_FALLBACK, 'JetBrainsMonoNL Nerd Font', 'JetBrainsMonoNL NF', 'CaskaydiaCove Nerd Font', 'CaskaydiaCove NF',
  'Hack Nerd Font', 'Hack', 'FiraCode Nerd Font', 'Fira Mono', 'Source Code Pro', 'IBM Plex Mono', 'Iosevka', 'Ubuntu Mono',
  'Roboto Mono', 'Inconsolata', 'Courier New', 'Lucida Console', 'MonoLisa', 'MonoLisa Nerd Font'];
// Is a font installed where the page is drawn (the browser's OS)? Compare text widths against plain fallbacks.
const _fc = document.createElement('canvas').getContext('2d');
function fontInstalled(name) {
  const t = 'mmmmmmmmmmlli10OO@#WW', w = f => { _fc.font = `72px ${f}`; return _fc.measureText(t).width; };
  return ['monospace', 'serif', 'sans-serif'].some(b => w(`"${name}", ${b}`) !== w(b));
}
function firstInstalled(list) { return list.find(fontInstalled) || null; }
function hexA(hex, a) { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16 & 255}, ${n >> 8 & 255}, ${n & 255}, ${a})`; }
function applyLook() {
  const L = look(), t = THEMES[L.codeTheme] || THEMES['flexoki-dark'], r = document.documentElement.style;
  const q = f => `"${f}"`;
  const chain = [...new Set([L.codeFont, ...CODE_FALLBACK])].map(q).join(', ');
  r.setProperty('--mono', `${chain}, ui-monospace, monospace`);
  r.setProperty('--body', L.uiFont === 'Saira' ? '"Saira", system-ui, sans-serif'
    : `${[...new Set([L.uiFont, ...CODE_FALLBACK])].map(q).join(', ')}, system-ui, sans-serif`);
  r.setProperty('--code-size', L.codeSize + 'px');
  r.setProperty('--ui-size', L.uiSize + 'px');
  r.setProperty('--liga', L.ligatures ? 'normal' : 'none');
  for (const k of ['bg', 'fg', 'ln', 'com', 'kw', 'str', 'num', 'fn', 'ty', 'con', 'var', 'attr', 'tag', 'meta', 'op', 'prop']) r.setProperty('--c-' + k, t[k]);
  r.setProperty('--c-add-bg', hexA(t.add, .14)); r.setProperty('--c-rem-bg', hexA(t.rem, .16));
  r.setProperty('--c-add', t.add); r.setProperty('--c-rem', t.rem);
  r.setProperty('--c-border', hexA(t.fg, .12));
}
const SAMPLE = `# guide builder\nimport json\n\nclass Page:\n    def __init__(self, n: int = 3):\n        self.title = f"Chapter {n}"  # numbered\n        return None\n\nfor p in range(10):\n    print(json.dumps({"page": p, "ok": True}))`;
async function showSettings() {
  setView('settings');
  const m = $('#main'); m.innerHTML = '';
  let fonts = [];
  try { fonts = await api('/api/fonts'); } catch { }
  const L = look();
  const set = (k, v) => { S.prefs.look = { ...look(), [k]: v }; savePrefs(); applyLook(); if (k.endsWith('Font')) showSettings(); else paint(); };
  const grid = h('div', { class: 'themes' });
  const paint = () => {
    grid.innerHTML = '';
    for (const [id, t] of Object.entries(THEMES)) {
      const card = h('div', { class: 'theme' + (look().codeTheme === id ? ' on' : ''), onclick: () => set('codeTheme', id) },
        h('div', { class: 'tname' }, t.name));
      const pv = codeView(SAMPLE, 'x.py', {});
      pv.classList.add('preview');
      // each preview uses its own colours
      for (const k of ['bg', 'fg', 'ln', 'com', 'kw', 'str', 'num', 'fn', 'ty', 'con', 'var', 'attr', 'tag', 'meta', 'op', 'prop']) pv.style.setProperty('--c-' + k, t[k]);
      pv.style.setProperty('--c-border', hexA(t.fg, .12));
      card.append(pv);
      grid.append(card);
    }
  };
  const avail = [...new Set([...CANDIDATES, ...fonts])].filter(fontInstalled);
  const usedFor = k => { const v = look()[k]; return v === 'Saira' ? 'Saira' : fontInstalled(v) ? v : firstInstalled(CODE_FALLBACK) || 'the browser default monospace'; };
  const fontSel = (k, list) => {
    const cur = look()[k];
    const opts = [...new Set([...(list.includes(cur) ? [] : [cur]), ...list])].map(f => [f, f + (f === 'Saira' || fontInstalled(f) ? '' : '  (not installed here)')]);
    const s = sel([...opts, ['__other', 'Other… (type a name)']], cur, v => {
      if (v !== '__other') return set(k, v);
      const name = prompt('Font name exactly as installed (e.g. JetBrainsMono NF)', cur);
      if (name && name.trim()) set(k, name.trim()); else paint();
    });
    const u = usedFor(k);
    return h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center' } }, s,
      h('span', { class: u === cur ? 'muted' : 'warn', style: { fontSize: '12px' } }, u === cur ? '✓ installed' : `not found here, showing ${u}`));
  };
  const monos = avail.length ? avail : ['JetBrainsMono Nerd Font'];
  const sizeSel = (k, list) => sel(list.map(n => [n, n + ' px']), look()[k], v => set(k, +v));
  const liga = h('input', { type: 'checkbox', checked: L.ligatures, onchange: e => set('ligatures', e.target.checked) });
  m.append(h('div', { class: 'page' }, h('div', { class: 'inner', style: { maxWidth: '1300px' } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px' } }, h('h2', {}, menuBtn(), 'Settings'), h('span', { class: 'grow' }),
      h('span', { class: 'muted', style: { fontSize: '12px' } }, `claude-desk server · ${S.info.version || ''}`),
      h('button', { class: 'btn ghost sm', onclick: restartServer, title: 'Reload the server (open sessions are reopened)' }, '⟳ Restart server')),
    h('div', { class: 'form', style: { maxWidth: '760px' } },
      h('label', {}, 'Code font'), fontSel('codeFont', monos),
      h('label', {}, 'Text font'), fontSel('uiFont', [...new Set([...monos, 'Saira'])]),
      h('label', {}, 'Code size'), sizeSel('codeSize', [11, 12, 12.5, 13, 14, 15, 16]),
      h('label', {}, 'Text size'), sizeSel('uiSize', [13, 14, 15, 16, 17]),
      h('label', {}, 'Ligatures'), h('label', { class: 'switch' }, liga, h('span', { class: 'muted' }, 'join -> != => === into single symbols (JetBrains Mono)'))),
    h('div', { class: 'muted', style: { fontSize: '12.5px' } }, 'Headings and buttons keep the Saira Condensed theme font. Code colours apply to code blocks, diffs, the file viewer, Read/Write cards, commands and the editors.'),
    h('div', { class: 'sec-h', style: { padding: '6px 0 0' } }, 'Code colour scheme'),
    grid)));
  paint();
}

// ------------------------------------------------------------------ restart the server from the UI
async function restartServer() {
  const open = S.runs.filter(r => !['dead', 'closed'].includes(r.state));
  const busy = open.filter(r => ['running', 'waiting'].includes(r.state));
  if (busy.length && !confirm(`Claude is still working in ${busy.length} session${busy.length > 1 ? 's' : ''} (${busy.map(r => r.title || base(r.cwd)).join(', ')}). Restarting stops that step. Restart anyway?`)) return;
  const ov = h('div', { class: 'modal-wrap restarting' }, h('div', { class: 'modal', style: { alignItems: 'center', textAlign: 'center' } },
    h('span', { class: 'spin lg' }), h('h3', {}, 'Restarting claude-desk…'),
    h('div', { class: 'muted', id: 'rsMsg' }, open.length ? `${open.length} open session${open.length > 1 ? 's' : ''} will be reopened.` : 'Back in a few seconds.')));
  document.body.append(ov);
  try { await api('/api/restart', { method: 'POST', body: {} }); }
  catch (e) { ov.remove(); toast('Restart failed: ' + e.message, 'err', 6000); return; }
  const t0 = Date.now();
  await new Promise(r => setTimeout(r, 1500));
  for (; ;) {
    try { const r = await fetch('/api/ping', { cache: 'no-store' }); if (r.ok) break; } catch { }
    if (Date.now() - t0 > 30000) { $('#rsMsg').textContent = 'The server has not come back after 30 s. Run claude-desk in a terminal, or see ~/.local/state/claude-desk.log.'; return; }
    await new Promise(r => setTimeout(r, 400));
  }
  sessionStorage.cdAfterRestart = S.runId ? (cur()?.session_id || '') : '';
  location.reload();
}

// ------------------------------------------------------------------ image popup
document.addEventListener('click', e => {
  const img = e.target.closest('img.zoomable');
  if (!img || e.target.closest('.lightbox')) return;
  const scope = img.closest('#feed, #panelBody') || document;
  const all = [...scope.querySelectorAll('img.zoomable')];
  lightbox(all, Math.max(0, all.indexOf(img)));
});
function lightbox(imgs, k) {
  $('.lightbox')?.remove();
  const big = h('img', {});
  const cap = h('span', { class: 'cap' });
  const count = h('span', { class: 'muted' });
  const newTab = h('a', { class: 'btn ghost sm', target: '_blank', rel: 'noopener' }, 'Open in tab');
  const wrap = h('div', { class: 'imgwrap' }, big);
  const show = () => {
    const im = imgs[k];
    big.src = im.src; newTab.href = im.src;
    cap.textContent = im.dataset.path ? tildify(im.dataset.path) : '';
    count.textContent = imgs.length > 1 ? `${k + 1} / ${imgs.length}` : '';
    wrap.classList.remove('full'); wrap.scrollTop = 0;
  };
  const go = d => { if (imgs.length > 1) { k = (k + d + imgs.length) % imgs.length; show(); } };
  const close = () => { lb.remove(); document.removeEventListener('keydown', keys, true); };
  const keys = e => {
    const key = e.key.toLowerCase();
    if (key === 'escape' || key === 'q') close();
    else if (key === 'arrowright' || key === 'd') go(1);
    else if (key === 'arrowleft' || key === 'a') go(-1);
    else if (key === 'f' || key === ' ' || key === 'z') wrap.classList.toggle('full');
    else return;
    e.preventDefault(); e.stopPropagation();
  };
  big.onclick = e => { e.stopPropagation(); wrap.classList.toggle('full'); };
  const lb = h('div', { class: 'lightbox', onclick: e => { if (e.target === lb || e.target === wrap) close(); } },
    h('div', { class: 'lbbar' }, count, cap, h('span', { class: 'grow' }),
      h('span', { class: 'muted', style: { fontSize: '12px' } }, 'A/D or ←/→ browse · click or F = actual size · Esc closes'),
      imgs.length > 1 ? h('button', { class: 'btn ghost sm', onclick: () => go(-1) }, '←') : null,
      imgs.length > 1 ? h('button', { class: 'btn ghost sm', onclick: () => go(1) }, '→') : null,
      newTab, h('button', { class: 'btn primary sm', onclick: close }, 'Close')),
    wrap);
  document.body.append(lb);
  document.addEventListener('keydown', keys, true);
  show();
}

// ------------------------------------------------------------------ prefs + keys + boot
function savePrefs() { debounce('prefs', () => api('/api/prefs', { method: 'PUT', body: S.prefs }).catch(() => { }), 400); }
function typing(e) { const t = e.target; return t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.isContentEditable); }
document.addEventListener('keydown', e => {
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'n') { e.preventDefault(); welcome(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'k') { e.preventDefault(); $('#sessSearch').focus(); $('#sessSearch').select(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'b') { e.preventDefault(); $('#app').classList.toggle(innerWidth <= 1150 ? 'show-side' : 'no-side'); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'j') { e.preventDefault(); togglePanel(); return; }
  if (e.altKey && /^[1-6]$/.test(e.key)) { e.preventDefault(); setTab(TABS[+e.key - 1][0]); return; }
  const perm = $('#dock .perm');
  if (perm && ((e.altKey && ['a', 's', 'd'].includes(k)) || (!typing(e) && !e.ctrlKey && ['a', 's', 'd'].includes(k)))) {
    e.preventDefault();
    if (k === 'a') perm._allow(); else if (k === 's') { const b = [...perm.querySelectorAll('button')].find(b => b.textContent.startsWith('Always')); b ? b.click() : perm._allow(); } else perm._deny();
    return;
  }
  if (e.key === 'Escape' && !$('.modal-wrap')) { const r = cur(); if (S.view === 'run' && r && ['running', 'waiting'].includes(r.state)) { e.preventDefault(); interrupt(); } return; }
  if (e.key === 'Escape' && $('.modal-wrap')) { $('.modal-wrap').remove(); return; }
  if (e.shiftKey && e.key === 'Tab' && S.view === 'run' && cur()) {
    e.preventDefault();
    const order = ['default', 'acceptEdits', 'plan', 'auto'];
    const nx = order[(order.indexOf(cur().mode || 'default') + 1) % order.length];
    setMode(nx).then(() => toast('Mode: ' + MODES.find(m => m[0] === nx)[1], '', 1500));
    return;
  }
  if (S.view === 'transcript' && !typing(e) && k === 'r') { resume(S.sessId, S.sessData?.info?.cwd); }
});
$('#newBtn').onclick = welcome;
$('#restartBtn').onclick = restartServer;
$('#sessSearch').oninput = renderSessions;
$('#sessSearch').addEventListener('keydown', e => { if (e.key === 'Enter') { const f = $('#sessList .item'); f && f.click(); } if (e.key === 'Escape') { e.target.value = ''; renderSessions(); e.target.blur(); } });
$('#sessRefresh').onclick = loadSessions;
$$('#sideNav .btn').forEach(b => b.onclick = () => ({ skills: showSkills, docs: showDocs, prompts: showPrompts, trash: showTrash, settings: showSettings })[b.dataset.view]());
(() => { // resizable right panel
  const app = $('#app'); let drag = false;
  $('#panelResize').addEventListener('mousedown', e => { drag = true; e.preventDefault(); });
  addEventListener('mousemove', e => { if (!drag) return; const w = Math.max(300, Math.min(innerWidth - 600, innerWidth - e.clientX)); app.style.setProperty('--panel', w + 'px'); });
  addEventListener('mouseup', () => { if (drag) { drag = false; S.prefs.panelW = app.style.getPropertyValue('--panel'); savePrefs(); } });
})();

(async function boot() {
  try {
    [S.info, S.prefs, S.presets] = await Promise.all([api('/api/info'), api('/api/prefs'), api('/api/presets')]);
  } catch (e) { $('#main').append(h('div', { class: 'state err' }, h('h2', {}, menuBtn(), 'No server'), e.message)); return; }
  applyLook();
  if (S.prefs.panelW && innerWidth > 1150) $('#app').style.setProperty('--panel', S.prefs.panelW);
  if (innerWidth <= 1150) S.prefs.panelHidden = true;
  connect();
  await loadSessions();
  const live = S.runs.find(r => !['closed', 'dead'].includes(r.state));
  const back = sessionStorage.cdAfterRestart; delete sessionStorage.cdAfterRestart;
  if (back) {
    for (let k = 0; k < 40 && !S.runs.some(r => r.session_id === back); k++) await new Promise(r => setTimeout(r, 250));
    const r = S.runs.find(r => r.session_id === back);
    if (r) { openRun(r.id); toast('Restarted', 'ok', 1500); }
  } else if (back === '') toast('Restarted', 'ok', 1500);
  setTimeout(() => { if (S.view === 'welcome') { const l = S.runs.find(r => !['closed', 'dead'].includes(r.state)); l ? openRun(l.id) : welcome(); } }, 250);
  setInterval(() => { if (!document.hidden) loadSessions(); }, 30000);
})();
