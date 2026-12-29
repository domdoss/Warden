/* Warden — Work dashboard.
 * A clean, work-focused surface over the live Warden APIs:
 *   chat with Warden (Atlas)  ·  the plan + task loop front and centre
 *   per-persona model pickers (Warden / Taskmaster)  ·  plan mode
 */
(() => {
  'use strict';

  const JID = 'owner@local';
  const K_THEME = 'warden.biz.theme';
  const K_PROJECT = 'warden.biz.project';

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  const ICON_SUN = '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="4" stroke="currentColor" stroke-width="1.8"/><path d="M12 2v2.2M12 19.8V22M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2 12h2.2M19.8 12H22M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const ICON_MOON = '<svg viewBox="0 0 24 24" fill="none"><path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';

  const state = {
    messages: [],
    msgSig: '',
    waiting: false,
    lastSendAt: 0,
    busy: false,

    projects: [],
    projectId: null,
    project: null,
    projectSig: '',

    loop: null,
    loopSig: '',

    planMode: false, // on once a message is sent in this tab (viewing does not enable it)
    taskMode: null,
    tmNotice: null,

    models: { warden: '', taskmaster: '', vulkan: '', taskloop: '' },
    catalog: [],

    filter: 'all',
    expanded: new Set(),
    descOpen: false,
    editing: null, // { taskId, draft } while a task is being edited inline

    conn: null,

    busy: false,
    mine: false,
    mineBusySeen: false,
    overlayShown: false,
  };

  // ── helpers ──────────────────────────────────────────────────────────

  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', headers: {} };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    let res;
    try {
      res = await fetch(path, init);
    } catch (e) {
      setConn(false);
      throw new Error('Cannot reach Warden');
    }
    setConn(true);
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON body */ }
    if (!res.ok) {
      const raw = data && (data.error || data.message);
      throw new Error(typeof raw === 'string' ? raw : (raw ? JSON.stringify(raw) : `HTTP ${res.status}`));
    }
    return data;
  }

  function setConn(ok) {
    if (state.conn === ok) return;
    state.conn = ok;
    const el = $('conn');
    el.classList.toggle('is-on', ok);
    el.classList.toggle('is-off', !ok);
    $('connText').textContent = ok ? 'Live' : 'Offline';
    el.title = ok ? 'Connected to the local Warden service' : 'Cannot reach the Warden service';
  }

  let toastTimer = null;
  function toast(msg, kind = '') {
    const el = $('toast');
    el.textContent = msg;
    el.className = 'toast is-show' + (kind ? ` is-${kind}` : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'toast'; }, 2600);
  }

  function fmtAgo(iso) {
    if (!iso) return '';
    const t = new Date(iso).getTime();
    if (!Number.isFinite(t) || t <= 0) return '';
    const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  }

  function isCloud(v) {
    const s = String(v || '');
    return /:cloud(\b|$)/i.test(s) || /^cloud\//i.test(s);
  }

  // ── theme ────────────────────────────────────────────────────────────

  const PARAMS = new URLSearchParams(location.search);
  const EMBED = PARAMS.get('embed') === '1';
  const WARDEN_THEME = { dark: 'warden-dark', light: 'warden-light' };

  function applyTheme(t) {
    document.documentElement.dataset.theme = t;
    if (EMBED) return; // themed by the Warden dashboard it is embedded in
    $('themeToggle').innerHTML = t === 'dark' ? ICON_SUN : ICON_MOON;
    try { localStorage.setItem(K_THEME, t); } catch { /* private mode */ }
  }

  function initTheme() {
    if (EMBED) {
      document.body.classList.add('is-embed');
      const t = PARAMS.get('theme') === 'light' ? 'light' : 'dark';
      applyTheme(WARDEN_THEME[t]);
      window.addEventListener('message', (e) => {
        if (e.origin !== location.origin) return;
        if (e.data && e.data.type === 'warden-theme') {
          applyTheme(WARDEN_THEME[e.data.theme === 'light' ? 'light' : 'dark']);
        }
      });
      return;
    }
    let t = 'light';
    try { t = localStorage.getItem(K_THEME) || 'light'; } catch { /* ignore */ }
    applyTheme(t === 'dark' ? 'dark' : 'light');
  }

  // ── models (full picker per persona) ─────────────────────────────────

  const optLabel = (v) => (state.catalog.find((o) => o.value === v) || {}).label || v;

  async function loadSettings() {
    const d = await api('/api/settings');
    state.models.warden = String(d.atlasModel || '').replace(/^local:/, '');
    state.models.taskmaster = String(d.taskmasterModel || '');
    state.models.vulkan = String(d.vulkanModel || '');
    state.models.taskloop = String(d.taskLoopModel || '');
  }

  function fillModelSelect(sel, current) {
    const groups = new Map();
    for (const o of state.catalog) {
      if (!groups.has(o.group)) groups.set(o.group, []);
      groups.get(o.group).push(o);
    }
    sel.innerHTML = '';
    if (!current) {
      const ph = document.createElement('option');
      ph.value = '';
      ph.textContent = 'Not set';
      ph.disabled = true;
      ph.selected = true;
      sel.appendChild(ph);
    }
    for (const [g, opts] of groups) {
      const og = document.createElement('optgroup');
      og.label = g;
      for (const o of opts) {
        const op = document.createElement('option');
        op.value = o.value;
        op.textContent = o.label;
        og.appendChild(op);
      }
      sel.appendChild(og);
    }
    if (current && !state.catalog.some((o) => o.value === current)) {
      const op = document.createElement('option');
      op.value = current;
      op.textContent = current;
      sel.appendChild(op);
    }
    sel.value = current || '';
  }

  async function loadCatalog() {
    const [ot, mr] = await Promise.allSettled([api('/api/ollama/test'), api('/api/models')]);
    const map = new Map();
    const add = (value, label, group, cloud) => {
      const v = String(value || '').trim();
      if (!v || map.has(v)) return;
      map.set(v, { value: v, label: String(label || v).trim() || v, group, cloud: !!cloud });
    };

    if (ot.status === 'fulfilled' && ot.value) {
      const d = ot.value;
      const fn = d.friendlyNames || {};
      for (const m of (d.models || [])) {
        const v = typeof m === 'string' ? m : (m && m.id);
        if (!v) continue;
        const cloud = isCloud(v);
        add(v, fn[v] || v, cloud ? 'Cloud' : 'Local', cloud);
      }
      for (const c of (d.cloudModels || [])) {
        if (c && c.id) add(c.id, c.label || c.id, 'Cloud', true);
      }
    }

    if (mr.status === 'fulfilled' && mr.value) {
      for (const m of (mr.value.models || [])) {
        const v = m && m.id;
        if (!v) continue;
        const cloud = isCloud(v) || String(m.engine || '') === 'cloud';
        const group = cloud ? 'Cloud' : (m.engine === 'strata' ? 'Local · Strata' : 'Local');
        add(v, v, group, cloud);
      }
    }

    for (const v of [state.models.warden, state.models.taskmaster, state.models.vulkan, state.models.taskloop]) {
      if (v) add(v, v, isCloud(v) ? 'Cloud' : 'Local', isCloud(v));
    }

    const rank = (g) => (g === 'Local' ? 0 : g.startsWith('Local') ? 1 : 2);
    state.catalog = [...map.values()].sort((a, b) => rank(a.group) - rank(b.group) || a.label.localeCompare(b.label));

    fillModelSelect($('pickWarden'), state.models.warden);
    fillModelSelect($('pickTaskmaster'), state.models.taskmaster);
    if ($('pickVulkan')) fillModelSelect($('pickVulkan'), state.models.vulkan);
    if ($('pickTaskloop')) fillModelSelect($('pickTaskloop'), state.models.taskloop);
  }

  async function initModels() {
    try { await loadSettings(); } catch { /* leave empty; catalog still loads */ }
    try { await loadCatalog(); } catch { /* keep defaults */ }
  }

  async function onPickModel(which, sel) {
    const value = sel.value;
    const prev = state.models[which];
    if (value === prev) return;
    const body = which === 'warden' ? { atlasModel: value }
      : which === 'taskmaster' ? { taskmasterModel: value }
      : which === 'vulkan' ? { vulkanModel: value }
      : { taskLoopModel: value };
    try {
      await api('/api/settings', { method: 'POST', body });
      state.models[which] = value;
      const who = which === 'warden' ? 'Warden' : which === 'taskmaster' ? 'Taskmaster' : which === 'vulkan' ? 'Vulkan' : 'Task loop';
      toast(`${who} model set to ${optLabel(value)}`, 'ok');
      renderLoop();
      renderPlanner();
    } catch (e) {
      sel.value = prev;
      toast('Could not change model: ' + e.message, 'err');
    }
  }

  // ── chat ─────────────────────────────────────────────────────────────

  function renderContent(text) {
    const escaped = esc(text);
    const parts = escaped.split(/```/);
    let out = '';
    parts.forEach((part, i) => {
      if (i % 2 === 1) {
        const code = part.replace(/^[a-zA-Z0-9+_-]*\r?\n/, '').replace(/\r?\n$/, '');
        out += `<pre><code>${code}</code></pre>`;
      } else {
        let h = part;
        h = h.replace(/`([^`\n]+)`/g, '<code>$1</code>');
        h = h.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
        h = h.replace(/(https?:\/\/[^\s<>"']+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
        h = h.replace(/\r?\n/g, '<br>');
        out += h;
      }
    });
    return out;
  }

  function renderMessages() {
    const el = $('messages');
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    const firstRender = !el.querySelector('.msg');
    const msgs = state.messages;

    if (!msgs.length) {
      el.innerHTML = '<div class="empty"><strong>Start a plan</strong>Describe what you want to accomplish.</div>';
      return;
    }

    let html = '';
    let prevKey = '';
    let prevTs = 0;

    for (const m of msgs) {
      const mine = !!(m.is_from_me === 1 || m.is_from_me === true);
      const sender = String(m.sender || '');
      const name = m.sender_name || (mine ? 'You' : 'Warden');
      const warden = !mine && (name === 'Warden' || sender.startsWith('assistant'));
      const cls = mine ? 'msg--me' : (warden ? 'msg--warden' : 'msg--other');
      const key = (mine ? 'me:' : 'them:') + name;
      const ts = new Date(m.timestamp || 0).getTime() || 0;
      const collapse = key === prevKey && ts - prevTs < 5 * 60 * 1000;
      const initial = (name.trim()[0] || 'W').toUpperCase();
      const time = ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      const avatar = mine ? '' : `<span class="msg-avatar" aria-hidden="true">${esc(warden ? 'W' : initial)}</span>`;
      const meta = collapse ? '' : `<div class="msg-meta"><span class="msg-name">${esc(name)}</span>${time ? `<span>${esc(time)}</span>` : ''}</div>`;
      html += `<div class="msg ${cls}">${avatar}<div class="msg-body">${meta}<div class="msg-bubble">${renderContent(m.content)}</div></div></div>`;
      prevKey = key;
      prevTs = ts;
    }

    el.innerHTML = html;
    if (nearBottom || firstRender) el.scrollTop = el.scrollHeight;
  }

  async function loadMessages() {
    if (!$('messages')) return;
    const d = await api(`/api/messages?jid=${encodeURIComponent(JID)}&limit=100`);
    const msgs = Array.isArray(d.messages) ? d.messages : [];
    const last = msgs[msgs.length - 1] || null;
    const first = msgs[0] || null;
    const sig = `${msgs.length}:${first ? first.id : ''}:${last ? last.id : ''}`;
    if (sig !== state.msgSig) {
      state.msgSig = sig;
      state.messages = msgs;
      renderMessages();
    }

    if (state.waiting && last) {
      const fromMe = last.is_from_me === 1 || last.is_from_me === true;
      const t = new Date(last.timestamp || 0).getTime() || 0;
      if (!fromMe && t >= state.lastSendAt - 2000) state.waiting = false;
    }
    if (state.waiting && Date.now() - state.lastSendAt > 180000) state.waiting = false;
    renderTyping();

    const pm = !!(d.planMode || d.taskMode);
    if (pm !== state.planMode) {
      state.planMode = pm;
      renderPlanMode();
    }
  }

  function renderTyping() {
    const el = $('typingHint');
    if (el) el.textContent = state.waiting ? 'Warden is working…' : '';
  }

  function autoGrow() {
    const ta = $('chatInput');
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 160) + 'px';
  }

  async function sendMessage() {
    const ta = $('chatInput');
    if (!ta) return;
    const text = ta.value.trim();
    if (!text || state.busy) return;
    state.busy = true;
    $('sendBtn').disabled = true;
    try {
      await enablePlanModeForSend();
      await api('/api/messages', { method: 'POST', body: { text, jid: JID, verbose: true } });
      ta.value = '';
      autoGrow();
      state.lastSendAt = Date.now();
      state.waiting = true;
      state.mine = true;
      state.mineBusySeen = false;
      updateOverlay();
      renderTyping();
      await loadMessages().catch(() => {});
      clearTimeout(msgsTimer);
      msgsTimer = setTimeout(pollMessages, 900);
    } catch (e) {
      toast('Could not send: ' + e.message, 'err');
    } finally {
      state.busy = false;
      $('sendBtn').disabled = false;
      ta.focus();
    }
  }

  let msgsTimer = null;
  async function pollMessages() {
    clearTimeout(msgsTimer);
    if (!document.hidden) {
      try { await loadMessages(); } catch { /* conn state handled by api() */ }
    }
    msgsTimer = setTimeout(pollMessages, state.waiting ? 1200 : 3000);
  }

  // ── busy lock (another viewer's request is generating) ───────────────

  function updateOverlay() {
    // Never block the Work view while a request/task is running; sending stays
    // guarded by state.busy, but the owner can inspect the current request.
    document.body.classList.remove('is-locked');
    state.overlayShown = false;
  }

  let statusTimer = null;
  async function pollStatus() {
    clearTimeout(statusTimer);
    if (!document.hidden) {
      try {
        const d = await api('/api/status');
        const fg = (d.groups || []).some((g) => g && g.active && !g.idle);
        const locked = !!(d.chatLocked && d.chatLocked.locked);
        const lockReason = String((d.chatLocked && d.chatLocked.reason) || '');
        // Task mode holds the chat seat while Taskmaster/task-loop runs, but the
        // Work tab IS task mode — it must stay usable (plan, queue, tasks).
        const taskLoopOnlyLock = locked && lockReason.split(' · ').every((part) => part.trim().startsWith('taskloop:'));
        state.busy = fg || (locked && !taskLoopOnlyLock);
        if (state.busy && state.mine) state.mineBusySeen = true;
        if (!state.busy) {
          if (state.waiting && state.mine && !state.mineBusySeen) {
            // My message was just sent; the agent hasn't picked it up yet.
          } else {
            state.mine = false;
            state.mineBusySeen = false;
            if (state.waiting) { state.waiting = false; renderTyping(); }
          }
        }
        if (state.mine && Date.now() - state.lastSendAt > 180000) {
          state.mine = false;
          state.mineBusySeen = false;
        }
        updateOverlay();
      } catch { /* connection state is handled by api() */ }
    }
    statusTimer = setTimeout(pollStatus, state.busy ? 1500 : 2500);
  }

  // ── plan mode — turns on when a message is sent in this tab ──────────
  // Viewing this dashboard does NOT initiate plan mode; sending a message does.

  function renderPlanMode() {
    const on = !!state.planMode;
    const badge = $('planModeBadge');
    if (badge) {
      badge.classList.toggle('is-on', on);
      badge.setAttribute('aria-pressed', String(on));
    }
    const sub = $('wardenSub');
    if (sub) sub.textContent = on ? 'Task mode · on' : 'Task mode · off';
  }

  async function loadPlanMode() {
    try {
      const st = await api('/api/plan-mode');
      const on = !!(st.enabled || st.planMode || st.taskMode);
      if (on !== state.planMode) { state.planMode = on; renderPlanMode(); }
    } catch { /* leave current state */ }
  }

  async function togglePlanMode() {
    const next = !state.planMode;
    try {
      await api('/api/plan-mode', { method: 'POST', body: { enabled: next } });
      state.planMode = next;
      renderPlanMode();
      toast(next ? 'Task mode on — requests will be planned first' : 'Task mode off — requests run immediately', 'ok');
    } catch (e) {
      toast('Could not switch task mode: ' + e.message, 'err');
    }
  }

  async function enablePlanModeForSend() {
    try {
      const st = await api('/api/plan-mode');
      const on = !!(st.enabled || st.planMode || st.taskMode);
      if (!on) await api('/api/plan-mode', { method: 'POST', body: { enabled: true } });
      if (!state.planMode) { state.planMode = true; renderPlanMode(); }
    } catch { /* sending continues; server state refreshes via the messages poll */ }
  }

  // ── Taskmaster planner status ────────────────────────────────────────

  function cleanTmNotice(content) {
    let text = String(content || '').trim();
    text = text.replace(/^Taskmaster finished the plan update\.\s*/i, '');
    text = text.replace(/\s*Report to the owner what changed and ask whether to start it[\s\S]*$/i, '');
    text = text.replace(/^Taskmaster planning FAILED:\s*/i, '');
    text = text.replace(/^Taskmaster finished but made NO changes[^.]*\.\s*/i, 'Plan unchanged — ');
    text = text.replace(/\s*Do NOT say the plan was authored[\s\S]*$/i, '');
    text = text.replace(/\s*Tell the owner planning failed[\s\S]*$/i, '');
    return text.trim();
  }

  function renderPlanner() {
    const el = $('plannerCard');
    if (!el) return;
    const tm = state.taskMode || {};
    const enabled = !!tm.enabled;
    const phase = String(tm.phase || '').trim();
    const model = state.models.taskmaster || tm.model || '';
    const notice = state.tmNotice;
    if (!enabled && !notice) { el.hidden = true; return; }
    el.hidden = false;
    const active = enabled && (phase === 'planning' || phase === 'briefing') && !notice;
    el.classList.toggle('is-active', active);
    const cloud = isCloud(model);
    const phaseLabel = phase ? phase.replace(/_/g, ' ') : (enabled ? 'on' : 'off');
    const phaseClass = active ? 'badge-amber' : (phase === 'executing' ? 'badge-blue' : '');
    let noteHtml = '';
    if (notice) {
      const c = String(notice.content || '');
      const kind = /FAILED|NO changes/i.test(c) ? 'is-err' : (/needs source|needs an owner/i.test(c) ? 'is-warn' : 'is-ok');
      const title = kind === 'is-err' ? 'Planning failed' : kind === 'is-warn' ? 'Needs owner input' : 'Plan updated';
      const body = cleanTmNotice(c);
      noteHtml = `<div class="planner-note ${kind}"><span class="nt">${esc(title)}<span class="ntime">${esc(fmtAgo(notice.timestamp))}</span></span>${esc(body)}</div>`;
    }
    el.innerHTML = `
      <div class="planner-top">
        <div class="planner-status">
          <span class="planner-dot" aria-hidden="true"></span>
          <div>
            <div class="planner-title">Taskmaster <span class="badge ${phaseClass}">${esc(phaseLabel)}</span>${cloud ? ' <span class="badge badge-amber">cloud</span>' : ''}</div>
            <div class="planner-model">${model ? `Planner <code>${esc(optLabel(model) || model)}</code>` : 'Planner not set'}${enabled ? ' · Task mode on' : ''}</div>
          </div>
        </div>
      </div>
      ${noteHtml}`;
  }

  async function loadTaskMode() {
    try {
      const [tm, msgs] = await Promise.all([
        api('/api/task-mode'),
        api(`/api/messages?jid=${encodeURIComponent(JID)}&limit=20`).catch(() => null),
      ]);
      state.taskMode = tm || null;
      if (msgs && Array.isArray(msgs.messages)) {
        const tms = msgs.messages.filter((m) => m && m.sender === 'automation' && m.sender_name === 'Taskmaster');
        const last = tms.length ? tms[tms.length - 1] : null;
        state.tmNotice = last ? { content: last.content || '', timestamp: last.timestamp || '' } : null;
      }
      renderPlanner();
    } catch { /* keep last state */ }
  }

  // ── projects & plan ──────────────────────────────────────────────────

  function renderProjectSelect() {
    const sel = $('projectSelect');
    sel.innerHTML = '';
    if (!state.projects.length) sel.add(new Option('No projects', ''));
    for (const p of state.projects) {
      const op = document.createElement('option');
      op.value = p.id;
      const suffix = (p.status && p.status !== 'active') ? ` · ${p.status}` : '';
      op.textContent = (p.name || 'Untitled') + suffix;
      sel.appendChild(op);
    }
    if (state.projectId) sel.value = state.projectId;
  }

  async function loadProject(id) {
    const d = await api(`/api/projects/${encodeURIComponent(id)}`);
    const tasks = Array.isArray(d.tasks) ? d.tasks : [];
    const sig = JSON.stringify([
      d.id, d.name, d.updated_at, d.description, d.status,
      tasks.map((t) => [t.id, t.status, t.title, t.updated_at, t.summary, t.parent_id]),
    ]);
    state.project = { ...d, tasks };
    if (sig !== state.projectSig) {
      state.projectSig = sig;
      renderPlan();
    }
  }

  async function setProject(id) {
    if (!id) return;
    state.projectId = id;
    try { localStorage.setItem(K_PROJECT, id); } catch { /* ignore */ }
    const sel = $('projectSelect');
    if (sel.value !== id) sel.value = id;
    try {
      await loadProject(id);
    } catch (e) {
      toast('Could not load project: ' + e.message, 'err');
    }
  }

  async function loadProjects() {
    const d = await api('/api/projects');
    state.projects = Array.isArray(d.projects) ? d.projects : [];
    let pick = state.projects.find((p) => p.id === state.projectId);
    if (!pick) {
      let saved = '';
      try { saved = localStorage.getItem(K_PROJECT) || ''; } catch { /* ignore */ }
      pick = state.projects.find((p) => p.id === saved)
        || state.projects.find((p) => p.active === 1 || p.active === true)
        || state.projects[0];
    }
    renderProjectSelect();
    if (pick) {
      if (pick.id !== state.projectId) {
        state.projectId = pick.id;
        try { localStorage.setItem(K_PROJECT, pick.id); } catch { /* ignore */ }
      }
      await loadProject(pick.id);
    } else {
      state.project = null;
      state.projectSig = '';
      state.projectId = null;
      renderPlan();
    }
  }

  function taskCounts(tasks) {
    const live = tasks.filter((t) => t.status !== 'cancelled');
    const done = live.filter((t) => t.status === 'completed' || t.status === 'done').length;
    const progress = live.filter((t) => t.status === 'in_progress').length;
    const review = live.filter((t) => t.status === 'review').length;
    const open = live.filter((t) => t.status === 'pending' || t.status === 'blocked' || t.status === 'failed').length;
    return { total: live.length, done, progress, review, open };
  }

  function renderStats() {
    const c = taskCounts((state.project && state.project.tasks) || []);
    $('stats').innerHTML = [
      ['Open', c.open, ''],
      ['In progress', c.progress, 'blue'],
      ['In review', c.review, 'amber'],
      ['Done', c.done, 'green'],
    ].map(([label, value, dot]) => `
      <div class="stat">
        <div class="stat-label">${dot ? `<span class="stat-dot ${dot}"></span>` : ''}${label}</div>
        <div class="stat-value">${value}</div>
      </div>`).join('');
    $('taskCount').textContent = String(c.total);

    const labels = {
      all: 'All',
      open: `Open ${c.open}`,
      review: `Review ${c.review}`,
      done: `Done ${c.done}`,
    };
    document.querySelectorAll('#filters button').forEach((b) => {
      b.textContent = labels[b.dataset.filter] || b.dataset.filter;
      b.classList.toggle('is-active', b.dataset.filter === state.filter);
    });
  }

  function renderDesc() {
    const el = $('planDesc');
    const p = state.project;
    if (!p) { el.innerHTML = ''; return; }
    const desc = String(p.description || '').trim();
    const long = desc.length > 240;
    el.innerHTML = `
      <div class="plan-desc-top">
        <span class="plan-name">${esc(p.name || 'Untitled plan')}</span>
        ${p.status && p.status !== 'active' ? `<span class="badge">${esc(p.status)}</span>` : ''}
      </div>
      ${desc ? `<p class="plan-text ${long && !state.descOpen ? 'is-clamped' : ''}">${esc(desc)}</p>` : ''}
      ${long ? `<button class="link-btn" id="descToggle" type="button">${state.descOpen ? 'Show less' : 'Show more'}</button>` : ''}
    `;
    const t = $('descToggle');
    if (t) t.addEventListener('click', () => { state.descOpen = !state.descOpen; renderDesc(); });
  }

  async function loadLoop() {
    const loop = await api('/api/task-loop');
    const sig = JSON.stringify([
      loop.enabled, loop.phase, loop.projectId,
      loop.inProgress && loop.inProgress.id, loop.nextTask && loop.nextTask.id,
      loop.model, loop.lastCompletedAt, loop.intervalMinutes,
      loop.workersLimit, loop.cloudWorkersLimit, loop.cloudActive,
      JSON.stringify((loop.cloudRequests || []).map((r) => [r.id, r.kind, r.model, r.label, r.startedAt])),
    ]);
    state.loop = loop;
    if (sig !== state.loopSig) {
      state.loopSig = sig;
      renderLoop();
    }
  }

  function renderLoop() {
    const el = $('loopCard');
    const loop = state.loop || {};
    const tasks = (state.project && state.project.tasks) || [];
    const c = taskCounts(tasks);
    const pct = c.total ? Math.round((c.done / c.total) * 100) : 0;
    const enabled = !!loop.enabled;
    const phase = String(loop.phase || '');
    const scopeName = loop.projectId
      ? ((state.projects.find((p) => p.id === loop.projectId) || {}).name || loop.projectId)
      : 'No project scoped';
    const inProg = loop.inProgress || null;
    const next = loop.nextTask || null;
    const nowLabel = inProg ? 'In progress' : (next ? 'Next up' : '');
    const nowTitle = inProg ? inProg.title : (next ? next.title : '');
    const tmModel = state.models.taskmaster;
    const tmCloud = isCloud(tmModel);
    const vkModel = state.models.vulkan;
    const vkCloud = isCloud(vkModel);
    const phaseClass = /awaiting/i.test(phase)
      ? 'badge-amber'
      : /(planning|executing|testing|running|working)/i.test(phase) ? 'badge-blue' : '';
    const phaseChip = phase ? `<span class="badge ${phaseClass}">${esc(phase.replace(/_/g, ' '))}</span>` : '';
    const lastDone = loop.lastCompletedAt ? `Last done ${esc(fmtAgo(loop.lastCompletedAt))}` : '';

    el.classList.toggle('is-running', enabled);
    el.innerHTML = `
      <div class="loop-top">
        <div class="loop-status">
          <span class="pulse-dot" aria-hidden="true"></span>
          <div>
            <div class="loop-title">Task loop <span class="badge ${enabled ? 'badge-on' : ''}">${enabled ? 'Running' : 'Paused'}</span> ${phaseChip}</div>
            <div class="loop-sub">Scope: ${esc(scopeName)}</div>
          </div>
        </div>
        <button class="btn ${enabled ? 'btn-ghost' : 'btn-primary'}" id="loopToggle" type="button" ${state.projectId ? '' : 'disabled'}>${enabled ? 'Pause loop' : 'Start loop'}</button>
      </div>
      <div class="loop-progress">
        <div class="bar"><div class="bar-fill ${pct >= 100 ? 'is-done' : ''}" style="width:${pct}%"></div></div>
        <div class="bar-meta"><span>${c.done} of ${c.total} tasks done</span><span>${pct}%</span></div>
      </div>
      ${nowTitle ? `<div class="loop-now"><span class="k">${nowLabel}</span><span class="v" title="${esc(nowTitle)}">${esc(nowTitle)}</span></div>` : ''}
      <div class="loop-foot">
        <span>Taskmaster <b>${esc(optLabel(tmModel) || 'not set')}</b></span>
        <span>Vulkan <b>${esc(optLabel(vkModel) || 'not set')}</b> <span class="dim">escalation</span></span>
        <span>Task loop <b>${esc(optLabel(state.models.taskloop) || 'Atlas (inherit)')}</b></span>
        ${tmCloud ? '<span class="cloud-note">Taskmaster cloud — plans without local VRAM.</span>' : ''}
        ${vkCloud ? '<span class="cloud-note">Vulkan cloud — handles escalated failures.</span>' : ''}
        <span>Cloud <b>${esc(String(Number(loop.cloudActive || 0) + '/' + Number(loop.cloudWorkersLimit || 0)))}</b>${(loop.cloudRequests || []).length ? ' <span class="dim">' + esc((loop.cloudRequests || []).map((r) => String(r.kind || 'cloud') + ' ' + String(r.model || '').replace(/^cloud\//, '')).join(', ')) + '</span>' : ''}</span>
        <span>Runs every <b>${esc(String(loop.intervalMinutes || 5))} min</b></span>
        ${lastDone ? `<span>${lastDone}</span>` : ''}
      </div>
      <div class="loop-workers">
        <label>Local workers
          <span class="select-wrap select-wrap--sm"><select id="loopWorkersSel" aria-label="Local workers">${[1, 2].map((n) => `<option value="${n}"${Number(loop.workersLimit || 2) === n ? ' selected' : ''}>${n}</option>`).join('')}</select></span>
        </label>
        <label>Vulkan workers
          <span class="select-wrap select-wrap--sm"><select id="loopCloudWorkersSel" aria-label="Vulkan workers">${[0, 1, 2, 3, 4].map((n) => `<option value="${n}"${Number(loop.cloudWorkersLimit || 0) === n ? ' selected' : ''}>${n}</option>`).join('')}</select></span>
        </label>
      </div>
    `;
    $('loopToggle').addEventListener('click', toggleLoop);
    const lw = $('loopWorkersSel');
    if (lw) lw.addEventListener('change', async (e) => {
      try {
        await api('/api/settings', { method: 'POST', body: { taskLoopWorkers: Number(e.target.value) || 1 } });
        await loadLoop();
        renderLoop();
        toast('Local workers: ' + e.target.value, 'ok');
      } catch (err) { toast('Workers: ' + err.message, 'err'); renderLoop(); }
    });
    const lc = $('loopCloudWorkersSel');
    if (lc) lc.addEventListener('change', async (e) => {
      try {
        await api('/api/settings', { method: 'POST', body: { taskLoopCloudWorkers: Number(e.target.value) || 0 } });
        await loadLoop();
        renderLoop();
        toast('Vulkan workers: ' + e.target.value, 'ok');
      } catch (err) { toast('Vulkan workers: ' + err.message, 'err'); renderLoop(); }
    });
  }

  async function toggleLoop() {
    const enabling = !(state.loop && state.loop.enabled);
    if (enabling) {
      const name = (state.project && state.project.name) || 'this plan';
      if (!window.confirm(`Start the task loop on "${name}"? It will run the plan's open tasks.`)) return;
    }
    const btn = $('loopToggle');
    if (btn) btn.disabled = true;
    try {
      const body = enabling ? { enabled: true, projectId: state.projectId } : { enabled: false };
      await api('/api/task-loop', { method: 'PUT', body });
      await loadLoop();
      renderLoop();
      await loadProject(state.projectId).catch(() => {});
      toast(enabling ? 'Task loop started' : 'Task loop paused', 'ok');
    } catch (e) {
      toast('Task loop: ' + e.message, 'err');
      renderLoop();
    }
  }

  // ── tasks ────────────────────────────────────────────────────────────

  const isDone = (s) => s === 'completed' || s === 'done';

  function statusLabel(s) {
    return ({
      pending: 'Pending',
      in_progress: 'In progress',
      review: 'In review',
      completed: 'Done',
      done: 'Done',
      blocked: 'Blocked',
      failed: 'Failed',
      cancelled: 'Cancelled',
    })[s] || s || '—';
  }

  function sortTasks(a, b) {
    return (Number(a.position) || 0) - (Number(b.position) || 0)
      || String(a.created_at || '').localeCompare(String(b.created_at || ''));
  }

  function buildTree(tasks) {
    const byId = new Map(tasks.map((t) => [t.id, { ...t, children: [] }]));
    const roots = [];
    for (const t of byId.values()) {
      const parent = t.parent_id ? byId.get(t.parent_id) : null;
      if (parent) parent.children.push(t);
      else roots.push(t);
    }
    const sortRec = (list) => {
      list.sort(sortTasks);
      for (const n of list) sortRec(n.children);
    };
    sortRec(roots);
    return roots;
  }

  function matches(t, filter) {
    const s = t.status || 'pending';
    if (filter === 'all') return !isDone(s) && s !== 'cancelled';
    if (filter === 'open') return !isDone(s) && s !== 'cancelled' && s !== 'review';
    if (filter === 'review') return s === 'review';
    if (filter === 'done') return isDone(s);
    return true;
  }

  function normalizeDodItems(arr) {
    return (Array.isArray(arr) ? arr : []).map((x) => {
      if (typeof x === 'string') return { criterion: x, proof: '' };
      if (x && typeof x === 'object') {
        return {
          criterion: String(x.criterion ?? x.item ?? x.requirement ?? ''),
          proof: String(x.proof ?? x.evidence ?? x.verification ?? ''),
        };
      }
      return { criterion: String(x ?? ''), proof: '' };
    }).filter((i) => i.criterion || i.proof);
  }

  function parseDod(raw) {
    if (raw === null || raw === undefined) return [];
    if (Array.isArray(raw)) return normalizeDodItems(raw);
    const s = String(raw).trim();
    if (!s) return [];
    if (s.startsWith('[') || s.startsWith('{')) {
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed)) return normalizeDodItems(parsed);
        if (parsed && Array.isArray(parsed.items)) return normalizeDodItems(parsed.items);
      } catch { /* fall through to raw text */ }
    }
    return null; // raw text, not structured
  }

  function detailHtml(t) {
    const blocks = [];
    const addText = (label, text, scroll) => {
      const v = String(text || '').trim();
      if (!v) return;
      blocks.push(`<div class="detail-block"><span class="detail-label">${label}</span><p class="detail-text ${scroll ? 'is-scroll' : ''}">${esc(v)}</p></div>`);
    };
    addText('Description', t.description, String(t.description || '').length > 600);

    const dod = parseDod(t.definition_of_done);
    if (dod === null) {
      addText('Definition of done', t.definition_of_done, true);
    } else if (dod.length) {
      blocks.push(`<div class="detail-block"><span class="detail-label">Definition of done</span><ul class="dod-list">${dod.map((i) => `<li><span class="dod-crit">${esc(i.criterion || '—')}</span>${i.proof ? `<span class="dod-proof">${esc(i.proof)}</span>` : ''}</li>`).join('')}</ul></div>`);
    }

    if (t.test_command) {
      blocks.push(`<div class="detail-block"><span class="detail-label">Verification</span><pre class="detail-code">${esc(t.test_command)}</pre></div>`);
    }
    addText('Summary', t.summary, true);
    addText('Notes', t.notes, true);
    const deps = Array.isArray(t.depends_on) ? t.depends_on : [];
    if (deps.length) {
      const names = deps.map((d) => esc(typeof d === 'string' ? d : (d && d.id) || '')).filter(Boolean);
      if (names.length) blocks.push(`<div class="detail-block"><span class="detail-label">Depends on</span><p class="detail-text">${names.join(', ')}</p></div>`);
    }
    return (blocks.join('') || '<div class="detail-block"><span class="detail-text">No further detail.</span></div>') +
      '<div class="detail-actions"><button class="link-btn" type="button" data-act="edit">Edit task</button></div>';
  }

  function editFormHtml(t, d) {
    const statuses = [
      ['pending', 'Pending'], ['in_progress', 'In progress'], ['review', 'In review'],
      ['completed', 'Done'], ['blocked', 'Blocked'], ['cancelled', 'Cancelled'],
    ];
    const priorities = ['low', 'medium', 'high', 'urgent'];
    const curStatus = statuses.some(([v]) => v === d.status) ? d.status : 'pending';
    const curPriority = priorities.includes(String(d.priority || '').toLowerCase())
      ? String(d.priority).toLowerCase()
      : 'medium';
    const dodRows = (d.dod || []).map((it, i) => `
      <div class="dod-row" data-idx="${i}">
        <input class="edit-input" type="text" data-field="dod-crit" data-idx="${i}" value="${esc(it.criterion)}" placeholder="Criterion" aria-label="Criterion">
        <input class="edit-input" type="text" data-field="dod-proof" data-idx="${i}" value="${esc(it.proof)}" placeholder="Proof (file, test, observation, n/a: reason)" aria-label="Proof">
        <button class="dod-rm" type="button" data-act="dod-rm" data-idx="${i}" title="Remove criterion" aria-label="Remove criterion">×</button>
      </div>`).join('');
    return `
      <div class="task-edit">
        <div class="edit-field">
          <label class="detail-label" for="editTitleInput">Title</label>
          <input id="editTitleInput" class="edit-input" type="text" data-field="title" value="${esc(d.title)}" placeholder="Task title">
        </div>
        <div class="edit-grid">
          <div class="edit-field">
            <label class="detail-label">Status</label>
            <span class="select-wrap"><select data-field="status" class="edit-select" aria-label="Status">${statuses.map(([v, l]) => `<option value="${v}" ${curStatus === v ? 'selected' : ''}>${l}</option>`).join('')}</select><span class="select-chevron" aria-hidden="true"></span></span>
          </div>
          <div class="edit-field">
            <label class="detail-label">Priority</label>
            <span class="select-wrap"><select data-field="priority" class="edit-select" aria-label="Priority">${priorities.map((p) => `<option value="${p}" ${curPriority === p ? 'selected' : ''}>${p.charAt(0).toUpperCase() + p.slice(1)}</option>`).join('')}</select><span class="select-chevron" aria-hidden="true"></span></span>
          </div>
        </div>
        <div class="edit-field">
          <label class="detail-label">Description</label>
          <textarea class="edit-area" data-field="description" rows="4">${esc(d.description)}</textarea>
        </div>
        <div class="edit-field">
          <span class="detail-label">Definition of done</span>
          <div class="dod-edit-list">${dodRows || '<div class="edit-hint">No criteria yet.</div>'}</div>
          <div><button class="link-btn" type="button" data-act="dod-add">+ Add criterion</button></div>
        </div>
        <div class="edit-field">
          <label class="detail-label">Verification <span class="edit-hint">test command</span></label>
          <textarea class="edit-area edit-mono" data-field="test_command" rows="2" spellcheck="false" placeholder="e.g. test -s output/file.md">${esc(d.test_command)}</textarea>
        </div>
        <div class="edit-field">
          <label class="detail-label">Notes</label>
          <textarea class="edit-area" data-field="notes" rows="2">${esc(d.notes)}</textarea>
        </div>
        <div class="edit-actions">
          <button class="btn btn-primary btn-sm" type="button" data-act="task-save">Save changes</button>
          <button class="btn btn-ghost btn-sm" type="button" data-act="task-cancel">Cancel</button>
          <span class="edit-err" id="editErr" role="alert"></span>
        </div>
      </div>`;
  }

  function setEditError(msg) {
    const el = $('editErr');
    if (el) el.textContent = msg || '';
  }

  function startEdit(id) {
    const t = ((state.project && state.project.tasks) || []).find((x) => x.id === id);
    if (!t) return;
    const dod = parseDod(t.definition_of_done);
    state.editing = {
      taskId: id,
      draft: {
        title: String(t.title || ''),
        status: String(t.status || 'pending'),
        priority: String(t.priority || 'medium').toLowerCase(),
        description: String(t.description || ''),
        dod: dod && dod.length
          ? dod.map((x) => ({ criterion: x.criterion, proof: x.proof }))
          : (dod === null && t.definition_of_done ? [{ criterion: String(t.definition_of_done), proof: '' }] : []),
        test_command: String(t.test_command || ''),
        notes: String(t.notes || ''),
      },
    };
    state.expanded.add(id);
    renderTasks();
    const inp = $('editTitleInput');
    if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
  }

  async function saveEdit(id) {
    const ed = state.editing;
    if (!ed || ed.taskId !== id) return;
    const d = ed.draft;
    const title = String(d.title || '').trim();
    if (!title) { setEditError('Title is required.'); return; }
    const dod = (d.dod || [])
      .map((x) => ({ criterion: String(x.criterion || '').trim(), proof: String(x.proof || '').trim() }))
      .filter((x) => x.criterion || x.proof);
    const payload = {
      title,
      status: d.status,
      priority: d.priority,
      description: String(d.description || ''),
      definition_of_done: dod.length ? dod : '',
      test_command: String(d.test_command || '').trim(),
      notes: String(d.notes || ''),
    };
    const btn = document.querySelector('[data-act="task-save"]');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    setEditError('');
    try {
      await api(`/api/projects/${encodeURIComponent(state.projectId)}/tasks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: payload,
      });
      state.editing = null;
      toast('Task saved', 'ok');
      await loadProject(state.projectId).catch(() => {});
      renderTasks();
    } catch (e) {
      if (btn) { btn.disabled = false; btn.textContent = 'Save changes'; }
      setEditError(e.message);
      toast('Could not save task: ' + e.message, 'err');
    }
  }

  function onEditInput(e) {
    const ed = state.editing;
    if (!ed) return;
    const el = e.target.closest('[data-field]');
    if (!el) return;
    const taskEl = el.closest('.task');
    if (!taskEl || taskEl.dataset.id !== ed.taskId) return;
    const f = el.dataset.field;
    if (f === 'dod-crit' || f === 'dod-proof') {
      const i = Number(el.dataset.idx);
      const item = ed.draft.dod[i];
      if (item) item[f === 'dod-crit' ? 'criterion' : 'proof'] = el.value;
    } else if (Object.prototype.hasOwnProperty.call(ed.draft, f)) {
      ed.draft[f] = el.value;
    }
  }

  function taskNodeHtml(t, depth, childCount) {
    const s = String(t.status || 'pending');
    const editing = !!(state.editing && state.editing.taskId === t.id);
    const open = state.expanded.has(t.id) || editing;
    const chips = [`<span class="chip st-${esc(s)}">${esc(statusLabel(s))}</span>`];
    if (t.priority && String(t.priority).toLowerCase() !== 'none') {
      chips.push(`<span class="chip st-priority">${esc(t.priority)}</span>`);
    }
    const meta = [];
    if (childCount) meta.push(`${childCount} subtask${childCount === 1 ? '' : 's'}`);
    if (t.test_command) meta.push('verified');
    if (t.definition_of_done) meta.push('DoD');

    return `
      <div class="task ${open ? 'is-open' : ''} ${isDone(s) ? 'is-done' : ''}" data-id="${esc(t.id)}" style="margin-left:${Math.min(depth, 4) * 18}px">
        <button class="task-row" type="button" aria-expanded="${open}">
          <span class="task-status st-${esc(s)}" aria-hidden="true"></span>
          <span class="task-main">
            <span class="task-title">${esc(t.title || 'Untitled task')}</span>
            <span class="task-sub">${chips.join('')}${meta.map((m) => `<span class="task-meta">${esc(m)}</span>`).join('')}</span>
          </span>
          <span class="task-chev" aria-hidden="true"></span>
        </button>
        <div class="task-detail" ${open ? '' : 'hidden'}>${editing ? editFormHtml(t, state.editing.draft) : detailHtml(t)}</div>
      </div>`;
  }

  function renderTasks() {
    const list = $('taskList');
    const tasks = (state.project && state.project.tasks) || [];

    if (!state.project) {
      list.innerHTML = '<div class="empty">No projects yet. Ask Warden in the chat to draft a plan.</div>';
      return;
    }

    const filter = state.filter;

    if (filter === 'done') {
      const doneTasks = tasks.filter((t) => isDone(t.status)).sort(sortTasks);
      list.innerHTML = doneTasks.length
        ? doneTasks.map((t) => taskNodeHtml(t, 0, 0)).join('')
        : '<div class="empty">Nothing completed yet.</div>';
      return;
    }

    const active = tasks.filter((t) => t.status !== 'cancelled' && !isDone(t.status));
    const tree = buildTree(active);

    const prune = (nodes) => {
      const kept = [];
      for (const n of nodes) {
        const kids = prune(n.children);
        if (matches(n, filter) || kids.length > 0) kept.push({ ...n, children: kids });
      }
      return kept;
    };
    const shown = prune(tree);

    let html = '';
    if (shown.length) {
      const emit = (nodes, depth) => {
        for (const n of nodes) {
          html += taskNodeHtml(n, depth, n.children.length);
          if (n.children.length) emit(n.children, depth + 1);
        }
      };
      emit(shown, 0);
    } else {
      const msg = filter === 'review'
        ? 'Nothing in review.'
        : (filter === 'open' ? 'No open tasks — the plan is done or empty.' : 'No tasks in this plan yet.');
      html += `<div class="empty">${msg}</div>`;
    }

    if (filter === 'all') {
      const doneTasks = tasks.filter((t) => isDone(t.status)).sort(sortTasks);
      if (doneTasks.length) {
        html += `<details class="completed-group"><summary>Completed (${doneTasks.length})</summary><div class="task-list">${doneTasks.map((t) => taskNodeHtml(t, 0, 0)).join('')}</div></details>`;
      }
    }

    list.innerHTML = html;
  }

  function renderPlan() {
    renderStats();
    renderDesc();
    renderLoop();
    renderPlanner();
    renderTasks();
  }

  // ── refresh / wiring ─────────────────────────────────────────────────

  async function refreshAll(manual) {
    const btn = $('refreshBtn');
    if (manual) btn.classList.add('spin');
    const results = await Promise.allSettled([
      loadProjects(),
      loadLoop(),
      loadPlanMode(),
      loadTaskMode(),
      loadSettings().then(() => {
        const w = $('pickWarden');
        const t = $('pickTaskmaster');
        const v = $('pickVulkan');
        const l = $('pickTaskloop');
        if (w && document.activeElement !== w) w.value = state.models.warden;
        if (t && document.activeElement !== t) t.value = state.models.taskmaster;
        if (v && document.activeElement !== v) v.value = state.models.vulkan;
        if (l && document.activeElement !== l) l.value = state.models.taskloop;
        renderLoop();
      }),
      loadCatalog(),
    ]);
    if (manual) {
      btn.classList.remove('spin');
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) toast('Refresh failed: ' + failed.reason.message, 'err');
      else toast('Refreshed', 'ok');
    }
  }

  function bind() {
    $('pickWarden').addEventListener('change', (e) => onPickModel('warden', e.target));
    $('pickTaskmaster').addEventListener('change', (e) => onPickModel('taskmaster', e.target));
    if ($('pickVulkan')) $('pickVulkan').addEventListener('change', (e) => onPickModel('vulkan', e.target));
    if ($('pickTaskloop')) $('pickTaskloop').addEventListener('change', (e) => onPickModel('taskloop', e.target));
    if ($('planModeBadge')) $('planModeBadge').addEventListener('click', togglePlanMode);
    $('projectSelect').addEventListener('change', (e) => setProject(e.target.value));
    $('refreshBtn').addEventListener('click', () => refreshAll(true));
    $('themeToggle').addEventListener('click', () => {
      if (EMBED) return;
      applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    });

    $('filters').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-filter]');
      if (!b) return;
      state.filter = b.dataset.filter;
      renderStats();
      renderTasks();
    });

    $('taskList').addEventListener('click', (e) => {
      const actEl = e.target.closest('[data-act]');
      if (actEl) {
        const act = actEl.dataset.act;
        const taskEl = actEl.closest('.task');
        const id = taskEl && taskEl.dataset.id;
        if (act === 'edit' && id) { startEdit(id); return; }
        if (act === 'task-cancel') { state.editing = null; renderTasks(); return; }
        if (act === 'task-save' && id) { saveEdit(id); return; }
        if (act === 'dod-add' && state.editing) {
          state.editing.draft.dod.push({ criterion: '', proof: '' });
          renderTasks();
          const rows = document.querySelectorAll('.task-edit .dod-row');
          const last = rows[rows.length - 1];
          const inp = last && last.querySelector('[data-field="dod-crit"]');
          if (inp) inp.focus();
          return;
        }
        if (act === 'dod-rm' && state.editing) {
          const idx = Number(actEl.dataset.idx);
          if (Number.isInteger(idx)) state.editing.draft.dod.splice(idx, 1);
          renderTasks();
          return;
        }
        return;
      }
      const row = e.target.closest('.task-row');
      if (!row) return;
      const taskEl = row.closest('.task');
      if (!taskEl) return;
      const id = taskEl.dataset.id;
      const detail = taskEl.querySelector('.task-detail');
      const isOpen = taskEl.classList.toggle('is-open');
      row.setAttribute('aria-expanded', String(isOpen));
      if (detail) detail.hidden = !isOpen;
      if (isOpen) state.expanded.add(id);
      else state.expanded.delete(id);
    });
    $('taskList').addEventListener('input', onEditInput);
    $('taskList').addEventListener('change', onEditInput);

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refreshAll(false);
    });
  }

  async function init() {
    initTheme();
    bind();
    renderPlanMode();

    await initModels();
    await Promise.allSettled([
      loadProjects(),
      loadLoop(),
      loadPlanMode(),
    ]);

    pollStatus();
    setInterval(() => { if (!document.hidden) loadLoop().catch(() => {}); }, 4000);
    setInterval(() => { if (!document.hidden) loadTaskMode().catch(() => {}); }, 5000);
    setInterval(() => { if (!document.hidden) loadProjects().catch(() => {}); }, 20000);
    setInterval(() => { if (!document.hidden && state.projectId) loadProject(state.projectId).catch(() => {}); }, 8000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
