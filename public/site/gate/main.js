/* ============================================================
   WARDEN — interactions. Vanilla, no framework, no build.
   ============================================================ */
(() => {
  'use strict';

  const $  = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const body = document.body;

  /* ============================================================
     THE SHELF — every core actually on this machine
     ============================================================ */
  const MODELS = {
    'qwen4-35b-a3b-unlocked': {
      name: 'Qwen4 · 35B-A3B', sub: 'MoE · 3B active · Strata',
      tags: ['Strata', '131K', 'local'], where: 'local',
      power: 88, speed: 82, vision: 90, local: 100, thrift: 80, reach: 84, recall: 0
    },
    'qwen3.8-flash-next-unsloth-ud-q4_k_xl': {
      name: 'Qwen 3.8 Flash Next', sub: 'Strata · step-up / audit',
      tags: ['Strata', 'local'], where: 'local',
      power: 97, speed: 55, vision: 50, local: 100, thrift: 50, reach: 88, recall: 0
    },
    'qwen3.8:27b': {
      name: 'Qwen 3.8 · 27B', sub: 'dense · vision',
      tags: ['vision', '262K', '17 GB'], where: 'local',
      power: 84, speed: 62, vision: 95, local: 100, thrift: 60, reach: 80, recall: 0
    },
    'qwen3.6:35b': {
      name: 'Qwen 3.6 · 35B', sub: 'MoE · vision',
      tags: ['vision', '22 GB'], where: 'local',
      power: 87, speed: 70, vision: 92, local: 100, thrift: 55, reach: 84, recall: 0
    },
    'gemma4:31b-cloud': {
      name: 'Gemma 4 · 31B', sub: 'Google · cloud',
      tags: ['vision', '31B'], where: 'cloud',
      power: 80, speed: 78, vision: 88, local: 30, thrift: 70, reach: 76, recall: 0
    },
    'qwen3.8-flash:125b': {
      name: 'Qwen 3.8 Flash · 125B', sub: 'MoE · 6B active',
      tags: ['125B-A6B', '120 GB'], where: 'local',
      power: 97, speed: 55, vision: 40, local: 100, thrift: 50, reach: 88, recall: 0
    },
    'granite4.2:30b': {
      name: 'Granite 4.2 · 30B', sub: 'IBM · tools',
      tags: ['tools', '17 GB'], where: 'local',
      power: 78, speed: 72, vision: 20, local: 100, thrift: 65, reach: 70, recall: 88
    },
    'deepseek-v4-pro:cloud': {
      name: 'DeepSeek V4 Pro', sub: 'cloud · reasoning',
      tags: ['1M ctx'], where: 'cloud',
      power: 96, speed: 58, vision: 0, local: 20, thrift: 30, reach: 92, recall: 0
    },
    'kimi-k3:cloud': {
      name: 'Kimi K3', sub: 'Moonshot · cloud',
      tags: ['1M ctx'], where: 'cloud',
      power: 94, speed: 52, vision: 60, local: 20, thrift: 30, reach: 95, recall: 0
    },
    'glm-5.3:cloud': {
      name: 'GLM-5.3', sub: 'Zhipu · cloud',
      tags: ['agentic'], where: 'cloud',
      power: 91, speed: 66, vision: 55, local: 22, thrift: 55, reach: 86, recall: 0
    },
    'glm-5.2:cloud': {
      name: 'GLM-5.2', sub: 'Zhipu · cloud',
      tags: [], where: 'cloud',
      power: 88, speed: 70, vision: 50, local: 22, thrift: 60, reach: 84, recall: 0
    },
    'glm-5.1:cloud': {
      name: 'GLM-5.1', sub: 'Zhipu · cloud',
      tags: [], where: 'cloud',
      power: 85, speed: 74, vision: 45, local: 24, thrift: 62, reach: 82, recall: 0
    },
    'kimi-k2.7-code:cloud': {
      name: 'Kimi K2.7 Code', sub: 'Moonshot · cloud',
      tags: ['code'], where: 'cloud',
      power: 89, speed: 64, vision: 10, local: 20, thrift: 45, reach: 88, recall: 0
    },
    'deepseek-v4.1-flash:cloud': {
      name: 'DeepSeek V4.1 Flash', sub: 'cloud · fast',
      tags: ['fast', 'cheap'], where: 'cloud',
      power: 84, speed: 90, vision: 0, local: 22, thrift: 95, reach: 78, recall: 0
    },
    'nemotron-3-super:cloud': {
      name: 'Nemotron 3 Super', sub: 'NVIDIA · cloud',
      tags: ['120B-A12B'], where: 'cloud',
      power: 87, speed: 76, vision: 40, local: 24, thrift: 60, reach: 85, recall: 0
    },
    'toolcall-ft': {
      name: 'Toolcall FT', sub: 'fine-tuned · tool calls (Iris)',
      tags: ['3B FT', '2 GB'], where: 'local',
      power: 70, speed: 90, vision: 0, local: 100, thrift: 95, reach: 50, recall: 0
    },
    'granite4.2:3b': {
      name: 'Granite 4.2 · 3B', sub: 'IBM · memory',
      tags: ['3B', 'memory'], where: 'local',
      power: 55, speed: 92, vision: 0, local: 100, thrift: 92, reach: 55, recall: 70
    },
    'qwen3.5:0.8b': {
      name: 'Qwen 3.5 · 0.8B', sub: 'edge · vision',
      tags: ['0.8B', 'memory'], where: 'local',
      power: 30, speed: 100, vision: 80, local: 100, thrift: 100, reach: 40, recall: 60
    },
    'qwen3.5:2b': {
      name: 'Qwen 3.5 · 2B', sub: 'edge · vision',
      tags: ['2B', 'memory'], where: 'local',
      power: 40, speed: 96, vision: 85, local: 100, thrift: 98, reach: 48, recall: 66
    }
  };

  const SEATS = {
    atlas: {
      label: 'Atlas',
      kicker: 'Equip a core',
      note: 'Atlas is the seat — the voice you talk to. It runs locally on Strata by default; pick a smaller local model on a modest PC, or point it at a cloud model when you want.',
      options: ['qwen4-35b-a3b-unlocked', 'qwen3.8:27b', 'qwen3.6:35b', 'qwen3.8-flash:125b', 'gemma4:31b-cloud'],
      stats: [['vision', 'Vision', 95], ['speed', 'Speed', 92], ['local', 'Locality', 100]]
    },
    vulkan: {
      label: 'Vulkan',
      kicker: 'Equip a core',
      note: 'Vulkan is the escalation seat — coding, builds, tests, heavy shell. Runs locally on Strata by default; Vulkan is the internet model when set to be an internet model — a larger cloud model in its slot on a modest PC.',
      options: ['qwen3.8-flash-next-unsloth-ud-q4_k_xl', 'qwen3.8-flash:125b', 'granite4.2:30b', 'deepseek-v4-pro:cloud', 'kimi-k3:cloud', 'glm-5.3:cloud', 'nemotron-3-super:cloud'],
      stats: [['power', 'Power', 97], ['speed', 'Speed', 28], ['local', 'Locality', 100]]
    },
    artemis: {
      label: 'Artemis',
      kicker: 'Equip a core',
      note: 'Artemis is the read-only auditor — it reads the finished work and tells the others what they did wrong, and seats all three Council positions. Local on Strata by default; cloud optional per role.',
      options: ['qwen3.8-flash-next-unsloth-ud-q4_k_xl', 'qwen3.8:27b', 'deepseek-v4-pro:cloud', 'kimi-k3:cloud', 'glm-5.3:cloud', 'nemotron-3-super:cloud', 'kimi-k2.7-code:cloud'],
      stats: [['rigor', 'Rigor', 98], ['power', 'Power', 96], ['speed', 'Speed', 10]]
    },
    council: {
      label: 'The Council',
      kicker: 'Equip a voice',
      note: 'Three independent seats (Skeptic, Pragmatist, Synthesist) deliberate in parallel. Each has its own model slot — local recommended, cloud optional.',
      slots: 3,
      options: ['qwen3.8-flash-next-unsloth-ud-q4_k_xl', 'qwen3.8:27b', 'qwen3.6:35b', 'deepseek-v4-pro:cloud', 'kimi-k3:cloud', 'glm-5.3:cloud', 'deepseek-v4.1-flash:cloud', 'nemotron-3-super:cloud', 'gemma4:31b-cloud'],
      stats: [['power', 'Power', 90], ['div', 'Diversity', 100], ['reach', 'Reach', 88]]
    },
    mercury: {
      label: 'Mercury',
      kicker: 'Equip a core',
      note: 'Mercury is memory — a tiny local model that stays resident in VRAM and keeps what you tell it, on your disk. Nothing bigger belongs here.',
      options: ['qwen3.5:0.8b', 'qwen3.5:2b', 'granite4.2:3b'],
      stats: [['recall', 'Recall', 90], ['speed', 'Speed', 82], ['local', 'Locality', 100]]
    },
    iris: {
      label: 'Iris',
      kicker: 'Equip a core',
      note: 'Iris is the local toolcall seat — email, calendar, reminders, alarms and work tasks. It stays local even when another seat is pointed at the cloud, so the cloud never gets your mail.',
      options: ['qwen4-35b-a3b-unlocked', 'toolcall-ft', 'granite4.2:3b', 'qwen3.8-flash-next-unsloth-ud-q4_k_xl'],
      stats: [['rigor', 'Precision', 96], ['speed', 'Speed', 90], ['local', 'Locality', 100]]
    }
  };

  const DEFAULTS = {
    atlas: 'qwen4-35b-a3b-unlocked',
    vulkan: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
    artemis: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
    council: ['qwen3.8-flash-next-unsloth-ud-q4_k_xl', 'qwen3.8-flash-next-unsloth-ud-q4_k_xl', 'qwen3.8-flash-next-unsloth-ud-q4_k_xl'],
    mercury: 'qwen3.5:0.8b',
    iris: 'qwen4-35b-a3b-unlocked'
  };

  const STORE = 'warden.court.v2';

  function loadState() {
    try {
      const raw = localStorage.getItem(STORE);
      if (!raw) return structuredClone(DEFAULTS);
      const s = JSON.parse(raw);
      const ok = (id) => typeof id === 'string' && MODELS[id];
      if (!ok(s.atlas) || !ok(s.vulkan) || !ok(s.artemis) || !ok(s.mercury) || !ok(s.iris)) return structuredClone(DEFAULTS);
      if (!Array.isArray(s.council) || s.council.length !== 3 || !s.council.every(ok)) return structuredClone(DEFAULTS);
      return s;
    } catch (e) {
      return structuredClone(DEFAULTS);
    }
  }

  let state = loadState();

  function saveState() {
    try { localStorage.setItem(STORE, JSON.stringify(state)); } catch (e) { /* private mode */ }
  }

  function meta(id) {
    const m = MODELS[id];
    return [...m.tags, m.where].filter(Boolean).join(' · ');
  }

  function setBar(seatKey, statKey, value) {
    const el = document.querySelector(`[data-stat="${seatKey}-${statKey}"]`);
    if (el) el.style.width = Math.max(0, Math.min(100, Math.round(value))) + '%';
  }

  function render() {
    ['atlas', 'vulkan', 'artemis', 'mercury', 'iris'].forEach((seat) => {
      const card = document.querySelector(`.dossier[data-seat="${seat}"]`);
      if (!card) return;
      const id = state[seat];
      const m = MODELS[id];
      const name = card.querySelector('[data-core]');
      const sub = card.querySelector('[data-core-meta]');
      if (name) name.textContent = m.name;
      if (sub) sub.textContent = meta(id);
      SEATS[seat].stats.forEach(([key, , value]) => setBar(seat, key, value));
    });

    state.council.forEach((id, i) => {
      const el = document.querySelector(`[data-council="${i}"]`);
      if (el) el.textContent = MODELS[id].name;
    });
    SEATS.council.stats.forEach(([key, , value]) => setBar('council', key, value));
  }

  /* ---------- loadout dialog ---------- */
  const dialog = $('#loadout');
  const list = $('#loadout-list');
  let active = { seat: null, slot: null };

  function optionModel(id) {
    const m = MODELS[id];
    const equipped = active.seat === 'council'
      ? state.council[active.slot] === id
      : state[active.seat] === id;
    return `<button class="core-opt${equipped ? ' on' : ''}" data-model="${id}" type="button">
      <span class="co-main">
        <span class="co-name">${m.name}</span>
        <span class="co-sub">${m.sub}</span>
      </span>
      <span class="co-state">Equipped</span>
      <span class="co-meta">
        ${m.tags.map((t) => `<span class="chip">${t}</span>`).join('')}
        <span class="chip where-${m.where}">${m.where}</span>
      </span>
    </button>`;
  }

  function openLoadout(seat, slot) {
    active = { seat, slot };
    const s = SEATS[seat];
    $('#loadout-kicker').textContent = s.kicker;
    $('#loadout-title').textContent = seat === 'council' ? `The Council — Voice ${['I', 'II', 'III'][slot]}` : s.label;
    $('#loadout-note').textContent = s.note;

    let ids = s.options;
    if (seat === 'council') ids = s.options;
    list.innerHTML = ids.map(optionModel).join('');
    document.documentElement.style.overflow = 'hidden';
    dialog.showModal();
  }

  function closeLoadout() {
    if (dialog.open) dialog.close();
    document.documentElement.style.overflow = '';
  }

  dialog.addEventListener('close', () => { document.documentElement.style.overflow = ''; });
  dialog.addEventListener('click', (e) => { if (e.target === dialog) closeLoadout(); });
  $('[data-close]', dialog).addEventListener('click', closeLoadout);

  list.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-model]');
    if (!btn) return;
    const id = btn.dataset.model;
    if (active.seat === 'council') state.council[active.slot] = id;
    else state[active.seat] = id;
    saveState();
    render();
    closeLoadout();
  });

  document.addEventListener('click', (e) => {
    const opener = e.target.closest('[data-open]');
    if (!opener) return;
    openLoadout(opener.dataset.open, Number(opener.dataset.slot || 0));
  });

  render();

  /* ============================================================
     WORLD BACKGROUND — crossfade on the section at mid-screen
     ============================================================ */
  const scenes = $$('[data-scene]').filter((el) => el !== body);
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) body.dataset.scene = entry.target.dataset.scene;
      }
    }, { rootMargin: '-45% 0px -45% 0px', threshold: 0 });
    scenes.forEach((el) => io.observe(el));
  }

  /* ============================================================
     TOP BAR
     ============================================================ */
  const bar = $('#bar');
  const onBar = () => bar.classList.toggle('solid', window.scrollY > 36);
  window.addEventListener('scroll', onBar, { passive: true });
  onBar();

  /* ============================================================
     DEPTH RAIL
     ============================================================ */
  const railLinks = $$('.rail a[data-rail]');
  if (railLinks.length && 'IntersectionObserver' in window) {
    const railIO = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          railLinks.forEach((a) => a.classList.toggle('active', a.dataset.rail === entry.target.id));
        }
      }
    }, { rootMargin: '-38% 0px -56% 0px' });
    railLinks.forEach((a) => {
      const el = document.getElementById(a.dataset.rail);
      if (el) railIO.observe(el);
    });
  }

  /* ============================================================
     ENTRANCE — JS-added so the page is complete without JS
     ============================================================ */
  if (!reduce && 'IntersectionObserver' in window) {
    const targets = $$('.hero-copy > *, .chapter > *, .scene-copy > *, .sprite-fig, .ledger, .hotbar-copy > *, .hotbar-visual, .circuit li, .loop-note, .placard, .editions, .specs, .foot-brand, .foot-links');
    const groups = new Map();
    targets.forEach((el) => {
      el.classList.add('rv');
      const parent = el.parentElement;
      const n = (groups.get(parent) || 0) + 1;
      groups.set(parent, n);
      el.style.transitionDelay = Math.min(n, 6) * 70 + 'ms';
    });
    const rev = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) { entry.target.classList.add('in'); rev.unobserve(entry.target); }
      }
    }, { threshold: .12, rootMargin: '0px 0px -36px 0px' });
    targets.forEach((el) => rev.observe(el));
  }

  /* ============================================================
     PARALLAX — a little depth on the sprites
     ============================================================ */
  if (!reduce) {
    const layers = $$('[data-speed]');
    let ticking = false;
    const place = () => {
      const mid = window.innerHeight / 2;
      layers.forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.bottom < -100 || r.top > window.innerHeight + 100) return;
        const d = (r.top + r.height / 2) - mid;
        const speed = parseFloat(el.dataset.speed) || 0;
        el.style.transform = `translate3d(0, ${(-d * speed).toFixed(1)}px, 0)`;
      });
      ticking = false;
    };
    window.addEventListener('scroll', () => {
      if (!ticking) { ticking = true; requestAnimationFrame(place); }
    }, { passive: true });
    window.addEventListener('resize', place);
    place();
  }

  /* ============================================================
     EMBERS — the gate is breathing
     ============================================================ */
  const canvas = $('.embers');
  const hero = $('.hero');
  if (canvas && hero && !reduce) {
    const ctx = canvas.getContext('2d');
    let W = 0, H = 0, parts = [];
    const fit = () => {
      W = canvas.width = canvas.offsetWidth;
      H = canvas.height = canvas.offsetHeight;
    };
    fit();
    window.addEventListener('resize', fit);

    const N = Math.min(52, Math.max(16, Math.floor(W / 24)));
    const make = (seed) => ({
      x: Math.random() * W,
      y: seed ? Math.random() * H : H + 12,
      r: .6 + Math.random() * 1.5,
      s: .22 + Math.random() * .7,
      o: .06 + Math.random() * .34,
      d: (Math.random() - .5) * .3
    });
    for (let i = 0; i < N; i++) parts.push(make(true));

    let visible = true;
    if ('IntersectionObserver' in window) {
      new IntersectionObserver((es) => { visible = es[0].isIntersecting; }).observe(hero);
    }

    const tick = () => {
      if (visible) {
        ctx.clearRect(0, 0, W, H);
        for (const p of parts) {
          p.y -= p.s;
          p.x += p.d;
          if (p.y < -12) Object.assign(p, make(false));
          const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.r * 5);
          g.addColorStop(0, `rgba(255,122,89,${p.o})`);
          g.addColorStop(1, 'rgba(255,122,89,0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r * 5, 0, 7);
          ctx.fill();
        }
      }
      requestAnimationFrame(tick);
    };
    tick();
  }

  /* ============================================================
     FALLING EMBERS — the bottom of the page keeps a fire
     ============================================================ */
  const footCanvas = $('.foot-embers');
  const foot = $('.foot');
  if (footCanvas && foot && !reduce) {
    const ctx = footCanvas.getContext('2d');
    let W = 0, H = 0, parts = [];
    const fit = () => {
      W = footCanvas.width = footCanvas.offsetWidth;
      H = footCanvas.height = footCanvas.offsetHeight;
    };
    fit();
    window.addEventListener('resize', fit);

    const N = Math.min(24, Math.max(10, Math.floor(W / 80)));
    const make = (seed) => ({
      x: Math.random() * W,
      y: seed ? Math.random() * H : -12,
      r: .6 + Math.random() * 1.5,
      s: .16 + Math.random() * .5,
      o: .05 + Math.random() * .3,
      d: (Math.random() - .5) * .22
    });
    for (let i = 0; i < N; i++) parts.push(make(true));

    let visible = true;
    if ('IntersectionObserver' in window) {
      new IntersectionObserver((es) => { visible = es[0].isIntersecting; }).observe(foot);
    }

    const tick = () => {
      if (visible) {
        ctx.clearRect(0, 0, W, H);
        for (const p of parts) {
          p.y += p.s;
          p.x += p.d;
          if (p.y > H + 12) Object.assign(p, make(false));
          const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.r * 5);
          g.addColorStop(0, `rgba(255,138,88,${p.o})`);
          g.addColorStop(1, 'rgba(255,138,88,0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r * 5, 0, 7);
          ctx.fill();
        }
      }
      requestAnimationFrame(tick);
    };
    tick();
  }
})();
