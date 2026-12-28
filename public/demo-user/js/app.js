// Warden User Dashboard

// Auto-inject user session header on all API requests
(function() {
  const _fetch = window.fetch;
  window.fetch = function(url, opts) {
    if (typeof url === 'string' && url.startsWith('/api/')) {
      const session = localStorage.getItem('dockbox-user-session');
      if (session) {
        opts = opts || {};
        opts.headers = opts.headers || {};
        if (opts.headers instanceof Headers) {
          if (!opts.headers.has('X-User-Session')) opts.headers.set('X-User-Session', session);
        } else if (!opts.headers['X-User-Session'] && !opts.headers['x-user-session']) {
          opts.headers['X-User-Session'] = session;
        }
      }
    }
    return _fetch.call(this, url, opts);
  };
})();

const UserDash = (() => {
  // --- State ---
  let currentUser = null;
  let currentView = 'chat';
  let currentSession = '';
  let chatLastTimestamp = '';
  let knownMsgIds = new Set();
  let notifCount = 0;
  let pingNotifCount = 0;
  let unreadSessions = {};  // jid → count of unseen bot messages
  let lastSeenTimestamps = JSON.parse(localStorage.getItem('dockbox-last-seen') || '{}');
  let notifications = [];
  let chatInterval = null;
  let chatPolling = false;
  let filePath = '.';
  let sseSource = null;
  let lastNotifType = null;
  let promptAttachedFiles = [];
  let promptBrowserPath = '.';
  let currentPromptTemplate = null;
  let groupsMap = {};  // jid → { name, folder }
  let pendingUser = null;
  let tempSession = null;
  let passwordMode = null; // 'login' or 'setup'
  let isRecording = false;
  let ttsEnabled = true;
  let assistantName = 'Assistant';
  let localAssistantName = '';
  let cachedOllamaModels = [];
    let alarmAudioCtx = null;
    let alarmOscillator = null;
    let alarmRingingId = null;

  // --- Helpers ---

  /** Returns the current user session token for authenticated file API calls */
  function userSession() {
    return localStorage.getItem('dockbox-user-session') || '';
  }

  var cachedUserKeys = [];

  let cachedOllamaFriendlyNames = {};

  async function refreshModelDropdowns() {
    try {
      const r = await fetch('/api/ollama/test');
      const d = await r.json();
      if (d.ok && d.models) cachedOllamaModels = d.models;
      if (d && d.friendlyNames && typeof d.friendlyNames === 'object') {
        cachedOllamaFriendlyNames = d.friendlyNames;
      }
    } catch {}
    // Fetch user's API keys for the dropdown
    if (currentUser) {
      try {
        const kr = await fetch('/api/users/' + currentUser.id + '/api-keys', { headers: { 'X-User-Session': userSession() } });
        const kd = await kr.json();
        cachedUserKeys = (kd.keys || []).filter(function(k) { return k.is_active; });
      } catch {}
    }
    // Parse per-user model permissions (empty = all allowed)
    let userAllowedModels = [];
    if (currentUser && currentUser.allowed_models) {
      try { userAllowedModels = typeof currentUser.allowed_models === 'string' ? JSON.parse(currentUser.allowed_models) : currentUser.allowed_models; } catch {}
    }
    const modelAllowed = (val) => userAllowedModels.length === 0 || userAllowedModels.includes(val);

    ['modelSelect', 'talkModelSelect', 'heartbeatModelSelect'].forEach(id => {
      const sel = document.getElementById(id);
      if (!sel) return;
      const prev = sel.value;
      let html = '';
      if (modelAllowed('auto')) html += '<option value="auto" style="color:#ea580c">Auto</option>';
      if (modelAllowed('opus')) html += '<option value="opus" style="color:#ea580c">Opus</option>';
      if (modelAllowed('sonnet')) html += '<option value="sonnet" style="color:#ea580c">Sonnet</option>';
      // Show allowed Ollama models
      const ollamaAllowed = cachedOllamaModels.filter(m => modelAllowed('local:' + m));
      if (ollamaAllowed.length > 0) {
        html += '<option disabled>── Local ──</option>';
        for (const m of ollamaAllowed) {
          const label = cachedOllamaFriendlyNames[m] || m.split(':')[0] || m;
          html += '<option value="local:' + escAttr(m) + '" style="color:#16a34a">' + esc(label) + '</option>';
        }
      }
      // Show user's own API key models
      if (cachedUserKeys.length > 0) {
        html += '<option disabled>── Your Keys ──</option>';
        for (const k of cachedUserKeys) {
          var providerLabel = { 'anthropic-api': 'Claude', 'anthropic-oauth': 'Claude', 'openai-api': 'GPT', 'openai-oauth': 'GPT', 'kimi': 'Kimi', 'deepseek': 'DeepSeek', 'groq': 'Groq' }[k.key_type] || k.key_type;
          var displayLabel = k.label || providerLabel;
          html += '<option value="userkey:' + escAttr(k.id) + '">' + esc(displayLabel) + '</option>';
        }
      }
      if (!html) html = '<option value="auto" style="color:#ea580c">Auto</option>';
      sel.innerHTML = html;
      if (sel.querySelector('option[value="' + prev + '"]')) sel.value = prev;
      else {
        const saved = localStorage.getItem('dockbox-model') || '';
        if (sel.querySelector('option[value="' + saved + '"]')) sel.value = saved;
      }
      colorModelSelect(sel);
      if (!sel._modelColorBound) {
        sel.addEventListener('change', function() { colorModelSelect(this); });
        sel._modelColorBound = true;
      }
    });
  }

  function colorModelSelect(sel) {
    var v = sel.value || '';
    if (v.startsWith('local:')) {
      sel.style.color = '#16a34a';
    } else {
      sel.style.color = '#ea580c';
    }
  }

  /**
   * Append the user session token as a query param to a /api/files URL.
   * This allows the server to restrict access to the user's allowed folders.
   */
  function fileUrl(base) {
    const sep = base.includes('?') ? '&' : '?';
    return base + sep + 'usersession=' + encodeURIComponent(userSession());
  }

  function esc(s) {
    const d = document.createElement('div');
    d.textContent = String(s);
    return d.innerHTML;
  }

  function escAttr(s) {
    return String(s).replace(/'/g, "\\'").replace(/"/g, '&quot;');
  }

  async function fetchNotifications() {
    if (!currentUser) return;
    try {
      const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/notification-list?limit=50');
      const d = await r.json();
      notifications = (d.notifications || []).map(function(n) {
        return { id: n.id, type: n.type, message: n.message, timestamp: n.created_at, read: !!n.read };
      });
      const unreadNotifs = d.unread || 0;
      const unreadChats = Object.values(unreadSessions).reduce(function(a, b) { return a + b; }, 0);
      notifCount = unreadNotifs + unreadChats;
      updateNotifBadge();
      renderNotifDropdown();
    } catch {}
  }

  async function markAllNotifRead() {
    if (!currentUser) return;
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/notification-list/read-all', { method: 'PATCH' });
    } catch {}
  }

  function notifTimeAgo(ts) {
    const s = Math.floor((Date.now() - new Date(ts).getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  }

  function renderNotifDropdown() {
    const list = document.getElementById('notifDropdownList');
    if (!list) return;

    // Build combined items: API notifications + unread chat sessions
    var items = [];

    // Add API notifications
    for (var i = 0; i < notifications.length; i++) {
      var n = notifications[i];
      items.push({ id: n.id, type: n.type, message: n.message, timestamp: n.timestamp, read: n.read });
    }

    // Add unread chat session entries
    var sessions = currentUser ? (currentUser.allowed_sessions || []) : [];
    for (var j = 0; j < sessions.length; j++) {
      var jid = sessions[j];
      var count = unreadSessions[jid] || 0;
      if (count > 0) {
        var name = sessionName(jid);
        items.push({
          id: 'chat-' + jid,
          type: 'chat_unread',
          message: count + ' unread message' + (count > 1 ? 's' : '') + ' in ' + name,
          timestamp: new Date().toISOString(),
          read: false,
          jid: jid
        });
      }
    }

    if (items.length === 0) {
      list.innerHTML = '<div class="notif-empty">No notifications</div>';
      return;
    }

    list.innerHTML = items.map(function(n) {
      var icons = { ping: '\u{1F514}', work_task: '\u{1F4CB}', chat_complete: '\u{1F4AC}', task: '\u{2705}', chat_unread: '\u{1F4E8}' };
      var icon = icons[n.type] || '\u{1F514}';
      var cls = n.read ? '' : ' unread';
      var ago = notifTimeAgo(n.timestamp);
      var clickAttr = n.jid ? ' data-jid="' + n.jid + '"' : '';
      return '<div class="notif-item' + cls + '" data-id="' + n.id + '"' + clickAttr + '>' +
        '<div class="notif-item-icon ' + (n.type || 'ping') + '">' + icon + '</div>' +
        '<div class="notif-item-body">' +
          '<div class="notif-item-msg">' + esc(n.message) + '</div>' +
          '<div class="notif-item-time">' + ago + '</div>' +
        '</div></div>';
    }).join('');

    // Click on chat unread items to navigate to that session
    list.querySelectorAll('.notif-item[data-jid]').forEach(function(el) {
      el.style.cursor = 'pointer';
      el.addEventListener('click', function() {
        var jid = el.dataset.jid;
        var select = document.getElementById('chatSessionSelect');
        if (select) {
          select.value = jid;
          select.dispatchEvent(new Event('change'));
        }
        navigateTo('chat');
        document.getElementById('notifDropdown').classList.add('hidden');
      });
    });
  }

  function toggleNotifDropdown() {
    const dd = document.getElementById('notifDropdown');
    if (!dd) return;
    const wasHidden = dd.classList.contains('hidden');
    dd.classList.toggle('hidden');
    if (wasHidden) renderNotifDropdown();
  }

  function fmtSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function toast(message, type = 'info', duration = 3500) {
    const container = document.getElementById('toastContainer');
    const el = document.createElement('div');
    el.className = 'toast ' + type;
    if (type === 'error' && duration > 5000) {
      // Persistent toast with close button (used for pings)
      el.innerHTML = '<span class="toast-msg">' + esc(message) + '</span><button class="toast-close" onclick="this.parentElement.classList.add(\'toast-exit\');setTimeout(()=>this.parentElement.remove(),200)">&times;</button>';
      container.appendChild(el);
    } else {
      el.textContent = message;
      container.appendChild(el);
      setTimeout(() => {
        el.classList.add('toast-exit');
        setTimeout(() => el.remove(), 200);
      }, duration);
    }
  }

  // Upload with progress bar
  function uploadWithProgress(url, file) {
    return new Promise((resolve, reject) => {
      const container = document.getElementById('toastContainer');
      const el = document.createElement('div');
      el.className = 'toast upload-progress';
      el.innerHTML = '<div class="upload-info"><span class="upload-name">' + esc(file.name) + '</span><span class="upload-pct">0%</span></div><div class="upload-bar"><div class="upload-bar-fill"></div></div>';
      container.appendChild(el);
      const fill = el.querySelector('.upload-bar-fill');
      const pct = el.querySelector('.upload-pct');

      const xhr = new XMLHttpRequest();
      xhr.open('POST', url);
      xhr.setRequestHeader('X-Filename', file.name);
      const sess = localStorage.getItem('dockbox-user-session');
      if (sess) xhr.setRequestHeader('X-User-Session', sess);

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          const p = Math.round((e.loaded / e.total) * 100);
          fill.style.width = p + '%';
          pct.textContent = p + '%';
        }
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          fill.style.width = '100%';
          pct.textContent = '100%';
          el.classList.add('upload-done');
          setTimeout(() => { el.classList.add('toast-exit'); setTimeout(() => el.remove(), 200); }, 1200);
          resolve(xhr);
        } else {
          el.classList.add('upload-error');
          pct.textContent = 'Error ' + xhr.status;
          setTimeout(() => { el.classList.add('toast-exit'); setTimeout(() => el.remove(), 200); }, 2500);
          reject(new Error('Upload failed: ' + xhr.status));
        }
      };
      xhr.onerror = () => {
        el.classList.add('upload-error');
        pct.textContent = 'Failed';
        setTimeout(() => { el.classList.add('toast-exit'); setTimeout(() => el.remove(), 200); }, 2500);
        reject(new Error('Upload failed'));
      };
      xhr.send(file);
    });
  }

  function getInitials(name) {
    return (name || '?').split(/\s+/).map(w => w[0]).join('').toUpperCase().slice(0, 2);
  }

  function botModelClass(msg) {
    if (!msg.is_bot_message) return '';
    if (msg.sender === 'assistant:local') return ' ollama';
    if (msg.id && msg.id.startsWith('ipc-')) return ' ipc';
    return ' claude';
  }

  const senderColors = ['#6366f1','#ec4899','#f59e0b','#14b8a6','#8b5cf6','#ef4444','#06b6d4','#84cc16','#f97316','#0ea5e9'];
  function senderColor(name) {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = ((h << 5) - h + name.charCodeAt(i)) | 0;
    return senderColors[Math.abs(h) % senderColors.length];
  }

  function svgRing(percent, size, color) {
    var r = (size - 4) / 2, c = 2 * Math.PI * r;
    var offset = c - (Math.min(100, Math.max(0, percent)) / 100) * c;
    var col = color || 'var(--accent, #6366f1)';
    return '<svg width="'+size+'" height="'+size+'" class="progress-ring" viewBox="0 0 '+size+' '+size+'">'
      + '<circle cx="'+(size/2)+'" cy="'+(size/2)+'" r="'+r+'" fill="none" stroke="var(--border, #333)" stroke-width="3" opacity=".3"/>'
      + '<circle cx="'+(size/2)+'" cy="'+(size/2)+'" r="'+r+'" fill="none" stroke="'+col+'" stroke-width="3" '
      + 'stroke-dasharray="'+c.toFixed(1)+'" stroke-dashoffset="'+offset.toFixed(1)+'" stroke-linecap="round" '
      + 'transform="rotate(-90 '+(size/2)+' '+(size/2)+')" style="transition:stroke-dashoffset .6s ease"/>'
      + '<text x="50%" y="50%" text-anchor="middle" dy=".35em" fill="var(--text-primary,#fff)" font-size="'+(size/4)+'" font-weight="600">'+Math.round(percent)+'%</text>'
      + '</svg>';
  }

  function renderAvatarGroup(users, max) {
    max = max || 4;
    var html = '<div class="avatar-group">';
    var shown = users.slice(0, max);
    shown.forEach(function(u) {
      var initial = (u.name || '?').charAt(0).toUpperCase();
      var bg = u.color || '#6366f1';
      html += '<div class="avatar-pip" style="background:'+bg+'" title="'+escAttr(u.name || '')+'">'+initial+'</div>';
    });
    if (users.length > max) {
      html += '<div class="avatar-pip avatar-more">+' + (users.length - max) + '</div>';
    }
    html += '</div>';
    return html;
  }

  function formatMsgTime(ts) {
    const d = new Date(ts);
    const now = new Date();
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const isToday = d.toDateString() === now.toDateString();
    const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1);
    const isYesterday = d.toDateString() === yesterday.toDateString();
    if (isToday) return time;
    if (isYesterday) return 'Yesterday ' + time;
    const month = d.toLocaleString([], { month: 'short' });
    return month + ' ' + d.getDate() + ' ' + time;
  }

  function renderMarkdown(text) {
    // Extract [thinking] blocks before escaping so we can render them as collapsible
    const thinkingBlocks = [];
    text = text.replace(/\[thinking\]\n([\s\S]*?)\n\[\/thinking\]\n*/g, function(_, content) {
      thinkingBlocks.push(content.trim());
      return '\x00THINKING_' + (thinkingBlocks.length - 1) + '\x00';
    });
    let html = esc(text);
    html = html.replace(/```(\w*)\n([\s\S]*?)```/g, '<pre class="msg-codeblock"><code>$2</code></pre>');
    html = html.replace(/`([^`]+)`/g, '<code class="msg-code">$1</code>');
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    html = html.replace(/^(#{1,3}) (.+)$/gm, (_, h, t) => `<strong style="font-size:${1.1 + (4 - h.length) * 0.1}em">${t}</strong>`);
    html = html.replace(/^- (.+)$/gm, '<span class="msg-bullet">&bull; $1</span>');
    // Markdown tables
    html = html.replace(/((?:^\|.+\|$\n?){2,})/gm, function(table) {
      var rows = table.trim().split('\n').filter(function(r) { return r.trim(); });
      if (rows.length < 2) return table;
      var isSep = function(r) { return /^\|[\s\-:|]+\|$/.test(r); };
      var parseRow = function(r) { return r.split('|').slice(1, -1).map(function(c) { return c.trim(); }); };
      var headerRow = parseRow(rows[0]);
      var sepIdx = rows.findIndex(function(r, i) { return i > 0 && isSep(r); });
      if (sepIdx < 0) return table;
      var bodyRows = rows.slice(sepIdx + 1).filter(function(r) { return !isSep(r); });
      var t = '<table class="msg-table"><thead><tr>' + headerRow.map(function(c) { return '<th>' + c + '</th>'; }).join('') + '</tr></thead><tbody>';
      bodyRows.forEach(function(r) { var cells = parseRow(r); t += '<tr>' + cells.map(function(c) { return '<td>' + c + '</td>'; }).join('') + '</tr>'; });
      t += '</tbody></table>';
      return t;
    });
    html = html.replace(/\n/g, '<br>');
    // Restore thinking blocks as collapsible sections
    html = html.replace(/\x00THINKING_(\d+)\x00/g, function(_, idx) {
      var content = esc(thinkingBlocks[parseInt(idx)]).replace(/\n/g, '<br>');
      return '<details class="msg-thinking"><summary>Thinking</summary><div class="msg-thinking-content">' + content + '</div></details>';
    });
    return html;
  }

  function renderAttachments(html, groupFolder) {
    if (!groupFolder) return html;
    const imageExts = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg'];
    // [Image: path]
    html = html.replace(/\[Image:\s*([^\]]+)\]/g, (_, p) => {
      const serveUrl = '/api/files/serve?path=' + encodeURIComponent(groupFolder + '/' + p.trim()) + '&usersession=' + encodeURIComponent(userSession());
      const fname = p.trim().split('/').pop();
      return `<a href="${serveUrl}" target="_blank" class="chat-img-link"><img src="${serveUrl}" class="chat-img" alt="${escAttr(p.trim())}" loading="lazy" onerror="this.style.display='none';this.parentElement.innerHTML='&#128206; <span>${escAttr(fname)}</span> <span style=color:var(--text-secondary,#888);font-size:.75rem>(image not found)</span>';this.parentElement.className='chat-file-link'"></a>`;
    });
    // [File: path]
    html = html.replace(/\[File:\s*([^\]]+)\]/g, (_, p) => {
      const dlUrl = '/api/files/download?path=' + encodeURIComponent(groupFolder + '/' + p.trim()) + '&usersession=' + encodeURIComponent(userSession());
      const fname = p.trim().split('/').pop();
      return `<a href="${dlUrl}" class="chat-file-link" download>&#128206; ${esc(fname)}</a>`;
    });
    return html;
  }

  // --- Home / Overview ---

  function timeAgo(dateStr) {
    if (!dateStr) return '';
    const diff = Date.now() - new Date(dateStr).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + 'm ago';
    const hours = Math.floor(mins / 60);
    if (hours < 24) return hours + 'h ago';
    const days = Math.floor(hours / 24);
    return days + 'd ago';
  }

  async function loadHome() {
    const greeting = document.getElementById('homeGreeting');
    if (greeting && currentUser) {
      const hour = new Date().getHours();
      let greet = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
      greeting.querySelector('.home-title').textContent = greet + ', ' + (currentUser.name || 'there');
    }

    const userId = currentUser?.id;
    if (!userId) return;
    const session = userSession();
    const today = new Date().toISOString().split('T')[0];

    try {
      const [projListRes, automationsRes] = await Promise.all([
        fetch('/api/users/' + userId + '/projects', { headers: { 'x-user-session': session } }).then(r => r.ok ? r.json() : { projects: [] }),
        fetch('/api/users/' + userId + '/automations', { headers: { 'x-user-session': session } }).then(r => r.ok ? r.json() : []),
      ]);

      const projects = projListRes.projects || [];
      const automations = Array.isArray(automationsRes) ? automationsRes : [];
      const allowed = currentUser.allowed_sessions || [];

      // Fetch full detail for each project (deliverables, blockers, timesheet)
      const projectDetails = await Promise.all(projects.map(p =>
        fetch('/api/users/' + userId + '/projects/' + p.id, { headers: { 'x-user-session': session } })
          .then(r => r.ok ? r.json() : p).catch(() => p)
      ));

      // Count files
      let fileCount = 0;
      try {
        const folders = allowed.map(jid => { const g = groupsMap[jid]; return g ? g.folder : jid; }).filter(Boolean);
        const results = await Promise.all(folders.map(f =>
          fetch(fileUrl('/api/files?path=' + encodeURIComponent(f) + '&recursive=true')).then(r => r.ok ? r.json() : { files: [] }).catch(() => ({ files: [] }))
        ));
        for (const r of results) fileCount += (r.files || []).length;
      } catch {}

      // Stat cards
      const el = (id, val) => { const e = document.getElementById(id); if (e) e.textContent = val; };
      el('statProjects', projects.length);
      el('statFiles', fileCount);
      el('statAutomations', automations.filter(a => a.status === 'active').length);
      el('statMessages', allowed.length);

      // --- Project Progress ---
      const projList = document.getElementById('homeProjectsList');
      if (projList) {
        if (projects.length === 0) {
          projList.innerHTML = '<div class="home-empty-state"><p>No projects yet</p><button class="btn btn-accent btn-sm" onclick="UserDash.navigateTo(\'projects\')">Create one</button></div>';
        } else {
          projList.innerHTML = projectDetails.map(p => {
            const sc = p.status === 'On Track' ? 'on-track' : p.status === 'At Risk' ? 'at-risk' : p.status === 'Blocked' ? 'blocked' : 'default';
            const ringCol = sc === 'on-track' ? '#10b981' : sc === 'at-risk' ? '#f59e0b' : sc === 'blocked' ? '#ef4444' : '#6366f1';
            const dels = p.deliverables || [];
            const done = dels.filter(d => d.done).length;
            return '<div class="home-project-row" onclick="UserDash.navigateTo(\'projects\');setTimeout(()=>UserDash.openProject(\'' + escAttr(p.id) + '\'),100)">'
              + svgRing(p.progress || 0, 40, ringCol)
              + '<div style="flex:1;min-width:0">'
              + '<div class="home-project-info">'
              + '<span class="home-project-name">' + esc(p.name) + '</span>'
              + '<span class="project-status-badge status-' + sc + '" style="font-size:.65rem;padding:1px 6px">' + esc(p.status) + '</span>'
              + '</div>'
              + (dels.length ? '<div class="home-project-dels">' + done + '/' + dels.length + ' deliverables</div>' : '')
              + '</div>'
              + '</div>';
          }).join('');
        }
      }

      // --- Upcoming Deliverables ---
      const delsList = document.getElementById('homeDeliverablesList');
      if (delsList) {
        const allDels = [];
        for (const p of projectDetails) {
          for (const d of (p.deliverables || [])) {
            if (!d.done) allDels.push({ ...d, projectName: p.name, projectId: p.id });
          }
        }
        allDels.sort((a, b) => {
          if (!a.due_date && !b.due_date) return 0;
          if (!a.due_date) return 1;
          if (!b.due_date) return -1;
          return a.due_date.localeCompare(b.due_date);
        });
        if (allDels.length === 0) {
          delsList.innerHTML = '<div class="home-empty-state"><p>No pending deliverables</p></div>';
        } else {
          delsList.innerHTML = allDels.slice(0, 8).map(d => {
            const overdue = d.due_date && d.due_date < today;
            const dueStr = d.due_date ? new Date(d.due_date + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
            return '<div class="home-del-row">'
              + '<div class="home-del-info">'
              + '<span class="home-del-name">' + esc(d.name) + '</span>'
              + '<span class="home-del-project">' + esc(d.projectName) + '</span>'
              + '</div>'
              + (dueStr ? '<span class="home-del-due' + (overdue ? ' overdue' : '') + '">' + esc(dueStr) + '</span>' : '<span class="home-del-due">No date</span>')
              + '</div>';
          }).join('');
        }
      }

      // --- Active Blockers ---
      const blockersList = document.getElementById('homeBlockersList');
      if (blockersList) {
        const allBlockers = [];
        for (const p of projectDetails) {
          for (const b of (p.blockers || [])) {
            allBlockers.push({ ...b, projectName: p.name });
          }
        }
        const sevOrder = { critical: 0, high: 1, medium: 2 };
        allBlockers.sort((a, b) => (sevOrder[a.severity] ?? 3) - (sevOrder[b.severity] ?? 3));
        if (allBlockers.length === 0) {
          blockersList.innerHTML = '<div class="home-empty-state"><p>No blockers</p></div>';
        } else {
          blockersList.innerHTML = allBlockers.slice(0, 6).map(b =>
            '<div class="home-blocker-row severity-' + escAttr(b.severity) + '">'
            + '<span class="home-blocker-sev">' + esc(b.severity) + '</span>'
            + '<span class="home-blocker-text">' + esc(b.blocker) + '</span>'
            + '<span class="home-blocker-project">' + esc(b.projectName) + '</span>'
            + '</div>'
          ).join('');
        }
      }

      // --- Time Logged ---
      const timeSummary = document.getElementById('homeTimeSummary');
      if (timeSummary) {
        let totalHours = 0;
        const byProject = [];
        for (const p of projectDetails) {
          const ts = p.timesheet_summary || { total_hours: 0 };
          totalHours += ts.total_hours || 0;
          if (ts.total_hours > 0) byProject.push({ name: p.name, hours: ts.total_hours });
        }
        byProject.sort((a, b) => b.hours - a.hours);
        if (totalHours === 0) {
          timeSummary.innerHTML = '<div class="home-empty-state"><p>No time logged yet</p></div>';
        } else {
          // Calculate this week's hours (Mon-Sun)
          const now = new Date();
          const dayOfWeek = now.getDay();
          const mondayOffset = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
          const weekStart = new Date(now);
          weekStart.setDate(now.getDate() - mondayOffset);
          weekStart.setHours(0, 0, 0, 0);
          let weekHours = 0;
          for (const p of projectDetails) {
            for (const entry of (p.timesheet || [])) {
              const entryDate = new Date(entry.date + 'T00:00:00');
              if (entryDate >= weekStart) weekHours += (entry.hours || 0);
            }
          }
          timeSummary.innerHTML =
            '<div class="home-time-grid">'
            + '<div class="home-time-stat" style="background:var(--accent-light,rgba(16,185,129,0.1))">'
            + '<div class="home-time-stat-value" style="color:var(--accent,#10b981)">' + (weekHours ? weekHours.toFixed(1) : '0') + 'h</div>'
            + '<div class="home-time-stat-label">This Week</div></div>'
            + '<div class="home-time-stat" style="background:rgba(59,130,246,0.08)">'
            + '<div class="home-time-stat-value" style="color:#3b82f6">' + totalHours.toFixed(1) + 'h</div>'
            + '<div class="home-time-stat-label">All Time</div></div></div>'
            + byProject.slice(0, 5).map(p =>
              '<div class="home-time-row"><span>' + esc(p.name) + '</span><span class="home-time-hours">' + p.hours + 'h</span></div>'
            ).join('');
        }
      }

      // --- Sessions ---
      try {
        const statusRes = await fetch('/api/status');
        const statusData = await statusRes.json();
        const sessionsList = document.getElementById('homeSessionsList');
        if (sessionsList && statusData.groups) {
          const userGroups = statusData.groups.filter(g => allowed.includes(g.jid));
          if (userGroups.length === 0) {
            sessionsList.innerHTML = '<div class="home-empty-state"><p>No sessions</p></div>';
          } else {
            sessionsList.innerHTML = userGroups.map(g => {
              const sc = g.active && !g.idle ? 'active' : g.active && g.idle ? 'idle' : 'offline';
              const sl = g.active && !g.idle ? 'Running' : g.active && g.idle ? 'Idle' : 'Offline';
              return '<div class="home-session-item" onclick="UserDash.navigateTo(\'chat\')">'
                + '<div class="home-session-status ' + sc + '"></div>'
                + '<div class="home-session-info"><div class="home-session-name">' + esc(g.name) + '</div>'
                + '<div class="home-session-detail">' + esc(g.active ? (g.containerName || 'container') : 'No container') + '</div></div>'
                + '<span class="home-session-badge ' + sc + '">' + sl + '</span></div>';
            }).join('');
          }
        }
      } catch {}

      // --- Recent Activity ---
      const activityList = document.getElementById('homeActivityList');
      if (activityList) {
        const activities = [];
        for (const p of projectDetails) {
          const label = esc(p.name).charAt(0).toUpperCase();
          activities.push({
            text: '<strong>' + esc(p.name) + '</strong> — ' + esc(p.status) + ' (' + (p.progress || 0) + '%)',
            color: p.status === 'On Track' ? '#10b981' : p.status === 'At Risk' ? '#f59e0b' : '#ef4444',
            initial: label,
            time: p.updated_at || p.created_at
          });
        }
        automations.forEach(a => {
          if (a.last_run) activities.push({
            text: '<strong>' + esc((a.prompt || '').slice(0, 40)) + '...</strong> ran',
            color: '#8b5cf6', initial: 'A',
            time: a.last_run
          });
        });
        activities.sort((a, b) => new Date(b.time || 0) - new Date(a.time || 0));
        if (activities.length === 0) {
          activityList.innerHTML = '<div class="home-empty-state"><p>No recent activity</p></div>';
        } else {
          activityList.innerHTML = activities.slice(0, 10).map(a =>
            '<div class="home-activity-item">'
            + '<div class="home-activity-avatar" style="background:' + a.color + '">' + (a.initial || '?') + '</div>'
            + '<div class="home-activity-content"><div class="home-activity-text">' + a.text + '</div>'
            + '<div class="home-activity-time">' + timeAgo(a.time) + '</div></div></div>'
          ).join('');
        }
      }

      // --- My Tasks ---
      const homeTasksList = document.getElementById('homeTasksList');
      if (homeTasksList) {
        try {
          const tasksRes = await fetch('/api/users/' + userId + '/work-tasks', { headers: { 'x-user-session': session } });
          const tasksData = tasksRes.ok ? await tasksRes.json() : { tasks: [] };
          const allTasks = (tasksData.tasks || []).filter(t => t.status !== 'done');
          const priOrder = { urgent: 0, high: 1, medium: 2, low: 3 };
          allTasks.sort((a, b) => {
            if (a.status === 'in_progress' && b.status !== 'in_progress') return -1;
            if (b.status === 'in_progress' && a.status !== 'in_progress') return 1;
            const pd = (priOrder[a.priority] ?? 2) - (priOrder[b.priority] ?? 2);
            if (pd !== 0) return pd;
            if (!a.due_date && !b.due_date) return 0;
            if (!a.due_date) return 1;
            if (!b.due_date) return -1;
            return a.due_date.localeCompare(b.due_date);
          });
          if (allTasks.length === 0) {
            homeTasksList.innerHTML = '<div class="home-empty-state"><p>No open tasks</p></div>';
          } else {
            const priColors = { urgent: '#ef4444', high: '#f59e0b', medium: '#3b82f6', low: '#94a3b8' };
            homeTasksList.innerHTML = allTasks.slice(0, 10).map(t => {
              const isAssignedToMe = t.assigned_to === userId;
              const overdue = t.due_date && t.due_date < today;
              const dueStr = t.due_date ? new Date(t.due_date + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
              const fromLabel = isAssignedToMe && t.created_by_name ? 'from ' + esc(t.created_by_name) : (!isAssignedToMe && t.assigned_to_name ? 'for ' + esc(t.assigned_to_name) : '');
              const statusNext = t.status === 'todo' ? 'in_progress' : 'done';
              const priColor = priColors[t.priority] || '#3b82f6';
              const checked = t.status === 'done' ? ' checked' : '';
              return '<div class="home-task-row' + (t.status === 'in_progress' ? ' in-progress' : '') + '">'
                + '<input type="checkbox"' + checked + ' style="width:18px;height:18px;accent-color:var(--accent);cursor:pointer;flex-shrink:0" onclick="UserDash.updateQuickTaskStatus(\'' + escAttr(t.id) + '\',\'' + statusNext + '\')">'
                + '<div class="home-task-info">'
                + '<span class="home-task-title">' + esc(t.title) + '</span>'
                + (fromLabel ? '<span class="home-task-from">' + fromLabel + '</span>' : '')
                + '</div>'
                + '<div class="home-task-meta">'
                + '<span style="font-size:11px;font-weight:600;padding:2px 8px;border-radius:12px;background:' + priColor + '18;color:' + priColor + '">' + esc(t.priority) + '</span>'
                + (dueStr ? '<span class="home-del-due' + (overdue ? ' overdue' : '') + '">' + esc(dueStr) + '</span>' : '')
                + '</div>'
                + '</div>';
            }).join('');
          }
        } catch (e) {
          homeTasksList.innerHTML = '<div class="home-empty-state"><p>Failed to load tasks</p></div>';
        }
      }

    } catch (err) {
      console.error('Failed to load home stats:', err);
    }
  }

  // --- Navigation ---

  function navigateTo(view) {
    document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    const navEl = document.querySelector(`[data-view="${view}"]`);
    if (navEl) navEl.classList.add('active');
    const viewEl = document.getElementById('view-' + view);
    if (viewEl) viewEl.classList.add('active');
    currentView = view;
    localStorage.setItem('dockbox-user-view', view);

    if (view === 'home') loadHome();
    if (view === 'chat') { markSessionRead(currentSession); loadChat(); syncTypingIndicatorForSession(); refreshModelDropdowns(); }
    if (view === 'files') loadFiles();
    if (view === 'projects') loadProjects();
    if (view === 'calendar') loadCalendarEvents();
    if (view === 'automater') { renderAutoTemplates(); loadAutomations(); }
    if (view === 'email') loadEmailView();
    if (view === 'accounts') loadConnectedAccounts();
    if (view === 'vault') loadVault();
    if (view === 'apikeys') loadUsageDashboard();
    if (view === 'actions') renderActions();
    if (view === 'talk') initTalkView();
    if (view === 'heartbeat') loadHeartbeat();
      if (view === 'alarms') loadAlarms();
    updateRightSidebar(view);
  }

  function updateRightSidebar(view) {
    const title = document.getElementById('rsbTitle');
    const body = document.getElementById('rsbBody');
    if (!title || !body) return;

    const sidebarContent = {
      home: function() {
        title.textContent = 'Quick Start';
        body.innerHTML =
          '<div class="rsb-section"><div class="rsb-section-title">Get Started</div>'
          + '<button class="rsb-action-btn" onclick="UserDash.navigateTo(\'projects\')"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>Create a project</button>'
          + '<button class="rsb-action-btn" onclick="UserDash.navigateTo(\'chat\')"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>Chat with your assistant</button>'
          + '<button class="rsb-action-btn" onclick="UserDash.navigateTo(\'files\')"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>Upload files</button>'
          + '<button class="rsb-action-btn" onclick="UserDash.navigateTo(\'automater\')"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>Set up automations</button>'
          + '</div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Token Efficiency Tips <span title="Understanding how tokens work helps you use the system efficiently" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<div class="rsb-tip" title="Every message includes the full conversation history. Use the Clear Context button in chat to reset when switching topics."><strong>Keep conversations focused.</strong> Long chat histories increase token usage. Start fresh for new topics.</div>'
          + '<div class="rsb-tip" title="File contents are included in your context window. Consider summarizing large files instead of attaching them."><strong>Files add tokens.</strong> Large files uploaded to chat are included in every subsequent request.</div>'
          + '<div class="rsb-tip" title="Each tool call = 1 API call. A complex task with 10 tool uses = 10 API calls with growing context."><strong>Tools multiply calls.</strong> Each tool use triggers an additional API call with full context.</div>'
          + '<div class="rsb-tip" title="Your usage_current_tokens resets every 12 hours. Check Settings &gt; API Usage to see your current cycle."><strong>12h reset cycle.</strong> Your quota resets every 12 hours, not daily.</div>'
          + '<div class="rsb-tip" title="Add your own Anthropic/OpenAI API key in Settings &gt; API Keys to use your own quota instead of shared limits."><strong>Add your own API key</strong> in Settings to bypass shared quotas entirely.</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">How Do I...?</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Ping Sarah about the meeting\';document.getElementById(\'chatInput\').focus();},100)">📢 <strong>Ping someone:</strong> "Ping Sarah about the meeting tomorrow"</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Schedule a daily briefing at 9am\';document.getElementById(\'chatInput\').focus();},100)">⏰ <strong>Set up automation:</strong> "Schedule a daily briefing at 9am"</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Remind me to call John in 2 hours\';document.getElementById(\'chatInput\').focus();},100)">🔔 <strong>Set reminder:</strong> "Remind me to call John in 2 hours"</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Create a task for Dominic to review the proposal\';document.getElementById(\'chatInput\').focus();},100)">✅ <strong>Assign task:</strong> "Create a task for Dominic to review the proposal"</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'calendar\');">📅 <strong>Add calendar event:</strong> Go to Calendar → New Event</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Check my email\';document.getElementById(\'chatInput\').focus();},100)">📧 <strong>Check email:</strong> "Check my email" or "Read my inbox"</div>'
          + '</div>';
      },
      projects: function() {
        title.textContent = 'Projects';
        const total = projectsCache.length;
        const onTrack = projectsCache.filter(p => p.status === 'On Track').length;
        const atRisk = projectsCache.filter(p => p.status === 'At Risk').length;
        const blocked = projectsCache.filter(p => p.status === 'Blocked').length;
        const avgProgress = total ? Math.round(projectsCache.reduce((s, p) => s + (p.progress || 0), 0) / total) : 0;
        body.innerHTML =
          '<div class="rsb-section"><div class="rsb-section-title">Overview</div>'
          + '<div class="rsb-stat" title="Total projects across all groups"><span class="rsb-stat-label">Total Projects</span><span class="rsb-stat-value">' + total + '</span></div>'
          + '<div class="rsb-stat" title="On schedule"><span class="rsb-stat-label">On Track</span><span class="rsb-stat-value" style="color:#059669">' + onTrack + '</span></div>'
          + '<div class="rsb-stat" title="Needs attention"><span class="rsb-stat-label">At Risk</span><span class="rsb-stat-value" style="color:#d97706">' + atRisk + '</span></div>'
          + '<div class="rsb-stat" title="Cannot proceed"><span class="rsb-stat-label">Blocked</span><span class="rsb-stat-value" style="color:#dc2626">' + blocked + '</span></div>'
          + '<div class="rsb-mini-progress" title="Average completion across all projects"><span class="rsb-stat-label">Avg Progress</span><div class="rsb-mini-progress-bar"><div class="rsb-mini-progress-fill" style="width:' + avgProgress + '%"></div></div><span class="rsb-mini-progress-text">' + avgProgress + '%</span></div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Active Timers</div><div id="rsbTimers">Loading...</div></div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Recent Time</div><div id="rsbRecentTime">Loading...</div></div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Actions</div>'
          + '<button class="rsb-action-btn" title="Create a new project" onclick="UserDash.openProjectModal()"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>New Project</button>'
          + '<button class="rsb-action-btn" title="View archived projects" onclick="document.getElementById(\'btnProjectArchive\').click()"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/></svg>View Archive</button>'
          + '</div>';
        // Load timers and recent time async
        loadSidebarTimers();
        loadSidebarRecentTime();
      },
      chat: function() {
        title.textContent = 'Chat';
        const sessions = currentUser ? (currentUser.allowed_sessions || []) : [];
        body.innerHTML =
          '<div class="rsb-section"><div class="rsb-section-title">Session</div>'
          + '<div class="rsb-stat" title="Groups you have access to"><span class="rsb-stat-label">Active Sessions</span><span class="rsb-stat-value">' + sessions.length + '</span></div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Tips <span title="Quick tips for using chat efficiently" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<div class="rsb-tip" title="Files are attached as [File: path] references in your message">Attach files by clicking the paperclip icon or drag-and-drop onto the chat.</div>'
          + '<div class="rsb-tip" title="Transcribed audio is sent as text to the AI">Use voice input with the microphone button for hands-free messaging.</div>'
          + '<div class="rsb-tip" title="Click the Clear Context button in chat header to reset when token usage gets high"><strong>Token tip:</strong> Use Clear Context to start fresh conversations and reduce token usage.</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Try Saying...</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="document.getElementById(\'chatInput\').value=\'Ping Sarah about the meeting\';document.getElementById(\'chatInput\').focus();">📢 <strong>"Ping Sarah about the meeting"</strong></div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="document.getElementById(\'chatInput\').value=\'Schedule a daily briefing at 9am\';document.getElementById(\'chatInput\').focus();">⏰ <strong>"Schedule a daily briefing at 9am"</strong></div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="document.getElementById(\'chatInput\').value=\'Remind me to call John in 2 hours\';document.getElementById(\'chatInput\').focus();">🔔 <strong>"Remind me to call John in 2 hours"</strong></div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="document.getElementById(\'chatInput\').value=\'Create a task for Dominic to review the proposal\';document.getElementById(\'chatInput\').focus();">✅ <strong>"Create a task for Dominic..."</strong></div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="document.getElementById(\'chatInput\').value=\'Check my email\';document.getElementById(\'chatInput\').focus();">📧 <strong>"Check my email"</strong></div>'
          + '</div>';
      },
      files: function() {
        title.textContent = 'Files';
        body.innerHTML =
          '<div class="rsb-section"><div class="rsb-section-title">Actions <span title="Quick file operations" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<button class="rsb-action-btn" title="Upload files to your workspace" onclick="document.getElementById(\'btnUpload\').click()"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>Upload Files</button>'
          + '<button class="rsb-action-btn" title="Scan and remove PII from all files" onclick="document.getElementById(\'btnScrubAll\').click()"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>Scrub All PII</button>'
          + '<button class="rsb-action-btn" title="Create a new folder" onclick="document.getElementById(\'btnNewFolder\').click()"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/></svg>New Folder</button>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Tips <span title="File management tips" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<div class="rsb-tip" title="Files go to your group folder automatically">Drag and drop files anywhere on the file browser to upload.</div>'
          + '<div class="rsb-tip" title="Toggle Scrub on upload in Settings to auto-process new files">Use "Scrub on upload" to automatically remove personal information from new files.</div>'
          + '<div class="rsb-tip" title="Mention files in chat: [File: path/to/file.ext]">The AI assistant can read and process files in your workspace.</div>'
          + '<div class="rsb-tip" title="Right-click files for rename, delete, download options">Right-click any file for quick actions like rename, move, or download.</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Ask AI...</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Summarize the file attachments/report.pdf\';document.getElementById(\'chatInput\').focus();},100)" title="AI can read and summarize your files">📝 "Summarize the file attachments/report.pdf"</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Find all files modified in the last week\';document.getElementById(\'chatInput\').focus();},100)" title="AI can search and filter files">🔍 "Find all files modified in the last week"</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Organize my files by creating folders for documents, images, and code\';document.getElementById(\'chatInput\').focus();},100)" title="AI can reorganize your workspace">📁 "Organize my files by creating folders..."</div>'
          + '</div>';
      },
      vault: function() {
        title.textContent = 'Vault';
        body.innerHTML =
          '<div class="rsb-section"><div class="rsb-section-title">Privacy <span title="PII scrubbing information" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<div class="rsb-tip" title="Scrubbed files have personal data replaced with placeholders">The vault stores scrubbed versions of files with personal information removed.</div>'
          + '<div class="rsb-tip" title="Build a custom dictionary of terms to scrub from your files">Add words to the dictionary to flag them for removal in future scrubs. Select text in the preview to quick-add.</div>'
          + '<div class="rsb-tip" title="Restoring replaces the scrubbed version with the original">Restore files to put back the original unscrubbed version.</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Quick Actions</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="document.getElementById(\'btnRestore\')?.click()" title="Click to restore selected files">↩️ <strong>Restore selected files</strong> — Put back original versions</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="document.getElementById(\'btnDeleteScrubbed\')?.click()" title="Permanently delete scrubbed files">🗑️ <strong>Delete scrubbed files</strong> — Free up vault space</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">What Gets Scrubbed?</div>'
          + '<div class="rsb-tip">✓ Names, emails, phone numbers</div>'
          + '<div class="rsb-tip">✓ Addresses, ID numbers</div>'
          + '<div class="rsb-tip">✓ Custom dictionary words</div>'
          + '</div>';
      },
      automater: function() {
        title.textContent = 'Schedules';
        body.innerHTML =
          '<div class="rsb-section"><div class="rsb-section-title">About <span title="Scheduled automation tasks" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<div class="rsb-tip" title="Automation prompts run on schedule you set">Scheduled tasks run automatically at the specified time each day.</div>'
          + '<div class="rsb-tip" title="AI can perform any action you can do in chat">The AI receives your prompt and can take actions like sending messages, managing files, or updating tasks.</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Quick Start Templates</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Schedule a daily morning briefing at 8:30am that summarizes my tasks and calendar\';document.getElementById(\'chatInput\').focus();},100)" title="Click to create morning briefing automation">🌅 <strong>Morning Briefing</strong> — Daily at 8:30am with tasks + calendar</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Schedule an end of day summary at 5pm that checks what was accomplished\';document.getElementById(\'chatInput\').focus();},100)" title="Click to create EOD summary">🌆 <strong>End of Day</strong> — Daily at 5pm summarizing accomplishments</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Schedule a weekly report every Monday at 9am with project status\';document.getElementById(\'chatInput\').focus();},100)" title="Click to create weekly report">📊 <strong>Weekly Report</strong> — Mondays at 9am with project updates</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Schedule Types</div>'
          + '<div class="rsb-tip">⏰ <strong>Interval</strong> — Every N minutes/hours</div>'
          + '<div class="rsb-tip">📅 <strong>Daily</strong> — At specific time each day</div>'
          + '<div class="rsb-tip">🔄 <strong>Cron</strong> — Complex patterns (M-F at 9am)</div>'
          + '</div>';
      },
      calendar: function() {
        title.textContent = 'Calendar';
        body.innerHTML =
          '<div class="rsb-section"><div class="rsb-section-title">Actions <span title="Calendar operations" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<button class="rsb-action-btn" title="Create a new calendar event" onclick="document.getElementById(\'btnCalNewEvent\').click()"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>New Event</button>'
          + '<button class="rsb-action-btn" title="Import events from .ics file" onclick="document.getElementById(\'btnCalImport\').click()"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>Import .ics</button>'
          + '<button class="rsb-action-btn" title="Export calendar to .ics file" onclick="document.getElementById(\'btnCalExport\').click()"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>Export .ics</button>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Tips <span title="Calendar tips" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<div class="rsb-tip" title="Connect Google/Outlook in Settings > Connected Accounts">Sync with Google or Outlook calendars for two-way sync.</div>'
          + '<div class="rsb-tip" title="Events can have start time, end time, and reminders">Set reminders on events to get notified before they start.</div>'
          + '<div class="rsb-tip" title="Click any day to see events for that date">Click any date to jump to that day.</div>'
          + '</div>';
      },
      email: function() {
        title.textContent = 'Email';
        body.innerHTML =
          '<div class="rsb-section"><div class="rsb-section-title">Info <span title="Email integration details" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<div class="rsb-tip" title="IMAP receives mail, SMTP sends mail">Email accounts connect via IMAP for reading and SMTP for sending.</div>'
          + '<div class="rsb-tip" title="Read Only = AI can read but not send emails">Read Only Mode: AI can read and analyze emails but cannot send. Enable Read Write to allow sending.</div>'
          + '<div class="rsb-tip" title="Check Settings > Connected Accounts for OAuth">Google/Outlook OAuth accounts sync automatically every 15 minutes.</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Try Saying...</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Check my email\';document.getElementById(\'chatInput\').focus();},100)" title="Read recent emails">📧 "Check my email" — Read unread messages</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Send an email to john@example.com about the project update\';document.getElementById(\'chatInput\').focus();},100)" title="Compose and send email">✉️ "Send an email to john@example.com..."</div>'
          + '</div>';
      },
      alarms: function() {
        title.textContent = 'Alarms';
        body.innerHTML =
          '<div class="rsb-section"><div class="rsb-section-title">Actions <span title="Create and manage alarms" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<button class="rsb-action-btn" title="Create a new alarm" onclick="document.getElementById(\'btn-new-alarm\').click()"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>New Alarm</button>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Tips <span title="Alarm usage tips" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<div class="rsb-tip" title="Alarms play sound + show notification">Set alarms for reminders and deadlines. Alarms play a sound and show a notification when they fire.</div>'
          + '<div class="rsb-tip" title="Daily, Weekdays, or custom days">Repeating alarms fire daily, on weekdays, or on custom days.</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Try Saying...</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Set an alarm for 9am called Morning Standup\';document.getElementById(\'chatInput\').focus();},100)" title="Create alarm via chat">⏰ "Set an alarm for 9am called Morning Standup"</div>'
          + '</div>';
      },
      heartbeat: function() {
        title.textContent = 'Heartbeat';
        body.innerHTML =
          '<div class="rsb-section"><div class="rsb-section-title">Info <span title="Hourly automated instructions" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<div class="rsb-tip" title="Runs every hour automatically">Heartbeat instructions run automatically every hour. The AI reads your instructions and executes them on schedule.</div>'
          + '<div class="rsb-tip" title="Great for monitoring tasks">Use this for ongoing monitoring, like checking email, reviewing TODOs, or updating journal entries.</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Example Heartbeats</div>'
          + '<div class="rsb-tip">📬 <strong>Email Monitor</strong> — Check inbox and notify about urgent emails</div>'
          + '<div class="rsb-tip">📋 <strong>TODO Review</strong> — Scan TODO.md and ping about overdue items</div>'
          + '<div class="rsb-tip">📝 <strong>Journal Update</strong> — Append today\'s activity to JOURNAL.md</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Try Saying...</div>'
          + '<div class="rsb-tip" style="cursor:pointer" onclick="UserDash.navigateTo(\'chat\');setTimeout(function(){document.getElementById(\'chatInput\').value=\'Set up a heartbeat that checks my email every hour and notifies me about urgent messages\';document.getElementById(\'chatInput\').focus();},100)" title="Create heartbeat via chat">💓 "Set up a heartbeat that checks my email..."</div>'
          + '</div>';
      },
      accounts: function() {
        title.textContent = 'Connected Accounts';
        body.innerHTML =
          '<div class="rsb-section"><div class="rsb-section-title">Info <span title="OAuth account connections" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<div class="rsb-tip" title="Google = Calendar + Gmail, Microsoft = Outlook + Exchange">Connect your Google or Microsoft account to sync calendar events and use OAuth-based email.</div>'
          + '<div class="rsb-tip" title="Auto-sync every 15 minutes">Calendar events from connected providers sync automatically every 15 minutes. You can push local events manually.</div>'
          + '<div class="rsb-tip" title="OAuth accounts work alongside regular IMAP accounts">OAuth email accounts appear alongside IMAP accounts in the Email view.</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Supported Providers</div>'
          + '<div class="rsb-tip">🔵 <strong>Google</strong> — Gmail, Google Calendar</div>'
          + '<div class="rsb-tip">🟦 <strong>Microsoft</strong> — Outlook, Exchange, Office 365</div>'
          + '</div>';
      },
      actions: function() {
        title.textContent = 'Quick Actions';
        body.innerHTML =
          '<div class="rsb-section"><div class="rsb-section-title">Info <span title="Pre-built prompt templates" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<div class="rsb-tip" title="One-click shortcuts for common tasks">Quick actions are pre-built prompts you can customize and send with one click.</div>'
          + '<div class="rsb-tip" title="Files provide context to the AI">Attach files to include them as context in the prompt.</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">How to Use</div>'
          + '<div class="rsb-tip">1️⃣ Select an action from the list</div>'
          + '<div class="rsb-tip">2️⃣ Customize the prompt if needed</div>'
          + '<div class="rsb-tip">3️⃣ Attach files for context (optional)</div>'
          + '<div class="rsb-tip">4️⃣ Click Send to run the action</div>'
          + '</div>';
      },
      apikeys: function() {
        title.textContent = 'API Usage';
        body.innerHTML =
          '<div class="rsb-section"><div class="rsb-section-title">Quota Info <span title="Token quota and usage details" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<div class="rsb-tip" title="Resets every 12 hours, not daily">Your token quota resets every 12 hours, not daily. Check the countdown timer on your usage card.</div>'
          + '<div class="rsb-tip" title="Includes both input and output tokens">Token counts include both what you send (input) and what the AI responds (output).</div>'
          + '<div class="rsb-tip" title="Tool calls multiply usage">Each tool call = 1 API call with full context. Complex tasks can use many tokens quickly.</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Token Efficiency Tips</div>'
          + '<div class="rsb-tip" title="Clear context to reset conversation history">Use Clear Context in chat when switching topics to avoid carrying long histories.</div>'
          + '<div class="rsb-tip" title="Summarize large files before sending">Large files are included in every message. Consider summarizing instead of attaching.</div>'
          + '<div class="rsb-tip" title="Use your own API key to bypass limits">Add your own Anthropic API key to use your own quota instead of shared limits.</div>'
          + '</div>';
      },
      talk: function() {
        title.textContent = 'Talk';
        body.innerHTML =
          '<div class="rsb-section"><div class="rsb-section-title">Controls <span title="Voice conversation controls" style="cursor:help;color:var(--text-tertiary)">ⓘ</span></div>'
          + '<div class="rsb-tip" title="Click once to start, click again to stop and send">Tap the orb to start speaking. Tap again to stop and send your message.</div>'
          + '<div class="rsb-tip" title="Conversation mode keeps listening after AI responds">Enable "Conversation" mode for continuous back-and-forth without tapping each time.</div>'
          + '<div class="rsb-tip" title="Uses browser speech synthesis for responses">Toggle "Read aloud" to have responses spoken back to you via TTS.</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Model Selection</div>'
          + '<div class="rsb-tip" title="Auto picks based on your input complexity">Auto — Let the AI choose the best model for your message</div>'
          + '<div class="rsb-tip" title="Best for complex reasoning and coding">Opus — Most capable, best for complex tasks</div>'
          + '<div class="rsb-tip" title="Good balance of speed and capability">Sonnet — Fast and capable for most conversations</div>'
          + '<div class="rsb-tip" title="Quickest responses">Haiku — Fastest, best for simple queries</div>'
          + '</div>'
          + '<div class="rsb-divider"></div>'
          + '<div class="rsb-section"><div class="rsb-section-title">Tips</div>'
          + '<div class="rsb-tip" title="Speak clearly for best transcription">Speak clearly and pause briefly between sentences for better transcription.</div>'
          + '<div class="rsb-tip" title="Browser handles audio">Audio is processed locally in your browser. Check mic permissions if transcription fails.</div>'
          + '<div class="rsb-tip" title="View full transcript below">Your conversation history appears in the transcript area below the orb.</div>'
          + '</div>';
      },
    };

    const fn = sidebarContent[view];
    if (fn) fn();
    else {
      title.textContent = 'Info';
      body.innerHTML = '<div class="rsb-section"><p class="rsb-hint">Select a view for contextual help and actions.</p></div>';
    }

    // Append "How Do I...?" FAQ accordion
    var faqs = {
      home: [
        ['Create a quick task?', 'Click the "+ Quick Task" button in the My Tasks card. Fill in the title, optionally assign it to someone, set priority and due date, then click Save.'],
        ['Check my task progress?', 'The My Tasks card shows all tasks assigned to you. In-progress tasks have a highlighted left border. Click the play button to start a task, or the checkmark to complete it.'],
        ['Navigate to a specific section?', 'Click any of the four stat cards at the top (Projects, Files, Automations, Chats) to jump to that section. You can also use the icons in the left sidebar.'],
        ['See my upcoming deadlines?', 'The Upcoming Deliverables card shows pending deliverables sorted by due date. Overdue items appear in red.'],
      ],
      projects: [
        ['Create a new project?', 'Click the "New Project" button. Give it a name, optional description, project code, and due date. It will appear in your project list.'],
        ['Add deliverables to a project?', 'Open a project, go to the Deliverables tab, and click "+ Add". Enter a name and optional due date. Check them off as you complete them — progress updates automatically.'],
        ['Track time on a project?', 'Open a project and click the timer icon to start tracking. Click again to stop. You can also log time manually from the Time tab.'],
        ['Add blockers or priorities?', 'Open a project and use the Blockers or Priorities tabs. Click "+ Add" to create entries with severity or impact levels.'],
      ],
      chat: [
        ['Send a message?', 'Type in the text box at the bottom and press Enter or click Send. The AI will respond in the conversation.'],
        ['Attach a file?', 'Click the paperclip icon next to the input box, or drag and drop a file onto the chat area.'],
        ['Switch AI models?', 'Use the model dropdown next to the input box to switch between Auto, Opus, Sonnet, or local models.'],
        ['Use voice input?', 'Click the microphone button to start voice recording. Click again to stop — your speech will be transcribed and sent.'],
      ],
      files: [
        ['Upload files?', 'Click "Upload" or drag and drop files onto the file browser. Files are stored in your workspace.'],
        ['Scrub personal information?', 'Select files and click "Scrub PII" to remove names, emails, phone numbers, and other personal data. Originals are saved in the Vault.'],
        ['Download a file?', 'Click on any file to preview it, then use the download button. Or right-click for direct download.'],
      ],
      vault: [
        ['Restore an original file?', 'Find the scrubbed file in the vault and click "Restore" to replace the scrubbed version with the original.'],
        ['Add words to the dictionary?', 'Select text in the file preview and click "Add to dictionary" — those words will be flagged for removal in future scrubs.'],
      ],
      automater: [
        ['Create a scheduled task?', 'Click "New Automation", write your prompt (what the AI should do), pick a schedule (daily, hourly, cron, or one-time), and save.'],
        ['Pause or resume a task?', 'Click the pause icon on any running automation to stop it temporarily. Click play to resume.'],
        ['Edit an existing automation?', 'Click on the automation to open it, modify the prompt or schedule, then save.'],
      ],
      calendar: [
        ['Create an event?', 'Click "New Event", fill in the title, date, time, and optional description. Assign it to a team member if needed.'],
        ['Import events?', 'Click "Import .ics" to load events from an .ics calendar file.'],
        ['Export my calendar?', 'Click "Export .ics" to download all events as an .ics file you can import into other calendar apps.'],
      ],
      email: [
        ['Read my emails?', 'Your connected email accounts show recent messages. Click any email to read the full content.'],
        ['Send an email?', 'If your account has send permissions, use the compose button to write and send emails through the AI.'],
      ],
      alarms: [
        ['Set an alarm?', 'Click "New Alarm", pick a time, add a label, and choose whether it repeats (daily, weekdays, custom days).'],
        ['Snooze or dismiss?', 'When an alarm fires, you\'ll see buttons to snooze (delays it) or dismiss (stops it).'],
      ],
      heartbeat: [
        ['Set up a heartbeat?', 'Write instructions in the editor — the AI reads and executes them every hour. Enable the toggle and click Save.'],
        ['Choose which model runs it?', 'Use the model dropdown above the editor to pick Opus, Sonnet, or a local model for your heartbeat.'],
      ],
      talk: [
        ['Start a voice conversation?', 'Click the orb to begin speaking. Click again to stop and send. The AI will respond with text (and audio if "Read aloud" is on).'],
        ['Enable continuous mode?', 'Toggle "Conversation" mode so the AI listens again automatically after responding — hands-free back-and-forth.'],
      ],
    };
    var viewFaqs = faqs[view];
    if (viewFaqs && viewFaqs.length) {
      var faqHtml = '<div class="rsb-divider"></div><div class="rsb-section"><div class="rsb-section-title">How Do I...?</div>';
      for (var i = 0; i < viewFaqs.length; i++) {
        faqHtml += '<details class="rsb-faq"><summary class="rsb-faq-q">' + viewFaqs[i][0] + '</summary><div class="rsb-faq-a">' + viewFaqs[i][1] + '</div></details>';
      }
      faqHtml += '</div>';
      body.innerHTML += faqHtml;
    }
  }

  // --- Sidebar Timer & Time ---

  let sidebarTimerInterval = null;

  async function loadSidebarTimers() {
    const el = document.getElementById('rsbTimers');
    if (!el || !currentUser) return;
    try {
      const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/timers', { headers: { 'x-user-session': userSession() } });
      const d = await r.json();
      const timers = d.timers || [];
      if (timers.length === 0) {
        el.innerHTML = '<div class="rsb-hint">No active timers</div>';
        if (sidebarTimerInterval) { clearInterval(sidebarTimerInterval); sidebarTimerInterval = null; }
        return;
      }
      function renderTimers() {
        el.innerHTML = timers.map(function(t) {
          const elapsed = (Date.now() - new Date(t.started_at).getTime()) / 1000;
          const h = Math.floor(elapsed / 3600);
          const m = Math.floor((elapsed % 3600) / 60);
          const s = Math.floor(elapsed % 60);
          const timeStr = (h > 0 ? h + 'h ' : '') + m + 'm ' + s + 's';
          return '<div class="rsb-timer-row">'
            + '<div class="rsb-timer-info">'
            + '<div class="rsb-timer-project">' + esc(t.project_name || t.project_id) + '</div>'
            + '<div class="rsb-timer-desc">' + esc(t.description || 'No description') + '</div>'
            + '<div class="rsb-timer-elapsed">' + timeStr + '</div>'
            + '</div>'
            + '<div class="rsb-timer-actions">'
            + '<button class="btn btn-accent btn-sm" onclick="UserDash.stopTimerFromSidebar(\'' + escAttr(t.id) + '\',\'' + escAttr(t.project_id) + '\')" style="padding:3px 8px;font-size:.72rem">Stop</button>'
            + '<button class="btn btn-danger btn-sm" onclick="UserDash.cancelTimer(\'' + escAttr(t.id) + '\')" style="padding:3px 6px;font-size:.72rem">&times;</button>'
            + '</div></div>';
        }).join('');
      }
      renderTimers();
      if (sidebarTimerInterval) clearInterval(sidebarTimerInterval);
      sidebarTimerInterval = setInterval(renderTimers, 1000);
    } catch {
      el.innerHTML = '<div class="rsb-hint">Unable to load timers</div>';
    }
  }

  async function loadSidebarRecentTime() {
    const el = document.getElementById('rsbRecentTime');
    if (!el || !currentUser) return;
    // Aggregate recent time entries across all projects
    try {
      let allEntries = [];
      for (const p of projectsCache) {
        const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(p.id) + '/timesheet', { headers: { 'x-user-session': userSession() } });
        const d = await r.json();
        (d.entries || []).forEach(function(e) { e._projectName = p.name; });
        allEntries = allEntries.concat(d.entries || []);
      }
      allEntries.sort(function(a, b) { return new Date(b.created_at || 0) - new Date(a.created_at || 0); });
      if (allEntries.length === 0) {
        el.innerHTML = '<div class="rsb-hint">No time logged yet</div>';
        return;
      }
      el.innerHTML = allEntries.slice(0, 5).map(function(e) {
        return '<div class="rsb-time-row">'
          + '<div class="rsb-time-info">'
          + '<span class="rsb-time-project">' + esc(e._projectName || '') + '</span>'
          + '<span class="rsb-time-desc">' + esc(e.description || '') + '</span>'
          + '</div>'
          + '<div class="rsb-time-meta">'
          + '<span class="rsb-time-hours">' + e.hours + 'h</span>'
          + '<span class="rsb-time-date">' + esc(e.date) + '</span>'
          + '</div>'
          + '</div>';
      }).join('');
    } catch {
      el.innerHTML = '<div class="rsb-hint">Unable to load time entries</div>';
    }
  }

  async function stopTimerFromSidebar(timerId, projectId) {
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(projectId) + '/timers/' + encodeURIComponent(timerId) + '/stop', { method: 'POST', headers: { 'x-user-session': userSession() } });
      toast('Timer stopped, time logged', 'success');
      loadSidebarTimers();
      loadSidebarRecentTime();
      if (currentProjectId) openProject(currentProjectId);
    } catch { toast('Failed to stop timer', 'error'); }
  }

  async function cancelTimer(timerId) {
    if (!confirm('Cancel timer without logging time?')) return;
    // Find project for this timer from cache
    try {
      const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/timers', { headers: { 'x-user-session': userSession() } });
      const d = await r.json();
      const timer = (d.timers || []).find(function(t) { return t.id === timerId; });
      if (timer) {
        await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(timer.project_id) + '/timers/' + encodeURIComponent(timerId), { method: 'DELETE', headers: { 'x-user-session': userSession() } });
      }
      toast('Timer cancelled', 'info');
      loadSidebarTimers();
    } catch { toast('Failed', 'error'); }
  }

  async function startTimerForProject(projectId) {
    const desc = prompt('What are you working on?');
    if (desc === null) return;
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(projectId) + '/timers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() },
        body: JSON.stringify({ description: desc })
      });
      toast('Timer started', 'success');
      loadSidebarTimers();
      if (currentProjectId) openProject(currentProjectId);
      updateRightSidebar('projects');
    } catch { toast('Failed to start timer', 'error'); }
  }

  // --- User Selection ---

  async function loadUserList() {
    try {
      const r = await fetch('/api/users');
      const d = await r.json();
      const grid = document.getElementById('userGrid');
      if (!d.users || d.users.length === 0) {
        grid.innerHTML = '<p style="color:var(--text-tertiary)">No users configured. Visit the admin dashboard to create users.</p>';
        return;
      }
      grid.innerHTML = d.users.map(u => `
        <div onclick="UserDash.selectUser('${escAttr(u.id)}')" style="display:flex;flex-direction:column;align-items:center;gap:12px;padding:24px 20px;background:#fff;border:1px solid #e2e8f0;border-radius:16px;cursor:pointer;width:140px;box-shadow:0 1px 3px rgba(0,0,0,0.08);">
          <div style="width:64px;height:64px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:1.4rem;font-weight:700;color:#fff;background:${escAttr(u.color || '#10b981')}">${esc(getInitials(u.name))}</div>
          <div style="font-size:0.95rem;font-weight:600;color:#1e293b;">${esc(u.name)}</div>
        </div>
      `).join('');
    } catch (e) {
      console.error('loadUserList error:', e);
      document.getElementById('userGrid').innerHTML = '<p style="color:var(--text-tertiary)">Failed to load users.</p>';
    }
  }

  async function selectUser(id) {
    try {
      const r = await fetch('/api/users/' + encodeURIComponent(id));
      if (!r.ok) { localStorage.removeItem('dockbox-user-id'); loadUserList(); return; }
      const d = await r.json();
      if (!d.user) { localStorage.removeItem('dockbox-user-id'); loadUserList(); return; }

      pendingUser = d.user;

      if (!d.user.has_password) {
        // First login - get temp session, then force password setup
        const loginR = await fetch('/api/users/' + encodeURIComponent(id) + '/login', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({})
        });
        const loginD = await loginR.json();
        tempSession = loginD.session;
        showPasswordModal('setup');
      } else {
        showPasswordModal('login');
      }
    } catch (e) {
      console.error('selectUser error:', e);
      loadUserList();
    }
  }

  function showPasswordModal(mode) {
    passwordMode = mode;
    const modal = document.getElementById('passwordModal');
    modal.style.display = 'block';

    const title = document.getElementById('passwordModalTitle');
    const desc = document.getElementById('passwordModalDesc');
    const confirm = document.getElementById('passwordConfirm');
    const reqs = document.getElementById('passwordRequirements');
    const btn = document.getElementById('passwordSubmitBtn');
    const input = document.getElementById('passwordInput');
    const badge = document.getElementById('passwordUserBadge');

    document.getElementById('passwordError').textContent = '';
    input.value = '';

    // Show user badge
    if (pendingUser) {
      badge.innerHTML = '<span style="display:inline-block;width:40px;height:40px;border-radius:50%;background:' +
        (pendingUser.color || '#6366f1') + ';color:#fff;line-height:40px;text-align:center;font-weight:700;font-size:1.1rem;">' +
        esc(pendingUser.name.charAt(0).toUpperCase()) + '</span><div style="margin-top:6px;font-weight:600;">' + esc(pendingUser.name) + '</div>';
    }

    if (mode === 'setup') {
      title.textContent = 'Create a Password';
      desc.textContent = 'Welcome! Please set a password to secure your account.';
      confirm.style.display = '';
      confirm.value = '';
      reqs.style.display = '';
      btn.textContent = 'Set Password';
      input.placeholder = 'New password';
      input.autocomplete = 'new-password';
    } else {
      title.textContent = 'Enter Password';
      desc.textContent = '';
      confirm.style.display = 'none';
      reqs.style.display = 'none';
      btn.textContent = 'Login';
      input.placeholder = 'Password';
      input.autocomplete = 'current-password';
    }

    setTimeout(() => input.focus(), 100);
  }

  function closePasswordModal() {
    document.getElementById('passwordModal').style.display = 'none';
    pendingUser = null;
    tempSession = null;
    passwordMode = null;
  }

  function validatePassword(pw) {
    if (pw.length < 6) return 'Must be at least 6 characters';
    if (!/[A-Z]/.test(pw)) return 'Must contain an uppercase letter';
    if (!/[0-9]/.test(pw)) return 'Must contain a number';
    if (!/[^A-Za-z0-9]/.test(pw)) return 'Must contain a special character';
    return null;
  }

  async function submitPassword() {
    const pw = document.getElementById('passwordInput').value;
    const errEl = document.getElementById('passwordError');
    errEl.textContent = '';

    if (passwordMode === 'setup') {
      const confirmPw = document.getElementById('passwordConfirm').value;
      const valErr = validatePassword(pw);
      if (valErr) { errEl.textContent = valErr; return; }
      if (pw !== confirmPw) { errEl.textContent = 'Passwords do not match'; return; }

      try {
        const r = await fetch('/api/users/' + encodeURIComponent(pendingUser.id) + '/set-password', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({ password: pw, session: tempSession })
        });
        const d = await r.json();
        if (!r.ok) { errEl.textContent = d.error || 'Failed to set password'; return; }

        localStorage.setItem('dockbox-user-id', pendingUser.id);
        localStorage.setItem('dockbox-user-session', d.session);
        currentUser = pendingUser;
        closePasswordModal();
        enterDashboard();
      } catch (e) {
        errEl.textContent = 'Connection error';
      }
    } else {
      // Login mode
      if (!pw) { errEl.textContent = 'Please enter your password'; return; }

      try {
        const r = await fetch('/api/users/' + encodeURIComponent(pendingUser.id) + '/login', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({ password: pw })
        });
        const d = await r.json();
        if (!r.ok) { errEl.textContent = d.error || 'Invalid password'; return; }

        localStorage.setItem('dockbox-user-id', pendingUser.id);
        localStorage.setItem('dockbox-user-session', d.session);
        currentUser = pendingUser;
        closePasswordModal();
        enterDashboard();
      } catch (e) {
        errEl.textContent = 'Connection error';
      }
    }
  }

  // --- Sidebar container status ---
  let sidebarStatusInterval = null;

  async function refreshSidebarStatus() {
    const el = document.getElementById('sidebarStatus');
    if (!el) return;
    if (!currentUser || !currentSession) { el.innerHTML = ''; return; }
    let g = null;
    try {
      const r = await fetch('/api/status');
      if (!r.ok) return;
      const d = await r.json();
      g = (d.groups || []).find(x => x.jid === currentSession) || null;
    } catch { return; }
    const name = g ? g.name : (groupsMap[currentSession]?.name || currentSession);
    let cls, label;
    if (g && g.active && !g.idle) { cls = 'running'; label = 'Running'; }
    else if (g && g.active && g.idle) { cls = 'idle'; label = 'Idle'; }
    else { cls = 'stopped'; label = 'Stopped'; }
    el.innerHTML = '<button class="sidebar-status-item" data-tooltip="' + escAttr(name) + ': ' + escAttr(label) + '" '
      + 'onclick="UserDash.navigateTo(\'chat\')">'
      + '<span class="sidebar-status-dot ' + cls + '"></span>'
      + '</button>';
  }

  function startSidebarStatusPoll() {
    if (sidebarStatusInterval) clearInterval(sidebarStatusInterval);
    refreshSidebarStatus();
    sidebarStatusInterval = setInterval(refreshSidebarStatus, 10000);
  }

  function stopSidebarStatusPoll() {
    if (sidebarStatusInterval) { clearInterval(sidebarStatusInterval); sidebarStatusInterval = null; }
  }

  async function enterDashboard() {
    document.getElementById('userSelectScreen').classList.add('hidden');
    document.getElementById('app').classList.remove('hidden');

    // Topbar user display
    const topbar = document.getElementById('topbarUser');
    topbar.innerHTML = `
      <div class="user-avatar-sm" style="background:${escAttr(currentUser.color || '#10b981')}">${esc(getInitials(currentUser.name))}</div>
      <span class="topbar-username">${esc(currentUser.name)}</span>
    `;

    // Fetch assistant name and Ollama state
    try {
      const r = await fetch('/api/status');
      const d = await r.json();
      if (d.assistant) assistantName = d.assistant;
      if (d.localAssistant) localAssistantName = d.localAssistant;
      await refreshModelDropdowns();
    } catch {}

    // Fetch groups for JID→name mapping
    try {
      const r = await fetch('/api/groups');
      const d = await r.json();
      groupsMap = {};
      (d.groups || []).forEach(g => { groupsMap[g.jid] = g; });
    } catch {}

    // Populate session selects
    populateSessionSelects();

    // Start SSE
    connectSSE();
    startNotifListPolling();

    // Projects loaded on navigateTo
    startUnreadPolling();

    // Sidebar container status (per allowed session)
    startSidebarStatusPoll();

    // Restore thinking indicator if the current session's container is running
    syncTypingIndicatorForSession();

    // Navigate to saved or default view
    navigateTo(localStorage.getItem('dockbox-user-view') || 'home');

  }

  function switchUser() {
    // Logout session on server
    const session = localStorage.getItem('dockbox-user-session');
    const userId = localStorage.getItem('dockbox-user-id');
    if (session && userId) {
      fetch('/api/users/' + encodeURIComponent(userId) + '/logout', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ session })
      }).catch(() => {});
    }
    // Tear down
    if (chatInterval) { clearInterval(chatInterval); chatInterval = null; }
    if (sseSource) { sseSource.close(); sseSource = null; }
    // project polling removed
    stopUnreadPolling();
    stopSidebarStatusPoll();
    currentUser = null;
    currentSession = '';
    chatLastTimestamp = '';
    knownMsgIds.clear();
    notifCount = 0;
    updateNotifBadge();
    localStorage.removeItem('dockbox-user-id');
    localStorage.removeItem('dockbox-user-session');

    window.location.href = '/';
  }

  function sessionName(jid) {
    const g = groupsMap[jid];
    const name = g ? g.name : jid;
    if (currentUser && currentUser.home_group === jid) return name + ' (Home)';
    return name;
  }

  function populateSessionSelects() {
    const sessions = currentUser.allowed_sessions || [];
    const optionsHtml = sessions.map(s => `<option value="${escAttr(s)}">${esc(sessionName(s))}</option>`).join('');

    const chatSelect = document.getElementById('chatSessionSelect');
    chatSelect.innerHTML = optionsHtml || '<option value="">No sessions available</option>';
    // Default to home group if available, otherwise first session
    const homeGroup = currentUser.home_group;
    currentSession = (homeGroup && sessions.includes(homeGroup)) ? homeGroup : (sessions[0] || '');
    chatSelect.value = currentSession;
  }


  // --- Chat ---

  let initialChatLoad = false;
  async function loadChat() {
    chatLastTimestamp = '';
    knownMsgIds.clear();
    chatPolling = false; // Reset so pollChat won't skip
    initialChatLoad = true;

    document.getElementById('chatMessages').innerHTML = `
      <div class="chat-empty-state" id="chatEmptyState">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="width:48px;height:48px;opacity:0.4"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>
        <p class="empty-title">No messages yet</p>
        <p class="empty-desc">Start a conversation with your assistant.</p>
      </div>`;
    await pollChat();
    initialChatLoad = false;
    if (!chatInterval) chatInterval = setInterval(pollChat, 2000);
    // Scroll to bottom and focus input
    const chatEl = document.getElementById('chatMessages');
    chatEl.scrollTop = chatEl.scrollHeight;
    document.getElementById('chatInput').focus();
    // Show typing indicator if container is already running
    syncTypingIndicatorForSession();
  }

  async function pollChat() {
    if (currentView !== 'chat' || chatPolling || !currentSession) return;
    chatPolling = true;
    try {
      const r = await fetch('/api/messages?jid=' + encodeURIComponent(currentSession) + '&since=' + encodeURIComponent(chatLastTimestamp) + '&limit=100');
      const d = await r.json();
      if (d.messages && d.messages.length > 0) {
        const el = document.getElementById('chatMessages');
        const emptyState = document.getElementById('chatEmptyState');
        if (emptyState) emptyState.remove();
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        d.messages.filter(m => !knownMsgIds.has(m.id)).forEach(m => {
          knownMsgIds.add(m.id);
          if (m.is_bot_message && waitingForReply && !initialChatLoad) {
            hideTypingIndicator();
            document.querySelectorAll('.msg.msg-processing').forEach(el => el.classList.remove('msg-processing'));
          }
          if (m.is_bot_message && document.hidden) {
            showNotification({ type: 'chat_complete', message: (m.content || '').slice(0, 120) });
          }
          const isSent = !m.is_bot_message;
          const div = document.createElement('div');
          div.className = 'msg ' + (isSent ? 'sent' : 'received') + botModelClass(m) + (isSent && waitingForReply ? ' msg-processing' : '');
          const time = formatMsgTime(m.timestamp);
          const sender = m.is_bot_message ? (m.sender_name || '') : (m.sender_name || m.sender);
          const gFolder = groupsMap[currentSession]?.folder || '';
          let content = m.is_bot_message ? renderMarkdown(m.content) : esc(m.content);
          content = renderAttachments(content, gFolder);
          const speakBtn = m.is_bot_message ? `<button class="msg-speak-btn" onclick="UserDash.speakMessage(this)" data-text="${escAttr(m.content)}" title="Read aloud"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 010 14.14"/><path d="M15.54 8.46a5 5 0 010 7.07"/></svg></button>` : '';
          const nameColor = isSent ? '#fff' : senderColor(sender);
          const senderHtml = sender ? `<span style="color:${nameColor};font-weight:600">${esc(sender)}</span> &middot; ` : '';
          div.innerHTML = `<div class="msg-text">${content}</div><div class="msg-meta">${senderHtml}${time}${speakBtn}</div>`;
          el.appendChild(div);
        });
        chatLastTimestamp = d.messages[d.messages.length - 1].timestamp;
        if (atBottom) el.scrollTop = el.scrollHeight;
      }
    } catch (e) { console.error('pollChat error:', e); }
    chatPolling = false;
  }

  let waitingForReply = false;
  let statusPollInterval = null;

  // Thinking bar management
  const thinkingLines = [];
  const MAX_THINKING_LINES = 50;

  function addThinkingLine(text, type = 'text') {
    const bar = document.getElementById('thinkingBar');
    const content = document.getElementById('thinkingContent');
    if (!bar || !content) return;

    // Show the bar and add has-content class
    bar.classList.add('has-content');

    // Add new line
    const line = document.createElement('span');
    line.className = type === 'tool' ? 'tool-call' : type === 'error' ? 'error' : 'thinking-text';
    line.textContent = text;

    // Add separator if not first line
    if (thinkingLines.length > 0) {
      content.appendChild(document.createTextNode(' • '));
    }
    content.appendChild(line);
    thinkingLines.push({ text, type });

    // Remove old lines if exceeding max
    while (thinkingLines.length > MAX_THINKING_LINES) {
      thinkingLines.shift();
      // Rebuild content
      content.innerHTML = '';
      thinkingLines.forEach((item, i) => {
        if (i > 0) content.appendChild(document.createTextNode(' • '));
        const span = document.createElement('span');
        span.className = item.type === 'tool' ? 'tool-call' : item.type === 'error' ? 'error' : 'thinking-text';
        span.textContent = item.text;
        content.appendChild(span);
      });
    }

    // Auto-scroll to end
    bar.scrollLeft = bar.scrollWidth;
  }

  function clearThinkingBar() {
    const bar = document.getElementById('thinkingBar');
    const content = document.getElementById('thinkingContent');
    if (bar) {
      bar.style.display = 'none';
      bar.classList.remove('has-content');
    }
    if (content) content.innerHTML = '';
    thinkingLines.length = 0;
  }

  function showTypingIndicator() {
    let el = document.getElementById('typingIndicator');
    if (!el) {
      el = document.createElement('div');
      el.id = 'typingIndicator';
      el.className = 'typing-bar';
      const inputArea = document.querySelector('.chat-input-area');
      inputArea.parentNode.insertBefore(el, inputArea);
    }
    clearThinkingBar();
    el.innerHTML = '<div class="typing-dots"><span></span><span></span><span></span></div><div class="typing-status" id="typingStatusText">Queued</div><div id="thinkingBar" class="typing-thinking-scroll"><span id="thinkingContent" class="typing-thinking-content"></span></div><button class="typing-stop-btn" onclick="UserDash.stopProcessing()" title="Stop processing">End</button>';
    el.classList.remove('hidden');
    waitingForReply = true;
    startStatusPoll();
  }

  function startStatusPoll() {
    if (statusPollInterval) clearInterval(statusPollInterval);
    let sawActive = false;
    let lastLogIndex = 0; // track how far we've consumed the activity log
    statusPollInterval = setInterval(async () => {
      if (!waitingForReply) { clearInterval(statusPollInterval); statusPollInterval = null; return; }
      try {
        const r = await fetch('/api/groups', { headers: { 'X-User-Session': userSession() } });
        const d = await r.json();
        const g = (d.groups || []).find(g => g.jid === currentSession);
        const statusEl = document.getElementById('typingStatusText');
        if (!statusEl) return;
        if (g && g.active && !g.idle) {
          sawActive = true;
          const total = 1 + (g.parallelContainers || 0);
          const countLabel = total > 1 ? ` (${total} agents)` : '';
          // Drain all new entries from the activity log
          var log = g.activityLog || [];
          for (var i = lastLogIndex; i < log.length; i++) {
            var entry = log[i];
            var isTool = entry.tools && entry.tools.length > 0;
            addThinkingLine(entry.label || entry.phase, isTool ? 'tool' : 'text');
          }
          lastLogIndex = log.length;
          // Status text = latest entry or fallback
          if (g.activity && g.activity.label) {
            statusEl.textContent = g.activity.label + countLabel;
          } else if (g.activity && g.activity.phase === 'rate_limited') {
            statusEl.textContent = 'Waiting (rate limited)...' + countLabel;
          } else {
            statusEl.textContent = 'Thinking...' + countLabel;
          }
        } else if (g && g.active && g.idle && sawActive) {
          hideTypingIndicator();
          pollChat();
        } else if (!g || !g.active) {
          if (sawActive) {
            hideTypingIndicator();
            pollChat();
          } else {
            statusEl.textContent = 'Starting container...';
          }
        }
      } catch {}
    }, 1200);
  }

  function hideTypingIndicator() {
    const el = document.getElementById('typingIndicator');
    if (el) el.classList.add('hidden');
    waitingForReply = false;
    document.querySelectorAll('.msg.msg-processing').forEach(e => e.classList.remove('msg-processing'));
    if (statusPollInterval) { clearInterval(statusPollInterval); statusPollInterval = null; }
    // Clear thinking bar after a delay so user can see final state
    setTimeout(clearThinkingBar, 3000);
  }

  // Ensure the typing indicator reflects the current container state for
  // currentSession. Safe to call on tab switch, chat switch, or after refresh.
  async function syncTypingIndicatorForSession() {
    if (!currentSession) return;
    try {
      const r = await fetch('/api/groups', { headers: { 'X-User-Session': userSession() } });
      const d = await r.json();
      const g = (d.groups || []).find(g => g.jid === currentSession);
      if (g && g.active && !g.idle) {
        showTypingIndicator();
      } else if (waitingForReply) {
        // Keep the indicator visible if we're still waiting for a reply this session.
        const el = document.getElementById('typingIndicator');
        if (el) el.classList.remove('hidden');
        if (!statusPollInterval) startStatusPoll();
      }
    } catch {
      if (waitingForReply) {
        const el = document.getElementById('typingIndicator');
        if (el) el.classList.remove('hidden');
        if (!statusPollInterval) startStatusPoll();
      }
    }
  }

  async function stopProcessing() {
    if (!currentSession) return;
    try {
      await fetch('/api/chat/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jid: currentSession })
      });
    } catch {}
    hideTypingIndicator();
    toast('Processing stopped', 'info');
  }

  async function sendChat() {
    const input = document.getElementById('chatInput');
    const text = input.value.trim();
    if (!text || !currentSession) return;
    input.value = '';
    input.style.height = 'auto';

    const modelSelect = document.getElementById('modelSelect');
    const model = modelSelect ? modelSelect.value : '';

    try {
      const payload = { text, jid: currentSession, sender_name: currentUser?.name || 'User' };
      if (model) payload.model = model;
      await fetch('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      showTypingIndicator();
      await pollChat();
    } catch {
      toast('Failed to send message', 'error');
    }
  }

  // --- Voice ---

  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recognition = null;

  function showVoiceStatus(text) {
    const el = document.getElementById('voiceStatus');
    const textEl = document.getElementById('voiceStatusText');
    textEl.textContent = text || 'Listening...';
    el.classList.remove('hidden');
  }

  function hideVoiceStatus() {
    document.getElementById('voiceStatus').classList.add('hidden');
  }

  let voiceSilenceTimer = null;
  let voiceFinalText = '';
  let conversationMode = false;
  let conversationWaitingForBot = false;

  function startRecording() {
    if (isRecording || !currentSession) return;
    if (!SpeechRecognition) { toast('Speech recognition not supported in this browser', 'error'); return; }
    recognition = new SpeechRecognition();
    recognition.lang = 'en-US';
    recognition.interimResults = true;
    recognition.continuous = true;
    voiceFinalText = '';
    const input = document.getElementById('chatInput');
    input.value = '';
    showVoiceStatus('Listening...');
    recognition.onresult = (event) => {
      let interim = '';
      let final = '';
      for (let i = 0; i < event.results.length; i++) {
        if (event.results[i].isFinal) {
          final += event.results[i][0].transcript;
        } else {
          interim += event.results[i][0].transcript;
        }
      }
      voiceFinalText = final;
      const current = (final + interim).trim();
      input.value = current;
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 120) + 'px';
      showVoiceStatus(current ? current : 'Listening...');
      // Check for exit keywords in conversation mode
      if (conversationMode && current) {
        const lower = current.toLowerCase().trim();
        if (lower === 'stop' || lower === 'goodbye' || lower === 'bye' || lower === 'end conversation' || lower === 'stop listening') {
          clearTimeout(voiceSilenceTimer);
          recognition.stop();
          isRecording = false;
          document.getElementById('voiceBtn').classList.remove('recording');
          document.getElementById('chatInput').value = '';
          exitConversationMode();
          return;
        }
      }
      // Reset silence timer — user is still speaking
      clearTimeout(voiceSilenceTimer);
      voiceSilenceTimer = setTimeout(() => {
        // Silence detected — auto-send
        if (isRecording) stopRecording();
      }, 1800);
    };
    recognition.onerror = (e) => {
      console.error('Speech recognition error:', e.error);
      clearTimeout(voiceSilenceTimer);
      if (e.error !== 'aborted') toast('Voice error: ' + e.error, 'error');
      isRecording = false;
      document.getElementById('voiceBtn').classList.remove('recording');
      if (conversationMode && e.error === 'no-speech') {
        // In conversation mode, retry listening on no-speech
        showVoiceStatus('Listening...');
        setTimeout(() => { if (conversationMode) startRecording(); }, 500);
      } else {
        hideVoiceStatus();
        if (conversationMode && e.error !== 'aborted') exitConversationMode();
      }
    };
    recognition.onend = () => {
      clearTimeout(voiceSilenceTimer);
      // If still marked as recording, the browser stopped on its own (silence/timeout)
      // Auto-send whatever we have
      if (isRecording) {
        isRecording = false;
        document.getElementById('voiceBtn').classList.remove('recording');
        const input = document.getElementById('chatInput');
        const text = input.value.trim();
        if (text) {
          if (!conversationMode) hideVoiceStatus();
          document.getElementById('voiceBtn').classList.add('processing');
          sendVoiceText(text).then(() => {
            input.value = '';
            input.style.height = 'auto';
            document.getElementById('voiceBtn').classList.remove('processing');
          });
        } else if (!conversationMode) {
          hideVoiceStatus();
        } else {
          // In conversation mode but no text — listen again
          setTimeout(() => { if (conversationMode) startRecording(); }, 500);
        }
      }
    };
    recognition.start();
    isRecording = true;
    document.getElementById('voiceBtn').classList.add('recording');
  }

  function stopRecording() {
    if (!isRecording || !recognition) return;
    clearTimeout(voiceSilenceTimer);
    recognition.stop();
    isRecording = false;
    document.getElementById('voiceBtn').classList.remove('recording');
    // Send whatever was transcribed
    const input = document.getElementById('chatInput');
    const text = input.value.trim();
    if (text) {
      if (!conversationMode) hideVoiceStatus();
      document.getElementById('voiceBtn').classList.add('processing');
      sendVoiceText(text).then(() => {
        input.value = '';
        input.style.height = 'auto';
        document.getElementById('voiceBtn').classList.remove('processing');
      });
    } else {
      hideVoiceStatus();
    }
  }

  function toggleRecording() {
    if (conversationMode) {
      // Exit conversation mode
      exitConversationMode();
      return;
    }
    if (isRecording) {
      stopRecording();
    } else {
      startRecording();
    }
  }

  function enterConversationMode() {
    conversationMode = true;
    const btn = document.getElementById('voiceBtn');
    btn.classList.add('conversation-mode');
    btn.title = 'Tap to end conversation';
    showVoiceStatus('Conversation mode — listening...');
    toast('Conversation mode started', 'info', 2000);
    startRecording();
  }

  function exitConversationMode() {
    conversationMode = false;
    conversationWaitingForBot = false;
    speechSynthesis.cancel();
    const btn = document.getElementById('voiceBtn');
    btn.classList.remove('conversation-mode');
    btn.title = 'Tap to talk · Long press for conversation mode';
    if (isRecording) {
      clearTimeout(voiceSilenceTimer);
      recognition.stop();
      isRecording = false;
      btn.classList.remove('recording');
    }
    hideVoiceStatus();
    toast('Conversation ended', 'info', 2000);
  }

  async function sendVoiceText(text) {
    try {
      await fetch('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, jid: currentSession, sender_name: currentUser?.name || 'User' })
      });
      toast('Voice: ' + text.slice(0, 60), 'info', 2500);
      if (conversationMode) {
        conversationWaitingForBot = true;
        showVoiceStatus('Waiting for response...');
        // Poll until we get a bot reply
        await waitForBotReply();
        conversationWaitingForBot = false;
      } else {
        await pollChat();
      }
    } catch (e) {
      console.error('sendVoiceText error:', e);
      toast('Voice send failed', 'error');
      conversationWaitingForBot = false;
    }
  }

  async function waitForBotReply() {
    // Poll for new messages until we get a bot message
    const maxWait = 120000; // 2 min max
    const start = Date.now();
    while (Date.now() - start < maxWait) {
      if (!conversationMode) return; // user exited conversation mode
      try {
        const r = await fetch('/api/messages?jid=' + encodeURIComponent(currentSession) + '&since=' + encodeURIComponent(chatLastTimestamp) + '&limit=100');
        const d = await r.json();
        if (d.messages && d.messages.length > 0) {
          const newMsgs = d.messages.filter(m => !knownMsgIds.has(m.id));
          const botMsg = newMsgs.find(m => m.is_bot_message);
          // Render all new messages into the chat
          const el = document.getElementById('chatMessages');
          const emptyState = document.getElementById('chatEmptyState');
          if (emptyState) emptyState.remove();
          newMsgs.forEach(m => {
            knownMsgIds.add(m.id);
            if (m.is_bot_message && waitingForReply) hideTypingIndicator();
            const isSent = !m.is_bot_message;
            const div = document.createElement('div');
            div.className = 'msg ' + (isSent ? 'sent' : 'received') + botModelClass(m);
            const time = new Date(m.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            const sender = m.is_bot_message ? (m.sender_name || '') : (m.sender_name || m.sender);
            const gFolder = groupsMap[currentSession]?.folder || '';
            let content = m.is_bot_message ? renderMarkdown(m.content) : esc(m.content);
            content = renderAttachments(content, gFolder);
            const speakBtn = m.is_bot_message ? `<button class="msg-speak-btn" onclick="UserDash.speakMessage(this)" data-text="${escAttr(m.content)}" title="Read aloud"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 010 14.14"/><path d="M15.54 8.46a5 5 0 010 7.07"/></svg></button>` : '';
            const nameColor = isSent ? '#fff' : senderColor(sender);
            const senderHtml = sender ? `<span style="color:${nameColor};font-weight:600">${esc(sender)}</span> &middot; ` : '';
            div.innerHTML = `<div class="msg-text">${content}</div><div class="msg-meta">${senderHtml}${time}${speakBtn}</div>`;
            el.appendChild(div);
          });
          chatLastTimestamp = d.messages[d.messages.length - 1].timestamp;
          el.scrollTop = el.scrollHeight;

          if (botMsg) {
            // Auto-speak the bot reply and re-listen when done
            conversationSpeak(botMsg.content);
            return;
          }
        }
      } catch (e) { console.error('waitForBotReply poll error:', e); }
      await new Promise(r => setTimeout(r, 1500));
    }
    // Timed out waiting
    if (conversationMode) {
      showVoiceStatus('No response — tap mic to continue');
    }
  }

  function conversationSpeak(text) {
    if (!('speechSynthesis' in window) || !conversationMode) {
      // Can't speak — just re-listen
      if (conversationMode) startRecording();
      return;
    }
    speechSynthesis.cancel();
    const clean = text.replace(/```[\s\S]*?```/g, ' code block ')
      .replace(/`[^`]+`/g, match => match.slice(1, -1))
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/^#{1,3}\s/gm, '')
      .replace(/^- /gm, '');
    const utterance = new SpeechSynthesisUtterance(clean);
    utterance.rate = 1.0;
    showVoiceStatus('Speaking...');
    utterance.onend = () => {
      if (conversationMode) {
        // Short pause then listen again
        setTimeout(() => {
          if (conversationMode) startRecording();
        }, 600);
      }
    };
    utterance.onerror = () => {
      if (conversationMode) {
        setTimeout(() => {
          if (conversationMode) startRecording();
        }, 600);
      }
    };
    speechSynthesis.speak(utterance);
  }

  function speakText(text, btn) {
    if (!('speechSynthesis' in window)) return;
    // Stop any current speech
    speechSynthesis.cancel();
    // Strip markdown for cleaner speech
    const clean = text.replace(/```[\s\S]*?```/g, ' code block ')
      .replace(/`[^`]+`/g, match => match.slice(1, -1))
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/^#{1,3}\s/gm, '')
      .replace(/^- /gm, '');
    const utterance = new SpeechSynthesisUtterance(clean);
    utterance.rate = 1.0;
    if (btn) {
      btn.classList.add('speaking');
      utterance.onend = () => btn.classList.remove('speaking');
      utterance.onerror = () => btn.classList.remove('speaking');
    }
    speechSynthesis.speak(utterance);
  }

  function switchChatSession(jid) {
    currentSession = jid;
    hideTypingIndicator();
    markSessionRead(jid);
    loadChat();
    syncTypingIndicatorForSession();
    refreshSidebarStatus();
  }

  // --- Files ---

  let fileSelection = new Set();  // selected file/dir names (relative to current dir)
  let fileClipboard = null;       // { mode: 'cut'|'copy', paths: ['full/path', ...] }

  async function loadFiles(p) {
    if (p !== undefined) filePath = p;
    fileSelection.clear();
    updateFileToolbar();

    // At root, show session folders (auto-enter if only one)
    if (filePath === '.') {
      const sessions = currentUser ? (currentUser.allowed_sessions || []) : [];
      if (sessions.length === 1) {
        const g = groupsMap[sessions[0]];
        filePath = g ? g.folder : sessions[0];
        renderBreadcrumbs();
      } else {
        renderBreadcrumbs();
        const el = document.getElementById('fileList');
        if (sessions.length === 0) {
          el.innerHTML = '<div class="empty-state"><p class="empty-title">No sessions available</p></div>';
          return;
        }
        el.className = 'file-list';
        el.innerHTML = sessions.map(s => {
          const g = groupsMap[s];
          const folder = g ? g.folder : s;
          const displayName = g ? g.name : s;
          return `<div class="file-row is-dir" onclick="UserDash.loadFiles('${escAttr(folder)}')">`
            + '<div class="file-icon folder"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:18px;height:18px"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg></div>'
            + `<div class="file-info"><div class="file-name">${esc(displayName)}</div></div></div>`;
        }).join('');
        return;
      }
    }

    try {
      const r = await fetch(fileUrl('/api/files?path=' + encodeURIComponent(filePath)));
      const d = await r.json();
      renderBreadcrumbs();
      renderFileList(d.entries || []);
    } catch {
      document.getElementById('fileList').innerHTML = '<div class="empty-state"><p class="empty-title">Unable to load files</p></div>';
    }
  }

  function renderBreadcrumbs() {
    const el = document.getElementById('breadcrumbs');
    const parts = filePath === '.' ? [] : filePath.split('/').filter(Boolean);
    let html = `<span class="breadcrumb-item" onclick="UserDash.loadFiles('.')">Sessions</span>`;
    let acc = '';
    parts.forEach((p, i) => {
      acc += (acc ? '/' : '') + p;
      html += `<span class="breadcrumb-sep">/</span>`;
      if (i === parts.length - 1) {
        html += `<span class="breadcrumb-current">${esc(p)}</span>`;
      } else {
        const navPath = acc;
        html += `<span class="breadcrumb-item" onclick="UserDash.loadFiles('${escAttr(navPath)}')">${esc(p)}</span>`;
      }
    });
    el.innerHTML = html;
  }

  function getFileIconInfo(name, type) {
    if (type === 'dir') return { cls: 'folder', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:18px;height:18px"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>' };
    var ext = (name.split('.').pop() || '').toLowerCase();
    if (ext === 'pdf') return { cls: 'pdf', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:18px;height:18px"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>' };
    if (['doc','docx','txt','md','rtf'].includes(ext)) return { cls: 'doc', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:18px;height:18px"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="10" y1="9" x2="8" y2="9"/></svg>' };
    if (['csv','xls','xlsx','numbers','ods'].includes(ext)) return { cls: 'sheet', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:18px;height:18px"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="3" x2="9" y2="21"/></svg>' };
    if (['png','jpg','jpeg','gif','webp','svg','ico','bmp','tiff'].includes(ext)) return { cls: 'img', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:18px;height:18px"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>' };
    if (['js','ts','jsx','tsx','py','html','css','json','sh','go','rs','java','cpp','c','rb','php'].includes(ext)) return { cls: 'code', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:18px;height:18px"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>' };
    if (['zip','tar','gz','rar','7z','bz2'].includes(ext)) return { cls: 'zip', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:18px;height:18px"><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/></svg>' };
    if (['mp3','wav','flac','aac','ogg','m4a'].includes(ext)) return { cls: 'audio', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:18px;height:18px"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>' };
    if (['mp4','mov','avi','mkv','webm'].includes(ext)) return { cls: 'video', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:18px;height:18px"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>' };
    return { cls: 'file', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:18px;height:18px"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>' };
  }

  function fmtFileSize(bytes) {
    if (!bytes || bytes === 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024*1024) return (bytes/1024).toFixed(1) + ' KB';
    return (bytes/(1024*1024)).toFixed(1) + ' MB';
  }

  function renderFileList(entries) {
    const el = document.getElementById('fileList');
    el.className = 'file-list';
    if (!entries || entries.length === 0) {
      el.innerHTML = '<div class="empty-state"><p class="empty-title">This folder is empty</p></div>';
      return;
    }
    const sorted = entries.slice().sort((a, b) => {
      if ((a.type === 'dir') !== (b.type === 'dir')) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    el.innerHTML = sorted.map(e => {
      const isDir = e.type === 'dir';
      const childPath = filePath === '.' ? e.name : filePath + '/' + e.name;
      const icon = getFileIconInfo(e.name, e.type);
      const size = isDir ? '' : fmtFileSize(e.size);
      const date = e.mtime ? new Date(e.mtime).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
      const meta = [size, date].filter(Boolean).join(' · ');
      const onclick = isDir
        ? `UserDash.loadFiles('${escAttr(childPath)}')`
        : `UserDash.previewFile('${escAttr(childPath)}')`;
      return `<div class="file-row${isDir ? ' is-dir' : ''}" data-name="${escAttr(e.name)}" data-path="${escAttr(childPath)}" data-isdir="${isDir}" onclick="${onclick}">`
        + `<div class="file-icon ${icon.cls}">${icon.svg}</div>`
        + `<div class="file-info"><div class="file-name">${esc(e.name)}${e.scrubbed ? ' <span class="badge-scrubbed">scrubbed</span>' : ''}</div>`
        + (meta ? `<div class="file-meta">${meta}</div>` : '')
        + `</div>`
        + `<div class="file-actions-row">`
        + (isDir ? '' : `<button class="btn btn-ghost btn-sm" onclick="event.stopPropagation(); UserDash.downloadFile('${escAttr(childPath)}')">Download</button>`)
        + `<button class="btn btn-ghost btn-sm" onclick="event.stopPropagation(); UserDash.renameFile('${escAttr(childPath)}')">Rename</button>`
        + `<button class="btn btn-danger btn-sm" onclick="event.stopPropagation(); UserDash.deleteFile('${escAttr(childPath)}')">Delete</button>`
        + `</div></div>`;
    }).join('');
  }

  function toggleFileSelect(name) {
    if (fileSelection.has(name)) fileSelection.delete(name);
    else fileSelection.add(name);
    updateFileSelectionUI();
  }

  function updateFileSelectionUI() {
    document.querySelectorAll('#fileList .file-row').forEach(row => {
      const name = row.dataset.name;
      const cb = row.querySelector('.file-checkbox');
      if (fileSelection.has(name)) {
        row.classList.add('selected');
        if (cb) cb.checked = true;
      } else {
        row.classList.remove('selected');
        if (cb) cb.checked = false;
      }
    });
    document.querySelectorAll('#fileList .file-row').forEach(tile => {
      const name = tile.dataset.name;
      if (name) tile.classList.toggle('selected', fileSelection.has(name));
    });
    // Update select all button label
    const tiles = document.querySelectorAll('#fileList .file-row[data-name]');
    const selAllBtn = document.getElementById('btnSelectAll');
    if (selAllBtn) selAllBtn.textContent = (fileSelection.size > 0 && fileSelection.size === tiles.length) ? 'Deselect All' : 'Select All';
    updateFileToolbar();
  }

  function updateFileToolbar() {
    const hasSelection = fileSelection.size > 0;
    const hasClipboard = fileClipboard !== null;
    const notAtRoot = filePath !== '.';
    document.getElementById('btnFileCut').disabled = !hasSelection || !notAtRoot;
    document.getElementById('btnFileCopy').disabled = !hasSelection || !notAtRoot;
    document.getElementById('btnFilePaste').disabled = !hasClipboard || !notAtRoot;
    document.getElementById('btnFileDownload').disabled = !hasSelection || !notAtRoot;
    document.getElementById('btnFileDelete').disabled = !hasSelection || !notAtRoot;
    document.getElementById('btnFileRename').disabled = fileSelection.size !== 1 || !notAtRoot;
    const scrubBtn = document.getElementById('btnScrubSelected');
    if (scrubBtn) {
      if (hasSelection && notAtRoot) {
        scrubBtn.classList.remove('hidden');
        scrubBtn.textContent = 'Scrub ' + fileSelection.size + ' file' + (fileSelection.size > 1 ? 's' : '');
      } else {
        scrubBtn.classList.add('hidden');
      }
    }
  }

  function fileCut() {
    if (fileSelection.size === 0 || filePath === '.') return;
    fileClipboard = { mode: 'cut', paths: [...fileSelection].map(n => filePath + '/' + n) };
    toast('Cut ' + fileSelection.size + ' item(s)', 'info');
    updateFileToolbar();
  }

  function fileCopy() {
    if (fileSelection.size === 0 || filePath === '.') return;
    fileClipboard = { mode: 'copy', paths: [...fileSelection].map(n => filePath + '/' + n) };
    toast('Copied ' + fileSelection.size + ' item(s)', 'info');
    updateFileToolbar();
  }

  async function filePaste() {
    if (!fileClipboard || filePath === '.') return;
    const destDir = filePath;
    try {
      for (const srcPath of fileClipboard.paths) {
        const name = srcPath.split('/').pop();
        const destPath = destDir + '/' + name;
        if (fileClipboard.mode === 'cut') {
          await fetch(fileUrl('/api/files/rename'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: srcPath, to: destPath })
          });
        } else {
          await fetch(fileUrl('/api/files/copy'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: srcPath, to: destPath })
          });
        }
      }
      toast('Pasted ' + fileClipboard.paths.length + ' item(s)', 'success');
      if (fileClipboard.mode === 'cut') fileClipboard = null;
      loadFiles();
    } catch {
      toast('Paste failed', 'error');
    }
  }

  async function fileDelete() {
    if (fileSelection.size === 0 || filePath === '.') return;
    const count = fileSelection.size;
    if (!confirm('Delete ' + count + ' item(s)?')) return;
    try {
      for (const name of fileSelection) {
        const delPath = filePath + '/' + name;
        await fetch(fileUrl('/api/files?path=' + encodeURIComponent(delPath) + '&recursive=true'), { method: 'DELETE' });
      }
      toast('Deleted ' + count + ' item(s)', 'success');
      fileSelection.clear();
      loadFiles();
    } catch {
      toast('Delete failed', 'error');
    }
  }

  async function fileNewFolder() {
    if (filePath === '.') { toast('Navigate into a session folder first', 'warning'); return; }
    const name = prompt('Folder name:');
    if (!name || !name.trim()) return;
    const cleanName = name.trim().replace(/[/\\]/g, '');
    if (!cleanName) { toast('Invalid folder name', 'warning'); return; }
    try {
      await fetch(fileUrl('/api/files/mkdir'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath + '/' + cleanName })
      });
      toast('Folder created', 'success');
      loadFiles();
    } catch {
      toast('Failed to create folder', 'error');
    }
  }

  function fileSelectAll() {
    if (filePath === '.') return;
    const tiles = document.querySelectorAll('#fileList .file-row[data-name]');
    if (fileSelection.size === tiles.length && tiles.length > 0) {
      // Toggle off — deselect all
      fileSelection.clear();
    } else {
      tiles.forEach(t => fileSelection.add(t.dataset.name));
    }
    updateFileSelectionUI();
  }

  async function fileRename() {
    if (fileSelection.size !== 1 || filePath === '.') return;
    const oldName = [...fileSelection][0];
    const newName = prompt('Rename to:', oldName);
    if (!newName || !newName.trim() || newName.trim() === oldName) return;
    const cleanName = newName.trim().replace(/[/\\]/g, '');
    try {
      await fetch(fileUrl('/api/files/rename'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: filePath + '/' + oldName, to: filePath + '/' + cleanName })
      });
      toast('Renamed', 'success');
      fileSelection.clear();
      loadFiles();
    } catch {
      toast('Rename failed', 'error');
    }
  }

  let previewFilePath = '';

  async function previewFile(filePath_) {
    try {
      const r = await fetch(fileUrl('/api/files/read?path=' + encodeURIComponent(filePath_)));
      const d = await r.json();
      const filename = filePath_.split('/').pop();
      previewFilePath = filePath_;
      document.getElementById('previewTitle').textContent = filename;
      const body = document.getElementById('previewBody');
      if (d.format === 'html' || filename.endsWith('.html') || filename.endsWith('.docx')) {
        body.style.whiteSpace = 'normal';
        // Sanitize HTML to prevent XSS
        const _tmp = document.createElement('div');
        _tmp.innerHTML = d.content || '';
        _tmp.querySelectorAll('script,iframe,object,embed,style,svg,math,link[rel="import"],base,form').forEach(el => el.remove());
        _tmp.querySelectorAll('*').forEach(el => {
          for (const attr of [...el.attributes]) {
            const name = attr.name.toLowerCase();
            const val = attr.value.trim().toLowerCase();
            if (name.startsWith('on') || val.startsWith('javascript:') || val.startsWith('data:text/html') || val.startsWith('vbscript:'))
              el.removeAttribute(attr.name);
          }
        });
        body.innerHTML = _tmp.innerHTML;
      } else if (filename.endsWith('.md')) {
        body.style.whiteSpace = 'normal';
        body.innerHTML = renderMarkdown(d.content || '');
      } else {
        body.style.whiteSpace = 'pre-wrap';
        body.textContent = d.content || '';
      }

      document.getElementById('previewModal').classList.remove('hidden');
    } catch {
      toast('Unable to load file', 'error');
    }
  }

  function closePreview() {
    document.getElementById('previewModal').classList.add('hidden');
    document.getElementById('fileVersions').classList.add('hidden');
    previewFilePath = '';
  }

  async function showFileHistory() {
    if (!previewFilePath) return;
    const panel = document.getElementById('fileVersions');
    panel.innerHTML = 'Loading...';
    panel.classList.remove('hidden');
    try {
      const r = await fetch(fileUrl('/api/files/history?path=' + encodeURIComponent(previewFilePath)));
      const d = await r.json();
      if (!d.versions || d.versions.length === 0) {
        panel.innerHTML = '<div class="dim" style="padding:8px 0">No version history available</div>';
        return;
      }
      panel.innerHTML = d.versions.map(v =>
        `<div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0;border-bottom:1px solid var(--border)">
          <div>
            <span class="dim" style="font-size:12px">${new Date(v.date).toLocaleString()}</span>
            <span style="font-size:13px;margin-left:8px">${esc(v.message)}</span>
          </div>
          <div style="display:flex;gap:4px">
            <button class="btn btn-ghost btn-sm" onclick="UserDash.viewVersion('${escAttr(v.hash)}')">View</button>
            <button class="btn btn-ghost btn-sm" onclick="UserDash.revertVersion('${escAttr(v.hash)}')">Restore</button>
          </div>
        </div>`
      ).join('');
    } catch {
      panel.innerHTML = '<div class="dim">Failed to load history</div>';
    }
  }

  async function viewVersion(hash) {
    if (!previewFilePath) return;
    try {
      const r = await fetch(fileUrl('/api/files/version?path=' + encodeURIComponent(previewFilePath) + '&hash=' + encodeURIComponent(hash)));
      const d = await r.json();
      const body = document.getElementById('previewBody');
      if (previewFilePath.endsWith('.md')) {
        body.innerHTML = renderMarkdown(d.content || '');
      } else {
        body.textContent = d.content || '';
      }
    } catch {
      toast('Failed to load version', 'error');
    }
  }

  async function revertVersion(hash) {
    if (!previewFilePath) return;
    if (!confirm('Restore this version? Current content will be replaced.')) return;
    try {
      const r = await fetch(fileUrl('/api/files/revert'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: previewFilePath, hash })
      });
      if (r.ok) {
        toast('File restored', 'success');
        previewFile(previewFilePath);
      } else {
        toast('Restore failed', 'error');
      }
    } catch {
      toast('Restore failed', 'error');
    }
  }

  function downloadFile() {
    if (fileSelection.size === 0 || filePath === '.') return;
    for (const name of fileSelection) {
      const p = filePath + '/' + name;
      window.open(fileUrl('/api/files/download?path=' + encodeURIComponent(p)));
    }
  }

  // --- Drag & Drop ---

  function initDragDrop() {
    const filesView = document.getElementById('view-files');
    const overlay = document.getElementById('dropOverlay');
    let dragCounter = 0;

    filesView.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragCounter++;
      if (filePath !== '.') overlay.classList.remove('hidden');
    });

    filesView.addEventListener('dragleave', (e) => {
      e.preventDefault();
      dragCounter--;
      if (dragCounter <= 0) { dragCounter = 0; overlay.classList.add('hidden'); }
    });

    filesView.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });

    filesView.addEventListener('drop', async (e) => {
      e.preventDefault();
      dragCounter = 0;
      overlay.classList.add('hidden');
      if (filePath === '.') {
        toast('Navigate into a session folder first', 'warning');
        return;
      }
      const files = e.dataTransfer.files;
      if (!files || files.length === 0) return;
      let uploaded = 0;
      for (const file of files) {
        try {
          await uploadWithProgress(fileUrl('/api/files/upload?path=' + encodeURIComponent(filePath)), file);
          uploaded++;
        } catch {
          // error already shown by uploadWithProgress
        }
      }
      if (uploaded > 0) {
        loadFiles();
        const scrubCheck = document.getElementById('scrubOnUpload');
        if (scrubCheck && scrubCheck.checked) {
          fileSelection = new Set(Array.from(files).map(f => f.name));
          scrubSelected();
        }
      }
    });
  }

  // --- Scrub ---

  function scrubSelected() {
    const paths = Array.from(fileSelection).map(n => filePath + '/' + n);
    if (paths.length === 0) return;
    openModal('scrubModal');
    const progress = document.getElementById('scrubProgress');
    progress.innerHTML = paths.map((p, i) =>
      '<div class="scrub-step active" id="scrub-step-' + i + '">' + esc(p.split('/').pop()) + ' \u2014 scrubbing...</div>'
    ).join('');
    fetch(fileUrl('/api/vault/scrub'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths })
    }).then(r => { if (!r.ok) throw new Error(r.status); return r.json(); }).then(d => {
      (d.results || []).forEach((r, i) => {
        const el = document.getElementById('scrub-step-' + i);
        if (!el) return;
        if (r.error) {
          el.className = 'scrub-step';
          el.textContent = paths[i].split('/').pop() + ' \u2014 ' + r.error;
        } else {
          el.className = 'scrub-step done';
          var label = paths[i].split('/').pop() + ' \u2014 done';
          if (r.ollamaUsed) label += ' (AI enhanced)';
          else if (r.warnings && r.warnings.some(function(w) { return w.includes('Ollama'); })) label += ' (regex only)';
          el.textContent = label;
        }
      });
      var anyOllamaFail = (d.results || []).some(function(r) { return r.warnings && r.warnings.some(function(w) { return w.includes('Ollama') && w.includes('failed'); }); });
      progress.innerHTML += '<div style="margin-top:16px"><button class="btn btn-accent btn-sm" onclick="UserDash.closeScrubModal()">Done</button></div>';
      fileSelection.clear();
      updateFileSelectionUI();
      toast(anyOllamaFail ? 'Scrubbed (Ollama unavailable, regex + name detection only)' : 'Scrubbing complete', anyOllamaFail ? 'warning' : 'success');
    }).catch(() => {
      progress.innerHTML = '<div style="color:var(--color-error)">Scrub failed</div><div style="margin-top:16px"><button class="btn btn-ghost btn-sm" onclick="UserDash.closeScrubModal()">Close</button></div>';
      toast('Scrubbing failed', 'error');
    });
  }

  function scrubAll() {
    fetch(fileUrl('/api/files?path=' + encodeURIComponent(filePath)))
      .then(r => r.json())
      .then(d => {
        const files = (d.entries || []).filter(e => e.type === 'file');
        if (files.length === 0) { toast('No files to scrub', 'info'); return; }
        fileSelection = new Set(files.map(f => f.name));
        scrubSelected();
      });
  }

  function closeScrubModal() {
    closeModal('scrubModal');
  }

  // --- Quick Tasks ---

  async function openQuickTask() {
    const modal = document.getElementById('quickTaskModal');
    if (!modal) return;
    // Populate assignee dropdown
    const sel = document.getElementById('qtAssignee');
    sel.innerHTML = '<option value="">— select person —</option>';
    try {
      const r = await fetch('/api/users');
      const d = await r.json();
      (d.users || []).forEach(u => {
        const opt = document.createElement('option');
        opt.value = u.id;
        opt.textContent = u.name + (u.id === currentUser?.id ? ' (me)' : '');
        if (u.id === currentUser?.id) opt.selected = true;
        sel.appendChild(opt);
      });
    } catch {}
    document.getElementById('qtTitle').value = '';
    document.getElementById('qtPriority').value = 'medium';
    document.getElementById('qtDueDate').value = '';
    document.getElementById('qtNotes').value = '';
    document.getElementById('quickTaskModalTitle').textContent = 'Quick Task';
    document.getElementById('btnSaveQuickTask').onclick = saveQuickTask;
    modal.classList.remove('hidden');
    setTimeout(() => document.getElementById('qtTitle').focus(), 50);
  }

  async function saveQuickTask() {
    const title = document.getElementById('qtTitle').value.trim();
    if (!title) { document.getElementById('qtTitle').focus(); return; }
    const assigned_to = document.getElementById('qtAssignee').value || currentUser?.id;
    const priority = document.getElementById('qtPriority').value;
    const due_date = document.getElementById('qtDueDate').value || null;
    const description = document.getElementById('qtNotes').value.trim() || '';
    const btn = document.getElementById('btnSaveQuickTask');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/work-tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() },
        body: JSON.stringify({ title, description, priority, assigned_to, due_date }),
      });
      closeModal('quickTaskModal');
      loadHome();
    } catch (e) {
      btn.disabled = false;
      btn.textContent = 'Assign Task';
    }
  }

  async function updateQuickTaskStatus(taskId, newStatus) {
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/work-tasks/' + encodeURIComponent(taskId), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() },
        body: JSON.stringify({ status: newStatus }),
      });
      loadHome();
    } catch {}
  }

  // --- Projects ---

  let projectsCache = [];
  let currentProjectId = null;
  let currentProjectData = null;
  let currentProjectGroupFilter = '';
  let projectGroupsCache = [];

  async function loadProjectGroups() {
    try {
      const r = await fetch('/api/groups', { headers: { 'X-User-Session': userSession() } });
      const d = await r.json();
      const sessions = currentUser ? (currentUser.allowed_sessions || []) : [];
      projectGroupsCache = (d.groups || d || []).filter(function(g) { return sessions.includes(g.jid); });
      const sel = document.getElementById('projectGroupFilter');
      if (sel) {
        sel.innerHTML = '<option value="">All Groups</option>' + projectGroupsCache.map(function(g) {
          return '<option value="' + escAttr(g.jid) + '">' + esc(g.name || g.jid) + '</option>';
        }).join('');
        sel.value = currentProjectGroupFilter;
      }
    } catch(e) { console.error('loadProjectGroups:', e); }
  }

  async function loadProjects() {
    if (!currentUser) return;
    await loadProjectGroups();
    try {
      const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects', { headers: { 'x-user-session': userSession() } });
      const d = await r.json();
      projectsCache = d.projects || [];
      renderProjectList();
    } catch (e) {
      console.error('loadProjects error:', e);
      document.getElementById('projectList').innerHTML = '<div class="empty-state"><p class="empty-title">Unable to load projects</p></div>';
    }
  }

  function getGroupName(jid) {
    var g = projectGroupsCache.find(function(g) { return g.jid === jid; });
    return g ? (g.name || g.jid) : jid;
  }

  function renderProjectList() {
    const el = document.getElementById('projectList');
    const filtered = currentProjectGroupFilter
      ? projectsCache.filter(function(p) { return p.group_jid === currentProjectGroupFilter; })
      : projectsCache;
    if (!filtered.length) {
      el.innerHTML = '<div class="empty-state"><p class="empty-title">No projects yet</p><p class="empty-desc">Create a project to track your work.</p></div>';
      return;
    }
    // Group by group_jid when showing all groups
    const groups = {};
    filtered.forEach(function(p) {
      var k = p.group_jid || 'unknown';
      if (!groups[k]) groups[k] = [];
      groups[k].push(p);
    });
    var html = '';
    var groupKeys = Object.keys(groups);
    var showHeaders = !currentProjectGroupFilter && groupKeys.length > 1;
    groupKeys.forEach(function(gk) {
      if (showHeaders) html += '<div class="project-group-header">' + esc(getGroupName(gk)) + '</div>';
      html += groups[gk].map(function(p) {
        var statusClass = p.status === 'On Track' ? 'on-track' : p.status === 'At Risk' ? 'at-risk' : p.status === 'Blocked' ? 'blocked' : 'default';
        var ringColor = statusClass === 'on-track' ? '#10b981' : statusClass === 'at-risk' ? '#f59e0b' : statusClass === 'blocked' ? '#ef4444' : '#6366f1';
        var dueStr = p.due_date ? new Date(p.due_date + 'T00:00:00').toLocaleDateString() : '';
        var isOverdue = p.due_date && p.due_date < new Date().toISOString().split('T')[0] && p.status !== 'Completed';
        // Collect unique team members from tasks
        var team = [];
        var seenNames = {};
        (p.tasks || []).forEach(function(t) {
          if (t.assigned_to_name && !seenNames[t.assigned_to_name]) {
            seenNames[t.assigned_to_name] = true;
            team.push({ name: t.assigned_to_name, color: t.assigned_to_color || '#666' });
          }
        });
        return '<div class="project-card" onclick="UserDash.openProject(\'' + escAttr(p.id) + '\')">'
          + '<div class="project-card-top">'
          + '<div class="project-card-name">' + esc(p.name) + '</div>'
          + (p.project_code ? '<span class="project-code-badge">' + esc(p.project_code) + '</span>' : '')
          + (!currentProjectGroupFilter ? '<span class="project-group-badge">' + esc(getGroupName(p.group_jid)) + '</span>' : '')
          + '<span class="project-status-badge status-' + statusClass + '">' + esc(p.status) + '</span>'
          + '</div>'
          + (p.description ? '<div class="project-card-desc">' + esc(p.description).substring(0, 120) + '</div>' : '')
          + '<div class="project-card-ring">'
          + svgRing(p.progress || 0, 48, ringColor)
          + '<div class="project-card-ring-info">'
          + (dueStr ? '<span class="project-card-due' + (isOverdue ? ' overdue' : '') + '">' + (isOverdue ? 'Overdue: ' : 'Due: ') + esc(dueStr) + '</span>' : '')
          + (team.length ? '<div class="project-card-avatars">' + renderAvatarGroup(team, 5) + '</div>' : '')
          + '</div>'
          + '</div>'
          + '</div>';
      }).join('');
    });
    el.innerHTML = html;
  }

  async function openProject(projectId) {
    currentProjectId = projectId;
    try {
      const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(projectId), { headers: { 'x-user-session': userSession() } });
      currentProjectData = await r.json();
      renderProjectDetail();
    } catch (e) {
      toast('Failed to load project', 'error');
    }
  }

  function renderProjectDetail() {
    const p = currentProjectData;
    if (!p) return;
    document.getElementById('projectListView').classList.add('hidden');
    document.getElementById('projectDetailView').classList.remove('hidden');
    document.getElementById('projectDetailName').textContent = p.name;
    const statusClass = p.status === 'On Track' ? 'on-track' : p.status === 'At Risk' ? 'at-risk' : p.status === 'Blocked' ? 'blocked' : 'default';
    document.getElementById('projectDetailStatus').textContent = p.status;
    document.getElementById('projectDetailStatus').className = 'project-status-badge status-' + statusClass;
    const codeEl = document.getElementById('projectDetailCode');
    codeEl.textContent = p.project_code || '';
    codeEl.style.display = p.project_code ? '' : 'none';
    document.getElementById('projectProgressFill').style.width = (p.progress || 0) + '%';
    document.getElementById('projectProgressText').textContent = (p.progress || 0) + '%';
    // Render overview
    renderProjectOverview();
    renderProjectWorkTasks();
    renderDeliverables();
    renderPriorities();
    renderFinancials();
    renderBlockers();
    renderTimesheet();
    // Activate first tab
    switchProjectTab('overview');
  }

  function switchProjectTab(tab) {
    document.querySelectorAll('.project-tab').forEach(t => t.classList.toggle('active', t.dataset.ptab === tab));
    document.querySelectorAll('.project-tab-content').forEach(c => c.classList.toggle('active', c.id === 'ptab-' + tab));
  }

  function renderProjectOverview() {
    const p = currentProjectData;
    const f = p.financials || {};
    const dels = p.deliverables || [];
    const done = dels.filter(d => d.done).length;
    const tasks = p.tasks || [];
    const tasksDone = tasks.filter(t => t.status === 'done').length;
    const blockers = p.blockers || [];
    const ts = p.timesheet_summary || { total_hours: 0 };
    const dueStr = p.due_date ? new Date(p.due_date + 'T00:00:00').toLocaleDateString() : 'Not set';
    var statusClass = p.status === 'On Track' ? 'on-track' : p.status === 'At Risk' ? 'at-risk' : p.status === 'Blocked' ? 'blocked' : 'default';
    var ringColor = statusClass === 'on-track' ? '#10b981' : statusClass === 'at-risk' ? '#f59e0b' : statusClass === 'blocked' ? '#ef4444' : '#6366f1';
    // Team members
    var team = [];
    var seenNames = {};
    tasks.forEach(function(t) {
      if (t.assigned_to_name && !seenNames[t.assigned_to_name]) {
        seenNames[t.assigned_to_name] = true;
        team.push({ name: t.assigned_to_name, color: t.assigned_to_color || '#666' });
      }
    });
    var budgetPct = f.budget > 0 ? Math.round((f.spent || 0) / f.budget * 100) : 0;
    document.getElementById('projectOverview').innerHTML =
      '<div class="overview-card" style="grid-column:span 2;display:flex;align-items:center;gap:20px">'
      + svgRing(p.progress || 0, 72, ringColor)
      + '<div><div class="overview-label" style="margin-bottom:4px">Overall Progress</div>'
      + '<div style="font-size:.85rem;color:var(--text-secondary)">' + tasksDone + '/' + tasks.length + ' tasks &middot; ' + done + '/' + dels.length + ' deliverables</div>'
      + (team.length ? '<div style="margin-top:6px">' + renderAvatarGroup(team, 6) + '</div>' : '')
      + '</div></div>'
      + '<div class="overview-card"><div class="overview-label">Description</div><div class="overview-value">' + esc(p.description || 'No description') + '</div></div>'
      + '<div class="overview-card"><div class="overview-label">Due Date</div><div class="overview-value">' + esc(dueStr) + '</div></div>'
      + '<div class="overview-card"><div class="overview-label">Blockers</div><div class="overview-value" style="' + (blockers.length ? 'color:var(--danger,#ef4444)' : '') + '">' + blockers.length + ' active</div></div>'
      + '<div class="overview-card"><div class="overview-label">Budget</div><div class="overview-value" style="display:flex;align-items:center;gap:8px">$' + (f.budget || 0).toLocaleString() + (f.budget > 0 ? ' ' + svgRing(budgetPct, 32, budgetPct > 90 ? '#ef4444' : '#3b82f6') : '') + '</div></div>'
      + '<div class="overview-card"><div class="overview-label">Spent</div><div class="overview-value">$' + (f.spent || 0).toLocaleString() + '</div></div>'
      + '<div class="overview-card"><div class="overview-label">Revenue</div><div class="overview-value">$' + (f.revenue || 0).toLocaleString() + '</div></div>'
      + '<div class="overview-card"><div class="overview-label">Time Logged</div><div class="overview-value">' + (ts.total_hours || 0) + 'h</div></div>';
  }

  function renderProjectWorkTasks() {
    var tasks = currentProjectData.tasks || [];
    var el = document.getElementById('projectWorkTasksList');
    if (!el) return;
    if (!tasks.length) {
      el.innerHTML = '<div class="empty-state"><p class="empty-desc">No tasks yet</p></div>';
      return;
    }
    var cols = { todo: [], in_progress: [], done: [] };
    tasks.forEach(function(t) { (cols[t.status] || cols.todo).push(t); });
    function taskCard(t) {
      var prioClass = t.priority === 'urgent' ? 'urgent' : t.priority === 'high' ? 'high' : t.priority === 'low' ? 'low' : 'medium';
      var dueStr = t.due_date ? new Date(t.due_date + 'T00:00:00').toLocaleDateString() : '';
      var overdue = t.due_date && t.status !== 'done' && t.due_date < new Date().toISOString().split('T')[0];
      var avatarHtml = t.assigned_to_name
        ? '<div class="avatar-pip" style="background:' + (t.assigned_to_color || '#666') + ';width:22px;height:22px;font-size:.6rem;margin:0" title="' + escAttr(t.assigned_to_name) + '">' + esc(t.assigned_to_name.charAt(0).toUpperCase()) + '</div>'
        : '';
      return '<div class="wt-card" draggable="true" data-taskid="' + escAttr(t.id) + '" data-status="' + escAttr(t.status) + '">'
        + '<div class="wt-card-top">'
        + '<span class="wt-card-title">' + esc(t.title) + '</span>'
        + '<span class="wt-prio-badge prio-' + prioClass + '">' + esc(t.priority) + '</span>'
        + '</div>'
        + (t.description ? '<div class="wt-card-desc">' + esc(t.description).substring(0, 80) + '</div>' : '')
        + '<div class="wt-card-meta">'
        + avatarHtml
        + (t.assigned_to_name ? '<span style="font-size:.72rem;color:var(--text-secondary)">' + esc(t.assigned_to_name) + '</span>' : '')
        + (dueStr ? '<span class="wt-due' + (overdue ? ' overdue' : '') + '" style="margin-left:auto;' + (overdue ? 'color:var(--danger,#ef4444);font-weight:600' : '') + '">' + esc(dueStr) + '</span>' : '')
        + '</div>'
        + '<div class="wt-card-actions">'
        + '<button class="btn btn-danger btn-sm" onclick="UserDash.deleteProjectWorkTask(\'' + escAttr(t.id) + '\')" style="padding:2px 6px;font-size:.7rem">&times;</button>'
        + '</div></div>';
    }
    var colLabels = { todo: 'To Do', in_progress: 'In Progress', done: 'Done' };
    var colColors = { todo: '#94a3b8', in_progress: '#f59e0b', done: '#10b981' };
    var html = '<div class="wt-kanban">';
    ['todo', 'in_progress', 'done'].forEach(function(status) {
      html += '<div class="wt-kanban-col" data-col-status="' + status + '">'
        + '<div class="wt-kanban-header"><span style="color:' + colColors[status] + '">' + colLabels[status] + '</span> <span class="wt-kanban-count">' + cols[status].length + '</span></div>'
        + '<div class="wt-kanban-col-body">' + cols[status].map(taskCard).join('') + '</div>'
        + '</div>';
    });
    html += '</div>';
    el.innerHTML = html;
    initKanbanDragDrop(el);
  }

  function initKanbanDragDrop(container) {
    var draggedCard = null;
    var draggedId = null;
    container.addEventListener('dragstart', function(e) {
      var card = e.target.closest('.wt-card[draggable]');
      if (!card) return;
      draggedCard = card;
      draggedId = card.getAttribute('data-taskid');
      card.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', draggedId);
    });
    container.addEventListener('dragend', function(e) {
      if (draggedCard) draggedCard.classList.remove('dragging');
      draggedCard = null;
      draggedId = null;
      container.querySelectorAll('.wt-kanban-col').forEach(function(c) { c.classList.remove('drag-over'); });
    });
    container.querySelectorAll('.wt-kanban-col').forEach(function(col) {
      var body = col.querySelector('.wt-kanban-col-body') || col;
      body.addEventListener('dragover', function(e) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        col.classList.add('drag-over');
      });
      body.addEventListener('dragleave', function(e) {
        if (!col.contains(e.relatedTarget)) col.classList.remove('drag-over');
      });
      body.addEventListener('drop', function(e) {
        e.preventDefault();
        col.classList.remove('drag-over');
        var taskId = e.dataTransfer.getData('text/plain');
        var newStatus = col.getAttribute('data-col-status');
        if (!taskId || !newStatus) return;
        // Optimistic move: append card to this column
        if (draggedCard) {
          draggedCard.classList.remove('dragging');
          body.appendChild(draggedCard);
        }
        // Update counts
        container.querySelectorAll('.wt-kanban-col').forEach(function(c) {
          var cnt = c.querySelector('.wt-kanban-col-body');
          var badge = c.querySelector('.wt-kanban-count');
          if (cnt && badge) badge.textContent = cnt.querySelectorAll('.wt-card').length;
        });
        // Persist via API
        changeWorkTaskStatus(taskId, newStatus);
      });
    });
  }

  async function addProjectWorkTask() {
    if (!currentProjectId) return;
    var title = prompt('Task title:');
    if (!title) return;
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() },
        body: JSON.stringify({ title: title, created_by: currentUser.id })
      });
      toast('Task added', 'success');
      openProject(currentProjectId);
    } catch { toast('Failed to add task', 'error'); }
  }

  async function changeWorkTaskStatus(taskId, status) {
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/tasks/' + encodeURIComponent(taskId), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() },
        body: JSON.stringify({ status: status })
      });
      // Update local data and re-render just the kanban — no full page reload
      var tasks = currentProjectData.tasks || [];
      var t = tasks.find(function(x) { return x.id === taskId; });
      if (t) t.status = status;
      renderProjectWorkTasks();
      // Update progress bar: done=1pt, in_progress=0.5pt (matches server logic)
      var dels = currentProjectData.deliverables || [];
      var totalItems = tasks.length + dels.length;
      if (totalItems) {
        var delPoints = dels.filter(function(d) { return d.done; }).length;
        var taskPoints = tasks.reduce(function(sum, x) {
          if (x.status === 'done') return sum + 1;
          if (x.status === 'in_progress') return sum + 0.5;
          return sum;
        }, 0);
        var pct = Math.round((delPoints + taskPoints) / totalItems * 100);
        currentProjectData.progress = pct;
        var fill = document.getElementById('projectProgressFill');
        var txt = document.getElementById('projectProgressText');
        if (fill) fill.style.width = pct + '%';
        if (txt) txt.textContent = pct + '%';
      }
    } catch { toast('Failed to update task', 'error'); }
  }

  async function deleteProjectWorkTask(taskId) {
    if (!confirm('Delete this task?')) return;
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/tasks/' + encodeURIComponent(taskId), {
        method: 'DELETE',
        headers: { 'x-user-session': userSession() }
      });
      toast('Task deleted', 'info');
      openProject(currentProjectId);
    } catch { toast('Failed to delete task', 'error'); }
  }

  function renderDeliverables() {
    const dels = currentProjectData.deliverables || [];
    const el = document.getElementById('deliverablesList');
    if (!dels.length) { el.innerHTML = '<div class="empty-state"><p class="empty-desc">No deliverables yet</p></div>'; return; }
    el.innerHTML = dels.map(d => {
      const dueStr = d.due_date ? new Date(d.due_date + 'T00:00:00').toLocaleDateString() : '';
      return '<div class="deliverable-item' + (d.done ? ' done' : '') + '">'
        + '<button class="deliverable-check" onclick="UserDash.toggleDeliverable(\'' + escAttr(d.id) + '\')">' + (d.done ? '&#9745;' : '&#9744;') + '</button>'
        + '<span class="deliverable-name" onclick="UserDash.editDeliverable(\'' + escAttr(d.id) + '\',\'' + escAttr(d.name) + '\',\'' + escAttr(d.due_date || '') + '\')" style="cursor:pointer" title="Click to edit">' + esc(d.name) + '</span>'
        + (dueStr ? '<span class="deliverable-due">' + esc(dueStr) + '</span>' : '')
        + '<button class="btn btn-ghost btn-sm" onclick="event.stopPropagation();UserDash.editDeliverable(\'' + escAttr(d.id) + '\',\'' + escAttr(d.name) + '\',\'' + escAttr(d.due_date || '') + '\')" style="padding:2px 6px;font-size:0.75rem;margin-left:auto" title="Edit">&#9998;</button>'
        + '<button class="btn btn-danger btn-sm" onclick="event.stopPropagation();UserDash.deleteDeliverable(\'' + escAttr(d.id) + '\')" style="padding:2px 6px;font-size:0.75rem;">&times;</button>'
        + '</div>';
    }).join('');
  }

  function renderPriorities() {
    const pris = currentProjectData.priorities || [];
    const el = document.getElementById('prioritiesList');
    if (!pris.length) { el.innerHTML = '<div class="empty-state"><p class="empty-desc">No priorities yet</p></div>'; return; }
    el.innerHTML = pris.map(p =>
      '<div class="priority-item">'
      + '<span class="priority-rank">#' + p.rank + '</span>'
      + '<span class="priority-text">' + esc(p.item) + '</span>'
      + '<span class="priority-impact impact-' + escAttr(p.impact) + '">' + esc(p.impact) + '</span>'
      + '<button class="btn btn-danger btn-sm" onclick="UserDash.deletePriority(\'' + escAttr(p.id) + '\')" style="padding:2px 6px;font-size:0.75rem;">&times;</button>'
      + '</div>'
    ).join('');
  }

  function renderFinancials() {
    const f = currentProjectData.financials || {};
    const budgetPct = f.budget ? Math.round((f.spent || 0) / f.budget * 100) : 0;
    const remaining = (f.budget || 0) - (f.spent || 0);
    document.getElementById('financialsContent').innerHTML =
      '<div class="financials-grid">'
      + '<div class="financial-card"><div class="financial-label">Budget</div><div class="financial-value">$' + (f.budget || 0).toLocaleString() + '</div></div>'
      + '<div class="financial-card"><div class="financial-label">Spent</div><div class="financial-value">$' + (f.spent || 0).toLocaleString() + '<span class="financial-pct">' + budgetPct + '%</span></div>'
      + '<div class="financial-bar"><div class="financial-bar-fill' + (budgetPct > 90 ? ' danger' : budgetPct > 70 ? ' warning' : '') + '" style="width:' + Math.min(budgetPct, 100) + '%"></div></div></div>'
      + '<div class="financial-card"><div class="financial-label">Remaining</div><div class="financial-value' + (remaining < 0 ? ' danger-text' : '') + '">$' + remaining.toLocaleString() + '</div></div>'
      + '<div class="financial-card"><div class="financial-label">Revenue</div><div class="financial-value">$' + (f.revenue || 0).toLocaleString() + '</div></div>'
      + '</div>'
      + (f.notes ? '<div class="financial-notes">' + esc(f.notes) + '</div>' : '')
      + '<button class="btn btn-ghost btn-sm" onclick="UserDash.editFinancials()" style="margin-top:12px">Edit Financials</button>';
  }

  function renderBlockers() {
    const blockers = currentProjectData.blockers || [];
    const el = document.getElementById('blockersList');
    if (!blockers.length) { el.innerHTML = '<div class="empty-state"><p class="empty-desc">No blockers</p></div>'; return; }
    el.innerHTML = blockers.map(b =>
      '<div class="blocker-item severity-' + escAttr(b.severity) + '">'
      + '<span class="blocker-severity">' + esc(b.severity) + '</span>'
      + '<span class="blocker-text">' + esc(b.blocker) + '</span>'
      + '<button class="btn btn-danger btn-sm" onclick="UserDash.deleteBlocker(\'' + escAttr(b.id) + '\')" style="margin-left:auto;padding:2px 6px;font-size:0.75rem;">&times;</button>'
      + '</div>'
    ).join('');
  }

  function renderTimesheet() {
    const summary = currentProjectData.timesheet_summary || { total_hours: 0, by_user: [] };
    const summaryEl = document.getElementById('timesheetSummary');
    summaryEl.innerHTML = '<div class="timesheet-header-row">'
      + '<div class="timesheet-total">Total: <strong>' + summary.total_hours + 'h</strong></div>'
      + '<button class="btn btn-ghost btn-sm" onclick="UserDash.startTimerForProject(\'' + escAttr(currentProjectId) + '\')" style="display:flex;align-items:center;gap:4px">'
      + '<svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>Start Timer</button>'
      + '</div>'
      + (summary.by_user.length ? '<div class="timesheet-by-user">' + summary.by_user.map(u =>
        '<span class="timesheet-user-chip">' + esc(u.user_name || 'Unknown') + ': ' + u.hours + 'h</span>'
      ).join('') + '</div>' : '')
      + '<div id="timesheetActiveTimers"></div>';
    // Load active timers for this project
    loadProjectTimers();
    // Load entries lazily
    loadTimesheetEntries();
  }

  async function loadProjectTimers() {
    const el = document.getElementById('timesheetActiveTimers');
    if (!el || !currentProjectId) return;
    try {
      const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/timers', { headers: { 'x-user-session': userSession() } });
      const d = await r.json();
      const timers = d.timers || [];
      if (timers.length === 0) { el.innerHTML = ''; return; }
      el.innerHTML = '<div class="active-timers-section">'
        + timers.map(function(t) {
          const elapsed = (Date.now() - new Date(t.started_at).getTime()) / 1000;
          const h = Math.floor(elapsed / 3600);
          const m = Math.floor((elapsed % 3600) / 60);
          return '<div class="active-timer-card">'
            + '<div class="active-timer-pulse"></div>'
            + '<div class="active-timer-info">'
            + '<span class="active-timer-desc">' + esc(t.description || 'Timer running') + '</span>'
            + '<span class="active-timer-elapsed">' + (h > 0 ? h + 'h ' : '') + m + 'm</span>'
            + '</div>'
            + '<button class="btn btn-accent btn-sm" onclick="UserDash.stopTimerFromSidebar(\'' + escAttr(t.id) + '\',\'' + escAttr(currentProjectId) + '\')" style="padding:4px 10px;font-size:.78rem">Stop &amp; Log</button>'
            + '</div>';
        }).join('') + '</div>';
    } catch {}
  }

  async function loadTimesheetEntries() {
    try {
      const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/timesheet', { headers: { 'x-user-session': userSession() } });
      const d = await r.json();
      const entries = d.entries || [];
      const el = document.getElementById('timesheetEntries');
      if (!entries.length) { el.innerHTML = '<div class="empty-state"><p class="empty-desc">No time entries yet</p></div>'; return; }
      el.innerHTML = '<table class="timesheet-table"><thead><tr><th>Date</th><th>Hours</th><th>Description</th><th>By</th><th></th></tr></thead><tbody>'
        + entries.map(e =>
          '<tr><td>' + esc(e.date) + '</td><td>' + e.hours + 'h</td><td>' + esc(e.description || '') + '</td><td>' + esc(e.user_name || '') + '</td>'
          + '<td style="white-space:nowrap"><button class="btn btn-ghost btn-sm" onclick="UserDash.editTimeEntry(\'' + escAttr(e.id) + '\',' + e.hours + ',\'' + escAttr(e.date) + '\',\'' + escAttr(e.description || '') + '\')" style="padding:2px 6px;font-size:0.72rem">Edit</button>'
          + '<button class="btn btn-danger btn-sm" onclick="UserDash.deleteTimeEntry(\'' + escAttr(e.id) + '\')" style="padding:2px 6px;font-size:0.72rem">&times;</button></td></tr>'
        ).join('')
        + '</tbody></table>';
    } catch { /* ignore */ }
  }

  function backToProjectList() {
    currentProjectId = null;
    currentProjectData = null;
    document.getElementById('projectDetailView').classList.add('hidden');
    document.getElementById('projectListView').classList.remove('hidden');
  }

  async function openProjectModal(projectId) {
    document.getElementById('projectEditId').value = projectId || '';
    document.getElementById('projectName').value = '';
    document.getElementById('projectDescription').value = '';
    document.getElementById('projectCode').value = '';
    document.getElementById('projectStatus').value = 'On Track';
    document.getElementById('projectDueDate').value = '';
    // Populate group selector
    var gSel = document.getElementById('projectGroupJid');
    if (gSel) {
      gSel.innerHTML = projectGroupsCache.map(function(g) {
        return '<option value="' + escAttr(g.jid) + '">' + esc(g.name || g.jid) + '</option>';
      }).join('');
    }
    if (projectId) {
      document.getElementById('projectModalTitle').textContent = 'Edit Project';
      const p = currentProjectData || projectsCache.find(p => p.id === projectId);
      if (p) {
        document.getElementById('projectName').value = p.name || '';
        document.getElementById('projectDescription').value = p.description || '';
        document.getElementById('projectCode').value = p.project_code || '';
        document.getElementById('projectStatus').value = p.status || 'On Track';
        document.getElementById('projectDueDate').value = p.due_date || '';
        if (gSel) gSel.value = p.group_jid || '';
      }
      // Hide group selector when editing (can't change group)
      if (gSel) gSel.parentElement.style.display = 'none';
    } else {
      document.getElementById('projectModalTitle').textContent = 'New Project';
      if (gSel) {
        gSel.parentElement.style.display = '';
        // Default to current filter group
        if (currentProjectGroupFilter) gSel.value = currentProjectGroupFilter;
      }
    }
    document.getElementById('projectModal').classList.remove('hidden');
    setTimeout(() => document.getElementById('projectName').focus(), 100);
  }

  async function saveProject() {
    const editId = document.getElementById('projectEditId').value;
    const name = document.getElementById('projectName').value.trim();
    if (!name) { toast('Name is required', 'warning'); return; }
    const body = {
      name,
      description: document.getElementById('projectDescription').value.trim(),
      project_code: document.getElementById('projectCode').value.trim(),
      status: document.getElementById('projectStatus').value,
      due_date: document.getElementById('projectDueDate').value || null,
    };
    if (!editId) {
      var gSel = document.getElementById('projectGroupJid');
      body.group_jid = gSel ? gSel.value : '';
      if (!body.group_jid) { toast('Please select a group', 'warning'); return; }
    }
    try {
      const uid = encodeURIComponent(currentUser.id);
      if (editId) {
        await fetch('/api/users/' + uid + '/projects/' + encodeURIComponent(editId), { method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() }, body: JSON.stringify(body) });
        toast('Project updated', 'success');
        openProject(editId);
      } else {
        await fetch('/api/users/' + uid + '/projects', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() }, body: JSON.stringify(body) });
        toast('Project created', 'success');
      }
      document.getElementById('projectModal').classList.add('hidden');
      loadProjects();
    } catch { toast('Failed to save project', 'error'); }
  }

  async function doDeleteProject() {
    if (!currentProjectId || !confirm('Delete this project? This cannot be undone.')) return;
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId), { method: 'DELETE', headers: { 'x-user-session': userSession() } });
      toast('Project deleted', 'info');
      backToProjectList();
      loadProjects();
    } catch { toast('Failed to delete', 'error'); }
  }

  async function doCompleteProject() {
    if (!currentProjectId || !confirm('Mark this project as completed?')) return;
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/complete', { method: 'POST', headers: { 'x-user-session': userSession() } });
      toast('Project completed', 'success');
      backToProjectList();
      loadProjects();
    } catch { toast('Failed to complete', 'error'); }
  }

  async function doArchiveProject() {
    if (!currentProjectId) return;
    try {
      // Archive = delete from active (the backend handles it)
      const p = currentProjectData;
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId), { method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() }, body: '{}' });
      // Use the archive endpoint via direct field
      const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId), { method: 'DELETE', headers: { 'x-user-session': userSession() } });
      toast('Project archived', 'info');
      backToProjectList();
      loadProjects();
    } catch { toast('Failed to archive', 'error'); }
  }

  async function showProjectArchive() {
    const el = document.getElementById('projectArchiveList');
    el.classList.toggle('hidden');
    if (!el.classList.contains('hidden')) {
      try {
        const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/archive', { headers: { 'x-user-session': userSession() } });
        const d = await r.json();
        const archived = d.projects || [];
        if (!archived.length) { el.innerHTML = '<div class="empty-state"><p class="empty-desc">No archived projects</p></div>'; return; }
        el.innerHTML = '<h3 style="margin:16px 0 8px;font-size:0.9rem;color:var(--text-secondary)">Archived Projects</h3>'
          + archived.map(p =>
            '<div class="project-card archived">'
            + '<div class="project-card-top"><span class="project-card-name">' + esc(p.name) + '</span>'
            + '<button class="btn btn-accent btn-sm" onclick="event.stopPropagation();UserDash.restoreProject(\'' + escAttr(p.id) + '\')">Restore</button></div>'
            + '<div class="project-card-meta">' + (p.completed_at ? 'Completed ' + new Date(p.completed_at).toLocaleDateString() : p.archived_at ? 'Archived ' + new Date(p.archived_at).toLocaleDateString() : '') + '</div>'
            + '</div>'
          ).join('');
      } catch { el.innerHTML = '<div class="empty-state"><p>Failed to load archive</p></div>'; }
    }
  }

  async function restoreProjectById(projectId) {
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(projectId) + '/restore', { method: 'POST', headers: { 'x-user-session': userSession() } });
      toast('Project restored', 'success');
      showProjectArchive();
      loadProjects();
    } catch { toast('Failed to restore', 'error'); }
  }

  // Project sub-item actions
  async function doToggleDeliverable(id) {
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/deliverables/' + encodeURIComponent(id) + '/toggle', { method: 'PUT', headers: { 'x-user-session': userSession() } });
      openProject(currentProjectId);
    } catch { toast('Failed to update', 'error'); }
  }

  function doEditDeliverable(id, currentName, currentDue) {
    const body = document.getElementById('projectItemModalBody');
    const title = document.getElementById('projectItemModalTitle');
    const saveBtn = document.getElementById('btnSaveProjectItem');
    title.textContent = 'Edit Deliverable';
    body.innerHTML = '<div class="wt-field"><label class="wt-field-label">Name</label><input type="text" class="wt-field-input" id="itemName" value="' + escAttr(currentName) + '"></div>'
      + '<div class="wt-field"><label class="wt-field-label">Due Date</label><input type="date" class="wt-field-input" id="itemDueDate" value="' + escAttr(currentDue) + '"></div>';
    saveBtn.onclick = async function() {
      const name = document.getElementById('itemName').value.trim();
      if (!name) { toast('Name required', 'warning'); return; }
      try {
        await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/deliverables/' + encodeURIComponent(id), {
          method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() },
          body: JSON.stringify({ name, due_date: document.getElementById('itemDueDate').value || null })
        });
        document.getElementById('projectItemModal').classList.add('hidden');
        openProject(currentProjectId);
      } catch { toast('Failed to update', 'error'); }
    };
    document.getElementById('projectItemModal').classList.remove('hidden');
    setTimeout(function() { document.getElementById('itemName').focus(); }, 50);
  }

  async function doDeleteDeliverable(id) {
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/deliverables/' + encodeURIComponent(id), { method: 'DELETE', headers: { 'x-user-session': userSession() } });
      openProject(currentProjectId);
    } catch { toast('Failed to delete', 'error'); }
  }

  async function doDeleteBlocker(id) {
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/blockers/' + encodeURIComponent(id), { method: 'DELETE', headers: { 'x-user-session': userSession() } });
      openProject(currentProjectId);
    } catch { toast('Failed to delete', 'error'); }
  }

  async function doDeletePriority(id) {
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/priorities/' + encodeURIComponent(id), { method: 'DELETE', headers: { 'x-user-session': userSession() } });
      openProject(currentProjectId);
    } catch { toast('Failed to delete', 'error'); }
  }

  async function doDeleteTimeEntry(id) {
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/timesheet/' + encodeURIComponent(id), { method: 'DELETE', headers: { 'x-user-session': userSession() } });
      openProject(currentProjectId);
    } catch { toast('Failed to delete', 'error'); }
  }

  function editTimeEntry(id, hours, date, description) {
    openProjectItemModal('edit_time');
    // Populate after modal renders
    setTimeout(function() {
      const dateEl = document.getElementById('itemDate');
      const hoursEl = document.getElementById('itemHours');
      const descEl = document.getElementById('itemDesc');
      if (dateEl) dateEl.value = date;
      if (hoursEl) hoursEl.value = hours;
      if (descEl) descEl.value = description;
      document.getElementById('btnSaveProjectItem').onclick = async function() {
        const newHours = parseFloat(document.getElementById('itemHours').value);
        if (!newHours || newHours <= 0) { toast('Hours required', 'warning'); return; }
        await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/timesheet/' + encodeURIComponent(id), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() },
          body: JSON.stringify({ date: document.getElementById('itemDate').value, hours: newHours, description: document.getElementById('itemDesc').value.trim() })
        });
        document.getElementById('projectItemModal').classList.add('hidden');
        toast('Time entry updated', 'success');
        openProject(currentProjectId);
      };
    }, 50);
  }

  function openProjectItemModal(type) {
    const body = document.getElementById('projectItemModalBody');
    const title = document.getElementById('projectItemModalTitle');
    const saveBtn = document.getElementById('btnSaveProjectItem');
    if (type === 'deliverable') {
      title.textContent = 'Add Deliverable';
      body.innerHTML = '<div class="wt-field"><label class="wt-field-label">Name</label><input type="text" class="wt-field-input" id="itemName" placeholder="Deliverable name..."></div>'
        + '<div class="wt-field"><label class="wt-field-label">Due Date</label><input type="date" class="wt-field-input" id="itemDueDate"></div>';
      saveBtn.onclick = async function() {
        const name = document.getElementById('itemName').value.trim();
        if (!name) return;
        await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/deliverables', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() }, body: JSON.stringify({ name, due_date: document.getElementById('itemDueDate').value || null }) });
        document.getElementById('projectItemModal').classList.add('hidden');
        openProject(currentProjectId);
      };
    } else if (type === 'blocker') {
      title.textContent = 'Add Blocker';
      body.innerHTML = '<div class="wt-field"><label class="wt-field-label">Blocker</label><input type="text" class="wt-field-input" id="itemName" placeholder="What is blocking progress?"></div>'
        + '<div class="wt-field"><label class="wt-field-label">Severity</label><select class="wt-field-input" id="itemSeverity"><option value="medium">Medium</option><option value="high">High</option><option value="critical">Critical</option></select></div>';
      saveBtn.onclick = async function() {
        const blocker = document.getElementById('itemName').value.trim();
        if (!blocker) return;
        await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/blockers', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() }, body: JSON.stringify({ blocker, severity: document.getElementById('itemSeverity').value }) });
        document.getElementById('projectItemModal').classList.add('hidden');
        openProject(currentProjectId);
      };
    } else if (type === 'priority') {
      title.textContent = 'Add Priority';
      body.innerHTML = '<div class="wt-field"><label class="wt-field-label">Priority</label><input type="text" class="wt-field-input" id="itemName" placeholder="Priority item..."></div>'
        + '<div class="wt-field"><label class="wt-field-label">Impact</label><select class="wt-field-input" id="itemImpact"><option value="medium">Medium</option><option value="high">High</option><option value="low">Low</option></select></div>';
      saveBtn.onclick = async function() {
        const item = document.getElementById('itemName').value.trim();
        if (!item) return;
        await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/priorities', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() }, body: JSON.stringify({ item, impact: document.getElementById('itemImpact').value }) });
        document.getElementById('projectItemModal').classList.add('hidden');
        openProject(currentProjectId);
      };
    } else if (type === 'time') {
      title.textContent = 'Log Time';
      const today = new Date().toISOString().split('T')[0];
      body.innerHTML = '<div class="wt-field"><label class="wt-field-label">Date</label><input type="date" class="wt-field-input" id="itemDate" value="' + today + '"></div>'
        + '<div class="wt-field"><label class="wt-field-label">Hours</label><input type="number" class="wt-field-input" id="itemHours" step="0.25" min="0.25" placeholder="1.5"></div>'
        + '<div class="wt-field"><label class="wt-field-label">Description</label><input type="text" class="wt-field-input" id="itemDesc" placeholder="What did you work on?"></div>';
      saveBtn.onclick = async function() {
        const hours = parseFloat(document.getElementById('itemHours').value);
        if (!hours || hours <= 0) { toast('Hours required', 'warning'); return; }
        await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/timesheet', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() }, body: JSON.stringify({ date: document.getElementById('itemDate').value, hours, description: document.getElementById('itemDesc').value.trim() }) });
        document.getElementById('projectItemModal').classList.add('hidden');
        openProject(currentProjectId);
      };
    } else if (type === 'edit_time') {
      title.textContent = 'Edit Time Entry';
      const today = new Date().toISOString().split('T')[0];
      body.innerHTML = '<div class="wt-field"><label class="wt-field-label">Date</label><input type="date" class="wt-field-input" id="itemDate" value="' + today + '"></div>'
        + '<div class="wt-field"><label class="wt-field-label">Hours</label><input type="number" class="wt-field-input" id="itemHours" step="0.25" min="0.25"></div>'
        + '<div class="wt-field"><label class="wt-field-label">Description</label><input type="text" class="wt-field-input" id="itemDesc"></div>';
      // Save handler is set by editTimeEntry after modal opens
    } else if (type === 'financials') {
      title.textContent = 'Edit Financials';
      const f = currentProjectData.financials || {};
      body.innerHTML = '<div class="wt-field"><label class="wt-field-label">Budget</label><input type="number" class="wt-field-input" id="itemBudget" value="' + (f.budget || 0) + '"></div>'
        + '<div class="wt-field"><label class="wt-field-label">Spent</label><input type="number" class="wt-field-input" id="itemSpent" value="' + (f.spent || 0) + '"></div>'
        + '<div class="wt-field"><label class="wt-field-label">Revenue</label><input type="number" class="wt-field-input" id="itemRevenue" value="' + (f.revenue || 0) + '"></div>'
        + '<div class="wt-field"><label class="wt-field-label">Notes</label><textarea class="wt-field-input wt-textarea" id="itemNotes">' + esc(f.notes || '') + '</textarea></div>';
      saveBtn.onclick = async function() {
        await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/projects/' + encodeURIComponent(currentProjectId) + '/financials', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-user-session': userSession() }, body: JSON.stringify({ budget: parseFloat(document.getElementById('itemBudget').value) || 0, spent: parseFloat(document.getElementById('itemSpent').value) || 0, revenue: parseFloat(document.getElementById('itemRevenue').value) || 0, notes: document.getElementById('itemNotes').value.trim() }) });
        document.getElementById('projectItemModal').classList.add('hidden');
        openProject(currentProjectId);
      };
    }
    document.getElementById('projectItemModal').classList.remove('hidden');
    setTimeout(() => { const inp = document.getElementById('itemName') || document.getElementById('itemBudget') || document.getElementById('itemDate'); if (inp) inp.focus(); }, 100);
  }

  // pushTaskNotification removed — projects use inline notifications

  // --- Unread message tracking ---
  let unreadPollInterval = null;

  function startUnreadPolling() {
    if (unreadPollInterval) return;
    pollUnreads();
    unreadPollInterval = setInterval(pollUnreads, 5000);
  }

  function stopUnreadPolling() {
    if (unreadPollInterval) { clearInterval(unreadPollInterval); unreadPollInterval = null; }
  }

  async function pollUnreads() {
    if (!currentUser) return;
    const sessions = currentUser.allowed_sessions || [];
    const now = new Date().toISOString();
    // Initialize any session we've never seen to "now" so we don't count old messages
    let changed = false;
    for (const jid of sessions) {
      if (!lastSeenTimestamps[jid]) {
        lastSeenTimestamps[jid] = now;
        changed = true;
      }
    }
    if (changed) localStorage.setItem('dockbox-last-seen', JSON.stringify(lastSeenTimestamps));

    let totalUnread = 0;
    for (const jid of sessions) {
      if (jid === currentSession && currentView === 'chat') continue;
      const since = lastSeenTimestamps[jid];
      try {
        const r = await fetch('/api/messages?jid=' + encodeURIComponent(jid) + '&since=' + encodeURIComponent(since) + '&limit=50');
        const d = await r.json();
        const botMsgs = (d.messages || []).filter(m => m.is_bot_message);
        unreadSessions[jid] = botMsgs.length;
        totalUnread += botMsgs.length;
      } catch {}
    }
    notifCount = totalUnread + pingNotifCount;
    updateNotifBadge();
    updateSessionUnreadDots();
  }

  function markSessionRead(jid) {
    lastSeenTimestamps[jid] = new Date().toISOString();
    localStorage.setItem('dockbox-last-seen', JSON.stringify(lastSeenTimestamps));
    unreadSessions[jid] = 0;
  }

  function updateSessionUnreadDots() {
    const select = document.getElementById('chatSessionSelect');
    const badgesContainer = document.getElementById('sessionBadges');
    if (!select) return;

    let badgesHtml = '';
    for (const opt of select.options) {
      const jid = opt.value;
      const count = unreadSessions[jid] || 0;
      const name = sessionName(jid);
      opt.textContent = count > 0 ? name + ' (' + count + ')' : name;
      if (count > 0) {
        badgesHtml += '<span class="session-badge" data-jid="' + jid + '">' +
          '<span class="session-badge-name">' + esc(name) + '</span>' +
          '<span>' + count + '</span>' +
          '</span>';
      }
    }
    if (badgesContainer) {
      badgesContainer.innerHTML = badgesHtml;
      badgesContainer.querySelectorAll('.session-badge').forEach(function(b) {
        b.addEventListener('click', function() {
          const jid = b.dataset.jid;
          select.value = jid;
          select.dispatchEvent(new Event('change'));
        });
      });
    }
  }

  // Old work task functions removed — replaced by project management above

  // --- Automations ---

  const AUTO_TEMPLATES = [
    // Daily
    { icon: '☀️', label: 'Morning briefing (8am)', time: '08:00', action: 'Send me a morning update: what I need to do today, anything overdue, and messages I haven\'t replied to.' },
    { icon: '🌙', label: 'End-of-day summary (5pm)', time: '17:00', action: 'Wrap up my day: what got done, what\'s still open, and suggest what to focus on tomorrow.' },
    { icon: '⚠️', label: 'Overdue task alert (9am)', time: '09:00', action: 'Check for any tasks that are overdue or due today and remind me about them.' },
    { icon: '📧', label: 'Missed message check (10am)', time: '10:00', action: 'Look through the last 24 hours of messages and tell me if there\'s anything I haven\'t responded to.' },

    // Weekly
    { icon: '📊', label: 'Weekly report (Fri 4pm)', time: '16:00', action: 'Write my weekly summary: what I accomplished, what\'s in progress, any problems, and plans for next week.' },
    { icon: '📅', label: 'Week preview (Mon 8am)', time: '08:00', action: 'Show me everything due this week, day by day. Flag anything that might be late.' },
    { icon: '🤝', label: 'Follow-up reminders (Mon 9am)', time: '09:00', action: 'Check who I haven\'t contacted in over a week and suggest follow-up messages for each person.' },
    { icon: '📰', label: 'News update (Mon 8am)', time: '08:00', action: 'Search for the latest news in [your industry] and send me a summary of the top stories.' },

    // Monthly
    { icon: '💸', label: 'Monthly expenses (1st)', time: '09:00', action: 'Add up all expenses from this month by category and compare to last month.' },
    { icon: '📈', label: 'Monthly review (1st)', time: '10:00', action: 'Review what I accomplished this month, how many tasks I completed, and where I can improve.' },
    { icon: '🎯', label: 'Old task cleanup (15th)', time: '09:00', action: 'Find any tasks that haven\'t been touched in 30+ days and ask me what to do with each one.' },
    { icon: '💰', label: 'Unpaid invoice check (1st)', time: '09:00', action: 'Check for any invoices that haven\'t been paid in 30+ days and draft friendly follow-up messages.' },

    // Other
    { icon: '🔍', label: 'Competitor check (Wed)', time: '08:00', action: 'Look up recent news about [competitor names] and tell me anything important.' },
    { icon: '🔔', label: 'Custom reminder', time: '09:00', action: 'Remind me to [what you need to remember].' },
  ];

  function renderAutoTemplates() {
    const grid = document.getElementById('autoTemplatesGrid');
    grid.innerHTML = AUTO_TEMPLATES.map((t, i) =>
      `<button class="auto-template-btn" onclick="UserDash.useAutoTemplate(${i})" title="${escAttr(t.action)}">${t.icon} ${esc(t.label)}</button>`
    ).join('');
  }

  function useAutoTemplate(index) {
    const t = AUTO_TEMPLATES[index];
    document.getElementById('autoForm').classList.remove('hidden');
    document.getElementById('autoActionInput').value = t.action;
    if (t.time) document.getElementById('autoTimeInput').value = t.time;
    document.getElementById('autoActionInput').focus();
  }

  async function loadAutomations() {
    if (!currentUser) return;
    try {
      const userR = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/automations');
      const userData = await userR.json();
      const userTasks = (userData.tasks || []).map(t => ({ ...t, _source: 'user' }));
      const cronTasks = (userData.scheduledTasks || []).map(t => ({
        id: t.id,
        action: t.prompt,
        time: t.schedule_value,
        enabled: t.status === 'active',
        last_run: t.last_run,
        _source: 'cron',
        _scheduleType: t.schedule_type,
        _group: t.group_folder,
        _nextRun: t.next_run,
      }));
      renderAutomations(userTasks, cronTasks);
    } catch (e) {
      console.error('loadAutomations error:', e);
      document.getElementById('autoList').innerHTML = '<div class="empty-state"><p class="empty-title">Unable to load automations</p></div>';
    }
  }

  function renderAutomations(userTasks, cronTasks) {
    const el = document.getElementById('autoList');
    cronTasks = cronTasks || [];
    userTasks = userTasks || [];
    if (userTasks.length === 0 && cronTasks.length === 0) {
      el.innerHTML = '<div class="empty-state"><p class="empty-title">No scheduled tasks yet</p><p class="empty-desc">Set up a daily task for your assistant to do automatically.</p></div>';
      return;
    }
    let html = '';

    if (cronTasks.length > 0) {
      html += '<div class="auto-section-label" style="font-size:0.8rem;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;color:var(--text-tertiary);margin-bottom:8px;">System Schedules</div>';
      html += cronTasks.map(t => {
        const disabledClass = t.enabled ? '' : ' disabled';
        const lastRun = t.last_run ? 'Last: ' + new Date(t.last_run).toLocaleString() : 'Never run';
        const nextRun = t._nextRun ? 'Next: ' + new Date(t._nextRun).toLocaleString() : '';
        const typeLabel = t._scheduleType === 'cron' ? t.time : t._scheduleType;
        return `
          <div class="auto-card${disabledClass}" style="border-left:3px solid var(--color-primary)">
            <div class="auto-time" title="${escAttr(t._scheduleType)}">${esc(typeLabel || '--')}</div>
            <div class="auto-action">
              <span class="auto-action-prefix">${esc(t._group || 'system')}:</span> ${esc(t.action)}
              <div class="auto-last-run">${esc(lastRun)}${nextRun ? ' &middot; ' + esc(nextRun) : ''}</div>
            </div>
            <div class="auto-controls">
              <span class="badge" style="font-size:0.7rem;padding:2px 6px;background:var(--color-primary);color:#fff;border-radius:4px;">${esc(t._scheduleType)}</span>
            </div>
          </div>
        `;
      }).join('');
    }

    if (userTasks.length > 0) {
      if (cronTasks.length > 0) {
        html += '<div class="auto-section-label" style="font-size:0.8rem;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;color:var(--text-tertiary);margin:16px 0 8px;">Your Automations</div>';
      }
      html += userTasks.map(t => {
        const checked = t.enabled ? 'checked' : '';
        const disabledClass = t.enabled ? '' : ' disabled';
        const lastRun = t.last_run ? 'Last run: ' + new Date(t.last_run).toLocaleString() : 'Never run';
        return `
          <div class="auto-card${disabledClass}">
            <div class="auto-time">${esc(t.time || '--:--')}</div>
            <div class="auto-action">
              <span class="auto-action-prefix">DO:</span>${esc(t.action)}
              <div class="auto-last-run">${esc(lastRun)}</div>
            </div>
            <div class="auto-controls">
              <label class="toggle">
                <input type="checkbox" ${checked} onchange="UserDash.toggleAutomation('${escAttr(t.id)}', this.checked)">
                <span class="toggle-slider"></span>
              </label>
              <button class="btn btn-danger btn-sm" onclick="UserDash.deleteAutomation('${escAttr(t.id)}')">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
              </button>
            </div>
          </div>
        `;
      }).join('');
    }

    el.innerHTML = html;
  }

  function showAutoForm() {
    document.getElementById('autoForm').classList.remove('hidden');
    document.getElementById('autoTimeInput').value = '';
    document.getElementById('autoActionInput').value = '';
    document.getElementById('autoActionInput').focus();
  }

  function hideAutoForm() {
    document.getElementById('autoForm').classList.add('hidden');
  }

  async function createAutomation() {
    const time = document.getElementById('autoTimeInput').value;
    const action = document.getElementById('autoActionInput').value.trim();
    if (!time || !action) {
      toast('Please set a time and action', 'warning');
      return;
    }
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/automations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ time, action })
      });
      hideAutoForm();
      toast('Automation created', 'success');
      loadAutomations();
    } catch {
      toast('Failed to create automation', 'error');
    }
  }

  async function toggleAutomation(taskId, enabled) {
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/automations/' + encodeURIComponent(taskId), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled })
      });
    } catch {
      toast('Failed to update automation', 'error');
      loadAutomations();
    }
  }

  async function deleteAutomation(taskId) {
    if (!confirm('Delete this automation?')) return;
    try {
      await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/automations/' + encodeURIComponent(taskId), {
        method: 'DELETE'
      });
      toast('Automation deleted', 'info');
      loadAutomations();
    } catch {
      toast('Failed to delete automation', 'error');
    }
  }

  // --- Calendar ---

  let calYear = new Date().getFullYear();
  let calMonth = new Date().getMonth();
  let calEvents = [];
  let calSelectedDate = null;
  let calEditingEvent = null;
  let calViewMode = 'month';

  var calSourceFilter = 'all';
  var providerCalendars = {}; // { oauthAccountId: [ {id, name, primary, color}, ... ] }

  async function fetchProviderCalendars() {
    var calAccounts = getCalendarOAuthAccounts();
    for (var i = 0; i < calAccounts.length; i++) {
      var a = calAccounts[i];
      try {
        var r = await fetch('/api/oauth/accounts/' + encodeURIComponent(a.id) + '/calendars', {
          headers: { 'X-User-Session': localStorage.getItem('dockbox-user-session') || '' }
        });
        var d = await r.json();
        if (d.ok && d.calendars) providerCalendars[a.id] = d.calendars;
      } catch {}
    }
  }

  function updateCalSourceFilter() {
    var sel = document.getElementById('calSourceFilter');
    if (!sel) return;
    var current = sel.value;
    sel.innerHTML = '<option value="all">All Calendars</option><option value="local">Local Only</option>';
    var calAccounts = getCalendarOAuthAccounts();
    calAccounts.forEach(function(a) {
      var provLabel = a.provider === 'google' ? 'Google' : 'Outlook';
      var cals = providerCalendars[a.id] || [];
      if (cals.length > 0) {
        // Show each individual calendar
        cals.forEach(function(c) {
          var label = provLabel + ': ' + c.name;
          var val = a.id + '/' + c.id;
          sel.innerHTML += '<option value="' + val + '">' + label + '</option>';
        });
      } else {
        // Fallback: show provider as a whole
        sel.innerHTML += '<option value="' + a.id + '/all">' + provLabel + (a.email ? ' (' + a.email + ')' : '') + '</option>';
      }
    });
    if (current && sel.querySelector('option[value="' + CSS.escape(current) + '"]')) sel.value = current;
    else sel.value = 'all';
    calSourceFilter = sel.value;
  }

  function getFilteredCalEvents() {
    if (calSourceFilter === 'all') return calEvents;
    if (calSourceFilter === 'local') return calEvents.filter(function(e) { return !e.calendar_source || e.calendar_source === 'local'; });
    // Filter by specific provider calendar: "accountId/calendarId"
    var parts = calSourceFilter.split('/');
    var accountId = parts[0];
    var calId = parts.slice(1).join('/'); // calendar IDs can contain slashes
    if (calId === 'all') {
      // All calendars from this account
      var account = oauthAccounts.find(function(a) { return a.id === accountId; });
      if (!account) return calEvents;
      var source = account.provider === 'google' ? 'google' : 'outlook';
      return calEvents.filter(function(e) { return e.calendar_source === source || e.calendar_source === account.provider; });
    }
    // Specific calendar within an account
    return calEvents.filter(function(e) { return e.provider_calendar_id === calId; });
  }

  async function loadCalendarEvents() {
    const start = new Date(calYear, calMonth, 1).toISOString();
    const end = new Date(calYear, calMonth + 1, 0, 23, 59, 59).toISOString();
    try {
      const r = await fetch(`/api/calendar/events?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`);
      const d = await r.json();
      calEvents = d.events || [];
    } catch {
      calEvents = [];
    }
    // Fetch OAuth accounts for push buttons, source filter, and provider calendars
    await fetchOAuthAccounts();
    await fetchProviderCalendars();
    updateCalSourceFilter();
    updateCalPushAllButton();
    renderCalendar();
  }

  function renderCalendar() {
    const title = document.getElementById('calendarTitle');
    const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    title.textContent = months[calMonth] + ' ' + calYear;

    if (calViewMode === 'week') {
      renderWeekView();
      return;
    }

    const grid = document.getElementById('calendarGrid');
    const days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    const firstDay = new Date(calYear, calMonth, 1).getDay();
    const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
    const daysInPrev = new Date(calYear, calMonth, 0).getDate();
    const today = new Date();
    const todayStr = today.getFullYear() + '-' + String(today.getMonth()+1).padStart(2,'0') + '-' + String(today.getDate()).padStart(2,'0');

    let html = '<div class="cal-grid">';
    days.forEach(d => { html += '<div class="cal-header-cell">' + d + '</div>'; });

    // Previous month trailing days
    for (let i = firstDay - 1; i >= 0; i--) {
      const day = daysInPrev - i;
      html += '<div class="cal-cell other-month"><span class="cal-cell-day">' + day + '</span></div>';
    }

    // Current month
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = calYear + '-' + String(calMonth+1).padStart(2,'0') + '-' + String(d).padStart(2,'0');
      const isToday = dateStr === todayStr;
      const isSelected = calSelectedDate === dateStr;
      const cls = 'cal-cell' + (isToday ? ' today' : '') + (isSelected ? ' selected' : '');
      const dayEvents = getFilteredCalEvents().filter(e => e.start_time && e.start_time.slice(0,10) === dateStr);
      html += '<div class="' + cls + '" data-date="' + dateStr + '">';
      html += '<span class="cal-cell-day">' + d + '</span>';
      dayEvents.slice(0, 3).forEach(ev => {
        const bg = ev.color || 'var(--accent)';
        let dotBadge = '';
        if (ev.calendar_source === 'google') dotBadge = providerBadge('google', 12);
        else if (ev.calendar_source === 'outlook' || ev.calendar_source === 'microsoft') dotBadge = providerBadge('microsoft', 12);
        html += '<span class="cal-event-dot" style="background:' + bg + '" data-id="' + ev.id + '">' + dotBadge + esc(ev.title) + '</span>';
      });
      if (dayEvents.length > 3) html += '<span style="font-size:10px;color:var(--text-secondary)">+' + (dayEvents.length - 3) + ' more</span>';
      html += '</div>';
    }

    // Fill remaining cells
    const totalCells = firstDay + daysInMonth;
    const remainder = totalCells % 7;
    if (remainder > 0) {
      for (let i = 1; i <= 7 - remainder; i++) {
        html += '<div class="cal-cell other-month"><span class="cal-cell-day">' + i + '</span></div>';
      }
    }
    html += '</div>';
    grid.innerHTML = html;

    // Click handlers
    grid.querySelectorAll('.cal-cell:not(.other-month)').forEach(cell => {
      cell.addEventListener('click', (e) => {
        if (e.target.closest('.cal-event-dot')) return;
        const date = cell.dataset.date;
        calSelectedDate = date;
        renderCalendar();
        showDayEvents(date);
      });
    });
    grid.querySelectorAll('.cal-event-dot').forEach(dot => {
      dot.addEventListener('click', (e) => {
        e.stopPropagation();
        const ev = calEvents.find(x => x.id === dot.dataset.id);
        if (ev) openCalEventModal(ev);
      });
    });

    if (calSelectedDate) showDayEvents(calSelectedDate);
  }

  function renderWeekView() {
    const grid = document.getElementById('calendarGrid');
    const today = new Date();
    // Find the start of the week containing the selected date or today
    const ref = calSelectedDate ? new Date(calSelectedDate + 'T12:00:00') : new Date(calYear, calMonth, today.getDate());
    const startOfWeek = new Date(ref);
    startOfWeek.setDate(ref.getDate() - ref.getDay());

    const days = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(startOfWeek);
      d.setDate(startOfWeek.getDate() + i);
      days.push(d);
    }

    const todayStr = today.getFullYear() + '-' + String(today.getMonth()+1).padStart(2,'0') + '-' + String(today.getDate()).padStart(2,'0');
    const dayNames = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

    let html = '<div class="cal-week-grid">';
    // Header row
    html += '<div class="cal-week-time"></div>';
    days.forEach(d => {
      const ds = d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
      const isToday = ds === todayStr;
      html += '<div class="cal-header-cell' + (isToday ? ' today-col' : '') + '">' + dayNames[d.getDay()] + ' ' + d.getDate() + '</div>';
    });

    // Hour rows (8am to 8pm)
    for (let h = 8; h <= 20; h++) {
      const label = h <= 12 ? h + (h < 12 ? 'am' : 'pm') : (h - 12) + 'pm';
      html += '<div class="cal-week-time">' + label + '</div>';
      days.forEach(d => {
        const ds = d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
        const isToday = ds === todayStr;
        const hourEvents = getFilteredCalEvents().filter(e => {
          if (!e.start_time || !e.start_time.startsWith(ds)) return false;
          const eh = new Date(e.start_time).getHours();
          return eh === h;
        });
        html += '<div class="cal-week-cell' + (isToday ? ' today-col' : '') + '" data-date="' + ds + '" data-hour="' + h + '">';
        hourEvents.forEach(ev => {
          const bg = ev.color || 'var(--accent)';
          html += '<span class="cal-event-dot" style="background:' + bg + '" data-id="' + ev.id + '">' + esc(ev.title) + '</span>';
        });
        html += '</div>';
      });
    }
    html += '</div>';
    grid.innerHTML = html;

    grid.querySelectorAll('.cal-week-cell').forEach(cell => {
      cell.addEventListener('click', (e) => {
        if (e.target.closest('.cal-event-dot')) return;
        calSelectedDate = cell.dataset.date;
        const h = cell.dataset.hour;
        openCalEventModal(null, calSelectedDate, parseInt(h));
      });
    });
    grid.querySelectorAll('.cal-event-dot').forEach(dot => {
      dot.addEventListener('click', (e) => {
        e.stopPropagation();
        const ev = calEvents.find(x => x.id === dot.dataset.id);
        if (ev) openCalEventModal(ev);
      });
    });
  }

  function showDayEvents(dateStr) {
    const panel = document.getElementById('calDayEvents');
    const title = document.getElementById('calDayTitle');
    const list = document.getElementById('calDayEventList');
    const dayEvents = getFilteredCalEvents().filter(e => e.start_time && e.start_time.slice(0,10) === dateStr);

    const d = new Date(dateStr + 'T12:00:00');
    title.textContent = d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });

    if (dayEvents.length === 0) {
      list.innerHTML = '<div style="color:var(--text-secondary);font-size:13px;padding:8px 0">No events. Click "+ Event" to create one.</div>';
    } else {
      const calAccounts = getCalendarOAuthAccounts();
      list.innerHTML = dayEvents.map(ev => {
        const time = ev.all_day ? 'All day' : new Date(ev.start_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const border = ev.color || 'var(--accent)';
        // Provider badge for synced events
        let badge = '';
        if (ev.calendar_source === 'google') badge = providerBadge('google', 16);
        else if (ev.calendar_source === 'outlook' || ev.calendar_source === 'microsoft') badge = providerBadge('microsoft', 16);
        // Push button for local events
        let pushHtml = '';
        if (ev.calendar_source === 'local' && calAccounts.length > 0) {
          if (calAccounts.length === 1) {
            const label = calAccounts[0].provider === 'google' ? 'Push to Google' : 'Push to Outlook';
            pushHtml = '<button class="push-btn" data-event-id="' + escAttr(ev.id) + '" data-acct-id="' + escAttr(calAccounts[0].id) + '">' + label + '</button>';
          } else {
            pushHtml = '<button class="push-btn push-btn-multi" data-event-id="' + escAttr(ev.id) + '">Push...</button>';
          }
        }
        return '<div class="cal-event-card" data-id="' + ev.id + '" style="border-left-color:' + border + '">'
          + '<span class="cal-event-time">' + time + ' ' + badge + '</span>'
          + '<div class="cal-event-info">'
          + '<div class="cal-event-name">' + esc(ev.title) + '</div>'
          + (ev.description ? '<div class="cal-event-desc">' + esc(ev.description) + '</div>' : '')
          + (ev.location ? '<div class="cal-event-loc">' + esc(ev.location) + '</div>' : '')
          + '</div>'
          + pushHtml
          + '</div>';
      }).join('');
    }
    panel.classList.remove('hidden');

    // Bind push buttons
    list.querySelectorAll('.push-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const eventId = btn.dataset.eventId;
        const acctId = btn.dataset.acctId;
        if (acctId) {
          pushCalendarEvent(eventId, acctId);
        } else {
          // Multi-provider dropdown
          const calAccounts = getCalendarOAuthAccounts();
          showPushDropdown(btn, calAccounts, (selectedAcctId) => pushCalendarEvent(eventId, selectedAcctId));
        }
      });
    });

    list.querySelectorAll('.cal-event-card').forEach(card => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('.push-btn')) return;
        const ev = calEvents.find(x => x.id === card.dataset.id);
        if (ev) openCalEventModal(ev);
      });
    });
  }

  function openCalEventModal(event, dateStr, hour) {
    calEditingEvent = event || null;
    document.getElementById('calEventModalTitle').textContent = event ? 'Edit Event' : 'New Event';
    document.getElementById('btnCalEventDelete').classList.toggle('hidden', !event);

    if (event) {
      document.getElementById('calEventTitle').value = event.title || '';
      document.getElementById('calEventDesc').value = event.description || '';
      document.getElementById('calEventLocation').value = event.location || '';
      document.getElementById('calEventColor').value = event.color || '';
      document.getElementById('calEventAllDay').checked = event.all_day === 1;
      document.getElementById('calEventTask').value = event.work_task_id || '';
      if (event.start_time) {
        document.getElementById('calEventStart').value = event.start_time.slice(0, 16);
      }
      if (event.end_time) {
        document.getElementById('calEventEnd').value = event.end_time.slice(0, 16);
      }
    } else {
      document.getElementById('calEventTitle').value = '';
      document.getElementById('calEventDesc').value = '';
      document.getElementById('calEventLocation').value = '';
      document.getElementById('calEventColor').value = '';
      document.getElementById('calEventAllDay').checked = false;
      document.getElementById('calEventTask').value = '';
      const dt = dateStr || calSelectedDate || new Date().toISOString().slice(0, 10);
      const h = hour !== undefined ? String(hour).padStart(2, '0') : '09';
      document.getElementById('calEventStart').value = dt + 'T' + h + ':00';
      document.getElementById('calEventEnd').value = dt + 'T' + String(Math.min(23, parseInt(h) + 1)).padStart(2, '0') + ':00';
    }

    // Populate task dropdown
    populateCalTaskDropdown();
    document.getElementById('calEventModal').classList.remove('hidden');
  }

  async function populateCalTaskDropdown() {
    const sel = document.getElementById('calEventTask');
    const current = sel.value;
    try {
      const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/work-tasks');
      const d = await r.json();
      sel.innerHTML = '<option value="">None</option>';
      (d.tasks || []).forEach(t => {
        sel.innerHTML += '<option value="' + t.id + '">' + esc(t.title) + '</option>';
      });
      sel.value = current;
    } catch {}
  }

  async function saveCalendarEvent() {
    const title = document.getElementById('calEventTitle').value.trim();
    if (!title) { toast('Title is required', 'error'); return; }

    const payload = {
      title,
      description: document.getElementById('calEventDesc').value,
      start_time: new Date(document.getElementById('calEventStart').value).toISOString(),
      end_time: document.getElementById('calEventEnd').value ? new Date(document.getElementById('calEventEnd').value).toISOString() : null,
      all_day: document.getElementById('calEventAllDay').checked,
      location: document.getElementById('calEventLocation').value,
      color: document.getElementById('calEventColor').value,
      work_task_id: document.getElementById('calEventTask').value || null,
      created_by: currentUser ? currentUser.id : '',
    };

    try {
      if (calEditingEvent) {
        await fetch('/api/calendar/events/' + calEditingEvent.id, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        toast('Event updated', 'success');
      } else {
        await fetch('/api/calendar/events', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        toast('Event created', 'success');
      }
      document.getElementById('calEventModal').classList.add('hidden');
      calEditingEvent = null;
      loadCalendarEvents();
    } catch {
      toast('Failed to save event', 'error');
    }
  }

  async function deleteCalendarEvent_() {
    if (!calEditingEvent || !confirm('Delete this event?')) return;
    try {
      await fetch('/api/calendar/events/' + calEditingEvent.id, { method: 'DELETE' });
      toast('Event deleted', 'success');
      document.getElementById('calEventModal').classList.add('hidden');
      calEditingEvent = null;
      loadCalendarEvents();
    } catch {
      toast('Failed to delete event', 'error');
    }
  }

  let _calendarToken = '';

  // Load per-user calendar token
  async function loadCalendarToken() {
    if (!currentUser) return;
    try {
      const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/calendar-token');
      if (r.ok) { const d = await r.json(); _calendarToken = d.token || ''; }
    } catch {}
  }

  function calExport() {
    const userId = currentUser ? currentUser.id : '';
    const tokenParam = _calendarToken ? '?token=' + encodeURIComponent(_calendarToken) : '';
    const userUrl = window.location.origin + '/api/users/' + encodeURIComponent(userId) + '/calendar/export.ics' + tokenParam;
    const allUrl = window.location.origin + '/api/calendar/export.ics' + tokenParam;

    const existing = document.getElementById('calExportPanel');
    if (existing) { existing.remove(); return; }

    const panel = document.createElement('div');
    panel.id = 'calExportPanel';
    panel.className = 'cal-export-panel';
    panel.innerHTML = '<div style="font-weight:600;margin-bottom:10px">Subscribe to Calendar</div>'
      + '<div style="font-size:12px;color:var(--text-secondary);margin-bottom:4px">Your calendar (Google Cal &rarr; Add by URL):</div>'
      + '<div style="display:flex;gap:6px;margin-bottom:12px"><input type="text" readonly value="' + escAttr(userUrl) + '" style="flex:1;padding:6px 8px;border:1px solid var(--border);border-radius:4px;font-size:12px;background:var(--surface-raised,#f1f5f9);color:var(--text-primary)" id="calExportUserUrl"><button class="btn btn-accent btn-sm" onclick="navigator.clipboard.writeText(document.getElementById(\'calExportUserUrl\').value);this.textContent=\'Copied!\';setTimeout(()=>this.textContent=\'Copy\',1500)">Copy</button></div>'
      + '<div style="font-size:12px;color:var(--text-secondary);margin-bottom:4px">All events (team-wide):</div>'
      + '<div style="display:flex;gap:6px;margin-bottom:12px"><input type="text" readonly value="' + escAttr(allUrl) + '" style="flex:1;padding:6px 8px;border:1px solid var(--border);border-radius:4px;font-size:12px;background:var(--surface-raised,#f1f5f9);color:var(--text-primary)" id="calExportAllUrl"><button class="btn btn-accent btn-sm" onclick="navigator.clipboard.writeText(document.getElementById(\'calExportAllUrl\').value);this.textContent=\'Copied!\';setTimeout(()=>this.textContent=\'Copy\',1500)">Copy</button></div>'
      + '<div style="font-size:12px;color:var(--text-secondary);margin-bottom:4px">Calendar token (for external access):</div>'
      + '<div style="display:flex;gap:6px;margin-bottom:12px"><input type="text" value="' + escAttr(_calendarToken) + '" placeholder="Paste or generate a token" style="flex:1;padding:6px 8px;border:1px solid var(--border);border-radius:4px;font-size:12px;background:var(--surface-raised,#f1f5f9);color:var(--text-primary)" id="calTokenInput"><button class="btn btn-ghost btn-sm" id="calTokenGenBtn">Generate</button><button class="btn btn-accent btn-sm" id="calTokenSaveBtn">Save</button></div>'
      + (!_calendarToken ? '<div style="font-size:11px;color:var(--text-tertiary);margin-bottom:10px">Set a token to enable Google Calendar / Apple Calendar subscriptions.</div>' : '')
      + '<div style="display:flex;gap:8px"><button class="btn btn-ghost btn-sm" onclick="window.open(\'/api/users/' + encodeURIComponent(userId) + '/calendar/export.ics' + escAttr(tokenParam) + '\')">Download .ics</button><button class="btn btn-ghost btn-sm" onclick="document.getElementById(\'calExportPanel\').remove()">Close</button></div>';

    // Generate random token
    panel.querySelector('#calTokenGenBtn').addEventListener('click', function() {
      const arr = new Uint8Array(32);
      crypto.getRandomValues(arr);
      const hex = Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
      panel.querySelector('#calTokenInput').value = hex;
    });

    // Save token
    panel.querySelector('#calTokenSaveBtn').addEventListener('click', async function() {
      const token = panel.querySelector('#calTokenInput').value.trim();
      try {
        const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/calendar-token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: token })
        });
        if (r.ok) {
          _calendarToken = token;
          toast('Calendar token saved', 'success');
          panel.remove();
        } else { toast('Failed to save token', 'error'); }
      } catch { toast('Failed to save token', 'error'); }
    });

    const wrap = document.getElementById('btnCalExport').parentElement;
    wrap.style.position = 'relative';
    wrap.appendChild(panel);

    // Close on outside click
    setTimeout(() => {
      document.addEventListener('click', function closer(e) {
        if (!panel.contains(e.target) && e.target.id !== 'btnCalExport') {
          panel.remove();
          document.removeEventListener('click', closer);
        }
      });
    }, 0);
  }

  function calImport() {
    document.getElementById('calImportModal').classList.remove('hidden');
  }

  async function handleCalImport(file) {
    if (!file) return;
    const status = document.getElementById('calImportStatus');
    status.textContent = 'Importing...';
    try {
      const text = await file.text();
      const r = await fetch('/api/calendar/import', {
        method: 'POST',
        headers: { 'Content-Type': 'text/calendar' },
        body: text,
      });
      const d = await r.json();
      status.textContent = 'Imported ' + (d.imported || 0) + ' events.';
      toast('Imported ' + (d.imported || 0) + ' events', 'success');
      loadCalendarEvents();
    } catch {
      status.textContent = 'Import failed.';
      toast('Import failed', 'error');
    }
  }

  // --- Connected Accounts (OAuth) ---

  let oauthAccounts = [];
  let oauthProviderConfig = { google_configured: false, microsoft_configured: false };
  let oauthPollTimer = null;

  async function loadConnectedAccounts() {
    await fetchOAuthAccounts();
    await fetchOAuthProviderConfig();
    renderConnectedAccounts();
  }

  async function fetchOAuthAccounts() {
    if (!currentUser) return;
    try {
      const r = await fetch('/api/oauth/accounts?userId=' + encodeURIComponent(currentUser.id));
      const d = await r.json();
      oauthAccounts = d.accounts || [];
    } catch {
      oauthAccounts = [];
    }
  }

  async function fetchOAuthProviderConfig() {
    try {
      const r = await fetch('/api/settings');
      const d = await r.json();
      oauthProviderConfig.google_configured = !!d.google_configured;
      oauthProviderConfig.microsoft_configured = !!d.microsoft_configured;
    } catch {}
  }

  function providerBadge(provider, size) {
    size = size || 20;
    if (provider === 'google') {
      return '<span class="provider-badge provider-google" style="width:' + size + 'px;height:' + size + 'px;font-size:' + Math.round(size * 0.6) + 'px">G</span>';
    }
    if (provider === 'microsoft') {
      return '<span class="provider-badge provider-microsoft" style="width:' + size + 'px;height:' + size + 'px;font-size:' + Math.round(size * 0.6) + 'px">M</span>';
    }
    return '';
  }

  function renderConnectedAccounts() {
    const list = document.getElementById('connectedAccountsList');
    const actions = document.getElementById('connectedAccountsActions');
    if (!list || !actions) return;

    if (oauthAccounts.length === 0) {
      list.innerHTML = '<div style="color:var(--text-secondary);font-size:13px;padding:16px 0">No accounts connected yet. Use the buttons below to link a provider.</div>';
    } else {
      list.innerHTML = oauthAccounts.map(acct => {
        const badge = providerBadge(acct.provider, 28);
        const features = [];
        if (acct.calendar_enabled) features.push('Calendar');
        if (acct.email_enabled) features.push('Email');
        const featureStr = features.length ? features.join(' & ') : 'None';
        const syncAgo = acct.last_calendar_sync ? timeAgo(acct.last_calendar_sync) : 'never';
        const disabledNote = acct.enabled === 0 ? '<div class="connected-account-error">Connection expired. Please reconnect.</div>' : '';

        return '<div class="connected-account" data-id="' + escAttr(acct.id) + '">'
          + '<div class="connected-account-header">'
          + badge
          + '<div class="connected-account-info">'
          + '<div class="connected-account-email">' + esc(acct.email || acct.name || acct.provider || 'No email') + '</div>'
          + '<div class="connected-account-features">' + esc(featureStr) + ' &middot; Last sync: ' + esc(syncAgo) + '</div>'
          + '</div>'
          + '</div>'
          + disabledNote
          + '<div class="connected-account-controls">'
          + '<label class="connected-account-toggle"><input type="checkbox" data-field="calendar_enabled" ' + (acct.calendar_enabled ? 'checked' : '') + '> Calendar</label>'
          + '<label class="connected-account-toggle"><input type="checkbox" data-field="email_enabled" ' + (acct.email_enabled ? 'checked' : '') + '> Email</label>'
          + '<button class="btn btn-ghost btn-sm connected-account-disconnect">Disconnect</button>'
          + '</div>'
          + '</div>';
      }).join('');

      // Bind toggle events
      list.querySelectorAll('.connected-account').forEach(card => {
        const id = card.dataset.id;
        card.querySelectorAll('input[type="checkbox"]').forEach(cb => {
          cb.addEventListener('change', () => {
            const field = cb.dataset.field;
            const body = {};
            body[field] = cb.checked ? 1 : 0;
            fetch('/api/oauth/accounts/' + encodeURIComponent(id), {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body)
            }).then(() => {
              toast('Account updated', 'success');
              fetchOAuthAccounts().then(() => {
                renderConnectedAccounts();
                updateCalPushAllButton();
              });
            }).catch(() => toast('Failed to update', 'error'));
          });
        });
        card.querySelector('.connected-account-disconnect').addEventListener('click', () => {
          if (!confirm('Disconnect this account? This will revoke access and remove synced data.')) return;
          fetch('/api/oauth/accounts/' + encodeURIComponent(id), { method: 'DELETE' })
            .then(r => {
              if (r.ok) {
                toast('Account disconnected', 'success');
                fetchOAuthAccounts().then(() => {
                  renderConnectedAccounts();
                  updateCalPushAllButton();
                });
              } else { toast('Failed to disconnect', 'error'); }
            })
            .catch(() => toast('Failed to disconnect', 'error'));
        });
      });
    }

    // Connect buttons — always show so users can add their accounts
    let btns = '';
    btns += '<button class="btn btn-accent btn-sm" id="btnConnectGoogle">' + providerBadge('google', 16) + ' Connect Google</button>';
    btns += '<button class="btn btn-accent btn-sm" id="btnConnectMicrosoft">' + providerBadge('microsoft', 16) + ' Connect Outlook</button>';
    actions.innerHTML = btns;

    const gBtn = document.getElementById('btnConnectGoogle');
    if (gBtn) gBtn.addEventListener('click', () => startOAuthConnect('google'));
    const mBtn = document.getElementById('btnConnectMicrosoft');
    if (mBtn) mBtn.addEventListener('click', () => startOAuthConnect('microsoft'));
  }

  function timeAgo(isoStr) {
    if (!isoStr) return 'never';
    const diff = Date.now() - new Date(isoStr).getTime();
    if (diff < 60000) return 'just now';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' min ago';
    if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
    return Math.floor(diff / 86400000) + 'd ago';
  }

  function startOAuthConnect(provider) {
    if (!currentUser) return;

    const providerName = provider === 'microsoft' ? 'Outlook' : capitalize(provider);
    const configured = provider === 'google' ? oauthProviderConfig.google_configured : oauthProviderConfig.microsoft_configured;
    const credsSection = !configured ? `
            <div style="margin-bottom:16px">
              <p style="font-size:13px;color:var(--text-secondary);margin-bottom:12px">Enter your ${providerName} OAuth app credentials:</p>
              <div style="margin-bottom:8px">
                <label class="wt-field-label">Client ID</label>
                <input class="setting-input" id="oauthClientId" placeholder="Client ID" style="width:100%;font-size:13px;">
              </div>
              <div>
                <label class="wt-field-label">Client Secret</label>
                <input class="setting-input" id="oauthClientSecret" type="password" placeholder="Client Secret" style="width:100%;font-size:13px;">
              </div>
            </div>` : '';

    const dialogHtml = `
      <div class="modal-overlay" id="oauthReadOnlyModal" style="z-index:10000">
        <div class="modal" style="max-width:420px">
          <div class="modal-header">
            <h3>Connect ${providerName}</h3>
            <button class="btn btn-ghost btn-sm" onclick="document.getElementById('oauthReadOnlyModal').remove()">&times;</button>
          </div>
          <div class="modal-body" style="padding:20px">
            <p style="margin-bottom:16px">Connect your ${providerName} account to read emails and calendar events.</p>
            ${credsSection}
            <div class="email-readonly-toggle" style="margin-bottom:16px">
              <label class="wt-field-label">Email Send Mode</label>
              <div class="email-readonly-control">
                <label class="email-readonly-switch">
                  <input type="checkbox" id="oauthReadOnly" checked>
                  <span class="email-readonly-slider"></span>
                </label>
                <span class="email-readonly-status" id="oauthReadOnlyStatus" style="color:var(--accent)">READ ONLY - Sending disabled</span>
              </div>
              <p class="email-readonly-warning" id="oauthReadOnlyWarning" style="display:none;color:var(--danger);font-size:13px;margin-top:8px">
                <strong>Warning:</strong> The AI will be able to send emails from your ${providerName} account.
              </p>
            </div>
          </div>
          <div class="modal-footer" style="justify-content:flex-end;gap:8px">
            <button class="btn btn-ghost" onclick="document.getElementById('oauthReadOnlyModal').remove()">Cancel</button>
            <button class="btn btn-accent" id="oauthConfirmBtn">Connect</button>
          </div>
        </div>
      </div>
    `;

    const div = document.createElement('div');
    div.innerHTML = dialogHtml;
    document.body.appendChild(div.firstElementChild);

    document.getElementById('oauthReadOnly').addEventListener('change', function() {
      const checked = this.checked;
      document.getElementById('oauthReadOnlyStatus').textContent = checked ? 'READ ONLY - Sending disabled' : 'SEND ENABLED - AI can send emails';
      document.getElementById('oauthReadOnlyStatus').style.color = checked ? 'var(--accent)' : 'var(--danger)';
      document.getElementById('oauthReadOnlyWarning').style.display = checked ? 'none' : 'block';
    });

    document.getElementById('oauthConfirmBtn').addEventListener('click', function() {
      const readOnly = document.getElementById('oauthReadOnly').checked;
      const clientId = document.getElementById('oauthClientId')?.value?.trim() || '';
      const clientSecret = document.getElementById('oauthClientSecret')?.value?.trim() || '';
      if (!configured && (!clientId || !clientSecret)) {
        toast('Client ID and Secret are required', 'error');
        return;
      }
      document.getElementById('oauthReadOnlyModal').remove();
      doOAuthConnect(provider, readOnly, clientId, clientSecret);
    });
  }

  function doOAuthConnect(provider, readOnly, clientId, clientSecret) {
    let url = '/api/oauth/start?provider=' + encodeURIComponent(provider) + '&userId=' + encodeURIComponent(currentUser.id) + '&read_only=' + readOnly;
    if (clientId) url += '&client_id=' + encodeURIComponent(clientId);
    if (clientSecret) url += '&client_secret=' + encodeURIComponent(clientSecret);
    const popup = window.open(url, 'oauth', 'width=500,height=700');

    // Listen for postMessage from popup
    function onMessage(e) {
      if (e.data && e.data.type === 'oauth-success') {
        window.removeEventListener('message', onMessage);
        clearOAuthPoll();
        toast(capitalize(e.data.provider || provider) + ' account connected', 'success');
        fetchOAuthAccounts().then(() => {
          renderConnectedAccounts();
          updateCalPushAllButton();
        });
      }
    }
    window.addEventListener('message', onMessage);

    // Fallback: poll if popup was blocked
    setTimeout(() => {
      if (!popup || popup.closed) {
        // Popup likely blocked, open in new tab
        window.open(url);
        startOAuthPoll(provider);
      }
    }, 1000);
  }

  function startOAuthPoll(provider) {
    clearOAuthPoll();
    const startCount = oauthAccounts.length;
    let elapsed = 0;
    oauthPollTimer = setInterval(async () => {
      elapsed += 2000;
      if (elapsed > 120000) { clearOAuthPoll(); return; }
      await fetchOAuthAccounts();
      if (oauthAccounts.length > startCount) {
        clearOAuthPoll();
        toast(capitalize(provider) + ' account connected', 'success');
        renderConnectedAccounts();
        updateCalPushAllButton();
      }
    }, 2000);
  }

  function clearOAuthPoll() {
    if (oauthPollTimer) { clearInterval(oauthPollTimer); oauthPollTimer = null; }
  }

  function capitalize(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : ''; }

  // Get connected OAuth accounts that have calendar enabled
  function getCalendarOAuthAccounts() {
    return oauthAccounts.filter(a => a.calendar_enabled && a.enabled !== 0);
  }

  // Push a single calendar event to a provider
  async function pushCalendarEvent(eventId, oauthAccountId) {
    try {
      const r = await fetch('/api/oauth/accounts/' + encodeURIComponent(oauthAccountId) + '/sync-calendar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventIds: [eventId] })
      });
      if (r.ok) {
        toast('Event pushed successfully', 'success');
        loadCalendarEvents();
      } else {
        const d = await r.json().catch(() => ({}));
        toast(d.error || 'Failed to push event', 'error');
      }
    } catch {
      toast('Failed to push event', 'error');
    }
  }

  // Push all local events
  async function pushAllLocalEvents(oauthAccountId) {
    try {
      const r = await fetch('/api/oauth/accounts/' + encodeURIComponent(oauthAccountId) + '/sync-calendar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventIds: 'all_local' })
      });
      if (r.ok) {
        const d = await r.json().catch(() => ({}));
        toast('Pushed ' + (d.count || 'all') + ' local events', 'success');
        loadCalendarEvents();
      } else {
        const d = await r.json().catch(() => ({}));
        toast(d.error || 'Failed to push events', 'error');
      }
    } catch {
      toast('Failed to push events', 'error');
    }
  }

  function updateCalPushAllButton() {
    const btn = document.getElementById('btnCalPushAll');
    if (!btn) return;
    const calAccounts = getCalendarOAuthAccounts();
    if (calAccounts.length === 0) {
      btn.classList.add('hidden');
      return;
    }
    btn.classList.remove('hidden');
    btn.textContent = 'Push Calendar';
    btn.onclick = () => {
      // Push to whichever account is selected in the calendar filter, or first account
      var targetAccountId = null;
      if (calSourceFilter && calSourceFilter !== 'all' && calSourceFilter !== 'local') {
        targetAccountId = calSourceFilter.split('/')[0];
      }
      if (!targetAccountId && calAccounts.length === 1) {
        targetAccountId = calAccounts[0].id;
      }
      if (targetAccountId) {
        pushAllLocalEvents(targetAccountId);
      } else {
        // Multiple accounts, none selected — show picker
        showPushDropdown(btn, calAccounts, (acctId) => pushAllLocalEvents(acctId));
      }
    };
  }

  function showPushDropdown(anchor, accounts, onSelect) {
    // Remove any existing dropdown
    const old = document.getElementById('pushDropdown');
    if (old) old.remove();

    const dd = document.createElement('div');
    dd.id = 'pushDropdown';
    dd.className = 'push-dropdown';
    dd.innerHTML = accounts.map(a => {
      const label = a.provider === 'google' ? 'Google' : 'Outlook';
      return '<button class="push-dropdown-item" data-id="' + escAttr(a.id) + '">'
        + providerBadge(a.provider, 16) + ' ' + esc(label) + ' (' + esc(a.email || '') + ')'
        + '</button>';
    }).join('');
    document.body.appendChild(dd);

    const rect = anchor.getBoundingClientRect();
    dd.style.top = (rect.bottom + 4) + 'px';
    dd.style.left = rect.left + 'px';

    dd.querySelectorAll('.push-dropdown-item').forEach(item => {
      item.addEventListener('click', () => {
        onSelect(item.dataset.id);
        dd.remove();
      });
    });

    // Close on outside click
    setTimeout(() => {
      document.addEventListener('click', function handler(e) {
        if (!dd.contains(e.target)) { dd.remove(); document.removeEventListener('click', handler); }
      });
    }, 0);
  }

  // --- Email ---

  let emailAccounts = [];
  let currentEmailAccountId = '';

  async function loadEmailView() {
    await loadEmailAccounts();
    const saved = localStorage.getItem('dockbox-email-account');
    if (saved && emailAccounts.find(a => a.id === saved)) {
      currentEmailAccountId = saved;
    } else if (emailAccounts.length > 0) {
      currentEmailAccountId = emailAccounts[0].id;
    }
    const sel = document.getElementById('emailAccountSelect');
    if (sel) sel.value = currentEmailAccountId;
    updateEmailSecurityBanner();
    updateComposeButton();

    // Load cached emails from filesystem if available
    await loadCachedEmailsFromFs();

    // Only fetch from server if we don't have cached emails
    if (currentEmailAccountId && !cachedEmailsByFolder['INBOX']) {
      loadEmailInbox();
    }

    // Folder click handlers
    document.querySelectorAll('.email-folder').forEach(f => {
      f.onclick = () => {
        document.querySelectorAll('.email-folder').forEach(x => x.classList.remove('active'));
        f.classList.add('active');
        const folder = f.dataset.folder;
        if (currentEmailAccountId) {
          // Check cache first before fetching
          if (cachedEmailsByFolder[folder]) {
            renderEmailList(cachedEmailsByFolder[folder].emails, folder);
          } else {
            loadEmailInbox(folder);
          }
        }
      };
    });

    // Search handler
    const searchInput = document.getElementById('emailSearchInput');
    if (searchInput) searchInput.oninput = () => filterEmailList(searchInput.value);

    // Close reader
    const closeBtn = document.getElementById('btnCloseReader');
    if (closeBtn) closeBtn.onclick = closeEmailReader;

    // Edit account btn
    const editBtn = document.getElementById('btnEditEmailAccount');
    if (editBtn) editBtn.onclick = () => { if (currentEmailAccountId) openEmailAccountModal(currentEmailAccountId); };

    // Delete account btn
    const delBtn = document.getElementById('btnDeleteEmailAccount');
    if (delBtn) delBtn.onclick = () => { if (currentEmailAccountId) deleteEmailAccountById(currentEmailAccountId); };
  }

  function updateEmailSecurityBanner() {
    const banner = document.getElementById('emailSecurityBanner');
    const text = document.getElementById('emailSecurityText');
    if (!banner || !text) return;
    const acct = emailAccounts.find(a => a.id === currentEmailAccountId);
    if (!acct || acct.read_only) {
      banner.classList.remove('send-enabled');
      text.textContent = 'Read Only Mode \u2014 Cannot send emails. Enable Read Write mode to send.';
    } else {
      banner.classList.add('send-enabled');
      text.textContent = 'Send Mode \u2014 Emails are actually sent. Be careful.';
    }
  }

  async function loadEmailAccounts() {
    try {
      const userId = currentUser ? currentUser.id : '';
      const r = await fetch('/api/email/accounts?userId=' + encodeURIComponent(userId));
      const d = await r.json();
      emailAccounts = d.accounts || [];
      const select = document.getElementById('emailAccountSelect');
      if (emailAccounts.length === 0) {
        select.innerHTML = '<option value="">No accounts configured</option>';
        currentEmailAccountId = '';
      } else {
        select.innerHTML = emailAccounts.map(a => {
          let prefix = '';
          if (a.oauth_account_id) {
            const oa = oauthAccounts.find(o => o.id === a.oauth_account_id);
            if (oa) prefix = (oa.provider === 'google' ? '[G] ' : '[M] ');
          }
          return '<option value="' + escAttr(a.id) + '">' + esc(prefix + a.name) + ' (' + esc(a.email) + ')' + (a.read_only ? ' [READ ONLY]' : ' [READ WRITE]') + '</option>';
        }).join('');
      }
    } catch (e) {
      console.error('loadEmailAccounts error:', e);
    }
  }

  function updateComposeButton() {
    const btn = document.getElementById('btnCompose') || document.getElementById('btnEmailCompose');
    if (!btn) return;
    const account = emailAccounts.find(a => a.id === currentEmailAccountId);
    if (!account || account.read_only) {
      btn.disabled = false;
      btn.title = account ? 'Read Only Mode: Cannot send emails' : 'No account selected';
      btn.style.opacity = '0.5';
    } else {
      btn.disabled = false;
      btn.title = 'Compose email';
      btn.style.opacity = '';
    }
  }

  let cachedEmailsByFolder = {}; // folder -> { emails: [], loaded: count, hasMore: bool }
  let currentEmailFolder = 'INBOX';
  const EMAILS_PER_PAGE = 50;
  let emailCacheLoaded = false;

  async function loadCachedEmailsFromFs() {
    try {
      // Get folder from user's home group
      let groupFolder = null;

      if (currentUser?.home_group) {
        // Look up the folder from groupsMap using home_group JID
        groupFolder = groupsMap[currentUser.home_group]?.folder;
      }

      // Fallback: if user has a home_group but it's not in groupsMap yet
      if (!groupFolder && currentUser?.home_group) {
        // Fetch groups and find the one matching home_group
        try {
          const res = await fetch('/api/groups');
          const data = await res.json();
          const homeGroup = data.groups?.find(g => g.jid === currentUser.home_group);
          if (homeGroup) {
            groupFolder = homeGroup.folder;
            // Also update groupsMap for future use
            groupsMap[homeGroup.jid] = homeGroup;
          }
        } catch (e) {
          console.log('Failed to fetch groups for email cache');
        }
      }

      if (!groupFolder) {
        console.log('No group folder found for email cache');
        return;
      }

      console.log('Loading email cache from folder:', groupFolder);

      // Load the cache file directly
      const cacheRes = await fetch('/api/files/read?path=' + encodeURIComponent(groupFolder + '/email-cache/inbox.json'), {
        headers: { 'x-user-session': userSession() }
      });
      if (!cacheRes.ok) return;

      const result = await cacheRes.json();
      const cacheData = JSON.parse(result.content);
      if (cacheData.emails && Array.isArray(cacheData.emails)) {
        cachedEmailsByFolder['INBOX'] = {
          emails: cacheData.emails,
          loaded: cacheData.emails.length,
          hasMore: cacheData.emails.length >= 50,
          cachedAt: cacheData.fetchedAt
        };
        emailCacheLoaded = true;
        // Show cache status
        const statusEl = document.getElementById('emailCacheStatus');
        if (statusEl && cacheData.fetchedAt) {
          const d = new Date(cacheData.fetchedAt);
          statusEl.textContent = 'Cache from ' + d.toLocaleString() + ' - say "refresh email cache" in chat to update';
          statusEl.style.display = 'block';
        }
        console.log('Loaded', cacheData.emails.length, 'emails from cache');

        // Render immediately since we have cached emails
        renderEmailList(cachedEmailsByFolder['INBOX'].emails, 'INBOX');
      }
    } catch (e) {
      console.log('No cached emails found:', e);
    }
  }

  async function loadEmailInbox(folder, append) {
    if (!currentEmailAccountId) return;
    const inbox = document.getElementById('emailInbox');
    if (!inbox) return;

    const f = folder || 'INBOX';
    currentEmailFolder = f;

    // Check cache first (unless appending)
    if (!append && cachedEmailsByFolder[f]) {
      renderEmailList(cachedEmailsByFolder[f].emails, f);
      return;
    }

    if (!append) {
      inbox.innerHTML = '<div class="email-empty-state"><p>Loading...</p></div>';
    }

    try {
      const offset = append ? (cachedEmailsByFolder[f]?.emails.length || 0) : 0;
      const r = await fetch('/api/email/inbox?accountId=' + encodeURIComponent(currentEmailAccountId) + '&folder=' + encodeURIComponent(f) + '&limit=' + EMAILS_PER_PAGE + '&offset=' + offset, { headers: { 'x-user-session': userSession() } });
      const data = await r.json();
      const newEmails = data.emails || [];

      if (append && cachedEmailsByFolder[f]) {
        cachedEmailsByFolder[f].emails.push(...newEmails);
      } else {
        cachedEmailsByFolder[f] = { emails: newEmails, loaded: newEmails.length, hasMore: newEmails.length >= EMAILS_PER_PAGE };
      }

      // Update hasMore flag
      if (cachedEmailsByFolder[f]) {
        cachedEmailsByFolder[f].hasMore = newEmails.length >= EMAILS_PER_PAGE;
      }

      const countEl = document.getElementById('emailInboxCount');
      if (countEl && f === 'INBOX') countEl.textContent = cachedEmailsByFolder[f]?.emails.length > 0 ? cachedEmailsByFolder[f].emails.length : '';

      renderEmailList(cachedEmailsByFolder[f].emails, f);
    } catch (e) {
      console.error('loadEmailInbox error:', e);
      if (!append) inbox.innerHTML = '<div class="email-empty-state"><p>Failed to load emails</p></div>';
    }
  }

  function loadMoreEmails() {
    loadEmailInbox(currentEmailFolder, true);
  }

  function renderEmailList(emails, folder) {
    const inbox = document.getElementById('emailInbox');
    if (!inbox) return;
    if (emails.length === 0) {
      inbox.innerHTML = '<div class="email-empty-state"><svg width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24" style="opacity:0.3"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg><p>No emails found</p></div>';
      return;
    }
    // Store for old viewEmail modal compatibility
    inbox._emails = emails;
    let html = emails.map((em, i) => {
      const from = em.from || 'Unknown';
      const subject = em.subject || '(no subject)';
      const preview = (em.body || '').replace(/<[^>]*>/g, '').slice(0, 100);
      const d = em.date ? new Date(em.date) : null;
      const dateStr = d ? (isToday(d) ? d.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}) : d.toLocaleDateString([], {month:'short',day:'numeric'})) : '';
      return '<div class="email-row" onclick="UserDash.viewEmailInReader(' + i + ')">'
        + '<div class="email-row-from">' + esc(from) + '</div>'
        + '<div class="email-row-content">'
        + '<div class="email-row-subject">' + esc(subject) + '</div>'
        + '<div class="email-row-preview">' + esc(preview) + '</div>'
        + '</div>'
        + '<div class="email-row-date">' + esc(dateStr) + '</div>'
        + '</div>';
    }).join('');

    // Add "Load More" button if there are more emails
    const folderData = cachedEmailsByFolder[folder || currentEmailFolder];
    if (folderData?.hasMore) {
      html += '<div style="padding:16px;text-align:center">'
        + '<button class="btn btn-ghost" onclick="UserDash.loadMoreEmails()">Load More</button>'
        + '</div>';
    }

    inbox.innerHTML = html;
  }

  function isToday(d) {
    const t = new Date();
    return d.getDate() === t.getDate() && d.getMonth() === t.getMonth() && d.getFullYear() === t.getFullYear();
  }

  function filterEmailList(query) {
    const emails = cachedEmailsByFolder[currentEmailFolder]?.emails || [];
    if (!query) { renderEmailList(emails, currentEmailFolder); return; }
    const q = query.toLowerCase();
    const filtered = emails.filter(em =>
      (em.from || '').toLowerCase().includes(q) ||
      (em.subject || '').toLowerCase().includes(q) ||
      (em.body || '').toLowerCase().includes(q)
    );
    renderEmailList(filtered, currentEmailFolder);
  }

  function viewEmail(index) {
    const inbox = document.getElementById('emailInbox');
    const emails = inbox._emails || [];
    const email = emails[index];
    if (!email) return;
    document.getElementById('emailViewSubject').textContent = email.subject || '(no subject)';
    const date = new Date(email.date).toLocaleString();
    document.getElementById('emailViewMeta').innerHTML =
      '<div style="margin-bottom:4px"><strong>From:</strong> ' + esc(email.from) + '</div>'
      + '<div style="margin-bottom:4px"><strong>To:</strong> ' + esc(email.to) + '</div>'
      + '<div style="margin-bottom:12px;color:var(--text-tertiary);font-size:0.85rem">' + esc(date) + '</div>';
    document.getElementById('emailViewBody').innerHTML = email.body || '';
    document.getElementById('emailViewModal').classList.remove('hidden');
  }

  function closeEmailView() {
    document.getElementById('emailViewModal').classList.add('hidden');
  }

  async function viewEmailInReader(index) {
    const emails = cachedEmailsByFolder[currentEmailFolder]?.emails || [];
    if (!emails || !emails[index]) return;
    const em = emails[index];
    const panel = document.getElementById('emailReaderPanel');
    if (!panel) return;
    panel.classList.remove('hidden');
    document.getElementById('emailReaderSubject').textContent = em.subject || '(no subject)';
    const d = em.date ? new Date(em.date).toLocaleString() : '';
    document.getElementById('emailReaderMeta').innerHTML = '<div><strong>From:</strong> ' + esc(em.from || '') + '</div><div><strong>To:</strong> ' + esc(em.to || '') + '</div><div><strong>Date:</strong> ' + esc(d) + '</div>';

    // Show loading state
    const bodyEl = document.getElementById('emailReaderBody');
    bodyEl.textContent = 'Loading full message...';

    // Fetch full email if we only have a snippet (no full body)
    if (em.id && (!em.body || em.body.length < 200 || em.snippet)) {
      try {
        const account = emailAccounts.find(a => a.id === currentEmailAccountId);
        if (account) {
          const res = await fetch('/api/email/message?accountId=' + encodeURIComponent(account.id) + '&emailId=' + encodeURIComponent(em.id));
          if (res.ok) {
            const data = await res.json();
            if (data.email) {
              // Update the cached email with full body
              em.body = data.email.body;
              em.to = data.email.to;
            }
          }
        }
      } catch (e) {
        console.error('Failed to fetch full email:', e);
      }
    }

    bodyEl.innerHTML = em.body || '(no content)';
    document.querySelectorAll('.email-row').forEach((r, i) => r.classList.toggle('active', i === index));
  }

  function closeEmailReader() {
    const panel = document.getElementById('emailReaderPanel');
    if (panel) panel.classList.add('hidden');
    document.querySelectorAll('.email-row').forEach(r => r.classList.remove('active'));
  }

  function openEmailAccountModal(accountId) {
    const isEdit = !!accountId;
    const account = isEdit ? emailAccounts.find(a => a.id === accountId) : null;
    const isOAuth = account?.oauth_account_id != null;

    document.getElementById('emailAccountModalTitle').textContent = isOAuth ? 'Edit OAuth Email Account (Read Only Toggle Only)' : (isEdit ? 'Edit Email Account' : 'Add Email Account');
    document.getElementById('emailAccountEditId').value = accountId || '';
    if (isEdit) {
      if (account) {
        document.getElementById('emailAccountName').value = account.name;
        document.getElementById('emailAccountEmail').value = account.email;
        document.getElementById('emailImapHost').value = account.imap_host || '';
        document.getElementById('emailImapPort').value = account.imap_port || '993';
        document.getElementById('emailSmtpHost').value = account.smtp_host || '';
        document.getElementById('emailSmtpPort').value = account.smtp_port || '587';
        document.getElementById('emailUsername').value = account.username || '';
        document.getElementById('emailPassword').value = '';
        document.getElementById('emailUseTls').checked = !!account.use_tls;
        document.getElementById('emailReadOnly').checked = !!account.read_only;

        // Disable all fields except read_only toggle for OAuth accounts
        const isReadOnly = isOAuth;
        document.getElementById('emailAccountName').disabled = isReadOnly;
        document.getElementById('emailAccountEmail').disabled = isReadOnly;
        document.getElementById('emailImapHost').disabled = isReadOnly;
        document.getElementById('emailImapPort').disabled = isReadOnly;
        document.getElementById('emailSmtpHost').disabled = isReadOnly;
        document.getElementById('emailSmtpPort').disabled = isReadOnly;
        document.getElementById('emailUsername').disabled = isReadOnly;
        document.getElementById('emailPassword').disabled = isReadOnly;
        document.getElementById('emailPassword').parentElement.style.display = isOAuth ? 'none' : 'block';
        document.getElementById('emailUseTls').disabled = isReadOnly;
      }
    } else {
      // Enable all fields for new accounts
      document.getElementById('emailAccountName').disabled = false;
      document.getElementById('emailAccountEmail').disabled = false;
      document.getElementById('emailImapHost').disabled = false;
      document.getElementById('emailImapPort').disabled = false;
      document.getElementById('emailSmtpHost').disabled = false;
      document.getElementById('emailSmtpPort').disabled = false;
      document.getElementById('emailUsername').disabled = false;
      document.getElementById('emailPassword').disabled = false;
      document.getElementById('emailPassword').parentElement.style.display = 'block';
      document.getElementById('emailUseTls').disabled = false;
      document.getElementById('emailAccountName').value = '';
      document.getElementById('emailAccountEmail').value = '';
      document.getElementById('emailImapHost').value = '';
      document.getElementById('emailImapPort').value = '993';
      document.getElementById('emailSmtpHost').value = '';
      document.getElementById('emailSmtpPort').value = '587';
      document.getElementById('emailUsername').value = '';
      document.getElementById('emailPassword').value = '';
      document.getElementById('emailUseTls').checked = true;
      document.getElementById('emailReadOnly').checked = true;
    }
    updateReadOnlyLabel();
    document.getElementById('emailTestStatus').textContent = '';
    document.getElementById('emailAccountModal').classList.remove('hidden');
    setTimeout(() => document.getElementById('emailAccountName').focus(), 100);
  }

  function closeEmailAccountModal() {
    document.getElementById('emailAccountModal').classList.add('hidden');
  }

  function updateReadOnlyLabel() {
    const readOnly = document.getElementById('emailReadOnly').checked;
    const status = document.getElementById('emailReadOnlyStatus');
    const warning = document.getElementById('emailReadOnlyWarning');
    if (readOnly) {
      status.textContent = 'READ ONLY - Sending disabled';
      status.style.color = 'var(--accent, #10b981)';
      warning.style.display = 'none';
    } else {
      status.textContent = 'SEND ENABLED - AI can send emails';
      status.style.color = 'var(--danger, #ef4444)';
      warning.style.display = '';
    }
  }

  async function saveEmailAccount() {
    const editId = document.getElementById('emailAccountEditId').value;
    const name = document.getElementById('emailAccountName').value.trim();
    const email = document.getElementById('emailAccountEmail').value.trim();
    const imapHost = document.getElementById('emailImapHost').value.trim();
    const imapPort = parseInt(document.getElementById('emailImapPort').value, 10);
    const smtpHost = document.getElementById('emailSmtpHost').value.trim();
    const smtpPort = parseInt(document.getElementById('emailSmtpPort').value, 10);
    const username = document.getElementById('emailUsername').value.trim();
    const password = document.getElementById('emailPassword').value;
    const useTls = document.getElementById('emailUseTls').checked;
    const readOnly = document.getElementById('emailReadOnly').checked;

    // Check if this is an OAuth account
    const existingAccount = editId ? emailAccounts.find(a => a.id === editId) : null;
    const isOAuth = existingAccount?.oauth_account_id != null;

    // For OAuth accounts, only validate read_only field
    if (isOAuth) {
      // Confirmation dialog when enabling send for OAuth
      if (!readOnly) {
        if (!confirm('Are you sure? This will allow the AI to send emails from this OAuth account.')) {
          document.getElementById('emailReadOnly').checked = true;
          updateReadOnlyLabel();
          return;
        }
      }

      // Only send read_only update for OAuth accounts
      try {
        await fetch('/api/email/accounts/' + encodeURIComponent(editId), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ read_only: readOnly })
        });
        toast('Account updated', 'success');
        closeEmailAccountModal();
        loadEmailView();
      } catch {
        toast('Failed to update account', 'error');
      }
      return;
    }

    // Regular IMAP/SMTP account validation
    if (!name || !email || !imapHost || !smtpHost || !username) {
      toast('Please fill in all required fields', 'warning');
      return;
    }
    if (!editId && !password) {
      toast('Password is required', 'warning');
      return;
    }

    // Confirmation dialog when enabling send
    if (!readOnly) {
      if (!confirm('Are you sure? This will allow the AI to send emails from this account.')) {
        document.getElementById('emailReadOnly').checked = true;
        updateReadOnlyLabel();
        return;
      }
    }

    const body = {
      name, email, imap_host: imapHost, imap_port: imapPort,
      smtp_host: smtpHost, smtp_port: smtpPort,
      username, use_tls: useTls, read_only: readOnly,
      user_id: currentUser ? currentUser.id : null,
    };
    if (password) body.password = password;

    try {
      if (editId) {
        await fetch('/api/email/accounts/' + encodeURIComponent(editId), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        toast('Account updated', 'success');
      } else {
        body.password = password;
        await fetch('/api/email/accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        toast('Account added', 'success');
      }
      closeEmailAccountModal();
      loadEmailView();
    } catch {
      toast('Failed to save account', 'error');
    }
  }

  async function deleteEmailAccountById(id) {
    if (!confirm('Delete this email account?')) return;
    try {
      await fetch('/api/email/accounts/' + encodeURIComponent(id), { method: 'DELETE' });
      toast('Account deleted', 'success');
      if (currentEmailAccountId === id) currentEmailAccountId = '';
      loadEmailView();
    } catch {
      toast('Failed to delete account', 'error');
    }
  }

  async function testEmailConnection() {
    const editId = document.getElementById('emailAccountEditId').value;
    if (!editId) {
      toast('Save the account first, then test', 'warning');
      return;
    }
    const status = document.getElementById('emailTestStatus');
    status.textContent = 'Testing...';
    status.style.color = '';
    try {
      const r = await fetch('/api/email/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: editId })
      });
      const d = await r.json();
      const imapOk = d.imap && d.imap.ok;
      const smtpOk = d.smtp && d.smtp.ok;
      if (imapOk && smtpOk) {
        status.textContent = 'IMAP + SMTP: Connected';
        status.style.color = 'var(--accent, #10b981)';
      } else {
        const errors = [];
        if (!imapOk) errors.push('IMAP: ' + (d.imap?.error || 'failed'));
        if (!smtpOk) errors.push('SMTP: ' + (d.smtp?.error || 'failed'));
        status.textContent = errors.join(' | ');
        status.style.color = 'var(--danger, #ef4444)';
      }
    } catch {
      status.textContent = 'Test failed';
      status.style.color = 'var(--danger, #ef4444)';
    }
  }

  function openComposeModal() {
    const account = emailAccounts.find(a => a.id === currentEmailAccountId);
    if (!account) { toast('Select an account first', 'warning'); return; }
    if (account.read_only) { toast('Read Only Mode: Cannot send emails from this account.', 'warning'); }
    document.getElementById('composeEmailTo').value = '';
    document.getElementById('composeEmailSubject').value = '';
    document.getElementById('composeEmailBody').value = '';
    document.getElementById('emailComposeModal').classList.remove('hidden');
    setTimeout(() => document.getElementById('composeEmailTo').focus(), 100);
  }

  function closeComposeModal() {
    document.getElementById('emailComposeModal').classList.add('hidden');
  }

  async function sendEmailFromCompose() {
    const to = document.getElementById('composeEmailTo').value.trim();
    const subject = document.getElementById('composeEmailSubject').value.trim();
    const body = document.getElementById('composeEmailBody').value.trim();
    if (!to || !subject) { toast('To and Subject are required', 'warning'); return; }
    try {
      const r = await fetch('/api/email/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: currentEmailAccountId, to, subject, body })
      });
      const d = await r.json();
      if (d.ok) {
        toast('Email sent', 'success');
        closeComposeModal();
      } else {
        toast(d.error || 'Failed to send email', 'error');
      }
    } catch {
      toast('Failed to send email', 'error');
    }
  }

  // --- Vault ---

  // --- Heartbeat ---

  async function loadHeartbeat() {
    if (!currentUser) return;
    try {
      const r = await fetch('/api/users/' + currentUser.id + '/heartbeat');
      const d = await r.json();
      const editor = document.getElementById('heartbeatEditor');
      if (editor) editor.value = d.content || '';
      const toggle = document.getElementById('heartbeatToggle');
      if (toggle) toggle.checked = !!d.enabled;
      const modelSel = document.getElementById('heartbeatModelSelect');
      if (modelSel) {
        if (d.model) modelSel.value = d.model;
        await refreshModelDropdowns();
        if (d.model) modelSel.value = d.model;
      }
      const status = document.getElementById('heartbeatStatus');
      if (status) {
        if (d.enabled && d.lastRun) {
          const ago = Math.round((Date.now() - new Date(d.lastRun).getTime()) / 60000);
          status.textContent = 'Last run: ' + (ago < 1 ? 'just now' : ago + 'm ago');
        } else if (d.enabled) {
          status.textContent = 'Enabled — waiting for first run';
        } else {
          status.textContent = 'Disabled';
        }
      }
    } catch (e) {
      console.error('Failed to load heartbeat:', e);
    }
  }

  async function saveHeartbeat() {
    if (!currentUser) return;
    const editor = document.getElementById('heartbeatEditor');
    const toggle = document.getElementById('heartbeatToggle');
    const modelSel = document.getElementById('heartbeatModelSelect');
    if (!editor) return;
    try {
      await fetch('/api/users/' + currentUser.id + '/heartbeat', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: editor.value,
          enabled: toggle ? toggle.checked : false,
          model: modelSel?.value,
        }),
      });
      toast('Heartbeat saved', 'success');
      loadHeartbeat(); // refresh status
    } catch (e) {
      toast('Failed to save heartbeat', 'error');
    }
  }

  // --- Vault ---

  async function loadVault() {
    try {
      const r = await fetch(fileUrl('/api/vault'));
      const d = await r.json();
      renderVaultList(d.entries || []);
    } catch {
      document.getElementById('vaultList').innerHTML = '<div class="empty-state"><p class="empty-title">Unable to load vault</p></div>';
    }
  }

  let currentVaultId = null;
  let currentVaultStatus = null;

  function renderVaultList(entries) {
    const el = document.getElementById('vaultList');
    document.getElementById('vaultDetail').classList.add('hidden');
    currentVaultId = null;
    if (!entries || entries.length === 0) {
      el.innerHTML = '<div class="empty-state"><p class="empty-title">No scrubbed files yet</p></div>';
      return;
    }
    el.innerHTML = entries.map(e => {
      const date = new Date(e.scrubDate).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      return `<div class="vault-entry" onclick="UserDash.viewVaultEntry('${escAttr(e.id)}', this)">
        <svg class="vault-entry-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>
        <div class="vault-entry-info">
          <span class="vault-entry-name">${esc(e.originalName || e.id)}</span>
          <span class="vault-entry-meta">${date}</span>
        </div>
        <span class="vault-entry-status">${esc(e.status || 'scrubbed')}</span>
      </div>`;
    }).join('');
  }

  async function viewVaultEntry(id, el) {
    currentVaultId = id;
    const detail = document.getElementById('vaultDetail');
    detail.classList.remove('hidden');

    document.querySelectorAll('.vault-entry').forEach(e => e.classList.remove('selected'));
    if (el) el.classList.add('selected');

    const [scrubRes, mapRes] = await Promise.allSettled([
      fetch(fileUrl('/api/vault/' + encodeURIComponent(id) + '/scrubbed')).then(r => r.json()),
      fetch(fileUrl('/api/vault/' + encodeURIComponent(id) + '/mapping')).then(r => r.json()),
    ]);

    if (scrubRes.status === 'fulfilled' && scrubRes.value.content) {
      const d = scrubRes.value;
      currentVaultStatus = d.entry.status || 'scrubbed';
      document.getElementById('vaultDetailTitle').textContent = d.entry.originalName;
      vaultRawContent = d.content;
      await loadVaultDictionary();
      reHighlightVaultContent();
      // Disable delete until restored
      const delBtn = document.getElementById('btnVaultDelete');
      delBtn.disabled = currentVaultStatus === 'scrubbed';
      delBtn.title = currentVaultStatus === 'scrubbed' ? 'Restore the file first before removing' : '';
    } else {
      document.getElementById('vaultDetailTitle').textContent = '';
      document.getElementById('vaultScrubbedContent').innerHTML = '<p style="color:var(--text-secondary)">Scrubbed content not available.</p>';
    }

    if (mapRes.status === 'fulfilled' && mapRes.value.mapping) {
      const rows = Object.entries(mapRes.value.mapping).map(([ph, val]) =>
        `<div class="vault-mapping-row"><span class="vault-mapping-ph">${esc(ph)}</span><span class="vault-mapping-val">${esc(val)}</span></div>`
      ).join('');
      document.getElementById('vaultMappingContent').innerHTML = rows || '<p style="color:var(--text-secondary)">No mappings</p>';
    } else {
      document.getElementById('vaultMappingContent').innerHTML = '<p style="color:var(--text-secondary)">Mapping not available.</p>';
    }

    showVaultTab('scrubbed');
  }

  function showVaultTab(tab) {
    document.querySelectorAll('.vault-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
    document.getElementById('vaultScrubbedContent').classList.toggle('hidden', tab !== 'scrubbed');
    document.getElementById('vaultMappingContent').classList.toggle('hidden', tab !== 'mapping');
  }

  async function restoreVaultEntry() {
    if (!currentVaultId) return;
    if (!confirm('Restore original file? This will put back the unscrubbed version.')) return;
    try {
      await fetch(fileUrl('/api/vault/' + encodeURIComponent(currentVaultId) + '/recombine'), { method: 'POST' });
      toast('File restored', 'success');
      loadVault();
    } catch {
      toast('Restore failed', 'error');
    }
  }

  async function deleteVaultEntry() {
    if (!currentVaultId) return;
    if (!confirm('Remove this vault entry? The mapping will be permanently deleted.')) return;
    try {
      await fetch(fileUrl('/api/vault/' + encodeURIComponent(currentVaultId)), { method: 'DELETE' });
      toast('Vault entry removed', 'success');
      loadVault();
    } catch {
      toast('Remove failed', 'error');
    }
  }

  function closeVaultDetail() {
    document.getElementById('vaultDetail').classList.add('hidden');
    document.querySelectorAll('.vault-entry').forEach(e => e.classList.remove('selected'));
    currentVaultId = null;
  }

  // --- Vault Dictionary Quick-Add ---

  let vaultDictionary = null;
  let vaultRawContent = ''; // Raw scrubbed content for re-highlighting

  async function loadVaultDictionary() {
    if (vaultDictionary) return vaultDictionary;
    try {
      const r = await fetch(fileUrl('/api/vault/dictionary'));
      vaultDictionary = await r.json();
    } catch {
      vaultDictionary = {};
    }
    return vaultDictionary;
  }

  async function addToDictionary(word) {
    word = word.trim();
    if (!word || word.length < 2) { toast('Word too short', 'warning'); return; }
    const dict = await loadVaultDictionary();
    if (!dict.custom) dict.custom = [];
    const lower = word.toLowerCase();
    if (dict.custom.some(w => w.toLowerCase() === lower)) { toast('Already in dictionary', 'info'); return; }
    dict.custom.push(word);
    try {
      await fetch(fileUrl('/api/vault/dictionary'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(dict),
      });
      vaultDictionary = dict;
      toast('Added "' + word + '" to dictionary', 'success');
      // Re-render with live highlighting
      reHighlightVaultContent();
    } catch {
      toast('Failed to update dictionary', 'error');
    }
  }

  function reHighlightVaultContent() {
    if (!vaultRawContent || !vaultDictionary) return;
    let html = esc(vaultRawContent);
    // Highlight existing placeholders
    html = html.replace(/\[([A-Z_]+_\d+)\]/g, '<span class="ph-highlight">[$1]</span>');
    // Highlight dictionary matches (show what would be scrubbed on next run)
    const allWords = [];
    for (const cat of Object.values(vaultDictionary)) {
      if (Array.isArray(cat)) allWords.push(...cat);
    }
    if (allWords.length) {
      const escaped = allWords.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(w => w.length >= 2);
      if (escaped.length) {
        const re = new RegExp('\\b(' + escaped.join('|') + ')\\b', 'gi');
        html = html.replace(re, '<span class="dict-match-highlight">$1</span>');
      }
    }
    document.getElementById('vaultScrubbedContent').innerHTML = html;
  }

  // Wire up selection-based quick-add
  function setupVaultDictListeners() {
    const content = document.getElementById('vaultScrubbedContent');
    content.addEventListener('mouseup', function() {
      const sel = window.getSelection();
      const text = sel ? sel.toString().trim() : '';
      if (text && text.length >= 2 && text.length < 60 && !/\s{2,}/.test(text)) {
        document.getElementById('vaultDictInput').value = text;
      }
    });
    document.getElementById('btnVaultDictAdd').addEventListener('click', () => {
      const inp = document.getElementById('vaultDictInput');
      addToDictionary(inp.value);
      inp.value = '';
    });
    document.getElementById('vaultDictInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        addToDictionary(e.target.value);
        e.target.value = '';
      }
    });
  }

  // --- Notifications (SSE with polling fallback) ---

  let notifPollTimer = null;
  let sseWorking = false;

  function connectSSE() {
    if (!currentUser) return;
    if (sseSource) sseSource.close();
    sseWorking = false;

    const sessionToken = localStorage.getItem('dockbox-user-session') || '';
    const url = '/api/users/' + encodeURIComponent(currentUser.id) + '/notifications?usersession=' + encodeURIComponent(sessionToken);
    sseSource = new EventSource(url);

    sseSource.onopen = () => {
      sseWorking = true;
      // SSE connected — stop polling fallback immediately
      if (notifPollTimer) { clearInterval(notifPollTimer); notifPollTimer = null; }
    };

    sseSource.onmessage = (event) => {
      try {
        sseWorking = true;
        const data = JSON.parse(event.data);
        if (data.type === 'connected') return;
        showNotification(data);
      } catch {}
    };

    sseSource.onerror = () => {
      sseSource.close();
      sseSource = null;
      // Start polling fallback if SSE fails
      if (!notifPollTimer) startNotifPolling();
      // Try SSE again after 30s
      setTimeout(() => {
        if (currentUser) connectSSE();
      }, 30000);
    };
  }

  function startNotifPolling() {
    if (notifPollTimer || !currentUser) return;
    notifPollTimer = setInterval(pollNotifQueue, 3000);
  }

  async function pollNotifQueue() {
    if (!currentUser) return;
    try {
      const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/notifications/poll');
      if (!r.ok) return;
      const d = await r.json();
      if (d.notifications && d.notifications.length > 0) {
        for (const n of d.notifications) {
          showNotification(n);
        }
      }
    } catch {}
  }

  function startNotifListPolling() {
    fetchNotifications();
    setInterval(fetchNotifications, 30000);
  }

  function showNotification(data) {
    lastNotifType = data.type || '';

      if (data.type === 'alarm') { showAlarmRinging(data.taskId, data.message, '', data.sound || 'default'); return; }

    // Store notification in dropdown — skip chat_complete when user is on chat page
    const skipStore = data.type === 'chat_complete' && currentView === 'chat' && !document.hidden;
    // Show intermediate agent updates as toasts
    if (data.type === 'chat_stream' && data.message) {
      toast(data.message, 'info', 4000);
      return;
    }
    if (!skipStore && (data.type === 'ping' || data.type === 'work_task' || data.type === 'task' || data.type === 'chat_complete')) {
      var notifMsg = data.from ? '[From ' + data.from + '] ' + (data.message || '') : (data.message || '');
      notifications.unshift({
        id: 'n-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
        type: data.type,
        message: notifMsg,
        timestamp: new Date().toISOString(),
        read: false,
      });
      // Toast for work tasks and scheduled task completions
      if (data.type === 'work_task' || data.type === 'task') {
        toast(notifMsg, 'info', 5000);
      }
      if (notifications.length > 50) notifications.length = 50;
      renderNotifDropdown();
    }

    // Update badge count = unread notifications + unread chat messages
    const unreadNotifs = notifications.filter(n => !n.read).length;
    const unreadChats = Object.values(unreadSessions).reduce((a, b) => a + b, 0);
    notifCount = unreadNotifs + unreadChats;
    updateNotifBadge();

    // Toast for pings only (not chat messages — those are already visible)
    if (data.type === 'ping') {
      const pingMsg = data.from ? 'Ping from ' + data.from + ': ' + (data.message || '') : (data.message || 'You were pinged!');
      toast(pingMsg, 'error', 8000);
    }

    // Auto-refresh views
    if (data.type === 'work_task' && currentView === 'projects') loadProjects();
    if (data.type === 'chat_complete' && currentView === 'chat') pollChat();

    // Skip browser notification for chat messages when user is on the chat page
    const shouldNotify = data.type !== 'chat_complete' || (document.hidden && currentView !== 'chat');
    if (shouldNotify && Notification.permission === 'granted') {
      try {
        const titles = { chat_complete: 'Message received', work_task: 'New task', task: 'Task completed', ping: 'Ping' };
        const title = titles[data.type] || 'Warden';
        const reg = navigator.serviceWorker?.controller ? navigator.serviceWorker.ready : null;
        const notifTag = data.id || data.taskId || 'notif-' + Date.now();
        if (reg) {
          reg.then(r => r.showNotification(title, {
            body: data.message || 'New notification',
            tag: notifTag,
            vibrate: [200, 100, 200],
            data: { type: data.type },
          })).catch(() => {});
        } else {
          new Notification(title, { body: data.message || 'New notification', tag: notifTag });
        }
      } catch {}
    } else if (Notification.permission === 'default') {
      Notification.requestPermission();
    }
  }

  function updateNotifBadge() {
    const badge = document.getElementById('notifBadge');
    if (!badge) return;
    if (notifCount > 0) {
      badge.textContent = notifCount > 99 ? '99+' : notifCount;
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  }

  function clearNotifications() {
    markAllNotifRead();
    notifications.forEach(function(n) { n.read = true; });
    // Reset chat unreads too
    var now = new Date().toISOString();
    var sessions = currentUser?.allowed_sessions || [];
    for (var i = 0; i < sessions.length; i++) {
      lastSeenTimestamps[sessions[i]] = now;
      unreadSessions[sessions[i]] = 0;
    }
    localStorage.setItem('dockbox-last-seen', JSON.stringify(lastSeenTimestamps));
    notifCount = 0;
    updateNotifBadge();
    updateSessionUnreadDots();
    renderNotifDropdown();
  }

  // --- Quick Actions ---

  const QUICK_ACTIONS = [
    // --- Review & Understand ---
    { id: 'analyze_email', name: 'Understand an Email', icon: '\u{1F4E7}', category: 'Review',
      desc: 'Break down an email \u2014 what they want, what to do, and how to reply.',
      fields: [{ label: 'Paste the email', placeholder: 'Paste the email here...', type: 'textarea' }],
      template: 'Analyze this email. Tell me: 1) What they\'re asking for, 2) What I need to do, 3) Any deadlines or expectations, 4) Suggest a reply.\n\n{0}' },

    { id: 'analyze_meeting', name: 'Meeting Notes to To-Dos', icon: '\u{1F4CB}', category: 'Review',
      desc: 'Turn messy meeting notes into clear action items and decisions.',
      fields: [{ label: 'Meeting notes', placeholder: 'Paste your notes or what you remember...', type: 'textarea' }],
      template: 'Go through these meeting notes and pull out: 1) Decisions that were made, 2) Who needs to do what and by when, 3) Questions still open, 4) A quick summary.\n\n{0}' },

    { id: 'compare_options', name: 'Compare Options', icon: '\u2696\uFE0F', category: 'Review',
      desc: 'Help me decide between two choices with pros, cons, and a recommendation.',
      fields: [
        { label: 'Option A', placeholder: 'First choice...', type: 'text' },
        { label: 'Option B', placeholder: 'Second choice...', type: 'text' },
        { label: 'What is this for?', placeholder: 'What are you trying to decide?', type: 'text' }
      ],
      template: 'Help me choose between {0} and {1} for {2}. List the pros and cons of each, the key differences, and give me a clear recommendation with your reasoning.' },

    { id: 'summarize', name: 'Summarize This', icon: '\u{1F4DD}', category: 'Review',
      desc: 'Get a short summary of any long document, article, or text.',
      fields: [
        { label: 'Content to summarize', placeholder: 'Paste the content...', type: 'textarea' },
        { label: 'How long?', placeholder: 'e.g., 3 sentences, a few bullet points, 1 paragraph', type: 'text' }
      ],
      template: 'Summarize this in {1}. Keep the most important points.\n\n{0}' },

    { id: 'analyze_risk', name: 'What Could Go Wrong?', icon: '\u26A0\uFE0F', category: 'Review',
      desc: 'Identify potential problems with a plan and how to avoid them.',
      fields: [{ label: 'Your plan or situation', placeholder: 'Describe what you\'re planning to do...', type: 'textarea' }],
      template: 'Look at this plan and tell me what could go wrong. For each risk, tell me how likely it is, how bad it would be, and what I can do to prevent it.\n\n{0}' },

    // --- Write ---
    { id: 'write_email', name: 'Write an Email', icon: '\u2709\uFE0F', category: 'Write',
      desc: 'Draft a professional email \u2014 just tell me who and what about.',
      fields: [
        { label: 'Who is it to?', placeholder: 'e.g., a client, my boss, a supplier...', type: 'text' },
        { label: 'What about?', placeholder: 'What do you need to say?', type: 'text' },
        { label: 'Key details', placeholder: 'Any specific points to include?', type: 'textarea' }
      ],
      template: 'Write a professional email to {0}.\n\nAbout: {1}\n\nInclude these points:\n{2}\n\nKeep it clear, polite, and to the point.' },

    { id: 'rewrite', name: 'Improve My Writing', icon: '\u2728', category: 'Write',
      desc: 'Make text sound better \u2014 more professional, clearer, or friendlier.',
      fields: [
        { label: 'Your text', placeholder: 'Paste what you wrote...', type: 'textarea' },
        { label: 'How should it sound?', placeholder: 'e.g., more professional, simpler, friendlier', type: 'text' }
      ],
      template: 'Rewrite this to sound {1}. Keep the same meaning but make it better.\n\n{0}' },

    { id: 'write_letter', name: 'Write a Letter', icon: '\u{1F4C3}', category: 'Write',
      desc: 'Draft a formal letter \u2014 business, complaint, thank you, etc.',
      fields: [
        { label: 'Type of letter', placeholder: 'e.g., complaint, thank you, request, cover letter...', type: 'text' },
        { label: 'Who is it to?', placeholder: 'Company or person...', type: 'text' },
        { label: 'Details', placeholder: 'What should it say?', type: 'textarea' }
      ],
      template: 'Write a {0} letter to {1}.\n\nDetails:\n{2}\n\nMake it professional and properly formatted.' },

    { id: 'write_post', name: 'Write a Post', icon: '\u{1F4F0}', category: 'Write',
      desc: 'Write a blog post, social media update, or article.',
      fields: [
        { label: 'Topic', placeholder: 'What should it be about?', type: 'text' },
        { label: 'Who is it for?', placeholder: 'Your audience...', type: 'text' },
        { label: 'Main points', placeholder: 'Key things to cover...', type: 'textarea' }
      ],
      template: 'Write a post about {0} for {1}.\n\nMain points:\n{2}\n\nMake it engaging and easy to read.' },

    // --- Research ---
    { id: 'research_topic', name: 'Research Something', icon: '\u{1F50D}', category: 'Research',
      desc: 'Get a thorough summary on any topic with key facts.',
      fields: [
        { label: 'What to research', placeholder: 'What do you want to know about?', type: 'text' },
        { label: 'Anything specific?', placeholder: 'Any particular questions or angles?', type: 'textarea' }
      ],
      template: 'Research {0} for me. Cover the basics, current situation, important facts, and different viewpoints.\n\nSpecific questions:\n{1}' },

    { id: 'research_company', name: 'Look Up a Company', icon: '\u{1F3E2}', category: 'Research',
      desc: 'Get background on a company \u2014 what they do, key people, recent news.',
      fields: [{ label: 'Company name', placeholder: 'Which company?', type: 'text' }],
      template: 'Research {0}. Tell me: what they do, who runs it, how big they are, recent news, and anything else important to know.' },

    { id: 'explain_topic', name: 'Explain Something to Me', icon: '\u{1F4DA}', category: 'Research',
      desc: 'Get a clear explanation of any topic at your level.',
      fields: [
        { label: 'What do you want explained?', placeholder: 'Topic or question...', type: 'text' },
        { label: 'How familiar are you?', placeholder: 'e.g., total beginner, know a little, very familiar', type: 'text' }
      ],
      template: 'Explain {0} to me. My level: {1}.\n\nStart with the basics, then go deeper. Use examples and plain language.' },

    { id: 'extract_key_points', name: 'Pull Out Key Points', icon: '\u{1F4A1}', category: 'Research',
      desc: 'Extract the important takeaways from any document or article.',
      fields: [{ label: 'Content', placeholder: 'Paste the article, document, or notes...', type: 'textarea' }],
      template: 'Read through this and give me:\n1) The main points (bullet points)\n2) Anything surprising or important\n3) Key quotes if any\n4) What I should do with this information\n\n{0}' },

    // --- Business ---
    { id: 'draft_proposal', name: 'Draft a Proposal', icon: '\u{1F4C4}', category: 'Business',
      desc: 'Create a business proposal for a client or project.',
      fields: [
        { label: 'Client or project', placeholder: 'Who is this for?', type: 'text' },
        { label: 'What are you proposing?', placeholder: 'Describe the work or offer...', type: 'textarea' },
        { label: 'Budget/timeline', placeholder: 'Any pricing or deadlines?', type: 'text' }
      ],
      template: 'Draft a business proposal for {0}.\n\nWhat we\'re proposing:\n{1}\n\nBudget/timeline: {2}\n\nInclude: overview, what we\'ll deliver, timeline, pricing, and next steps.' },

    { id: 'draft_invoice', name: 'Create an Invoice', icon: '\u{1F4B0}', category: 'Business',
      desc: 'Generate an invoice for a client with line items and totals.',
      fields: [
        { label: 'Client name', placeholder: 'Who to bill?', type: 'text' },
        { label: 'Work done', placeholder: 'Describe the items or services...', type: 'textarea' },
        { label: 'Rates/amounts', placeholder: 'Hourly rate, per item, or flat fee...', type: 'text' }
      ],
      template: 'Create an invoice for {0}.\n\nWork:\n{1}\n\nRates: {2}\n\nInclude line items, subtotal, tax, and total. Format it professionally.' },

    { id: 'swot', name: 'Strengths & Weaknesses', icon: '\u{1F4CA}', category: 'Business',
      desc: 'Analyze the strengths, weaknesses, opportunities and threats of something.',
      fields: [
        { label: 'What to analyze', placeholder: 'Your business, a product, an idea...', type: 'text' },
        { label: 'Background', placeholder: 'Any context that helps...', type: 'textarea' }
      ],
      template: 'Do a strengths and weaknesses analysis for {0}.\n\nBackground: {1}\n\nCover: Strengths, Weaknesses, Opportunities, and Threats. Give specific points for each and end with recommendations.' },

    { id: 'draft_contract', name: 'Draft an Agreement', icon: '\u{1F4DD}', category: 'Business',
      desc: 'Create a basic agreement or contract between two parties.',
      fields: [
        { label: 'Type', placeholder: 'e.g., service agreement, partnership, NDA...', type: 'text' },
        { label: 'Between who?', placeholder: 'e.g., My Company and Client Name', type: 'text' },
        { label: 'Key terms', placeholder: 'What should it cover?', type: 'textarea' }
      ],
      template: 'Draft a {0} between {1}.\n\nKey terms:\n{2}\n\nMake it professional and cover the important legal basics. Note this is a draft and should be reviewed by a lawyer.' },

    // --- Planning ---
    { id: 'brainstorm', name: 'Brainstorm Ideas', icon: '\u{1F9E0}', category: 'Planning',
      desc: 'Generate a list of creative ideas for any challenge.',
      fields: [
        { label: 'What do you need ideas for?', placeholder: 'Describe the challenge...', type: 'textarea' },
        { label: 'Any limits?', placeholder: 'Budget, timeline, resources...', type: 'text' }
      ],
      template: 'Give me 10 ideas for:\n{0}\n\nLimitations: {1}\n\nFor each idea: a short name, what it is, why it could work, and how hard it would be (Easy/Medium/Hard).' },

    { id: 'project_plan', name: 'Make a Project Plan', icon: '\u{1F5D3}\uFE0F', category: 'Planning',
      desc: 'Break a big project into phases, steps, and deadlines.',
      fields: [
        { label: 'Project', placeholder: 'What\'s the project?', type: 'text' },
        { label: 'Details', placeholder: 'What needs to happen? Any deadlines?', type: 'textarea' }
      ],
      template: 'Create a project plan for {0}.\n\nDetails:\n{1}\n\nBreak it into phases with steps, who does what, and suggested timeline.' },

    { id: 'presentation', name: 'Presentation Outline', icon: '\u{1F3A4}', category: 'Planning',
      desc: 'Create a slide-by-slide outline for a presentation.',
      fields: [
        { label: 'Topic', placeholder: 'What\'s the presentation about?', type: 'text' },
        { label: 'Audience', placeholder: 'Who are you presenting to?', type: 'text' },
        { label: 'How long?', placeholder: 'e.g., 10 minutes, 30 minutes', type: 'text' }
      ],
      template: 'Create a presentation outline for a {2} talk about {0} for {1}.\n\nGive me: slide titles, key points for each slide, and notes on what to say.' },

    { id: 'checklist', name: 'Make a Checklist', icon: '\u2705', category: 'Planning',
      desc: 'Turn any task into a step-by-step checklist.',
      fields: [{ label: 'What needs to get done?', placeholder: 'Describe the task...', type: 'textarea' }],
      template: 'Create a detailed step-by-step checklist for:\n{0}\n\nMake sure nothing is missed. Order the steps logically.' },

    // --- Teams ---
    { id: 'start_team', name: 'Start a Team', icon: '\u{1F465}', category: 'Teams',
      desc: 'Get multiple assistants working together on a big task \u2014 each handles a piece.',
      fields: [
        { label: 'What needs to get done?', placeholder: 'Describe the overall task or project...', type: 'textarea' },
        { label: 'How many helpers?', placeholder: 'e.g., 3, 5 (each one focuses on a different part)', type: 'text' }
      ],
      template: 'I need a team of {1} assistants to work together on this:\n\n{0}\n\nGive each one a clear role and tell them how to coordinate. Then get started.' },

    { id: 'web_research_team', name: 'Research Team', icon: '\u{1F310}', category: 'Teams',
      desc: 'Send out a team to research a topic across the web and bring back a report.',
      fields: [
        { label: 'What to research', placeholder: 'Topic or question...', type: 'text' },
        { label: 'Where to look', placeholder: 'Any specific websites? Or just "search everywhere"', type: 'textarea' }
      ],
      template: 'Research {0} thoroughly.\n\nPlaces to check:\n{1}\n\nVisit each source, gather the relevant information, and compile everything into one clear report.' },

    // --- Code (review_code and explain_code adapted from Fabric patterns by danielmiessler) ---
    { id: 'code_review', name: 'Code Review', icon: '\u{1F50D}', category: 'Code',
      desc: 'Principal engineer-level review for correctness, security, performance, and style.',
      fields: [{ label: 'Paste the code', placeholder: 'Paste code here...', type: 'textarea' }, { label: 'Language / context', placeholder: 'e.g. TypeScript, React component, API endpoint', type: 'text' }],
      template: 'You are a Principal Software Engineer renowned for meticulous, constructive code reviews.\n\nReview this {1} code systematically:\n\n1. **Correctness** \u2014 logic errors, off-by-one, race conditions, incorrect API usage\n2. **Security** \u2014 injection, XSS, auth bypass, secrets exposure, OWASP Top 10\n3. **Performance** \u2014 unnecessary allocations, N+1 queries, blocking I/O, algorithmic complexity\n4. **Readability & Maintainability** \u2014 naming, structure, single responsibility, dead code\n5. **Best Practices & Idiomatic Style** \u2014 language conventions, modern syntax, proper error handling\n6. **Edge Cases** \u2014 null/undefined, empty inputs, boundary values, concurrency\n\nFor each finding give: the original code snippet, suggested improvement, and rationale. Prioritize by severity (critical > high > medium > low). End with an overall assessment.\n\n```\n{0}\n```' },
    { id: 'code_explain', name: 'Explain Code', icon: '\u{1F4D6}', category: 'Code',
      desc: 'Break down code, config, or tool output in plain English.',
      fields: [{ label: 'Paste the code', placeholder: 'Paste code, config, error output...', type: 'textarea' }],
      template: 'You are an expert at explaining code, documentation, configuration, and security tool output to people of varying technical backgrounds.\n\nAnalyze the following and provide:\n\n1. **EXPLANATION** \u2014 a plain-English walkthrough of what this does, step by step. Cover inputs, outputs, control flow, and side effects.\n2. **KEY CONCEPTS** \u2014 any patterns, algorithms, or techniques used and why they matter.\n3. **SECURITY IMPLICATIONS** \u2014 any security-relevant aspects (auth, data handling, permissions, network calls).\n4. **DEPENDENCIES** \u2014 what this relies on and what relies on it.\n\nUse clear, jargon-free language. When you must use a technical term, briefly define it.\n\n```\n{0}\n```' },
    { id: 'code_refactor', name: 'Refactor Code', icon: '\u{267B}\u{FE0F}', category: 'Code',
      desc: 'Improve code structure and clarity while preserving exact behavior.',
      fields: [{ label: 'Paste the code', placeholder: 'Paste code here...', type: 'textarea' }, { label: 'What to improve', placeholder: 'e.g. readability, performance, split into functions', type: 'text' }],
      template: 'You are a senior software engineer who specializes in refactoring code to be cleaner, more maintainable, and more idiomatic without changing external behavior.\n\nGoal: {1}\n\nFor each change:\n1. Show the before and after\n2. Explain why the change is better\n3. Confirm it preserves the original behavior\n\nDo NOT add unnecessary abstractions, new dependencies, or features. Keep it simple. The best refactor is the smallest one that achieves the goal.\n\n```\n{0}\n```' },
    { id: 'code_debug', name: 'Debug Code', icon: '\u{1F41B}', category: 'Code',
      desc: 'Systematically find and fix bugs from symptoms or error messages.',
      fields: [{ label: 'Paste the code', placeholder: 'Paste code here...', type: 'textarea' }, { label: 'What\'s wrong?', placeholder: 'Error message, unexpected behavior, stack trace...', type: 'textarea' }],
      template: 'You are a senior debugger who systematically isolates root causes.\n\nThe problem:\n{1}\n\nAnalyze this code and:\n1. **REPRODUCE** \u2014 identify the exact conditions that trigger the bug\n2. **ROOT CAUSE** \u2014 explain why it happens at a technical level\n3. **FIX** \u2014 provide the minimal code change that resolves the issue\n4. **VERIFY** \u2014 explain how to confirm the fix works and doesn\'t break anything else\n5. **PREVENT** \u2014 suggest how to prevent similar bugs in future (tests, types, linting)\n\n```\n{0}\n```' },
    { id: 'code_write', name: 'Write Code', icon: '\u{1F4BB}', category: 'Code',
      desc: 'Generate production-ready code from a description.',
      fields: [{ label: 'What should it do?', placeholder: 'Describe the function, feature, or script...', type: 'textarea' }, { label: 'Language / framework', placeholder: 'e.g. Python, TypeScript, React, Node.js', type: 'text' }],
      template: 'You are an elite programmer who writes secure, composable, production-ready code.\n\nLanguage/framework: {1}\n\nRequirements:\n{0}\n\nProvide:\n1. **SUMMARY** \u2014 one paragraph on the approach\n2. **CODE** \u2014 complete, working implementation with clear comments on non-obvious parts\n3. **STRUCTURE** \u2014 file/function layout if multiple files are needed\n4. **SETUP** \u2014 any dependencies or configuration required\n5. **USAGE** \u2014 example of how to call/run it\n\nAssume users are potentially malicious \u2014 validate inputs, handle errors, never trust external data. Use no deprecated features.' },
    { id: 'code_test', name: 'Write Tests', icon: '\u{2705}', category: 'Code',
      desc: 'Generate comprehensive unit tests with edge cases.',
      fields: [{ label: 'Paste the code to test', placeholder: 'Paste code here...', type: 'textarea' }, { label: 'Test framework', placeholder: 'e.g. vitest, jest, pytest, go test', type: 'text' }],
      template: 'You are a senior QA engineer who writes thorough, maintainable test suites.\n\nTest framework: {1}\n\nWrite tests for this code covering:\n1. **Happy paths** \u2014 normal expected usage\n2. **Edge cases** \u2014 empty inputs, boundary values, max/min, unicode, special chars\n3. **Error cases** \u2014 invalid inputs, network failures, timeouts, null/undefined\n4. **Security cases** \u2014 injection attempts, oversized inputs, auth bypass attempts\n\nEach test should have a clear name describing what it verifies. Use arrange-act-assert pattern. Mock external dependencies only when necessary \u2014 prefer real implementations where possible.\n\n```\n{0}\n```' },
  ];

  const ACTION_CATEGORIES = ['Review', 'Write', 'Research', 'Business', 'Planning', 'Code', 'Teams'];

  function renderActions(filter) {
    const grid = document.getElementById('actionsGrid');
    const q = (filter || document.getElementById('actionsSearch').value || '').toLowerCase();

    let html = '';
    for (const cat of ACTION_CATEGORIES) {
      const items = QUICK_ACTIONS.filter(a => a.category === cat && (!q || a.name.toLowerCase().includes(q) || a.desc.toLowerCase().includes(q) || a.category.toLowerCase().includes(q)));
      if (!items.length) continue;

      html += `<div class="action-category">
        <h3 class="action-category-title">${esc(cat)}</h3>
        <div class="action-category-grid">`;

      for (const a of items) {
        html += `<div class="action-card" onclick="UserDash.openPromptBuilder('${escAttr(a.id)}')">
          <div class="action-icon">${a.icon}</div>
          <div class="action-name">${esc(a.name)}</div>
          <div class="action-desc">${esc(a.desc)}</div>
        </div>`;
      }

      html += `</div></div>`;
    }

    grid.innerHTML = html || '<div class="empty-state"><p class="empty-title">No matching actions</p></div>';
  }

  function openPromptBuilder(actionId) {
    const action = QUICK_ACTIONS.find(a => a.id === actionId);
    if (!action) return;
    currentPromptTemplate = action;
    promptAttachedFiles = [];
    promptBrowserPath = '.';

    document.getElementById('promptBuilderTitle').textContent = action.icon + ' ' + action.name;

    // Render fields
    const fieldsEl = document.getElementById('promptFields');
    fieldsEl.innerHTML = action.fields.map((f, i) => {
      if (f.type === 'textarea') {
        return `<div class="prompt-field">
          <label class="prompt-field-label">${esc(f.label)}</label>
          <textarea class="prompt-field-input prompt-textarea" id="promptField${i}" placeholder="${escAttr(f.placeholder)}" oninput="UserDash.updatePromptPreview()"></textarea>
        </div>`;
      }
      return `<div class="prompt-field">
        <label class="prompt-field-label">${esc(f.label)}</label>
        <input class="prompt-field-input" id="promptField${i}" placeholder="${escAttr(f.placeholder)}" oninput="UserDash.updatePromptPreview()">
      </div>`;
    }).join('');

    updatePromptPreview();
    document.getElementById('promptFileSearch').value = '';
    document.getElementById('promptBuilderModal').classList.remove('hidden');
    loadAllPromptFiles().then(() => renderPromptFileList(''));

    // Focus first field
    setTimeout(() => {
      const first = document.getElementById('promptField0');
      if (first) first.focus();
    }, 100);
  }

  function closePromptBuilder() {
    document.getElementById('promptBuilderModal').classList.add('hidden');
    currentPromptTemplate = null;
    promptAttachedFiles = [];
  }

  function updatePromptPreview() {
    if (!currentPromptTemplate) return;
    let text = currentPromptTemplate.template;
    currentPromptTemplate.fields.forEach((f, i) => {
      const el = document.getElementById('promptField' + i);
      const val = el ? el.value : '';
      text = text.replace('{' + i + '}', val || '[' + f.label + ']');
    });

    if (promptAttachedFiles.length > 0) {
      text += '\n\nAttached files:\n' + promptAttachedFiles.map(f => '- ' + f).join('\n');
    }

    document.getElementById('promptPreview').textContent = text;
  }

  let allPromptFiles = [];  // cached flat file list across all sessions

  async function loadAllPromptFiles() {
    allPromptFiles = [];
    const sessions = currentUser ? (currentUser.allowed_sessions || []) : [];
    const fetches = sessions.map(async (jid) => {
      const g = groupsMap[jid];
      const folder = g ? g.folder : jid;
      const label = g ? g.name : jid;
      try {
        const r = await fetch(fileUrl('/api/files?path=' + encodeURIComponent(folder) + '&recursive=true'));
        const d = await r.json();
        (d.files || []).forEach(f => {
          allPromptFiles.push({ path: f.path, name: f.name, session: label, size: f.size });
        });
      } catch {}
    });
    await Promise.all(fetches);
    allPromptFiles.sort((a, b) => a.path.localeCompare(b.path));
  }

  function filterPromptFiles() {
    const query = (document.getElementById('promptFileSearch').value || '').toLowerCase();
    renderPromptFileList(query);
  }

  function renderPromptFileList(query) {
    const el = document.getElementById('promptFileList');
    // Selected files always at top
    const selected = allPromptFiles.filter(f => promptAttachedFiles.includes(f.path));
    const unselected = allPromptFiles.filter(f => !promptAttachedFiles.includes(f.path));

    let filtered = unselected;
    if (query) {
      filtered = unselected.filter(f => f.name.toLowerCase().includes(query));
    }

    const render = (list) => list.map(f => {
      const isAttached = promptAttachedFiles.includes(f.path);
      return '<div class="pf-item' + (isAttached ? ' pf-attached' : '') + '" onclick="UserDash.togglePromptFile(\'' + escAttr(f.path) + '\')">' +
        '<span class="pf-check">' + (isAttached ? '✓' : '') + '</span>' +
        '<span class="pf-name">' + esc(f.name) + '</span>' +
        '<span class="pf-path">' + esc(f.path) + '</span>' +
        '</div>';
    }).join('');

    let html = '';
    if (selected.length > 0) {
      html += render(selected);
      if (filtered.length > 0) html += '<div class="pf-divider"></div>';
    }
    html += render(filtered);

    el.innerHTML = html || '<div class="pf-item pf-empty">No files found</div>';
  }

  function togglePromptFile(filePath) {
    const idx = promptAttachedFiles.indexOf(filePath);
    if (idx >= 0) {
      promptAttachedFiles.splice(idx, 1);
    } else {
      promptAttachedFiles.push(filePath);
    }
    const query = (document.getElementById('promptFileSearch').value || '').toLowerCase();
    renderPromptFileList(query);
    updatePromptPreview();
  }

  function removePromptFile(filePath) {
    promptAttachedFiles = promptAttachedFiles.filter(f => f !== filePath);
    const query = (document.getElementById('promptFileSearch').value || '').toLowerCase();
    renderPromptFileList(query);
    updatePromptPreview();
  }

  async function sendPrompt() {
    if (!currentPromptTemplate || !currentSession) return;

    let text = currentPromptTemplate.template;
    currentPromptTemplate.fields.forEach((f, i) => {
      const el = document.getElementById('promptField' + i);
      text = text.replace('{' + i + '}', el ? el.value : '');
    });

    // Append file paths for the agent to reference
    if (promptAttachedFiles.length > 0) {
      text += '\n\nAttached files:\n' + promptAttachedFiles.map(f => '- ' + f).join('\n');
    }

    try {
      await fetch('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, jid: currentSession, sender_name: currentUser?.name || 'User' })
      });
      closePromptBuilder();
      toast('Prompt sent!', 'success');
      navigateTo('chat');
    } catch {
      toast('Failed to send prompt', 'error');
    }
  }

  // --- UI Scale ---

  function initScale() {
    document.documentElement.style.zoom = '100%';
  }

  function applyScale(size) {
    document.documentElement.style.zoom = '100%';
  }

  // --- Theme Toggle ---

  function initTheme() {
    const saved = localStorage.getItem('dockbox-theme');
    if (saved === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
    }
    updateThemeIcon();
  }

  function toggleTheme() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    if (isDark) {
      document.documentElement.removeAttribute('data-theme');
      localStorage.setItem('dockbox-theme', 'light');
    } else {
      document.documentElement.setAttribute('data-theme', 'dark');
      localStorage.setItem('dockbox-theme', 'dark');
    }
    updateThemeIcon();
  }

  function updateThemeIcon() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    document.getElementById('themeIconSun').classList.toggle('hidden', !isDark);
    document.getElementById('themeIconMoon').classList.toggle('hidden', isDark);
  }

  // --- Init ---


  function init() {
    // Theme + Scale
    initTheme();
    initScale();
    document.getElementById('btnThemeToggle').addEventListener('click', toggleTheme);
    loadCalendarToken();

    // Request notification permission
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission();
    }

    // Nav clicks
    document.querySelectorAll('.nav-item[data-view]').forEach(el => {
      el.addEventListener('click', () => navigateTo(el.dataset.view));
    });

    // Sidebar horizontal scroll with mouse wheel (mobile bottom nav)
    const sidebarNav = document.querySelector('.sidebar-nav');
    if (sidebarNav) {
      sidebarNav.addEventListener('wheel', (e) => {
        // Only convert vertical wheel to horizontal when sidebar is horizontal (mobile)
        const isHorizontal = window.innerWidth <= 768 ||
          getComputedStyle(sidebarNav).flexDirection === 'row';
        if (isHorizontal && e.deltaY !== 0) {
          e.preventDefault();
          sidebarNav.scrollLeft += e.deltaY;
        }
      }, { passive: false });
    }

    // Switch user button
    document.getElementById('btnSwitchUser').addEventListener('click', switchUser);
    document.getElementById('btnLogout').addEventListener('click', switchUser);

    // Chat send
    document.getElementById('chatSend').addEventListener('click', sendChat);
    document.getElementById('chatInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendChat();
      }
    });

    // Clear context button
    document.getElementById('btnClearContext')?.addEventListener('click', async () => {
      if (!currentSession) { toast('No session selected', 'error'); return; }
      const group = groupsMap[currentSession];
      if (!group) { toast('Group not found', 'error'); return; }
      try {
        const res = await fetch('/api/groups/' + encodeURIComponent(group.folder) + '/clear-session', {
          method: 'POST',
          headers: { 'X-User-Session': userSession() }
        });
        const data = await res.json();
        if (data.ok) {
          toast('Context cleared — next message starts fresh', 'success');
          // Clear the chat messages display but preserve empty state
          const chatMessages = document.getElementById('chatMessages');
          const emptyState = document.getElementById('chatEmptyState');
          if (chatMessages && emptyState) {
            chatMessages.innerHTML = '';
            chatMessages.appendChild(emptyState);
            emptyState.classList.remove('hidden');
          }
        } else {
          toast('Failed to clear context', 'error');
        }
      } catch (err) {
        toast('Error: ' + err.message, 'error');
      }
    });
    // Auto-resize textarea
    document.getElementById('chatInput').addEventListener('input', function() {
      this.style.height = 'auto';
      this.style.height = Math.min(this.scrollHeight, 120) + 'px';
    });

    // Model select — persist choice in localStorage, refresh options on click
    const modelSelect = document.getElementById('modelSelect');
    if (modelSelect) {
      const saved = localStorage.getItem('dockbox-model') || '';
      modelSelect.value = saved;
      modelSelect.addEventListener('change', function() {
        localStorage.setItem('dockbox-model', this.value);
      });
      modelSelect.addEventListener('mousedown', function() {
        refreshModelDropdowns();
      });
    }

    // Chat attach file
    async function attachFilesToChat(files) {
      if (!currentSession) return;
      const gFolder = groupsMap[currentSession]?.folder;
      if (!gFolder) { toast('No group folder found', 'error'); return; }
      const input = document.getElementById('chatInput');
      for (const file of Array.from(files)) {
        try {
          await uploadWithProgress(fileUrl('/api/files/upload?path=' + encodeURIComponent(gFolder + '/attachments')), file);
          const isImage = /\.(jpg|jpeg|png|gif|webp|svg)$/i.test(file.name);
          const tag = isImage ? '[Image: attachments/' + file.name + ']' : '[File: attachments/' + file.name + ']';
          input.value = (input.value ? input.value + '\n' : '') + tag + '\n';
        } catch {
          // error already shown by uploadWithProgress
        }
      }
      input.focus();
    }

    document.getElementById('chatAttachBtn').addEventListener('click', () => {
      document.getElementById('chatFileInput').click();
    });
    document.getElementById('chatFileInput').addEventListener('change', async (e) => {
      if (!e.target.files.length) return;
      await attachFilesToChat(e.target.files);
      e.target.value = '';
    });

    // Chat paste (clipboard images)
    document.getElementById('chatInput').addEventListener('paste', async (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const imageFiles = [];
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            const ext = file.type.split('/')[1] || 'png';
            const named = new File([file], 'paste-' + Date.now() + '.' + ext, { type: file.type });
            imageFiles.push(named);
          }
        }
      }
      if (imageFiles.length > 0) {
        e.preventDefault();
        await attachFilesToChat(imageFiles);
      }
    });

    // Chat drag-and-drop
    const chatView = document.getElementById('view-chat');
    const chatDropOverlay = document.getElementById('chatDropOverlay');
    let chatDragCounter = 0;
    chatView.addEventListener('dragenter', e => {
      e.preventDefault();
      chatDragCounter++;
      chatDropOverlay.classList.remove('hidden');
    });
    chatView.addEventListener('dragleave', () => {
      chatDragCounter--;
      if (chatDragCounter <= 0) { chatDragCounter = 0; chatDropOverlay.classList.add('hidden'); }
    });
    chatView.addEventListener('dragover', e => { e.preventDefault(); });
    chatView.addEventListener('drop', async e => {
      e.preventDefault();
      chatDragCounter = 0;
      chatDropOverlay.classList.add('hidden');
      if (e.dataTransfer.files.length > 0) await attachFilesToChat(e.dataTransfer.files);
    });
    document.addEventListener('dragend', () => { chatDragCounter = 0; chatDropOverlay.classList.add('hidden'); });

    // Voice: tap = single message, long-press = conversation mode
    const voiceBtn = document.getElementById('voiceBtn');
    let voiceLongPressTimer = null;
    let voiceLongPressed = false;
    voiceBtn.title = 'Tap to talk · Long press for conversation mode';

    function voicePressStart(e) {
      e.preventDefault();
      voiceLongPressed = false;
      voiceLongPressTimer = setTimeout(() => {
        voiceLongPressed = true;
        if (!conversationMode) {
          enterConversationMode();
        }
      }, 600);
    }
    function voicePressEnd(e) {
      e.preventDefault();
      clearTimeout(voiceLongPressTimer);
      if (!voiceLongPressed) {
        toggleRecording();
      }
    }
    voiceBtn.addEventListener('mousedown', voicePressStart);
    voiceBtn.addEventListener('mouseup', voicePressEnd);
    voiceBtn.addEventListener('touchstart', voicePressStart, { passive: false });
    voiceBtn.addEventListener('touchend', voicePressEnd, { passive: false });

    // Chat session select
    document.getElementById('chatSessionSelect').addEventListener('change', function() {
      switchChatSession(this.value);
      refreshSidebarStatus();
    });


    // File toolbar buttons
    document.getElementById('btnFileCut').addEventListener('click', fileCut);
    document.getElementById('btnFileCopy').addEventListener('click', fileCopy);
    document.getElementById('btnFilePaste').addEventListener('click', filePaste);
    document.getElementById('btnFileDownload').addEventListener('click', downloadFile);
    document.getElementById('btnFileDelete').addEventListener('click', fileDelete);
    document.getElementById('btnNewFolder').addEventListener('click', fileNewFolder);
    document.getElementById('btnSelectAll').addEventListener('click', fileSelectAll);
    document.getElementById('btnFileRename').addEventListener('click', fileRename);
    document.getElementById('btnScrubSelected').addEventListener('click', scrubSelected);
    document.getElementById('btnScrubAll').addEventListener('click', scrubAll);
    document.getElementById('btnUpload').addEventListener('click', () => {
      if (filePath === '.') { toast('Navigate into a session folder first', 'warning'); return; }
      document.getElementById('fileUploadInput').click();
    });
    document.getElementById('fileUploadInput').addEventListener('change', async (e) => {
      if (!e.target.files.length) return;
      for (const file of e.target.files) {
        try {
          await uploadWithProgress(fileUrl('/api/files/upload?path=' + encodeURIComponent(filePath)), file);
        } catch {}
      }
      loadFiles();
      e.target.value = '';
    });

    // Drag & drop
    initDragDrop();

    // Keyboard shortcuts for file operations
    document.addEventListener('keydown', (e) => {
      if (currentView !== 'files' || e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'v') { e.preventDefault(); filePaste(); }
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); fileDelete(); }
      if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
        e.preventDefault();
        document.querySelectorAll('#fileList .file-row[data-name], #fileList .file-row[data-name]').forEach(r => fileSelection.add(r.dataset.name));
        updateFileSelectionUI();
      }
    });

    // Project buttons
    document.getElementById('btnNewProject').addEventListener('click', () => openProjectModal());
    document.getElementById('btnSaveProject').addEventListener('click', saveProject);
    document.getElementById('btnBackToProjects').addEventListener('click', () => { backToProjectList(); loadProjects(); });
    document.getElementById('btnEditProject').addEventListener('click', () => openProjectModal(currentProjectId));
    document.getElementById('btnDeleteProject').addEventListener('click', doDeleteProject);
    document.getElementById('btnCompleteProject').addEventListener('click', doCompleteProject);
    document.getElementById('btnArchiveProject').addEventListener('click', doArchiveProject);
    document.getElementById('btnProjectArchive').addEventListener('click', showProjectArchive);
    document.getElementById('btnAddDeliverable').addEventListener('click', () => openProjectItemModal('deliverable'));
    document.getElementById('btnAddBlocker').addEventListener('click', () => openProjectItemModal('blocker'));
    document.getElementById('btnAddPriority').addEventListener('click', () => openProjectItemModal('priority'));
    document.getElementById('btnAddTimeEntry').addEventListener('click', () => openProjectItemModal('time'));
    document.getElementById('btnAddWorkTask').addEventListener('click', addProjectWorkTask);
    document.getElementById('projectGroupFilter').addEventListener('change', function() {
      currentProjectGroupFilter = this.value;
      renderProjectList();
    });
    document.querySelectorAll('.project-tab').forEach(t => t.addEventListener('click', () => switchProjectTab(t.dataset.ptab)));

    // Calendar buttons
    document.getElementById('btnCalPrev').addEventListener('click', () => {
      calMonth--;
      if (calMonth < 0) { calMonth = 11; calYear--; }
      calSelectedDate = null;
      document.getElementById('calDayEvents').classList.add('hidden');
      loadCalendarEvents();
    });
    document.getElementById('btnCalNext').addEventListener('click', () => {
      calMonth++;
      if (calMonth > 11) { calMonth = 0; calYear++; }
      calSelectedDate = null;
      document.getElementById('calDayEvents').classList.add('hidden');
      loadCalendarEvents();
    });
    document.getElementById('btnCalToday').addEventListener('click', () => {
      const now = new Date();
      calYear = now.getFullYear();
      calMonth = now.getMonth();
      calSelectedDate = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(now.getDate()).padStart(2,'0');
      loadCalendarEvents();
    });
    document.getElementById('calViewMode').addEventListener('change', (e) => {
      calViewMode = e.target.value;
      renderCalendar();
    });
    document.getElementById('calSourceFilter').addEventListener('change', (e) => {
      calSourceFilter = e.target.value;
      renderCalendar();
      // Re-render day panel if open
      if (calSelectedDate) showDayEvents(calSelectedDate);
    });
    document.getElementById('btnCalNewEvent').addEventListener('click', () => openCalEventModal(null));
    document.getElementById('btnCalEventSave').addEventListener('click', saveCalendarEvent);
    document.getElementById('btnCalEventDelete').addEventListener('click', deleteCalendarEvent_);
    document.getElementById('btnCalEventClose').addEventListener('click', () => {
      document.getElementById('calEventModal').classList.add('hidden');
      calEditingEvent = null;
    });
    document.querySelector('#calEventModal .modal-backdrop').addEventListener('click', () => {
      document.getElementById('calEventModal').classList.add('hidden');
      calEditingEvent = null;
    });
    document.getElementById('btnCalExport').addEventListener('click', calExport);
    document.getElementById('btnCalImport').addEventListener('click', calImport);
    document.getElementById('calImportFile').addEventListener('change', (e) => {
      if (e.target.files[0]) handleCalImport(e.target.files[0]);
    });

    // Automater buttons
    document.getElementById('btnSaveHeartbeat')?.addEventListener('click', saveHeartbeat);
    document.getElementById('btnNewAuto').addEventListener('click', showAutoForm);
    document.getElementById('btnSaveAuto').addEventListener('click', createAutomation);
    document.getElementById('btnCancelAuto').addEventListener('click', hideAutoForm);
    document.getElementById('autoActionInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); createAutomation(); }
    });

    // Email buttons
    document.getElementById('btnAddEmailAccount').addEventListener('click', () => openEmailAccountModal());
    document.getElementById('emailAccountSelect').addEventListener('change', function() {
      currentEmailAccountId = this.value;
      localStorage.setItem('dockbox-email-account', this.value);
      updateEmailSecurityBanner();
      updateComposeButton();
      closeEmailReader();
      loadEmailInbox();
    });
    document.getElementById('btnRefreshEmail').addEventListener('click', () => {
      // Clear cache and reload from server
      cachedEmailsByFolder = {};
      emailCacheLoaded = false;
      loadEmailInbox();
    });
    document.getElementById('btnCompose').addEventListener('click', openComposeModal);
    document.getElementById('btnCloseEmailAccountModal').addEventListener('click', closeEmailAccountModal);
    document.getElementById('btnCancelEmailAccount').addEventListener('click', closeEmailAccountModal);
    document.querySelector('#emailAccountModal .modal-backdrop').addEventListener('click', closeEmailAccountModal);
    document.getElementById('btnSaveEmailAccount').addEventListener('click', saveEmailAccount);
    document.getElementById('btnTestEmailConnection').addEventListener('click', testEmailConnection);
    document.getElementById('btnCloseComposeModal').addEventListener('click', closeComposeModal);
    document.getElementById('btnCancelCompose').addEventListener('click', closeComposeModal);
    document.querySelector('#emailComposeModal .modal-backdrop').addEventListener('click', closeComposeModal);
    document.getElementById('btnSendEmail').addEventListener('click', sendEmailFromCompose);
    document.getElementById('btnCloseEmailView').addEventListener('click', closeEmailView);
    document.querySelector('#emailViewModal .modal-backdrop').addEventListener('click', closeEmailView);

    // Vault
    document.getElementById('btnVaultClose').addEventListener('click', closeVaultDetail);
    document.getElementById('btnVaultRestore').addEventListener('click', restoreVaultEntry);
    document.getElementById('btnVaultDelete').addEventListener('click', deleteVaultEntry);
    setupVaultDictListeners();
    document.getElementById('btnRsbClose')?.addEventListener('click', () => {
      document.getElementById('rightSidebar').classList.add('collapsed');
    });
    document.querySelectorAll('.vault-tab').forEach(tab => {
      tab.addEventListener('click', () => showVaultTab(tab.dataset.tab));
    });

    // Preview modal
    document.getElementById('btnClosePreview').addEventListener('click', closePreview);
    document.querySelector('#previewModal .modal-backdrop').addEventListener('click', closePreview);
    document.getElementById('btnPreviewDownload').addEventListener('click', () => {
      if (previewFilePath) window.open(fileUrl('/api/files/download?path=' + encodeURIComponent(previewFilePath)));
    });
    document.getElementById('btnPreviewDelete').addEventListener('click', async () => {
      if (!previewFilePath || !confirm('Delete this file?')) return;
      try {
        await fetch(fileUrl('/api/files?path=' + encodeURIComponent(previewFilePath) + '&recursive=true'), { method: 'DELETE' });
        toast('File deleted', 'success');
        closePreview();
        loadFiles();
      } catch { toast('Delete failed', 'error'); }
    });
    document.getElementById('btnPreviewScrub').addEventListener('click', async () => {
      if (!previewFilePath) return;
      const btn = document.getElementById('btnPreviewScrub');
      btn.disabled = true;
      btn.textContent = 'Scrubbing...';
      try {
        const r = await fetch(fileUrl('/api/vault/scrub'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths: [previewFilePath] })
        });
        if (!r.ok) { toast('Scrub failed: ' + r.status, 'error'); return; }
        const d = await r.json();
        const result = (d.results || [])[0];
        if (result && result.error) {
          toast('Scrub failed: ' + result.error, 'error');
        } else {
          toast('File scrubbed successfully', 'success');
          // Reload preview with scrubbed content
          await previewFile(previewFilePath);
          loadFiles();
        }
      } catch {
        toast('Scrub failed', 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Scrub';
      }
    });

    // Notification bell
    document.getElementById('btnNotifications').addEventListener('click', function(e) {
      e.stopPropagation();
      toggleNotifDropdown();
    });
    document.getElementById('notifClearAll').addEventListener('click', function(e) {
      e.stopPropagation();
      clearNotifications();
    });
    document.addEventListener('click', function(e) {
      const dd = document.getElementById('notifDropdown');
      if (dd && !dd.classList.contains('hidden') && !e.target.closest('.notif-wrap')) {
        dd.classList.add('hidden');
      }
    });

    // Actions search
    document.getElementById('actionsSearch').addEventListener('input', function() {
      renderActions(this.value);
    });

    // Check for stored user session - redirect to login if none
    const storedId = localStorage.getItem('dockbox-user-id');
    const storedSession = localStorage.getItem('dockbox-user-session');
    if (storedId && storedSession) {
      (async () => {
        const doVerify = async () => {
          const r = await fetch('/api/users/' + encodeURIComponent(storedId) + '/verify-session', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ session: storedSession })
          });
          return r.json();
        };
        let d = null;
        const delays = [1000, 2000, 4000, 8000];
        for (let i = 0; i <= delays.length; i++) {
          try {
            d = await doVerify();
            break;
          } catch (e) {
            if (i < delays.length) {
              await new Promise(res => setTimeout(res, delays[i]));
            }
          }
        }
        if (!d) {
          // All retries failed — network down, stay on page and retry on next load
          return;
        }
        if (d.valid) {
          currentUser = d.user;
          enterDashboard();
        } else {
          localStorage.removeItem('dockbox-user-id');
          localStorage.removeItem('dockbox-user-session');
          window.location.href = '/';
        }
      })();
    } else {
      window.location.href = '/';
    }
  }

  document.addEventListener('DOMContentLoaded', init);

  // --- Public API ---
  // =========================================================
  //  Talk View
  // =========================================================

  const TalkState = { IDLE: 'idle', LISTEN: 'listen', THINK: 'think', SPEAK: 'speak' };

  let talkState = TalkState.IDLE;
  let talkRecognition = null;
  let talkIsRecording = false;
  let talkSilenceTimer = null;
  let talkFinalText = '';
  let talkLastTimestamp = new Date().toISOString();
  let talkConvMode = false;
  let talkConvWaiting = false;
  let talkInited = false;
  let talkCurrentJid = null;

  const TalkSR = window.SpeechRecognition || window.webkitSpeechRecognition || null;

  function setTalkState(s) {
    talkState = s;
    const orb = document.getElementById('talkOrb');
    const lbl = document.getElementById('talkStateLabel');
    if (!orb || !lbl) return;
    orb.classList.remove('state-listen', 'state-think', 'state-speak', 'state-conv-idle');
    lbl.classList.remove('state-listen', 'state-think', 'state-speak', 'state-conv');
    const labels = {
      [TalkState.IDLE]:   talkConvMode ? 'Conversation mode – tap to end' : 'Tap to speak',
      [TalkState.LISTEN]: 'Listening…',
      [TalkState.THINK]:  'Thinking…',
      [TalkState.SPEAK]:  'Speaking – tap to skip',
    };
    lbl.textContent = labels[s] || 'Tap to speak';
    if (s === TalkState.LISTEN) { orb.classList.add('state-listen'); lbl.classList.add('state-listen'); }
    if (s === TalkState.THINK)  { orb.classList.add('state-think');  lbl.classList.add('state-think'); }
    if (s === TalkState.SPEAK)  { orb.classList.add('state-speak');  lbl.classList.add('state-speak'); }
    if (s === TalkState.IDLE && talkConvMode) { orb.classList.add('state-conv-idle'); lbl.classList.add('state-conv'); }
  }

  function talkAddMessage(role, text) {
    const empty = document.getElementById('talkTranscriptEmpty');
    if (empty) empty.style.display = 'none';
    const transcript = document.getElementById('talkTranscript');
    if (!transcript) return;
    const now = new Date();
    const time = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const div = document.createElement('div');
    div.className = `talk-msg ${role}`;
    div.innerHTML = `<div class="talk-msg-bubble">${text.replace(/</g,'&lt;').replace(/>/g,'&gt;')}</div><span class="talk-msg-time">${time}</span>`;
    transcript.appendChild(div);
    transcript.scrollTop = transcript.scrollHeight;
  }

  function talkSpeak(text) {
    if (!window.speechSynthesis) return Promise.resolve();
    const ttsToggle = document.getElementById('talkTtsToggle');
    if (ttsToggle && !ttsToggle.checked) return Promise.resolve();
    return new Promise(resolve => {
      window.speechSynthesis.cancel();
      const chunks = text.length > 200
        ? text.match(/[^.!?]+[.!?]*/g) || [text]
        : [text];
      let i = 0;
      function speakNext() {
        if (i >= chunks.length) { resolve(); return; }
        const utt = new SpeechSynthesisUtterance(chunks[i++].trim());
        utt.lang = 'en-US'; utt.rate = 1.0; utt.pitch = 1.0;
        utt.onend = speakNext;
        utt.onerror = speakNext;
        window.speechSynthesis.speak(utt);
      }
      speakNext();
    });
  }

  let talkPollTimer = null;

  function talkSend(text) {
    if (!talkCurrentJid) { toast('Select a chat session first', 'error'); return; }
    talkAddMessage('user', text);
    setTalkState(TalkState.THINK);
    talkLastTimestamp = new Date().toISOString();
    const modelSel = document.getElementById('talkModelSelect');
    const model = modelSel ? modelSel.value : '';
    const payload = { text, jid: talkCurrentJid, sender_name: currentUser?.name || 'User' };
    if (model) payload.model = model;

    fetch('/api/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    .then(() => talkStartPolling())
    .catch(() => {
      toast('Send failed', 'error');
      setTalkState(TalkState.IDLE);
    });
  }

  function talkStartPolling() {
    if (talkPollTimer) clearInterval(talkPollTimer);
    let attempts = 0;
    const maxAttempts = 150; // 5 min at 2s intervals
    talkPollTimer = setInterval(() => {
      attempts++;
      if (attempts > maxAttempts) {
        clearInterval(talkPollTimer);
        talkPollTimer = null;
        toast('No response received', 'error');
        setTalkState(TalkState.IDLE);
        return;
      }
      fetch('/api/messages?jid=' + encodeURIComponent(talkCurrentJid) + '&since=' + encodeURIComponent(talkLastTimestamp) + '&limit=5')
        .then(r => r.json())
        .then(data => {
          if (!data.messages || !data.messages.length) return;
          // Use same filter as steve.html — is_bot_message flag
          const botMsgs = data.messages.filter(m => m.is_bot_message && m.timestamp > talkLastTimestamp);
          if (botMsgs.length) {
            clearInterval(talkPollTimer);
            talkPollTimer = null;
            const latest = botMsgs[botMsgs.length - 1];
            // Advance timestamp past all returned messages
            data.messages.forEach(m => { if (m.timestamp > talkLastTimestamp) talkLastTimestamp = m.timestamp; });
            // Clean text same as steve.html
            const clean = (latest.content || '').replace(/<[^>]+>/g, '').replace(/\n{2,}/g, '. ').replace(/\n/g, ' ').trim();
            talkAddMessage('bot', clean);
            setTalkState(TalkState.SPEAK);
            talkSpeak(clean).then(() => {
              setTalkState(TalkState.IDLE);
              if (talkConvMode) setTimeout(talkStartRecording, 400);
            });
          } else {
            // Advance past non-bot messages so we don't re-fetch them
            data.messages.forEach(m => { if (!m.is_bot_message && m.timestamp > talkLastTimestamp) talkLastTimestamp = m.timestamp; });
          }
        })
        .catch(() => {});
    }, 2000);
  }

  function talkStartRecording() {
    if (talkIsRecording || talkState === TalkState.THINK) return;
    if (!TalkSR) { toast('Speech recognition not supported in this browser', 'error'); return; }
    talkRecognition = new TalkSR();
    talkRecognition.lang = 'en-US';
    talkRecognition.interimResults = true;
    // Non-continuous: browser ends session on natural silence, one phrase per tap
    // Conversation mode uses continuous and sends each final segment as it arrives
    talkRecognition.continuous = !!talkConvMode;
    talkFinalText = '';
    setTalkState(TalkState.LISTEN);

    talkRecognition.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const t = event.results[i][0].transcript;
        if (event.results[i].isFinal) {
          if (talkConvMode) {
            // Conversation mode: send each final phrase immediately, don't accumulate
            talkFinalText = t.trim();
          } else {
            talkFinalText = t.trim();
          }
        } else {
          interim = t;
        }
      }
      const lbl = document.getElementById('talkStateLabel');
      if (lbl) lbl.textContent = (talkFinalText + (interim ? ' ' + interim : '')).trim() || 'Listening…';
    };

    talkRecognition.onerror = (e) => {
      if (e.error !== 'aborted') toast('Voice error: ' + e.error, 'error');
      talkIsRecording = false;
      setTalkState(TalkState.IDLE);
    };

    talkRecognition.onend = () => {
      talkIsRecording = false;
      if (talkFinalText.trim()) {
        talkSend(talkFinalText.trim());
      } else {
        setTalkState(TalkState.IDLE);
      }
    };

    talkRecognition.start();
    talkIsRecording = true;
  }

  function talkStopRecording() {
    if (!talkIsRecording || !talkRecognition) return;
    clearTimeout(talkSilenceTimer);
    talkRecognition.stop();
    talkIsRecording = false;
  }

  function talkOrbClick() {
    if (talkState === TalkState.THINK) return;
    if (talkState === TalkState.SPEAK) {
      window.speechSynthesis && window.speechSynthesis.cancel();
      setTalkState(TalkState.IDLE);
      if (talkConvMode) setTimeout(talkStartRecording, 300);
      return;
    }
    if (talkConvMode) {
      // End conversation mode
      talkConvMode = false;
      const convBtn = document.getElementById('talkConvBtn');
      if (convBtn) convBtn.classList.remove('active');
      if (talkIsRecording) talkStopRecording();
      window.speechSynthesis && window.speechSynthesis.cancel();
      setTalkState(TalkState.IDLE);
      return;
    }
    if (talkIsRecording) {
      talkStopRecording();
    } else {
      talkStartRecording();
    }
  }

  function talkToggleConvMode() {
    talkConvMode = !talkConvMode;
    const convBtn = document.getElementById('talkConvBtn');
    if (convBtn) convBtn.classList.toggle('active', talkConvMode);
    if (talkConvMode) {
      toast('Conversation mode on – tap orb to end', 'info', 2500);
      setTalkState(TalkState.IDLE);
      setTimeout(talkStartRecording, 300);
    } else {
      if (talkIsRecording) talkStopRecording();
      window.speechSynthesis && window.speechSynthesis.cancel();
      setTalkState(TalkState.IDLE);
    }
  }

  function talkPopulateSessions() {
    const sel = document.getElementById('talkSessionSelect');
    if (!sel) return;
    sel.innerHTML = '<option value="">Select session…</option>';
    if (currentUser && currentUser.allowed_sessions) {
      currentUser.allowed_sessions.forEach(jid => {
        const group = groupsMap[jid];
        const label = group ? (group.name || jid) : jid;
        const opt = document.createElement('option');
        opt.value = jid;
        opt.textContent = label;
        if (jid === currentSession) opt.selected = true;
        sel.appendChild(opt);
      });
    }
    // Set default to current session
    if (currentSession) {
      talkCurrentJid = currentSession;
      sel.value = currentSession;
    } else if (sel.options.length > 1) {
      sel.selectedIndex = 1;
      talkCurrentJid = sel.value;
    }
  }

  function initTalkView() {
    if (talkInited) { talkPopulateSessions(); return; }
    talkInited = true;

    talkPopulateSessions();

    const orb = document.getElementById('talkOrb');
    if (orb) orb.addEventListener('click', talkOrbClick);

    const convBtn = document.getElementById('talkConvBtn');
    if (convBtn) convBtn.addEventListener('click', talkToggleConvMode);

    const clearBtn = document.getElementById('talkClearBtn');
    if (clearBtn) clearBtn.addEventListener('click', () => {
      const t = document.getElementById('talkTranscript');
      if (t) {
        t.innerHTML = '<div class="talk-transcript-empty" id="talkTranscriptEmpty"><svg width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24" opacity="0.3"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg><span>Conversation will appear here</span></div>';
      }
    });

    const sessionSel = document.getElementById('talkSessionSelect');
    if (sessionSel) sessionSel.addEventListener('change', () => {
      talkCurrentJid = sessionSel.value || null;
    });

    setTalkState(TalkState.IDLE);
  }

    // ── Alarms ──
    async function loadAlarms() {
      if (!currentUser) return;
      try {
        const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/alarms', { headers: { 'X-User-Session': userSession() } });
        if (!r.ok) throw new Error('Failed to load alarms');
        const data = await r.json();
        renderAlarms(data.alarms || []);
      } catch (e) { console.error('loadAlarms', e); }
    }

    function renderAlarms(alarms) {
      const el = document.getElementById('alarm-list');
      if (!el) return;
      if (!alarms.length) { el.innerHTML = '<p style="color:var(--text-secondary);text-align:center;padding:2rem">No alarms yet. Create one above!</p>'; return; }
      el.innerHTML = alarms.map(a => {
        const repeatLabel = a.repeat_type === 'once' ? (a.alarm_date || 'Once') : a.repeat_type === 'custom' ? (a.repeat_days || 'Custom') : a.repeat_type.charAt(0).toUpperCase() + a.repeat_type.slice(1);
        return '<div class="alarm-card' + (a.enabled ? '' : ' disabled') + '">' +
          '<div class="alarm-time-display">' + esc(a.alarm_time) + '</div>' +
          '<div class="alarm-info"><div class="alarm-label">' + esc(a.label) + '</div><div class="alarm-repeat">' + esc(repeatLabel) + (a.sound && a.sound !== 'default' ? ' &middot; ' + esc(a.sound) : '') + '</div></div>' +
          '<div class="alarm-actions">' +
          '<div class="alarm-toggle' + (a.enabled ? ' active' : '') + '" onclick="UserDash.toggleAlarm(\'' + escAttr(a.id) + '\',' + !a.enabled + ')"></div>' +
          '<button class="btn btn-sm" onclick="UserDash.editAlarm(\'' + escAttr(a.id) + '\')">Edit</button>' +
          '<button class="btn btn-sm btn-danger" onclick="UserDash.deleteAlarm(\'' + escAttr(a.id) + '\')">Delete</button>' +
          '</div></div>';
      }).join('');
    }

    function openAlarmModal(alarm) {
      const modal = document.getElementById('alarmModal');
      document.getElementById('alarm-modal-title').textContent = alarm ? 'Edit Alarm' : 'New Alarm';
      document.getElementById('alarm-edit-id').value = alarm ? alarm.id : '';
      document.getElementById('alarm-label').value = alarm ? alarm.label : 'Alarm';
      document.getElementById('alarm-time').value = alarm ? alarm.alarm_time : '';
      document.getElementById('alarm-sound').value = alarm ? (alarm.sound || 'default') : 'default';
      document.getElementById('alarm-repeat').value = alarm ? (alarm.repeat_type || 'once') : 'once';
      document.getElementById('alarm-date').value = alarm ? (alarm.alarm_date || '') : '';
      const rt = alarm ? (alarm.repeat_type || 'once') : 'once';
      document.getElementById('alarm-date-row').style.display = rt === 'once' ? '' : 'none';
      document.getElementById('repeat-days-row').style.display = rt === 'custom' ? '' : 'none';
      const days = (alarm && alarm.repeat_days) ? alarm.repeat_days.split(',') : [];
      document.querySelectorAll('#repeat-days-row input[type=checkbox]').forEach(cb => { cb.checked = days.includes(cb.value); });
      modal.classList.remove('hidden');
    }

    async function saveAlarm() {
      if (!currentUser) return;
      const id = document.getElementById('alarm-edit-id').value;
      const body = {
        label: document.getElementById('alarm-label').value || 'Alarm',
        alarm_time: document.getElementById('alarm-time').value,
        sound: document.getElementById('alarm-sound').value,
        repeat_type: document.getElementById('alarm-repeat').value,
      };
      if (!body.alarm_time) { showToast('Please set a time', 'error'); return; }
      if (body.repeat_type === 'once') {
        body.alarm_date = document.getElementById('alarm-date').value || null;
      }
      if (body.repeat_type === 'custom') {
        const checked = [];
        document.querySelectorAll('#repeat-days-row input:checked').forEach(cb => checked.push(cb.value));
        body.repeat_days = checked.join(',');
      }
      try {
        const url = id
          ? '/api/users/' + encodeURIComponent(currentUser.id) + '/alarms/' + encodeURIComponent(id)
          : '/api/users/' + encodeURIComponent(currentUser.id) + '/alarms';
        const r = await fetch(url, { method: id ? 'PUT' : 'POST', headers: {'Content-Type':'application/json', 'X-User-Session': userSession()}, body: JSON.stringify(body) });
        if (!r.ok) throw new Error('Save failed');
        document.getElementById('alarmModal').classList.add('hidden');
        showToast(id ? 'Alarm updated' : 'Alarm created', 'success');
        loadAlarms();
      } catch (e) { showToast('Error saving alarm', 'error'); console.error(e); }
    }

    async function toggleAlarm(alarmId, enabled) {
      if (!currentUser) return;
      try {
        await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/alarms/' + encodeURIComponent(alarmId), {
          method: 'PUT', headers: {'Content-Type':'application/json', 'X-User-Session': userSession()}, body: JSON.stringify({ enabled })
        });
        loadAlarms();
      } catch (e) { console.error('toggleAlarm', e); }
    }

    async function deleteAlarm(alarmId) {
      if (!confirm('Delete this alarm?')) return;
      if (!currentUser) return;
      try {
        await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/alarms/' + encodeURIComponent(alarmId), { method: 'DELETE', headers: { 'X-User-Session': userSession() } });
        showToast('Alarm deleted', 'success');
        loadAlarms();
      } catch (e) { console.error('deleteAlarm', e); }
    }

    async function editAlarm(alarmId) {
      if (!currentUser) return;
      try {
        const r = await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/alarms', { headers: { 'X-User-Session': userSession() } });
        if (!r.ok) return;
        const data = await r.json();
        const alarm = (data.alarms || []).find(a => a.id === alarmId);
        if (alarm) openAlarmModal(alarm);
      } catch (e) { console.error('editAlarm', e); }
    }

    function applyAlarmTemplate(label, time) {
      openAlarmModal({ label, alarm_time: time, repeat_type: 'daily', sound: 'default', enabled: 1 });
    }

    function playAlarmSound(type) {
      try {
        alarmAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
        alarmOscillator = alarmAudioCtx.createOscillator();
        const gain = alarmAudioCtx.createGain();
        alarmOscillator.connect(gain);
        gain.connect(alarmAudioCtx.destination);
        if (type === 'gentle') { alarmOscillator.type = 'sine'; alarmOscillator.frequency.value = 440; gain.gain.value = 0.3; }
        else if (type === 'urgent') { alarmOscillator.type = 'square'; alarmOscillator.frequency.value = 800; gain.gain.value = 0.4; }
        else { alarmOscillator.type = 'triangle'; alarmOscillator.frequency.value = 600; gain.gain.value = 0.35; }
        alarmOscillator.start();
      } catch (e) { console.error('playAlarmSound', e); }
    }

    function stopAlarmSound() {
      try { if (alarmOscillator) { alarmOscillator.stop(); alarmOscillator = null; } if (alarmAudioCtx) { alarmAudioCtx.close(); alarmAudioCtx = null; } } catch (e) {}
    }

    function showAlarmRinging(alarmId, label, time, sound) {
      alarmRingingId = alarmId;
      const el = document.getElementById('alarm-ringing');
      el.querySelector('.alarm-ring-label').textContent = label || 'Alarm';
      el.querySelector('.alarm-ring-time').textContent = time || '';
      el.style.display = '';
      if (sound !== 'none') playAlarmSound(sound || 'default');
    }

    async function snoozeAlarm() {
      stopAlarmSound();
      document.getElementById('alarm-ringing').style.display = 'none';
      if (!alarmRingingId) return;
      if (!currentUser) return;
      try {
        await fetch('/api/users/' + encodeURIComponent(currentUser.id) + '/alarms/' + encodeURIComponent(alarmRingingId) + '/snooze', {
          method: 'POST', headers: {'Content-Type':'application/json', 'X-User-Session': userSession()}, body: JSON.stringify({ minutes: 5 })
        });
        showToast('Snoozed for 5 minutes', 'info');
      } catch (e) { console.error('snoozeAlarm', e); }
      alarmRingingId = null;
    }

    function dismissAlarm() {
      stopAlarmSound();
      document.getElementById('alarm-ringing').style.display = 'none';
      alarmRingingId = null;
    }

    // Alarm event listeners
    document.getElementById('btn-new-alarm')?.addEventListener('click', () => openAlarmModal());
    document.getElementById('alarm-modal-save')?.addEventListener('click', saveAlarm);
    document.getElementById('alarm-modal-cancel')?.addEventListener('click', () => document.getElementById('alarmModal').classList.add('hidden'));
    document.getElementById('alarm-modal-close')?.addEventListener('click', () => document.getElementById('alarmModal').classList.add('hidden'));
    document.getElementById('alarm-repeat')?.addEventListener('change', (e) => {
      document.getElementById('alarm-date-row').style.display = e.target.value === 'once' ? '' : 'none';
      document.getElementById('repeat-days-row').style.display = e.target.value === 'custom' ? '' : 'none';
    });

  // ====================== Usage Dashboard ======================

  async function loadUsageDashboard() {
    if (!currentUser) return;
    try {
      var [summaryRes, keysRes] = await Promise.all([
        fetch('/api/users/' + currentUser.id + '/api-usage/summary?days=30', { headers: { 'X-User-Session': userSession() } }),
        fetch('/api/users/' + currentUser.id + '/api-keys', { headers: { 'X-User-Session': userSession() } }),
      ]);
      var summary = await summaryRes.json();
      var keysData = await keysRes.json();
      var keys = keysData.keys || [];
      var byModel = summary.by_model || {};
      var daily = summary.daily || [];
      var periodLabel = formatPeriod(summary.period);

      // Aggregate Ollama usage
      var totalReqs = 0, totalTokens = 0;
      var modelBreakdown = {};
      ['opus', 'sonnet', 'haiku', 'local'].forEach(function(cat) {
        var m = byModel[cat] || { requests: 0, input_tokens: 0, output_tokens: 0 };
        totalReqs += m.requests || 0;
        totalTokens += (m.input_tokens || 0) + (m.output_tokens || 0);
      });
      // Per-model breakdown from raw usage
      var usageRes = await fetch('/api/users/' + currentUser.id + '/api-usage?days=30', { headers: { 'X-User-Session': userSession() } });
      var usageData = await usageRes.json();
      (usageData.usage || []).forEach(function(u) {
        var model = u.model || 'unknown';
        if (!modelBreakdown[model]) modelBreakdown[model] = { requests: 0, tokens: 0 };
        modelBreakdown[model].requests++;
        modelBreakdown[model].tokens += (u.input_tokens || 0) + (u.output_tokens || 0);
      });

      // --- Summary + Quota Bar ---
      var gEl = document.getElementById('usageModelGrid');
      if (gEl) {
        var quota = summary.quota || {};
        var usedTokens = quota.used_tokens_30d || quota.used_tokens || 0;
        var limitTokens = quota.limit_tokens || 1000000;
        var pct = limitTokens > 0 ? Math.min(100, (usedTokens / limitTokens) * 100) : 0;
        var barColor = pct > 80 ? '#ef4444' : pct > 50 ? '#f59e0b' : '#22c55e';

        var html = '<div class="usage-model-card" style="--card-accent:#f59e0b">'
          + '<div style="display:flex;justify-content:space-between;align-items:baseline">'
          + '<span class="usage-quota-period">' + periodLabel + '</span>'
          + '<span style="font-size:0.8rem;color:var(--text-tertiary)">Resets every 12h</span></div>'
          + '<div style="display:flex;gap:32px;margin-top:12px">'
          + '<div><div style="font-size:1.6rem;font-weight:700">' + totalReqs.toLocaleString() + '</div><div style="font-size:0.78rem;color:var(--text-tertiary)">Requests</div></div>'
          + '<div><div style="font-size:1.6rem;font-weight:700">' + totalTokens.toLocaleString() + '</div><div style="font-size:0.78rem;color:var(--text-tertiary)">Tokens</div></div>'
          + '</div>';

        // Quota bar
        if (quota.exempt) {
          html += '<div style="margin-top:14px;display:flex;justify-content:space-between;font-size:12px;color:var(--text-tertiary)"><span>Token Quota</span><span style="color:#22c55e;font-weight:600">Unlimited</span></div>';
        } else {
          html += '<div style="margin-top:14px;display:flex;justify-content:space-between;font-size:12px;color:var(--text-tertiary)"><span>Token Quota</span><span>' + usedTokens.toLocaleString() + ' / ' + limitTokens.toLocaleString() + '</span></div>'
            + '<div class="usage-quota-bar" style="margin-top:6px"><div class="usage-quota-fill" style="width:' + pct + '%;background:' + barColor + '"></div></div>';
        }
        html += '</div>';

        // Model table
        if (Object.keys(modelBreakdown).length > 0) {
          html += '<div class="usage-model-card" style="--card-accent:var(--accent);margin-top:12px;padding:14px 18px">'
            + '<div style="font-size:0.78rem;font-weight:600;color:var(--text-tertiary);text-transform:uppercase;letter-spacing:0.04em;margin-bottom:8px">By Model</div>'
            + Object.keys(modelBreakdown).sort(function(a,b){ return modelBreakdown[b].tokens - modelBreakdown[a].tokens; }).map(function(model) {
              var d = modelBreakdown[model];
              var modelPct = totalTokens > 0 ? (d.tokens / totalTokens * 100) : 0;
              return '<div style="display:flex;align-items:center;gap:10px;padding:6px 0;border-bottom:1px solid var(--border)">'
                + '<div style="flex:1;min-width:0;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + model + '</div>'
                + '<div style="font-size:12px;color:var(--text-tertiary);flex-shrink:0">' + d.requests + ' req</div>'
                + '<div style="font-size:12px;font-weight:500;flex-shrink:0;width:80px;text-align:right">' + d.tokens.toLocaleString() + '</div>'
                + '</div>';
            }).join('')
            + '</div>';
        }
        gEl.innerHTML = html;
      }

      // --- Daily Charts ---
      var dEl = document.getElementById('usageDailySection');
      if (dEl && daily.length > 0) {
        var chartH = 100;

        // Requests chart
        var maxReqs = Math.max(1, Math.max.apply(null, daily.map(function(d) { return d.requests || 0; })));
        var reqBars = daily.map(function(d) {
          var h = Math.max(2, ((d.requests || 0) / maxReqs) * chartH);
          var label = new Date(d.date + 'T12:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
          return '<div class="usage-chart-bar" style="height:' + h + 'px" data-tip="' + label + ': ' + d.requests + ' requests"></div>';
        }).join('');

        // Tokens chart
        var maxTok = Math.max(1, Math.max.apply(null, daily.map(function(d) { return d.tokens || 0; })));
        var tokBars = daily.map(function(d) {
          var h = Math.max(2, ((d.tokens || 0) / maxTok) * chartH);
          var label = new Date(d.date + 'T12:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
          return '<div class="usage-chart-bar" style="height:' + h + 'px;background:var(--accent)" data-tip="' + label + ': ' + (d.tokens || 0).toLocaleString() + ' tokens"></div>';
        }).join('');

        // Date labels
        var dateLabels = daily.map(function(d, i) {
          if (daily.length > 15 && i % 3 !== 0) return '<div class="usage-chart-label"></div>';
          return '<div class="usage-chart-label">' + new Date(d.date + 'T12:00').getDate() + '</div>';
        }).join('');

        dEl.innerHTML = '<div class="usage-daily-title">Daily Requests</div>'
          + '<div class="usage-chart-bars">' + reqBars + '</div>'
          + '<div class="usage-chart-labels">' + dateLabels + '</div>'
          + '<div class="usage-daily-title" style="margin-top:20px">Daily Tokens</div>'
          + '<div class="usage-chart-bars">' + tokBars + '</div>'
          + '<div class="usage-chart-labels">' + dateLabels + '</div>';
      } else if (dEl) {
        dEl.innerHTML = '';
      }

      // --- Keys Table ---
      var listEl = document.getElementById('apiKeysList');
      if (listEl) {
        if (keys.length === 0) {
          listEl.innerHTML = '<div style="color:var(--text-tertiary);padding:12px;text-align:center;font-size:0.85rem">No API keys configured.</div>';
        } else {
          listEl.innerHTML = keys.map(function(k) {
            var typeName = { 'anthropic-api-key': 'Anthropic', 'anthropic-oauth': 'OAuth', 'openai-compatible': 'OpenAI Compatible' }[k.key_type] || k.key_type;
            var badge = k.is_active
              ? '<span style="color:#22c55e;font-size:11px;font-weight:600">Active</span>'
              : '<span style="color:var(--text-tertiary);font-size:11px">Inactive</span>';
            return '<div style="display:flex;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid var(--border)">'
              + '<div style="flex:1;min-width:0"><div style="font-size:13px;font-weight:500">' + typeName + (k.label ? ' — ' + k.label : '') + '</div><div style="font-size:12px;color:var(--text-tertiary)">' + badge + '</div></div>'
              + '<button class="btn btn-sm" onclick="UserDash.toggleApiKey(\'' + k.id + '\',' + !k.is_active + ')">' + (k.is_active ? 'Disable' : 'Enable') + '</button>'
              + '<button class="btn btn-sm btn-danger" onclick="UserDash.deleteApiKey(\'' + k.id + '\')">Delete</button>'
              + '</div>';
          }).join('');
        }
      }
    } catch (err) {
      console.error('Failed to load usage dashboard:', err);
    }
  }

  function formatPeriod(p) {
    if (!p) return '';
    if (p.startsWith('last-') && p.endsWith('-days')) {
      var days = p.replace('last-', '').replace('-days', '');
      return 'Last ' + days + ' Days';
    }
    var parts = p.split('-');
    var months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    return months[parseInt(parts[1]) - 1] + ' ' + parts[0];
  }

  var providerDefaults = {
    'anthropic-api':  { url: 'https://api.anthropic.com', model: '' },
    'anthropic-oauth': { url: 'https://api.anthropic.com', model: '' },
    'openai-api':     { url: 'https://api.openai.com/v1', model: 'gpt-4o' },
    'openai-oauth':   { url: 'https://api.openai.com/v1', model: 'gpt-4o' },
    'kimi':           { url: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
    'deepseek':       { url: 'https://api.deepseek.com', model: 'deepseek-chat' },
    'groq':           { url: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
    'custom':         { url: '', model: '' },
  };

  function fillProviderDefaults(keyType) {
    var d = providerDefaults[keyType] || { url: '', model: '' };
    var urlEl = document.getElementById('apiKeyBaseUrl');
    var modelEl = document.getElementById('apiKeyDefaultModel');
    if (urlEl) urlEl.value = d.url;
    if (modelEl) modelEl.value = d.model;
  }

  var apiKeyTypeEl = document.getElementById('apiKeyType');
  if (apiKeyTypeEl) {
    apiKeyTypeEl.addEventListener('change', function() { fillProviderDefaults(this.value); });
    fillProviderDefaults(apiKeyTypeEl.value);
  }

  async function addApiKey() {
    if (!currentUser) return;
    var keyInput = document.getElementById('apiKeyInput');
    var keyType = document.getElementById('apiKeyType').value;
    var label = document.getElementById('apiKeyLabel').value;
    var baseUrl = document.getElementById('apiKeyBaseUrl').value.trim();
    var defaultModel = document.getElementById('apiKeyDefaultModel').value.trim();
    var key = keyInput.value.trim();
    if (!key) return alert('Please enter an API key');
    try {
      await fetch('/api/users/' + currentUser.id + '/api-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-User-Session': userSession() },
        body: JSON.stringify({ key: key, key_type: keyType, label: label || keyType, base_url: baseUrl, default_model: defaultModel })
      });
      keyInput.value = '';
      document.getElementById('apiKeyLabel').value = '';
      loadUsageDashboard();
    } catch (err) {
      alert('Failed to add key: ' + err.message);
    }
  }

  async function toggleApiKey(keyId, active) {
    if (!currentUser) return;
    await fetch('/api/users/' + currentUser.id + '/api-keys/' + keyId, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-User-Session': userSession() },
      body: JSON.stringify({ is_active: active })
    });
    loadUsageDashboard();
  }

  async function deleteApiKey(keyId) {
    if (!currentUser) return;
    if (!confirm('Delete this API key?')) return;
    await fetch('/api/users/' + currentUser.id + '/api-keys/' + keyId, {
      method: 'DELETE',
      headers: { 'X-User-Session': userSession() }
    });
    loadUsageDashboard();
  }

  document.getElementById('btnAddApiKey')?.addEventListener('click', addApiKey);

  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      (document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen || function(){}).call(document.documentElement).catch(function(){});
    } else {
      (document.exitFullscreen || document.webkitExitFullscreen || function(){}).call(document).catch(function(){});
    }
  }

  // Single-file action wrappers (called from per-file buttons)
  async function deleteFile(p) {
    if (!confirm('Delete ' + p.split('/').pop() + '?')) return;
    try {
      await fetch(fileUrl('/api/files?path=' + encodeURIComponent(p) + '&recursive=true'), { method: 'DELETE' });
      toast('Deleted', 'success');
      loadFiles();
    } catch { toast('Delete failed', 'error'); }
  }

  function downloadSingleFile(p) {
    window.open(fileUrl('/api/files/download?path=' + encodeURIComponent(p)));
  }

  async function renameFile(p) {
    const oldName = p.split('/').pop();
    const newName = prompt('Rename to:', oldName);
    if (!newName || newName === oldName) return;
    const dir = p.substring(0, p.length - oldName.length);
    try {
      await fetch(fileUrl('/api/files/rename'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: p, to: dir + newName }),
      });
      toast('Renamed', 'success');
      loadFiles();
    } catch { toast('Rename failed', 'error'); }
  }

  return {
    selectUser,
    showPasswordModal,
    closePasswordModal,
    submitPassword,
    navigateTo,
    stopProcessing,
    loadHome,
    openQuickTask,
    updateQuickTaskStatus,
    loadFiles,
    previewFile,
    viewVersion,
    revertVersion,
    toggleFileSelect,
    deleteFile,
    renameFile,
    downloadFile: downloadSingleFile,
    openProject,
    openProjectModal: function(id) { openProjectModal(id); },
    saveProject,
    toggleDeliverable: doToggleDeliverable,
    editDeliverable: doEditDeliverable,
    deleteDeliverable: doDeleteDeliverable,
    deleteBlocker: doDeleteBlocker,
    deletePriority: doDeletePriority,
    deleteTimeEntry: doDeleteTimeEntry,
    editFinancials: function() { openProjectItemModal('financials'); },
    restoreProject: restoreProjectById,
    changeWorkTaskStatus,
    deleteProjectWorkTask,
    stopTimerFromSidebar,
    cancelTimer,
    startTimerForProject,
    editTimeEntry,
    toggleAutomation,
    deleteAutomation,
    useAutoTemplate,
    viewVaultEntry,
    openPromptBuilder,
    closePromptBuilder,
    updatePromptPreview,
    filterPromptFiles,
    togglePromptFile,
    removePromptFile,
    sendPrompt,
    closeScrubModal,
    closeModal: function(id) { document.getElementById(id)?.classList.add('hidden'); },
    speakMessage: (btn) => speakText(btn.dataset.text, btn),
    // Calendar
    loadCalendarEvents,
    openCalEventModal,
    // Connected Accounts
    loadConnectedAccounts,
    pushCalendarEvent,
    pushAllLocalEvents,
    // Email
    viewEmail,
    viewEmailInReader,
    closeEmailReader,
    updateReadOnlyLabel,
    openEmailAccountModal,
    deleteEmailAccount: deleteEmailAccountById,
    loadMoreEmails,
      toggleAlarm,
      editAlarm,
      deleteAlarm,
      applyAlarmTemplate,
      snoozeAlarm,
      dismissAlarm,
      // Usage Dashboard
      loadUsageDashboard,
      toggleFullscreen,
      toggleApiKey,
      deleteApiKey,
  };
})();
