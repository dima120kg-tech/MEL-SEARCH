const C='mel-search-v8',A=['./','index.html','app.js','parser.js','manifest.json','pdf.min.js','pdf.worker.min.js','icon-192.png','icon-512.png','apple-touch-icon.png','favicon.ico'];
self.addEventListener('install',e=>e.waitUntil(caches.open(C).then(c=>c.addAll(A.map(u=>new Request(u,{cache:'reload'})))).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(n=>n.startsWith('mel-search-')&&n!==C).map(n=>caches.delete(n)))).then(()=>self.clients.claim())));
// Whole app is precached, so it opens instantly and without a network. Change C to ship an update.
self.addEventListener('fetch',e=>{if(e.request.method==='GET')e.respondWith(caches.open(C).then(c=>c.match(e.request,{ignoreSearch:true})).then(r=>r||fetch(e.request)))});
