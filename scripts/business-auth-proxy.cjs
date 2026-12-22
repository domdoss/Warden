// Basic-auth gateway in front of the Warden Work dashboard for the Funnel link.
// Challenges every request for HTTP Basic credentials, then forwards to the
// local Warden server on loopback. Runs as a systemd user service
// (warden-work-auth.service); Funnel paths point here on 127.0.0.1:3290.
const http = require('http');
const crypto = require('crypto');
const httpProxy = require('http-proxy');

const TARGET = process.env.PROXY_TARGET || 'http://127.0.0.1:3200';
const USER = process.env.PROXY_USER || 'warden';
const PASS = process.env.PROXY_PASS || '';
const PORT = parseInt(process.env.PROXY_PORT || '3290', 10);

if (!PASS || PASS.length < 16) {
  console.error('[work-auth] PROXY_PASS must be set (>= 16 chars)');
  process.exit(1);
}

const expected = Buffer.from('Basic ' + Buffer.from(USER + ':' + PASS).toString('base64'));

const proxy = httpProxy.createProxyServer({ target: TARGET, xfwd: false });
proxy.on('error', (_err, _req, res) => {
  if (res && typeof res.writeHead === 'function' && !res.headersSent) {
    res.writeHead(502, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    res.end('upstream error');
  }
});

function authorized(req) {
  const got = Buffer.from(String(req.headers.authorization || ''));
  if (got.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(got, expected);
  } catch {
    return false;
  }
}

const server = http.createServer((req, res) => {
  if (!authorized(req)) {
    res.writeHead(401, {
      'WWW-Authenticate': 'Basic realm="Warden Work", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end('Authentication required');
    return;
  }
  proxy.web(req, res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[work-auth] listening on 127.0.0.1:${PORT} -> ${TARGET}`);
});
