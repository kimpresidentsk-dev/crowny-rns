const http = require('http');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const os = require('os');

// ═══════════════════════════════════════════════════════════════
// CrownyOS RNS (Resolution Name Service) Server v1.0
//
// 구조:
//   [1] RNS 서버 (포트 53)  — .crowny / .kps 도메인 해석
//   [2] 게이트웨이 (포트 80/7300) — 도메인 라우팅 + 서비스 프록시
//   [3] 도메인 레지스트리 DB — 도메인 등록/조회/관리
//   [4] CTP 엔진 — 3진 패킷 + TritML 서빙
//   [5] 번역 엔진 — TritML → HTML (기존 브라우저용)
//   [6] 내장 서비스들 — home.crowny, medical.crowny 등
//
// TLD:
//   .crowny — 크라우니 일반 웹서비스
//   .kps    — 공공 서비스 (Korea Public Service)
// ═══════════════════════════════════════════════════════════════

const WEB_PORT = process.env.PORT || 7300;
const DATA_DIR = path.join(__dirname, 'data');
const PAGES_DIR = path.join(__dirname, 'pages');
const SERVICES_DIR = path.join(__dirname, 'services');

for (const d of [DATA_DIR, PAGES_DIR, SERVICES_DIR])
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });

function getLocalIP() {
  const nets = os.networkInterfaces();
  for (const k of Object.keys(nets))
    for (const n of nets[k])
      if (n.family === 'IPv4' && !n.internal) return n.address;
  return '127.0.0.1';
}
const LOCAL_IP = getLocalIP();

// ═══════════════════════════════════════
// [1] 도메인 레지스트리 DB
// ═══════════════════════════════════════
const registry = {
  domains: {},

  load() {
    const f = path.join(DATA_DIR, 'rns-registry.json');
    if (fs.existsSync(f)) {
      this.domains = JSON.parse(fs.readFileSync(f, 'utf8'));
    } else {
      // 기본 도메인 등록
      this.seedDefaults();
    }
  },

  save() {
    fs.writeFileSync(path.join(DATA_DIR, 'rns-registry.json'), JSON.stringify(this.domains, null, 2));
  },

  seedDefaults() {
    const now = new Date().toISOString();
    // .crowny 도메인
    this.register('home.crowny',    { type: 'page', page: 'home',       title: 'CrownyOS 홈',      owner: 'system', desc: '크라우니 메인 페이지' }, now);
    this.register('medical.crowny', { type: 'page', page: 'medical',    title: '의료 모니터링',     owner: 'system', desc: '3상태 바이탈 모니터링' }, now);
    this.register('demo.crowny',    { type: 'page', page: 'demo',       title: '3진 기술 데모',     owner: 'system', desc: '균형3진법 데모' }, now);
    this.register('db.crowny',      { type: 'service', service: 'db',   title: 'CrownyDB 콘솔',    owner: 'system', desc: '3진 데이터베이스' }, now);
    this.register('rns.crowny',     { type: 'service', service: 'rns',  title: 'RNS 관리',         owner: 'system', desc: '도메인 레지스트리 관리' }, now);
    this.register('studio.crowny',  { type: 'service', service: 'studio', title: 'TritML 스튜디오', owner: 'system', desc: 'TritML 페이지 제작 도구' }, now);

    // .kps 도메인 (공공 서비스)
    this.register('health.kps',     { type: 'page', page: 'kps-health',   title: '공공 건강정보',   owner: 'gov',    desc: '국민 건강 모니터링' }, now);
    this.register('weather.kps',    { type: 'page', page: 'kps-weather',  title: '기상 정보',       owner: 'gov',    desc: '3상태 기상 서비스' }, now);
    this.register('emergency.kps',  { type: 'page', page: 'kps-emergency',title: '응급 서비스',     owner: 'gov',    desc: '119/112 연동 서비스' }, now);

    this.save();
  },

  register(domain, info, created) {
    this.domains[domain] = {
      ...info,
      domain,
      ip: LOCAL_IP,
      port: WEB_PORT,
      created: created || new Date().toISOString(),
      active: true,
      hits: 0,
    };
    this.save();
    return this.domains[domain];
  },

  resolve(domain) {
    // 정확한 매칭
    if (this.domains[domain]) {
      this.domains[domain].hits++;
      this.save();
      return this.domains[domain];
    }
    // 와일드카드: *.crowny → home.crowny
    if (domain.endsWith('.crowny') || domain.endsWith('.kps')) {
      return { type: 'redirect', target: 'home.crowny', ip: LOCAL_IP, port: WEB_PORT };
    }
    return null;
  },

  list(tld) {
    const result = [];
    for (const [k, v] of Object.entries(this.domains)) {
      if (!tld || k.endsWith('.' + tld)) result.push(v);
    }
    return result.sort((a, b) => a.domain.localeCompare(b.domain));
  },

  remove(domain) {
    if (this.domains[domain]) {
      delete this.domains[domain];
      this.save();
      return true;
    }
    return false;
  }
};
registry.load();

// ═══════════════════════════════════════
// [2] RNS DNS 서버 (포트 53)
// ═══════════════════════════════════════
function startRNS() {
  const dns = dgram.createSocket('udp4');

  dns.on('message', (msg, rinfo) => {
    try {
      const id = msg.readUInt16BE(0);
      let offset = 12, domain = '';
      while (offset < msg.length) {
        const len = msg[offset]; if (len === 0) { offset++; break; }
        if (domain.length > 0) domain += '.';
        domain += msg.slice(offset + 1, offset + 1 + len).toString('ascii');
        offset += 1 + len;
      }
      offset += 4;

      // .crowny 또는 .kps 도메인?
      if (domain.endsWith('.crowny') || domain.endsWith('.kps') || domain === 'crowny') {
        const entry = registry.resolve(domain);
        const ip = entry ? (entry.ip || LOCAL_IP) : LOCAL_IP;

        const resp = Buffer.alloc(offset + 16);
        msg.copy(resp, 0, 0, offset);
        resp.writeUInt16BE(0x8180, 2);
        resp.writeUInt16BE(1, 6);
        resp.writeUInt16BE(0, 8);
        resp.writeUInt16BE(0, 10);
        let o = offset;
        resp.writeUInt16BE(0xC00C, o);
        resp.writeUInt16BE(1, o + 2);
        resp.writeUInt16BE(1, o + 4);
        resp.writeUInt32BE(60, o + 6);
        resp.writeUInt16BE(4, o + 10);
        ip.split('.').forEach((p, i) => { resp[o + 12 + i] = parseInt(p); });
        dns.send(resp.slice(0, o + 16), rinfo.port, rinfo.address);
        console.log(`  RNS: ${domain} → ${ip}`);
      } else {
        // 일반 도메인 → Google DNS 포워딩
        const px = dgram.createSocket('udp4');
        px.send(msg, 53, '8.8.8.8');
        px.on('message', r => { dns.send(r, rinfo.port, rinfo.address); px.close(); });
        setTimeout(() => { try { px.close(); } catch (e) { } }, 3000);
      }
    } catch (e) { /* ignore */ }
  });

  dns.on('error', err => {
    if (err.code === 'EACCES') console.log('  ⚠️  RNS DNS: sudo 필요 (포트 53)');
    else console.log('  RNS DNS 에러:', err.message);
  });

  try {
    dns.bind(53, '0.0.0.0', () => console.log('  ✅ RNS DNS 서버 (포트 53)'));
  } catch (e) { console.log('  ⚠️  DNS 바인드 실패'); }
}

// ═══════════════════════════════════════
// [3] 3진 엔진 + CrownyDB
// ═══════════════════════════════════════
function intToTrits(n, w) { w = w || 6; if (n === 0) return new Array(w).fill(0); const t = []; let v = n; while (v !== 0 && t.length < w) { let r = ((v % 3) + 3) % 3; if (r === 2) { r = -1; v++; } t.push(r); v = Math.floor(v / 3); } while (t.length < w) t.push(0); return t.reverse(); }
function strToTrits(s) { const t = []; for (const b of Buffer.from(s, 'utf8')) t.push(...intToTrits(b, 6)); return t; }
function createPacket(type, payload) { const pt = strToTrits(typeof payload === 'string' ? payload : JSON.stringify(payload)); return [1, 0, -1, 1, ...intToTrits(type, 6), ...intToTrits(pt.length, 12), ...pt, -1, 0, 1, -1]; }

const db = {
  cubes: {},
  load() { const f = path.join(DATA_DIR, 'crownydb.json'); if (fs.existsSync(f)) this.cubes = JSON.parse(fs.readFileSync(f, 'utf8')); },
  save() { fs.writeFileSync(path.join(DATA_DIR, 'crownydb.json'), JSON.stringify(this.cubes, null, 2)); },
  execute(cql) {
    const cmd = cql.trim().toUpperCase();
    if (cmd.startsWith('CREATE CUBE')) { const m = cql.match(/CREATE CUBE (\w+)\s*\((.+)\)/i); if (!m) return { ok: false, msg: '구문 오류' }; this.cubes[m[1]] = { columns: m[2].split(',').map(c => c.trim().split(/\s+/)[0]), rows: [], nextX: 1 }; this.save(); return { ok: true, msg: `큐브 '${m[1]}' 생성` }; }
    if (cmd.startsWith('INSERT INTO')) { const m = cql.match(/INSERT INTO (\w+) VALUES\s*\((.+)\)/i); if (!m || !this.cubes[m[1]]) return { ok: false, msg: '큐브 없음' }; const vals = m[2].split(',').map(v => v.trim().replace(/'/g, '')); const row = { _x: this.cubes[m[1]].nextX++ }; this.cubes[m[1]].columns.forEach((c, i) => row[c] = vals[i] || ''); this.cubes[m[1]].rows.push(row); this.save(); return { ok: true, msg: `삽입 X=${row._x}` }; }
    if (cmd.startsWith('SELECT')) { const m = cql.match(/SELECT (.+) FROM (\w+)/i); if (!m || !this.cubes[m[2]]) return { ok: false, msg: '큐브 없음' }; return { ok: true, rows: this.cubes[m[2]].rows, columns: this.cubes[m[2]].columns }; }
    if (cmd === 'SHOW CUBES') return { ok: true, msg: Object.keys(this.cubes).join(', ') || '(없음)' };
    return { ok: false, msg: '알 수 없는 명령' };
  }
};
db.load();

// ═══════════════════════════════════════
// [4] TritML → HTML 번역
// ═══════════════════════════════════════
function tritMLtoHTML(tritml, host, domain) {
  let body = '';
  for (const el of tritml.elements) {
    if (el.type === 'text') body += el.weight === 1 ? `<h1 style="font-size:22px;font-weight:800;margin:0 0 12px">${el.content}</h1>\n` : `<p style="font-size:13px;color:#475569;margin:0 0 8px">${el.content}</p>\n`;
    else if (el.type === 'tristate') { const c = el.value === 1 ? '#22c55e' : el.value === -1 ? '#ef4444' : '#6b7280'; const bg = el.value === 1 ? '#dcfce7' : el.value === -1 ? '#fee2e2' : '#f3f4f6'; const ic = el.value === 1 ? '△' : el.value === -1 ? '▽' : '○'; const sy = el.value === 1 ? 'Ti(+1)' : el.value === -1 ? 'Ta(-1)' : 'Om(0)'; body += `<div style="display:flex;align-items:center;gap:10px;padding:10px 14px;background:${bg};border-radius:8px;margin:4px 0;border-left:4px solid ${c}"><span style="font-size:20px;color:${c}">${ic}</span><div><div style="font-weight:600;font-size:14px">${el.label}</div><div style="font-size:11px;color:${c}">${sy}</div></div></div>\n`; }
    else if (el.type === 'chart') { const mx = Math.max(...el.data.map(d => Math.abs(d.v)), 1); body += `<div style="background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:14px;margin:8px 0"><h3 style="font-size:14px;margin:0 0 8px">${el.title}</h3>\n`; for (const d of el.data) { const fc = d.v > 0 ? '#22c55e' : d.v < 0 ? '#ef4444' : '#6b7280'; body += `<div style="display:flex;align-items:center;gap:4px;margin-bottom:4px"><div style="width:55px;font-size:11px;color:#6b7280;text-align:right">${d.label}</div><div style="flex:1;height:16px;background:#f3f4f6;border-radius:3px;position:relative;overflow:hidden"><div style="position:absolute;${d.v >= 0 ? 'left' : 'right'}:50%;width:${Math.abs(d.v) / mx * 50}%;height:100%;background:${fc};border-radius:3px"></div><div style="position:absolute;left:50%;width:1px;height:100%;background:#d1d5db"></div></div><div style="width:30px;font-size:11px;font-weight:700;color:${fc}">${d.v > 0 ? '+' : ''}${d.v}</div></div>\n`; } body += '</div>\n'; }
    else if (el.type === 'table') { body += '<div style="overflow-x:auto;margin:8px 0"><table style="width:100%;border-collapse:collapse;font-size:12px"><thead><tr>'; for (const h of el.headers) body += `<th style="background:#0f172a;color:#fff;padding:6px 8px;text-align:left">${h}</th>`; body += '</tr></thead><tbody>'; for (let i = 0; i < el.rows.length; i++) { body += `<tr style="background:${i % 2 ? '#f8fafc' : '#fff'}">`; for (let j = 0; j < el.rows[i].length; j++) { const st = j === 0 ? 'font-weight:600' : j === el.rows[i].length - 1 ? 'color:#22c55e;font-weight:700' : 'color:#6b7280'; body += `<td style="padding:5px 8px;border-bottom:1px solid #eee;${st}">${el.rows[i][j]}</td>`; } body += '</tr>'; } body += '</tbody></table></div>\n'; }
    else if (el.type === 'nav') { for (const item of el.items) { const href = item.url.includes('.') ? `http://${host}/?goto=${item.url}` : `/${item.url}`; body += `<a href="${href}" style="display:block;padding:14px;background:#fff;border:1px solid #e5e7eb;border-radius:8px;margin:5px 0;text-decoration:none;color:#1e293b;font-size:15px;font-weight:600">${item.label}</a>\n`; } }
  }
  return `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#0f172a"><title>${tritml.title}${domain ? ' — ' + domain : ''}</title><style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:-apple-system,'Noto Sans KR',sans-serif;max-width:480px;margin:0 auto;padding:12px;background:#f8fafc}a:hover{background:#f0f9ff!important;border-color:#38bdf8!important}</style></head><body><div style="background:#0f172a;color:#fff;padding:10px 14px;border-radius:10px;margin-bottom:12px;display:flex;align-items:center;gap:8px"><span style="font-size:18px;color:#38bdf8">△</span><span style="font-weight:800;letter-spacing:1px">${domain || 'CrownyOS'}</span><span style="font-size:9px;color:#94a3b8;margin-left:auto">TritML→HTML</span></div>${body}<footer style="text-align:center;padding:24px 0;color:#94a3b8;font-size:10px">△ CrownyOS RNS | <a href="/" style="color:#38bdf8">Crowny Browser</a></footer></body></html>`;
}

function loadPage(name) {
  const fp = path.join(PAGES_DIR, name + '.json');
  if (fs.existsSync(fp)) return JSON.parse(fs.readFileSync(fp, 'utf8'));
  return null;
}

// ═══════════════════════════════════════
// [5] 게이트웨이 HTTP 서버
// ═══════════════════════════════════════
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-CTP-Protocol');
  if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return; }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const host = req.headers.host || '';
  const hostBase = host.split(':')[0];

  // ── 도메인 기반 라우팅 ──
  // home.crowny:7300, medical.crowny:7300 등
  if (hostBase.endsWith('.crowny') || hostBase.endsWith('.kps')) {
    return handleDomainRequest(hostBase, url, req, res);
  }

  // ── 경로 기반 라우팅 ──
  const p = url.pathname;

  // 루트 → Crowny Browser UI
  if (p === '/' || p === '/index.html') {
    // ?goto= 파라미터 처리
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(BROWSER_HTML);
    return;
  }

  // PWA
  if (p === '/manifest.json') { res.writeHead(200, { 'Content-Type': 'application/manifest+json' }); res.end(JSON.stringify({ name: "Crowny Browser", short_name: "Crowny", start_url: "/", display: "standalone", background_color: "#0f172a", theme_color: "#0f172a", icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }] })); return; }
  if (p === '/icon.svg') { res.writeHead(200, { 'Content-Type': 'image/svg+xml' }); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><rect width="512" height="512" rx="100" fill="#0f172a"/><polygon points="256,100 170,290 342,290" fill="none" stroke="#22c55e" stroke-width="10"/><circle cx="256" cy="100" r="16" fill="#22c55e"/><circle cx="170" cy="290" r="16" fill="#ef4444"/><circle cx="342" cy="290" r="16" fill="#6b7280"/><text x="108" y="400" font-size="68" fill="#fff" font-family="sans-serif" font-weight="800">Crowny</text></svg>'); return; }
  if (p === '/sw.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); res.end("self.addEventListener('fetch',e=>{e.respondWith(fetch(e.request).catch(()=>caches.match(e.request)))})"); return; }

  // ── RNS API ──

  // RNS: 도메인 조회
  if (p === '/api/rns/resolve') {
    const domain = url.searchParams.get('domain');
    if (!domain) { json(res, 400, { error: 'domain 필요' }); return; }
    const entry = registry.resolve(domain);
    const pkt = createPacket(20, entry || { error: 'not found' });
    json(res, entry ? 200 : 404, { entry, packetSize: pkt.length });
    return;
  }

  // RNS: 도메인 등록
  if (p === '/api/rns/register' && req.method === 'POST') {
    return readBody(req, body => {
      const { domain, type, page, service, title, desc, owner } = body;
      if (!domain || (!domain.endsWith('.crowny') && !domain.endsWith('.kps'))) {
        json(res, 400, { error: '도메인은 .crowny 또는 .kps로 끝나야 합니다' });
        return;
      }
      const entry = registry.register(domain, { type: type || 'page', page, service, title: title || domain, desc: desc || '', owner: owner || 'user' });
      // 페이지 타입이면 기본 페이지 생성
      if (type === 'page' && page && !loadPage(page)) {
        const defaultPage = {
          title: title || domain,
          elements: [
            { type: 'text', content: title || domain, weight: 1 },
            { type: 'text', content: desc || '새 크라우니 서비스' },
            { type: 'tristate', label: '서비스 상태', value: 1 },
            { type: 'nav', items: [{ url: 'home.crowny', label: '← 홈으로' }] }
          ]
        };
        fs.writeFileSync(path.join(PAGES_DIR, page + '.json'), JSON.stringify(defaultPage, null, 2));
      }
      json(res, 200, { ok: true, entry });
    });
  }

  // RNS: 도메인 삭제
  if (p === '/api/rns/remove' && req.method === 'POST') {
    return readBody(req, body => {
      const ok = registry.remove(body.domain);
      json(res, ok ? 200 : 404, { ok, msg: ok ? '삭제됨' : '도메인 없음' });
    });
  }

  // RNS: 전체 도메인 목록
  if (p === '/api/rns/list') {
    const tld = url.searchParams.get('tld');
    json(res, 200, { domains: registry.list(tld || undefined) });
    return;
  }

  // ── CTP API ──
  if (p.startsWith('/api/ctp/')) {
    const name = p.replace('/api/ctp/', '');
    // name이 도메인이면 (medical.crowny) → 레지스트리 조회
    const entry = registry.resolve(name);
    let tritml;
    if (entry && entry.page) {
      tritml = loadPage(entry.page);
    } else {
      tritml = loadPage(name);
    }
    if (!tritml) { json(res, 404, { error: 'not found' }); return; }
    const pkt = createPacket(1, tritml);
    json(res, 200, { page: tritml, packetSize: pkt.length, domain: entry ? entry.domain : null });
    return;
  }

  // ── CQL API ──
  if (p === '/api/cql' && req.method === 'POST') {
    return readBody(req, body => {
      const result = db.execute(body.query);
      json(res, 200, { result, queryTrits: createPacket(10, body.query).length, resultTrits: createPacket(11, result).length });
    });
  }

  // ── Pages API ──
  if (p === '/api/pages') {
    const files = fs.readdirSync(PAGES_DIR).filter(f => f.endsWith('.json'));
    json(res, 200, files.map(f => f.replace('.json', '')));
    return;
  }
  if (p.startsWith('/api/pages/') && req.method === 'POST') {
    return readBody(req, body => {
      const name = p.replace('/api/pages/', '');
      fs.writeFileSync(path.join(PAGES_DIR, name + '.json'), JSON.stringify(body, null, 2));
      json(res, 200, { ok: true });
    });
  }

  // ── 일반 브라우저: /도메인 또는 /페이지 → HTML 번역 ──
  const pn = p.replace(/^\//, '').replace(/\.html$/, '');
  if (pn && pn !== 'favicon.ico') {
    // 먼저 RNS 도메인으로 조회
    const entry = registry.resolve(pn);
    if (entry && entry.page) {
      const tritml = loadPage(entry.page);
      if (tritml) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-CTP-Mode': 'translated', 'X-RNS-Domain': pn });
        res.end(tritMLtoHTML(tritml, host, pn));
        return;
      }
    }
    // 직접 페이지 조회
    const tritml = loadPage(pn);
    if (tritml) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-CTP-Mode': 'translated' });
      res.end(tritMLtoHTML(tritml, host, pn));
      return;
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/html' });
  res.end('<h1>404</h1><p>△ RNS: 도메인을 찾을 수 없습니다</p><a href="/">Crowny Browser</a>');
});

// 도메인 기반 요청 처리
function handleDomainRequest(domain, url, req, res) {
  const entry = registry.resolve(domain);
  if (!entry) {
    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end(`<h1>RNS 404</h1><p>${domain} — 등록되지 않은 도메인</p><a href="http://${LOCAL_IP}:${WEB_PORT}/">홈으로</a>`);
    return;
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    if (entry.type === 'page' && entry.page) {
      const tritml = loadPage(entry.page);
      if (tritml) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-RNS-Domain': domain });
        res.end(tritMLtoHTML(tritml, req.headers.host, domain));
        return;
      }
    }
    // 서비스 타입이면 Crowny Browser UI
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(BROWSER_HTML);
    return;
  }

  // 서브페이지
  const pn = url.pathname.replace(/^\//, '');
  const tritml = loadPage(pn);
  if (tritml) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(tritMLtoHTML(tritml, req.headers.host, domain));
    return;
  }

  res.writeHead(404);
  res.end('Not found');
}

// 유틸리티
function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}
function readBody(req, cb) {
  let b = ''; req.on('data', c => b += c); req.on('end', () => { try { cb(JSON.parse(b)); } catch (e) { } });
}

// ═══════════════════════════════════════
// [6] 시작
// ═══════════════════════════════════════
server.listen(WEB_PORT, '0.0.0.0', () => {
  const dCrowny = registry.list('crowny').length;
  const dKps = registry.list('kps').length;

  console.log('');
  console.log('  ╔══════════════════════════════════════════════════════════╗');
  console.log('  ║  △ CrownyOS RNS Server v1.0                             ║');
  console.log('  ║  Resolution Name Service + CTP Gateway                   ║');
  console.log('  ╠══════════════════════════════════════════════════════════╣');
  console.log(`  ║  게이트웨이:  http://localhost:${WEB_PORT}                      ║`);
  console.log(`  ║  네트워크:    http://${LOCAL_IP}:${WEB_PORT}                    ║`);
  console.log(`  ║  등록 도메인: .crowny ${dCrowny}개 / .kps ${dKps}개              ║`);
  console.log('  ╠══════════════════════════════════════════════════════════╣');
  console.log('  ║                                                          ║');
  console.log('  ║  ▶ Crowny Browser (앱):                                  ║');
  console.log(`  ║    http://localhost:${WEB_PORT}                                 ║`);
  console.log('  ║    → ctp://home.crowny, ctp://medical.crowny             ║');
  console.log('  ║    → ctp://health.kps, ctp://weather.kps                 ║');
  console.log('  ║                                                          ║');
  console.log('  ║  ▶ 기존 브라우저 (HTML 번역):                            ║');
  console.log(`  ║    http://localhost:${WEB_PORT}/medical.crowny                  ║`);
  console.log(`  ║    http://localhost:${WEB_PORT}/health.kps                      ║`);
  console.log('  ║                                                          ║');
  console.log('  ║  ▶ RNS 도메인 관리:                                      ║');
  console.log('  ║    Crowny Browser → ctp://rns.crowny                     ║');
  console.log('  ║                                                          ║');
  console.log('  ║  ▶ 외부 접속 (터널):                                      ║');
  console.log('  ║    npx localtunnel --port 7300                           ║');
  console.log('  ║    또는 cloudflared tunnel --url http://localhost:7300    ║');
  console.log('  ║                                                          ║');
  console.log('  ╚══════════════════════════════════════════════════════════╝');
  console.log('');
  console.log('  등록된 도메인:');
  for (const d of registry.list()) {
    console.log(`    ${d.active ? '✅' : '❌'} ${d.domain.padEnd(22)} ${d.title}`);
  }
  console.log('');
});

startRNS();

// ═══════════════════════════════════════
// Crowny Browser HTML
// ═══════════════════════════════════════
const BROWSER_HTML = `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="theme-color" content="#0f172a">
<link rel="manifest" href="/manifest.json">
<link rel="apple-touch-icon" href="/icon.svg">
<title>Crowny Browser</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{height:100%;overflow:hidden}
body{font-family:-apple-system,'Noto Sans KR',sans-serif;background:#0f172a;color:#e2e8f0;touch-action:manipulation;-webkit-tap-highlight-color:transparent;overscroll-behavior:none}
#app{display:flex;flex-direction:column;height:100vh;height:100dvh;max-width:600px;margin:0 auto}
.st{height:env(safe-area-inset-top);background:#0f172a}
.tb{background:#0f172a;padding:4px 10px;display:flex;align-items:center;justify-content:space-between}
.nv{background:#1e293b;padding:5px 8px;display:flex;align-items:center;gap:5px}
.nb{width:32px;height:32px;border:none;border-radius:6px;background:#334155;color:#fff;cursor:pointer;font-size:13px;display:flex;align-items:center;justify-content:center;flex-shrink:0}
.nb:active{background:#38bdf8}
.uw{flex:1;position:relative}
.up{position:absolute;left:8px;top:50%;transform:translateY(-50%);font-size:10px;color:#22c55e;font-weight:800;z-index:1}
.ui{width:100%;padding:7px 8px 7px 42px;border:none;border-radius:6px;background:#334155;color:#fff;font-size:13px;font-family:'SF Mono',Menlo,monospace;outline:none;-webkit-appearance:none}
.ui:focus{background:#475569;box-shadow:0 0 0 2px rgba(56,189,248,0.3)}
.ct{flex:1;background:#f8fafc;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:12px}
.sb{background:#0f172a;color:#475569;padding:4px 12px;padding-bottom:max(4px,env(safe-area-inset-bottom));font-size:8px;display:flex;justify-content:space-between}
.ts{display:flex;align-items:center;gap:10px;padding:10px 14px;border-radius:10px;margin:4px 0}
.ts:active{transform:scale(0.98)}
.cd{background:#fff;border-radius:12px;border:1px solid #e5e7eb;padding:14px;margin-bottom:10px;box-shadow:0 1px 3px rgba(0,0,0,0.04)}
.cd h3{font-size:15px;color:#0f172a;margin-bottom:8px}
.n2{display:block;width:100%;padding:16px;background:#fff;border:1px solid #e5e7eb;border-radius:10px;margin:5px 0;cursor:pointer;text-align:left;font-size:15px;font-weight:600;color:#1e293b}
.n2:active{background:#f0f9ff;border-color:#38bdf8;transform:scale(0.98)}
.br{display:flex;align-items:center;gap:5px;margin-bottom:4px}
.bl{width:55px;font-size:11px;color:#6b7280;text-align:right}
.bt{flex:1;height:18px;background:#f3f4f6;border-radius:4px;position:relative;overflow:hidden}
.bf{position:absolute;height:100%;border-radius:4px;transition:width 0.4s}
.bm{position:absolute;left:50%;width:1px;height:100%;background:#d1d5db}
.bv{width:32px;font-size:11px;font-weight:700}
table{width:100%;border-collapse:collapse;font-size:12px}
th{background:#0f172a;color:#fff;padding:6px 8px;text-align:left;font-size:11px}
td{padding:5px 8px;border-bottom:1px solid #eee}
tr:nth-child(even){background:#f8fafc}
.ci{width:100%;padding:10px 12px;border:2px solid #38bdf8;border-radius:8px;font-size:13px;font-family:monospace;outline:none;background:#fff}
.cb{padding:5px 10px;background:#f1f5f9;border:1px solid #e5e7eb;border-radius:6px;font-size:10px;cursor:pointer;margin:2px}
.cb:active{background:#dbeafe}
.sp{display:inline-block;width:28px;height:28px;border:3px solid #334155;border-top-color:#38bdf8;border-radius:50%;animation:spin 0.6s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.pi{padding:12px;background:#fff;border:1px solid #e5e7eb;border-radius:8px;cursor:pointer;font-size:12px;font-weight:600;text-align:center}
.pi:active{background:#f0f9ff}
.dm-cd{padding:10px;background:#fff;border:1px solid #e5e7eb;border-radius:8px;margin:4px 0;cursor:pointer}
.dm-cd:active{background:#f0f9ff}
.tld-crowny{color:#38bdf8}.tld-kps{color:#a855f7}
.ri{width:100%;padding:8px 10px;border:1px solid #d1d5db;border-radius:6px;font-size:12px;outline:none;margin-bottom:6px}
.ri:focus{border-color:#38bdf8}
</style>
</head>
<body>
<div id="app">
<div class="st"></div>
<div class="tb">
  <div style="display:flex;align-items:center;gap:6px">
    <span style="font-size:16px;color:#38bdf8">△</span>
    <span style="font-weight:800;font-size:13px;letter-spacing:1px">CROWNY</span>
    <span style="font-size:9px;color:#475569">RNS v1.0</span>
  </div>
  <div id="st2" style="font-size:9px;color:#475569"></div>
</div>
<div class="nv">
  <button class="nb" id="bk">◀</button>
  <button class="nb" id="hm">⌂</button>
  <div class="uw">
    <span class="up">ctp://</span>
    <input class="ui" id="addr" value="home.crowny" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
  </div>
  <button class="nb" id="go" style="background:#38bdf8;font-weight:800;width:auto;padding:0 12px">→</button>
</div>
<div class="ct" id="ct"><div style="text-align:center;padding:60px"><div class="sp"></div><br><br>△ RNS 연결 중...</div></div>
<div class="sb"><span>CTP-T △○▽ | RNS v1.0</span><span id="sr">연결 중...</span></div>
</div>
<script>
(function(){
var A=location.origin,S={p:0,t:0},H=['home.crowny'],I=0;
function aS(t){S.p++;S.t+=t;document.getElementById('st2').innerHTML='<span style="color:#22c55e">▲</span> '+S.p+'pkt '+S.t.toLocaleString()+'t'}

function lP(n){
  n=n.replace('ctp://','').replace(/^\\//, '').trim();if(!n)n='home.crowny';
  document.getElementById('addr').value=n;
  var el=document.getElementById('ct');
  el.innerHTML='<div style="text-align:center;padding:60px"><div class="sp"></div><br><br>△ ctp://'+n+'</div>';
  if(n==='db'||n==='db.crowny'){rDB();return}
  if(n==='rns'||n==='rns.crowny'){rRNS();return}
  if(n==='studio'||n==='studio.crowny'){rStudio();return}
  if(n==='pages'){rPL();return}

  fetch(A+'/api/ctp/'+n,{headers:{'X-CTP-Protocol':'CTP-T/1.0'}})
    .then(function(r){if(!r.ok)throw new Error('RNS: 도메인 없음');return r.json()})
    .then(function(d){aS(d.packetSize||0);document.getElementById('sr').textContent=(d.domain||n)+' | '+(d.packetSize||0)+'t';rP(d.page)})
    .catch(function(e){el.innerHTML='<div style="text-align:center;padding:60px;color:#94a3b8"><div style="font-size:48px;margin-bottom:12px">△</div><div style="font-size:16px;font-weight:700;margin-bottom:6px">RNS: 도메인 없음</div><div style="font-size:13px;margin-bottom:4px">ctp://'+n+'</div><div style="font-size:11px;color:#ef4444;margin-bottom:16px">'+e.message+'</div><button onclick="lP(\\'home.crowny\\')" style="padding:12px 28px;background:#38bdf8;color:#fff;border:none;border-radius:10px;font-size:14px;font-weight:700;cursor:pointer">홈으로</button> <button onclick="lP(\\'rns.crowny\\')" style="padding:12px 28px;background:transparent;color:#38bdf8;border:1px solid #38bdf8;border-radius:10px;font-size:14px;cursor:pointer;margin-left:8px">도메인 등록</button></div>'});
  if(H[I]!==n){H=H.slice(0,I+1);H.push(n);I=H.length-1}
}
window.lP=lP;

function rP(p){
  var el=document.getElementById('ct'),h='';
  for(var i=0;i<p.elements.length;i++){var e=p.elements[i];
    if(e.type==='text')h+=e.weight===1?'<div style="font-size:22px;font-weight:800;color:#0f172a;margin-bottom:10px">'+e.content+'</div>':'<div style="font-size:13px;color:#475569;margin-bottom:6px">'+e.content+'</div>';
    else if(e.type==='tristate'){var c=e.value===1?'#22c55e':e.value===-1?'#ef4444':'#6b7280',bg=e.value===1?'#dcfce7':e.value===-1?'#fee2e2':'#f3f4f6',ic=e.value===1?'△':e.value===-1?'▽':'○',sy=e.value===1?'Ti(+1)':e.value===-1?'Ta(-1)':'Om(0)';h+='<div class="ts" style="background:'+bg+';border-left:4px solid '+c+'"><span style="font-size:22px;color:'+c+';width:30px;text-align:center">'+ic+'</span><div style="flex:1"><div style="font-weight:600;font-size:14px">'+e.label+'</div><div style="font-size:11px;color:'+c+'">'+sy+'</div></div></div>'}
    else if(e.type==='nav'){for(var j=0;j<e.items.length;j++)h+='<button class="n2" data-p="'+e.items[j].url+'">'+e.items[j].label+'</button>'}
    else if(e.type==='chart'){var mx=1;for(var j=0;j<e.data.length;j++)mx=Math.max(mx,Math.abs(e.data[j].v));h+='<div class="cd"><h3>'+e.title+'</h3>';for(var j=0;j<e.data.length;j++){var d=e.data[j],fc=d.v>0?'#22c55e':d.v<0?'#ef4444':'#6b7280';h+='<div class="br"><div class="bl">'+d.label+'</div><div class="bt"><div class="bf" style="background:'+fc+';'+(d.v>=0?'left':'right')+':50%;width:'+(Math.abs(d.v)/mx*50)+'%"></div><div class="bm"></div></div><div class="bv" style="color:'+fc+'">'+(d.v>0?'+':'')+d.v+'</div></div>'}h+='</div>'}
    else if(e.type==='table'){h+='<div class="cd" style="overflow-x:auto"><table><thead><tr>';for(var j=0;j<e.headers.length;j++)h+='<th>'+e.headers[j]+'</th>';h+='</tr></thead><tbody>';for(var j=0;j<e.rows.length;j++){h+='<tr>';for(var k=0;k<e.rows[j].length;k++){var st=k===0?'font-weight:600':'';if(k===e.rows[j].length-1)st+=';color:#22c55e;font-weight:700';h+='<td style="'+st+'">'+e.rows[j][k]+'</td>'}h+='</tr>'}h+='</tbody></table></div>'}
  }
  el.innerHTML=h;
  el.querySelectorAll('.n2').forEach(function(b){b.onclick=function(){lP(this.getAttribute('data-p'))}});
}

// ── RNS 관리 화면 ──
function rRNS(){
  var el=document.getElementById('ct');
  el.innerHTML='<div style="font-size:22px;font-weight:800;color:#0f172a;margin-bottom:6px">🌐 RNS 도메인 관리</div><div style="font-size:12px;color:#475569;margin-bottom:12px">Resolution Name Service — .crowny / .kps 도메인 등록 및 관리</div><div id="rnsTabs" style="display:flex;gap:4px;margin-bottom:10px"><button class="cb" style="background:#38bdf8;color:#fff" onclick="showRnsTab(\\'list\\')">도메인 목록</button><button class="cb" onclick="showRnsTab(\\'register\\')">새 도메인 등록</button><button class="cb" onclick="showRnsTab(\\'lookup\\')">도메인 조회</button></div><div id="rnsContent"></div>';
  showRnsTab('list');
}
window.showRnsTab=function(tab){
  var el=document.getElementById('rnsContent');
  if(tab==='list'){
    el.innerHTML='<div class="sp" style="margin:20px auto;display:block"></div>';
    fetch(A+'/api/rns/list').then(function(r){return r.json()}).then(function(d){
      var h='<div style="display:flex;gap:4px;margin-bottom:8px"><button class="cb" style="font-weight:700" onclick="filterTld(\\'\\')">전체 ('+d.domains.length+')</button><button class="cb tld-crowny" onclick="filterTld(\\'crowny\\')">.crowny</button><button class="cb tld-kps" onclick="filterTld(\\'kps\\')">.kps</button></div><div id="dmList">';
      d.domains.forEach(function(dm){
        var tld=dm.domain.endsWith('.kps')?'kps':'crowny';
        var tc=tld==='kps'?'#a855f7':'#38bdf8';
        h+='<div class="dm-cd" onclick="lP(\\''+dm.domain+'\\')" data-tld="'+tld+'"><div style="display:flex;justify-content:space-between;align-items:center"><div style="font-weight:700;font-size:14px;color:'+tc+'">ctp://'+dm.domain+'</div><div style="font-size:9px;color:#94a3b8">'+dm.hits+' hits</div></div><div style="font-size:11px;color:#6b7280;margin-top:2px">'+dm.title+' — '+(dm.desc||'')+'</div><div style="font-size:9px;color:#94a3b8;margin-top:2px">owner: '+dm.owner+' | type: '+dm.type+'</div></div>';
      });
      h+='</div>';
      el.innerHTML=h;
    });
  } else if(tab==='register'){
    el.innerHTML='<div class="cd"><h3>새 도메인 등록</h3><input class="ri" id="regDomain" placeholder="예: myservice.crowny 또는 myservice.kps"><input class="ri" id="regTitle" placeholder="서비스 이름"><input class="ri" id="regDesc" placeholder="설명"><select class="ri" id="regTld"><option value=".crowny">.crowny (일반 서비스)</option><option value=".kps">.kps (공공 서비스)</option></select><button style="width:100%;padding:12px;background:#38bdf8;color:#fff;border:none;border-radius:8px;font-weight:700;font-size:14px;cursor:pointer" onclick="regDomain()">도메인 등록</button><div id="regResult" style="margin-top:8px"></div></div>';
  } else if(tab==='lookup'){
    el.innerHTML='<div class="cd"><h3>도메인 조회</h3><div style="display:flex;gap:4px"><input class="ri" id="lookDomain" placeholder="예: medical.crowny" style="margin:0"><button style="padding:8px 16px;background:#38bdf8;color:#fff;border:none;border-radius:6px;font-weight:700;cursor:pointer;flex-shrink:0" onclick="lookupDomain()">조회</button></div><div id="lookResult" style="margin-top:8px"></div></div>';
  }
};

window.filterTld=function(tld){
  document.querySelectorAll('.dm-cd').forEach(function(el){
    el.style.display=(!tld||el.getAttribute('data-tld')===tld)?'block':'none';
  });
};

window.regDomain=function(){
  var name=document.getElementById('regDomain').value.trim();
  var tld=document.getElementById('regTld').value;
  var title=document.getElementById('regTitle').value.trim()||name;
  var desc=document.getElementById('regDesc').value.trim();
  if(!name){document.getElementById('regResult').innerHTML='<div style="color:#ef4444">도메인 이름을 입력하세요</div>';return}
  var domain=name.includes('.')?name:name+tld;
  var page=domain.replace(/\\./g,'-');
  fetch(A+'/api/rns/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({domain:domain,type:'page',page:page,title:title,desc:desc,owner:'user'})}).then(function(r){return r.json()}).then(function(d){
    if(d.ok)document.getElementById('regResult').innerHTML='<div style="padding:8px;background:#dcfce7;border-radius:6px;color:#166534">✅ <strong>ctp://'+domain+'</strong> 등록 완료! <button class="cb" onclick="lP(\\''+domain+'\\')">방문</button></div>';
    else document.getElementById('regResult').innerHTML='<div style="color:#ef4444">'+JSON.stringify(d)+'</div>';
  });
};

window.lookupDomain=function(){
  var domain=document.getElementById('lookDomain').value.trim();
  if(!domain)return;
  fetch(A+'/api/rns/resolve?domain='+domain).then(function(r){return r.json()}).then(function(d){
    var el=document.getElementById('lookResult');
    if(d.entry){var e=d.entry;el.innerHTML='<div class="cd"><div style="font-weight:700;font-size:14px;color:#38bdf8">ctp://'+e.domain+'</div><div style="font-size:11px;margin-top:4px">제목: '+e.title+'</div><div style="font-size:11px">타입: '+e.type+' | 소유자: '+e.owner+'</div><div style="font-size:11px">IP: '+e.ip+':'+e.port+'</div><div style="font-size:11px">조회수: '+e.hits+'</div><div style="font-size:11px">생성: '+e.created+'</div><div style="font-size:10px;color:#94a3b8;margin-top:4px">패킷: '+d.packetSize+'t</div></div>'}
    else el.innerHTML='<div style="color:#ef4444">도메인을 찾을 수 없습니다</div>';
  });
};

// ── TritML 스튜디오 ──
function rStudio(){
  var el=document.getElementById('ct');
  el.innerHTML='<div style="font-size:22px;font-weight:800;color:#0f172a;margin-bottom:6px">📝 TritML 스튜디오</div><div style="font-size:12px;color:#475569;margin-bottom:12px">페이지 제작 → 도메인 등록 → 즉시 서비스</div><div class="cd"><h3>페이지 이름</h3><input class="ri" id="stName" placeholder="예: mypage"><h3>TritML JSON</h3><textarea id="stSrc" style="width:100%;height:200px;padding:8px;border:1px solid #d1d5db;border-radius:6px;font-family:monospace;font-size:11px;resize:vertical">'+JSON.stringify({"title":"내 페이지","elements":[{"type":"text","content":"제목","weight":1},{"type":"tristate","label":"상태","value":1},{"type":"nav","items":[{"url":"home.crowny","label":"← 홈"}]}]},null,2)+'</textarea><div style="display:flex;gap:4px;margin-top:8px"><button style="flex:1;padding:10px;background:#38bdf8;color:#fff;border:none;border-radius:8px;font-weight:700;cursor:pointer" onclick="stSave()">저장 + 도메인 등록</button><button style="padding:10px 16px;background:#f1f5f9;border:1px solid #e5e7eb;border-radius:8px;cursor:pointer" onclick="stPreview()">미리보기</button></div><div id="stResult" style="margin-top:8px"></div></div>';
}
window.stSave=function(){
  var name=document.getElementById('stName').value.trim();
  var src=document.getElementById('stSrc').value;
  if(!name){document.getElementById('stResult').innerHTML='<div style="color:#ef4444">이름 입력</div>';return}
  try{var pg=JSON.parse(src)}catch(e){document.getElementById('stResult').innerHTML='<div style="color:#ef4444">JSON 오류: '+e.message+'</div>';return}
  // 페이지 저장
  fetch(A+'/api/pages/'+name,{method:'POST',headers:{'Content-Type':'application/json'},body:src}).then(function(){
    // 도메인 등록
    return fetch(A+'/api/rns/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({domain:name+'.crowny',type:'page',page:name,title:pg.title||name,desc:'사용자 제작',owner:'user'})});
  }).then(function(r){return r.json()}).then(function(){
    document.getElementById('stResult').innerHTML='<div style="padding:8px;background:#dcfce7;border-radius:6px;color:#166534">✅ 저장 완료! <button class="cb" onclick="lP(\\''+name+'.crowny\\')">ctp://'+name+'.crowny 방문</button></div>';
  });
};
window.stPreview=function(){
  try{var pg=JSON.parse(document.getElementById('stSrc').value);rP(pg)}catch(e){alert('JSON 오류: '+e.message)}
};

// ── 페이지 목록 ──
function rPL(){var el=document.getElementById('ct');el.innerHTML='<div style="font-size:22px;font-weight:800;color:#0f172a;margin-bottom:10px">📄 페이지</div><div id="pg" style="display:grid;grid-template-columns:1fr 1fr;gap:6px"></div>';
fetch(A+'/api/pages').then(function(r){return r.json()}).then(function(ps){var g=document.getElementById('pg');ps.forEach(function(p){var d=document.createElement('div');d.className='pi';d.textContent=p;d.onclick=function(){lP(p)};g.appendChild(d)})})}

// ── DB 콘솔 ──
function rDB(){var el=document.getElementById('ct');el.innerHTML='<div style="font-size:22px;font-weight:800;color:#0f172a;margin-bottom:10px">🗄️ CrownyDB</div><div style="display:flex;gap:4px;margin-bottom:8px"><input class="ci" id="cI" placeholder="CQL..."><button style="padding:0 16px;background:#38bdf8;color:#fff;border:none;border-radius:8px;font-weight:700;cursor:pointer;flex-shrink:0" id="cR">실행</button></div><div style="display:flex;gap:3px;flex-wrap:wrap;margin-bottom:10px" id="cE"></div><div id="cO"></div>';
["CREATE CUBE pts (name TEXT, age INT, dx TEXT)","INSERT INTO pts VALUES ('김환자', 45, '양성')","SELECT * FROM pts","SHOW CUBES"].forEach(function(q){var b=document.createElement('button');b.className='cb';b.textContent=q.length>28?q.substring(0,28)+'…':q;b.onclick=function(){document.getElementById('cI').value=q;xCQL(q)};document.getElementById('cE').appendChild(b)});
document.getElementById('cR').onclick=function(){var q=document.getElementById('cI').value;if(q.trim())xCQL(q)};
document.getElementById('cI').onkeydown=function(e){if(e.key==='Enter'&&this.value.trim())xCQL(this.value)}}

function xCQL(q){fetch(A+'/api/cql',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({query:q})}).then(function(r){return r.json()}).then(function(d){aS((d.queryTrits||0)+(d.resultTrits||0));var el=document.getElementById('cO'),h='<div class="cd"><div style="font-family:monospace;font-size:11px;color:#38bdf8;margin-bottom:6px">CQL&gt; '+q+'</div>';if(d.result.rows){h+='<table><thead><tr><th>X</th>';d.result.columns.forEach(function(c){h+='<th>'+c+'</th>'});h+='</tr></thead><tbody>';d.result.rows.forEach(function(r){h+='<tr><td style="color:#38bdf8;font-weight:600">'+r._x+'</td>';d.result.columns.forEach(function(c){h+='<td>'+(r[c]||'')+'</td>'});h+='</tr>'});h+='</tbody></table>'}else{h+='<div style="padding:6px 10px;border-radius:6px;background:'+(d.result.ok?'#dcfce7':'#fee2e2')+';color:'+(d.result.ok?'#166534':'#991b1b')+';font-size:12px">'+(d.result.ok?'✓':'✗')+' '+d.result.msg+'</div>'}h+='</div>';el.innerHTML=h+el.innerHTML})}

// ── 이벤트 ──
document.getElementById('hm').onclick=function(){lP('home.crowny')};
document.getElementById('bk').onclick=function(){if(I>0){I--;lP(H[I])}};
document.getElementById('go').onclick=function(){lP(document.getElementById('addr').value)};
document.getElementById('addr').onkeydown=function(e){if(e.key==='Enter')lP(this.value)};
if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js').catch(function(){});

// ?goto= 파라미터 처리
var params=new URLSearchParams(location.search);
var goto=params.get('goto');
lP(goto||'home.crowny');
document.getElementById('sr').textContent='RNS 연결됨';
})();
</script>
</body>
</html>`;
