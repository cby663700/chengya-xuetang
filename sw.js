/* WSH-OWNER-2026 · © 2026 文山·黑了黑 · 仅限本人及授权用户使用，禁止商用与二次开发 */
/* 橙芽学堂 Service Worker
   目标：网页端把「页面外壳 + 题库 + 语音/图片」全部落到设备本地，
        断网、关机、没信号时照常答题听语音。
   注意：语音缓存名固定，不跟版本号走，升级不会重下 147MB。 */
var VER = 'cy-120-v2446';
var PAUSE_CLIPS = 0;
var CORE_CACHE = 'cy-core-' + VER;
var AUD_CACHE = 'cy-aud-v1';

var CORE = [
  './',
  './index.html',
  './student.html',
  './parent.html',
  './admin.html',
  './app_ver.json',
  './ai_bank.json',
  './parent_data.json',
  './rank_data.json',
  './aud_manifest.json',
  './cloud_pkgs.json',
  './geo_cn.json',
  './img_q_data.js'
];

function preCacheDocs() {
  /* v108.5：多端并发/多页面离线。
     以前只缓存“你当前打开过的那一个页面”，家长端/管理端没打开过就永远没有缓存；
     网络一慢或断网，另一个页面就会回落到 student.html，看起来就是“只能开一个页面”。
     这里只预存 3 个轻页面（入口/家长端/管理端），不预存 2MB 的儿童端大页；
     儿童端第一次打开时按需缓存，避免家长端一安装就下载 2MB 把连接占满。 */
  var docs = ['./index.html', './parent.html', './admin.html', './geo_cn.json'];
  return caches.open(CORE_CACHE).then(function (c) {
    var i = 0;
    function one() {
      if (i >= docs.length) return Promise.resolve();
      var u = docs[i++];
      return c.match(u, { ignoreSearch: true }).then(function (hit) {
        if (hit) return null;
        return fetch(u, { cache: 'reload' }).then(function (r) {
          if (r && r.ok) return c.put(u, r.clone());
          return null;
        })['catch'](function () { return null; });
      }).then(one);
    }
    return one();
  })['catch'](function () { return null; });
}

/* v74：安装阶段只做一件事——立刻接管。
   v108.5：页面外壳改到 activate 之后串行预存，避免 install 卡住、新 SW 迟迟不激活。 */
self.addEventListener('install', function (e) {
  e.waitUntil(self.skipWaiting());
});

/* v41：先把朗读最常吃的碎片（aud16/clip 下 243 个，约 7.5MB）自助存好。
   孩子点一下、切一题，听到的都是这些碎片；不预存的话每次都要现下，
   就是「点了半天才出声」。这步在后台做，不挡页面被接管。 */
/* v48：并发从 8 降到 2。
   实测：8 路同时下 243 个语音碎片会把「同一个域名的 6 条连接」全占满，
   这期间页面再要视频、要题库，都得排队（实测一条 394KB 的视频 45 秒都没拿下来）。
   降到 2 路，留出连接给视频和其它请求，碎片慢慢补也不影响已经有的缓存。 */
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
        /* v48：页面在下载练脑视频时会让我们先停一停（t:'vid'）。
           同一台设备对着同一个域名只有 6 条连接，碎片预取哪怕只开 2 路也会分走带宽，
           实测孩子点开一条 394KB 的视频要等 60 秒。孩子要的优先。 */
        if (PAUSE_CLIPS) return new Promise(function (r) { setTimeout(r, 900); }).then(worker);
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
      /* v108.5：2 路在 iOS/老安卓同源 6 连接下仍会和页面抢带宽。
         降到 1 路，并支持页面切后台时暂停；先保证页面/家长端/管理端能打开。 */
      for (var k = 0; k < 1; k++) ps.push(worker());
      return Promise.all(ps);
    });
  })['catch'](function () { return null; });
}

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (ks) {
      /* v74：连旧版本的页面缓存也一起清掉。
         v108.5：当前版本的 CORE_CACHE 保留，activate 之后会预存 3 个轻页面；
         旧版本仍然清掉，绝不会再拿到旧页面。 */
      return Promise.all(ks.map(function (k) {
        if (k === AUD_CACHE) return null;
        if (k === CORE_CACHE) return null;
        if (k.indexOf('cy-core-') === 0 || k.indexOf('cy-page') === 0) return caches.delete(k);
        return null;
      }));
    }).then(function () {
      return self.clients.claim();
    }).then(function () {
      /* v112：老 iPad 上还可能挂着 v108.8 的儿童端旧页面，旧页面的 CY_API 仍指着 Netlify。
         新 SW 接管后把儿童端窗口重载一次，让它拿到 v110 的新页面、改走 Pages/D1。
         只在 SW 版本更换时触发一次，不会反复刷新。 */
      return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (cs) {
        cs.forEach(function (c) {
          try {
            if (c.url && c.url.indexOf('student.html') >= 0) c.navigate(c.url);
          } catch (x) { }
        });
      });
    })
  );
  e.waitUntil(preCacheDocs());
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
  /* v47：训练视频一律不拦，交给浏览器直连。
     实测踩坑：SW 用 fetch 转一手再喂给 <video>，带 Range 的请求会一直卡在
     readyState 0（播放器等到超时也不出声）。直连最稳，代价是视频不进离线缓存——
     老 iPad 那台本来就没有 Cache API，网页端联网才看，不吃亏。 */
  if (/\.(mp4|m4v|webm)$/i.test(p)) return;
  var isMedia = /\.(mp3|m4a|wav|ogg|png|jpe?g|webp|gif|svg|ico)$/i.test(p);

  if (isMedia) {
    /* 语音/图片：本地有就直接给，没有才上网并顺手存下来。
       v76：媒体请求绝不回 HTML（以前网络抖动时把 student.html 当图片/语音返回，
       结果就是「有的题没图、整体没声音」）。取不到就明确失败，交给页面自己的兜底链。 */
    /* v76：老页面引用的是 ui/zx/sayN.png，新素材是 .jpg，这里直接换源，
       免得旧缓存页面永远看不到新图。 */
    var jpgAlt = null;
    if (/\/ui\/zx\/say(5|6|7|8|9|10|11)\.png$/i.test(p)) {
      jpgAlt = req.url.replace(/\.png$/i, '.jpg');
    }
    e.respondWith(
      caches.open(AUD_CACHE).then(function (c) {
        return c.match(req, { ignoreVary: true, ignoreSearch: true }).then(function (hit) {
          if (hit) return hit;
          return fetch(req).then(function (res) {
            if (res && res.ok && res.status === 200) {
              try { c.put(req, res.clone()); } catch (x) { }
              return res;
            }
            if (jpgAlt) {
              return fetch(jpgAlt).then(function (r2) {
                if (r2 && r2.ok) { try { c.put(req, r2.clone()); } catch (x2) { } return r2; }
                return Response.error();
              })['catch'](function () { return Response.error(); });
            }
            return res;
          })['catch'](function () {
            if (jpgAlt) {
              return fetch(jpgAlt)['catch'](function () { return Response.error(); });
            }
            return Response.error();
          });
        });
      })
    );
    return;
  }

  /* v52：云端资料库的 JSON 不能走「回落到 student.html」这条路——
     拿不到就该真报错，页面据此用本机基础库，而不是把一段 HTML 当题库解析。 */
  var isData = /\/data\/(index|q|les)\.json$/.test(p);
  /* v60：目录/版本号这类 JSON 只要带 fresh=1 或 bld=，就强制走网络，绝不回落到旧缓存。
     之前家长端 ?t= 换 URL，SW 用 ignoreSearch 命中了旧 parent_data.json，
     结果学段/册/课全是空的。 */
  var isCatalog = isData || /parent_data\.json$/.test(p) || /app_ver\.json$/.test(p);
  var forceNew = /(?:fresh=1|bld=)/.test(url.search);
  if (isCatalog && forceNew) {
    e.respondWith(
      withTimeout(req, 12000).then(function (res) { return res; })['catch'](function () {
        return new Response('{"offline":1}', { status: 503,
          headers: { 'Content-Type': 'application/json;charset=utf-8' } });
      })
    );
    return;
  }

  /* v75：老 iPad 提速——页面改成「缓存优先 + 后台静默更新」。
     以前每次启动都先等 4.7MB 的网络回包（22 秒超时），平板打开就是白屏转圈。
     现在命中缓存立刻出页面（几十毫秒），同时在后台把新页面拉下来覆盖缓存，
     下次启动就是新版；带 bld= / fresh=1 的请求（一键修复、启动修复页跳转）仍强制走网络。 */
  function netGet(ms) {
    return withTimeout(req, ms).then(function (res) {
      if (res && res.ok && res.status === 200) {
        try {
          caches.open(CORE_CACHE).then(function (c) { c.put(req, res.clone()); });
        } catch (x) { }
      }
      return res;
    });
  }
  var isDoc = !/\.json$/.test(p) && !isData && !/parent_data\.json$/.test(p) && !/app_ver\.json$/.test(p);
  function isKidDoc(p) {
    return p === '' || p === '/' || p === './' || /\/index\.html$/.test(p) || /\/student\.html$/.test(p);
  }
  function docOffline() {
    return new Response(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>这个页面还没缓存</title>' +
      '<body style="font-family:-apple-system,PingFang SC,Microsoft YaHei,sans-serif;background:#eef3fb;color:#16233b;padding:28px;line-height:1.7">' +
      '<h3 style="margin:0 0 10px">这个页面本机还没有存过</h3>' +
      '<p>你打开的是家长端/管理端，但当前设备只缓存过儿童端。联网后重新打开一次这个页面，就会自动存到本机，以后断网也能直接进。</p>' +
      '<p style="color:#6b7a95">不需要清缓存，也不需要只开一个页面；每个端都会独立缓存。</p>' +
      '</body>',
      { status: 503, headers: { 'Content-Type': 'text/html;charset=utf-8' } }
    );
  }
  if (isDoc && !forceNew && (req.mode === 'navigate' || /\.html$/.test(p) || p === './' || p === '/' || p === '')) {
    e.respondWith(
      caches.match(req, { ignoreSearch: true }).then(function (hit) {
        if (hit) {
          /* v108.5：2MB 的儿童端大页命中缓存后不再每次都在后台重下。
             以前每打开一次儿童端，后台就重拉 2MB；同一台设备再开家长端/管理端，
             页面请求排在后面，表现就是“开着一个页面，别的页面进不去”。
             儿童端更新走 app_ver.json 的 bld= / fresh=，这里不再无脑重拉。 */
          /* v108.7：家长端/管理端改成网络优先。
             以前命中缓存就直接把旧 parent.html 交给页面，只在后台偷偷更新，
             用户会一直看到旧二维码、旧布局、旧同步逻辑。 */
          if (isKidDoc(p)) return hit;
          return netGet(22000).then(function (res) {
            return res;
          }).catch(function () {
            return hit;
          });
        }
        return netGet(22000)
          .catch(function () { return netGet(14000); })
          .catch(function () {
            /* v108.5：绝不再把 parent.html / admin.html 回落成 student.html。
               以前这一回落会让人以为“另一个页面打不开/打开还是儿童端”。 */
            if (isKidDoc(p)) {
              return caches.match('./student.html').then(function (h2) {
                return h2 || docOffline();
              });
            }
            return caches.match(req, { ignoreSearch: true }).then(function (h2) {
              return h2 || docOffline();
            });
          });
      })
    );
    return;
  }
  e.respondWith(
    netGet(isCatalog ? 10000 : 22000)
      .catch(function () { return netGet(isCatalog ? 8000 : 14000); })
      .catch(function () {
        return caches.match(req, { ignoreSearch: true }).then(function (hit) {
          if (hit) return hit;
          if (isData) return Response.error();
          return caches.match('./student.html').then(function (h2) {
            return h2 || new Response('offline', { status: 503, headers: { 'Content-Type': 'text/plain;charset=utf-8' } });
          });
        });
      })
  );
});

self.addEventListener('message', function (e) {
  var d = e.data || {};
  if (d.t === 'skipWaiting') { try { self.skipWaiting(); } catch (x) { } }
  if (d.t === 'vid' || d.t === 'pause') { PAUSE_CLIPS = d.v ? 1 : 0; }
});

