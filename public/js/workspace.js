/* Presentation and navigation only. app.js owns Warden sessions and API calls. */
(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const all = selector => Array.from(document.querySelectorAll(selector));
  const app = byId('app'), rail = byId('navigation');
  const narrow = matchMedia('(max-width:980px)');
  const navToggle = byId('railToggle'), more = byId('btnNavMore');
  const finder = byId('finder'), query = byId('query'), results = byId('results');
  const theme = byId('btnTheme');
  const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
  const write = (key,value) => { try { localStorage.setItem(key,value); } catch {} };
  const observe = (target,opts,fn) => new MutationObserver(fn).observe(target,opts);
  const isMenuOpen = () => app.classList.contains('show-nav');

  function showRail(open) {
    const overlay = narrow.matches && open;
    app.classList.toggle('show-nav',overlay);
    app.classList.toggle('folded',!narrow.matches && !open);
    navToggle.setAttribute('aria-expanded',String(open));
    more.setAttribute('aria-expanded',String(overlay));
    rail.inert = !open;
    document.querySelector('.main').inert = overlay;
    document.querySelector('.mobile-bar').inert = overlay;
    if(overlay) byId('closeRail').focus();
  }
  function closeOverlay() {
    if (!isMenuOpen()) return;
    showRail(false);
    navToggle.focus({preventScroll:true});
  }
  function layout() {showRail(!narrow.matches && read('warden-folded')!=='1')}
  narrow.addEventListener('change',layout);
  layout();
  navToggle.onclick = () => {
    const open = navToggle.getAttribute('aria-expanded')!=='true';
    if(!narrow.matches) write('warden-folded',open?'0':'1');
    showRail(open);
  };
  more.onclick = () => showRail(true);
  byId('closeRail').onclick = byId('navSheet').onclick = closeOverlay;
  rail.addEventListener('click',e=>{
    if(e.target.closest('.rail-btn,#btnSettings,#btnSwitchUser')) closeOverlay();
  },true);

  // Keep one toolbox section open, and bring its contents into view on short displays.
  all('.nav-set').forEach(group=>group.addEventListener('toggle',()=>{
    if(!group.open) return;
    all('.nav-set[open]').forEach(other=>{if(other!==group) other.open=false});
    if(!rail.inert) group.scrollIntoView({block:'nearest'});
  }));
  function showView(name) {
    const item = all('.rail-btn[data-view]').find(btn => btn.dataset.view===name);
    const parent = item?.closest('.nav-set');
    all('.nav-set').forEach(set=>set.open=set===parent);
    if(item) {
      byId('viewName').textContent=item.textContent.trim();
      byId('locationGroup').textContent=name==='chat'?'':parent?.querySelector('summary span').textContent || 'Workspace';
      if(!rail.inert) item.scrollIntoView({block:'nearest'});
    }
    all('.rail-btn[data-view],.mobile-bar [data-go]').forEach(b=>{
      if((b.dataset.view||b.dataset.go)===name) b.setAttribute('aria-current','page');
      else b.removeAttribute('aria-current');
    });
    more.classList.toggle('selected',!document.querySelector('.mobile-bar [aria-current]'));
    all('.popup[open]').forEach(el=>el.open=false);
  }
  document.addEventListener('warden:view',e=>showView(e.detail));
  showView('chat');
  all('[data-go]').forEach(btn=>btn.onclick=()=>window.__localSwitchView(btn.dataset.go));
  byId('btnVoice').onclick=()=>window.__localSwitchView('talk');
  byId('pollNow').onclick=()=>window.Warden.pollStatus();
  byId('btnSettingsMobile').onclick=()=>byId('btnSettings').click();
  document.addEventListener('click',e=>{
    all('.popup[open]').forEach(el=>{
      if(!el.querySelector('summary').contains(e.target)) el.open=false;
    });
  });
  function syncTheme(){
    const light=document.documentElement.dataset.theme==='light';
    const label=light?'Switch to dark mode':'Switch to light mode';
    theme.title=label;
    theme.setAttribute('aria-label',label);
    document.querySelector('[name="theme-color"]').content=light?'#f8fafd':'#09090b';
  }
  observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']},syncTheme);
  syncTheme();
  function syncSender(){
    const name=byId('switchUserLabel').textContent.trim();
    if(name==='the user') byId('switchUserLabel').textContent='User';
    byId('senderIcon').textContent=name==='the user'?'U':name.split(/\s+/).slice(0,2).map(w=>w[0]).join('').toUpperCase();
    byId('btnSwitchUser').setAttribute('aria-label','Switch user, currently '+name);
  }
  observe(byId('switchUserLabel'),{childList:true},syncSender);
  syncSender();
  observe(byId('statusDot'),{attributes:true,attributeFilter:['class']},()=>{
    const dot=byId('statusDot');
    byId('connection').textContent=dot.classList.contains('dead')?'Disconnected':dot.classList.contains('busy')?'Working':'Connected';
    const jobs=byId('statTasks');
    jobs.nextSibling.nodeValue=jobs.textContent==='1'?' job':' jobs';
  });

  // A suggestion becomes an editable draft. Never dispatch a request on selection.
  all('[data-draft]').forEach(btn=>btn.onclick=()=>{
    const input=byId('chatInput');
    input.value+=(input.value.trim()?'\n':'')+btn.dataset.draft;
    input.dispatchEvent(new Event('input',{bubbles:true}));
    input.focus();
    input.setSelectionRange(input.value.length,input.value.length);
  });
  byId('actionsSearch').oninput=e=>window.UserDash.renderActions(e.target.value);

  // The search index is built from the real navigation, including dashboard extensions.
  let items=[],selected=0;
  const labels={btnSettings:'Settings',btnTheme:'Toggle light / dark mode',btnHelp:'Help',btnSwitchUser:'Switch user',btnNewThought:'New thought'};
  const aliases={marm:'memory',skills:'mcp',tasks:'scheduled tasks',imagegen:'image generation',talk:'voice microphone',actions:'quick prompts',apikeys:'tokens usage',social:'network'};
  function highlight(i) {
    if(!items.length) return;
    selected=(i+items.length)%items.length;
    [...results.children].forEach((row,n)=>row.setAttribute('aria-selected',String(selected===n)));
    const row=results.children[selected];
    query.setAttribute('aria-activedescendant',row.id);
    row.scrollIntoView({block:'nearest'});
  }
  function choose(i){
    if(!items[i]) return;
    const item=items[i];
    finder.close();
    closeOverlay();
    if(item.id==='btnNewThought') window.__localSwitchView('chat');
    item.click();
  }
  function search(){
    const keys=query.value.trim().toLowerCase().split(/\s+/);
    results.replaceChildren();
    query.removeAttribute('aria-activedescendant');
    items=[];
    all('.rail-nav .rail-btn,#btnSettings,#btnHelp,#btnTheme,#btnNewThought,#btnSwitchUser').forEach(btn=>{
      const label=labels[btn.id] || btn.textContent.trim();
      const group=btn.closest('.nav-set')?.querySelector('summary span').textContent || (btn.dataset.view?'Workspace':'Controls');
      const terms=[label,group,btn.title,btn.dataset.tip,aliases[btn.dataset.view]].join(' ').toLowerCase();
      if(!keys.every(k=>terms.includes(k))) return;
      const i=items.push(btn)-1;
      const row=document.createElement('div');
      row.id='choice-'+i;
      row.setAttribute('role','option');
      const icon=btn.querySelector('svg:not(.night)');
      if(icon) row.append(icon.cloneNode(true));
      row.append(document.createTextNode(label));
      const tag=document.createElement('span');
      tag.textContent=group;row.append(tag);
      row.onclick=()=>choose(i);
      row.onpointermove=()=>{ if(i!==selected) highlight(i); };
      results.append(row);
    });
    if(!items.length) results.innerHTML='<p>No matching tools</p>';
    else highlight(0);
  }
  function openSearch(){
    if(document.querySelector('.modal-overlay.open,.sheet-modal:not(.hidden),.drawer.open')) return;
    query.value=''; finder.showModal(); search();query.focus();
  }
  if(/Mac|iPhone|iPad/.test(navigator.platform)) document.querySelector('.find-tools kbd').textContent='⌘ K';
  byId('toolSearch').onclick=openSearch;
  byId('locationGroup').onclick=()=>{
    openSearch();
    query.value=byId('locationGroup').textContent;
    query.select();search();
  };
  // Idle artwork only. Nothing moves behind a conversation.
  const scene=document.querySelector('.citadel');
  const motion=matchMedia('(prefers-reduced-motion: reduce)');
  for (let i=0;i<14;i++){
    const spark=document.createElement('i');
    spark.style.cssText='left:'+(14+(i*37)%73)+'%;bottom:'+(21+(i*13)%28)+'%;animation-duration:'+(8+i%5)+'s;animation-delay:-'+(i*3.17%10)+'s';
    scene.append(spark);
  }
  function clearLight(){scene.style.removeProperty('--beam')}
  scene.addEventListener('pointermove',event=>{
    if(motion.matches || event.pointerType!=='mouse')return;
    const bounds=scene.getBoundingClientRect();
    scene.style.setProperty('--beam',((event.clientX-bounds.left)/bounds.width*100)+'%');
  });
  scene.addEventListener('pointerleave',clearLight);
  motion.addEventListener('change',clearLight);
  byId('closeFinder').onclick=()=>finder.close();
  query.oninput=search;
  finder.querySelector('form').onsubmit=e=>{e.preventDefault();choose(selected)};
  query.onkeydown=e=>{
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){
      e.preventDefault();highlight(selected+(e.key==='ArrowDown'?1:-1));
    }
  };
  finder.onclick=e=>{if(e.target===finder)finder.close()};
  document.addEventListener('keydown',e=>{
    if((e.ctrlKey||e.metaKey) && e.key.toLowerCase()==='k'){
      e.preventDefault();finder.open?finder.close():openSearch();return;
    }
    if(finder.open||e.key!=='Escape') return;
    const dialog=document.querySelector('.modal-overlay.open,.sheet-modal:not(.hidden)');
    if(dialog) dialog.querySelector('.modal-close')?.click();
    else if(byId('drawer').classList.contains('open')) byId('btnDrawerClose').click();
    else if(isMenuOpen()) closeOverlay();
    else all('.popup[open]').forEach(el=>{el.open=false;el.querySelector('summary').focus()});
  });
  const drawer=byId('drawer');
  drawer.inert=true;
  observe(drawer,{attributes:true,attributeFilter:['class']},()=>{
    drawer.inert=!drawer.classList.contains('open');
    if(!drawer.inert) byId('btnDrawerClose').focus();
  });
})();
