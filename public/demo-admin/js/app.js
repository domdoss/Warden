// Warden Dashboard v2

// Auto-inject admin session header on all API requests
(function() {
  const _fetch = window.fetch;
  window.fetch = function(url, opts) {
    if (typeof url === 'string' && url.startsWith('/api/')) {
      const session = localStorage.getItem('dockbox-admin-session');
      if (session) {
        opts = opts || {};
        opts.headers = opts.headers || {};
        if (opts.headers instanceof Headers) {
          if (!opts.headers.has('X-Admin-Session')) opts.headers.set('X-Admin-Session', session);
        } else {
          opts.headers['X-Admin-Session'] = opts.headers['X-Admin-Session'] || session;
        }
      }
    }
    return _fetch.call(this, url, opts);
  };
})();

const Warden = (() => {
  // --- State ---
  let currentView = localStorage.getItem('dockbox-view') || 'home';
  let chatLastTimestamp = '';
  let filePath = '.';
  let statusInterval = null;
  let chatInterval = null;
  let selectedFiles = new Set();
  let currentVaultId = null;
  let chatJid = localStorage.getItem('dockbox-chat-jid') || 'web:dashboard';
  let chatPolling = false;
  let adminAssistantName = 'Warden';
  let adminLocalAssistantName = '';
  let knownMsgIds = new Set();
  let confirmCallback = null;
  let unreadCount = 0;
  let lastChatViewTime = Date.now();
  let adminNotifications = [];
  let commandPaletteOpen = false;
  let searchQuery = '';

  function botModelClass(m) {
    if (!m.is_bot_message) return '';
    if (m.sender === 'assistant:local') return ' ollama';
    if (m.id && m.id.startsWith('ipc-')) return ' ipc';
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
      html += '<div class="avatar-pip" style="background:'+bg+'" title="'+esc(u.name || '')+'">'+initial+'</div>';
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

  // --- Helpers ---

  function esc(s) {
    const d = document.createElement('div');
    d.textContent = String(s);
    return d.innerHTML;
  }

  function escAttr(s) {
    return String(s).replace(/'/g, "\\'").replace(/"/g, '&quot;');
  }

  function fmtUptime(s) {
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + 'd ' + h + 'h';
    if (h > 0) return h + 'h ' + m + 'm';
    if (m > 0) return m + 'm ' + (s % 60) + 's';
    return s + 's';
  }

  function fmtBytes(b) {
    if (b < 1024) return b + ' B';
    if (b < 1024 ** 2) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1024 ** 3) return (b / 1024 ** 2).toFixed(1) + ' MB';
    return (b / 1024 ** 3).toFixed(1) + ' GB';
  }



  function toast(message, type = 'info', duration = 3500) {
    const container = document.getElementById('toastContainer');
    const el = document.createElement('div');
    el.className = 'toast ' + type;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.classList.add('toast-exit');
      setTimeout(() => el.remove(), 200);
    }, duration);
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
      const sess = localStorage.getItem('dockbox-admin-session');
      if (sess) xhr.setRequestHeader('X-Admin-Session', sess);

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          const p = Math.round((e.loaded / e.total) * 100);
          fill.style.width = p + '%';
          pct.textContent = p + '%';
        }
      };
      xhr.onload = () => {
        fill.style.width = '100%';
        pct.textContent = '100%';
        el.classList.add('upload-done');
        setTimeout(() => { el.classList.add('toast-exit'); setTimeout(() => el.remove(), 200); }, 1200);
        resolve(xhr);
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

  // --- Mobile Sidebar ---

  function toggleSidebar() {
    const sidebar = document.getElementById('sidebar');
    const overlay = document.getElementById('sidebarOverlay');
    const isOpen = sidebar.classList.contains('open');
    sidebar.classList.toggle('open', !isOpen);
    overlay.classList.toggle('visible', !isOpen);
  }

  function closeSidebar() {
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebarOverlay').classList.remove('visible');
  }

  // --- Fullscreen ---

  function toggleFullscreen() {
    closeSidebar();
    if (!document.fullscreenElement) {
      (document.documentElement.requestFullscreen
        ? document.documentElement.requestFullscreen()
        : document.documentElement.webkitRequestFullscreen
          ? document.documentElement.webkitRequestFullscreen()
          : Promise.resolve()
      ).catch(() => {});
    } else {
      (document.exitFullscreen
        ? document.exitFullscreen()
        : document.webkitExitFullscreen
          ? document.webkitExitFullscreen()
          : Promise.resolve()
      ).catch(() => {});
    }
  }

  document.addEventListener('fullscreenchange', () => {
    const isFs = !!document.fullscreenElement;
    const expand = document.querySelector('.fs-icon-expand');
    const compress = document.querySelector('.fs-icon-compress');
    const label = document.querySelector('#btnFullscreen span');
    if (expand) expand.style.display = isFs ? 'none' : '';
    if (compress) compress.style.display = isFs ? '' : 'none';
    if (label) label.textContent = isFs ? 'Exit Full' : 'Fullscreen';
  });

  // --- Navigation ---

  function navigateTo(view) {
    // Fall back to 'home' if the view doesn't exist
    if (!document.getElementById('view-' + view)) view = 'home';
    // Always dismiss the file drop overlay when navigating away
    document.getElementById('dropOverlay')?.classList.add('hidden');
    document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    const navEl = document.querySelector(`[data-view="${view}"]`);
    if (navEl) navEl.classList.add('active');
    const viewEl = document.getElementById('view-' + view);
    if (viewEl) viewEl.classList.add('active');
    currentView = view;
    localStorage.setItem('dockbox-view', view);
    closeSidebar(); // close mobile sidebar on nav

    if (view === 'home') refreshHome();
    if (view === 'chat') { loadChatGroups().then(() => { updateAdminTriggerToggle(); loadChat(); }); lastChatViewTime = Date.now(); unreadCount = 0; updateNotifBadge(); fetch('/api/status').then(r=>r.json()).then(d=>updateModelSelectOllama(d.ollamaEnabled===true||d.ollamaEnabled==='true',d.defaultModelMode,d.ollamaChatModel)).catch(()=>{}); }
    if (view === 'files') loadFiles();
    if (view === 'tasks') loadTasks();
    if (view === 'skills') renderSkills();
    if (view === 'vault') loadVault();
    if (view === 'settings') loadSettings();
    if (view === 'users') loadUsers();
    if (view === 'apikeys') loadAdminApiKeys();
    if (view === 'backup') loadBackup();

    // Clear search
    document.getElementById('globalSearch').value = '';
    searchQuery = '';
  }

  // --- Theme ---

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('dockbox-theme', theme);
  }

  function toggleTheme() {
    const current = localStorage.getItem('dockbox-theme') || 'light';
    applyTheme(current === 'dark' ? 'light' : 'dark');
  }

  // --- UI Scale ---

  function initScale() {
    // Scaling removed — always 100%, clear any stale zoom
    document.documentElement.style.zoom = '';
    localStorage.removeItem('dockbox-scale');
  }

  function applyScale() {
    document.documentElement.style.zoom = '';
    localStorage.removeItem('dockbox-scale');
  }

  // --- Status ---

  let lastStatusData = null;
  let ollamaChecked = false;

  async function refreshStatus() {
    try {
      const r = await fetch('/api/status');
      const d = await r.json();
      lastStatusData = d;
      document.getElementById('statusText').textContent = 'Up ' + fmtUptime(d.uptime);
      document.querySelector('.status-dot').style.background = 'var(--color-secondary)';

      // On first status load, update model dropdown based on Ollama state
      if (!ollamaChecked) {
        ollamaChecked = true;
        const ollamaOn = d.ollamaEnabled === true || d.ollamaEnabled === 'true';
        if (ollamaOn) {
          refreshOllamaModels().then(function() {
            updateModelSelectOllama(ollamaOn, d.defaultModelMode, d.ollamaChatModel);
          });
        } else {
          updateModelSelectOllama(ollamaOn, d.defaultModelMode, d.ollamaChatModel);
        }
      }

      if (currentView === 'home') renderHomeData(d);
    } catch {
      document.getElementById('statusText').textContent = 'Disconnected';
      document.querySelector('.status-dot').style.background = 'var(--color-error)';
    }
  }

  async function refreshHome() {
    if (lastStatusData) renderHomeData(lastStatusData);
    await refreshStatus();
    loadActivityFeed();
  }

  function renderHomeData(d) {
    const scheduledTasks = d.scheduledTasks || 0;
    const activeContainers = d.groups.filter(g => g.active).length;
    const activeGroups = activeContainers;

    document.getElementById('kpiGrid').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-icon blue">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
        </div>
        <div class="kpi-label">Uptime</div>
        <div class="kpi-value">${esc(fmtUptime(d.uptime))}</div>
      </div>
      <div class="kpi-card kpi-clickable" onclick="Warden.showActiveContainers()">
        <div class="kpi-icon green">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="20" height="12" rx="2"/><line x1="6" y1="10" x2="6" y2="14"/><line x1="10" y1="10" x2="10" y2="14"/></svg>
        </div>
        <div class="kpi-label">Active Containers</div>
        <div class="kpi-value">${esc(String(activeContainers))}</div>
      </div>
      <div class="kpi-card kpi-clickable" onclick="Warden.showActiveGroups()">
        <div class="kpi-icon amber">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></svg>
        </div>
        <div class="kpi-label">Sessions</div>
        <div class="kpi-value">${esc(String(d.groups.length))}</div>
      </div>
      <div class="kpi-card kpi-clickable" onclick="Warden.navigateTo('tasks')">
        <div class="kpi-icon ${scheduledTasks > 0 ? 'red' : 'blue'}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>
        </div>
        <div class="kpi-label">Automations</div>
        <div class="kpi-value">${esc(String(scheduledTasks))}</div>
      </div>
    `;

    // System health
    const channels = d.channels.length;
    document.getElementById('systemHealth').innerHTML = `
      <div class="health-item">
        <span class="health-label">Service</span>
        <span class="health-value"><span class="health-dot green"></span> Online</span>
      </div>
      <div class="health-item">
        <span class="health-label">Assistant</span>
        <span class="health-value">${esc(d.assistant)}</span>
      </div>
      <div class="health-item">
        <span class="health-label">Connectors</span>
        <span class="health-value">${esc(String(channels))}</span>
      </div>
      <div class="health-item">
        <span class="health-label">Active Sessions</span>
        <span class="health-value"><span class="health-dot ${activeGroups > 0 ? 'green' : 'amber'}"></span> ${activeGroups}/${d.groups.length}</span>
      </div>
      ${d.system ? `
      <div class="health-item">
        <span class="health-label">CPU</span>
        <span class="health-value" style="display:flex;align-items:center;gap:8px">${svgRing(d.system.cpuPercent, 32, d.system.cpuPercent > 80 ? '#ef4444' : d.system.cpuPercent > 50 ? '#f59e0b' : '#10b981')} ${d.system.cpuCores} cores</span>
      </div>
      <div class="health-item">
        <span class="health-label">Memory</span>
        <span class="health-value" style="display:flex;align-items:center;gap:8px">${svgRing(d.system.memPercent, 32, d.system.memPercent > 80 ? '#ef4444' : d.system.memPercent > 50 ? '#f59e0b' : '#10b981')} ${fmtBytes(d.system.memUsedBytes)} / ${fmtBytes(d.system.memTotalBytes)}</span>
      </div>` : ''}
    `;
  }

  async function loadActivityFeed() {
    try {
      const r = await fetch('/api/messages?jid=' + encodeURIComponent(chatJid) + '&limit=20');
      const d = await r.json();
      const feed = document.getElementById('activityFeed');
      if (!d.messages || d.messages.length === 0) {
        feed.innerHTML = '<div class="empty-state"><p class="empty-desc">No recent activity</p></div>';
        return;
      }
      feed.innerHTML = '<div class="timeline-feed">' + d.messages.slice().reverse().slice(0, 8).map(m => {
        const isBot = m.is_bot_message;
        const time = formatMsgTime(m.timestamp);
        const sender = isBot ? 'Bot' : (m.sender_name || m.sender || 'You');
        const initial = sender.charAt(0).toUpperCase();
        const text = m.content.substring(0, 120) + (m.content.length > 120 ? '...' : '');
        const isFile = m.content.startsWith('[File:') || m.content.startsWith('[Image:');
        const dotClass = isBot ? 'bot' : isFile ? 'file' : 'msg';
        return `<div class="timeline-item">
          <div class="timeline-dot ${dotClass}"></div>
          <div class="timeline-body">
            <div class="timeline-avatar" style="background:${senderColor(sender)}">${esc(initial)}</div>
            <div class="timeline-content">
              <div class="timeline-text">${esc(text)}</div>
              <div class="timeline-meta"><span style="color:${senderColor(sender)};font-weight:600">${esc(sender)}</span> &middot; ${time}</div>
            </div>
          </div>
        </div>`;
      }).join('') + '</div>';
    } catch {
      document.getElementById('activityFeed').innerHTML = '<div class="empty-state"><p class="empty-desc">Unable to load activity</p></div>';
    }
  }

  // --- Chat ---

  let chatGroups = [];

  async function loadChatGroups() {
    try {
      const r = await fetch('/api/groups');
      const d = await r.json();
      chatGroups = d.groups || [];
      const sel = document.getElementById('chatGroupSelect');
      sel.innerHTML = '';
      // Non-dashboard sessions first, then Admin at the end
      for (const g of chatGroups) {
        if (g.jid === 'web:dashboard') continue;
        const channel = g.jid.startsWith('tg:') ? 'TG' : g.jid.startsWith('wa:') ? 'WA' : g.jid.startsWith('slack:') ? 'Slack' : g.jid.startsWith('discord:') ? 'DC' : '';
        const label = (channel ? channel + ': ' : '') + (g.name || g.folder);
        sel.innerHTML += `<option value="${escAttr(g.jid)}">${esc(label)}</option>`;
      }
      sel.innerHTML += `<option value="web:dashboard">Admin</option>`;
      sel.value = chatJid;
    } catch { /* keep default */ }
  }

  function switchChat(jid) {
    chatJid = jid;
    localStorage.setItem('dockbox-chat-jid', jid);
    updateAdminTriggerToggle();
    loadChat();
  }

  function updateAdminTriggerToggle() {
    const wrap = document.getElementById('triggerToggle');
    const label = document.getElementById('triggerToggleLabel');
    const checkbox = document.getElementById('triggerCheckbox');
    if (!wrap || !label || !checkbox) return;
    const group = chatGroups.find(g => g.jid === chatJid);
    if (!group) {
      wrap.style.visibility = 'hidden';
      checkbox.disabled = true;
      return;
    }
    wrap.style.visibility = 'visible';
    checkbox.disabled = false;
    checkbox.checked = !!group.requiresTrigger;
    label.textContent = '@' + adminAssistantName;
  }

  async function adminToggleTrigger() {
    const checkbox = document.getElementById('triggerCheckbox');
    const newValue = checkbox.checked;
    const jid = chatJid;
    const group = chatGroups.find(g => g.jid === jid);
    if (!group) return;
    // Update immediately so switching chats won't lose the state
    group.requiresTrigger = newValue;
    try {
      const r = await fetch('/api/groups/' + encodeURIComponent(jid), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requiresTrigger: newValue })
      });
      if (!r.ok) {
        group.requiresTrigger = !newValue;
        checkbox.checked = !newValue;
      }
    } catch (e) {
      group.requiresTrigger = !newValue;
      checkbox.checked = !newValue;
      console.error('Failed to toggle trigger:', e);
    }
  }

  async function loadChat() {
    chatLastTimestamp = '';
    knownMsgIds.clear();

    document.getElementById('chatMessages').innerHTML = `
      <div class="chat-empty-state" id="chatEmptyState">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="width:48px;height:48px;color:var(--color-text-tertiary)"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>
        <p class="empty-title">No messages yet</p>
        <p class="empty-desc">Start a conversation with your assistant.</p>
      </div>`;
    await pollChat();
    if (!chatInterval) chatInterval = setInterval(pollChat, 2000);
  }

  function renderMarkdown(text) {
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
    html = html.replace(/\x00THINKING_(\d+)\x00/g, function(_, idx) {
      var content = esc(thinkingBlocks[parseInt(idx)]).replace(/\n/g, '<br>');
      return '<details class="msg-thinking"><summary>Thinking</summary><div class="msg-thinking-content">' + content + '</div></details>';
    });
    return html;
  }

  function getChatGroupFolder() {
    if (!chatGroups || !chatGroups.length) return '';
    const g = chatGroups.find(g => g.jid === chatJid);
    return g ? g.folder : '';
  }

  function renderAttachments(html, groupFolder) {
    if (!groupFolder) return html;
    const adminSess = localStorage.getItem('dockbox-admin-session') || '';
    html = html.replace(/\[Image:\s*([^\]]+)\]/g, (_, p) => {
      const serveUrl = '/api/files/serve?path=' + encodeURIComponent(groupFolder + '/' + p.trim()) + '&adminsession=' + encodeURIComponent(adminSess);
      const fname = p.trim().split('/').pop();
      return `<a href="${serveUrl}" target="_blank" class="chat-img-link"><img src="${serveUrl}" class="chat-img" alt="${escAttr(p.trim())}" loading="lazy" onerror="this.style.display='none';this.parentElement.innerHTML='&#128206; <span>${escAttr(fname)}</span> <span style=color:var(--color-text-secondary,#888);font-size:.75rem>(image not found)</span>';this.parentElement.className='chat-file-link'"></a>`;
    });
    html = html.replace(/\[File:\s*([^\]]+)\]/g, (_, p) => {
      const dlUrl = '/api/files/download?path=' + encodeURIComponent(groupFolder + '/' + p.trim()) + '&adminsession=' + encodeURIComponent(adminSess);
      const fname = p.trim().split('/').pop();
      return `<a href="${dlUrl}" class="chat-file-link" download>&#128206; ${esc(fname)}</a>`;
    });
    return html;
  }

  async function pollChat() {
    if (currentView !== 'chat' || chatPolling) return;
    chatPolling = true;
    try {
      const r = await fetch('/api/messages?jid=' + encodeURIComponent(chatJid) + '&since=' + encodeURIComponent(chatLastTimestamp) + '&limit=100');
      const d = await r.json();
      if (d.messages && d.messages.length > 0) {
        const el = document.getElementById('chatMessages');
        const emptyState = document.getElementById('chatEmptyState');
        if (emptyState) emptyState.remove();
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        d.messages.filter(m => !knownMsgIds.has(m.id)).forEach(m => {
          knownMsgIds.add(m.id);
          if (m.is_bot_message) {
            document.querySelectorAll('.msg.msg-processing').forEach(e => e.classList.remove('msg-processing'));
          }
          const isSent = m.is_from_me && !m.is_bot_message;
          const indicator = document.getElementById('typingIndicator');
          const isProcessing = isSent && indicator && !indicator.classList.contains('hidden');
          const div = document.createElement('div');
          div.className = 'msg ' + (isSent ? 'sent' : 'received') + botModelClass(m) + (isProcessing ? ' msg-processing' : '');
          div.setAttribute('data-msg-ref', m.id);
          const time = formatMsgTime(m.timestamp);
          const sender = m.is_bot_message ? (m.sender_name || '') : (m.sender_name || m.sender);
          const gFolder = getChatGroupFolder();
          let content = m.is_bot_message ? renderMarkdown(m.content) : esc(m.content);
          content = renderAttachments(content, gFolder);
          const senderHtml = sender ? `<span style="color:${senderColor(sender)};font-weight:600">${esc(sender)}</span> &middot; ` : '';
          div.innerHTML = `<div class="msg-text">${content}</div><div class="msg-meta">${senderHtml}${time}</div>`;
          el.appendChild(div);
        });
        chatLastTimestamp = d.messages[d.messages.length - 1].timestamp;
        if (atBottom) el.scrollTop = el.scrollHeight;
      }
    } catch (e) { console.error('pollChat error:', e); }
    chatPolling = false;

    // Show typing indicator when bot is actively working on this chat's group
    try {
      if (lastStatusData && lastStatusData.groups) {
        const group = lastStatusData.groups.find(g => g.jid === chatJid);
        const indicator = document.getElementById('typingIndicator');
        if (group && group.active && !group.idle) {
          // Safety: auto-hide after 2 minutes to prevent stuck indicators
          if (!indicator.dataset.shownSince) indicator.dataset.shownSince = String(Date.now());
          const shownFor = Date.now() - Number(indicator.dataset.shownSince);
          if (shownFor > 120000) {
            indicator.classList.add('hidden');
            indicator.dataset.wasActive = '';
            indicator.dataset.shownSince = '';
          } else {
            indicator.classList.remove('hidden');
            indicator.dataset.wasActive = '1';
            const statusEl = indicator.querySelector('.typing-status') || (() => {
              const s = document.createElement('div');
              s.className = 'typing-status';
              indicator.insertBefore(s, indicator.firstChild);
              return s;
            })();
            if (group.activity && group.activity.label) {
              statusEl.textContent = group.activity.label;
            } else if (group.activity && group.activity.phase === 'rate_limited') {
              statusEl.textContent = 'Waiting (rate limited)...';
            } else {
              statusEl.textContent = 'Thinking...';
            }
          }
        } else {
          if (indicator.dataset.wasActive === '1') {
            indicator.dataset.wasActive = '';
            // Container just finished — poll immediately for the response
            setTimeout(pollChat, 500);
          }
          indicator.classList.add('hidden');
          indicator.dataset.shownSince = '';
          document.querySelectorAll('.msg.msg-processing').forEach(e => e.classList.remove('msg-processing'));
        }
      }
    } catch {}
  }

  // Poll for notifications when not on chat view
  async function pollNotifications() {
    if (currentView === 'chat') return;
    try {
      const r = await fetch('/api/messages?jid=' + encodeURIComponent(chatJid) + '&since=' + encodeURIComponent(new Date(lastChatViewTime).toISOString()) + '&limit=50');
      const d = await r.json();
      if (d.messages) {
        const newBotMsgs = d.messages.filter(m => m.is_bot_message);
        if (newBotMsgs.length > unreadCount) {
          unreadCount = newBotMsgs.length;
          updateNotifBadge();
        }
      }
    } catch {}
  }

  function updateNotifBadge() {
    const badge = document.getElementById('notifBadge');
    const chatBadge = document.getElementById('chatBadge');
    if (unreadCount > 0) {
      badge.textContent = unreadCount;
      badge.classList.remove('hidden');
      chatBadge.textContent = unreadCount;
      chatBadge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
      chatBadge.classList.add('hidden');
    }
  }

  function notifTimeAgo(ts) {
    var s = Math.floor((Date.now() - new Date(ts).getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  }

  function renderNotifDropdown() {
    var list = document.getElementById('notifDropdownList');
    if (!list) return;
    if (adminNotifications.length === 0) {
      list.innerHTML = '<div class="notif-empty">No notifications</div>';
      return;
    }
    list.innerHTML = adminNotifications.map(function(n) {
      var icons = { ping: '\u{1F514}', work_task: '\u{1F4CB}', chat_complete: '\u{1F4AC}', task: '\u{2705}' };
      var icon = icons[n.type] || '\u{1F514}';
      var cls = n.read ? '' : ' unread';
      var ago = notifTimeAgo(n.timestamp);
      return '<div class="notif-item' + cls + '" data-id="' + n.id + '">' +
        '<div class="notif-item-icon ' + (n.type || 'ping') + '">' + icon + '</div>' +
        '<div class="notif-item-body">' +
          '<div class="notif-item-msg">' + esc(n.message) + '</div>' +
          '<div class="notif-item-time">' + ago + '</div>' +
        '</div></div>';
    }).join('');
  }

  function toggleNotifDropdown() {
    var dd = document.getElementById('notifDropdown');
    if (!dd) return;
    var wasHidden = dd.classList.contains('hidden');
    dd.classList.toggle('hidden');
    if (wasHidden) renderNotifDropdown();
  }

  async function fetchNotifications() {
    try {
      const r = await fetch('/api/users/__admin__/notification-list?limit=50');
      if (!r.ok) return;
      const d = await r.json();
      adminNotifications = (d.notifications || []).map(function(n) {
        return {
          id: n.id,
          type: n.type || 'ping',
          message: n.message || '',
          timestamp: n.timestamp || n.created_at || new Date().toISOString(),
          read: !!n.read,
        };
      });
      unreadCount = adminNotifications.filter(function(n) { return !n.read; }).length;
      updateNotifBadge();
      renderNotifDropdown();
    } catch {}
  }

  async function markAllNotifRead() {
    try {
      await fetch('/api/users/__admin__/notification-list/read-all', { method: 'PATCH' });
    } catch {}
  }

  function clearAdminNotifications() {
    markAllNotifRead();
    adminNotifications.forEach(function(n) { n.read = true; });
    unreadCount = 0;
    updateNotifBadge();
    renderNotifDropdown();
  }

  async function sendChat() {
    const input = document.getElementById('chatInput');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    input.style.height = 'auto';

    const modelSelect = document.getElementById('modelSelect');
    const model = modelSelect ? modelSelect.value : 'auto';

    try {
      const payload = { text, jid: chatJid, model };
      await fetch('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      // Show typing indicator
      const ti = document.getElementById('typingIndicator');
      ti.classList.remove('hidden');
      const statusEl = ti.querySelector('.typing-status') || (() => {
        const s = document.createElement('div');
        s.className = 'typing-status';
        ti.insertBefore(s, ti.firstChild);
        return s;
      })();
      statusEl.textContent = 'Spinning up container...';
      await pollChat();
    } catch {
      toast('Failed to send message', 'error');
    }
  }

  // --- Voice Input ---

  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recognition = null;
  let isRecording = false;
  let voiceSilenceTimer = null;
  let voiceFinalText = '';
  let conversationMode = false;

  function showVoiceStatus(text) {
    const el = document.getElementById('voiceStatus');
    const textEl = document.getElementById('voiceStatusText');
    if (!el || !textEl) return;
    textEl.textContent = text || 'Listening...';
    el.classList.remove('hidden');
  }

  function hideVoiceStatus() {
    const el = document.getElementById('voiceStatus');
    if (el) el.classList.add('hidden');
  }

  function startRecording() {
    if (isRecording) return;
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
      input.style.height = Math.min(input.scrollHeight, 150) + 'px';
      showVoiceStatus(current ? current : 'Listening...');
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
      clearTimeout(voiceSilenceTimer);
      voiceSilenceTimer = setTimeout(() => {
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
        showVoiceStatus('Listening...');
        setTimeout(() => { if (conversationMode) startRecording(); }, 500);
      } else {
        hideVoiceStatus();
        if (conversationMode && e.error !== 'aborted') exitConversationMode();
      }
    };
    recognition.onend = () => {
      clearTimeout(voiceSilenceTimer);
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
      const modelSelect = document.getElementById('modelSelect');
      const model = modelSelect ? modelSelect.value : 'auto';
      const payload = { text, jid: chatJid, model };
      await fetch('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      toast('Voice: ' + text.slice(0, 60), 'info', 2500);
      if (conversationMode) {
        showVoiceStatus('Waiting for response...');
        await waitForVoiceReply();
      } else {
        await pollChat();
      }
    } catch (e) {
      console.error('sendVoiceText error:', e);
      toast('Voice send failed', 'error');
    }
  }

  async function waitForVoiceReply() {
    const maxWait = 120000;
    const start = Date.now();
    while (Date.now() - start < maxWait) {
      if (!conversationMode) return;
      try {
        const r = await fetch('/api/messages?jid=' + encodeURIComponent(chatJid) + '&since=' + encodeURIComponent(chatLastTimestamp) + '&limit=100');
        const d = await r.json();
        if (d.messages && d.messages.length > 0) {
          const newMsgs = d.messages.filter(m => !knownMsgIds.has(m.id));
          const botMsg = newMsgs.find(m => m.is_bot_message);
          const el = document.getElementById('chatMessages');
          const emptyState = document.getElementById('chatEmptyState');
          if (emptyState) emptyState.remove();
          newMsgs.forEach(m => {
            knownMsgIds.add(m.id);
            const isSent = m.is_from_me && !m.is_bot_message;
            const div = document.createElement('div');
            div.className = 'msg ' + (isSent ? 'sent' : 'received') + botModelClass(m);
            const time = formatMsgTime(m.timestamp);
            const sender = m.is_bot_message ? (m.sender_name || '') : (m.sender_name || m.sender);
            const gFolder = getChatGroupFolder();
            let content = m.is_bot_message ? renderMarkdown(m.content) : esc(m.content);
            content = renderAttachments(content, gFolder);
            const senderHtml = sender ? `<span style="color:${senderColor(sender)};font-weight:600">${esc(sender)}</span> &middot; ` : '';
            div.innerHTML = `<div class="msg-text">${content}</div><div class="msg-meta">${senderHtml}${time}</div>`;
            el.appendChild(div);
          });
          chatLastTimestamp = d.messages[d.messages.length - 1].timestamp;
          el.scrollTop = el.scrollHeight;
          if (botMsg) {
            conversationSpeak(botMsg.content);
            return;
          }
        }
      } catch (e) { console.error('waitForVoiceReply poll error:', e); }
      await new Promise(r => setTimeout(r, 1500));
    }
    if (conversationMode) {
      showVoiceStatus('No response — tap mic to continue');
    }
  }

  function conversationSpeak(text) {
    if (!('speechSynthesis' in window) || !conversationMode) {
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
        setTimeout(() => { if (conversationMode) startRecording(); }, 600);
      }
    };
    utterance.onerror = () => {
      if (conversationMode) {
        setTimeout(() => { if (conversationMode) startRecording(); }, 600);
      }
    };
    speechSynthesis.speak(utterance);
  }

  // --- Files ---

  async function loadFiles(p) {
    if (p !== undefined) filePath = p;
    try {
      const r = await fetch('/api/files?path=' + encodeURIComponent(filePath));
      const d = await r.json();
      renderBreadcrumbs();
      renderFileList(d.entries);
    } catch {
      document.getElementById('fileList').innerHTML = '<div class="empty-state"><p class="empty-title">Unable to load files</p></div>';
    }
  }

  function renderBreadcrumbs() {
    const parts = filePath === '.' ? [] : filePath.split('/');
    let html = '<span class="breadcrumb" onclick="Warden.loadFiles(\'.\')">sessions</span>';
    let acc = '';
    for (let i = 0; i < parts.length; i++) {
      acc += (acc ? '/' : '') + parts[i];
      const isCurrent = i === parts.length - 1;
      html += '<span class="breadcrumb-sep">/</span>';
      if (isCurrent) html += `<span class="breadcrumb current">${esc(parts[i])}</span>`;
      else html += `<span class="breadcrumb" onclick="Warden.loadFiles('${escAttr(acc)}')">${esc(parts[i])}</span>`;
    }
    document.getElementById('breadcrumbs').innerHTML = html;
  }

  function renderFileList(entries) {
    selectedFiles.clear();
    updateScrubButton();
    const fileList = document.getElementById('fileList');

    if (!entries || entries.length === 0) {
      fileList.innerHTML = '<div class="empty-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="width:40px;height:40px"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg><p class="empty-title">Empty directory</p><p class="empty-desc">Upload files or create a folder to get started.</p></div>';
      return;
    }

    // Filter by search if active
    let filtered = entries;
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      filtered = entries.filter(e => e.name.toLowerCase().includes(q));
    }

    const files = filtered.filter(e => e.type === 'file');
    const selectAll = files.length > 0
      ? `<div class="file-select-all"><input type="checkbox" class="file-checkbox" id="selectAllFiles" onchange="Warden.toggleSelectAll(this.checked)"><label for="selectAllFiles">Select all files</label></div>`
      : '';

    fileList.innerHTML = selectAll + filtered.map(e => {
      const size = e.type === 'dir' ? '' : fmtBytes(e.size);
      const date = e.mtime ? new Date(e.mtime).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
      const p = filePath === '.' ? e.name : filePath + '/' + e.name;
      const onclick = e.type === 'dir'
        ? `Warden.loadFiles('${escAttr(p)}')`
        : `Warden.previewFile('${escAttr(p)}')`;

      // Determine icon class and SVG by file type/extension
      let iconClass, iconSvg;
      if (e.type === 'dir') {
        iconClass = 'folder';
        iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>';
      } else {
        const ext = e.name.split('.').pop().toLowerCase();
        if (['pdf'].includes(ext)) {
          iconClass = 'pdf';
          iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>';
        } else if (['doc','docx','txt','md','rtf'].includes(ext)) {
          iconClass = 'doc';
          iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><line x1="10" y1="9" x2="8" y2="9"/></svg>';
        } else if (['csv','xls','xlsx','numbers','ods'].includes(ext)) {
          iconClass = 'sheet';
          iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="3" x2="9" y2="21"/></svg>';
        } else if (['png','jpg','jpeg','gif','webp','svg','ico','bmp','tiff'].includes(ext)) {
          iconClass = 'img';
          iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>';
        } else if (['js','ts','jsx','tsx','py','html','css','json','sh','go','rs','java','cpp','c','rb','php'].includes(ext)) {
          iconClass = 'code';
          iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>';
        } else if (['zip','tar','gz','rar','7z','bz2'].includes(ext)) {
          iconClass = 'zip';
          iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px"><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/></svg>';
        } else if (['mp3','wav','flac','aac','ogg','m4a'].includes(ext)) {
          iconClass = 'audio';
          iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';
        } else if (['mp4','mov','avi','mkv','webm'].includes(ext)) {
          iconClass = 'video';
          iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>';
        } else {
          iconClass = 'file';
          iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
        }
      }

      const checkbox = e.type === 'file'
        ? `<input type="checkbox" class="file-checkbox" onclick="event.stopPropagation(); Warden.toggleFileSelect('${escAttr(p)}', this.checked)" data-path="${escAttr(p)}">`
        : '<span style="width:16px;flex-shrink:0"></span>';

      const meta = [size, date].filter(Boolean).join(' · ');

      return `<div class="file-row" onclick="${onclick}">
        ${checkbox}
        <div class="file-icon ${iconClass}">${iconSvg}</div>
        <div class="file-info">
          <div class="file-name">${esc(e.name)}${e.scrubbed ? ' <span class="badge-scrubbed">scrubbed</span>' : ''}</div>
          ${meta ? `<div class="file-meta">${meta}</div>` : ''}
        </div>
        <div class="file-actions-row">
          <button class="btn btn-ghost btn-sm" onclick="event.stopPropagation(); Warden.downloadFile('${escAttr(p)}')">Download</button>
          <button class="btn btn-ghost btn-sm" onclick="event.stopPropagation(); Warden.renameFile('${escAttr(p)}')">Rename</button>
          <button class="btn btn-danger btn-sm" onclick="event.stopPropagation(); Warden.deleteFile('${escAttr(p)}')">Delete</button>
        </div>
      </div>`;
    }).join('');
  }

  function toggleFileSelect(p, checked) {
    if (checked) selectedFiles.add(p);
    else selectedFiles.delete(p);
    updateScrubButton();
  }

  function toggleSelectAll(checked) {
    document.querySelectorAll('.file-checkbox[data-path]').forEach(cb => {
      cb.checked = checked;
      const p = cb.dataset.path;
      if (checked) selectedFiles.add(p);
      else selectedFiles.delete(p);
    });
    updateScrubButton();
  }

  function updateScrubButton() {
    const btn = document.getElementById('btnScrubSelected');
    if (selectedFiles.size > 0) {
      btn.classList.remove('hidden');
      btn.textContent = `Scrub ${selectedFiles.size} file${selectedFiles.size > 1 ? 's' : ''}`;
    } else {
      btn.classList.add('hidden');
    }
  }

  async function previewFile(p) {
    try {
      const r = await fetch('/api/files/read?path=' + encodeURIComponent(p));
      if (!r.ok) { downloadFile(p); return; }
      const d = await r.json();
      document.getElementById('previewTitle').textContent = p.split('/').pop();
      document.getElementById('previewBody').textContent = d.content;
      openModal('previewModal');
    } catch {}
  }

  function closePreview() { closeModal('previewModal'); }

  function downloadFile(p) {
    const sess = localStorage.getItem('dockbox-admin-session') || '';
    window.open('/api/files/download?path=' + encodeURIComponent(p) + '&adminsession=' + encodeURIComponent(sess));
  }

  function deleteFile(p) {
    const name = p.split('/').pop();
    showConfirm('Delete File', 'Delete "' + name + '"? This cannot be undone.', async () => {
      try {
        const r = await fetch('/api/files?path=' + encodeURIComponent(p) + '&recursive=true', { method: 'DELETE' });
        if (r.ok) toast('File deleted', 'success');
        else { const d = await r.json().catch(() => ({})); toast('Delete failed: ' + (d.error || 'Unknown error'), 'error'); }
      } catch { toast('Delete failed', 'error'); }
      loadFiles();
    });
  }

  function renameFile(p) {
    const name = prompt('New name:', p.split('/').pop());
    if (!name) return;
    const dir = p.includes('/') ? p.substring(0, p.lastIndexOf('/')) : '.';
    const to = dir === '.' ? name : dir + '/' + name;
    fetch('/api/files/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: p, to })
    }).then(() => {
      toast('File renamed', 'success');
      loadFiles();
    });
  }

  async function createFolder() {
    const name = prompt('Folder name:');
    if (!name) return;
    const p = filePath === '.' ? name : filePath + '/' + name;
    await fetch('/api/files/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: p })
    });
    toast('Folder created', 'success');
    loadFiles();
  }

  async function uploadFiles(files) {
    const uploadedPaths = [];
    for (const file of files) {
      try {
        await uploadWithProgress('/api/files/upload?path=' + encodeURIComponent(filePath), file);
        uploadedPaths.push((filePath ? filePath + '/' : '') + file.name);
      } catch {
        // error shown by uploadWithProgress
      }
    }
    loadFiles();
    const scrubCheck = document.getElementById('scrubOnUpload');
    if (scrubCheck && scrubCheck.checked && uploadedPaths.length > 0) {
      selectedFiles = new Set(uploadedPaths);
      scrubSelected();
    }
  }

  // --- Automation ---

  const ADMIN_AUTO_TEMPLATES = [
    // Daily recurring
    { icon: '\u{2600}', label: 'Morning briefing (daily 8am)', time: '08:00', action: 'Send each user a morning briefing with their open tasks by priority, approaching deadlines, and anything requiring their attention today.' },
    { icon: '\u{1F319}', label: 'End-of-day digest (daily 5pm)', time: '17:00', action: 'Compile an end-of-day digest: tasks completed today, new tasks created, messages that need responses, and carry-overs for tomorrow. Send to admin.' },
    { icon: '\u{26A0}', label: 'Overdue task alerts (daily 9am)', time: '09:00', action: 'Check all work tasks for overdue items. Send each user a message listing their overdue tasks with how many days overdue.' },
    { icon: '\u{1F4E7}', label: 'Unanswered message check (daily 10am)', time: '10:00', action: 'Scan the last 24 hours of messages across all sessions. Flag any that appear to be questions or requests with no response.' },
    { icon: '\u{1F4BE}', label: 'Daily backup (daily 2am)', time: '02:00', action: 'Create compressed backups of all session workspace files and the database. Save to the backups folder with today\'s date. Delete backups older than 30 days.' },
    { icon: '\u{1F6E1}', label: 'PII scan new uploads (daily 11pm)', time: '23:00', action: 'Scan all files uploaded or modified in the last 24 hours across all sessions. Flag any containing personal information.' },

    // Weekly recurring
    { icon: '\u{1F4CA}', label: 'Weekly status report (Fri 4pm)', time: '16:00', action: 'Generate a weekly status report: tasks completed vs created, messages per session, active users, and top issues. Send to admin.' },
    { icon: '\u{1F91D}', label: 'Client follow-up check (Mon 9am)', time: '09:00', action: 'Review all client-related conversations. List any clients not contacted in 7+ days. Draft follow-up messages and send for admin approval.' },
    { icon: '\u{1F4F0}', label: 'Industry news digest (Mon 8am)', time: '08:00', action: 'Search for the latest news in [your industry] from the past week. Compile a digest with top stories and business implications. Send to all users.' },
    { icon: '\u{1F4C5}', label: 'Week-ahead preview (Mon 7:30am)', time: '07:30', action: 'List all tasks due this week, grouped by day and user. Flag anything at risk. Send each user their personal week preview.' },
    { icon: '\u{1F50D}', label: 'Competitor watch (Wed 8am)', time: '08:00', action: 'Search for recent news, product updates, and social media activity from [competitor names]. Save a report and send key highlights to admin.' },

    // Monthly recurring
    { icon: '\u{1F4B0}', label: 'Monthly invoice reminders (1st 9am)', time: '09:00', action: 'Review outstanding invoices. Send reminders for anything unpaid past 30 days. Draft follow-up emails for past-due accounts.' },
    { icon: '\u{1F4B8}', label: 'Monthly expense summary (1st 10am)', time: '10:00', action: 'Compile all recorded expenses from the past month by category. Calculate totals and compare to previous month. Save report to workspace.' },
    { icon: '\u{1F4C8}', label: 'Monthly KPI report (1st 8am)', time: '08:00', action: 'Generate a monthly KPI report: tasks completed, response times, active sessions, user engagement. Compare to previous month and highlight trends.' },
    { icon: '\u{1F4CB}', label: 'Stale task cleanup (15th 9am)', time: '09:00', action: 'Find all work tasks not updated in 30+ days. Ask assigned users if they should be closed, re-prioritized, or reassigned.' },
    { icon: '\u{2696}', label: 'Regulatory check (1st 8am)', time: '08:00', action: 'Search for new or upcoming regulations affecting [your industry/jurisdiction]. Summarize changes and compliance deadlines. Send to admin.' },
  ];

  function renderAutoTemplates() {
    const grid = document.getElementById('autoTemplatesGrid');
    if (!grid) return;
    grid.innerHTML = ADMIN_AUTO_TEMPLATES.map((t, i) =>
      `<button class="auto-template-btn" onclick="Warden.useAutoTemplate(${i})" title="${escAttr(t.action)}">${t.icon} ${esc(t.label)}</button>`
    ).join('');
  }

  function useAutoTemplate(index) {
    const t = ADMIN_AUTO_TEMPLATES[index];
    openTaskForm();
    setTimeout(() => {
      document.getElementById('taskPrompt').value = t.action;
      if (t.time) document.getElementById('taskTime').value = t.time;
    }, 50);
  }

  async function loadTasks() {
    // Load the global automation model selector
    await loadAutomationModel();
    try {
      const r = await fetch('/api/tasks');
      const d = await r.json();
      const tasksList = document.getElementById('tasksList');

      if (!d.tasks || d.tasks.length === 0) {
        tasksList.innerHTML = '<div class="empty-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="width:40px;height:40px"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83 0 2 2 0 010-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg><p class="empty-title">No automations</p><p class="empty-desc">Click "New Automation" or use a template below.</p></div>';
        renderAutoTemplates();
        return;
      }

      let filtered = d.tasks;
      if (searchQuery) {
        const q = searchQuery.toLowerCase();
        filtered = d.tasks.filter(t => t.prompt.toLowerCase().includes(q));
      }

      tasksList.innerHTML = filtered.map(t => {
        const badgeClass = t.status === 'active' ? 'badge-active' : t.status === 'paused' ? 'badge-paused' : 'badge-completed';
        const next = t.next_run ? new Date(t.next_run).toLocaleString() : 'N/A';
        const toggleLabel = t.status === 'active' ? 'Pause' : 'Resume';
        const toggleStatus = t.status === 'active' ? 'paused' : 'active';
        return `<div class="task-row">
          <div class="task-header">
            <div class="task-prompt">${esc(t.prompt.substring(0, 120))}${t.prompt.length > 120 ? '...' : ''}</div>
            <span class="badge ${badgeClass}">${esc(t.status)}</span>
          </div>
          <div class="task-meta">
            ${esc(t.schedule_type)}: ${esc(t.schedule_value)} &middot; Next: ${next} &middot; Session: ${esc(t.group_folder)}
          </div>
          <div class="task-actions">
            <button class="btn btn-ghost btn-sm" onclick="Warden.toggleTask('${escAttr(t.id)}', '${toggleStatus}')">${toggleLabel}</button>
            <button class="btn btn-ghost btn-sm" onclick="Warden.editTask('${escAttr(t.id)}')">Edit</button>
            <button class="btn btn-danger btn-sm" onclick="Warden.deleteTask('${escAttr(t.id)}')">Delete</button>
          </div>
        </div>`;
      }).join('');
      renderAutoTemplates();
    } catch {
      document.getElementById('tasksList').innerHTML = '<div class="empty-state"><p class="empty-desc">Unable to load automations</p></div>';
    }
  }

  async function openTaskForm(taskId) {
    document.getElementById('taskEditId').value = '';
    document.getElementById('taskPrompt').value = '';
    document.getElementById('taskScheduleType').value = 'cron';
    document.getElementById('taskScheduleValue').value = '';
    document.getElementById('taskModalTitle').textContent = 'New Automation';
    updateScheduleHint();

    // Populate group dropdown
    try {
      const r = await fetch('/api/groups');
      const d = await r.json();
      const sel = document.getElementById('taskGroup');
      sel.innerHTML = (d.groups || []).map(g =>
        `<option value="${escAttr(g.folder)}" data-jid="${escAttr(g.jid)}">${esc(g.name || g.folder)}</option>`
      ).join('');
    } catch {}

    if (taskId) {
      try {
        const r = await fetch('/api/tasks');
        const d = await r.json();
        const t = (d.tasks || []).find(t => t.id === taskId);
        if (t) {
          document.getElementById('taskEditId').value = t.id;
          document.getElementById('taskPrompt').value = t.prompt;
          document.getElementById('taskScheduleType').value = t.schedule_type;
          document.getElementById('taskScheduleValue').value = t.schedule_value;
          document.getElementById('taskGroup').value = t.group_folder;
          document.getElementById('taskModalTitle').textContent = 'Edit Automation';
          updateScheduleHint();
        }
      } catch {}
    }

    openModal('taskModal');
  }

  function closeTaskForm() { closeModal('taskModal'); }

  function updateScheduleHint() {
    const type = document.getElementById('taskScheduleType').value;
    const hint = document.getElementById('taskScheduleHint');
    const input = document.getElementById('taskScheduleValue');
    if (type === 'cron') {
      hint.textContent = 'Cron expression, e.g. "0 9 * * *" = daily at 9am';
      input.placeholder = '0 9 * * *';
    } else if (type === 'interval') {
      hint.textContent = 'Interval in milliseconds, e.g. 3600000 = every hour';
      input.placeholder = '3600000';
    } else {
      hint.textContent = 'ISO date/time, e.g. "2026-03-15T14:00:00"';
      input.placeholder = '2026-03-15T14:00:00';
    }
  }

  async function saveTask() {
    const editId = document.getElementById('taskEditId').value;
    const prompt = document.getElementById('taskPrompt').value.trim();
    const scheduleType = document.getElementById('taskScheduleType').value;
    const scheduleValue = document.getElementById('taskScheduleValue').value.trim();
    const groupSel = document.getElementById('taskGroup');
    const groupFolder = groupSel.value;
    const chatJidForTask = groupSel.selectedOptions[0]?.dataset.jid || 'web:dashboard';

    if (!prompt || !scheduleValue) {
      toast('Fill in all fields', 'error');
      return;
    }

    if (editId) {
      // Delete old, create new (API doesn't support full update)
      await fetch('/api/tasks/' + encodeURIComponent(editId), { method: 'DELETE' });
    }

    const r = await fetch('/api/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt, schedule_type: scheduleType, schedule_value: scheduleValue,
        group_folder: groupFolder, chat_jid: chatJidForTask
      })
    });

    if (r.ok) {
      toast(editId ? 'Automation updated' : 'Automation created', 'success');
      closeTaskForm();
      loadTasks();
    } else {
      const d = await r.json().catch(() => ({}));
      toast(d.error || 'Failed to save automation', 'error');
    }
  }

  async function toggleTask(id, newStatus) {
    await fetch('/api/tasks/' + encodeURIComponent(id), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: newStatus })
    });
    toast('Automation ' + newStatus, 'success');
    loadTasks();
  }

  function editTask(id) { openTaskForm(id); }

  function deleteTaskById(id) {
    showConfirm('Delete Automation', 'Delete this automation? This cannot be undone.', async () => {
      await fetch('/api/tasks/' + encodeURIComponent(id), { method: 'DELETE' });
      toast('Automation deleted', 'success');
      loadTasks();
    });
  }

  // --- Automation Model ---
  let cachedAutomationModels = [];

  async function refreshAutomationModelSelect() {
    const select = document.getElementById('automationModelSelect');
    if (!select) return;

    // Fetch Ollama models
    try {
      const r = await fetch('/api/ollama/test');
      const d = await r.json();
      if (d.ok && d.models) cachedAutomationModels = d.models;
    } catch {}

    // Preserve current selection
    const currentValue = select.value;

    // Build options
    let html = '<option value="">Default (Claude)</option>';
    html += '<option value="opus" style="color:#ea580c">Opus</option>';
    html += '<option value="sonnet" style="color:#ea580c">Sonnet</option>';

    if (cachedAutomationModels.length > 0) {
      html += '<option disabled>── Local ──</option>';
      for (const m of cachedAutomationModels) {
        const label = m.split(':')[0] || m;
        html += '<option value="local:' + esc(m) + '" style="color:#16a34a">' + esc(label) + '</option>';
      }
    }

    select.innerHTML = html;

    // Restore selection if possible
    if (select.querySelector('option[value="' + currentValue + '"')) {
      select.value = currentValue;
    }
  }

  async function loadAutomationModel() {
    try {
      const r = await fetch('/api/automation/model');
      const d = await r.json();
      const select = document.getElementById('automationModelSelect');
      if (select && d.model) {
        await refreshAutomationModelSelect();
        select.value = d.model;
      }
    } catch {}
  }

  async function saveAutomationModel() {
    const select = document.getElementById('automationModelSelect');
    if (!select) return;
    try {
      await fetch('/api/automation/model', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: select.value })
      });
    } catch {}
  }

  // --- Skills ---

  const SKILLS = [
    // Channels
    { id: 'add-telegram', name: 'Telegram', cmd: '/add-telegram', desc: 'Add a Telegram bot. Works in private chats and sessions with @mention triggers.', icon: 'send', category: 'Channels', installable: true },
    { id: 'add-slack', name: 'Slack', cmd: '/add-slack', desc: 'Connect to Slack workspace via Socket Mode. No public URL needed.', icon: 'hash', category: 'Channels', installable: true },
    { id: 'add-discord', name: 'Discord', cmd: '/add-discord', desc: 'Add a Discord bot. Responds in channels and DMs with configurable triggers.', icon: 'headphones', category: 'Channels', installable: true },
    { id: 'add-gmail', name: 'Gmail', cmd: '/add-gmail', desc: 'Read, compose and send emails. Can be a tool or a full channel that triggers on incoming mail.', icon: 'mail', category: 'Channels', installable: true },
    { id: 'x-integration', name: 'X (Twitter)', cmd: '/x-integration', desc: 'Post tweets, reply, retweet, like, and quote. Full X API integration.', icon: 'globe', category: 'Channels', installable: true },

    // Agent Capabilities
    { id: 'add-pdf-reader', name: 'PDF Reader', cmd: '/add-pdf-reader', desc: 'Extract and read text from PDF files. Handles attachments, URLs, and local files.', icon: 'file', category: 'Agent Skills', installable: true },
    { id: 'add-image-vision', name: 'Image Vision', cmd: '/add-image-vision', desc: 'Process and understand images. Resize, analyze, and describe visual content.', icon: 'eye', category: 'Agent Skills', installable: true },
    { id: 'add-ollama-tool', name: 'Ollama Tool', cmd: '/add-ollama-tool', desc: 'Give agents access to local LLMs via Ollama for summarization, translation, and general queries.', icon: 'cpu', category: 'Agent Skills', installable: true },
    { id: 'add-parallel', name: 'Parallel Processing', cmd: '/add-parallel', desc: 'Run multiple agent tasks in parallel across containers for faster results.', icon: 'layers', category: 'Agent Skills', installable: true },
    { id: 'add-compact', name: 'Context Compaction', cmd: '/add-compact', desc: 'Add /compact command for manual context window compaction in long sessions.', icon: 'compress', category: 'Agent Skills', installable: true },
    { id: 'scrub', name: 'PII Scrubber', cmd: null, desc: 'Scrub personal information from files using regex + Ollama AI. Two-pass privacy protection.', icon: 'shield', category: 'Agent Skills', installable: false },
    { id: 'agent-browser', name: 'Browser Automation', cmd: null, desc: 'Agents can browse the web, take screenshots, fill forms, and extract data from pages.', icon: 'globe', category: 'Agent Skills', installable: false },

    // Infrastructure
    { id: 'convert-to-apple-container', name: 'Apple Container', cmd: '/convert-to-apple-container', desc: 'Switch from Docker to native Apple Container runtime on macOS. Better performance, tighter integration.', icon: 'apple', category: 'Infrastructure', installable: true },

    // System
    { id: 'setup', name: 'Setup', cmd: '/setup', desc: 'Run full installation and configuration wizard. Node.js, containers, auth, channels, and service.', icon: 'play', category: 'System', installable: false },
    { id: 'debug', name: 'Debug', cmd: '/debug', desc: 'Diagnose container failures, connection issues, logs, and environment problems.', icon: 'bug', category: 'System', installable: false },
    { id: 'customize', name: 'Customize', cmd: '/customize', desc: 'Interactive assistant for adding channels, changing triggers, modifying behavior.', icon: 'settings', category: 'System', installable: false },
    { id: 'update-dockbox', name: 'Update Warden', cmd: '/update-dockbox', desc: 'Pull the latest upstream updates. Preview changes before applying.', icon: 'download', category: 'System', installable: false },
    { id: 'update-skills', name: 'Update Skills', cmd: '/update-skills', desc: 'Check all installed skill branches for updates and apply them.', icon: 'refresh', category: 'System', installable: false },
    { id: 'get-qodo-rules', name: 'Qodo Rules', cmd: '/get-qodo-rules', desc: 'Load organization and repo-level coding rules from Qodo before code tasks.', icon: 'book', category: 'System', installable: false },
    { id: 'qodo-pr-resolver', name: 'Qodo PR Resolver', cmd: '/qodo-pr-resolver', desc: 'Fetch Qodo AI code review issues on pull requests and fix them interactively.', icon: 'gitpr', category: 'System', installable: false },
  ];

  let installedSkills = {};

  const SKILL_ICONS = {
    bug: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2l1.88 1.88"/><path d="M14.12 3.88L16 2"/><path d="M9 7.13v-1a3.003 3.003 0 116 0v1"/><path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 014-4h4a4 4 0 014 4v3c0 3.3-2.7 6-6 6"/><path d="M12 20v-9"/><path d="M6.53 9C4.6 8.8 3 7.1 3 5"/><path d="M6 13H2"/><path d="M3 21c0-2.1 1.7-3.9 3.8-4"/><path d="M20.97 5c0 2.1-1.6 3.8-3.5 4"/><path d="M22 13h-4"/><path d="M17.2 17c2.1.1 3.8 1.9 3.8 4"/></svg>',
    download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 11-2.12-9.36L23 10"/></svg>',
    settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83 0 2 2 0 010-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>',
    play: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg>',
    message: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>',
    send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>',
    hash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/></svg>',
    headphones: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18v-6a9 9 0 0118 0v6"/><path d="M21 19a2 2 0 01-2 2h-1a2 2 0 01-2-2v-3a2 2 0 012-2h3zM3 19a2 2 0 002 2h1a2 2 0 002-2v-3a2 2 0 00-2-2H3z"/></svg>',
    mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3z"/><path d="M19 10v2a7 7 0 01-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>',
    users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></svg>',
    mail: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>',
    globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 014 10 15.3 15.3 0 01-4 10 15.3 15.3 0 01-4-10 15.3 15.3 0 014-10z"/></svg>',
    cpu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2" ry="2"/><rect x="9" y="9" width="6" height="6"/><line x1="9" y1="1" x2="9" y2="4"/><line x1="15" y1="1" x2="15" y2="4"/><line x1="9" y1="20" x2="9" y2="23"/><line x1="15" y1="20" x2="15" y2="23"/><line x1="20" y1="9" x2="23" y2="9"/><line x1="20" y1="14" x2="23" y2="14"/><line x1="1" y1="9" x2="4" y2="9"/><line x1="1" y1="14" x2="4" y2="14"/></svg>',
    smile: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>',
    layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
    compress: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>',
    shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
    apple: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="4" ry="4"/><path d="M9 9h6v6H9z"/></svg>',
    book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 016.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 014 19.5v-15A2.5 2.5 0 016.5 2z"/></svg>',
    gitpr: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 012 2v7"/><line x1="6" y1="9" x2="6" y2="21"/></svg>',
  };

  const SKILL_CATEGORIES = ['Channels', 'Agent Skills', 'Infrastructure', 'System'];

  async function renderSkills() {
    try {
      const r = await fetch('/api/skills');
      const d = await r.json();
      installedSkills = d.installed || {};
    } catch { /* use empty */ }

    const grid = document.getElementById('skillsGrid');
    let html = '';

    for (const cat of SKILL_CATEGORIES) {
      const items = SKILLS.filter(s => s.category === cat);
      if (!items.length) continue;

      html += `<div class="skill-category">
        <h2 class="skill-category-title">${esc(cat)}</h2>
        <div class="skill-category-grid">`;

      for (const s of items) {
        const icon = SKILL_ICONS[s.icon] || SKILL_ICONS.play;
        const isInstalled = !!installedSkills[s.id];
        const statusClass = isInstalled ? 'installed' : 'available';
        const statusLabel = isInstalled ? 'Installed' : 'Not Installed';
        const statusIcon = isInstalled
          ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="14" height="14"><polyline points="20 6 9 17 4 12"/></svg>'
          : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="14" height="14"><circle cx="12" cy="12" r="3"/></svg>';

        // All skills with a cmd show the slash command on click
        const clickAttr = s.cmd
          ? `onclick="Warden.showSkillCommand('${escAttr(s.cmd)}')" style="cursor:pointer"`
          : '';

        html += `<div class="skill-card skill-${statusClass}" ${clickAttr}>
          <div class="skill-card-header">
            <div class="skill-icon">${icon}</div>
            <span class="skill-badge skill-badge-${statusClass}">${statusIcon} ${statusLabel}</span>
          </div>
          <div class="skill-name">${esc(s.name)}</div>
          <div class="skill-desc">${esc(s.desc)}</div>
        </div>`;
      }

      html += `</div></div>`;
    }

    grid.innerHTML = html;
  }

  function showSkillCommand(cmd) {
    toast('Type in Claude Code: ' + cmd, 'info', 5000);
  }

  // --- Vault ---

  async function loadVault() {
    try {
      const r = await fetch('/api/vault');
      const d = await r.json();
      const list = document.getElementById('vaultList');
      if (!d.entries || d.entries.length === 0) {
        list.innerHTML = '<div class="empty-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="width:40px;height:40px"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg><p class="empty-title">No scrubbed files</p><p class="empty-desc">Select files in the Files view and click Scrub.</p></div>';
        return;
      }

      let filtered = d.entries;
      if (searchQuery) {
        const q = searchQuery.toLowerCase();
        filtered = d.entries.filter(e => e.originalName.toLowerCase().includes(q));
      }

      list.innerHTML = filtered.map(e => {
        const date = new Date(e.scrubDate).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        const badgeClass = e.status === 'scrubbed' ? 'badge-scrubbed' : 'badge-recombined';
        return `<div class="vault-entry${currentVaultId === e.id ? ' selected' : ''}" onclick="Warden.openVaultEntry('${escAttr(e.id)}', this)">
          <div class="vault-entry-name">${esc(e.originalName)} <span class="badge ${badgeClass}">${esc(e.status)}</span></div>
          <div class="vault-entry-path">${esc(e.originalPath)}</div>
          <div class="vault-entry-meta">${date}</div>
        </div>`;
      }).join('');
    } catch {
      document.getElementById('vaultList').innerHTML = '<div class="empty-state"><p class="empty-desc">Unable to load vault</p></div>';
    }
  }

  async function openVaultEntry(id, el) {
    currentVaultId = id;
    const detail = document.getElementById('vaultDetail');
    detail.classList.remove('hidden');

    document.querySelectorAll('.vault-entry').forEach(e => e.classList.remove('selected'));
    if (el) el.classList.add('selected');

    const [scrubRes, mapRes] = await Promise.allSettled([
      fetch(`/api/vault/${id}/scrubbed`).then(r => r.json()),
      fetch(`/api/vault/${id}/mapping`).then(r => r.json()),
    ]);

    if (scrubRes.status === 'fulfilled' && scrubRes.value.content) {
      const d = scrubRes.value;
      const status = d.entry.status || 'scrubbed';
      document.getElementById('vaultDetailTitle').textContent = d.entry.originalName;
      const highlighted = esc(d.content).replace(/\[([A-Z_]+_\d+)\]/g, '<span class="ph-highlight">[$1]</span>');
      document.getElementById('vaultScrubbedContent').innerHTML = highlighted;
      // Disable delete until restored
      const delBtn = document.getElementById('btnVaultDelete');
      delBtn.disabled = status === 'scrubbed';
      delBtn.title = status === 'scrubbed' ? 'Restore the file first before removing' : '';
    } else {
      document.getElementById('vaultDetailTitle').textContent = '';
      document.getElementById('vaultScrubbedContent').innerHTML = '<div class="empty-state"><p class="empty-desc">Scrubbed content not available — the file may need to be re-scrubbed.</p></div>';
    }

    if (mapRes.status === 'fulfilled' && mapRes.value.mapping) {
      const d = mapRes.value;
      const rows = Object.entries(d.mapping).map(([ph, val]) =>
        `<div class="vault-mapping-row"><span class="vault-mapping-ph">${esc(ph)}</span><span class="vault-mapping-val">${esc(val)}</span></div>`
      ).join('');
      document.getElementById('vaultMappingContent').innerHTML = rows || '<div class="empty-state"><p class="empty-desc">No mappings</p></div>';
    } else {
      document.getElementById('vaultMappingContent').innerHTML = '<div class="empty-state"><p class="empty-desc">Mapping not available.</p></div>';
    }

    showVaultTab('scrubbed');
  }

  function showVaultTab(tab) {
    document.querySelectorAll('.vault-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
    document.getElementById('vaultScrubbedContent').classList.toggle('hidden', tab !== 'scrubbed');
    document.getElementById('vaultMappingContent').classList.toggle('hidden', tab !== 'mapping');
  }

  // --- Settings ---

  async function loadSettings() {
    try {
      const [sr, gr] = await Promise.all([
        fetch('/api/settings').then(r => r.json()),
        fetch('/api/groups').then(r => r.json()),
      ]);

      if (sr.assistantName) adminAssistantName = sr.assistantName;
      if (sr.localAssistantName || sr.localAssistant) adminLocalAssistantName = sr.localAssistantName || sr.localAssistant;
      // Render settings cards into the collapsible details section
      document.getElementById('settingsContent').innerHTML =
        editableCard('assistantName', 'Assistant Name', sr.assistantName) +
        editableCard('timezone', 'Timezone', sr.timezone) +
        editableCard('containerTimeout', 'Container Timeout (min)', Math.round(sr.containerTimeout / 60000)) +
        editableCard('idleTimeout', 'Idle Timeout (min)', Math.round(sr.idleTimeout / 60000)) +
        editableCard('maxConcurrentContainers', 'Max Containers', sr.maxConcurrentContainers) +
        editableCard('calendarToken', 'Calendar Token (for .ics export)', sr.calendarToken || '') +
        settingCard('Sessions Directory', sr.groupsDir) +
        '<div class="settings-save-row"><button class="btn btn-primary btn-sm" onclick="saveSettings()">Save Settings</button><button class="btn btn-danger btn-sm" style="margin-left:12px" onclick="Warden.restartServer()">Restart Server</button><span id="settingsSaveStatus" class="dim"></span></div>';

      document.getElementById('ollamaUrl').value = sr.ollamaUrl || '';
      document.getElementById('ollamaModel').value = sr.ollamaModel || '';
      document.getElementById('ollamaDefaultMode').value = sr.defaultModelMode || '';
      document.getElementById('globalDefaultModelSelect').value = sr.globalDefaultModel || '';
      // Populate chat model dropdown from Ollama
      loadOllamaModels(sr.ollamaChatModel || '');

      // Ollama enabled toggle
      const ollamaEnabled = sr.ollamaEnabled === true || sr.ollamaEnabled === 'true';
      document.getElementById('ollamaEnabledToggle').checked = ollamaEnabled;
      updateOllamaUI(ollamaEnabled);
      // Fetch available models then update chat dropdown and default-model dropdown
      refreshOllamaModels().then(function() {
        updateModelSelectOllama(ollamaEnabled);
        populateGlobalDefaultModelSelect(sr.globalDefaultModel || '');
      });

      // Render session cards into the grid
      document.getElementById('sessionGrid').innerHTML = gr.groups.map(g => {
        const isTelegram = g.jid.startsWith('tg:');
        const isSlack = g.jid.startsWith('slack:');
        const botName = isTelegram ? 'Telegram' : isSlack ? 'Slack' : 'Web';
        const botClass = isTelegram ? 'bot-warden' : isSlack ? 'bot-slack' : 'bot-web';
        const botPill = `<span class="bot-pill ${botClass}">${esc(botName)}</span>`;

        const statusClass = g.active ? (g.idle ? 'status-idle' : 'status-busy') : '';
        const statusLabel = g.active ? (g.idle ? 'idle' : 'busy') : 'inactive';
        const statusBg = g.active
          ? (g.idle ? 'rgba(34,197,94,0.1);color:#22c55e' : 'rgba(245,158,11,0.1);color:#f59e0b')
          : 'rgba(148,163,184,0.1);color:#94a3b8';

        return `<div class="session-card ${statusClass}">
          <div class="session-card-header">
            <div>
              <span class="session-card-name">${esc(g.name)}</span>
              ${g.isMain ? '<span class="badge badge-main">main</span>' : ''}
            </div>
            <div class="session-card-badges">
              <span class="badge" style="background:${statusBg}">${statusLabel}</span>
            </div>
          </div>
          <div class="session-card-meta">
            <span class="dim" style="font-size:12px">${esc(g.folder)}</span>
            ${g.trigger ? `<span class="dim" style="font-size:12px;margin-left:8px">trigger: ${esc(g.trigger)}</span>` : ''}
            <label style="font-size:12px;margin-left:8px;cursor:pointer;display:inline-flex;align-items:center;gap:4px">
              <input type="checkbox" ${g.requiresTrigger ? 'checked' : ''} onchange="Warden.toggleRequiresTrigger('${escAttr(g.jid)}', this.checked)">
              <span class="dim">require trigger</span>
            </label>
          </div>
          <div class="session-card-actions">
            ${botPill}
            <div style="flex:1"></div>
            <button class="btn btn-ghost btn-sm" onclick="Warden.openEditSessionModal('${escAttr(g.jid)}', '${escAttr(g.name)}', '${escAttr(g.trigger || '')}', '${escAttr(g.channel || '')}', ${g.requiresTrigger ? 'true' : 'false'}, '${escAttr(g.folder)}')" title="Edit">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
            </button>
            <button class="btn btn-danger btn-sm" onclick="Warden.removeSession('${escAttr(g.jid)}', '${escAttr(g.name)}')" title="Remove">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
            </button>
          </div>
        </div>`;
      }).join('') || '<div class="empty-state"><p class="empty-desc">No sessions registered</p></div>';

      // Load session links
      loadSessionLinks();
      // Load OAuth providers card
      loadOAuthProviders(sr);
      // Load email accounts
      loadEmailAccounts();
    } catch {
      document.getElementById('sessionGrid').innerHTML = '<div class="empty-state"><p class="empty-desc">Unable to load sessions</p></div>';
      document.getElementById('settingsContent').innerHTML = '<div class="empty-state"><p class="empty-desc">Unable to load settings</p></div>';
    }
  }

  // --- Session Links ---

  async function loadSessionLinks() {
    try {
      const r = await fetch('/api/session-links');
      if (!r.ok) { document.getElementById('sessionLinks').innerHTML = '<p class="dim" style="font-size:13px;margin-top:8px">No linked sessions</p>'; return; }
      const data = await r.json();
      const links = data.links || [];
      if (!links.length) {
        document.getElementById('sessionLinks').innerHTML = '<p class="dim" style="font-size:13px;margin-top:8px">No linked sessions</p>';
        return;
      }
      document.getElementById('sessionLinks').innerHTML = links.map(l =>
        `<div class="session-link-row">
          <span>${esc(l.name_a || l.folder_a)}</span>
          <span class="session-link-arrow">&harr;</span>
          <span>${esc(l.name_b || l.folder_b)}</span>
          <div style="flex:1"></div>
          <button class="btn btn-danger btn-sm" onclick="Warden.unlinkSessions('${escAttr(l.id)}')" title="Unlink">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>`
      ).join('');
    } catch {
      document.getElementById('sessionLinks').innerHTML = '<p class="dim" style="font-size:13px;margin-top:8px">No linked sessions</p>';
    }
  }

  async function openLinkSessionsModal() {
    try {
      const gr = await fetch('/api/groups').then(r => r.json());
      const options = gr.groups.map(g => `<option value="${escAttr(g.folder)}">${esc(g.name)} (${esc(g.folder)})</option>`).join('');
      document.getElementById('linkSessionA').innerHTML = options;
      document.getElementById('linkSessionB').innerHTML = options;
      document.getElementById('linkSessionsModal').classList.remove('hidden');
    } catch {
      toast('Failed to load sessions', 'error');
    }
  }

  function closeLinkSessionsModal() {
    document.getElementById('linkSessionsModal').classList.add('hidden');
  }

  async function linkSessions() {
    const folderA = document.getElementById('linkSessionA').value;
    const folderB = document.getElementById('linkSessionB').value;
    if (folderA === folderB) { toast('Select two different sessions', 'error'); return; }
    try {
      const r = await fetch('/api/session-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderA, folderB })
      });
      if (r.ok) {
        toast('Sessions linked', 'success');
        closeLinkSessionsModal();
        loadSessionLinks();
      } else {
        const d = await r.json().catch(() => ({}));
        toast(d.error || 'Failed to link sessions', 'error');
      }
    } catch {
      toast('Failed to link sessions', 'error');
    }
  }

  async function unlinkSessions(id) {
    try {
      const r = await fetch('/api/session-links/' + encodeURIComponent(id), { method: 'DELETE' });
      if (r.ok) {
        toast('Sessions unlinked', 'success');
        loadSessionLinks();
      } else {
        toast('Failed to unlink sessions', 'error');
      }
    } catch {
      toast('Failed to unlink sessions', 'error');
    }
  }

  async function openEditSessionModal(jid, name, trigger, channel, requiresTrigger, folder) {
    document.getElementById('editSessionJid').value = jid;
    document.getElementById('editSessionName').value = name;
    document.getElementById('editSessionTrigger').value = trigger;
    // Populate requiresTrigger checkbox
    const rtCheckbox = document.getElementById('editSessionRequiresTrigger');
    if (rtCheckbox) rtCheckbox.checked = !!requiresTrigger;
    // Populate advanced readonly fields
    const jidDisplay = document.getElementById('editSessionJidDisplay');
    if (jidDisplay) jidDisplay.value = jid;
    const folderDisplay = document.getElementById('editSessionFolderDisplay');
    if (folderDisplay) folderDisplay.value = folder || '';
    // Extract chat ID from JID
    const colonIdx = jid.indexOf(':');
    const chatId = colonIdx >= 0 ? jid.substring(colonIdx + 1) : '';
    document.getElementById('editSessionChatId').value = chatId;
    // Populate prefix dropdown
    const prefixSelect = document.getElementById('editSessionPrefix');
    prefixSelect.innerHTML = '<option value="web:">Web</option><option value="tg:">Telegram</option>';
    // Set current prefix
    const prefix = colonIdx >= 0 ? jid.substring(0, colonIdx + 1) : 'web:';
    // Add if missing
    let found = false;
    for (const opt of prefixSelect.options) {
      if (opt.value === prefix) { found = true; break; }
    }
    if (!found) {
      const opt = document.createElement('option');
      opt.value = prefix;
      opt.textContent = prefix;
      prefixSelect.appendChild(opt);
    }
    prefixSelect.value = prefix;
    document.getElementById('editSessionModal').classList.remove('hidden');
  }

  function closeEditSessionModal() {
    document.getElementById('editSessionModal').classList.add('hidden');
  }

  async function saveSessionEdit() {
    const jid = document.getElementById('editSessionJid').value;
    const name = document.getElementById('editSessionName').value.trim();
    const trigger = document.getElementById('editSessionTrigger').value.trim();
    const chatId = document.getElementById('editSessionChatId').value.trim();
    const prefix = document.getElementById('editSessionPrefix').value;

    try {
      // Update name, trigger, and requiresTrigger
      const requiresTrigger = document.getElementById('editSessionRequiresTrigger')?.checked ?? false;
      const r1 = await fetch('/api/groups/' + encodeURIComponent(jid), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, trigger, requiresTrigger })
      });
      if (!r1.ok) { toast('Failed to update session', 'error'); return; }

      // If chat ID changed, reassign JID
      const colonIdx = jid.indexOf(':');
      const currentChatId = colonIdx >= 0 ? jid.substring(colonIdx + 1) : '';
      const currentPrefix = colonIdx >= 0 ? jid.substring(0, colonIdx + 1) : 'web:';
      const newJid = prefix + chatId;

      if (chatId && newJid !== jid) {
        const r2 = await fetch('/api/groups/' + encodeURIComponent(jid), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chatId, channelPrefix: prefix })
        });
        const d2 = await r2.json();
        if (!r2.ok) {
          toast(d2.error || 'Failed to update chat ID', 'error');
          return;
        }
      }

      toast('Session updated', 'success');
      closeEditSessionModal();
      loadSettings();
      loadChatGroups();
    } catch {
      toast('Failed to update session', 'error');
    }
  }

  async function toggleRequiresTrigger(jid, requiresTrigger) {
    try {
      const r = await fetch('/api/groups/' + encodeURIComponent(jid), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requiresTrigger })
      });
      if (r.ok) {
        toast('Trigger setting updated', 'success');
      } else {
        toast('Failed to update trigger setting', 'error');
      }
    } catch (e) {
      toast('Failed to update trigger setting', 'error');
    }
  }

  async function testOllama() {
    const status = document.getElementById('ollamaStatus');
    status.textContent = 'Testing...';
    status.style.color = '';
    try {
      const r = await fetch('/api/ollama/test');
      const d = await r.json();
      if (d.ok) {
        status.textContent = 'Connected — ' + (d.models || []).length + ' models available';
        status.style.color = 'var(--color-success, #22c55e)';
        // Refresh the model dropdown
        const currentModel = document.getElementById('ollamaChatModelInput')?.value || '';
        loadOllamaModels(currentModel);
      } else {
        status.textContent = d.error || 'Connection failed';
        status.style.color = 'var(--color-error, #ef4444)';
      }
    } catch {
      status.textContent = 'Connection failed';
      status.style.color = 'var(--color-error, #ef4444)';
    }
  }

  async function loadOllamaModels(currentModel) {
    const sel = document.getElementById('ollamaChatModelInput');
    if (!sel) return;
    try {
      const r = await fetch('/api/ollama/test');
      const d = await r.json();
      if (d.ok && d.models && d.models.length > 0) {
        sel.innerHTML = '<option value="">Select a model...</option>' +
          d.models.map(m => `<option value="${escAttr(m)}"${m === currentModel ? ' selected' : ''}>${esc(m)}</option>`).join('');
      } else {
        sel.innerHTML = '<option value="">No models found</option>';
        if (currentModel) {
          sel.innerHTML += `<option value="${escAttr(currentModel)}" selected>${esc(currentModel)}</option>`;
        }
      }
    } catch {
      sel.innerHTML = '<option value="">Cannot reach Ollama</option>';
      if (currentModel) {
        sel.innerHTML += `<option value="${escAttr(currentModel)}" selected>${esc(currentModel)}</option>`;
      }
    }
  }

  function updateOllamaUI(enabled) {
    const settings = document.getElementById('ollamaSettings');
    if (settings) settings.style.opacity = enabled ? '1' : '0.5';
  }


  function updateModelSelectOllama(enabled, mode, chatModel) {
    const sel = document.getElementById('modelSelect');
    if (!sel) return;

    var html = '<option value="auto">Auto</option>' +
      '<option value="opus">Opus</option>' +
      '<option value="sonnet">Sonnet</option>';

    // Show all available Ollama models
    if (enabled && cachedOllamaModels && cachedOllamaModels.length > 0) {
      html += '<option disabled>───────</option>';
      for (var i = 0; i < cachedOllamaModels.length; i++) {
        var m = cachedOllamaModels[i];
        var label = m.split(':')[0] || m;
        html += '<option value="local:' + esc(m) + '">' + esc(label) + '</option>';
      }
    } else if (enabled) {
      html += '<option value="local">Local</option>';
    }


    sel.innerHTML = html;

    // Restore saved selection
    const saved = localStorage.getItem('dockbox-model') || '';
    if (sel.querySelector('option[value="' + saved + '"]')) sel.value = saved;
    else sel.value = 'auto';
  }

  // Cache of available Ollama models
  var cachedOllamaModels = [];

  async function refreshOllamaModels() {
    try {
      var r = await fetch('/api/ollama/test');
      var d = await r.json();
      if (d.ok && d.models) cachedOllamaModels = d.models;
    } catch {}
  }

  function populateGlobalDefaultModelSelect(currentValue) {
    const sel = document.getElementById('globalDefaultModelSelect');
    if (!sel) return;
    var html = '<option value="">Auto (Claude Sonnet)</option>';
    var found = false;
    if (cachedOllamaModels.length > 0) {
      html += '<option disabled>───────</option>';
      for (var i = 0; i < cachedOllamaModels.length; i++) {
        var m = cachedOllamaModels[i];
        var label = m;  // full tag (e.g. gemma4:latest, gemma4:31b-cloud) so it's unambiguous
        var isSel = (m === currentValue);
        if (isSel) found = true;
        html += '<option value="' + esc(m) + '"' + (isSel ? ' selected' : '') + '>' + esc(label) + '</option>';
      }
    }
    // Preserve a saved value that isn't in the live Ollama list (cloud tag, or a tag
    // Ollama isn't reporting right now) so the select doesn't snap back to "Auto" and
    // Save doesn't silently revert it.
    if (currentValue && !found) {
      html += '<option value="' + esc(currentValue) + '" selected>' + esc(currentValue) + '</option>';
    }
    sel.innerHTML = html;
  }

  async function toggleOllamaEnabled(enabled) {
    try {
      await fetch('/api/ollama/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      updateOllamaUI(enabled);
      updateModelSelectOllama(enabled);
      toast(enabled ? 'Ollama mode enabled' : 'Ollama mode disabled', 'success');
    } catch {
      toast('Failed to toggle Ollama mode', 'error');
    }
  }

  async function loadFriendlyNames() {
    const list = document.getElementById('ollamaFriendlyList');
    if (!list) return;
    let models = [];
    let names = {};
    let thinking = {};
    try {
      const tr = await fetch('/api/ollama/test');
      const td = await tr.json();
      if (Array.isArray(td.models)) models = td.models;
      if (td.friendlyNames && typeof td.friendlyNames === 'object') names = td.friendlyNames;
      if (td.thinking && typeof td.thinking === 'object') thinking = td.thinking;
    } catch {}
    if (!models.length) {
      list.innerHTML = '<p class="dim" style="font-size:.78rem;">No Ollama models detected.</p>';
      return;
    }
    list.innerHTML = models.map(m =>
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">'
      + '<code style="font-size:.78rem;color:var(--color-text-secondary);min-width:180px;">' + esc(m) + '</code>'
      + '<input class="setting-input friendly-name-input" data-model="' + escAttr(m) + '" '
      + 'value="' + esc(names[m] || '') + '" placeholder="Friendly name" '
      + 'style="flex:1;max-width:240px;font-size:.82rem;">'
      + '<select class="thinking-toggle" data-model="' + escAttr(m) + '" '
      + 'style="font-size:.78rem;padding:2px 4px;border-radius:4px;border:1px solid var(--color-border);background:var(--color-bg);color:var(--color-text-secondary);">'
      + '<option value=""' + (!thinking[m] ? ' selected' : '') + '>No Think</option>'
      + '<option value="true"' + (thinking[m] === true || thinking[m] === 'true' ? ' selected' : '') + '>Think</option>'
      + '<option value="max"' + (thinking[m] === 'max' ? ' selected' : '') + '>Max Think</option>'
      + '</select>'
      + '</div>'
    ).join('');
  }

  async function saveFriendlyNames() {
    const status = document.getElementById('friendlyNamesStatus');
    const nameInputs = document.querySelectorAll('.friendly-name-input');
    const thinkingInputs = document.querySelectorAll('.thinking-toggle');
    const names = {};
    const thinking = {};
    nameInputs.forEach(el => {
      const model = el.dataset.model;
      const val = el.value.trim();
      if (model && val) names[model] = val;
    });
    thinkingInputs.forEach(el => {
      const model = el.dataset.model;
      if (!model) return;
      const val = el.value;
      if (val === 'max') thinking[model] = 'max';
      else if (val === 'true') thinking[model] = true;
      else thinking[model] = false;
    });
    try {
      status.textContent = 'Saving...';
      status.style.color = '';
      const [r1, r2] = await Promise.all([
        fetch('/api/ollama/model-names', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ names }),
        }),
        fetch('/api/ollama/thinking-support', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ thinking }),
        }),
      ]);
      const d1 = await r1.json();
      const d2 = await r2.json();
      if (d1.ok && d2.ok) {
        status.textContent = 'Saved';
        status.style.color = 'var(--color-success, #22c55e)';
      } else {
        status.textContent = d1.error || d2.error || 'Save failed';
        status.style.color = 'var(--color-danger, #ef4444)';
      }
    } catch {
      status.textContent = 'Save failed';
      status.style.color = 'var(--color-danger, #ef4444)';
    }
  }

  async function saveOllamaSettings() {
    const status = document.getElementById('ollamaStatus');
    const body = {
      ollamaUrl: document.getElementById('ollamaUrl').value.trim(),
      ollamaModel: document.getElementById('ollamaModel').value.trim(),
      ollamaChatModel: document.getElementById('ollamaChatModelInput').value.trim(),
      defaultModelMode: document.getElementById('ollamaDefaultMode').value,
    };
    try {
      status.textContent = 'Saving...';
      const r = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json();
      if (d.ok) {
        status.textContent = 'Saved — restart service to apply';
        status.style.color = 'var(--color-success, #22c55e)';
      } else {
        status.textContent = d.error || 'Save failed';
        status.style.color = 'var(--color-danger, #ef4444)';
      }
    } catch {
      status.textContent = 'Save failed';
      status.style.color = 'var(--color-danger, #ef4444)';
    }
  }

  function settingCard(label, value) {
    return `<div class="setting-card"><div class="setting-label">${esc(label)}</div><div class="setting-value">${esc(String(value))}</div></div>`;
  }

  function editableCard(key, label, value) {
    return `<div class="setting-card editable"><div class="setting-label">${esc(label)}</div><input class="setting-input" data-setting="${escAttr(key)}" value="${escAttr(String(value))}"></div>`;
  }

  window.saveSettings = async function() {
    const status = document.getElementById('settingsSaveStatus');
    const inputs = document.querySelectorAll('#settingsContent input[data-setting]');
    const body = {};
    inputs.forEach(el => {
      let val = el.value.trim();
      const key = el.dataset.setting;
      if (key === 'containerTimeout' || key === 'idleTimeout') val = String(parseInt(val) * 60000);
      body[key] = val;
    });
    // Global default model (outside settingsContent)
    const globalDefaultSel = document.getElementById('globalDefaultModelSelect');
    if (globalDefaultSel) body.globalDefaultModel = globalDefaultSel.value;
    // Ollama fields are saved separately via "Save Ollama Settings" button
    try {
      status.textContent = 'Saving...';
      const r = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json();
      if (d.ok) {
        status.textContent = 'Saved — restart service to apply';
        status.style.color = 'var(--color-success)';
      } else {
        status.textContent = d.error || 'Save failed';
        status.style.color = 'var(--color-danger)';
      }
    } catch {
      status.textContent = 'Save failed';
      status.style.color = 'var(--color-danger)';
    }
  };

  // --- Modals ---

  function openModal(id) {
    document.getElementById(id).classList.remove('hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
  }

  function showConfirm(title, body, cb) {
    document.getElementById('confirmTitle').textContent = title;
    document.getElementById('confirmBody').textContent = body;
    document.getElementById('confirmOk').style.display = '';
    confirmCallback = cb;
    openModal('confirmModal');
  }

  function closeConfirm() {
    closeModal('confirmModal');
    confirmCallback = null;
    document.getElementById('confirmOk').style.display = '';
  }

  async function killContainer(containerName) {
    try {
      const r = await fetch('/api/containers/kill', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ containerName })
      });
      const d = await r.json();
      if (d.ok) {
        toast('Container stopped', 'success');
        closeConfirm();
        setTimeout(refreshStatus, 1000);
      } else {
        toast(d.error || 'Failed to stop container', 'error');
      }
    } catch(e) {
      toast('Failed to stop container', 'error');
    }
  }

  async function stopChatProcessing() {
    try {
      await fetch('/api/chat/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jid: chatJid })
      });
      const indicator = document.getElementById('typingIndicator');
      if (indicator) indicator.classList.add('hidden');
      document.querySelectorAll('.msg.msg-processing').forEach(e => e.classList.remove('msg-processing'));
      toast('Processing stopped', 'info');
    } catch {
      toast('Failed to stop', 'error');
    }
  }

  async function changeAdminPassword() {
    const current = document.getElementById('adminCurrentPassword').value;
    const next = document.getElementById('adminNewPassword').value;
    const confirm = document.getElementById('adminConfirmPassword').value;
    const status = document.getElementById('adminPasswordStatus');
    if (!current || !next || !confirm) { status.textContent = 'All fields required'; status.style.color = 'var(--color-danger)'; return; }
    if (next !== confirm) { status.textContent = 'Passwords do not match'; status.style.color = 'var(--color-danger)'; return; }
    if (next.length < 6) { status.textContent = 'Must be at least 6 characters'; status.style.color = 'var(--color-danger)'; return; }
    try {
      const r = await fetch('/api/admin/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: localStorage.getItem('dockbox-admin-session'), currentPassword: current, newPassword: next }),
      });
      const d = await r.json();
      if (!r.ok) { status.textContent = d.error || 'Failed'; status.style.color = 'var(--color-danger)'; return; }
      status.textContent = 'Password changed ✓';
      status.style.color = 'var(--color-success)';
      document.getElementById('adminCurrentPassword').value = '';
      document.getElementById('adminNewPassword').value = '';
      document.getElementById('adminConfirmPassword').value = '';
    } catch {
      status.textContent = 'Request failed';
      status.style.color = 'var(--color-danger)';
    }
  }

  async function restartServer() {
    if (!confirm('Restart the server? All active containers will be killed.')) return;
    toast('Restarting server...', 'info');
    try {
      await fetch('/api/server/restart', { method: 'POST' });
    } catch { /* connection will drop */ }
    // Poll until server comes back
    const poll = setInterval(async () => {
      try {
        const r = await fetch('/api/health');
        if (r.ok) {
          clearInterval(poll);
          toast('Server restarted', 'success');
          refreshStatus();
        }
      } catch { /* still down */ }
    }, 2000);
  }

  async function runStressTest(suffix = '', mode = 'heavy') {
    const countEl = document.getElementById('stressCount' + suffix);
    const count = parseInt((countEl || {}).value || '10', 10) || 10;
    localStorage.setItem('dockbox-stress-count', count);
    document.querySelectorAll('[id^="stressCount"]').forEach(el => el.value = count);
    const btns = [document.getElementById('btnStressHeavy' + suffix), document.getElementById('btnStressLight' + suffix)];
    const status = document.getElementById('stressStatus' + suffix);
    const resultsDiv = document.getElementById('stressResults' + suffix);
    btns.forEach(b => { if (b) b.disabled = true; });
    if (status) status.textContent = `${mode === 'light' ? 'Light' : 'Heavy'}: spawning ${count}...`;
    if (resultsDiv) resultsDiv.style.display = 'none';
    try {
      const r = await fetch('/api/stress-test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count, mode }),
      });
      const d = await r.json();
      if (!d.ok) { if (status) status.textContent = d.error || 'Failed'; return; }
      if (status) status.textContent = '';
      if (resultsDiv) resultsDiv.style.display = 'block';
      const modeLabel = d.mode === 'light' ? 'Light (pre-compiled)' : 'Heavy (cold boot + tsc)';
      const summaryHtml = `
        <table style="width:100%;font-size:.85rem;border-collapse:collapse">
          <tr><td class="dim">Mode</td><td><strong>${modeLabel}</strong></td></tr>
          <tr><td class="dim">Containers</td><td><strong>${d.count}</strong> (${d.success} ok, ${d.failed} failed)</td></tr>
          <tr><td class="dim">Wall time</td><td><strong>${(d.wallTimeMs / 1000).toFixed(1)}s</strong></td></tr>
          <tr><td class="dim">Boot time (avg)</td><td><strong>${(d.avgBootMs / 1000).toFixed(1)}s</strong></td></tr>
          <tr><td class="dim">Boot time (min / median / max)</td><td>${(d.minBootMs / 1000).toFixed(1)}s / ${(d.medianBootMs / 1000).toFixed(1)}s / ${(d.maxBootMs / 1000).toFixed(1)}s</td></tr>
          <tr><td class="dim">CPU (baseline &rarr; peak)</td><td>${d.baselineCpuPercent}% &rarr; <strong>${d.peakCpuPercent}%</strong></td></tr>
          <tr><td class="dim">Memory (baseline &rarr; peak)</td><td>${d.baselineMemPercent}% &rarr; <strong>${d.peakMemPercent}%</strong></td></tr>
        </table>`;
      const summaryEl = document.getElementById('stressSummary' + suffix);
      if (summaryEl) summaryEl.innerHTML = summaryHtml;
      const perEl = document.getElementById('stressPerContainer' + suffix);
      if (perEl) perEl.innerHTML = `
        <table style="width:100%;font-size:.8rem;border-collapse:collapse">
          <tr style="border-bottom:1px solid var(--color-border)"><th style="text-align:left;padding:2px 8px">#</th><th style="text-align:left;padding:2px 8px">Boot</th><th style="text-align:left;padding:2px 8px">Exit</th></tr>
          ${d.perContainer.map(c => `<tr><td style="padding:2px 8px">${c.index}</td><td style="padding:2px 8px">${(c.bootMs / 1000).toFixed(1)}s</td><td style="padding:2px 8px">${c.exitCode === 0 ? '<span style="color:var(--color-success)">OK</span>' : `<span style="color:var(--color-danger)">Exit ${c.exitCode}</span>`}</td></tr>`).join('')}
        </table>`;
    } catch (e) {
      if (status) status.textContent = 'Error: ' + e.message;
    } finally {
      btns.forEach(b => { if (b) b.disabled = false; });
    }
  }

  let containerPollInterval = null;

  function showActiveContainers() {
    renderContainerList();
    openModal('confirmModal');
    if (containerPollInterval) clearInterval(containerPollInterval);
    containerPollInterval = setInterval(async () => {
      if (document.getElementById('confirmModal').classList.contains('hidden')) {
        clearInterval(containerPollInterval);
        containerPollInterval = null;
        return;
      }
      await refreshStatus();
      renderContainerList();
    }, 1000);
  }

  function renderContainerList() {
    if (!lastStatusData) return;
    const active = lastStatusData.groups.filter(g => g.active);
    const body = active.length === 0
      ? '<p style="color:var(--color-text-secondary)">No active containers.</p>'
      : active.map(g => {
          const ch = g.jid.split(':')[0].toUpperCase();
          const killBtn = g.containerName ? ` <button onclick="Warden.killContainer('${escAttr(g.containerName)}')" style="margin-left:8px;padding:2px 8px;border:1px solid var(--color-danger,#ef4444);background:transparent;color:var(--color-danger,#ef4444);border-radius:4px;cursor:pointer;font-size:0.75rem;">Kill</button>` : '';
          return `<div class="detail-row">
            <span class="detail-label">${esc(g.name || g.folder)}</span>
            <span class="detail-value"><span class="health-dot ${g.idle ? 'amber' : 'green'}"></span> ${g.idle ? 'Idle' : 'Running'} &middot; ${esc(ch)}${killBtn}</span>
          </div>`;
        }).join('');
    document.getElementById('confirmTitle').textContent = 'Active Containers (' + active.length + ')';
    document.getElementById('confirmBody').innerHTML = body;
    document.getElementById('confirmOk').style.display = 'none';
  }

  function showActiveGroups() {
    if (!lastStatusData) return;
    const groups = lastStatusData.groups;
    const body = groups.map(g => {
      const ch = g.jid.split(':')[0].toUpperCase();
      const dot = g.active ? 'green' : 'red';
      const status = g.active ? (g.idle ? 'Idle' : 'Active') : 'Offline';
      return `<div class="detail-row">
        <span class="detail-label">${esc(g.name || g.folder)}</span>
        <span class="detail-value"><span class="health-dot ${dot}"></span> ${status} &middot; ${esc(ch)}${g.isMain ? ' &middot; Main' : ''}</span>
      </div>`;
    }).join('');
    document.getElementById('confirmTitle').textContent = 'All Sessions (' + groups.length + ')';
    document.getElementById('confirmBody').innerHTML = body;
    document.getElementById('confirmOk').style.display = 'none';
    openModal('confirmModal');
  }

  // --- Scrub ---

  function scrubSelected() {
    if (selectedFiles.size === 0) return;
    const paths = [...selectedFiles];
    openModal('scrubModal');
    const progress = document.getElementById('scrubProgress');
    progress.innerHTML = paths.map((p, i) =>
      `<div class="scrub-step active" id="scrub-step-${i}">${esc(p.split('/').pop())} — scrubbing...</div>`
    ).join('');

    fetch('/api/vault/scrub', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths, useOllama: true })
    }).then(r => r.json()).then(d => {
      d.results.forEach((r, i) => {
        const el = document.getElementById('scrub-step-' + i);
        if (r.error) {
          el.className = 'scrub-step';
          el.style.color = 'var(--color-error)';
          el.textContent = `${r.path.split('/').pop()} — ${r.error}`;
        } else {
          el.className = 'scrub-step done';
          el.textContent = `${r.path.split('/').pop()} — done`;
        }
      });
      progress.innerHTML += '<div style="margin-top:16px"><button class="btn btn-primary btn-sm" onclick="Warden.closeScrubModal()">Done</button></div>';
      selectedFiles.clear();
      updateScrubButton();
      toast('Scrubbing complete', 'success');
    }).catch(() => {
      progress.innerHTML = '<div style="color:var(--color-error)">Scrub failed</div><div style="margin-top:16px"><button class="btn btn-ghost btn-sm" onclick="Warden.closeScrubModal()">Close</button></div>';
      toast('Scrubbing failed', 'error');
    });
  }

  function closeScrubModal() { closeModal('scrubModal'); }

  async function scrubAll() {
    try {
      const r = await fetch('/api/files?path=' + encodeURIComponent(filePath));
      const d = await r.json();
      const files = (d.entries || []).filter(e => !e.isDir).map(e => filePath === '.' ? e.name : filePath + '/' + e.name);
      if (files.length === 0) { toast('No files to scrub', 'info'); return; }
      showConfirm('Scrub All', 'Scrub all ' + files.length + ' files in this directory?', () => {
        selectedFiles = new Set(files);
        scrubSelected();
      });
    } catch { toast('Failed to list files', 'error'); }
  }

  // --- Dictionary ---

  async function openDictModal() {
    openModal('dictModal');
    try {
      const r = await fetch('/api/vault/dictionary');
      const dict = await r.json();
      renderDictionary(dict);
    } catch {}
  }

  function closeDictModal() { closeModal('dictModal'); }

  function renderDictionary(dict) {
    const content = document.getElementById('dictContent');
    content.innerHTML = Object.entries(dict).map(([type, entries]) =>
      `<div class="dict-section">
        <div class="dict-section-title">${esc(type)}</div>
        <div class="dict-entries">${entries.map(e =>
          `<span class="dict-tag">${esc(e)}<span class="dict-tag-remove" onclick="Warden.removeDictEntry('${escAttr(type)}', '${escAttr(e)}')">&times;</span></span>`
        ).join('') || '<span style="color:var(--color-text-tertiary);font-size:12px">No entries</span>'}</div>
      </div>`
    ).join('');
  }

  async function addDictEntry() {
    const type = document.getElementById('dictType').value;
    const value = document.getElementById('dictValue').value.trim();
    if (!value) return;
    try {
      const r = await fetch('/api/vault/dictionary');
      const dict = await r.json();
      if (!dict[type]) dict[type] = [];
      if (!dict[type].includes(value)) {
        dict[type].push(value);
        await fetch('/api/vault/dictionary', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(dict)
        });
        toast('Entry added', 'success');
      }
      document.getElementById('dictValue').value = '';
      renderDictionary(dict);
    } catch { toast('Failed to add entry', 'error'); }
  }

  async function removeDictEntry(type, value) {
    try {
      const r = await fetch('/api/vault/dictionary');
      const dict = await r.json();
      if (dict[type]) {
        dict[type] = dict[type].filter(v => v !== value);
        await fetch('/api/vault/dictionary', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(dict)
        });
        renderDictionary(dict);
        toast('Entry removed', 'success');
      }
    } catch {}
  }

  // --- Command Palette ---

  const COMMAND_ITEMS = [
    { label: 'Dashboard', action: () => navigateTo('home'), hint: '1' },
    { label: 'Chat', action: () => navigateTo('chat'), hint: '2' },
    { label: 'Files', action: () => navigateTo('files'), hint: '3' },
    { label: 'Automation', action: () => navigateTo('tasks'), hint: '4' },
    { label: 'Skills', action: () => navigateTo('skills'), hint: '5' },
    { label: 'Vault', action: () => navigateTo('vault'), hint: '6' },
    { label: 'Settings', action: () => navigateTo('settings'), hint: '7' },
    { label: 'Users', action: () => navigateTo('users'), hint: '' },
    { label: 'API Keys', action: () => navigateTo('apikeys'), hint: '' },
    { label: 'Backup', action: () => navigateTo('backup'), hint: '' },
    { label: 'Toggle Theme', action: () => toggleTheme(), hint: '' },
    ...SKILLS.filter(s => s.cmd).map(s => ({ label: s.name, action: () => showSkillCommand(s.cmd), hint: s.cmd || '' })),
  ];

  function openCommandPalette() {
    commandPaletteOpen = true;
    document.getElementById('commandPalette').classList.remove('hidden');
    const input = document.getElementById('commandInput');
    input.value = '';
    input.focus();
    renderCommandResults('');
  }

  function closeCommandPalette() {
    commandPaletteOpen = false;
    document.getElementById('commandPalette').classList.add('hidden');
  }

  function renderCommandResults(query) {
    const results = document.getElementById('commandResults');
    const q = query.toLowerCase();
    const filtered = q ? COMMAND_ITEMS.filter(c => c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q)) : COMMAND_ITEMS.slice(0, 10);
    results.innerHTML = filtered.map((c, i) =>
      `<div class="cmd-result${i === 0 ? ' active' : ''}" data-idx="${i}" onclick="Warden._runCommand(${i})" onmouseenter="Warden._hoverCommand(${i})">
        <span>${esc(c.label)}</span>
        ${c.hint ? `<span class="cmd-result-hint">${esc(c.hint)}</span>` : ''}
      </div>`
    ).join('') || '<div style="padding:16px;text-align:center;color:var(--color-text-tertiary);font-size:13px">No results</div>';
    // Store filtered for keyboard nav
    results._filtered = filtered;
    results._activeIdx = 0;
  }

  function _runCommand(idx) {
    const results = document.getElementById('commandResults');
    const filtered = results._filtered || [];
    if (filtered[idx]) {
      closeCommandPalette();
      filtered[idx].action();
    }
  }

  function _hoverCommand(idx) {
    const results = document.getElementById('commandResults');
    results.querySelectorAll('.cmd-result').forEach((el, i) => el.classList.toggle('active', i === idx));
    results._activeIdx = idx;
  }

  // --- Search ---

  function handleSearch(query) {
    searchQuery = query;
    if (currentView === 'files') loadFiles();
    if (currentView === 'tasks') loadTasks();
    if (currentView === 'vault') loadVault();
  }

  // --- Users ---

  let editingUserId = null;

  async function loadUsers() {
    try {
      const r = await fetch('/api/users');
      const d = await r.json();
      const list = document.getElementById('usersList');
      if (!d.users || d.users.length === 0) {
        list.innerHTML = '<div class="empty-state"><p class="empty-title">No users yet</p><p class="empty-desc">Create users to give them scoped access to sessions.</p></div>';
        return;
      }
      list.innerHTML = d.users.map(u => {
        const sessions = u.allowed_sessions.map(s => `<span class="user-session-tag">${esc(s)}</span>`).join('');
        return `<div class="user-card">
          <div class="user-avatar" style="background:${escAttr(u.color)};width:42px;height:42px;font-size:1.1rem">${esc(u.name.charAt(0).toUpperCase())}</div>
          <div class="user-info">
            <div class="user-name">${esc(u.name)}${u.is_admin ? ' <span style="color:var(--color-accent);font-size:0.75em;font-weight:600;background:var(--color-accent-bg,rgba(99,102,241,0.1));padding:1px 6px;border-radius:4px;">Admin</span>' : ''}${u.home_group ? ` <span style="color:var(--text-secondary);font-size:0.8em;font-weight:400">home: ${esc(u.home_group.replace('web:',''))}</span>` : ''}</div>
            <div class="user-sessions">${sessions || '<span class="user-no-sessions">No sessions assigned</span>'}</div>
          </div>
          <div class="user-meta" style="display:flex;gap:4px;align-items:center">
            <span title="${u.chat_notifications ? 'Notifications on' : 'Notifications off'}" style="width:28px;height:28px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:${u.chat_notifications ? 'rgba(16,185,129,0.1)' : 'rgba(100,116,139,0.1)'};font-size:.8rem">${u.chat_notifications ? '🔔' : '🔕'}</span>
          </div>
          <div class="user-actions" style="display:flex;gap:4px">
            <button class="btn btn-sm" onclick="Warden.editUser('${escAttr(u.id)}')" title="Edit" style="padding:4px 10px">
              <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
            </button>
            <button class="btn btn-sm btn-danger" onclick="Warden.deleteUserById('${escAttr(u.id)}', '${escAttr(u.name)}')" title="Delete" style="padding:4px 10px">
              <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
            </button>
          </div>
        </div>`;
      }).join('');
    } catch {
      document.getElementById('usersList').innerHTML = '<div class="empty-state"><p class="empty-title">Failed to load users</p></div>';
    }
  }

  async function openUserForm(userId) {
    editingUserId = userId || null;
    document.getElementById('userModalTitle').textContent = userId ? 'Edit User' : 'New User';

    // Load available sessions for checkboxes
    let groups = [];
    try {
      const r = await fetch('/api/groups');
      const d = await r.json();
      groups = d.groups || [];
    } catch {}

    // If editing, load user data first so we can include orphaned sessions
    let userData = null;
    if (userId) {
      try {
        const r = await fetch('/api/users/' + userId);
        const d = await r.json();
        userData = d.user || null;
      } catch {}
    }

    const groupJids = new Set(groups.map(g => g.jid));
    const container = document.getElementById('userSessionCheckboxes');
    let checkboxHtml = groups.map(g => {
      const label = g.name || g.folder || g.jid;
      const checked = userData && userData.allowed_sessions.includes(g.jid) ? ' checked' : '';
      return `<label class="user-session-checkbox"><input type="checkbox" value="${escAttr(g.jid)}"${checked}> ${esc(label)}</label>`;
    }).join('');

    // Add orphaned sessions the user still has (deleted groups)
    if (userData) {
      for (const jid of userData.allowed_sessions) {
        if (!groupJids.has(jid)) {
          checkboxHtml += `<label class="user-session-checkbox" style="opacity:0.5"><input type="checkbox" value="${escAttr(jid)}" checked> ${esc(jid)} (deleted)</label>`;
        }
      }
    }
    container.innerHTML = checkboxHtml;

    // Populate home group dropdown from the checked sessions + existing groups
    const homeSelect = document.getElementById('userHomeGroupSelect');
    if (homeSelect) {
      let homeOpts = '<option value="">(None)</option>';
      for (const g of groups) {
        const sel = userData && userData.home_group === g.jid ? ' selected' : '';
        homeOpts += `<option value="${escAttr(g.jid)}"${sel}>${esc(g.folder)}</option>`;
      }
      homeSelect.innerHTML = homeOpts;
    }

    // Populate model permission checkboxes
    const modelContainer = document.getElementById('userModelCheckboxes');
    if (modelContainer) {
      const allowedModels = userData ? (typeof userData.allowed_models === 'string' ? JSON.parse(userData.allowed_models || '[]') : userData.allowed_models || []) : [];
      const builtinModels = [
        { value: 'auto', label: 'Auto' },
        { value: 'opus', label: 'Opus' },
        { value: 'sonnet', label: 'Sonnet' },
      ];
      // Fetch Ollama models
      let ollamaModels = [];
      try {
        const or = await fetch('/api/ollama/test');
        const od = await or.json();
        if (od.ok && od.models) ollamaModels = od.models;
      } catch {}
      let modelHtml = builtinModels.map(m => {
        const checked = allowedModels.includes(m.value) ? ' checked' : '';
        return '<label class="user-session-checkbox"><input type="checkbox" value="' + escAttr(m.value) + '"' + checked + '> ' + esc(m.label) + '</label>';
      }).join('');
      for (const m of ollamaModels) {
        const val = 'local:' + m;
        const label = m.split(':')[0] || m;
        const checked = allowedModels.includes(val) ? ' checked' : '';
        modelHtml += '<label class="user-session-checkbox"><input type="checkbox" value="' + escAttr(val) + '"' + checked + '> ' + esc(label) + '</label>';
      }
      modelContainer.innerHTML = modelHtml;
    }

    if (userData) {
      document.getElementById('userNameInput').value = userData.name;
      document.getElementById('userColorInput').value = userData.color;
      document.getElementById('userNotifCheckbox').checked = userData.chat_notifications;
      document.getElementById('userAdminCheckbox').checked = !!userData.is_admin;
      document.getElementById('userCrossMessagingCheckbox').checked = !!userData.cross_messaging;
    } else {
      document.getElementById('userNameInput').value = '';
      document.getElementById('userColorInput').value = '#6366f1';
      document.getElementById('userNotifCheckbox').checked = true;
      document.getElementById('userAdminCheckbox').checked = false;
      document.getElementById('userCrossMessagingCheckbox').checked = false;
    }

    document.getElementById('userModal').classList.remove('hidden');
  }

  async function addSession() {
    const input = document.getElementById('newSessionNameInput');
    const name = input.value.trim();
    if (!name) { toast('Enter a session name', 'error'); return; }
    try {
      const r = await fetch('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name })
      });
      const d = await r.json();
      if (d.ok) {
        input.value = '';
        toast('Session "' + name + '" created', 'success');
        // Re-render checkboxes and auto-check the new one
        const gr = await fetch('/api/groups');
        const gd = await gr.json();
        const container = document.getElementById('userSessionCheckboxes');
        // Save currently checked
        const checked = new Set([...container.querySelectorAll('input:checked')].map(cb => cb.value));
        checked.add(d.jid);
        container.innerHTML = (gd.groups || []).map(g => {
          const label = g.name || g.folder || g.jid;
          const isChecked = checked.has(g.jid) ? ' checked' : '';
          return `<label class="user-session-checkbox"><input type="checkbox" value="${escAttr(g.jid)}"${isChecked}> ${esc(label)} <button class="btn-session-remove" onclick="event.preventDefault();Warden.removeSession('${escAttr(g.jid)}','${escAttr(label)}')" title="Remove session">&times;</button></label>`;
        }).join('');
      } else {
        toast(d.error || 'Failed to create session', 'error');
      }
    } catch { toast('Failed to create session', 'error'); }
  }

  async function removeSession(jid, name) {
    if (!confirm('Remove session "' + name + '"? This will delete the session, all its messages, and its files.')) return;
    try {
      const r = await fetch('/api/groups/' + encodeURIComponent(jid), { method: 'DELETE' });
      if (!r.ok) { toast('Failed to remove session', 'error'); return; }
      toast('Session "' + name + '" removed', 'success');
      // Remove from checkbox list (user modal)
      const container = document.getElementById('userSessionCheckboxes');
      if (container) {
        const cb = container.querySelector(`input[value="${jid}"]`);
        if (cb) cb.closest('label').remove();
      }
      // Refresh settings and chat dropdown
      loadSettings();
      loadChatGroups();
    } catch { toast('Failed to remove session', 'error'); }
  }

  function openAddSessionModal() {
    document.getElementById('addSessionName').value = '';
    document.getElementById('addSessionModal').classList.remove('hidden');
    document.getElementById('addSessionName').focus();
  }

  function closeAddSessionModal() {
    document.getElementById('addSessionModal').classList.add('hidden');
  }

  async function createSession() {
    const input = document.getElementById('addSessionName');
    const name = input.value.trim();
    if (!name) { toast('Enter a session name', 'error'); return; }
    try {
      const r = await fetch('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name })
      });
      const d = await r.json();
      if (d.ok) {
        toast('Session "' + name + '" created', 'success');
        closeAddSessionModal();
        loadSettings();
      } else {
        toast(d.error || 'Failed to create session', 'error');
      }
    } catch { toast('Failed to create session', 'error'); }
  }

  async function saveUser() {
    const name = document.getElementById('userNameInput').value.trim();
    if (!name) { toast('Name is required', 'error'); return; }

    const color = document.getElementById('userColorInput').value;
    const chat_notifications = document.getElementById('userNotifCheckbox').checked;
    const allowed_sessions = [...document.querySelectorAll('#userSessionCheckboxes input:checked')].map(cb => cb.value);

    const home_group = document.getElementById('userHomeGroupSelect')?.value || null;
    const is_admin = document.getElementById('userAdminCheckbox')?.checked || false;
    const cross_messaging = document.getElementById('userCrossMessagingCheckbox')?.checked || false;
    const allowed_models = [...document.querySelectorAll('#userModelCheckboxes input:checked')].map(cb => cb.value);
    const body = { name, color, allowed_sessions, chat_notifications, home_group, is_admin, cross_messaging, allowed_models };

    try {
      if (editingUserId) {
        await fetch('/api/users/' + editingUserId, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        toast('User updated', 'success');
      } else {
        await fetch('/api/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        toast('User created', 'success');
      }
      document.getElementById('userModal').classList.add('hidden');
      loadUsers();
    } catch { toast('Failed to save user', 'error'); }
  }

  async function editUser(id) {
    openUserForm(id);
  }

  function deleteUserById(id, name) {
    showConfirm('Delete User', 'Delete user "' + name + '"? This will also remove their tasks.', async () => {
      await fetch('/api/users/' + id, { method: 'DELETE' });
      toast('User deleted', 'success');
      loadUsers();
    });
  }

  // --- Email Account Management (Admin) ---

  // --- OAuth Providers ---

  function loadOAuthProviders(sr) {
    const redirectUri = window.location.origin + '/api/oauth/callback';
    const googleConfigured = sr.google_configured === true || sr.google_configured === 'true';
    const microsoftConfigured = sr.microsoft_configured === true || sr.microsoft_configured === 'true';

    function providerBlock(provider, label, configured, clientId) {
      const idField = provider + '_client_id';
      const secretField = provider + '_client_secret';
      const statusText = configured
        ? '<span style="color:var(--color-success,#22c55e);font-weight:600;font-size:0.8rem;">Configured</span>'
        : '<span class="dim" style="font-size:0.8rem;">Not configured</span>';
      return '<div style="margin-bottom:16px;">'
        + '<div style="font-weight:600;margin-bottom:8px;">' + esc(label) + ' ' + statusText + '</div>'
        + '<div class="setting-card" style="margin-bottom:6px;"><div class="setting-label">Client ID</div>'
        + '<input class="setting-input" id="oauth_' + idField + '" type="text" value="' + esc(clientId || '') + '" placeholder="Enter client ID"></div>'
        + '<div class="setting-card" style="margin-bottom:6px;"><div class="setting-label">Client Secret</div>'
        + '<div style="display:flex;gap:6px;align-items:center;">'
        + '<input class="setting-input" id="oauth_' + secretField + '" type="password" value="" placeholder="' + (configured ? '********' : 'Enter client secret') + '" style="flex:1;">'
        + '<button class="btn btn-ghost btn-sm" type="button" onclick="(function(btn){var inp=btn.parentElement.querySelector(\'input\');if(inp.type===\'password\'){inp.type=\'text\';btn.textContent=\'Hide\';}else{inp.type=\'password\';btn.textContent=\'Show\';}})(this)" style="white-space:nowrap;">Show</button>'
        + '</div></div>'
        + '<div class="setting-card" style="margin-bottom:0;"><div class="setting-label">Redirect URI</div>'
        + '<div style="display:flex;gap:6px;align-items:center;">'
        + '<input class="setting-input" type="text" value="' + esc(redirectUri) + '" readonly style="flex:1;opacity:0.7;cursor:default;">'
        + '<button class="btn btn-ghost btn-sm" type="button" onclick="navigator.clipboard.writeText(\'' + escAttr(redirectUri) + '\').then(function(){Warden._oauthCopyFeedback(this)}.bind(this))" style="white-space:nowrap;">Copy</button>'
        + '</div></div>'
        + '</div>';
    }

    const html = '<h3 class="section-title" style="margin-top:32px">OAuth Providers</h3>'
      + '<div id="oauthProvidersCard">'
      + providerBlock('google', 'Google', googleConfigured, sr.google_client_id || '')
      + providerBlock('microsoft', 'Microsoft', microsoftConfigured, sr.microsoft_client_id || '')
      + '<div class="settings-save-row"><button class="btn btn-primary btn-sm" onclick="Warden.saveOAuthProviders()">Save</button><span id="oauthSaveStatus" class="dim"></span></div>'
      + '</div>';

    // Insert before the Email Accounts heading
    const emailHeading = document.querySelector('#adminEmailList')?.previousElementSibling;
    // Remove existing OAuth section if present (from previous load)
    const existing = document.getElementById('oauthProvidersCard');
    if (existing) {
      const prev = existing.previousElementSibling;
      if (prev && prev.tagName === 'H3') prev.remove();
      existing.remove();
    }
    if (emailHeading) {
      emailHeading.insertAdjacentHTML('beforebegin', html);
    }
  }

  function oauthCopyFeedback(btn) {
    const orig = btn.textContent;
    btn.textContent = 'Copied!';
    setTimeout(function() { btn.textContent = orig; }, 1500);
  }

  async function saveOAuthProviders() {
    const status = document.getElementById('oauthSaveStatus');
    const body = {};

    const googleId = document.getElementById('oauth_google_client_id');
    const googleSecret = document.getElementById('oauth_google_client_secret');
    const msId = document.getElementById('oauth_microsoft_client_id');
    const msSecret = document.getElementById('oauth_microsoft_client_secret');

    if (googleId) body.google_client_id = googleId.value.trim();
    if (msId) body.microsoft_client_id = msId.value.trim();

    // Only send secrets that were actually changed (not empty placeholder)
    if (googleSecret && googleSecret.value !== '') body.google_client_secret = googleSecret.value;
    if (msSecret && msSecret.value !== '') body.microsoft_client_secret = msSecret.value;

    try {
      status.textContent = 'Saving...';
      status.style.color = '';
      const r = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const d = await r.json();
      if (d.ok) {
        status.textContent = 'Saved';
        status.style.color = 'var(--color-success)';
        // Reload to update configured status
        loadSettings();
      } else {
        status.textContent = d.error || 'Save failed';
        status.style.color = 'var(--color-danger)';
      }
    } catch {
      status.textContent = 'Save failed';
      status.style.color = 'var(--color-danger)';
    }
  }

  async function loadEmailAccounts() {
    try {
      const r = await fetch('/api/email/accounts');
      const d = await r.json();
      const list = document.getElementById('adminEmailList');
      if (!list) return;
      const accounts = d.accounts || [];
      if (accounts.length === 0) {
        list.innerHTML = '<p class="dim" style="font-size:13px;">No email accounts configured.</p>';
        return;
      }
      list.innerHTML = accounts.map(a => {
        const roLabel = a.read_only ? '<span style="color:var(--color-success,#22c55e);font-weight:700;font-size:0.75rem;">READ ONLY</span>' : '<span style="color:var(--color-error,#ef4444);font-weight:700;font-size:0.75rem;">SEND ENABLED</span>';
        const userLabel = a.user_id ? '<span class="dim" style="font-size:0.75rem;">User: ' + esc(a.user_id) + '</span>' : '<span class="dim" style="font-size:0.75rem;">System-wide</span>';
        return '<div class="detail-row" style="justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--color-border,#e2e8f0)">'
          + '<div>'
          + '<div style="font-weight:600">' + esc(a.name) + ' &middot; ' + esc(a.email) + '</div>'
          + '<div style="display:flex;gap:12px;margin-top:2px">' + roLabel + userLabel + '</div>'
          + '</div>'
          + '<div style="display:flex;gap:4px">'
          + '<button class="btn btn-ghost btn-sm" onclick="Warden.toggleEmailReadOnly(\'' + escAttr(a.id) + '\',' + (a.read_only ? 'false' : 'true') + ')">' + (a.read_only ? 'Enable Send' : 'Force Read Only') + '</button>'
          + '<button class="btn btn-danger btn-sm" onclick="Warden.deleteEmailAccount(\'' + escAttr(a.id) + '\')">Delete</button>'
          + '</div>'
          + '</div>';
      }).join('');
    } catch {
      const list = document.getElementById('adminEmailList');
      if (list) list.innerHTML = '<p class="dim">Failed to load email accounts.</p>';
    }
  }

  async function toggleEmailReadOnly(id, readOnly) {
    const action = readOnly ? 'force read-only' : 'enable sending';
    if (!readOnly && !confirm('Are you sure? This will allow the AI to send emails from this account.')) return;
    try {
      await fetch('/api/email/accounts/' + encodeURIComponent(id), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ read_only: readOnly })
      });
      toast(readOnly ? 'Account set to read-only' : 'Sending enabled', 'success');
      loadEmailAccounts();
    } catch {
      toast('Failed to update account', 'error');
    }
  }

  async function adminDeleteEmailAccount(id) {
    if (!confirm('Delete this email account?')) return;
    try {
      await fetch('/api/email/accounts/' + encodeURIComponent(id), { method: 'DELETE' });
      toast('Email account deleted', 'success');
      loadEmailAccounts();
    } catch {
      toast('Failed to delete account', 'error');
    }
  }

  // --- Init ---

  function init() {
    // Theme
    applyTheme(localStorage.getItem('dockbox-theme') || 'light');

    // Restore stress test count
    const savedStress = localStorage.getItem('dockbox-stress-count');
    if (savedStress) document.querySelectorAll('[id^="stressCount"]').forEach(el => el.value = savedStress);

    // Nav clicks
    document.querySelectorAll('.nav-item').forEach(el => {
      el.addEventListener('click', () => navigateTo(el.dataset.view));
    });

    // Theme toggle + Scale
    document.getElementById('btnThemeToggle').addEventListener('click', toggleTheme);
    initScale();
    document.getElementById('scaleSelect')?.addEventListener('change', (e) => applyScale(e.target.value));

    // Model select — persist choice in localStorage, refresh options on click
    const modelSelect = document.getElementById('modelSelect');
    if (modelSelect) {
      modelSelect.addEventListener('change', function() {
        localStorage.setItem('dockbox-model', this.value);
      });
      modelSelect.addEventListener('mousedown', function() {
        // Refresh models in background for next open — don't rebuild while dropdown is visible
        if (modelSelect._refreshing) return;
        modelSelect._refreshing = true;
        var prevModels = cachedOllamaModels.slice();
        Promise.all([
          fetch('/api/status').then(r => r.json()),
          refreshOllamaModels()
        ]).then(function(results) {
          var d = results[0];
          // Only rebuild if models actually changed
          var changed = prevModels.length !== cachedOllamaModels.length ||
            prevModels.some(function(m, i) { return m !== cachedOllamaModels[i]; });
          if (changed) {
            updateModelSelectOllama(
              d.ollamaEnabled === true || d.ollamaEnabled === 'true',
              d.defaultModelMode,
              d.ollamaChatModel
            );
          }
          modelSelect._refreshing = false;
        }).catch(() => { modelSelect._refreshing = false; });
      });
    }

    // Chat send
    document.getElementById('chatSend').addEventListener('click', sendChat);
    document.getElementById('chatInput').addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); }
      const ta = e.target;
      setTimeout(() => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 150) + 'px'; }, 0);
    });

    // Voice button
    const voiceBtn = document.getElementById('voiceBtn');
    if (voiceBtn) {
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
    }

    // Chat attach file
    async function attachFilesToChat(files) {
      const gFolder = getChatGroupFolder();
      if (!gFolder) { toast('No group folder found for this chat', 'error'); return; }
      const input = document.getElementById('chatInput');
      for (const file of Array.from(files)) {
        try {
          await uploadWithProgress('/api/files/upload?path=' + encodeURIComponent(gFolder + '/attachments'), file);
          const isImage = /\.(jpg|jpeg|png|gif|webp|svg)$/i.test(file.name);
          const tag = isImage ? '[Image: attachments/' + file.name + ']' : '[File: attachments/' + file.name + ']';
          input.value = (input.value ? input.value + '\n' : '') + tag + '\n';
        } catch {
          // error shown by uploadWithProgress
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

    // Chat drag-and-drop
    const chatView = document.getElementById('view-chat');
    const chatDropOverlay = document.getElementById('chatDropOverlay');
    let chatDragCounter = 0;
    chatView.addEventListener('dragenter', e => {
      e.preventDefault();
      chatDragCounter++;
      chatDropOverlay.classList.remove('hidden');
    });
    chatView.addEventListener('dragleave', e => {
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

    // File actions
    document.getElementById('btnNewFolder').addEventListener('click', createFolder);
    document.getElementById('btnUpload').addEventListener('click', () => document.getElementById('fileUploadInput').click());
    document.getElementById('fileUploadInput').addEventListener('change', async (e) => {
      if (e.target.files.length > 0) await uploadFiles(e.target.files);
      e.target.value = '';
    });
    document.getElementById('btnScrubSelected').addEventListener('click', scrubSelected);
    document.getElementById('btnScrubAll').addEventListener('click', scrubAll);
    document.getElementById('btnTestOllama').addEventListener('click', testOllama);
    document.getElementById('btnSaveOllama').addEventListener('click', saveOllamaSettings);
    document.getElementById('btnSaveFriendlyNames').addEventListener('click', saveFriendlyNames);
    loadFriendlyNames();
    document.getElementById('ollamaEnabledToggle').addEventListener('change', function() {
      toggleOllamaEnabled(this.checked);
    });
    document.getElementById('ollamaDefaultMode').addEventListener('change', function() {
      const enabled = document.getElementById('ollamaEnabledToggle')?.checked;
      if (enabled) updateModelSelectOllama(true);
    });

    // Drag and drop
    const contentEl = document.querySelector('.content');
    const hideDropOverlay = () => document.getElementById('dropOverlay').classList.add('hidden');
    contentEl.addEventListener('dragover', e => {
      e.preventDefault();
      if (currentView === 'files') {
        document.getElementById('dropOverlay').classList.remove('hidden');
      }
    });
    contentEl.addEventListener('dragleave', e => {
      if (!e.relatedTarget || !contentEl.contains(e.relatedTarget)) {
        hideDropOverlay();
      }
    });
    contentEl.addEventListener('drop', async e => {
      e.preventDefault();
      hideDropOverlay();
      if (currentView !== 'files') return;
      if (e.dataTransfer.files.length > 0) await uploadFiles(e.dataTransfer.files);
    });
    // Hide overlay if drag is cancelled (Escape key / dropped outside browser)
    document.addEventListener('dragend', hideDropOverlay);

    // Vault tabs
    document.querySelectorAll('.vault-tab').forEach(t => {
      t.addEventListener('click', () => showVaultTab(t.dataset.tab));
    });

    // Vault actions
    document.getElementById('btnVaultClose').addEventListener('click', () => {
      document.getElementById('vaultDetail').classList.add('hidden');
      currentVaultId = null;
      document.querySelectorAll('.vault-entry').forEach(el => el.classList.remove('selected'));
    });

    document.getElementById('btnRecombine').addEventListener('click', () => {
      const id = currentVaultId;
      if (!id) return;
      showConfirm('Recombine', 'Restore original PII back into the workspace file?', async () => {
        await fetch('/api/vault/' + id + '/recombine', { method: 'POST' });
        currentVaultId = null;
        document.getElementById('vaultDetail').classList.add('hidden');
        toast('File recombined', 'success');
        loadVault();
      });
    });

    document.getElementById('btnVaultDelete').addEventListener('click', () => {
      const id = currentVaultId;
      if (!id) return;
      showConfirm('Delete Vault Entry', 'Delete this scrubbed file and its mapping permanently?', async () => {
        await fetch('/api/vault/' + id, { method: 'DELETE' });
        currentVaultId = null;
        document.getElementById('vaultDetail').classList.add('hidden');
        toast('Vault entry deleted', 'success');
        loadVault();
      });
    });

    // Dictionary
    document.getElementById('btnVaultDict').addEventListener('click', openDictModal);
    document.getElementById('btnDictAdd').addEventListener('click', addDictEntry);

    // Confirm modal
    document.getElementById('confirmOk').addEventListener('click', async () => {
      if (confirmCallback) await confirmCallback();
      closeConfirm();
    });
    document.getElementById('confirmCancel').addEventListener('click', closeConfirm);

    // Modal backdrop clicks
    document.querySelectorAll('.modal-overlay').forEach(overlay => {
      overlay.querySelector('.modal-backdrop')?.addEventListener('click', () => {
        overlay.classList.add('hidden');
        if (overlay.id === 'confirmModal') confirmCallback = null;
      });
    });

    // Notification bell -> toggle dropdown
    document.getElementById('btnNotifications').addEventListener('click', function(e) {
      e.stopPropagation();
      toggleNotifDropdown();
    });
    document.getElementById('notifClearAll').addEventListener('click', function(e) {
      e.stopPropagation();
      clearAdminNotifications();
    });
    document.addEventListener('click', function(e) {
      var dd = document.getElementById('notifDropdown');
      if (dd && !dd.classList.contains('hidden') && !e.target.closest('.notif-wrap')) {
        dd.classList.add('hidden');
      }
    });

    // Search
    document.getElementById('globalSearch').addEventListener('input', e => handleSearch(e.target.value));
    document.getElementById('globalSearch').addEventListener('focus', () => {
      // If Ctrl+K was used, this is the command palette; otherwise just filter search
    });

    // Command palette
    document.getElementById('commandInput').addEventListener('input', e => renderCommandResults(e.target.value));
    document.getElementById('commandInput').addEventListener('keydown', e => {
      const results = document.getElementById('commandResults');
      const filtered = results._filtered || [];
      let idx = results._activeIdx || 0;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        idx = Math.min(idx + 1, filtered.length - 1);
        results._activeIdx = idx;
        results.querySelectorAll('.cmd-result').forEach((el, i) => el.classList.toggle('active', i === idx));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        idx = Math.max(idx - 1, 0);
        results._activeIdx = idx;
        results.querySelectorAll('.cmd-result').forEach((el, i) => el.classList.toggle('active', i === idx));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        _runCommand(idx);
      }
    });

    // Command palette overlay click
    document.getElementById('commandPalette').addEventListener('click', e => {
      if (e.target === document.getElementById('commandPalette')) closeCommandPalette();
    });

    // Global keyboard shortcuts
    document.addEventListener('keydown', e => {
      // Escape
      if (e.key === 'Escape') {
        if (commandPaletteOpen) { closeCommandPalette(); return; }
        // Close any open modal
        document.querySelectorAll('.modal-overlay:not(.hidden)').forEach(m => {
          m.classList.add('hidden');
          if (m.id === 'confirmModal') confirmCallback = null;
        });
        return;
      }

      // Ctrl+K / Cmd+K — command palette
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        if (commandPaletteOpen) closeCommandPalette();
        else openCommandPalette();
        return;
      }

      // Number keys 1-7 for nav (only when not in input)
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const views = ['home', 'chat', 'files', 'tasks', 'skills', 'vault', 'settings', 'users'];
      const num = parseInt(e.key, 10);
      if (num >= 1 && num <= 7) {
        navigateTo(views[num - 1]);
      }
    });

    // Restore view
    navigateTo(currentView);

    // Start polling
    refreshStatus();
    statusInterval = setInterval(refreshStatus, 3000);
    setInterval(pollNotifications, 5000);

    // SSE notifications for admin dashboard
    connectAdminSSE();

    // Fetch notifications from API on load and poll every 30s
    fetchNotifications();
    setInterval(fetchNotifications, 30000);

    // Request notification permission
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission();
    }
  }

  // --- Admin SSE Notifications (with polling fallback for Cloudflare QUIC) ---
  let adminSSE = null;
  let adminNotifPollTimer = null;
  const seenNotifIds = new Set();

  function connectAdminSSE() {
    if (adminSSE) adminSSE.close();
    const adminSess = localStorage.getItem('dockbox-admin-session') || '';
    const url = '/api/users/__admin__/notifications?adminsession=' + encodeURIComponent(adminSess);
    adminSSE = new EventSource(url);
    adminSSE.onopen = function() {
      // SSE connected — stop polling fallback immediately
      if (adminNotifPollTimer) { clearInterval(adminNotifPollTimer); adminNotifPollTimer = null; }
    };
    adminSSE.onmessage = function(event) {
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'connected') return;
        showAdminNotification(data);
      } catch {}
    };

    adminSSE.onerror = function() {
      adminSSE.close();
      adminSSE = null;
      // Start polling fallback
      if (!adminNotifPollTimer) startAdminNotifPolling();
      // Retry SSE after 30s
      setTimeout(connectAdminSSE, 30000);
    };
  }

  function startAdminNotifPolling() {
    if (adminNotifPollTimer) return;
    adminNotifPollTimer = setInterval(pollAdminNotifQueue, 3000);
  }

  async function pollAdminNotifQueue() {
    try {
      const r = await fetch('/api/users/__admin__/notifications/poll');
      if (!r.ok) return;
      const d = await r.json();
      if (d.notifications && d.notifications.length > 0) {
        for (var i = 0; i < d.notifications.length; i++) {
          showAdminNotification(d.notifications[i]);
        }
      }
    } catch {}
  }

  function showAdminNotification(data) {
    // Deduplicate — SSE and polling can both deliver the same notification
    var nid = data.id || (data.type + ':' + data.message + ':' + (data.timestamp || ''));
    if (seenNotifIds.has(nid)) return;
    seenNotifIds.add(nid);
    // Cap set size to prevent memory leak
    if (seenNotifIds.size > 200) {
      var iter = seenNotifIds.values();
      for (var i = 0; i < 100; i++) { seenNotifIds.delete(iter.next().value); }
    }
    // Show browser notification
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        const titles = { chat_complete: 'Message received', work_task: 'New task', task: 'Task completed', ping: 'Ping' };
        const title = titles[data.type] || 'Warden';
        const body = data.message || 'New notification';
        var notifTag = data.id || ('admin-' + Date.now());
        if (navigator.serviceWorker && navigator.serviceWorker.controller) {
          navigator.serviceWorker.ready.then(function(r) {
            r.showNotification(title, { body: body, tag: notifTag, vibrate: [200, 100, 200], data: { type: data.type } });
          }).catch(function() {});
        } else {
          new Notification(title, { body: body, tag: notifTag });
        }
      } catch {}
    } else if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission();
    }

    // Store in local notification array (no localStorage)
    adminNotifications.unshift({
      id: 'n-' + Date.now() + '-' + Math.random().toString(36).slice(2,6),
      type: data.type,
      message: data.message || '',
      timestamp: new Date().toISOString(),
      read: false,
    });
    if (adminNotifications.length > 50) adminNotifications.length = 50;
    renderNotifDropdown();

    // Update badge count
    unreadCount = adminNotifications.filter(function(n) { return !n.read; }).length;
    updateNotifBadge();

    // Show toast
    if (data.type === 'ping') {
      toast(data.message || 'You were pinged!', 'info', 5000);
    } else {
      toast(data.message || 'New notification', 'info');
    }
  }

  // Boot
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // --- Admin API Keys ---

  async function loadAdminApiKeys() {
    var el = document.getElementById('adminApiKeysContent');
    if (!el) return;
    el.innerHTML = '<p style="color:var(--color-text-secondary)">Loading...</p>';
    try {
      var keysRes = await fetch('/api/admin/api-keys');
      var keysData = await keysRes.json();
      var keys = keysData.keys || [];

      var usageRes = await fetch('/api/admin/api-usage?days=30');
      var usageData = await usageRes.json();
      var usage = usageData.usage || [];

      // Get users for lookup
      var usersRes = await fetch('/api/users');
      var usersData = await usersRes.json();
      var users = usersData.users || [];
      var userMap = {};
      users.forEach(function(u) { userMap[u.id] = u; });

      var html = '';
      var cardStyle = 'background:var(--color-surface);border:1px solid var(--color-border);border-radius:12px;padding:20px;margin-bottom:16px';
      var statStyle = 'display:flex;flex-direction:column;align-items:center;padding:12px 16px;background:var(--color-surface-hover);border-radius:8px;flex:1;min-width:80px';
      var statVal = 'font-size:1.4rem;font-weight:700;color:var(--color-text-primary)';
      var statLabel = 'font-size:0.7rem;color:var(--color-text-secondary);margin-top:4px;text-transform:uppercase;letter-spacing:0.5px';
      var badgeGreen = 'display:inline-block;padding:2px 8px;border-radius:99px;font-size:11px;font-weight:600;background:var(--color-secondary-light);color:var(--color-secondary)';
      var badgeGray = 'display:inline-block;padding:2px 8px;border-radius:99px;font-size:11px;font-weight:600;background:var(--color-surface-hover);color:var(--color-text-secondary)';

      // --- Summary stats ---
      var totalRequests = usage.reduce(function(s, u) { return s + (u.request_count || 0); }, 0);
      var totalTokens = usage.reduce(function(s, u) { return s + (u.total_input || 0) + (u.total_output || 0); }, 0);
      var activeKeys = keys.filter(function(k) { return k.is_active; }).length;
      var exemptCount = users.filter(function(u) { return u.quota_exempt; }).length;

      html += '<div style="display:flex;gap:12px;margin-bottom:20px;flex-wrap:wrap">'
        + '<div style="' + statStyle + '"><span style="' + statVal + '">' + totalRequests.toLocaleString() + '</span><span style="' + statLabel + '">Requests (30d)</span></div>'
        + '<div style="' + statStyle + '"><span style="' + statVal + '">' + totalTokens.toLocaleString() + '</span><span style="' + statLabel + '">Tokens (30d)</span></div>'
        + '<div style="' + statStyle + '"><span style="' + statVal + '">' + activeKeys + '</span><span style="' + statLabel + '">Active Keys</span></div>'
        + '<div style="' + statStyle + '"><span style="' + statVal + '">' + users.length + '</span><span style="' + statLabel + '">Users</span></div>'
        + '</div>';

      // --- User API Keys card ---
      html += '<div style="' + cardStyle + '">'
        + '<h3 style="margin:0 0 16px;font-size:1rem;font-weight:600">API Keys</h3>';
      if (keys.length === 0) {
        html += '<p style="color:var(--color-text-secondary);margin:0">No user API keys configured.</p>';
      } else {
        html += '<div style="display:flex;flex-direction:column;gap:8px">'
          + keys.map(function(k) {
            var u = userMap[k.user_id];
            var name = u ? u.name : k.user_id;
            var typeName = { 'anthropic-api-key': 'Anthropic', 'anthropic-oauth': 'OAuth', 'openai-compatible': 'OpenAI Compat' }[k.key_type] || k.key_type;
            var activeBadge = k.is_active ? '<span style="' + badgeGreen + '">Active</span>' : '<span style="' + badgeGray + '">Inactive</span>';
            return '<div style="display:flex;align-items:center;justify-content:space-between;padding:10px 14px;background:var(--color-surface-hover);border-radius:8px;gap:12px;flex-wrap:wrap">'
              + '<div style="display:flex;align-items:center;gap:10px;min-width:0">'
              + '<span style="font-weight:600;white-space:nowrap">' + name + '</span>'
              + '<span style="font-size:12px;color:var(--color-text-secondary)">' + typeName + (k.label ? ' · ' + k.label : '') + '</span>'
              + '</div>'
              + '<div style="display:flex;align-items:center;gap:12px">'
              + '<span style="font-size:13px;color:var(--color-text-secondary)">' + (k.usage_tokens || 0).toLocaleString() + ' tokens</span>'
              + activeBadge
              + '</div></div>';
          }).join('')
          + '</div>';
      }
      html += '</div>';

      // --- User Quotas card ---
      html += '<div style="' + cardStyle + '">'
        + '<h3 style="margin:0 0 16px;font-size:1rem;font-weight:600">User Quotas</h3>'
        + '<div style="display:flex;flex-direction:column;gap:8px">'
        + users.map(function(u) {
          var used = u.usage_current_tokens || 0;
          var quotaVal = u.usage_quota_tokens || 1000000;
          var hasKey = keys.some(function(k) { return k.user_id === u.id && k.is_active; });
          var pct = Math.min(100, (used / quotaVal) * 100);
          var barColor = pct > 80 ? '#ef4444' : pct > 50 ? '#f59e0b' : '#22c55e';

          var quotaText = u.quota_exempt
            ? '<span style="font-size:12px;color:var(--color-text-secondary)">' + used.toLocaleString() + ' tokens <span style="color:#22c55e;font-weight:600">(no limit)</span></span>'
            : '<span style="font-size:12px;color:var(--color-text-secondary)">' + used.toLocaleString() + ' / <input type="number" value="' + quotaVal + '" style="width:90px;text-align:right;font-size:12px;padding:2px 4px;background:transparent;border:1px solid var(--color-border);border-radius:4px;color:inherit" onchange="Warden.setUserTokenLimit(\'' + u.id + '\',this.value)"></span>';

          return '<div style="padding:12px 14px;background:var(--color-surface-hover);border-radius:8px">'
            + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">'
            + '<div style="display:flex;align-items:center;gap:8px">'
            + '<span style="font-weight:600">' + u.name + '</span>'
            + (hasKey ? '<span style="' + badgeGreen + '">Key</span>' : '')
            + (u.quota_exempt ? '<span style="' + badgeGreen + '">Exempt</span>' : '')
            + '</div>'
            + '<div style="display:flex;align-items:center;gap:8px">'
            + quotaText
            + '<button class="btn btn-sm" style="font-size:11px;padding:3px 8px" onclick="Warden.resetUserQuota(\'' + u.id + '\')">Reset</button>'
            + '<button class="btn btn-sm" style="font-size:11px;padding:3px 8px" onclick="Warden.toggleUserExempt(\'' + u.id + '\',' + (u.quota_exempt ? 0 : 1) + ')">' + (u.quota_exempt ? 'Remove Exempt' : 'Exempt') + '</button>'
            + '</div></div>'
            + '<div style="margin-top:8px;height:4px;background:var(--color-border);border-radius:2px;overflow:hidden"><div style="height:100%;width:' + (u.quota_exempt ? Math.min(100, pct) : pct) + '%;background:' + (u.quota_exempt ? '#22c55e' : barColor) + ';border-radius:2px;transition:width 0.3s"></div></div>'
            + '</div>';
        }).join('')
        + '</div>';

      html += '</div>';

      // --- Usage breakdown card ---
      if (usage.length > 0) {
        html += '<div style="' + cardStyle + '">'
          + '<h3 style="margin:0 0 16px;font-size:1rem;font-weight:600">Usage Breakdown (30 Days)</h3>'
          + '<div style="display:flex;flex-direction:column;gap:6px">'
          + usage.map(function(u) {
            var name = u.user_name || u.user_id;
            var model = u.model || '—';
            var reqs = u.request_count || 0;
            var tokens = (u.total_input || 0) + (u.total_output || 0);
            return '<div style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:var(--color-surface-hover);border-radius:8px;font-size:13px">'
              + '<div style="display:flex;align-items:center;gap:10px">'
              + '<span style="font-weight:600">' + name + '</span>'
              + '<span style="color:var(--color-text-secondary);font-size:11px">' + model + '</span>'
              + '</div>'
              + '<div style="display:flex;align-items:center;gap:16px">'
              + '<span style="color:var(--color-text-secondary)">' + reqs + ' reqs</span>'
              + '<span style="font-weight:600">' + tokens.toLocaleString() + ' tokens</span>'
              + '</div></div>';
          }).join('')
          + '</div></div>';
      }

      el.innerHTML = html;
    } catch (err) {
      el.innerHTML = '<p style="color:red">Failed to load: ' + err.message + '</p>';
    }
  }

  // Provider defaults for admin API key form
  var adminProviderDefaults = {
    'anthropic-api':  { url: 'https://api.anthropic.com', model: '' },
    'anthropic-oauth': { url: 'https://api.anthropic.com', model: '' },
    'openai-api':     { url: 'https://api.openai.com/v1', model: 'gpt-4o' },
    'openai-oauth':   { url: 'https://api.openai.com/v1', model: 'gpt-4o' },
    'kimi':           { url: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
    'deepseek':       { url: 'https://api.deepseek.com', model: 'deepseek-chat' },
    'groq':           { url: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
    'augureai':       { url: 'https://api.augureai.com/v1', model: 'canadai' },
    'custom':         { url: '', model: '' },
  };

  function fillAdminProviderDefaults(keyType) {
    var d = adminProviderDefaults[keyType] || { url: '', model: '' };
    var urlEl = document.getElementById('adminApiKeyBaseUrl');
    var modelEl = document.getElementById('adminApiKeyDefaultModel');
    if (urlEl) urlEl.value = d.url;
    if (modelEl) modelEl.value = d.model;
  }

  // Setup provider change handler
  (function() {
    var el = document.getElementById('adminApiKeyType');
    if (el) {
      el.addEventListener('change', function() { fillAdminProviderDefaults(this.value); });
      fillAdminProviderDefaults(el.value);
    }
  })();

  async function addAdminApiKey() {
    var keyInput = document.getElementById('adminApiKeyInput');
    var keyType = document.getElementById('adminApiKeyType').value;
    var label = document.getElementById('adminApiKeyLabel').value;
    var baseUrl = document.getElementById('adminApiKeyBaseUrl').value.trim();
    var defaultModel = document.getElementById('adminApiKeyDefaultModel').value.trim();
    var key = keyInput.value.trim();
    if (!key) return alert('Please enter an API key');
    try {
      await fetch('/api/admin/api-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: key, key_type: keyType, label: label, base_url: baseUrl, default_model: defaultModel })
      });
      keyInput.value = '';
      document.getElementById('adminApiKeyLabel').value = '';
      loadAdminApiKeys();
    } catch (err) {
      alert('Failed to add key: ' + err.message);
    }
  }

  async function resetUserQuota(userId) {
    await fetch('/api/admin/api-quota/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId })
    });
    loadAdminApiKeys();
  }

  async function toggleUserExempt(userId, exempt) {
    try {
      var resp = await fetch('/api/admin/api-quota', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: userId, quota_exempt: exempt })
      });
      if (!resp.ok) {
        var errText = await resp.text();
        console.error('toggleUserExempt failed:', resp.status, errText);
        alert('Failed to update exempt status: ' + resp.status);
        return;
      }
    } catch (e) {
      console.error('toggleUserExempt error:', e);
      alert('Failed to update exempt status');
      return;
    }
    loadAdminApiKeys();
  }

  async function setUserTokenLimit(userId, tokens) {
    await fetch('/api/admin/api-quota', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId, usage_quota_tokens: parseInt(tokens) || 1000000 })
    });
  }

  // --- Backup ---

  async function loadBackup() {
    try {
      const r = await fetch('/api/backup');
      const d = await r.json();
      renderBackupConfig(d.config);
      renderBackupList(d.backups);
    } catch (e) {
      document.getElementById('backupList').innerHTML = '<div class="empty-state"><p class="empty-title">Failed to load backups</p></div>';
    }
  }

  // --- Backup schedule helpers ---

  function initBackupDropdowns() {
    const dateSel = document.getElementById('backupFullDate');
    if (!dateSel || dateSel.options.length > 0) return;
    // Populate date dropdown (1st - 28th)
    for (let d = 1; d <= 28; d++) {
      const suffix = d === 1 || d === 21 ? 'st' : d === 2 || d === 22 ? 'nd' : d === 3 || d === 23 ? 'rd' : 'th';
      const opt = document.createElement('option');
      opt.value = String(d);
      opt.textContent = d + suffix;
      dateSel.appendChild(opt);
    }
    // Show/hide day-of-week and day-of-month based on frequency
    document.getElementById('backupFullFreq').addEventListener('change', updateFullFreqVisibility);
  }

  function updateFullFreqVisibility() {
    const freq = document.getElementById('backupFullFreq').value;
    document.getElementById('backupFullDayWrap').style.display = freq === 'week' ? '' : 'none';
    document.getElementById('backupFullDateWrap').style.display = freq === 'month' ? '' : 'none';
  }

  function fullCronFromDropdowns() {
    const freq = document.getElementById('backupFullFreq').value;
    const hour = document.getElementById('backupFullHour').value;
    if (freq === 'day')   return `0 ${hour} * * *`;
    if (freq === 'week')  return `0 ${hour} * * ${document.getElementById('backupFullDay').value}`;
    if (freq === 'month') return `0 ${hour} ${document.getElementById('backupFullDate').value} * *`;
    return '0 2 * * *';
  }

  function incrCronFromDropdown() {
    const mins = parseInt(document.getElementById('backupIncrFreq').value);
    if (mins < 60)  return `*/${mins} * * * *`;
    const hours = mins / 60;
    return `0 */${hours} * * *`;
  }

  function setFullDropdownsFromCron(cron) {
    const parts = (cron || '0 2 * * *').split(/\s+/);
    const hour = parseInt(parts[1]) || 0;
    document.getElementById('backupFullHour').value = String(hour);

    if (parts[4] !== '*') {
      document.getElementById('backupFullFreq').value = 'week';
      document.getElementById('backupFullDay').value = parts[4];
    } else if (parts[2] !== '*') {
      document.getElementById('backupFullFreq').value = 'month';
      document.getElementById('backupFullDate').value = parts[2];
    } else {
      document.getElementById('backupFullFreq').value = 'day';
    }
    updateFullFreqVisibility();
  }

  function setIncrDropdownFromCron(cron) {
    const parts = (cron || '0 * * * *').split(/\s+/);
    let mins = 60; // default
    if (parts[0].startsWith('*/')) {
      mins = parseInt(parts[0].slice(2)) || 60;
    } else if (parts[1].startsWith('*/')) {
      mins = (parseInt(parts[1].slice(2)) || 1) * 60;
    }
    // Find closest option
    const sel = document.getElementById('backupIncrFreq');
    const options = Array.from(sel.options).map(o => parseInt(o.value));
    const closest = options.reduce((prev, curr) => Math.abs(curr - mins) < Math.abs(prev - mins) ? curr : prev);
    sel.value = String(closest);
  }

  function renderBackupConfig(cfg) {
    if (!cfg) return;
    initBackupDropdowns();
    setFullDropdownsFromCron(cfg.fullSchedule);
    setIncrDropdownFromCron(cfg.incrSchedule);
    document.getElementById('backupRetainDays').value = cfg.retainDays ?? 30;
    document.getElementById('backupFullEnabled').checked = !!cfg.fullEnabled;
    document.getElementById('backupIncrEnabled').checked = !!cfg.incrEnabled;
  }

  function fmtBackupSize(bytes) {
    if (!bytes) return '—';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function renderBackupList(backups) {
    const el = document.getElementById('backupList');
    if (!backups || !backups.length) {
      el.innerHTML = '<div class="empty-state"><p class="empty-title">No backups yet</p><p class="empty-desc">Run a backup above to get started.</p></div>';
      return;
    }
    el.innerHTML = backups.map(b => {
      const date = new Date(b.createdAt).toLocaleString();
      const typeBadge = b.type === 'full'
        ? '<span style="background:var(--color-primary);color:#fff;border-radius:4px;padding:1px 7px;font-size:.72rem;font-weight:600;">EVERYTHING</span>'
        : '<span style="background:var(--color-secondary);color:#fff;border-radius:4px;padding:1px 7px;font-size:.72rem;font-weight:600;">CHANGES ONLY</span>';
      const fileInfo = b.type === 'incremental' ? ` &middot; ${b.fileCount} file${b.fileCount === 1 ? '' : 's'} changed` : '';
      return `<div class="setting-card" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
        ${typeBadge}
        <div style="flex:1;min-width:0;">
          <div style="font-size:.85rem;font-weight:600;color:var(--color-text)">${esc(b.id)}</div>
          <div style="font-size:.78rem;color:var(--color-text-secondary)">${date} &middot; ${fmtBackupSize(b.sizeBytes)}${fileInfo}</div>
        </div>
        <button class="btn btn-ghost btn-sm" onclick="Warden.downloadBackup('${escAttr(b.id)}')" style="text-decoration:none;">Download</button>
        <button class="btn btn-ghost btn-sm" onclick="Warden.restoreBackup('${escAttr(b.id)}')" title="Restore this backup">Restore</button>
        <button class="btn btn-danger btn-sm" onclick="Warden.deleteBackupById('${escAttr(b.id)}')" title="Delete">&#x2715;</button>
      </div>`;
    }).join('');
  }

  async function downloadBackup(id) {
    try {
      const r = await fetch('/api/backup/download/' + encodeURIComponent(id));
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        toast(d.error || 'Backup file not found on server', 'error');
        return;
      }
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = id + '.tar.gz';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      toast('Download failed: ' + e.message, 'error');
    }
  }
  async function triggerFullBackup() {
    const btn = document.getElementById('btnBackupFull');
    btn.disabled = true; btn.textContent = 'Backing up…';
    try {
      const r = await fetch('/api/backup/full', { method: 'POST' });
      const d = await r.json();
      if (r.ok) { toast('Full backup complete — ' + fmtBackupSize(d.sizeBytes), 'success'); loadBackup(); }
      else toast('Backup failed: ' + (d.error || 'Unknown error'), 'error');
    } catch { toast('Backup failed', 'error'); }
    btn.disabled = false; btn.textContent = 'Back Up Everything Now';
  }

  async function triggerIncrBackup() {
    const btn = document.getElementById('btnBackupIncr');
    btn.disabled = true; btn.textContent = 'Backing up…';
    try {
      const r = await fetch('/api/backup/incremental', { method: 'POST' });
      const d = await r.json();
      if (r.ok && d.skipped) { toast('No files changed — backup skipped', 'info'); }
      else if (r.ok) { toast('Incremental backup complete — ' + d.fileCount + ' file(s)', 'success'); loadBackup(); }
      else toast('Backup failed: ' + (d.error || 'Unknown error'), 'error');
    } catch { toast('Backup failed', 'error'); }
    btn.disabled = false; btn.textContent = 'Back Up Recent Changes';
  }

  async function saveBackupConfigUI() {
    const cfg = {
      fullSchedule:  fullCronFromDropdowns(),
      incrSchedule:  incrCronFromDropdown(),
      retainDays:    parseInt(document.getElementById('backupRetainDays').value) || 0,
      fullEnabled:   document.getElementById('backupFullEnabled').checked,
      incrEnabled:   document.getElementById('backupIncrEnabled').checked,
    };
    const statusEl = document.getElementById('backupConfigStatus');
    try {
      const r = await fetch('/api/backup/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) });
      if (r.ok) { statusEl.textContent = 'Saved ✓'; setTimeout(() => statusEl.textContent = '', 3000); }
      else statusEl.textContent = 'Save failed';
    } catch { statusEl.textContent = 'Save failed'; }
  }

  async function restoreBackup(id) {
    if (!confirm(`Restore backup "${id}"?\n\nThis will overwrite current data. The server will need to be restarted after restore.`)) return;
    try {
      const r = await fetch('/api/backup/restore/' + encodeURIComponent(id), { method: 'POST' });
      const d = await r.json();
      if (r.ok) toast('Restore complete. Please restart the server.', 'success');
      else toast('Restore failed: ' + (d.error || 'Unknown'), 'error');
    } catch { toast('Restore failed', 'error'); }
  }

  async function deleteBackupById(id) {
    if (!confirm(`Delete backup "${id}"? This cannot be undone.`)) return;
    try {
      const r = await fetch('/api/backup/' + encodeURIComponent(id), { method: 'DELETE' });
      if (r.ok) { toast('Backup deleted', 'success'); loadBackup(); }
      else toast('Delete failed', 'error');
    } catch { toast('Delete failed', 'error'); }
  }

  // Wire backup buttons — run immediately since script loads after DOM is ready
  (function wireBackupButtons() {
    const bfBtn = document.getElementById('btnBackupFull');
    const biBtn = document.getElementById('btnBackupIncr');
    const scBtn = document.getElementById('btnSaveBackupConfig');
    if (bfBtn) bfBtn.addEventListener('click', triggerFullBackup);
    if (biBtn) biBtn.addEventListener('click', triggerIncrBackup);
    if (scBtn) scBtn.addEventListener('click', saveBackupConfigUI);
  })();

  // Public API
  return {
    navigateTo,
    toggleSidebar,
    closeSidebar,
    loadFiles,
    previewFile,
    closePreview,
    downloadFile,
    deleteFile,
    renameFile,
    toggleFileSelect,
    toggleSelectAll,
    showSkillCommand,
    switchChat,
    adminToggleTrigger,
    toggleRequiresTrigger,
    showActiveContainers,
    showActiveGroups,
    killContainer,
    stopChatProcessing,
    restartServer,
    changeAdminPassword,
    openTaskForm,
    closeTaskForm,
    saveTask,
    toggleTask,
    editTask,
    deleteTask: deleteTaskById,
    saveAutomationModel,
    updateScheduleHint,
    useAutoTemplate,
    openVaultEntry,
    closeDictModal,
    closeScrubModal,
    removeDictEntry,
    openUserForm,
    saveUser,
    editUser,
    deleteUserById,
    addSession,
    removeSession,
    openEditSessionModal,
    closeEditSessionModal,
    saveSessionEdit,
    openAddSessionModal,
    closeAddSessionModal,
    createSession,
    openLinkSessionsModal,
    closeLinkSessionsModal,
    linkSessions,
    unlinkSessions,
    _runCommand,
    _hoverCommand,
    // Email admin
    toggleEmailReadOnly,
    deleteEmailAccount: adminDeleteEmailAccount,
    // OAuth providers
    saveOAuthProviders,
    _oauthCopyFeedback: oauthCopyFeedback,
    toggleFullscreen,
    // API Keys
    loadAdminApiKeys,
    addAdminApiKey,
    resetUserQuota,
    toggleUserExempt,
    setUserTokenLimit,
    // Backup
    downloadBackup,
    restoreBackup,
    deleteBackupById,
    runStressTest,
  };
})();
