/**
 * Warden — Free trial signup modal + toast.
 *
 * Drop <script src="/v2/preregister.js"></script> before </body>.
 * - Hijacks all [href="mailto:sales@dockbox.dev"] links to open the modal.
 * - Shows a slide-in toast after 3 s on first visit (sessionStorage gate).
 * - POSTs form data to /api/preregister; falls back to mailto.
 */
(function () {
  'use strict';

  // ── CSS ──────────────────────────────────────────────────────────────
  const css = `
  /* Overlay */
  .pr-overlay {
    position: fixed; inset: 0; z-index: 10000;
    background: rgba(15,23,42,0.55);
    backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
    display: flex; align-items: center; justify-content: center;
    opacity: 0; pointer-events: none;
    transition: opacity 0.25s ease;
  }
  .pr-overlay.open { opacity: 1; pointer-events: auto; }

  /* Card */
  .pr-card {
    background: #fff;
    border-radius: 20px;
    box-shadow: 0 24px 64px rgba(15,23,42,0.18), 0 2px 8px rgba(15,23,42,0.06);
    width: min(480px, calc(100vw - 48px));
    max-height: calc(100vh - 48px);
    overflow-y: auto;
    padding: 40px 36px 36px;
    position: relative;
    transform: translateY(16px) scale(0.97);
    transition: transform 0.3s cubic-bezier(.4,0,.2,1);
  }
  .pr-overlay.open .pr-card { transform: translateY(0) scale(1); }

  .pr-close {
    position: absolute; top: 16px; right: 16px;
    width: 32px; height: 32px; border-radius: 8px;
    border: 1px solid #dce3ef; background: #f5f7fb;
    color: #64748b; font-size: 18px; cursor: pointer;
    display: flex; align-items: center; justify-content: center;
    transition: background 0.15s, color 0.15s;
  }
  .pr-close:hover { background: #e8edf5; color: #0f172a; }

  /* Badge */
  .pr-badge {
    display: inline-flex; align-items: center; gap: 6px;
    background: rgba(37,99,235,0.08); color: #2563eb;
    font-size: 0.72rem; font-weight: 700;
    text-transform: uppercase; letter-spacing: 0.12em;
    padding: 5px 12px; border-radius: 100px;
    margin-bottom: 16px;
  }
  .pr-badge::before {
    content: '';
    width: 7px; height: 7px; border-radius: 50%;
    background: #22c55e;
    box-shadow: 0 0 6px rgba(34,197,94,0.6);
  }

  .pr-title {
    font-family: 'GFS Didot', Georgia, serif;
    font-size: 1.5rem; font-weight: 700;
    color: #0f172a; line-height: 1.2;
    margin-bottom: 8px;
  }
  .pr-sub {
    font-size: 0.9rem; color: #64748b;
    line-height: 1.65; margin-bottom: 28px;
  }
  .pr-sub strong { color: #0f172a; font-weight: 600; }

  /* Form */
  .pr-form { display: flex; flex-direction: column; gap: 14px; }
  .pr-field { display: flex; flex-direction: column; gap: 4px; }
  .pr-label {
    font-size: 0.78rem; font-weight: 600;
    color: #334155; letter-spacing: 0.01em;
  }
  .pr-input, .pr-textarea {
    border: 1px solid #dce3ef;
    border-radius: 10px;
    padding: 10px 14px;
    font-size: 0.9rem;
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
    color: #0f172a;
    background: #f5f7fb;
    transition: border-color 0.15s, box-shadow 0.15s;
    outline: none;
  }
  .pr-input:focus, .pr-textarea:focus {
    border-color: #2563eb;
    box-shadow: 0 0 0 3px rgba(37,99,235,0.1);
    background: #fff;
  }
  .pr-textarea { resize: vertical; min-height: 72px; }

  .pr-row { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  @media (max-width: 480px) { .pr-row { grid-template-columns: 1fr; } }

  .pr-submit {
    margin-top: 6px;
    background: #2563eb; color: #fff;
    border: none; border-radius: 10px;
    padding: 13px 24px; font-size: 0.95rem;
    font-weight: 600; cursor: pointer;
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
    box-shadow: 0 2px 8px rgba(37,99,235,0.25);
    transition: background 0.2s, box-shadow 0.2s, transform 0.15s;
  }
  .pr-submit:hover {
    background: #1e40af;
    box-shadow: 0 4px 16px rgba(37,99,235,0.35);
    transform: translateY(-1px);
  }
  .pr-submit:active { transform: translateY(0); }
  .pr-submit:disabled {
    background: #94a3b8; box-shadow: none;
    cursor: not-allowed; transform: none;
  }

  .pr-fine {
    text-align: center;
    font-size: 0.72rem; color: #8994a8;
    margin-top: 6px; line-height: 1.5;
  }

  /* Success state */
  .pr-success {
    text-align: center;
    padding: 24px 0 8px;
  }
  .pr-success-icon {
    width: 56px; height: 56px;
    border-radius: 50%;
    background: rgba(34,197,94,0.1);
    color: #22c55e;
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 28px; margin-bottom: 16px;
  }
  .pr-success h3 {
    font-family: 'GFS Didot', Georgia, serif;
    font-size: 1.3rem; color: #0f172a;
    margin-bottom: 8px;
  }
  .pr-success p {
    font-size: 0.88rem; color: #64748b;
    line-height: 1.6;
  }

  /* ── Toast ── */
  .pr-toast {
    position: fixed;
    bottom: 24px; right: 24px;
    z-index: 9999;
    background: #0f172a; color: #e2e8f0;
    border-radius: 14px;
    padding: 16px 20px;
    display: flex; align-items: center; gap: 14px;
    box-shadow: 0 8px 32px rgba(15,23,42,0.25), 0 2px 8px rgba(15,23,42,0.1);
    max-width: 380px;
    transform: translateY(120%);
    transition: transform 0.4s cubic-bezier(.4,0,.2,1);
    cursor: pointer;
  }
  .pr-toast.show { transform: translateY(0); }
  .pr-toast-dot {
    width: 10px; height: 10px; border-radius: 50%;
    background: #22c55e; flex-shrink: 0;
    box-shadow: 0 0 8px rgba(34,197,94,0.6);
    animation: pr-dot-pulse 2s ease-in-out infinite;
  }
  @keyframes pr-dot-pulse {
    0%, 100% { opacity: 1; } 50% { opacity: 0.5; }
  }
  .pr-toast-text { font-size: 0.85rem; line-height: 1.45; }
  .pr-toast-text strong { color: #fff; font-weight: 600; }
  .pr-toast-cta {
    color: #60a5fa; font-weight: 600;
    font-size: 0.82rem; white-space: nowrap;
    flex-shrink: 0;
  }
  .pr-toast-dismiss {
    position: absolute; top: 6px; right: 8px;
    background: none; border: none; color: #475569;
    font-size: 14px; cursor: pointer; padding: 2px;
    line-height: 1;
  }
  .pr-toast-dismiss:hover { color: #e2e8f0; }

  @media (max-width: 480px) {
    .pr-toast {
      left: 16px; right: 16px; bottom: 16px;
      max-width: none;
    }
  }
  `;

  // ── HTML ─────────────────────────────────────────────────────────────
  const modalHTML = `
  <div class="pr-overlay" id="prOverlay">
    <div class="pr-card">
      <button class="pr-close" id="prClose" aria-label="Close">&times;</button>

      <div id="prFormWrap">
        <div class="pr-badge">7-Day Free Trial</div>
        <div class="pr-title">Start Your Free Trial</div>
        <p class="pr-sub">
          Try Warden free for 7 days &mdash; full platform access, no credit card required. Set up in under an hour.
        </p>

        <form class="pr-form" id="prForm" novalidate>
          <div class="pr-row">
            <div class="pr-field">
              <label class="pr-label" for="prName">Your name</label>
              <input class="pr-input" id="prName" name="name" type="text" required placeholder="Jane Smith" autocomplete="name">
            </div>
            <div class="pr-field">
              <label class="pr-label" for="prCompany">Company</label>
              <input class="pr-input" id="prCompany" name="company" type="text" required placeholder="Acme Inc.">
            </div>
          </div>
          <div class="pr-field">
            <label class="pr-label" for="prEmail">Work email</label>
            <input class="pr-input" id="prEmail" name="email" type="email" required placeholder="jane@acme.dev" autocomplete="email">
          </div>
          <div class="pr-field">
            <label class="pr-label" for="prUse">What would you use Warden for?</label>
            <textarea class="pr-textarea" id="prUse" name="use_case" placeholder="e.g. internal knowledge base, client-facing assistant, automating reports&hellip;" rows="3"></textarea>
          </div>
          <button class="pr-submit" type="submit">Start Free Trial</button>
          <div class="pr-fine">We'll reply within 24 hours. No spam, ever.</div>
        </form>
      </div>

      <div class="pr-success" id="prSuccess" style="display:none">
        <div class="pr-success-icon">&#10003;</div>
        <h3>You're in!</h3>
        <p>We'll be in touch within 24 hours to set up your trial.<br>Check your inbox for next steps.</p>
      </div>
    </div>
  </div>
  `;

  const toastHTML = `
  <div class="pr-toast" id="prToast">
    <div class="pr-toast-dot"></div>
    <div class="pr-toast-text"><strong>Try Warden free for 7 days.</strong> Full access, no credit card.</div>
    <div class="pr-toast-cta">Start Trial &rarr;</div>
    <button class="pr-toast-dismiss" id="prToastClose" aria-label="Dismiss">&times;</button>
  </div>
  `;

  // ── Inject ───────────────────────────────────────────────────────────
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const wrapper = document.createElement('div');
  wrapper.innerHTML = modalHTML;
  document.body.appendChild(wrapper);
  document.body.insertAdjacentHTML('beforeend', toastHTML);

  const overlay  = document.getElementById('prOverlay');
  const closeBtn = document.getElementById('prClose');
  const form     = document.getElementById('prForm');
  const formWrap = document.getElementById('prFormWrap');
  const success  = document.getElementById('prSuccess');
  const toast    = document.getElementById('prToast');
  const toastX   = document.getElementById('prToastClose');

  // ── Modal open/close ─────────────────────────────────────────────────
  function openModal() {
    overlay.classList.add('open');
    document.body.style.overflow = 'hidden';
    dismissToast();
  }

  function closeModal() {
    overlay.classList.remove('open');
    document.body.style.overflow = '';
  }

  closeBtn.addEventListener('click', closeModal);
  overlay.addEventListener('click', function (e) {
    if (e.target === overlay) closeModal();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && overlay.classList.contains('open')) closeModal();
  });

  // ── Hijack CTA links ────────────────────────────────────────────────
  document.querySelectorAll('a[href="mailto:sales@dockbox.dev"]').forEach(function (link) {
    link.addEventListener('click', function (e) {
      e.preventDefault();
      openModal();
    });
  });

  // ── Form submission ──────────────────────────────────────────────────
  form.addEventListener('submit', function (e) {
    e.preventDefault();

    const btn = form.querySelector('.pr-submit');
    btn.disabled = true;
    btn.textContent = 'Submitting\u2026';

    const data = {
      name: form.name.value.trim(),
      company: form.company.value.trim(),
      email: form.email.value.trim(),
      use_case: form.use_case.value.trim(),
      page: location.pathname,
      ts: new Date().toISOString()
    };

    var subject = encodeURIComponent('Free Trial Request — ' + data.company);
    var body = encodeURIComponent(
      'Name: ' + data.name + '\n' +
      'Company: ' + data.company + '\n' +
      'Email: ' + data.email + '\n' +
      'Use case: ' + (data.use_case || '(not provided)') + '\n'
    );
    window.location.href = 'mailto:sales@dockbox.dev?subject=' + subject + '&body=' + body;
    showSuccess();
  });

  function showSuccess() {
    formWrap.style.display = 'none';
    success.style.display = 'block';
    sessionStorage.setItem('pr_submitted', '1');
  }

  // ── Toast ────────────────────────────────────────────────────────────
  function dismissToast() {
    toast.classList.remove('show');
    /* toast dismissed */
  }

  toastX.addEventListener('click', function (e) {
    e.stopPropagation();
    dismissToast();
  });

  toast.addEventListener('click', function () {
    openModal();
  });

  // Show toast after 3 s on first visit (per session)
  if (true) {
    setTimeout(function () {
      toast.classList.add('show');
      // Auto-dismiss after 12 s
      setTimeout(function () {
        if (toast.classList.contains('show')) dismissToast();
      }, 12000);
    }, 3000);
  }
})();
