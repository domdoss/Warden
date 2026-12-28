/* Warden Work tab: lazily embeds /business.html in an iframe, themed to the
 * dashboard's current light/dark theme. Viewing the tab does not touch plan
 * mode — the Work surface itself only turns plan mode on when a message is
 * sent there. */
(() => {
  'use strict';

  const FRAME_SRC = 'business.html?embed=1&v=2';

  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  }

  function frame() {
    return document.getElementById('workFrame');
  }

  function loadFrame() {
    const f = frame();
    if (!f || f.dataset.loaded) return;
    f.dataset.loaded = '1';
    f.src = FRAME_SRC + '&theme=' + encodeURIComponent(currentTheme());
  }

  function postTheme() {
    const f = frame();
    if (!f || !f.dataset.loaded || !f.contentWindow || location.protocol === 'file:') return;
    try {
      f.contentWindow.postMessage({ type: 'warden-theme', theme: currentTheme() }, location.origin);
    } catch { /* frame not ready yet; its load handler will re-post */ }
  }

  function init() {
    const view = document.getElementById('view-work');
    const btn = document.querySelector('.rail-btn[data-view="work"]');

    if (btn) btn.addEventListener('click', loadFrame);

    if (view) {
      if (view.classList.contains('active')) loadFrame();
      try {
        new MutationObserver(() => {
          if (view.classList.contains('active')) loadFrame();
        }).observe(view, { attributes: true, attributeFilter: ['class'] });
      } catch { /* MutationObserver unavailable */ }
    }

    const f = frame();
    if (f) f.addEventListener('load', postTheme);

    try {
      new MutationObserver(postTheme).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      });
    } catch { /* ignore */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
