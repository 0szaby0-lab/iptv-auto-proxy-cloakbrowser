// Minimal zero-dependency RFC 6455 WebSocket-to-TCP relay (strictly auth-gated & domain-whitelisted)
const crypto = require('node:crypto');
const net = require('node:net');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const ALLOWED_BASE_DOMAINS = [
  'iptvload.org',
  'smailpro.com',
  'api.sonjj.com',
  'challenges.cloudflare.com'
];

function isAllowedTarget(host, port) {
  if (port !== 443 && port !== 80) return false;
  const h = String(host || '').toLowerCase().trim();
  if (!h) return false;
  return ALLOWED_BASE_DOMAINS.some(d => h === d || h.endsWith(`.${d}`));
}

function encodeWsFrame(opcode, payloadBuf) {
  const data = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function attachWsRelay(httpServer, checkAuth) {
  httpServer.on('upgrade', (req, clientSocket, head) => {
    const rejectHttp = (code, msg) => {
      try {
        clientSocket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      } catch {}
      clientSocket.destroy();
    };

    let parsed;
    try {
      parsed = new URL(req.url, 'http://localhost');
    } catch {
      return rejectHttp(400, 'Bad Request');
    }

    if (parsed.pathname !== '/ws-relay') {
      return rejectHttp(404, 'Not Found');
    }

    const user = parsed.searchParams.get('username') || '';
    const pass = parsed.searchParams.get('password') || '';
    if (!checkAuth(user, pass)) {
      return rejectHttp(401, 'Unauthorized');
    }

    const targetHost = parsed.searchParams.get('host') || '';
    const targetPort = Number(parsed.searchParams.get('port') || 443);
    if (!isAllowedTarget(targetHost, targetPort)) {
      return rejectHttp(403, 'Forbidden Target');
    }

    const wsKey = req.headers['sec-websocket-key'];
    if (!wsKey) {
      return rejectHttp(400, 'Missing WebSocket Key');
    }

    const accept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    const upstream = net.connect({ host: targetHost, port: targetPort });
    let closed = false;
    let upgraded = false;
    let wsBuffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);

    const cleanup = () => {
      if (closed) return;
      closed = true;
      try { clientSocket.destroy(); } catch {}
      try { upstream.destroy(); } catch {}
    };

    upstream.setTimeout(30000);
    upstream.on('timeout', cleanup);
    upstream.on('error', () => {
      if (!upgraded) rejectHttp(502, 'Bad Gateway');
      cleanup();
    });
    clientSocket.on('error', cleanup);
    clientSocket.on('close', cleanup);
    upstream.on('close', cleanup);

    upstream.once('connect', () => {
      if (closed) return;
      upgraded = true;
      clientSocket.setNoDelay(true);
      upstream.setNoDelay(true);
      clientSocket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      processFrames();
    });

    upstream.on('data', (chunk) => {
      if (closed || !clientSocket.writable) return;
      clientSocket.write(encodeWsFrame(0x02, chunk));
    });

    function processFrames() {
      while (!closed && wsBuffer.length >= 2) {
        const byte0 = wsBuffer[0];
        const byte1 = wsBuffer[1];
        const opcode = byte0 & 0x0f;
        const masked = (byte1 & 0x80) !== 0;
        let payloadLen = byte1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (wsBuffer.length < 4) break;
          payloadLen = wsBuffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (wsBuffer.length < 10) break;
          payloadLen = Number(wsBuffer.readBigUInt64BE(2));
          offset = 10;
        }

        const maskSize = masked ? 4 : 0;
        if (wsBuffer.length < offset + maskSize + payloadLen) break;

        let payload = wsBuffer.subarray(offset + maskSize, offset + maskSize + payloadLen);
        if (masked) {
          const mask = wsBuffer.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i] ^ mask[i & 3];
          }
          payload = unmasked;
        }
        wsBuffer = wsBuffer.subarray(offset + maskSize + payloadLen);

        if (opcode === 0x08) {
          try { clientSocket.write(encodeWsFrame(0x08, Buffer.alloc(0))); } catch {}
          return cleanup();
        }
        if (opcode === 0x09) {
          try { clientSocket.write(encodeWsFrame(0x0a, payload)); } catch {}
          continue;
        }
        if (opcode === 0x01 || opcode === 0x02 || opcode === 0x00) {
          if (upstream.writable && payload.length > 0) {
            upstream.write(payload);
          }
        }
      }
    }

    clientSocket.on('data', (chunk) => {
      if (closed || !upgraded) return;
      wsBuffer = Buffer.concat([wsBuffer, chunk]);
      processFrames();
    });
  });
}

module.exports = { attachWsRelay, isAllowedTarget };
