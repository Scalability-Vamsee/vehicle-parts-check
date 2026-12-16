// Trace & Hunter was retired on 17 Dec 2026.
// This worker replaces the old one on phones that installed the Hunter app:
// it deletes the app's offline copies, unregisters itself and reloads open Hunter tabs,
// so they show the retirement notice. It caches nothing and handles no requests.
self.addEventListener('install', function(){ self.skipWaiting(); });

self.addEventListener('activate', function(e){
  e.waitUntil(
    caches.keys()
      .then(function(keys){ return Promise.all(keys.filter(function(k){ return k.indexOf('trace-hunter')===0; }).map(function(k){ return caches.delete(k); })); })
      .then(function(){ return self.registration.unregister(); })
      .then(function(){ return self.clients.matchAll({type:'window'}); })
      .then(function(clients){
        clients.forEach(function(c){ if(/trace-(hunter|ho)\.html/.test(c.url)) c.navigate(c.url); });
      })
      .catch(function(){})
  );
});
