/* Warden marketing site — interactions. Vanilla, no framework. */
(() => {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- ember particle field ---------- */
  const canvas = document.getElementById('embers');
  if (canvas && !reduce) {
    const ctx = canvas.getContext('2d');
    let W, H, parts = [];
    const resize = () => {
      W = canvas.width = canvas.offsetWidth;
      H = canvas.height = canvas.offsetHeight;
    };
    resize();
    window.addEventListener('resize', resize);
    const N = Math.min(70, Math.floor(W / 18));
    for (let i = 0; i < N; i++) {
      parts.push({
        x: Math.random() * W, y: H + Math.random() * H,
        r: .6 + Math.random() * 1.8, s: .2 + Math.random() * .8,
        o: .1 + Math.random() * .5, drift: (Math.random() - .5) * .4,
      });
    }
    const draw = () => {
      ctx.clearRect(0, 0, W, H);
      for (const p of parts) {
        p.y -= p.s; p.x += p.drift;
        if (p.y < -8) { p.y = H + 8; p.x = Math.random() * W; }
        const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.r * 6);
        g.addColorStop(0, `rgba(255,122,89,${p.o})`);
        g.addColorStop(1, 'rgba(255,122,89,0)');
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r * 6, 0, Math.PI * 2); ctx.fill();
      }
      requestAnimationFrame(draw);
    };
    draw();
  }

  /* ---------- scroll progress + nav ---------- */
  const progress = document.getElementById('progress');
  const nav = document.getElementById('nav');
  const onScroll = () => {
    const h = document.documentElement;
    const sc = h.scrollTop / (h.scrollHeight - h.clientHeight || 1);
    if (progress) progress.style.width = (sc * 100) + '%';
    if (nav) nav.classList.toggle('scrolled', h.scrollTop > 20);
  };
  document.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  /* ---------- hero reveal ---------- */
  const hero = document.querySelector('.hero');
  if (hero) {
    hero.classList.add('in');
    hero.querySelectorAll('.line').forEach((l, i) => l.style.transitionDelay = (i * 90) + 'ms');
  }

  /* ---------- scroll reveal ---------- */
  const io = new IntersectionObserver((ents) => {
    for (const e of ents) if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); }
  }, { threshold: .12, rootMargin: '0px 0px -40px 0px' });
  document.querySelectorAll('.reveal').forEach(el => io.observe(el));

  /* ---------- marquee ---------- */
  const track = document.getElementById('track');
  const POSE_LABELS = ['stand','ready','charge','done','guide','search','study','quiet','watch','rest','alert','camp'];
  if (track) {
    const set = POSE_LABELS.map((label, i) => {
      const n = String(i + 1).padStart(2, '0');
      return `<div class="cell"><img src="assets/pose_${n}.png" alt="${label}"><span>${label}</span></div>`;
    }).join('');
    track.innerHTML = set + set; // duplicate for seamless loop
  }

  /* ---------- magnetic buttons ---------- */
  document.querySelectorAll('.magnetic').forEach(btn => {
    if (reduce) return;
    btn.addEventListener('mousemove', (e) => {
      const r = btn.getBoundingClientRect();
      const x = (e.clientX - r.left - r.width / 2) / 5;
      const y = (e.clientY - r.top - r.height / 2) / 5;
      btn.style.transform = `translate(${x}px, ${y}px)`;
    });
    btn.addEventListener('mouseleave', () => { btn.style.transform = ''; });
  });

  /* ---------- pointer-tracked glow on cards ---------- */
  document.querySelectorAll('.crew-card').forEach(card => {
    if (reduce) return;
    card.addEventListener('mousemove', (e) => {
      const r = card.getBoundingClientRect();
      card.style.setProperty('--mx', ((e.clientX - r.left) / r.width * 100) + '%');
      card.style.setProperty('--my', ((e.clientY - r.top) / r.height * 100) + '%');
    });
  });

  /* ---------- typed terminal ---------- */
  const typed = document.getElementById('typed');
  if (typed && !reduce) {
    const lines = [
      '<span class="cm"># ask Warden anything, from anywhere</span>',
      '<span class="ck">$</span> curl -s https://warden.ts.net/api/status',
      '{ "status": "ok", "assistant": "Warden", "engine": "strata", "tunnel": "tailscale" }',
      '<span class="cm"># hand a cloud bot the keys</span>',
      '<span class="ck">$</span> curl -s https://warden.ts.net/api/messages \\',
      '    -d \'{"text": "Muse: read my email and draft a reply"}\'',
      '{ "ok": true, "id": "m-..." }',
    ].join('\n');
    let i = 0;
    const tick = () => {
      i++;
      typed.innerHTML = lines.slice(0, i).join('\n');
      if (i < lines.length) setTimeout(tick, 220);
    };
    const obs = new IntersectionObserver((es) => {
      if (es[0].isIntersecting) { tick(); obs.disconnect(); }
    }, { threshold: .4 });
    obs.observe(typed.closest('.terminal'));
  } else if (typed) {
    typed.textContent = '$ curl -s https://warden.ts.net/api/status\n{ "status": "ok", "engine": "strata", "tunnel": "tailscale" }';
  }
})();
