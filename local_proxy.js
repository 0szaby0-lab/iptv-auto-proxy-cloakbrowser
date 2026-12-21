// Local HTTP CONNECT proxy bridging target registration traffic through Render /ws-relay
const http = require('node:http');
const net = require('node:net');
const { isAllowedTarget } = require('./ws_relay');

const LISTEN_PORT = Number(process.env.LOCAL_PROXY_PORT || 8888);
const RELAY_BASE_WS = (process.env.RELAY_WS_URL || 'wss://iptv-auto-register.onrender.com/ws-relay').replace(/\/$/, '');
const RELAY_USER = process.env.PROXY_USER || 'szaby';
const RELAY_PASS = process.env.PROXY_PASS || '2002';

const server = http.createServer((req, res) => {
  res.writeHead(405, { 'Content-Type': 'text/plain' });
  res.end('CONNECT proxy only');
});

server.on('connect', (req, clientSocket, head) => {
  const [host, rawPort] = (req.url || '').split(':');
  const port = Number(rawPort || 443);

  if (!isAllowedTarget(host, port)) {
    const direct = net.connect(port, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) direct.write(head);
      direct.pipe(clientSocket);
      clientSocket.pipe(direct);
    });
    direct.on('error', () => {
      try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch {}
    });
    clientSocket.on('error', () => direct.destroy());
    return;
  }

  const wsUrl = `${RELAY_BASE_WS}?username=${encodeURIComponent(RELAY_USER)}&password=${encodeURIComponent(RELAY_PASS)}&host=${encodeURIComponent(host)}&port=${port}`;
  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';

  let closed = false;
  let established = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    try { clientSocket.destroy(); } catch {}
    try { ws.close(); } catch {}
  };

  ws.addEventListener('open', () => {
    if (closed) return;
    established = true;
    clientSocket.setNoDelay(true);
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) ws.send(head);
  });

  ws.addEventListener('message', (ev) => {
    if (closed || !clientSocket.writable) return;
    const buf = ev.data instanceof ArrayBuffer ? Buffer.from(ev.data) : Buffer.from(ev.data);
    clientSocket.write(buf);
  });

  ws.addEventListener('close', cleanup);
  ws.addEventListener('error', () => {
    if (!established) {
      try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch {}
    }
    cleanup();
  });

  clientSocket.on('data', (chunk) => {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    ws.send(chunk);
  });
  clientSocket.on('end', cleanup);
  clientSocket.on('error', cleanup);
});

server.listen(LISTEN_PORT, '127.0.0.1', () => {
  console.log(`[local_proxy] HTTP CONNECT proxy listening on 127.0.0.1:${LISTEN_PORT} -> ${RELAY_BASE_WS}`);
});
