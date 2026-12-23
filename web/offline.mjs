// A complete app shell, never messages, offers, game inputs or wallet data.
// The server tags this worker with the hash of the files and genesis it serves.
const cacheName='worldchain-shell-'+self.location.search;
const files=['/','/genesis','/info','/arcade.css','/world.wasm',
  ...['world','checkpoint','runtime','client','ui','arcade','catalog','studio','wallet','rollback','pong','account','view','rooms'].map(n=>'/'+n+'.mjs')];
self.addEventListener('install',e=>e.waitUntil((async()=>{
  const cache=await caches.open(cacheName);
  await cache.addAll(files);
  await self.skipWaiting();
})()));
self.addEventListener('activate',e=>e.waitUntil((async()=>{
  for(const k of await caches.keys())if(k.startsWith('worldchain-shell-')&&k!==cacheName)await caches.delete(k);
  await self.clients.claim();
})()));
self.addEventListener('fetch',e=>{
  const {request}=e, url=new URL(request.url);
  if(request.method!=='GET'||url.origin!==location.origin||url.search||!files.includes(url.pathname))return;
  if (!['/genesis', '/info', '/world.wasm'].includes(url.pathname)) {
    e.respondWith(caches.open(cacheName).then(cache => cache.match(request, {ignoreVary:true})).then(r => r ?? Response.error()));
    return;
  }
  e.respondWith(fetch(request).catch(async()=>{
    const cached=await (await caches.open(cacheName)).match(request,{ignoreVary:true});
    if(cached&&url.pathname==='/info'){
      return Response.json({...await cached.json(),offline:true});
    }
    return cached??Response.error();
  }));
});
