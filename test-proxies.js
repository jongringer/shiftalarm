/**
 * test-proxies.js
 * 서울시 실시간 대중교통 공공 API(HTTP 전용)를 웹(HTTPS)에서 받아오기 위한
 * HTTPS 릴레이 목록을 실제로 호출해 보는 진단 스크립트.
 *
 *   node test-proxies.js
 *
 * js/transit-relay.js 의 RELAYS 목록과 동일한 순서로 검사합니다.
 */
const subwayKey = '476a79484b6a6f6e3833504f4f6d4e';
const busKey = '0f40f3c7a3220ef7d0f45825f4364e47d05d10fa087632a03db7c8c2222aae63';

const subwayUrl = `http://swopenAPI.seoul.go.kr/api/subway/${subwayKey}/json/realtimeStationArrival/0/10/${encodeURIComponent('선유도')}`;
const busUrl = `http://ws.bus.go.kr/api/rest/stationinfo/getStationByUid?serviceKey=${busKey}&arsId=15154&resultType=json`;

const RELAYS = [
  { id: 'cors.dev', build: u => `https://proxy.cors.dev/${u}` },
  { id: 'allorigins', build: u => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}` },
  { id: 'codetabs', build: u => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(u)}` },
  { id: 'cors.lol', build: u => `https://api.cors.lol/?url=${encodeURIComponent(u)}` }
];

function bust(u) {
  return u + (u.includes('?') ? '&' : '?') + '_rt=' + Date.now();
}

async function testFetch(label, url, timeout = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const started = Date.now();
  try {
    const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
    const text = await res.text();
    const ms = Date.now() - started;
    let data = null;
    try { data = JSON.parse(text); } catch (e) {}
    const ok = !!data && (Array.isArray(data?.realtimeArrivalList) || !!data?.msgBody);
    console.log(`${ok ? '✅' : '❌'} ${label.padEnd(14)} ${res.status} ${ms}ms ${ok ? '(JSON OK)' : '(no data)'}`);
    return ok;
  } catch (err) {
    console.log(`❌ ${label.padEnd(14)} FAILED: ${err.message}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function run() {
  for (const [name, target] of [['지하철 실시간', subwayUrl], ['버스 도착정보', busUrl]]) {
    console.log(`\n--- ${name} 릴레이 검사 ---`);
    const url = bust(target);
    for (const relay of RELAYS) {
      await testFetch(relay.id, relay.build(url));
    }
  }
  console.log('\n※ 첫 번째로 성공하는 릴레이를 브라우저가 자동 선택합니다. (js/transit-relay.js)');
}

run();
