/* 橙芽学堂 Service Worker
   目标：网页端把「页面外壳 + 题库 + 语音/图片」全部落到设备本地，
        断网、关机、没信号时照常答题听语音。
   注意：语音缓存名固定，不跟版本号走，升级不会重下 147MB。 */
var VER = 'cy-47-1';
var CORE_CACHE = 'cy-core-' + VER;
var AUD_CACHE = 'cy-aud-v1';

var CORE = [
  './',
  './index.html',
  './student.html',
  './parent.html',
  './app_ver.json',
  './ai_bank.json',
  './parent_data.json',
  './aud_manifest.json'
];

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CORE_CACHE).then(function (c) {
      return Promise.all(CORE.map(function (u) {
        return c.add(new Request(u, { cache: 'reload' })).catch(function () { return null; });
      }));
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

/* v41：先把朗读最常吃的碎片（aud16/clip 下 243 个，约 7.5MB）自助存好。
   孩子点一下、切一题，听到的都是这些碎片；不预存的话每次都要现下，
   就是「点了半天才出声」。这步在后台做，不挡页面被接管。 */
function precacheClips() {
  /* v44：iOS 的 Cache Storage 配额紧，音频统一走页面的本机库（IndexedDB），
     这里再往里塞 7.5MB 会把页面外壳挤掉，所以 iOS 跳过。 */
  var ua = (self.navigator && self.navigator.userAgent) || '';
  if (/iPad|iPhone|iPod/.test(ua)) return Promise.resolve(null);
  return fetch('aud_manifest.json', { cache: 'no-store' }).then(function (r) {
    return r.json();
  }).then(function (j) {
    var list = (j.files || []).filter(function (f) { return f.p.indexOf('aud16/clip/') === 0; });
    return caches.open(AUD_CACHE).then(function (c) {
      var i = 0;
      function worker() {
        if (i >= list.length) return Promise.resolve();
        var f = list[i++];
        return c.match(f.p, { ignoreVary: true }).then(function (hit) {
          if (hit) return null;
          return fetch(f.p).then(function (res) {
            if (res && res.ok) return c.put(f.p, res.clone());
            return null;
          })['catch'](function () { return null; });
        }).then(worker);
      }
      var ps = [];
      for (var k = 0; k < 8; k++) ps.push(worker());
      return Promise.all(ps);
    });
  })['catch'](function () { return null; });
}

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (ks) {
      return Promise.all(ks.map(function (k) {
        if (k === CORE_CACHE || k === AUD_CACHE) return null;
        if (k.indexOf('cy-core-') === 0) return caches.delete(k);
        return null;
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
  e.waitUntil(precacheClips());
});

function withTimeout(req, ms) {
  return new Promise(function (resolve, reject) {
    var done = false;
    var t = setTimeout(function () {
      if (!done) { done = true; reject(new Error('timeout')); }
    }, ms);
    fetch(req).then(function (res) {
      if (!done) { done = true; clearTimeout(t); resolve(res); }
    }).catch(function (err) {
      if (!done) { done = true; clearTimeout(t); reject(err); }
    });
  });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;

  var url;
  try { url = new URL(req.url); } catch (err) { return; }

  /* 跨域（云端函数 chengya-api.netlify.app）交给页面自己处理：
     页面已经在 localStorage 里存了本机数据，带补传队列，不在这里拦。 */
  if (url.origin !== self.location.origin) return;

  var p = url.pathname;
  var isMedia = /\.(mp3|m4a|wav|ogg|png|jpe?g|webp|gif|svg|ico)$/i.test(p);
  /* v47：练脑训练片也算媒体。大文件（>2MB）只走网络不落盘，
     免得把 iOS 那点配额挤满，把页面外壳挤掉。 */
  var isVid = /\.(mp4|m4v|webm)$/i.test(p);

  if (isMedia || isVid) {
    /* 语音/图片：本地有就直接给，没有才上网并顺手存下来 */
    e.respondWith(
      caches.open(AUD_CACHE).then(function (c) {
        return c.match(req, { ignoreVary: true, ignoreSearch: true }).then(function (hit) {
          if (hit) return hit;
          return fetch(req).then(function (res) {
            if (res && res.ok && res.status === 200) {
              var _sz = 0;
              try { _sz = parseInt(res.headers.get('content-length') || '0', 10) || 0; } catch (xe) { _sz = 0; }
              /* 视频只在 2MB 以内才存，大的一条 7MB，存进去会挤掉外壳 */
              if (!isVid || (_sz > 0 && _sz <= 2097152)) {
                try { c.put(req, res.clone()); } catch (x) { }
              }
            }
            return res;
          });
        });
      })
    );
    return;
  }

  /* 页面与 JSON：先网后缓存，4.5 秒没回来就用本地那份 */
  e.respondWith(
    withTimeout(req, 4500).then(function (res) {
      if (res && res.ok && res.status === 200) {
        try {
          caches.open(CORE_CACHE).then(function (c) { c.put(req, res.clone()); });
        } catch (x) { }
      }
      return res;
    }).catch(function () {
      return caches.match(req, { ignoreSearch: true }).then(function (hit) {
        if (hit) return hit;
        return caches.match('./student.html');
      });
    })
  );
});

self.addEventListener('message', function (e) {
  var d = e.data || {};
  if (d.t === 'skipWaiting') { try { self.skipWaiting(); } catch (x) { } }
});
