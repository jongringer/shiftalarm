/**
 * transit-relay.js
 * ------------------------------------------------------------------
 * 서울시 실시간 대중교통 공공 API(버스도착정보 ws.bus.go.kr, 지하철 실시간
 * swopenapi.seoul.go.kr)는 HTTPS를 제공하지 않는 HTTP 전용 서버입니다.
 *
 * - 안드로이드 앱(Capacitor): CapacitorHttp 네이티브 통신으로 직결 성공
 * - 웹(HTTPS 배포, https://kbs-4shift-5855.surge.sh): Mixed Content 차단
 *   → HTTPS 릴레이(프록시)를 반드시 거쳐야 실시간 데이터를 받을 수 있음
 *
 * 이 모듈은 그 릴레이 연결을 한 곳에서 관리합니다.
 *   1) 여러 HTTPS 릴레이를 병렬 경쟁(레이스)시켜 가장 빠른 성공 응답을 사용
 *   2) 성공/실패 이력을 localStorage에 기록해 다음 호출 때 빠른 릴레이를 먼저 시도
 *   3) 릴레이 캐시(allorigins 등 5분 캐시)를 피하기 위해 타임스탬프 파라미터 부착
 *   4) 전부 실패해도 마지막 정상 수신값을 반환해 전광판이 시간표로 되돌아가지 않게 함
 * ------------------------------------------------------------------
 */
(function (global) {
  'use strict';

  // ── 사용 가능한 HTTPS 릴레이 목록 (위에서부터 우선순위) ──────────────
  var RELAYS = [
    {
      id: 'cors.dev',
      label: 'cors.dev',
      build: function (u) { return 'https://proxy.cors.dev/' + u; }
    },
    {
      id: 'allorigins',
      label: 'allorigins',
      build: function (u) { return 'https://api.allorigins.win/raw?url=' + encodeURIComponent(u); }
    },
    {
      id: 'codetabs',
      label: 'codetabs',
      build: function (u) { return 'https://api.codetabs.com/v1/proxy?quest=' + encodeURIComponent(u); }
    },
    {
      id: 'cors.lol',
      label: 'cors.lol',
      build: function (u) { return 'https://api.cors.lol/?url=' + encodeURIComponent(u); }
    }
  ];

  var HEALTH_KEY = 'shift_transit_relay_health_v1';
  var LASTGOOD_PREFIX = 'shift_transit_lastgood_v1_';
  var LASTGOOD_TTL = 20 * 60 * 1000; // 20분까지는 마지막 정상값 유지

  var health = loadHealth();
  var inflight = new Map();      // 동일 URL 동시 요청 중복 방지
  var lastMeta = { relay: null, at: 0, url: null, ok: false };

  function loadHealth() {
    try {
      var raw = JSON.parse(localStorage.getItem(HEALTH_KEY) || '{}');
      return (raw && typeof raw === 'object') ? raw : {};
    } catch (e) { return {}; }
  }
  function saveHealth() {
    try { localStorage.setItem(HEALTH_KEY, JSON.stringify(health)); } catch (e) {}
  }
  function entry(id) {
    if (!health[id]) health[id] = { ok: 0, fail: 0, lastOk: 0, lastFail: 0, lastMs: 0 };
    return health[id];
  }
  function markOk(id, ms) {
    var h = entry(id); h.ok++; h.lastOk = Date.now(); h.lastMs = ms || 0; saveHealth();
  }
  function markFail(id) {
    var h = entry(id); h.fail++; h.lastFail = Date.now(); saveHealth();
  }
  function relayScore(id) {
    var h = health[id];
    if (!h) return 500;                                  // 미사용 릴레이는 중간 순위
    var s = (h.ok || 0) * 10 - (h.fail || 0) * 18;       // 성공 가점 / 실패 감점
    if (h.lastFail > (h.lastOk || 0)) s -= 25;           // 최근에 실패했으면 뒤로
    var ms = h.lastMs || 3000;
    s += Math.max(0, (3000 - Math.min(ms, 6000)) / 300); // 빠른 릴레이 가점
    return s;
  }
  function orderedRelays() {
    return RELAYS.slice().sort(function (a, b) { return relayScore(b.id) - relayScore(a.id); });
  }

  // ── HTTP 컨텍스트 판별 ────────────────────────────────────────────────
  // https 페이지에서는 http:// 직접 호출이 Mixed Content로 원천 차단되므로 릴레이 사용.
  // 안드로이드 앱(window.Capacitor)은 CapacitorHttp가 네이티브로 대신 호출해 준다.
  function canCallDirect() {
    try {
      if (global.Capacitor) return true;
      if (global.location && global.location.protocol === 'http:') return true;
    } catch (e) {}
    return false;
  }

  function bustCache(url) {
    var sep = url.indexOf('?') >= 0 ? '&' : '?';
    return url + sep + '_rt=' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function parseJsonLoose(text) {
    if (!text) throw new Error('empty');
    var t = String(text).trim();
    try { return JSON.parse(t); } catch (e) {}
    // 일부 릴레이가 JSON을 감싸서 돌려주는 경우 본문만 추출
    var start = t.indexOf('{');
    var end = t.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(t.slice(start, end + 1)); } catch (e) {}
    }
    throw new Error('not-json');
  }

  function fetchWithTimeout(url, ms) {
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, ms);
    var started = Date.now();
    return fetch(url, { cache: 'no-store', signal: controller.signal, redirect: 'follow' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text().then(function (txt) {
          return { data: parseJsonLoose(txt), ms: Date.now() - started };
        });
      })
      .finally(function () { clearTimeout(timer); });
  }

  // 릴레이 동시 요청 제한 (cors.dev 등이 버스트에 지연되는 것을 방지)
  var MAX_CONCURRENT = 4;
  var activeFetches = 0;
  var waitQueue = [];

  function acquireSlot() {
    return new Promise(function (resolve) {
      function grant() {
        activeFetches++;
        var released = false;
        resolve(function () {
          if (released) return;
          released = true;
          activeFetches--;
          pumpQueue();
        });
      }
      if (activeFetches < MAX_CONCURRENT) grant();
      else waitQueue.push(grant);
    });
  }
  function pumpQueue() {
    while (activeFetches < MAX_CONCURRENT && waitQueue.length) {
      var grant = waitQueue.shift();
      grant();
    }
  }

  // 릴레이 병렬 레이스 (hedged request)
  //  - 1순위 릴레이를 먼저 보내고, 응답이 늦으면 2.5초·5초·7초 간격으로 예비 릴레이 투입
  //  - 한 개라도 유효한 응답을 주면 즉시 채택하고 나머지 요청은 중단
  //  - 전부 실패하면 null
  function raceRelays(target, validate, timeout) {
    var list = orderedRelays();
    var delays = [0, 2500, 5000, 7000];
    return new Promise(function (resolve) {
      var settled = false;
      var started = 0;
      var failed = 0;
      var controllers = [];

      function finish(value) {
        if (settled) return;
        settled = true;
        controllers.forEach(function (ac) { try { ac.abort(); } catch (e) {} });
        resolve(value);
      }
      function checkEmpty() {
        if (!settled && started === list.length && failed >= started) finish(null);
      }

      list.forEach(function (relay, idx) {
        var delay = (delays[idx] != null) ? delays[idx] : 7000;
        setTimeout(function () {
          if (settled) return;
          started++;
          acquireSlot().then(function (release) {
            if (settled) { release(); failed++; checkEmpty(); return; }
            var ac = new AbortController();
            controllers.push(ac);
            var t0 = Date.now();
            var killer = setTimeout(function () { try { ac.abort(); } catch (e) {} }, timeout);
            fetch(relay.build(target), { cache: 'no-store', signal: ac.signal, redirect: 'follow' })
              .then(function (res) {
                if (!res.ok) throw new Error('HTTP ' + res.status);
                return res.text();
              })
              .then(function (txt) {
                var data = parseJsonLoose(txt);
                if (!validate(data)) throw new Error('shape');
                markOk(relay.id, Date.now() - t0);
                finish({ data: data, relay: relay.id, cached: false, ageMs: 0 });
              })
              .catch(function () {
                markFail(relay.id);
              })
              .then(function () {
                clearTimeout(killer);
                release();
                failed++;
                checkEmpty();
              });
          });
        }, delay);
      });
    });
  }

  function saveLastGood(key, data) {
    try {
      localStorage.setItem(LASTGOOD_PREFIX + key, JSON.stringify({ t: Date.now(), data: data }));
    } catch (e) {}
  }
  function loadLastGood(key) {
    try {
      var v = JSON.parse(localStorage.getItem(LASTGOOD_PREFIX + key) || 'null');
      if (v && v.data && (Date.now() - v.t) < LASTGOOD_TTL) return v;
    } catch (e) {}
    return null;
  }

  /**
   * 실시간 JSON 수신 (직결 → 릴레이 경쟁 → 마지막 정상값)
   * @param {string} directUrl 원본 http API 주소
   * @param {object} options { validate, timeout, lastGoodKey, allowDirect }
   * @returns {Promise<{data:any, relay:string, cached:boolean, ageMs:number}|null>}
   */
  function fetchJson(directUrl, options) {
    options = options || {};
    var validate = options.validate || function () { return true; };
    var timeout = options.timeout || 6500;
    var lastGoodKey = options.lastGoodKey || null;
    var allowDirect = (options.allowDirect !== false) && canCallDirect();

    var dedupeKey = directUrl + '|' + (allowDirect ? 'd' : 'p');
    if (inflight.has(dedupeKey)) return inflight.get(dedupeKey);

    var task = (async function () {
      // 1) 직접 호출 (앱/HTTP 환경)
      if (allowDirect) {
        try {
          var direct = await fetchWithTimeout(directUrl, Math.min(timeout, 4500));
          if (validate(direct.data)) {
            var directResult = { data: direct.data, relay: 'direct', cached: false, ageMs: 0 };
            lastMeta = { relay: 'direct', at: Date.now(), url: directUrl, ok: true };
            if (lastGoodKey) saveLastGood(lastGoodKey, direct.data);
            return directResult;
          }
        } catch (e) { /* 릴레이로 진행 */ }
      }

      // 2) HTTPS 릴레이 병렬 레이스 (상위 2개 동시 → 나머지 순차 추가 투입)
      var won = await raceRelays(bustCache(directUrl), validate, timeout);
      if (won) {
        lastMeta = { relay: won.relay, at: Date.now(), url: directUrl, ok: true };
        if (lastGoodKey) saveLastGood(lastGoodKey, won.data);
        return won;
      }

      // 3) 모든 경로 실패 → 마지막 정상 수신값 (시간표로 되돌아가지 않도록)
      if (lastGoodKey) {
        var last = loadLastGood(lastGoodKey);
        if (last) {
          lastMeta = { relay: 'cache', at: Date.now(), url: directUrl, ok: false };
          return { data: last.data, relay: 'cache', cached: true, ageMs: Date.now() - last.t };
        }
      }
      lastMeta = { relay: null, at: Date.now(), url: directUrl, ok: false };
      return null;
    })();

    inflight.set(dedupeKey, task);
    task.then(
      function () { inflight.delete(dedupeKey); },
      function () { inflight.delete(dedupeKey); }
    );
    return task;
  }

  // 릴레이 진단 (전광판 상태 표시 / 디버그 패널용)
  async function diagnose(testUrl) {
    var target = bustCache(testUrl);
    var rows = [];
    for (var i = 0; i < RELAYS.length; i++) {
      var relay = RELAYS[i];
      var started = Date.now();
      try {
        var r = await fetchWithTimeout(relay.build(target), 6000);
        rows.push({ id: relay.id, ok: true, ms: Date.now() - started, bytes: JSON.stringify(r.data).length });
      } catch (e) {
        rows.push({ id: relay.id, ok: false, ms: Date.now() - started, error: String(e && e.message || e) });
      }
    }
    return rows;
  }

  function status() {
    return {
      relays: orderedRelays().map(function (r) {
        var h = health[r.id] || {};
        return { id: r.id, ok: h.ok || 0, fail: h.fail || 0, lastOk: h.lastOk || 0, lastMs: h.lastMs || 0 };
      }),
      last: lastMeta,
      directAllowed: canCallDirect(),
      protocol: (global.location && global.location.protocol) || ''
    };
  }

  global.TransitNet = {
    fetchJson: fetchJson,
    relayBuilders: function () { return orderedRelays().map(function (r) { return r.build; }); },
    diagnose: diagnose,
    status: status,
    bustCache: bustCache
  };

  // ── ?rttest=1 로 열면 릴레이 연결 상태를 화면 하단에 표시 (진단용) ──
  function mountDiagPanel() {
    try {
      if (!/rttest=1/.test(global.location.search)) return;
      var box = document.createElement('div');
      box.id = 'transitRelayDiag';
      box.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:999999;background:#0f172a;color:#e2e8f0;font:12px/1.5 monospace;padding:10px 12px;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.35);white-space:pre-wrap;max-height:45vh;overflow:auto;';
      box.textContent = '실시간 릴레이 진단 중...';
      document.body.appendChild(box);
      var testUrl = 'http://swopenapi.seoul.go.kr/api/subway/476a79484b6a6f6e3833504f4f6d4e/json/realtimeStationArrival/0/5/' + encodeURIComponent('선유도');
      diagnose(testUrl).then(function (rows) {
        var lines = rows.map(function (r) {
          return (r.ok ? '✅ ' : '❌ ') + r.id.padEnd(12, ' ') + (r.ok ? (String(r.ms) + 'ms ' + r.bytes + 'B') : (r.error || 'fail'));
        });
        box.textContent = 'HTTPS 릴레이 진단 (' + new Date().toLocaleTimeString('ko-KR') + ')\n' + lines.join('\n');
      });
    } catch (e) {}
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountDiagPanel);
  } else {
    mountDiagPanel();
  }
})(typeof window !== 'undefined' ? window : this);
