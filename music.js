'use strict';
// Hedge Music - PWA frontend: queue yt-dlp URLs -> Supabase, play tracks, playlists
const SUPABASE_URL = 'https://mgwaehtmdecvptzzigwv.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1nd2FlaHRtZGVjdnB0enppZ3d2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODc3Nzk4NjEsImV4cCI6MjEwMzM1NTg2MX0.iXHwe9wQgC_fHvOqh9TFRcJu9ypJpRdXVvOaKweGreQ';

const sb = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const $ = id => document.getElementById(id);
const esc = s => String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;').replace(/`/g,'&#96;');
function isValidThumb(url){ try{ const u=new URL(url); return u.protocol==='https:'; }catch{ return false; } }
function toast(m, kind){
  const t=$('toast'); if(!t) return;
  t.textContent=m;
  t.classList.toggle('toast--err', kind==='error');
  t.classList.add('show'); t.style.display='block';
  clearTimeout(toast._t);
  toast._t=setTimeout(()=>{t.classList.remove('show','toast--err'); t.style.display='none';},2500);
}
toast.error = m => toast(m, 'error');
function vibrate(p=10){ try{ navigator.vibrate&&navigator.vibrate(p);}catch{} }

// --- State ---
let tracks = [];
let popularSort = false;      // 🔥 sort by plays (get_popular_tracks RPC)
let popularCache = null;      // Map trackId -> plays, fetched once per session
let queue = [];
let playlists = [];
let playlistTracks = [];
let activePlaylistId = null;
let filter = 'all';
let searchQ = '';
let queuePos = 0;
let curTrackId = null;
let isPlaying = false;
let repeat = false;
let pendingSheetTrackId = null;
const rowEls = new Map();     // track id -> its row element (rows are kept and patched, never rebuilt)
let synced = false;           // true once the server has confirmed what is on screen
const LIKES_KEY='hedge-likes';
function getLikes(){ try{ return new Set(JSON.parse(localStorage.getItem(LIKES_KEY)||'[]')); }catch{ return new Set(); } }
let likes=getLikes();
function isLiked(id){ return likes.has(id); }
function paintLike(btn, liked){
  btn.classList.toggle('liked', liked);
  btn.querySelector('use')?.setAttribute('href', liked ? '#i-heart-filled' : '#i-heart');
  btn.setAttribute('aria-label', liked ? 'Unlike' : 'Like');
}
function toggleLike(id){
  if(likes.has(id)) likes.delete(id); else likes.add(id);
  try{ localStorage.setItem(LIKES_KEY, JSON.stringify([...likes])); }catch{}
  vibrate(8);
  const liked = likes.has(id);
  // fast path: patch like buttons in place — no full list rebuild (keeps scroll + smooth)
  let patched = false;
  document.querySelectorAll(`[data-like="${CSS.escape(String(id))}"]`).forEach(btn=>{
    patched = true;
    paintLike(btn, liked);
  });
  // Likes tab needs a re-render (row appears/disappears); otherwise skip it
  const isLikesView = isMobile() && document.body.getAttribute('data-mobile-tab')==='likes';
  if(isLikesView || !patched) renderTracks();
  else patchPlayingRow();
  toast(liked ? 'Added to Likes' : 'Removed from Likes');
}

// --- Auth ---
let currentUser=null;
function getInitial(email){ return (email||'?').trim().charAt(0).toUpperCase(); }
function toggleProfileMenu(show){
  const m=$('profile-menu'), b=$('avatar-btn');
  if(!m||!b) return;
  const willShow = show ?? m.style.display==='none';
  m.style.display = willShow ? 'flex' : 'none';
  b.setAttribute('aria-expanded', willShow ? 'true' : 'false');
}
function renderAuth(){
  const area=$('auth-area');
  if(!area) return;
  if(currentUser){
    const initial=getInitial(currentUser.email);
    area.innerHTML=`<button id="avatar-btn" class="avatar-btn" aria-label="Profile menu" aria-expanded="false">${esc(initial)}</button><div id="profile-menu" class="profile-menu" style="display:none"><div class="profile-email" title="${esc(currentUser.email)}">${esc(currentUser.email)}</div><button id="open-settings" class="btn btn-ghost">Settings</button><button id="auth-logout" class="btn btn-ghost">Log out</button></div>`;
    $('avatar-btn')?.addEventListener('click', (e)=>{ e.stopPropagation(); toggleProfileMenu(); });
    $('open-settings')?.addEventListener('click', ()=>{ toggleProfileMenu(false); openSettings(); });
    $('auth-logout')?.addEventListener('click', async()=>{ toggleProfileMenu(false); await sb.auth.signOut(); });
  } else {
    area.innerHTML=`<button id="auth-open" class="btn btn-ghost" style="min-height:32px">Log in</button><button id="open-settings-guest" class="btn btn-ghost btn-icon-only" style="width:32px;height:32px" title="Settings" aria-label="Settings"><svg width="15" height="15"><use href="#i-gear"/></svg></button>`;
    $('auth-open')?.addEventListener('click', ()=> showAuth('login'));
    $('open-settings-guest')?.addEventListener('click', ()=> openSettings());
  }
}
function openSettings(){ const s=$('settings-sheet'), o=$('settings-overlay'); if(!s||!o) return; s.classList.add('open'); s.setAttribute('aria-hidden','false'); o.style.display='block'; document.body.style.overflow='hidden'; }
function closeSettings(){ const s=$('settings-sheet'), o=$('settings-overlay'); if(!s||!o) return; s.classList.remove('open'); s.setAttribute('aria-hidden','true'); o.style.display='none'; document.body.style.overflow=''; }
$('settings-close')?.addEventListener('click', closeSettings);
$('settings-overlay')?.addEventListener('click', closeSettings);
document.addEventListener('click', (e)=>{
  const area=$('auth-area'); const menu=$('profile-menu');
  if(!menu||menu.style.display==='none') return;
  if(area && !area.contains(e.target)) toggleProfileMenu(false);
});
document.addEventListener('keydown', (e)=>{ if(e.key==='Escape') toggleProfileMenu(false); });
function showAuth(mode){
  $('auth-title').textContent = mode==='signup' ? 'Sign up' : 'Log in';
  $('auth-error').textContent='';
  $('auth-dialog').style.display='grid';
  setTimeout(()=>$('auth-email').focus(), 80);
}
function hideAuth(){ $('auth-dialog').style.display='none'; $('auth-error').textContent=''; }
$('auth-close')?.addEventListener('click', hideAuth);
$('auth-dialog')?.addEventListener('click', e=>{ if(e.target.id==='auth-dialog') hideAuth(); });
$('auth-login')?.addEventListener('click', async()=>{
  const email=$('auth-email').value.trim(), pass=$('auth-pass').value;
  if(!email||!pass) return $('auth-error').textContent='Enter email & password';
  $('auth-error').textContent='…';
  const {error}=await sb.auth.signInWithPassword({email,password:pass});
  if(error) $('auth-error').textContent=error.message; else { hideAuth(); toast('Logged in'); }
});
$('auth-signup')?.addEventListener('click', async()=>{
  const email=$('auth-email').value.trim(), pass=$('auth-pass').value;
  if(!email||!pass) return $('auth-error').textContent='Enter email & password';
  if(pass.length<6) return $('auth-error').textContent='Password min 6 chars';
  $('auth-error').textContent='…';
  const {error}=await sb.auth.signUp({email,password:pass});
  if(error) $('auth-error').textContent=error.message; else { hideAuth(); toast('Account created — check email if confirmation required'); }
});
// --- Instant-boot snapshot: last library painted before network resolves ---
// Rendered synchronously when a session exists, then silently revalidated.
// (Logged-out / unapproved boots never hydrate — gate wipes state instead.)
const SNAP_KEY='hedge-snap-v1';
const SNAP_MAX=300; // whole library at free-tier size, so the app opens complete (also offline)
let firstRenderDone=false;
let _snapT=0;
function saveSnapshot(){
  clearTimeout(_snapT); // debounced: the last state always gets saved, and never in the middle of a render
  _snapT=setTimeout(()=>{
    if(!currentUser || !tracks.length) return;
    try{
      localStorage.setItem(SNAP_KEY, JSON.stringify({
        uid: currentUser.id, tracks: tracks.slice(0,SNAP_MAX), playlists, playlistTracks, ts: Date.now()
      }));
    }catch{}
  }, 1000);
}
function restoreSnapshot(){
  try{
    const s=JSON.parse(localStorage.getItem(SNAP_KEY)||'null');
    if(!s || !Array.isArray(s.tracks) || !s.tracks.length) return false;
    // never paint another user's cached library (shared device)
    if(!currentUser || s.uid !== currentUser.id) return false;
    tracks=s.tracks;
    if(Array.isArray(s.playlists)) playlists=s.playlists;
    if(Array.isArray(s.playlistTracks)) playlistTracks=s.playlistTracks;
    const tc=$('tracks-count'); if(tc) tc.textContent=tracks.length+' tracks';
    renderPlaylists(); renderTracks();
    return true;
  }catch{ return false; }
}
function clearSnapshot(){ try{ localStorage.removeItem(SNAP_KEY); }catch{} }
// --- Resume: now-playing (+position) across reloads. Tap to play (autoplay policy). ---
const RESUME_KEY='hedge-resume-v1';
const UI_KEY='hedge-ui-v1';
let _resumeT=0, _uiT=0;
function saveResume(force=false){
  if(!curTrackId || !audio || loadedId!==curTrackId) return; // between songs the position belongs to the old one
  const now=Date.now();
  if(!force && now-_resumeT<5000) return;
  _resumeT=now;
  try{
    localStorage.setItem(RESUME_KEY, JSON.stringify({
      id:curTrackId, pos:audio.currentTime||0,
      q:(window._playQueue||[]).map(t=>t.id).slice(0,1000), ts:now
    }));
  }catch{}
}
function persistUI(){
  const now=Date.now();
  if(now-_uiT<500) return;
  _uiT=now;
  try{
    const s=$('search');
    localStorage.setItem(UI_KEY, JSON.stringify({ y: window.scrollY||0, q: s ? s.value : '' }));
  }catch{}
}
async function restorePlaying(){
  if(curTrackId) return; // user already started something
  let r=null;
  try{ r=JSON.parse(localStorage.getItem(RESUME_KEY)||'null'); }catch{}
  if(!r?.id || !currentUser) return;
  const tr=tracks.find(t=>t.id===r.id);
  if(!tr?.storage_path) return;
  curTrackId=r.id;
  const map=new Map(tracks.map(t=>[t.id,t]));
  const q=Array.isArray(r.q) ? r.q.map(id=>map.get(id)).filter(Boolean) : [];
  window._playQueue=q.length?q:[tr];
  queuePos=Math.max(0, window._playQueue.findIndex(t=>t.id===r.id));
  isPlaying=false;
  updatePlayerUI(tr);
  patchPlayingRow();
  resumeAt={ id:r.id, at:Math.max(0, r.pos||0) };
  paintProgress(resumeAt.at, tr.duration_sec||0);
  const artist=$('player-artist');
  if(artist) artist.textContent=((tr.artist||tr.extractor||'')+' • tap to resume').trim();
  const url=await songUrl(tr.storage_path);
  if(url && curTrackId===r.id && !loadedId && !switching) setSource(r.id, url, resumeAt.at);
}
let uiRestored=false;
function restoreUIState(){
  if(uiRestored || !tracks.length) return; // once per start, not on every sign-in event
  uiRestored=true;
  let u=null;
  try{ u=JSON.parse(localStorage.getItem(UI_KEY)||'null'); }catch{}
  if(!u) return;
  try{
    const s=$('search');
    if(s && u.q){ s.value=u.q; searchQ=u.q; updateSearchClear(); renderTracks(); }
    if(u.y>0) requestAnimationFrame(()=> window.scrollTo({top:u.y, behavior:'instant'})); // html scrolls smoothly: without 'instant' the page visibly travels on every start
  }catch{}
}
// true / false = the server answered. null = could not ask (offline, timeout).
// Only a real "no" locks the app. The database rules (RLS) guard the songs either way,
// so one lost request must never wipe a list that is already on screen.
async function isApproved(){
  try{ const { data, error } = await sb.rpc('is_approved'); if(!error) return !!data; }catch{}
  return null;
}
// Nobody can add anything before an admin lets them in: say so instead of the database's own words.
const notYet=async()=>(await isApproved())===false ? 'Your account is pending review — you can add things once it is approved.' : '';
function showGate(title, text, withLogin=false){
  const el=$('tracks-list'); if(!el) return;
  ensureTrackDelegation();
  el.innerHTML=`<div class="empty"><div class="empty-art"><svg><use href="#i-music"/></svg></div><div><strong>${title}</strong></div><small>${text}</small>${withLogin ? '<button id="empty-login-btn" class="btn btn-main">Log in</button>' : ''}</div>`;
}
function lockLibrary(reason){
  queue=[]; playlists=[]; playlistTracks=[]; tracks=[]; synced=false; rowEls.clear(); clearSnapshot();
  const out = reason==='signed-out';
  if(out) loadQueue(); // resets the badge, the dot and the pending list
  const qc=$('queue-count'); if(qc) qc.textContent = out ? '— log in to queue' : 'awaiting approval';
  const pl=$('playlists-list'); if(pl) pl.innerHTML=`<small style="color:var(--text-tertiary)">${out ? 'Log in to see the shared library' : 'Awaiting approval'}</small>`;
  if(out) showGate('Members only', 'Log in to browse the shared library.', true);
  else showGate('Awaiting approval', 'Your account is pending review — you will see your library once approved.');
}
// The session this device saved last time — readable at once, without network.
const AUTH_KEY='sb-'+new URL(SUPABASE_URL).hostname.split('.')[0]+'-auth-token';
function storedUser(){ try{ return JSON.parse(localStorage.getItem(AUTH_KEY)||'null')?.user || null; }catch{ return null; } }

// Supabase reports SIGNED_IN again every time the app regains focus, and TOKEN_REFRESHED every hour.
// Only a different user may (re)start the library; anything else leaves the screen alone.
let sessionUid;       // undefined = not decided yet, null = signed out
let syncing=null;
function applySession(event, session){
  const user = session?.user || (event==='SIGNED_OUT' ? null : storedUser()); // offline with an expired token is still this user
  const uid = user?.id || null;
  currentUser = user;
  if(uid === sessionUid){ if(uid && !synced) syncLibrary(); return; }
  sessionUid = uid;
  synced = false;
  renderAuth();
  if(!uid){ lockLibrary('signed-out'); return; }
  if(restoreSnapshot()){ restoreUIState(); restorePlaying(); } // painted before any network request
  else if(!document.querySelector('#tracks-list .skeleton')) showSkeleton();
  syncLibrary();
}
// Everything is requested at once; the answers are merged into what is already on screen.
async function syncLibrary(){
  const uid = sessionUid;
  if(!uid || syncing===uid) return;
  syncing = uid;
  try{
    const [ok, loaded] = await Promise.all([isApproved(), loadTracks(true), loadPlaylists(), loadQueue()]);
    if(uid !== sessionUid) return;
    if(ok===false){ lockLibrary('pending'); toast('Awaiting admin approval'); return; }
    if(!loaded || (ok===null && !tracks.length)){ // retried on reconnect and on the next return to the app
      if(!tracks.length) showGate('Could not load tracks', 'Check your connection and try refreshing.');
      return;
    }
    synced = true;
    renderPlaylists(); renderTracks();
    restoreUIState(); restorePlaying();
    loadPopular(); // fire-and-forget: fills play badges on rows
    warmUrls(filteredTracks());
  } finally { if(syncing===uid) syncing=null; }
}
sb.auth.onAuthStateChange((event, session)=>{ setTimeout(()=> applySession(event, session), 0); });

// --- Helpers ---
function publicUrl(storagePath){
  if(!storagePath) return '';
  // fallback for legacy public bucket; private bucket uses signed URL via getSignedUrl
  return `${SUPABASE_URL}/storage/v1/object/public/tracks/${storagePath.split('/').map(encodeURIComponent).join('/')}`;
}
const urlCache = new Map();
async function getSignedUrl(storagePath, force=false){
  if(!storagePath) return '';
  if(!force){
    const hit = urlCache.get(storagePath);
    if(hit && Date.now()-hit.ts < 55*60*1000) return hit.url;
  }
  try{
    const { data, error } = await sb.storage.from('tracks').createSignedUrl(storagePath, 3600);
    if(!error && data?.signedUrl){ urlCache.set(storagePath,{url:data.signedUrl, ts:Date.now()}); return data.signedUrl; }
  }catch{}
  // fallback to publicUrl for legacy public bucket during migration
  return publicUrl(storagePath);
}
// Get links ahead of time, so a tap (or the next song) starts without waiting for the server.
async function warmUrls(list){
  const old = p => { const h=urlCache.get(p); return !h || Date.now()-h.ts > 50*60*1000; };
  const paths=[...new Set(list.map(t=>t?.storage_path).filter(p=>p && old(p) && !downloaded.has(dlKey(p))))].slice(0,100);
  if(!paths.length) return;
  const ts=Date.now();
  try{
    const { data } = await sb.storage.from('tracks').createSignedUrls(paths, 3600);
    (data||[]).forEach(d=>{ if(d.signedUrl && !d.error) urlCache.set(d.path, {url:d.signedUrl, ts}); });
  }catch{}
}
// Songs saved with the offline button (the service worker stores them) play straight from the device.
const TRACK_CACHE='tracks-v1';
let downloaded=new Set();
let downloadsReady=Promise.resolve();
function dlKey(path){ return `${SUPABASE_URL}/storage/v1/object/sign/tracks/${path.split('/').map(encodeURIComponent).join('/')}`; }
async function refreshDownloads(){
  try{ downloaded=new Set((await (await caches.open(TRACK_CACHE)).keys()).map(r=>r.url)); }catch{}
  syncCacheBtn();
}
function syncCacheBtn(){
  const p=curTrackId && tracks.find(t=>t.id===curTrackId)?.storage_path;
  $('cache-btn')?.classList.toggle('active', !!p && downloaded.has(dlKey(p)));
}
async function songUrl(path){
  await downloadsReady;
  if(downloaded.has(dlKey(path))){
    try{ const hit=await (await caches.open(TRACK_CACHE)).match(dlKey(path)); if(hit) return URL.createObjectURL(await hit.blob()); }catch{}
  }
  if(navigator.onLine===false) return '';
  return Promise.race([getSignedUrl(path), new Promise(r=>setTimeout(()=>r(''), 8000))]); // connected but no internet: give up after 8s instead of spinning
}
function fmtTime(s){ if(!isFinite(s) || s==null) return '--:--'; const m=Math.floor(s/60), sec=Math.floor(s%60); return m+':'+String(sec).padStart(2,'0'); }
function requireAuth(){
  if(currentUser) return true;
  showAuth('login');
  toast('Log in to browse the shared library');
  return false;
}
function isMobile(){ return window.innerWidth<=860; }
function canonicalUrl(u){
  try{
    const url=new URL(u);
    if(url.protocol!=='http:' && url.protocol!=='https:') return u;
    url.hash='';
    if(url.hostname==='youtu.be'){ url.hostname='www.youtube.com'; const id=url.pathname.replace('/',''); url.pathname='/watch'; url.searchParams.set('v', id); }
    if(url.hostname==='m.youtube.com' || url.hostname==='music.youtube.com') url.hostname='www.youtube.com';
    ['t','si','st','utm_source','utm_medium','utm_campaign','utm_term','utm_content',
     'list','index','ab_channel','feature','pp','rad','playnext','spfreload','vl',
     'emb_logo','enablejsapi','origin','widget_referrer'].forEach(p=>url.searchParams.delete(p));
    url.searchParams.sort();
    return url.toString();
  }catch{ return u; }
}
// --- Analytics (buffered, batched, fire-and-forget) ---
const eventQueue=[];
function logEvent(event, trackId, meta){
  try{
    const payload={ event, meta: meta||null };
    if(trackId) payload.track_id=trackId;
    if(currentUser?.id) payload.user_id=currentUser.id;
    if(currentUser?.email) { payload.meta = {...(payload.meta||{}), email: currentUser.email }; }
    eventQueue.push(payload);
    if(eventQueue.length>=20) flushEvents();
  }catch{}
}
function flushEvents(){
  if(!eventQueue.length) return;
  const batch=eventQueue.splice(0, eventQueue.length);
  try{ sb.from('track_events').insert(batch).then(()=>{},()=>{}); }catch{}
}
setInterval(flushEvents, 5000);
document.addEventListener('visibilitychange', ()=>{ if(document.visibilityState==='hidden') flushEvents(); });

// --- Mobile Tabs ---
const MOBILE_TABS=['library','playlists','likes'];
const tabScroll={}; // each tab keeps its own scroll position
function topRow(){ // the first song visible below the sticky header
  const line=document.querySelector('.list-head')?.getBoundingClientRect().bottom||0;
  for(const r of document.querySelectorAll('.track[data-id]')){ const b=r.getBoundingClientRect(); if(b.bottom>line+1) return { id:r.dataset.id, top:b.top }; }
  return null;
}
function setMobileTab(tab){
  const prev=document.body.getAttribute('data-mobile-tab');
  if(prev && prev!==tab) tabScroll[prev]={ y:window.scrollY, row:topRow() };
  document.body.setAttribute('data-mobile-tab', tab);
  document.querySelectorAll('.bottom-tabs .tab').forEach(b=>{
    const active=b.dataset.tab===tab;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', active?'true':'false');
  });
  try{ localStorage.setItem('hedge-tab', tab); }catch{}
  if(location.hash!=='#'+tab) history.replaceState(null,'','#'+tab);
  updateListHead();
  renderTracks();
  if(prev && prev!==tab){
    const s=tabScroll[tab], row=s?.row && rowEls.get(s.row.id);
    window.scrollTo({top:s?.y||0, behavior:'instant'});
    if(row?.isConnected) window.scrollBy({top:row.getBoundingClientRect().top - s.row.top, behavior:'instant'});
  }
}
function initTabs(){
  const tabs=document.querySelectorAll('.bottom-tabs .tab');
  tabs.forEach(b=> b.addEventListener('click', ()=>{
    vibrate(8);
    setMobileTab(b.dataset.tab);
  }));
  // default from hash / localStorage ('queue' legacy -> library)
  let initial = location.hash.replace('#','') || (localStorage.getItem('hedge-tab')||'library');
  if(!MOBILE_TABS.includes(initial)) initial='library';
  setMobileTab(initial);
  window.addEventListener('hashchange', ()=>{
    const h=location.hash.replace('#','');
    if(MOBILE_TABS.includes(h)) setMobileTab(h);
  });
}
initTabs();

// --- Collapsible ingest / Bottom Sheet (queue is always a sheet now, FAB opens it) ---
function setIngest(open){
  const panel=$('ingest-panel');
  const overlay=$('sheet-overlay');
  const willOpen = open ?? panel.classList.contains('collapsed');
  panel.classList.toggle('collapsed', !willOpen);
  panel.setAttribute('aria-hidden', willOpen ? 'false' : 'true');
  const btn=$('toggle-ingest');
  if(btn) { btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false'); btn.innerHTML = willOpen ? '<svg width="13" height="13"><use href="#i-x"/></svg><span>Close</span>' : '<svg width="13" height="13"><use href="#i-plus"/></svg><span>Queue</span>'; }
  if(overlay){
    overlay.style.display = willOpen && isMobile() ? 'block' : 'none';
  }
  if(willOpen) setTimeout(()=>$('yt-url')?.focus(), 180);
}
$('toggle-ingest')?.addEventListener('click', ()=> setIngest());
$('close-ingest')?.addEventListener('click', ()=> setIngest(false));
$('sheet-overlay')?.addEventListener('click', ()=> setIngest(false));
$('fab-queue')?.addEventListener('click', ()=>{ vibrate(10); setIngest(true); });
document.addEventListener('keydown', e=>{ if(e.key==='Escape'){ setIngest(false); closePlayerSheet(); closeTrackSheet(); closeSettings(); toggleProfileMenu(false); }});

// Paste helper
$('paste-btn')?.addEventListener('click', async()=>{
  try{
    const txt = await navigator.clipboard.readText();
    if(txt){ $('yt-url').value=txt.trim(); $('yt-url').focus(); toast('Pasted'); }
  }catch{ toast('Paste failed — long-press input'); $('yt-url').focus(); }
});

// Search clear
const searchInput=$('search');
const searchClear=$('search-clear');
function updateSearchClear(){ if(!searchClear||!searchInput) return; searchClear.style.display = searchInput.value ? 'block' : 'none'; }
searchClear?.addEventListener('click', ()=>{ searchInput.value=''; searchQ=''; renderTracks(); updateSearchClear(); searchInput.focus(); });

// Share target: ?url= or ?text=
(function handleShareTarget(){
  const p=new URLSearchParams(location.search);
  const shared = p.get('url') || p.get('text') || p.get('title');
  if(shared){
    const urlMatch = shared.match(/https?:\/\/\S+/);
    const url = urlMatch ? urlMatch[0] : shared;
    setTimeout(()=>{
      if($('yt-url')) $('yt-url').value=url;
      setIngest(true);
      // clean url without reload loop
      history.replaceState(null,'', location.pathname + location.hash);
    }, 300);
  }
  const action=p.get('action');
  if(action==='queue') setTimeout(()=> setIngest(true), 300);
})();

// --- PWA Install ---
let deferredPrompt=null;
const PWA_DISMISS_KEY='pwa-dismissed';
const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
function showPwaBanner(){
  if(isStandalone) return;
  if(localStorage.getItem(PWA_DISMISS_KEY)) return;
  const b=$('pwa-banner');
  if(b) b.style.display='flex';
}
function hidePwaBanner(persist=false){
  const b=$('pwa-banner'), ios=$('pwa-ios');
  if(b) b.style.display='none';
  if(ios) ios.style.display='none';
  const ib=$('install-btn'); if(ib) ib.style.display='none';
  if(persist) try{localStorage.setItem(PWA_DISMISS_KEY, Date.now());}catch{}
}
window.addEventListener('beforeinstallprompt', e=>{
  e.preventDefault();
  deferredPrompt=e;
  const ib=$('install-btn'); if(ib) ib.style.display='';
  showPwaBanner();
});
$('install-btn')?.addEventListener('click', async()=>{
  if(!deferredPrompt) return;
  deferredPrompt.prompt();
  const choice=await deferredPrompt.userChoice;
  if(choice.outcome==='accepted') hidePwaBanner(true);
  deferredPrompt=null;
});
$('pwa-install')?.addEventListener('click', async()=>{
  if(!deferredPrompt) { hidePwaBanner(true); toast('Use browser menu → Install app'); return; }
  deferredPrompt.prompt();
  const c=await deferredPrompt.userChoice;
  if(c.outcome==='accepted') toast('Installing…');
  hidePwaBanner(true);
  deferredPrompt=null;
});
$('pwa-dismiss')?.addEventListener('click', ()=> hidePwaBanner(false));
$('pwa-ios-dismiss')?.addEventListener('click', ()=> hidePwaBanner(false));
window.addEventListener('appinstalled', ()=> hidePwaBanner(true));
if(isIOS && !isStandalone){
  setTimeout(()=>{
    if(!localStorage.getItem(PWA_DISMISS_KEY) && !deferredPrompt){
      const ios=$('pwa-ios');
      if(ios) ios.style.display='flex';
    }
  }, 1500);
}
setTimeout(()=>{
  const isDismissed = localStorage.getItem(PWA_DISMISS_KEY);
  const urlParams = new URLSearchParams(location.search);
  const force = urlParams.has('install') || urlParams.has('pwa');
  if(force) { try{localStorage.removeItem(PWA_DISMISS_KEY);}catch{} const b=$('pwa-banner'); if(b) b.style.display='flex'; return; }
  if(isStandalone || isDismissed) return;
  if(deferredPrompt) { showPwaBanner(); return; }
  if(!sessionStorage.getItem('pwa-fallback-shown')){
    // wait until the list has painted — no banner pop-in over a blank screen
    let waits=0;
    const tick=()=>{
      if(!firstRenderDone && waits++ < 5){ setTimeout(tick, 1000); return; }
      if(sessionStorage.getItem('pwa-fallback-shown')) return;
      sessionStorage.setItem('pwa-fallback-shown','1');
      const b=$('pwa-banner');
      if(b){
        b.style.display='flex';
        const btn=$('pwa-install');
        if(btn && !deferredPrompt) { btn.textContent='How to install'; btn.onclick = () => { toast('On phone: browser menu → Add to Home Screen / Install app'); }; }
      }
    };
    setTimeout(tick, 1500);
  }
}, 0);

// --- Queue ingest ---
$('queue-btn')?.addEventListener('click', queueNow);
$('yt-url')?.addEventListener('keydown', e=>{ if(e.key==='Enter') queueNow(); });
async function queueNow(){
  const url = $('yt-url').value.trim();
  if(!url){ toast('Paste a URL'); return; }
  try { new URL(url); } catch{ toast('Invalid URL'); return; }
  if(!/^https?:\/\//i.test(url)){ toast('URL must start https://'); return; }
  if(!requireAuth()) return;
  $('queue-btn').disabled=true;
  $('queue-status').textContent='Queuing...'; $('queue-status').className='status';
  try{
    const canon = canonicalUrl(url);
    const payload={ original_url: url, canonical_url: canon };
    if(currentUser) payload.owner_id=currentUser.id;
    const { error } = await sb.from('ingest_queue').insert(payload);
    if(error){
      if(error.code==='23505'){ $('queue-status').textContent='Already queued (pending)'; $('queue-status').className='status ok'; toast('Already in queue'); await loadQueue(); return; }
      throw error;
    }
    $('yt-url').value='';
    $('queue-status').textContent='Queued as pending — run on laptop: node tools/ingest.js --watch';
    $('queue-status').className='status ok';
    toast('Queued');
    await loadQueue();
    logEvent('queue', null, { url: url.slice(0,120) });
  }catch(e){
    $('queue-status').textContent=e.message; $('queue-status').className='status err';
    if(e.message.includes('does not exist') || e.message.includes('relation')){
      $('queue-status').textContent += ' — Run supabase-setup.sql first.';
    }
    if(e.message.includes('row-level security') || e.message.includes('policy')) $('queue-status').textContent = await notYet() || e.message+' — Log in first';
  } finally { $('queue-btn').disabled=false; }
}

async function loadQueue(){
  if(!currentUser){ const qc=$('queue-count'); if(qc) qc.textContent='— log in to queue'; const badge=$('queue-badge'); if(badge) badge.style.display='none'; const dot=$('fab-queue-dot'); if(dot) dot.style.display='none'; const pl=$('pending-list'); if(pl) pl.innerHTML='<small style="color:var(--text-tertiary)">Log in to queue and see your pending uploads</small>'; return; }
  const { data, error } = await sb.from('ingest_queue').select('*').order('created_at', {ascending:false}).limit(50);
  if(error){ console.warn('queue load', error.message); return; }
  queue = data||[];
  const pending = queue.filter(q=>q.status==='pending');
  const qc=$('queue-count'); if(qc) qc.textContent = pending.length+' pending';
  const badge = $('queue-badge');
  if(badge){ if(pending.length){ badge.style.display=''; badge.textContent = pending.length+' queued'; } else badge.style.display='none'; }
  const dot=$('fab-queue-dot'); if(dot) dot.style.display = pending.length ? 'block' : 'none';
  const pl=$('pending-list');
  if(pl){
    pl.innerHTML = queue.slice(0,12).map(q=>{
      const cls = q.status==='pending' ? 'is-pending' : (q.status==='error' || q.status==='failed') ? 'is-error' : '';
      const label = esc(q.status || 'queued');
      return `<div class="pending-item"><span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(q.original_url.slice(0,54))}${q.error? `<br><small>${esc(q.error.slice(0,60))}</small>`:''}</span><span class="pending-status ${cls}">${label}</span></div>`;
    }).join('') || '<div class="empty" style="padding:16px"><small>No queued URLs</small></div>';
    if(queue.length>12) pl.innerHTML += `<small style="color:var(--text-tertiary);padding:8px 12px;display:block">+ ${queue.length-12} more</small>`;
  }
}

// --- Tracks ---
const TRACK_PAGE = 1000; // the whole library in one small request: likes, shuffle and playlists always see every song
let tracksPage = 0;
let tracksAllLoaded = false;
let tracksLoading = false;
let tracksEpoch = 0; // bumps on every loadTracks call; in-flight stale responses are discarded
const byNewest = (a,b)=> a.created_at<b.created_at ? 1 : a.created_at>b.created_at ? -1 : a.id<b.id ? 1 : -1;
function showSkeleton(){
  const el=$('tracks-list'); if(!el) return;
  el.innerHTML = Array(3).fill(0).map(()=> `<div class="track skeleton" style="pointer-events:none"><div style="width:52px;height:52px;border-radius:8px;background:var(--surface-hover)"></div><div style="flex:1;display:flex;flex-direction:column;gap:8px"><div style="height:12px;width:60%;background:var(--surface-hover);border-radius:6px"></div><div style="height:10px;width:40%;background:var(--surface-hover);border-radius:6px"></div></div></div>`).join('');
}
let sentinelIO=null;
function trackSentinel(){
  const list=$('tracks-list'); if(!list) return;
  let el=$('track-sentinel');
  if(!el){ el=document.createElement('div'); el.id='track-sentinel'; el.style.height='1px'; }
  if(list.lastChild!==el) list.appendChild(el);
  sentinelIO = sentinelIO || new IntersectionObserver(entries=>{
    if(entries.some(en=>en.isIntersecting) && !tracksAllLoaded && !tracksLoading && currentUser) loadTracks(false);
  });
  // re-arm: a sentinel that stays on screen would otherwise never report again and paging would stall
  sentinelIO.disconnect();
  if(!tracksAllLoaded) sentinelIO.observe(el);
}
// reset=true refreshes from the top, reset=false fetches the next page. Returns false if the server could not be reached.
async function loadTracks(reset=true){
  if(!currentUser) return false;
  if(!reset && (tracksLoading || tracksAllLoaded)) return true;
  const epoch = ++tracksEpoch;   // this call supersedes any in-flight response (reset beats stale page)
  tracksLoading=true;
  try{
    const start = reset ? 0 : tracksPage*TRACK_PAGE;
    const { data, error } = await sb.from('tracks')
      .select('id,original_url,extractor,extractor_id,title,artist,thumbnail_url,storage_path,duration_sec,file_size,created_at')
      .order('created_at', {ascending:false})
      .order('id', {ascending:false})         // stable tiebreaker — same row can't land on 2 pages
      .range(start, start+TRACK_PAGE-1);
    if(epoch !== tracksEpoch) return true;    // a newer load started — discard this stale response
    if(error){
      console.warn('tracks load', error.message);
      if(error.message.includes('does not exist')) showGate('Setup required', 'Run <code>supabase-setup.sql</code> in Supabase SQL Editor, then queue a URL.');
      return false;                           // songs already on screen stay there
    }
    const rows = data||[];
    const full = rows.length===TRACK_PAGE;
    const ids = new Set(rows.map(t=>t.id));
    if(reset){
      if(!rows.length && synced && await isApproved()===false){ lockLibrary('pending'); return true; } // access was withdrawn
      const last = rows[rows.length-1];
      const tail = full ? tracks.filter(t=>!ids.has(t.id) && t.created_at < last.created_at) : []; // later pages stay loaded
      tracks = [...rows, ...tail];
      tracksPage = tail.length ? Math.max(1, tracksPage) : 1;
    } else {
      tracks = [...tracks.filter(t=>!ids.has(t.id)), ...rows].sort(byNewest);
      tracksPage++;
    }
    tracksAllLoaded = !full;
    const tc=$('tracks-count'); if(tc) tc.textContent = tracks.length+' tracks';
    renderTracks();
    return true;
  } finally { if(epoch===tracksEpoch) tracksLoading=false; }
}

// Pagination guard: playlist may reference tracks beyond loaded pages — fetch missing by id
const _fetchedPlaylistIds = new Set();
async function ensurePlaylistTracksLoaded(ids){
  if(!ids?.length) return;
  const have = new Set(tracks.map(t=>t.id));
  const missing = ids.filter(id => !have.has(id) && !_fetchedPlaylistIds.has(id)).slice(0,100); // the re-render below asks for the next 100
  if(!missing.length) return;
  missing.forEach(id=>_fetchedPlaylistIds.add(id));
  try{
    const { data } = await sb.from('tracks')
      .select('id,original_url,extractor,extractor_id,title,artist,thumbnail_url,storage_path,duration_sec,file_size,created_at')
      .in('id', missing);
    if(data?.length){
      const known = new Set(tracks.map(t=>t.id));
      tracks = [...tracks, ...data.filter(t=>!known.has(t.id))].sort(byNewest); // keeps "All tracks" in order
      renderTracks();
    }
  }catch(e){ console.warn('playlist fetch', e.message); }
}

function filteredTracks(withSearch=true){
  let t = tracks;
  // mobile Likes tab: only liked songs
  if(isMobile() && document.body.getAttribute('data-mobile-tab')==='likes'){
    t = t.filter(x=>likes.has(x.id));
    if(!tracksAllLoaded) ensurePlaylistTracksLoaded([...likes]);
  }
  if(activePlaylistId){
    const ids = new Set(playlistTracks.filter(pt=>pt.playlist_id===activePlaylistId).map(pt=>pt.track_id));
    t = t.filter(x=>ids.has(x.id));
    const pos = Object.fromEntries(playlistTracks.filter(pt=>pt.playlist_id===activePlaylistId).map(pt=>[pt.track_id, pt.position]));
    t = [...t].sort((a,b)=>(pos[a.id]||0)-(pos[b.id]||0));
    ensurePlaylistTracksLoaded([...ids]); // pagination guard: fetch any tracks not yet paged in
  }
  if(filter!=='all') t = t.filter(x=>(x.extractor||'').toLowerCase()===filter);
  if(searchQ && withSearch) {
    const q=searchQ.toLowerCase();
    t = t.filter(x=> (x.title||'').toLowerCase().includes(q) || (x.artist||'').toLowerCase().includes(q) || (x.extractor||'').toLowerCase().includes(q));
  }
  // 🔥 popular sort: order by plays (falls back to newest when no plays)
  if(popularSort) t = [...t].sort((a,b)=>((popularCache?.get(b.id))||0)-((popularCache?.get(a.id))||0));
  // safety net: never emit duplicate rows regardless of merge path
  const seen = new Set();
  return t.filter(x=>{ if(seen.has(x.id)) return false; seen.add(x.id); return true; });
}

// --- Popular (plays from track_events via gated RPC) ---
async function loadPopular(){
  if(!currentUser) return;
  try{
    const { data, error } = await sb.rpc('get_popular_tracks', { p_limit: 500, p_offset: 0 });
    if(error){ console.warn('popular', error.message); return; }
    popularCache = new Map((data||[]).map(r=>[r.id, r.plays]));
    renderTracks();
  }catch(e){ console.warn('popular', e.message); }
}
$('sort-popular-btn')?.addEventListener('click', async()=>{
  vibrate(8);
  popularSort = !popularSort;
  const btn=$('sort-popular-btn');
  if(btn){ btn.classList.toggle('is-on', popularSort); btn.setAttribute('aria-pressed', popularSort ? 'true' : 'false'); }
  if(popularSort && !popularCache) await loadPopular();
  updateListHead(); renderTracks();
  toast(popularSort ? 'Sorted by plays' : 'Newest first');
});

// Deleting shows at once and the server follows; the list comes back if the server says no.
let plEdits=0, plSending=0;
async function plDelete(show, request){
  const was=[playlists, playlistTracks];
  plEdits++; plSending++; show(); renderPlaylists(); renderTracks();
  const { error } = await request;
  plSending--;
  if(error){ [playlists, playlistTracks]=was; renderPlaylists(); renderTracks(); }
  loadPlaylists();
  return error;
}
async function removeFromPlaylist(pid, tid){
  if(!pid || !tid) return;
  if(!requireAuth()) return;
  const error = await plDelete(()=>{ playlistTracks=playlistTracks.filter(pt=>pt.playlist_id!==pid || pt.track_id!==tid); },
    sb.from('playlist_tracks').delete().eq('playlist_id', pid).eq('track_id', tid));
  if(error){
    if(error.message.includes('policy') || error.message.includes('permission')) toast('Not allowed — not owner');
    else toast.error('Remove failed: '+error.message);
    return;
  }
  toast('Removed from playlist');
}
function clearAllFilters(){
  const s=$('search'); if(s) s.value='';
  searchQ=''; filter='all'; activePlaylistId=null;
  document.querySelectorAll('.chip').forEach(c=>{c.classList.remove('active'); c.setAttribute('aria-selected','false')});
  const all=document.querySelector('[data-filter=all]');
  if(all){all.classList.add('active'); all.setAttribute('aria-selected','true')}
  updateListHead(); renderPlaylists(); renderTracks(); updateSearchClear();
}
// List rows are ~50px wide: YouTube's small cover is plenty (the stored link is the full-size one).
function rowThumb(url){ return url.replace(/^(https:\/\/i\d?\.ytimg\.com\/vi(?:_webp)?\/[^/]+\/)(?:maxresdefault|sddefault|hqdefault|hq720)(\.\w+)(?:\?.*)?$/, '$1mqdefault$2'); }
function rowMeta(tr){
  const plays = popularCache?.get(tr.id) || 0;
  return [esc(tr.artist || tr.extractor || ''), plays ? `${plays} plays` : '', tr.duration_sec ? fmtTime(tr.duration_sec) : '--:--'].filter(Boolean).join('<span class="sep">·</span>');
}
function makeRow(tr){
  const t=document.createElement('template');
  const art = (tr.thumbnail_url && isValidThumb(tr.thumbnail_url)) ? `<img src="${esc(rowThumb(tr.thumbnail_url))}" data-full="${esc(tr.thumbnail_url)}" loading="lazy" decoding="async" width="52" height="52" alt="">` : `<div class="t-ph"><svg><use href="#i-music"/></svg></div>`;
  t.innerHTML=`<div class="track" data-id="${esc(tr.id)}">
      ${art}
      <div style="min-width:0;flex:1">
        <div style="display:flex;align-items:center;gap:6px;min-width:0"><div class="t-title" style="flex:1">${esc(tr.title)}</div><div class="t-eq" aria-hidden="true"><span></span><span></span><span></span></div></div>
        <div class="t-sub"></div>
      </div>
      <div class="t-actions">
        <button class="mini play-mini" data-play="${esc(tr.id)}" aria-label="Play"><svg width="12" height="12" class="i-play-icon"><use href="#i-play"/></svg><svg width="12" height="12" class="i-pause-icon"><use href="#i-pause"/></svg></button>
        <button class="like-btn" data-like="${esc(tr.id)}" aria-label="Like"><svg><use href="#i-heart"/></svg></button>
        <button class="track-more" data-more="${esc(tr.id)}" aria-label="More actions"><svg><use href="#i-dots"/></svg></button>
      </div>
      <div class="t-progress" aria-hidden="true"><div class="t-progress-bar" data-bar="${esc(tr.id)}"></div></div>
    </div>`;
  return t.content.firstElementChild;
}
// Returns the row for a track, creating it once and afterwards only touching what changed.
function rowFor(tr){
  const base = tr.title+'\n'+(tr.thumbnail_url||'');
  let row = rowEls.get(tr.id);
  if(!row || row._base!==base){ row?.remove(); row=makeRow(tr); row._base=base; rowEls.set(tr.id, row); }
  const meta = rowMeta(tr);
  if(row._meta!==meta){ row._meta=meta; row.querySelector('.t-sub').innerHTML=meta; }
  const like = row.querySelector('.like-btn');
  if(like.classList.contains('liked')!==isLiked(tr.id)) paintLike(like, isLiked(tr.id));
  return row;
}
function renderTracks(){
  const el=$('tracks-list');
  if(!el) return;
  ensureTrackDelegation();
  if(!tracks.length && !synced) return; // nothing known yet: keep the skeleton (or the login notice) instead of flashing "No tracks yet"
  const list = filteredTracks();
  firstRenderDone=true;
  saveSnapshot();
  if(!list.length){
    const isLikesView = isMobile() && document.body.getAttribute('data-mobile-tab')==='likes';
    const isFiltered = isLikesView || activePlaylistId || filter!=='all' || searchQ;
    if(isLikesView){
      el.innerHTML=`<div class="empty"><div class="empty-art"><svg><use href="#i-heart"/></svg></div><div><strong>No liked songs yet</strong></div><small>Tap the heart on any track and it will show up here.</small></div>`;
      return;
    }
    if(isFiltered){
      el.innerHTML=`<div class="empty"><div class="empty-art"><svg><use href="#i-search"/></svg></div><div><strong>No tracks match</strong></div><small>Try a different search or filter.</small><button id="clear-filters-btn" class="btn btn-ghost">Clear filters</button></div>`;
    } else {
      el.innerHTML=`<div class="empty"><div class="empty-art"><svg><use href="#i-music"/></svg></div><div><strong>No tracks yet</strong></div><small>Queue a link and run the laptop ingest to add music.</small><button id="empty-queue-btn" class="btn btn-main">Queue your first track</button></div>`;
    }
    return;
  }
  // Reuse the rows that are already there: covers don't reload, nothing flickers, the scroll position holds.
  const rows = list.map(rowFor);
  const keep = new Set(rows);
  [...el.childNodes].forEach(n=>{ if(!keep.has(n) && n.id!=='track-sentinel') n.remove(); });
  let at = el.firstChild;
  for(const row of rows){
    if(row===at) at=at.nextSibling;
    else el.insertBefore(row, at);
  }
  trackSentinel();
  patchPlayingRow();
}

// Single delegated click handler — attaching ~200 listeners per render was the main jank source
function ensureTrackDelegation(){
  const el=$('tracks-list');
  if(!el || el._delegated) return;
  el._delegated = true;
  el.addEventListener('error', e=>{ const i=e.target, full=i.dataset?.full; if(full && i.src!==full){ delete i.dataset.full; i.src=full; } }, true); // no small cover? use the original
  el.addEventListener('click', e=>{
    const likeBtn = e.target.closest('[data-like]');
    if(likeBtn){ e.stopPropagation(); toggleLike(likeBtn.getAttribute('data-like')); return; }
    const moreBtn = e.target.closest('[data-more]');
    if(moreBtn){ e.stopPropagation(); vibrate(8); openTrackSheet(moreBtn.getAttribute('data-more')); return; }
    const playBtn = e.target.closest('[data-play]');
    if(playBtn){
      e.stopPropagation();
      vibrate(8);
      const id=playBtn.getAttribute('data-play');
      if(id===curTrackId) togglePlay(); else playTrack(id); // same song: pause / continue, never restart
      return;
    }
    const clearBtn = e.target.closest('#clear-filters-btn');
    if(clearBtn){ vibrate(8); clearAllFilters(); return; }
    const qBtn = e.target.closest('#empty-queue-btn');
    if(qBtn){ vibrate(8); setIngest(true); return; }
    const loginBtn = e.target.closest('#empty-login-btn');
    if(loginBtn){ showAuth('login'); return; }
    const row = e.target.closest('.track');
    if(row?.dataset?.id){
      vibrate(8);
      if(row.dataset.id === curTrackId) openPlayerSheet();
      else playTrack(row.dataset.id);
    }
  });
}

// --- Track Sheet ---
function openTrackSheet(trackId){
  const tr=tracks.find(t=>t.id===trackId);
  if(!tr) return;
  pendingSheetTrackId=trackId;
  const sheet=$('track-sheet'), overlay=$('track-overlay');
  const head=$('track-sheet-head');
  const art = (tr.thumbnail_url && isValidThumb(tr.thumbnail_url)) ? `<img src="${esc(tr.thumbnail_url)}" alt="">` : `<div class="as-head-ph"><svg width="20" height="20"><use href="#i-music"/></svg></div>`;
  head.innerHTML=`${art}<div class="as-head-text"><div class="as-head-title">${esc(tr.title)}</div><div class="as-head-sub">${esc(tr.artist||tr.extractor||'')}</div></div>`;
  // contextual remove — show only if currently viewing that playlist and track is in it
  let removeHtml = '';
  if(activePlaylistId && playlistTracks.some(pt=>pt.playlist_id===activePlaylistId && pt.track_id===trackId)){
    const plName = playlists.find(p=>p.id===activePlaylistId)?.name || 'this playlist';
    removeHtml = `<button id="as-remove" class="as-btn as-remove"><svg><use href="#i-x"/></svg><span>Remove from ${esc(plName)}</span></button><div class="as-divider"></div>`;
  }
  const plWrap=$('as-playlists');
  if(playlists.length){
    plWrap.innerHTML = removeHtml + playlists.map(p=> `<button class="as-pl-btn" data-pid="${esc(p.id)}">${esc(p.name)}</button>`).join('');
    const rmBtn = plWrap.querySelector('#as-remove');
    if(rmBtn) rmBtn.addEventListener('click', ()=>{
      const tid=pendingSheetTrackId; closeTrackSheet(); removeFromPlaylist(activePlaylistId, tid);
    });
    plWrap.querySelectorAll('.as-pl-btn').forEach(b=>{
      b.addEventListener('click', async()=>{
        await addToPlaylist(b.dataset.pid, pendingSheetTrackId);
        closeTrackSheet();
      });
    });
  } else {
    plWrap.innerHTML= removeHtml + '<small style="color:var(--text-tertiary)">No playlists — create one first</small>';
    const rmBtn = plWrap.querySelector('#as-remove');
    if(rmBtn) rmBtn.addEventListener('click', ()=>{
      const tid=pendingSheetTrackId; closeTrackSheet(); removeFromPlaylist(activePlaylistId, tid);
    });
  }
  sheet.classList.add('open'); sheet.setAttribute('aria-hidden','false');
  overlay.style.display='block';
}
function closeTrackSheet(){
  const sheet=$('track-sheet'), overlay=$('track-overlay');
  if(sheet) sheet.classList.remove('open');
  if(sheet) sheet.setAttribute('aria-hidden','true');
  if(overlay) overlay.style.display='none';
  pendingSheetTrackId=null;
}
$('track-overlay')?.addEventListener('click', closeTrackSheet);
$('as-close')?.addEventListener('click', closeTrackSheet);
$('as-play')?.addEventListener('click', ()=>{ if(pendingSheetTrackId) playTrack(pendingSheetTrackId); closeTrackSheet(); });
$('as-next')?.addEventListener('click', ()=>{
  const tr=tracks.find(t=>t.id===pendingSheetTrackId);
  if(!tr) return;
  const q=window._playQueue||[];
  if(!curTrackId || !q.length) playTrack(tr.id);
  else if(tr.id===curTrackId) toast('Already playing');
  else {
    const dup=q.findIndex(t=>t.id===tr.id); // move it, don't play it twice
    if(dup>=0){ q.splice(dup,1); if(dup<queuePos) queuePos--; }
    q.splice(queuePos+1,0,tr);
    warmUrls([tr]);
    toast('Will play next');
    if(upnextSheet?.classList.contains('open')) renderUpNext();
  }
  closeTrackSheet();
});
// swipe down to dismiss track sheet (hardened: cancel/multi-touch can never latch a stuck transform)
(function attachSheetSwipe(){
  const sheet=$('track-sheet');
  if(!sheet) return;
  let startY=0, curY=0, dragging=false;
  function endSheetSwipe(cancelled){
    dragging=false; sheet.style.transition='';
    sheet.style.transform='';
    if(!cancelled && curY>90) closeTrackSheet();
    curY=0;
  }
  sheet.addEventListener('touchstart', e=>{ if(e.touches.length>1){ dragging=false; return; } startY=e.touches[0].clientY; curY=0; dragging=true; sheet.style.transition='none'; }, {passive:true});
  sheet.addEventListener('touchmove', e=>{
    if(!dragging) return;
    curY=e.touches[0].clientY - startY;
    if(curY>0) sheet.style.transform=`translateY(${Math.min(curY,160)}px)`;
  }, {passive:true});
  sheet.addEventListener('touchend', ()=> endSheetSwipe(false));
  sheet.addEventListener('touchcancel', ()=> endSheetSwipe(true));
})();

// --- Playlists ---
async function loadPlaylists(){
  if(!currentUser){ playlists=[]; playlistTracks=[]; renderPlaylists(); renderTracks(); return; }
  const at=plEdits;
  const [{ data, error }, { data: pts, error:e2 }] = await Promise.all([
    sb.from('playlists').select('*').order('created_at'),
    sb.from('playlist_tracks').select('*').order('position')
  ]);
  if(at!==plEdits || plSending) return; // asked before something was deleted here: that delete loads the list again itself
  if(error){ console.warn('playlists', error.message); return; }
  playlists=data||[];
  if(e2) console.warn(e2.message); else playlistTracks = pts||[];
  renderPlaylists();
  renderTracks();
}
function selectPlaylist(id){
  // toggle: clicking active All stays All, clicking active playlist again goes back to All
  if(id === activePlaylistId){ activePlaylistId = null; }
  else activePlaylistId = id || null;
  const titleEl=$('list-title'); if(titleEl) titleEl.textContent = activePlaylistId ? (playlists.find(p=>p.id===activePlaylistId)?.name || 'Playlist') : 'All tracks';
  updateListHead();
  renderPlaylists(); renderTracks();
  if(isMobile()){ delete tabScroll.library; setMobileTab('library'); }
  if(activePlaylistId) setTimeout(()=> document.querySelector('.main')?.scrollIntoView({behavior:'smooth', block:'start'}), 100);
}
function renderPlaylists(){
  const el=$('playlists-list');
  if(!el) return;
  saveSnapshot();
  if(!currentUser){ el.innerHTML='<small style="color:var(--text-tertiary)">Log in to create playlists</small>'; return; }
  // build list with All tracks on top
  const allCount = tracks.length;
  const allActive = !activePlaylistId ? 'active' : '';
  let html = `<div class="playlist-item ${allActive}" data-id="" tabindex="0" aria-label="Show all tracks">
      <span class="pl-name">All tracks</span>
      <span class="pl-count">${allCount}</span>
    </div>`;
  if(!playlists.length){
    html += '<small style="color:var(--text-tertiary);padding:10px 2px 2px;display:block">No playlists yet — create one above</small>';
  } else {
    html += playlists.map(p=>{
      const count = playlistTracks.filter(pt=>pt.playlist_id===p.id).length;
      return `<div class="playlist-item ${activePlaylistId===p.id?'active':''}" data-id="${esc(p.id)}" tabindex="0" aria-label="Show playlist ${esc(p.name)}">
        <span class="pl-name">${esc(p.name)}</span>
        <span style="display:flex;align-items:center;gap:6px;flex-shrink:0"><span class="pl-count">${count}</span><button class="del-pl" data-id="${esc(p.id)}" aria-label="Delete playlist"><svg width="12" height="12"><use href="#i-x"/></svg></button></span>
      </div>`;
    }).join('');
  }
  el.innerHTML = html;
  el.querySelectorAll('.playlist-item').forEach(n=> n.addEventListener('click', e=>{
    if(e.target.closest('.del-pl')) return;
    selectPlaylist(n.dataset.id);
  }));
  el.querySelectorAll('.playlist-item').forEach(n=> n.addEventListener('keydown', e=>{
    if((e.key === 'Enter' || e.key === ' ') && e.target === n){
      e.preventDefault();
      selectPlaylist(n.dataset.id);
    }
  }));
  el.querySelectorAll('.del-pl').forEach(b=> b.addEventListener('click', async e=>{
    e.stopPropagation();
    const id=b.dataset.id;
    if(!confirm('Delete playlist?')) return;
    const error = await plDelete(()=>{
      playlists=playlists.filter(p=>p.id!==id); playlistTracks=playlistTracks.filter(pt=>pt.playlist_id!==id);
      if(activePlaylistId===id){ activePlaylistId=null; const t=$('list-title'); if(t) t.textContent='All tracks'; updateListHead(); }
    }, sb.from('playlists').delete().eq('id', id));
    if(error) toast.error('Delete failed: '+error.message);
  }));
  updateListHead();
}
function updateListHead(){
  const titleEl=$('list-title');
  const head=document.querySelector('.list-head');
  if(!head||!titleEl) return;
  let back=head.querySelector('#back-to-all');
  if(activePlaylistId){
    const name = playlists.find(p=>p.id===activePlaylistId)?.name || 'Playlist';
    titleEl.textContent = name;
    if(!back){
      back=document.createElement('button');
      back.id='back-to-all';
      back.className='btn btn-ghost';
      back.style.minHeight='32px';
      back.style.fontSize='12.5px';
      back.textContent='← All tracks';
      back.addEventListener('click', ()=>{ vibrate(8); activePlaylistId=null; updateListHead(); renderPlaylists(); renderTracks(); toast('Showing all tracks'); });
      head.insertBefore(back, titleEl);
    }
    back.style.display='';
    titleEl.style.display='none';
  } else {
    const isLikesView = isMobile() && document.body.getAttribute('data-mobile-tab')==='likes';
    titleEl.textContent = isLikesView ? 'Liked' : (popularSort ? 'Most played' : 'All tracks');
    titleEl.style.display='';
    if(back) back.style.display='none';
  }
}
$('create-playlist-btn')?.addEventListener('click', async()=>{
  if(!requireAuth()) return;
  const name=$('new-playlist-name').value.trim();
  if(!name) return toast('Enter name');
  const payload={name}; if(currentUser) payload.owner_id=currentUser.id;
  const { error } = await sb.from('playlists').insert(payload);
  if(error) toast(error.message.includes('row-level security') && await notYet() || error.message); else { $('new-playlist-name').value=''; await loadPlaylists(); toast('Playlist created');}
});
$('new-playlist-name')?.addEventListener('keydown', e=>{ if(e.key==='Enter') $('create-playlist-btn').click(); });
async function addToPlaylist(pid, tid){
  const maxPos = Math.max(0, ...playlistTracks.filter(pt=>pt.playlist_id===pid).map(pt=>pt.position));
  const { error } = await sb.from('playlist_tracks').insert({playlist_id:pid, track_id:tid, position: maxPos+1});
  if(error) {
    if(error.message.includes('duplicate')) toast('Already in playlist');
    else toast(error.message);
  } else { toast('Added to playlist'); await loadPlaylists(); logEvent('playlist_add', tid, { playlist_id: pid }); }
}

// --- Player ---
const audio = $('player');
const psAudio = audio; // single element
// Only picking a song from a list builds a new queue. Next, previous, auto-advance, shuffle and
// Up Next move inside the existing one — rebuilding it there is what undid shuffle and "Play next".
function buildQueueFromCurrent(startId){
  const list = filteredTracks();
  if(searchQ){ // after the search results, carry on with the rest of the view
    const have = new Set(list.map(t=>t.id));
    list.push(...filteredTracks(false).filter(t=>!have.has(t.id)));
  }
  window._playQueue = list;
  queuePos = Math.max(0, list.findIndex(t=>t.id===startId));
}
let playToken=0;      // the newest tap wins: a slow answer for an earlier song can't replace it
let loadedId=null;    // song whose file is in the <audio> element
let switching=false;  // a new song is chosen, its sound has not started yet
let resumeAt=null;    // {id, at} from the last visit
let blobUrl='';
function setBusy(on){ ['play-btn','ps-play'].forEach(id=> $(id)?.classList.toggle('loading', on)); }
function stopped(){ switching=false; isPlaying=false; setBusy(false); syncPlayButtons(); patchPlayingRow(); }
function setSource(id, url, at=0){
  const old=blobUrl;
  blobUrl = url.startsWith('blob:') ? url : '';
  loadedId = id; lastPos = 0;
  audio.src = url;
  if(old) URL.revokeObjectURL(old);
  if(at>1) audio.addEventListener('loadedmetadata', ()=>{ if(loadedId===id) try{ audio.currentTime=Math.min(at, Math.max(0,(audio.duration||at+1)-0.5)); }catch{} }, {once:true});
}
function startAudio(token){
  audio.play().catch(e=>{
    if(token!==playToken || e?.name==='AbortError' || e?.name==='NotSupportedError') return; // replaced by a newer song, or a load error (handled by the 'error' event)
    console.warn(e); stopped(); toast.error('Playback failed');
  });
}
function noSoundReason(){ return navigator.onLine===false ? 'Offline — this song is not downloaded' : 'No connection — tap play to try again'; }
async function playTrack(id, {keepQueue=false, at=0}={}){
  const tr = tracks.find(t=>t.id===id) || (window._playQueue||[]).find(t=>t.id===id);
  if(!tr) return;
  if(!tr.storage_path){ toast('File missing — re-ingest'); return; }
  if(!currentUser){ showAuth('login'); toast('Log in to play tracks'); return; }
  const token = ++playToken;
  curTrackId = id;
  if(!keepQueue) buildQueueFromCurrent(id);
  else { const q=window._playQueue||[]; if(q[queuePos]?.id!==id) queuePos=Math.max(0, q.findIndex(t=>t.id===id)); }
  // react to the tap right away, the sound follows
  switching = true; isPlaying = true; setBusy(true);
  updatePlayerUI(tr); patchPlayingRow(); paintProgress(at, tr.duration_sec||0);
  const ready = urlCache.get(tr.storage_path);
  if(!(ready && Date.now()-ready.ts < 55*60*1000) && !audio.paused) audio.pause(); // old song must not play under the new title
  const url = await songUrl(tr.storage_path);
  if(token !== playToken) return;
  if(!url){ stopped(); toast.error(noSoundReason()); return; }
  setSource(id, url, at);
  startAudio(token);
  logEvent('play', tr.id, { extractor: tr.extractor, title: tr.title?.slice(0,60) });
  const q=window._playQueue||[];
  warmUrls([1,2,3].map(n=>q[(queuePos+n)%q.length])); // so the next song can start the moment this one ends
}
function setMediaInfo(tr){
  if(!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: tr.title, artist: tr.artist||tr.extractor||'', artwork: tr.thumbnail_url?[{src: tr.thumbnail_url, sizes:'512x512'}]:[]
    });
    navigator.mediaSession.setActionHandler('play', ()=>{ if(audio.paused) togglePlay(); });
    navigator.mediaSession.setActionHandler('pause', ()=> audio.pause());
    navigator.mediaSession.setActionHandler('nexttrack', next);
    navigator.mediaSession.setActionHandler('previoustrack', prev);
    navigator.mediaSession.setActionHandler('seekto', d=>{ if(d.seekTime!=null) audio.currentTime=d.seekTime; });
    navigator.mediaSession.setActionHandler('seekbackward', d=>{ audio.currentTime=Math.max(0,audio.currentTime-(d.seekOffset||10)); });
    navigator.mediaSession.setActionHandler('seekforward', d=>{ audio.currentTime=Math.min(audio.duration||Infinity, audio.currentTime+(d.seekOffset||10)); });
  } catch {}
}
function syncPlayButtons(){
  const b=$('play-btn'); if(b) b.classList.toggle('playing', isPlaying);
  const pb=$('ps-play'); if(pb) pb.classList.toggle('playing', isPlaying);
}
function updatePlayerUI(tr){
  const title=$('player-title'), artist=$('player-artist'), psTitle=$('ps-title'), psArtist=$('ps-artist');
  if(title) title.textContent = tr.title;
  if(artist) artist.textContent = tr.artist||tr.extractor||'';
  if(psTitle) psTitle.textContent = tr.title;
  if(psArtist) psArtist.textContent = tr.artist||tr.extractor||'';
  const art=$('player-art'); if(art){ if(tr.thumbnail_url){ art.src=tr.thumbnail_url; art.style.display=''; } else art.style.display='none'; }
  const psArt=$('ps-art'), psPh=$('ps-art-ph');
  if(psArt && psPh){ if(tr.thumbnail_url){ psArt.src=tr.thumbnail_url; psArt.style.display=''; psPh.style.display='none'; } else { psArt.style.display='none'; psPh.style.display='grid'; } }
  // ambient backdrop — blurred cover art behind the sheet
  const ambient=$('ps-ambient');
  if(ambient){
    if(tr.thumbnail_url && isValidThumb(tr.thumbnail_url)) ambient.style.backgroundImage=`url("${tr.thumbnail_url}")`;
    else ambient.style.backgroundImage='none';
  }
  if(upnextSheet?.classList.contains('open')) renderUpNext(); // building this list while it is hidden slowed down every tap
  setMediaInfo(tr);
  syncCacheBtn();
  syncPlayButtons();
}
function next(){
  const q = window._playQueue?.length ? window._playQueue : (window._playQueue=filteredTracks());
  if(!q.length) return;
  queuePos = (queuePos+1) % q.length;
  playTrack(q[queuePos].id, {keepQueue:true});
}
function prev(){
  const q = window._playQueue?.length ? window._playQueue : (window._playQueue=filteredTracks());
  if(!q.length) return;
  queuePos = (queuePos-1+q.length)%q.length;
  playTrack(q[queuePos].id, {keepQueue:true});
}
function togglePlay(){
  if(!curTrackId){ const f=filteredTracks(); if(f[0]) playTrack(f[0].id); return; }
  if(switching){ playToken++; audio.pause(); stopped(); return; } // tapped again while it was loading: cancel
  if(loadedId!==curTrackId){ playTrack(curTrackId, {keepQueue:true, at: resumeAt?.id===curTrackId ? resumeAt.at : 0}); return; }
  if(audio.paused) startAudio(playToken); else audio.pause();
}
$('play-btn')?.addEventListener('click', ()=>{ vibrate(8); togglePlay(); });
$('ps-play')?.addEventListener('click', ()=>{ vibrate(8); togglePlay(); });
$('next-btn')?.addEventListener('click', ()=>{ vibrate(8); next(); });
$('ps-next')?.addEventListener('click', ()=>{ vibrate(8); next(); });
$('prev-btn')?.addEventListener('click', ()=>{ vibrate(8); prev(); });
$('ps-prev')?.addEventListener('click', ()=>{ vibrate(8); prev(); });
function setRepeat(v){
  repeat=v;
  document.querySelectorAll('#repeat-btn, #repeat-btn-ps').forEach(b=> b.classList.toggle('active', repeat));
}
$('repeat-btn')?.addEventListener('click', ()=>{ vibrate(8); setRepeat(!repeat); toast(repeat?'Repeat on':'Repeat off'); });
$('repeat-btn-ps')?.addEventListener('click', ()=>{ vibrate(8); setRepeat(!repeat); toast(repeat?'Repeat on':'Repeat off'); });
function paintPlaying(row, current){
  const on = current && isPlaying;
  row.classList.toggle('playing', current);
  row.classList.toggle('is-playing', on); // the equalizer and the progress line follow this class (CSS)
  const btn=row.querySelector('[data-play]');
  if(btn){ btn.classList.toggle('playing', on); btn.setAttribute('aria-label', on ? 'Pause' : 'Play'); }
  if(!current){ const bar=row.querySelector('.t-progress-bar'); if(bar) bar.style.width='0%'; }
}
function patchPlayingRow(){
  document.querySelectorAll('.track.playing').forEach(n=>{ if(n.dataset.id!==curTrackId) paintPlaying(n, false); });
  const row = curTrackId && document.querySelector(`.track[data-id="${CSS.escape(String(curTrackId))}"]`);
  if(row) paintPlaying(row, true);
}
audio.addEventListener('ended', ()=>{ if(repeat) startAudio(playToken); else if((window._playQueue||[]).length>1) next(); });
audio.addEventListener('play', ()=>{ isPlaying=true; syncPlayButtons(); patchPlayingRow(); if('mediaSession' in navigator) try{navigator.mediaSession.playbackState='playing';}catch{} });
audio.addEventListener('pause', ()=>{
  if(switching) return; // only making room for the next song
  isPlaying=false; setBusy(false); syncPlayButtons(); patchPlayingRow(); saveResume(true); if('mediaSession' in navigator) try{navigator.mediaSession.playbackState='paused';}catch{}
});
audio.addEventListener('waiting', ()=> setBusy(true));
let audioErrRetries = 0;
audio.addEventListener('playing', ()=>{
  switching=false; audioErrRetries=0; setBusy(false);
  const tr=(window._playQueue||[])[queuePos], artist=$('player-artist');
  if(artist && tr?.id===curTrackId) artist.textContent = tr.artist||tr.extractor||''; // drops the "tap to resume" hint
});
audio.addEventListener('error', async ()=>{
  const id=loadedId;
  const at=lastPos || (resumeAt?.id===id ? resumeAt.at : 0);
  const tr=tracks.find(t=>t.id===id) || (window._playQueue||[]).find(t=>t.id===id);
  if(tr?.storage_path) urlCache.delete(tr.storage_path);
  if(!isPlaying){ loadedId=null; resumeAt={id, at}; return; } // nobody is waiting for it: get a fresh link when play is tapped
  // one signed-URL refresh only — persistent failures (deleted file, revoked access)
  // must surface, never loop
  if(tr && id===curTrackId && currentUser && tr.storage_path && audioErrRetries < 1){
    audioErrRetries++;
    const u=await songUrl(tr.storage_path);
    if(loadedId!==id || curTrackId!==id) return; // another song was chosen meanwhile
    if(u && u!==audio.src){ setSource(id, u, at); startAudio(playToken); return; } // links last an hour: continue where it stopped
  }
  audioErrRetries = 0;
  stopped();
  toast.error(navigator.onLine===false ? noSoundReason() : 'Audio load error — file may be missing');
});
let scrubbing=false; // finger on the bar: the bar follows the finger, playback jumps once on release
let lastPos=0;
function paintProgress(t, d){
  const pct = d ? Math.min(100, t/d*100) : 0;
  const ct=$('cur-time'); if(ct) ct.textContent=fmtTime(t);
  const dt=$('dur-time'); if(dt) dt.textContent=fmtTime(d);
  const seek=$('seek'), psSeek=$('ps-seek');
  if(seek){ seek.value=pct*10; seek.style.setProperty('--fill', pct+'%'); }
  if(psSeek) psSeek.value=pct*10;
  const fill=$('ps-fill'); if(fill) fill.style.width=pct+'%';
  // row progress line
  const bar=document.querySelector(`.t-progress-bar[data-bar="${CSS.escape(curTrackId||'')}"]`);
  if(bar) bar.style.width = pct+'%';
}
function onTimeUpdate(){
  if(!isFinite(audio.duration) || loadedId!==curTrackId) return;
  lastPos=audio.currentTime;
  saveResume(); // throttled internally — powers tap-to-resume after reload
  if(!scrubbing) paintProgress(audio.currentTime, audio.duration);
  if('mediaSession' in navigator && 'setPositionState' in navigator.mediaSession){
    try{ navigator.mediaSession.setPositionState({duration: audio.duration||0, playbackRate: audio.playbackRate||1, position: audio.currentTime||0}); }catch{}
  }
}
audio.addEventListener('timeupdate', onTimeUpdate);
audio.addEventListener('loadedmetadata', onTimeUpdate);
function seekTo(frac){
  if(isFinite(audio.duration)) audio.currentTime = frac*audio.duration;
}
[$('seek'), $('ps-seek')].forEach(r=>{
  r?.addEventListener('input', ()=>{ scrubbing=true; if(isFinite(audio.duration)) paintProgress(r.value/1000*audio.duration, audio.duration); });
  r?.addEventListener('change', ()=>{ scrubbing=false; seekTo(r.value/1000); });
  ['touchcancel','blur'].forEach(ev=> r?.addEventListener(ev, ()=>{ scrubbing=false; }));
});
$('vol')?.addEventListener('input', ()=> audio.volume=$('vol').value);
audio.volume=0.9;
$('shuffle-btn')?.addEventListener('click', ()=>{
  vibrate(10);
  const f=filteredTracks(); for(let i=f.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [f[i],f[j]]=[f[j],f[i]]; }
  window._playQueue=f; queuePos=-1; next(); toast('Shuffled');
});
$('play-all-btn')?.addEventListener('click', ()=>{ vibrate(8); const f=filteredTracks(); if(f[0]) playTrack(f[0].id); });
$('cache-btn')?.addEventListener('click', async()=>{
  if(!curTrackId) return toast('Play a track first');
  const tr=tracks.find(t=>t.id===curTrackId);
  if(!tr?.storage_path) return toast('File missing');
  const url=await getSignedUrl(tr.storage_path);
  if(!url) return toast('File missing');
  try{
    // fetch-through: the SW intercepts this request and stores it in `tracks-v1`
    // under a token-stripped key, so it survives signed-URL rotation and plays offline
    toast('Caching for offline playback…');
    const r=await fetch(url);
    if(!r.ok) throw new Error('HTTP '+r.status);
    await r.arrayBuffer(); // drain fully so the whole file is cached
    await refreshDownloads();
    toast('Saved — plays offline');
  }catch(e){ toast.error('Cache failed: '+e.message); }
});

// --- Online / offline indicator ---
function updateNetDot(){
  const d=$('net-dot'); if(!d) return;
  const on = navigator.onLine !== false;
  d.classList.toggle('offline', !on);
  d.classList.toggle('online', on);
  d.title = on ? 'Online' : 'Offline — changes sync when reconnected';
}
window.addEventListener('online', ()=>{ updateNetDot(); toast('Back online'); });
window.addEventListener('offline', ()=>{ updateNetDot(); toast.error('Offline — playback of cached tracks still works'); });
updateNetDot();

// Player sheet
const playerSheet=$('player-sheet'), playerOverlay=$('player-overlay');
function openPlayerSheet(){
  if(!curTrackId){ toast('Play something first'); return; }
  // clear any latched drag transform from an interrupted gesture
  playerSheet.style.transition=''; playerSheet.style.transform='';
  playerSheet.classList.add('open'); playerSheet.setAttribute('aria-hidden','false');
  playerOverlay.style.display='block';
  document.body.style.overflow='hidden';
}
function closePlayerSheet(){
  if(!playerSheet) return;
  playerSheet.classList.remove('open'); playerSheet.setAttribute('aria-hidden','true');
  playerOverlay.style.display='none';
  document.body.style.overflow='';
}
$('player-expand')?.addEventListener('click', ()=>{ vibrate(8); openPlayerSheet(); });
$('ps-close')?.addEventListener('click', ()=>{ vibrate(8); closePlayerSheet(); });
playerOverlay?.addEventListener('click', closePlayerSheet);
$('ps-more')?.addEventListener('click', ()=>{ if(curTrackId) openTrackSheet(curTrackId); });
audio.volume=0.9;
audio.removeAttribute('crossorigin');

// --- Up Next queue sheet ---
const upnextSheet=$('upnext-sheet'), upnextOverlay=$('upnext-overlay');
function openUpNext(){
  if(!upnextSheet) return;
  renderUpNext();
  const list=$('upnext-list'), now=list?.querySelector('.is-now');
  if(now) list.scrollTop=now.offsetTop-list.offsetTop; // start at the current song
  upnextSheet.classList.add('open'); upnextSheet.setAttribute('aria-hidden','false');
  if(upnextOverlay) upnextOverlay.style.display='block';
  document.body.style.overflow='hidden';
}
function closeUpNext(){
  if(!upnextSheet) return;
  upnextSheet.classList.remove('open'); upnextSheet.setAttribute('aria-hidden','true');
  if(upnextOverlay) upnextOverlay.style.display='none';
  document.body.style.overflow='';
}
function renderUpNext(){
  const el=$('upnext-list'); if(!el) return;
  const q = window._playQueue || [];
  if(!q.length){ el.innerHTML=`<div class="empty" style="padding:20px"><div class="empty-art"><svg><use href="#i-music"/></svg></div><div><strong>Queue is empty</strong></div><small>Play a track to build the queue.</small></div>`; return; }
  el.innerHTML = q.map((t,i)=>{
    const now = t.id===curTrackId;
    const art = (t.thumbnail_url && isValidThumb(t.thumbnail_url)) ? `<img src="${esc(rowThumb(t.thumbnail_url))}" loading="lazy" alt="">` : `<div class="up-ph"><svg><use href="#i-music"/></svg></div>`;
    return `<div class="upnext-item ${now?'is-now':''}" data-upnext="${esc(t.id)}">
      ${art}
      <div style="min-width:0">
        <div class="upnext-title">${now?'<span class="upnext-now">Now playing&nbsp;&nbsp;·&nbsp;&nbsp;</span>':''}${esc(t.title)}</div>
        <div class="upnext-artist">${esc(t.artist||t.extractor||'')}</div>
      </div>
      ${now?'':`<span class="upnext-idx">${i+1}</span><button class="upnext-remove" data-remove="${esc(t.id)}" aria-label="Remove from queue"><svg><use href="#i-x"/></svg></button>`}
    </div>`;
  }).join('');
  el.querySelectorAll('[data-upnext]').forEach(node=>{
    node.addEventListener('click', e=>{
      if(e.target.closest('[data-remove]')) return;
      vibrate(6);
      playTrack(node.getAttribute('data-upnext'), {keepQueue:true});
    });
  });
  el.querySelectorAll('[data-remove]').forEach(btn=>{
    btn.addEventListener('click', e=>{
      e.stopPropagation();
      vibrate(8);
      const id=btn.getAttribute('data-remove');
      const q=window._playQueue||[];
      const idx=q.findIndex(t=>t.id===id);
      if(idx>=0){
        if(idx < queuePos) queuePos--; // keep position consistent when removing an earlier item
        q.splice(idx,1);
        window._playQueue=q;
      }
      btn.closest('.upnext-item')?.remove();
      [...el.children].forEach((n,i)=>{ const x=n.querySelector('.upnext-idx'); if(x) x.textContent=i+1; });
      toast('Removed from queue');
    });
  });
}
$('ps-queue-btn')?.addEventListener('click', ()=>{ vibrate(8); openUpNext(); });
$('upnext-close')?.addEventListener('click', ()=>{ vibrate(6); closeUpNext(); });
upnextOverlay?.addEventListener('click', closeUpNext);
$('upnext-clear')?.addEventListener('click', ()=>{
  const q=window._playQueue||[];
  const cur=q.find(t=>t.id===curTrackId);
  window._playQueue = cur ? [cur] : [];
  queuePos = cur ? 0 : -1;
  renderUpNext();
  toast('Queue cleared');
});
document.addEventListener('keydown', e=>{ if(e.key==='Escape') closeUpNext(); });

// swipe: down to close + left/right for next/prev
// (hardened: touchcancel / multi-touch / off-screen slides snap back instead of
// latching a stuck inline transform that used to survive close + reopen)
(function(){
  if(!playerSheet) return;
  let sx=0, sy=0, dx=0, dy=0, drag=false;
  const TH_X=60, TH_Y=90, MAX_FOLLOW=28, MAX_DOWN=160;
  function resetSheetPos(){
    drag=false; playerSheet.style.transition=''; playerSheet.style.transform='';
  }
  function endPlayerSwipe(cancelled){
    resetSheetPos();
    if(!cancelled){
      if(Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > TH_X){
        vibrate(10);
        if(dx < 0) next(); else prev();
      } else if(dy > TH_Y) closePlayerSheet();
    }
    dx=0; dy=0;
  }
  playerSheet.addEventListener('touchstart', e=>{ if(e.touches.length>1 || e.target.closest('.ps-progress')){ drag=false; return; } // a drag on the seek bar must not skip the song
    sx=e.touches[0].clientX; sy=e.touches[0].clientY; dx=0; dy=0; drag=true; playerSheet.style.transition='none'; }, {passive:true});
  playerSheet.addEventListener('touchmove', e=>{
    if(!drag) return;
    dx=e.touches[0].clientX - sx;
    dy=e.touches[0].clientY - sy;
    // prioritize vertical vs horizontal; clamped so a cancelled gesture
    // can never freeze the sheet far off-screen
    if(Math.abs(dx) > Math.abs(dy)){
      const cx=Math.max(-MAX_FOLLOW, Math.min(MAX_FOLLOW, dx*0.35));
      playerSheet.style.transform=`translateX(${cx}px)`;
    } else {
      if(dy>0) playerSheet.style.transform=`translateY(${Math.min(dy,MAX_DOWN)}px)`;
    }
  }, {passive:true});
  playerSheet.addEventListener('touchend', ()=> endPlayerSwipe(false));
  playerSheet.addEventListener('touchcancel', ()=> endPlayerSwipe(true));
  // desktop drag with mouse for testing
  let mx=0, my=0, mdx=0, mdy=0, mdrag=false;
  const artWrap=document.querySelector('.ps-art-wrap');
  if(artWrap){
    artWrap.addEventListener('mousedown', e=>{ mx=e.clientX; my=e.clientY; mdrag=true; });
    window.addEventListener('mousemove', e=>{ if(!mdrag) return; mdx=e.clientX - mx; mdy=e.clientY - my; });
    window.addEventListener('mouseup', ()=>{ if(!mdrag) return; mdrag=false; if(Math.abs(mdx) > TH_X && Math.abs(mdx) > Math.abs(mdy)){ if(mdx<0) next(); else prev(); } mdx=0; mdy=0; });
  }
})();

// search/filter - debounced; falls back to server query for tracks beyond loaded pages
let searchDebounce=null;
async function serverSearch(q){
  // sanitize for PostgREST ilike: % _ " ' \ and commas (OR separator) break/mutate the query
  const clean = String(q||'').replace(/[%_\\"'\n,]/g, '').trim().slice(0, 60);
  if(clean.length < 2) return;
  try{
    const { data } = await sb.from('tracks')
      .select('id,original_url,extractor,extractor_id,title,artist,thumbnail_url,storage_path,duration_sec,file_size,created_at')
      .or(`title.ilike.%${clean}%,artist.ilike.%${clean}%`)
      .limit(100);
    if(data?.length){
      const known = new Set(tracks.map(t=>t.id));
      const fresh = data.filter(t=>!known.has(t.id));
      if(fresh.length){ tracks=[...tracks, ...fresh].sort(byNewest); renderTracks(); }
    }
  }catch(e){ console.warn('server search', e.message); }
}
searchInput?.addEventListener('input', ()=>{
  clearTimeout(searchDebounce);
  updateSearchClear();
  searchDebounce=setTimeout(async ()=>{
    searchQ=searchInput.value.trim();
    persistUI();
    renderTracks();
    if(searchQ.length>=2){
      logEvent('search', null, { q: searchQ.slice(0,40), filter });
      // if local pages hold no match, ask the server (covers unloaded pages)
      if(!filteredTracks().length) await serverSearch(searchQ);
    }
  }, 160);
});
document.querySelectorAll('.chip').forEach(c=> c.addEventListener('click', ()=>{
  vibrate(5);
  document.querySelectorAll('.chip').forEach(x=>{ x.classList.remove('active'); x.setAttribute('aria-selected','false'); });
  c.classList.add('active'); c.setAttribute('aria-selected','true');
  filter=c.dataset.filter; renderTracks();
}));
let _refreshing = false;
$('refresh-btn')?.addEventListener('click', async()=>{
  if(_refreshing) return;
  const btn = $('refresh-btn');
  _refreshing = true;
  btn?.classList.add('spinning');
  btn?.setAttribute('disabled','true');
  try{
    const [ok] = await Promise.all([loadTracks(true), loadQueue(), loadPlaylists()]);
    if(ok) await loadPopular();
    if(ok && !synced) syncLibrary();
    if(ok) toast('Refreshed'); else toast.error('Could not refresh — check your connection');
  } finally {
    _refreshing = false;
    btn?.classList.remove('spinning');
    btn?.removeAttribute('disabled');
  }
});

// --- Realtime (debounced: ingest inserts N rows fast — old code did full wipe+render per row) ---
let _rtTracksT = null, _rtQueueT = null, _rtPlT = null;
try{
  sb.channel('music-changes')
    .on('postgres_changes', {event:'*', schema:'public', table:'tracks'}, ()=>{ clearTimeout(_rtTracksT); _rtTracksT=setTimeout(()=> loadTracks(true), 500); })
    .on('postgres_changes', {event:'*', schema:'public', table:'ingest_queue'}, ()=>{ clearTimeout(_rtQueueT); _rtQueueT=setTimeout(()=> loadQueue(), 500); })
    .on('postgres_changes', {event:'*', schema:'public', table:'playlists'}, ()=>{ clearTimeout(_rtPlT); _rtPlT=setTimeout(()=> loadPlaylists(), 500); })
    .subscribe();
}catch{}

// --- Theme (light default, dark toggle, persisted) ---
const THEME_COLORS={light:'#f9e3ed', dark:'#0c0c0f'};
function currentTheme(){ return document.documentElement.dataset.theme==='dark' ? 'dark' : 'light'; }
function syncThemeMeta(){
  const m=document.querySelector('meta[name="theme-color"]');
  if(m) m.content = THEME_COLORS[currentTheme()];
}
function syncThemeIcon(){
  const b=$('theme-btn');
  if(!b) return;
  const dark = currentTheme()==='dark';
  b.innerHTML=`<svg width="15" height="15"><use href="#${dark ? 'i-sun' : 'i-moon'}"/></svg>`;
  b.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
  b.setAttribute('title', dark ? 'Switch to light mode' : 'Switch to dark mode');
}
function setTheme(t){
  document.documentElement.dataset.theme = t==='dark' ? 'dark' : 'light';
  try{ localStorage.setItem('hedge-theme', currentTheme()); }catch{}
  syncThemeIcon(); syncThemeMeta();
}
$('theme-btn')?.addEventListener('click', ()=>{ vibrate(8); setTheme(currentTheme()==='dark' ? 'light' : 'dark'); });
syncThemeIcon(); syncThemeMeta();

// --- Init ---
// Start from what this device already knows (saved session + library), then let the network confirm it.
downloadsReady = refreshDownloads();
applySession('CACHED', null);
// realtime push is primary (see channel above); refresh queue only when tab becomes visible
let hiddenAt=0;
document.addEventListener('visibilitychange', ()=>{
  if(document.hidden){ hiddenAt=Date.now(); return; }
  if(!currentUser) return;
  if(!synced){ syncLibrary(); return; }
  loadQueue();
  if(Date.now()-hiddenAt > 60000) loadTracks(true); // songs added while away; rows are patched in place
});
window.addEventListener('online', ()=>{ if(!synced) syncLibrary(); });
// persist scroll for reload-restore (throttled); flush resume + UI when hidden
window.addEventListener('scroll', persistUI, {passive:true});
document.addEventListener('visibilitychange', ()=>{ if(document.visibilityState==='hidden'){ saveResume(true); _uiT=0; persistUI(); } });

// SW — explicit scope + error log for Render vs GH Pages
if('serviceWorker' in navigator){
  const hadSW = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('./sw.js', {scope:'./'}).catch(e=>console.warn('SW fail',e));
  // A new version finished installing: switch to it now unless that would interrupt something (then it applies on the next start).
  let reloaded=false;
  navigator.serviceWorker.addEventListener('controllerchange', ()=>{
    if(!hadSW || reloaded || switching || !audio.paused || document.activeElement?.matches('input')) return;
    reloaded=true; location.reload();
  });
}
