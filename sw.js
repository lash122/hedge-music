// Single version source for the app shell. Bump on every deploy that changes
// music.html / music.js / music.css / index.html / manifest.json.
const CACHE = 'hedge-music-v31';
const TRACK_CACHE = 'tracks-v1';
const TRACK_CACHE_MAX = 30; // LRU bound — phone storage protection
const CORE = ['./music.html', './music.css', './music.js']; // a version without these is unusable
const EXTRA = [
  './',
  './index.html',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-192.png',
  './icons/icon-maskable-512.png',
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2' // the app can't start without it, so it has to be there offline too
];
const LIB_HOSTS = ['cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', e=>{
  e.waitUntil((async()=>{
    const c = await caches.open(CACHE);
    const get = u => c.add(new Request(u, {cache:'reload'})); // from the server, never a stale browser copy
    await Promise.all(CORE.map(get)); // fails as a whole: a half-downloaded version never goes live
    await Promise.all(EXTRA.map(u=> get(u).catch(()=>{})));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', e=>{
  e.waitUntil((async()=>{
    const keys = await caches.keys();
    await Promise.all(keys.filter(k=>k!==CACHE && k!==TRACK_CACHE).map(k=>caches.delete(k)));
    // purge stale query-versioned entries (?v=N) left by older workers
    try{
      const c = await caches.open(CACHE);
      const reqs = await c.keys();
      await Promise.all(reqs.filter(r=>r.url.includes('?v=')).map(r=>c.delete(r)));
    }catch{}
    await self.clients.claim();
  })());
});

// LRU trim helper for MP3 cache — evicts oldest entries
async function trimTrackCache(){
  try{
    const c = await caches.open(TRACK_CACHE);
    const keys = await c.keys();
    if(keys.length > TRACK_CACHE_MAX){
      const drop = keys.slice(0, keys.length - TRACK_CACHE_MAX);
      await Promise.all(drop.map(k=>c.delete(k)));
    }
  }catch{}
}

// Normalized cache key: strip token query (signed URLs expire but path is stable)
function trackKey(req){
  try{
    const u = new URL(req.url);
    return u.origin + u.pathname;
  }catch{ return req.url; }
}

// Normalized shell key: strip ?v= query so version bumps hit the same entry.
// The CACHE name itself is the version — no query-variant duplicates ever.
function shellKey(req){
  try{
    const u = new URL(req.url);
    u.search = '';
    u.hash = '';
    return u.toString();
  }catch{ return req.url; }
}

// Answer from the saved copy at once and refresh it in the background for the next start.
// The network is only waited for when there is no saved copy yet.
async function savedFirst(e, key, init){
  const c = await caches.open(CACHE);
  const hit = await c.match(key);
  const net = fetch(hit && e.request.mode==='navigate' ? key : e.request, hit ? init : undefined)
    .then(async r=>{ if(r.ok && !r.redirected) await c.put(key, r.clone()); return r; });
  if(hit){ e.waitUntil(net.catch(()=>{})); return hit; }
  try{ return await net; }
  catch(err){
    if(e.request.mode==='navigate'){ const app = await c.match('./music.html'); if(app) return app; }
    throw err;
  }
}

self.addEventListener('fetch', e=>{
  const {request} = e;
  if(request.method!=='GET') return;
  const url = new URL(request.url);
  // Supabase API/storage should be network-first (fresh tracks/queue)
  if(url.hostname.includes('supabase.co')){
    // Cache MP3s for offline — strip token from cache key so signed URL rotation doesn't invalidate
    if(url.pathname.includes('/storage/v1/object/') && url.pathname.includes('/tracks/')){
      if(request.headers.has('range')) return; // never cache partial/range — let network handle
      const key = trackKey(request);
      e.respondWith((async()=>{
        const c = await caches.open(TRACK_CACHE);
        const hit = await c.match(key);
        if(hit) return hit;
        try{
          const r = await fetch(request);
          if(r.ok && r.status===200){
            await c.put(key, r.clone());
            trimTrackCache();
          }
          return r;
        }catch(err){
          // no cached fallback and network failed → propagate
          throw err;
        }
      })());
      return;
    }
    return; // other supabase -> network only
  }
  if(LIB_HOSTS.includes(url.hostname)){ e.respondWith(savedFirst(e, request.url)); return; }
  if(url.origin!==self.location.origin) return;
  if(/\/admin(\.html)?$/.test(url.pathname)) return; // always the newest one: it can't do anything offline anyway
  e.respondWith(savedFirst(e, shellKey(request), {cache:'no-cache'}));
});
