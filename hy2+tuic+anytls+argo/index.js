'use strict';
/**
 * sing-box 部署: hysteria2 / tuic / anytls / vless+ws(cloudflared)
 * 仅 linux amd64 / arm64。所有文件落在 ./.npm
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { Readable } = require('stream');
const selfsigned = require('selfsigned');

const SB_VER = '1.14.8';
const DIR = path.join(__dirname, '.npm');
const SB = path.join(DIR, 'sing-box');
const CF = path.join(DIR, 'cloudflared');
const CERT = path.join(DIR, 'cert.pem');
const KEY = path.join(DIR, 'key.pem');
const STATE = path.join(DIR, 'state.json');
const CONFIG = path.join(DIR, 'config.json');
const LINKS = path.join(DIR, 'links.txt');

const env = process.env;
const SHOW_LOG = /^(1|true|yes|on)$/i.test(env.SHOW_LOG || '');
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);

const HY2_PORT = num(env.HY2_PORT);
const TUIC_PORT = num(env.TUIC_PORT);
const ANYTLS_PORT = num(env.ANYTLS_PORT);
const ARGO_PORT = num(env.ARGO_PORT, 8080);
const ARGO_PROTOCAL = env.ARGO_PROTOCAL || 'http2';
const ARGO_TOKEN = (env.ARGO_TOKEN || '').trim();
const ARGO_DOMAIN = (env.ARGO_DOMAIN || '').trim();

const info = (...a) => console.log(...a);
const log = (...a) => SHOW_LOG && console.log(...a);

if (os.platform() !== 'linux') throw new Error('仅支持 linux');
const ARCH = { x64: 'amd64', arm64: 'arm64' }[os.arch()];
if (!ARCH) throw new Error('仅支持 amd64/arm64，当前: ' + os.arch());

if (HY2_PORT && HY2_PORT === TUIC_PORT) throw new Error('HY2_PORT 与 TUIC_PORT 不能相同');
if (ANYTLS_PORT && ANYTLS_PORT === ARGO_PORT) throw new Error('ANYTLS_PORT 与 ARGO_PORT 不能相同');

const children = [];

/* ---------------- 状态 ---------------- */
function loadState() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
  s.password = env.PASSWORD || s.password || crypto.randomBytes(18).toString('base64url');
  s.uuid = env.UUID || s.uuid || crypto.randomUUID();
  s.wsPath = '/' + String(env.WS_PATH || s.wsPath || crypto.randomBytes(10).toString('hex')).replace(/^\/+/, '');
  fs.writeFileSync(STATE, JSON.stringify(s, null, 2));
  fs.chmodSync(STATE, 0o600);
  return s;
}

/* ---------------- 下载 ---------------- */
async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`下载失败 ${res.status}: ${url}`);
  const tmp = dest + '.tmp';
  await new Promise((resolve, reject) => {
    Readable.fromWeb(res.body).pipe(fs.createWriteStream(tmp))
      .on('finish', resolve).on('error', reject);
  });
  fs.renameSync(tmp, dest);
  fs.chmodSync(dest, 0o755);
}

async function ensureBins() {
  if (!fs.existsSync(SB)) {
    const name = `sing-box-${SB_VER}-linux-${ARCH}-musl`;
    const tgz = path.join(DIR, 'sb.tar.gz');
    info(`[init] 下载 sing-box ${SB_VER} (${ARCH})`);
    await download(`https://github.com/SagerNet/sing-box/releases/download/v${SB_VER}/${name}.tar.gz`, tgz);
    execFileSync('tar', ['-xzf', tgz, '-C', DIR, '--strip-components=1', `${name}/sing-box`]);
    fs.chmodSync(SB, 0o755);
    fs.rmSync(tgz, { force: true });
  }
  if (!fs.existsSync(CF)) {
    info('[init] 下载 cloudflared');
    await download(`https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}`, CF);
  }
}

/* ---------------- 证书 ---------------- */
async function getHost() {
  if (env.HOST) return env.HOST.trim();
  for (const u of ['https://api64.ipify.org', 'https://api.ipify.org', 'https://v4.ident.me']) {
    try {
      const t = (await (await fetch(u)).text()).trim();
      if (t) return t;
    } catch {}
  }
  return '127.0.0.1';
}

function fingerprint() {
  const pem = fs.readFileSync(CERT, 'utf8');
  const der = Buffer.from(pem.replace(/-----BEGIN CERTIFICATE-----|-----END CERTIFICATE-----|\s/g, ''), 'base64');
  return crypto.createHash('sha256').update(der).digest('hex');
}

async function ensureCert(state, host) {
  if (fs.existsSync(CERT) && fs.existsSync(KEY) && state.host === host) return fingerprint();
  const altNames = [{ type: 2, value: host }];
  if (/^[\d.]+$/.test(host)) altNames.push({ type: 7, ip: host });
  const pems = await selfsigned.generate([{ name: 'commonName', value: host }], {
    days: 3650,
    keySize: 2048,
    algorithm: 'sha256',
    extensions: [{ name: 'subjectAltName', altNames }],
  });
  fs.writeFileSync(CERT, pems.cert);
  fs.writeFileSync(KEY, pems.private);
  state.host = host;
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
  return fingerprint();
}

/* ---------------- 配置 ---------------- */
function buildConfig(s) {
  const tls = { enabled: true, certificate_path: CERT, key_path: KEY, alpn: ['h3'] };
  const inbounds = [];

  if (HY2_PORT) inbounds.push({
    type: 'hysteria2', tag: 'hy2-in', listen: '::', listen_port: HY2_PORT,
    users: [{ password: s.password }], tls,
  });
  if (TUIC_PORT) inbounds.push({
    type: 'tuic', tag: 'tuic-in', listen: '::', listen_port: TUIC_PORT,
    users: [{ uuid: s.uuid, password: s.password }],
    congestion_control: 'bbr', tls,
  });
  if (ANYTLS_PORT) inbounds.push({
    type: 'anytls', tag: 'anytls-in', listen: '::', listen_port: ANYTLS_PORT,
    users: [{ password: s.password }], tls,
  });

  inbounds.push({
    type: 'vless', tag: 'vless-in', listen: '127.0.0.1', listen_port: ARGO_PORT,
    users: [{ uuid: s.uuid, flow: '' }],
    transport: { type: 'ws', path: s.wsPath, max_early_data: 2048, early_data_header_name: 'Sec-WebSocket-Protocol' },
  });

  return {
    log: { level: SHOW_LOG ? 'info' : 'error', timestamp: true },
    inbounds,
    outbounds: [{ type: 'direct', tag: 'direct' }],
    route: { final: 'direct' },
  };
}

function buildLinks(s, host, pin, domain) {
  const q = (o) => new URLSearchParams(o).toString();
  const out = [];
  if (HY2_PORT) out.push(
    `hysteria2://${encodeURIComponent(s.password)}@${host}:${HY2_PORT}/?${q({ sni: host, insecure: 1, pinSHA256: pin })}#hy2-${host}`
  );
  if (TUIC_PORT) out.push(
    `tuic://${s.uuid}:${encodeURIComponent(s.password)}@${host}:${TUIC_PORT}?${q({
      congestion_control: 'bbr', udp_relay_mode: 'native', alpn: 'h3', sni: host, allow_insecure: 1, pinSHA256: pin,
    })}#tuic-${host}`
  );
  if (ANYTLS_PORT) out.push(
    `anytls://${encodeURIComponent(s.password)}@${host}:${ANYTLS_PORT}?${q({ sni: host, insecure: 1, pinSHA256: pin })}#anytls-${host}`
  );
  if (domain) out.push(
    `vless://${s.uuid}@${domain}:443?${q({
      encryption: 'none', security: 'tls', sni: domain, fp: 'chrome',
      type: 'ws', host: domain, path: s.wsPath,
    })}#vless-ws-${domain}`
  );
  return out;
}

/* ---------------- 进程 ---------------- */
function startArgo() {
  const args = ['tunnel', '--no-autoupdate', '--protocol', ARGO_PROTOCAL, '--url', `http://127.0.0.1:${ARGO_PORT}`];
  if (ARGO_TOKEN) args.push('run', '--token', ARGO_TOKEN);
  const p = spawn(CF, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(p);

  let domain = '';
  let resolve;
  const got = new Promise((r) => (resolve = r));
  const onData = (buf) => {
    const s = buf.toString();
    if (SHOW_LOG) process.stdout.write(s);
    if (!domain) {
      const m = s.match(/https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i);
      if (m) { domain = m[1]; resolve(domain); }
    }
  };
  p.stdout.on('data', onData);
  p.stderr.on('data', onData);
  p.on('exit', (c) => { info(`[argo] 进程退出: ${c}`); resolve(domain); });

  return { proc: p, got, get domain() { return domain; } };
}

/* ---------------- main ---------------- */
(async () => {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });

  const state = loadState();
  const host = await getHost();
  await ensureBins();
  const pin = await ensureCert(state, host);

  fs.writeFileSync(CONFIG, JSON.stringify(buildConfig(state), null, 2));
  info(`[init] 证书 SHA-256: ${pin}`);

  const sb = spawn(SB, ['run', '-c', CONFIG], { stdio: SHOW_LOG ? ['ignore', 'inherit', 'inherit'] : 'ignore' });
  children.push(sb);
  sb.on('exit', (c) => info(`[sing-box] 进程退出: ${c}`));

  let domain = ARGO_DOMAIN;
  if (domain) {
    startArgo();
  } else {
    const argo = startArgo();
    domain = await Promise.race([argo.got, new Promise((r) => setTimeout(() => r(argo.domain), 45000))]);
    if (!domain) info('[argo] 未取到临时域名，稍后可重试');
  }

  const links = buildLinks(state, host, pin, domain);
  fs.writeFileSync(LINKS, links.join('\n') + '\n');

  info('\n===== 节点 =====');
  for (const l of links) info(l);
  info(`\n状态: ${STATE}\n配置: ${CONFIG}\n链接: ${LINKS}\n`);
})();

const shutdown = () => {
  for (const c of children) { try { c.kill('SIGTERM'); } catch {} }
  setTimeout(() => process.exit(0), 300);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (e) => { console.error(e); shutdown(); });
