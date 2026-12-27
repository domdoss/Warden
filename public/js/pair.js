// Phone pairing — dashboard shows a QR and the key in text; the phone scans the
// QR or types the code. When no key is available, it shows a link to the
// Tailscale API-key page and a paste box instead of a bare failure.
// Every [data-pair-card] on the page is hydrated.
(function () {
  'use strict';

  function code(d) {
    return 'warden://pair?v=1&host=' + encodeURIComponent(d.host || '') +
           '&key=' + encodeURIComponent(d.key || '');
  }

  function apply(card, d) {
    var q = function (s) { return card.querySelector(s); };
    var host = q('.pair-host');
    if (host) host.textContent = d.host || '';
    var qr = q('.pair-qr');
    var empty = q('.pair-qr-empty');
    var status = q('.pair-status');
    var keyText = q('.pair-key-text');
    var setup = q('.pair-setup');
    var revoke = q('.pair-revoke');
    if (setup) setup.style.display = d.key ? 'none' : 'block';
    if (revoke) revoke.style.display = d.key ? 'inline-block' : 'none';
    if (d.qr) {
      if (qr) { qr.src = d.qr; qr.style.display = 'block'; }
      if (empty) empty.style.display = 'none';
    } else {
      if (qr) qr.style.display = 'none';
      if (empty) { empty.style.display = 'flex'; empty.textContent = 'Add a Tailscale key'; }
    }
    if (keyText) keyText.textContent = d.key || '';
    if (status) {
      if (d.paired) status.textContent = 'Phone paired ✓';
      else if (d.key) status.textContent = 'Ready — scan with the phone';
      else if (d.error && d.error !== 'TAILSCALE_API_KEY not set') status.textContent = d.error;
      else status.textContent = 'Paste a Tailscale auth key or API token to generate the QR.';
    }
  }

  function refreshAll() {
    fetch('/api/pair', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        document.querySelectorAll('[data-pair-card]').forEach(function (c) { apply(c, d); });
      })
      .catch(function () {});
  }

  function saveApiKey(card) {
    var input = card && card.querySelector('.pair-apikey');
    if (!input) return;
    var btn = card.querySelector('.pair-apikey-save');
    if (btn) btn.disabled = true;
    fetch('/api/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tailscaleApiKey: input.value.trim() }),
    }).then(function (r) { return r.json(); })
      .then(function () { input.value = ''; refreshAll(); })
      .catch(function () {})
      .finally(function () { if (btn) btn.disabled = false; });
  }

  document.addEventListener('click', function (e) {
    var btn = e.target.closest('.pair-apikey-save');
    if (!btn) return;
    saveApiKey(btn.closest('[data-pair-card]'));
  });

  document.addEventListener('click', function (e) {
    var btn = e.target.closest('.pair-revoke');
    if (!btn) return;
    if (!confirm('Revoke the current pairing key? You will need to enter a new one.')) return;
    fetch('/api/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revoke: true }),
    }).then(function (r) { return r.json(); }).then(refreshAll).catch(function () {});
  });

  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    var input = e.target.closest('.pair-apikey');
    if (!input) return;
    saveApiKey(input.closest('[data-pair-card]'));
  });

  window.wardenPairRefresh = refreshAll;
  refreshAll();
  setInterval(refreshAll, 8000);
})();
