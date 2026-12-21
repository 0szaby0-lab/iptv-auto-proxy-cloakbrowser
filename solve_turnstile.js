// Keyless CloakBrowser (0.6.5) direct-CDP Turnstile solver (low RAM + hardened timeouts for Render 512MB)
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

const DEFAULT_TARGET_URL = 'https://iptvload.org/free-iptv-trial-24-hours/';
const DEFAULT_SITEKEY = '0x4AAAAAAGBN3ovuTvtx0lnr';

class SimpleCdpClient {
  constructor(wsUrl) {
    this.id = 0;
    this.closed = false;
    this.pending = new Map();
    this.handlers = new Map();
    this.ws = new WebSocket(wsUrl);
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (err) => reject(err?.error || new Error('CDP WebSocket error')), { once: true });
      this.ws.addEventListener('close', () => reject(new Error('CDP WebSocket closed before open')), { once: true });
    });
    this.ws.addEventListener('close', () => {
      this.rejectAll(new Error('CDP WebSocket closed'));
    });
    this.ws.addEventListener('error', () => {
      this.rejectAll(new Error('CDP WebSocket error'));
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result);
      } else if (msg.method) {
        const list = this.handlers.get(msg.method);
        if (list) {
          for (const fn of list) {
            try { fn(msg.params, msg.sessionId); } catch {}
          }
        }
      }
    });
  }

  rejectAll(err) {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }

  async send(method, params = {}, sessionId = undefined, timeoutMs = 20000) {
    if (this.closed) throw new Error('CDP already closed');
    await this.ready;
    if (this.closed) throw new Error('CDP already closed');
    const id = ++this.id;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout (${method})`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    this.rejectAll(new Error('CDP closed'));
    try { this.ws.close(); } catch {}
  }
}

async function moveAndClick(cdp, sessionId, cx, cy, isAborted) {
  const startX = 90 + Math.random() * 80;
  const startY = 90 + Math.random() * 80;
  const steps = 3;
  try {
    for (let s = 1; s <= steps; s++) {
      if (isAborted()) return;
      const t = s / steps;
      const x = startX + (cx - startX) * t;
      const y = startY + (cy - startY) * t;
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sessionId, 30000);
      await new Promise(r => setTimeout(r, 15 + Math.floor(Math.random() * 10)));
    }
    if (isAborted()) return;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 }, sessionId, 30000);
    await new Promise(r => setTimeout(r, 55));
    if (isAborted()) return;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 }, sessionId, 30000);
  } catch (err) {
    if (!isAborted()) {
      console.log(`[CloakBrowser] Kattintás figyelmeztetés: ${err.message}`);
    }
  }
}

async function solveTurnstileWithCloakBrowser(targetUrl = DEFAULT_TARGET_URL, options = {}) {
  const sitekey = options.sitekey || DEFAULT_SITEKEY;
  const action = options.action || null;
  const signal = options.signal || null;
  const maxWallMs = Number(options.maxWallMs || 95000);
  const initialClickDelayMs = Number(options.initialClickDelayMs || 11000);
  const clickCooldownMs = Number(options.clickCooldownMs || 16000);
  const useBlank = options.useBlank !== undefined ? Boolean(options.useBlank) : true;
  const headless = options.headless !== undefined
    ? Boolean(options.headless)
    : process.env.CB_HEADLESS !== 'false';

  if (signal && signal.aborted) {
    console.log(`[CloakBrowser] Indítás kihagyva: a folyamat megszakítva.`);
    return null;
  }

  if (!process.env.CLOAKBROWSER_SUPPRESS_FONT_WARNING) {
    process.env.CLOAKBROWSER_SUPPRESS_FONT_WARNING = '1';
  }

  const { buildLaunchOptions } = await import('cloakbrowser');
  const opts = await buildLaunchOptions({ headless });

  const userDataDir = `/tmp/cb_prof_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  fs.mkdirSync(userDataDir, { recursive: true });

  const chromeArgs = [
    ...(opts.args || ['--no-sandbox']),
    headless ? '--headless=new' : '',
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    '--window-size=1024,768',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-translate',
    '--no-first-run',
    '--mute-audio',
    '--renderer-process-limit=1',
    '--js-flags=--max-old-space-size=96',
    'about:blank'
  ].filter(Boolean);

  console.log(`[CloakBrowser] Indítás CDP módban (headless=${headless}, blank=${useBlank}, url=${targetUrl}, sitekey=${sitekey.slice(0, 12)}...)...`);

  const proc = spawn(opts.executablePath, chromeArgs, {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: opts.env || process.env
  });

  let cdp = null;
  let chromeExited = false;
  let timedOut = false;
  let closing = false;
  const startedAt = Date.now();
  const isAborted = () => chromeExited || timedOut || closing || Boolean(signal && signal.aborted) || (Date.now() - startedAt > maxWallMs);

  const onExternalAbort = () => {
    timedOut = true;
    console.log(`[CloakBrowser] Külső megszakítás (timeout/abort), Chrome leállítása...`);
    if (cdp) cdp.close();
    try { proc.kill('SIGKILL'); } catch {}
  };
  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const watchdog = setTimeout(() => {
    timedOut = true;
    console.log(`[CloakBrowser] Hard watchdog timeout (${Math.round(maxWallMs / 1000)}s), Chrome leállítása...`);
    if (cdp) cdp.close();
    try { proc.kill('SIGKILL'); } catch {}
  }, maxWallMs + 3000);

  proc.once('exit', (code, sig) => {
    chromeExited = true;
    if (!timedOut && !closing && ((code !== null && code !== 0) || sig)) {
      console.log(`[CloakBrowser] Chromium váratlanul kilépett (code=${code}, sig=${sig}).`);
    }
    if (cdp) cdp.close();
  });

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('DevTools WebSocket timeout (15s)')), 15000);
      const rl = readline.createInterface({ input: proc.stderr });
      rl.on('line', (line) => {
        const m = line.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) {
          clearTimeout(timer);
          rl.close();
          resolve(m[1]);
        }
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        rl.close();
        reject(new Error(`Chromium kilépett indításkor (code=${code})`));
      });
    });

    cdp = new SimpleCdpClient(wsUrl);
    const { targetInfos } = await cdp.send('Target.getTargets');
    let pageTarget = targetInfos.find(t => t.type === 'page');
    if (!pageTarget) {
      const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
      pageTarget = { targetId: created.targetId };
    }
    const { sessionId } = await cdp.send('Target.attachToTarget', {
      targetId: pageTarget.targetId,
      flatten: true
    });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);

    cdp.on('Runtime.consoleAPICalled', (ev) => {
      const txt = (ev.args || []).map(a => a.value ?? a.description ?? '').join(' ');
      if (txt.includes('[TS]') || ev.type === 'error') {
        console.log(`[CloakBrowser Console:${ev.type}] ${txt}`);
      }
    });
    cdp.on('Network.responseReceived', (ev) => {
      const st = ev.response && ev.response.status;
      const u = ev.response && ev.response.url;
      if (st >= 400 && u && u.includes('cloudflare')) {
        console.log(`[CloakBrowser HTTP ${st}] ${u.slice(0, 120)}`);
      }
    });

    const normalizedTarget = targetUrl.replace(/\/$/, '');

    if (useBlank && sitekey) {
      const harnessHtml = `<!doctype html><html><head><link rel="icon" href="data:,"></head><body style="margin:40px"><div id="ivl-ts-box"></div><input type="hidden" id="tok"><script>window.__tsStatus="init";window.onTs=function(){window.__tsStatus="api_loaded";var cfg={sitekey:${JSON.stringify(sitekey)},callback:function(t){window.__tsStatus="solved";document.getElementById("tok").value=t;},"error-callback":function(e){window.__tsStatus="err:"+e;},"expired-callback":function(){window.__tsStatus="expired";},"timeout-callback":function(){window.__tsStatus="timeout";},"unsupported-callback":function(){window.__tsStatus="unsupported";}};if(${JSON.stringify(action || '')}){cfg.action=${JSON.stringify(action)};}turnstile.render("#ivl-ts-box",cfg);};</script><script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onTs" async></script></body></html>`;
      const harnessB64 = Buffer.from(harnessHtml, 'utf8').toString('base64');

      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: `${normalizedTarget}*` }] }, sessionId);
      cdp.on('Fetch.requestPaused', async (ev) => {
        if (isAborted()) return;
        const u = ev.request.url || '';
        if (u === targetUrl || u.replace(/\/$/, '') === normalizedTarget) {
          await cdp.send('Fetch.fulfillRequest', {
            requestId: ev.requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
            body: harnessB64
          }, sessionId).catch(() => {});
        } else {
          await cdp.send('Fetch.continueRequest', { requestId: ev.requestId }, sessionId).catch(() => {});
        }
      });
    } else {
      await cdp.send('Network.setBlockedURLs', {
        urls: [
          '*.png', '*.jpg', '*.jpeg', '*.gif', '*.webp', '*.svg', '*.woff', '*.woff2', '*.ttf', '*.mp4', '*.webm',
          '*googlesyndication*', '*doubleclick*', '*google-analytics*', '*googletagmanager*', '*facebook*', '*yandex*', '*hotjar*'
        ]
      }, sessionId);
    }

    await cdp.send('Page.navigate', { url: targetUrl }, sessionId, 15000);
    await new Promise(r => setTimeout(r, 1500));

    if (!useBlank && !isAborted()) {
      await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const f = document.querySelector('form.wpforms-form') || document.querySelector('form');
          if (f) f.scrollIntoView({ behavior: 'instant', block: 'center' });
          window.dispatchEvent(new Event('scroll'));
          window.dispatchEvent(new Event('mousemove'));
        })()`
      }, sessionId).catch(() => {});
      await new Promise(r => setTimeout(r, 2000));
      if (!isAborted()) {
        await cdp.send('Runtime.evaluate', {
          expression: `(() => {
            const b = document.getElementById('ivl-ts-box');
            if (b) b.scrollIntoView({ behavior: 'instant', block: 'center' });
          })()`
        }, sessionId).catch(() => {});
      }
    }

    let seenAtMs = null;
    let lastClickMs = 0;
    let clickCount = 0;
    const maxClicks = 3;
    let lastTsStatus = '';
    let errSinceMs = null;

    while (!isAborted()) {
      await new Promise(r => setTimeout(r, 1000));
      if (isAborted()) break;

      const ev = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const a = document.getElementById('tok')?.value || '';
          const b = document.querySelector('input[name="cf-turnstile-response"], input[name="cf_challenge_response"], #ivl-ts-box input')?.value || '';
          const w = (window.tok && typeof window.tok === 'string') ? window.tok : '';
          const tok = a.length > 10 ? a : (b.length > 10 ? b : (w.length > 10 ? w : ''));
          const box = document.querySelector('#ivl-ts-box, .cf-turnstile, [data-sitekey]');
          const r = box ? box.getBoundingClientRect() : null;
          return JSON.stringify({ tok, st: window.__tsStatus || '', rect: r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null });
        })()`
      }, sessionId).catch(() => null);

      const raw = ev && ev.result && ev.result.value;
      if (!raw) continue;

      let state;
      try { state = JSON.parse(raw); } catch { continue; }

      const now = Date.now();
      const elapsedSec = Math.round((now - startedAt) / 1000);
      if (state.st && state.st !== lastTsStatus) {
        lastTsStatus = state.st;
        if (state.st !== 'init' && state.st !== 'api_loaded') {
          console.log(`[CloakBrowser] Turnstile állapot: ${state.st} @ ${elapsedSec}s`);
        }
      }

      if (state.tok) {
        console.log(`[CloakBrowser] Turnstile token sikeresen lekérve (${elapsedSec}s, len=${state.tok.length}).`);
        return state.tok;
      }

      if (state.st && (state.st.startsWith('err:') || state.st === 'unsupported')) {
        if (errSinceMs === null) errSinceMs = now;
        else if (now - errSinceMs >= 7000) {
          console.log(`[CloakBrowser] Turnstile tartós hiba (${state.st} @ ${elapsedSec}s), korai kilépés...`);
          return null;
        }
      } else {
        errSinceMs = null;
      }

      if (state.rect && state.rect.w > 20 && state.rect.h > 20) {
        if (seenAtMs === null) {
          seenAtMs = now;
          console.log(`[CloakBrowser] Widget látható (${Math.round(state.rect.w)}x${Math.round(state.rect.h)}) @ ${elapsedSec}s`);
        }
        if (clickCount < maxClicks && now - seenAtMs >= initialClickDelayMs && now - lastClickMs >= clickCooldownMs) {
          clickCount++;
          const cx = state.rect.x + 25 + Math.random() * 6;
          const cy = state.rect.y + state.rect.h / 2 + (Math.random() - 0.5) * 4;
          console.log(`[CloakBrowser] Turnstile checkbox kattintás (${cx.toFixed(1)}, ${cy.toFixed(1)})...`);
          await moveAndClick(cdp, sessionId, cx, cy, isAborted);
          lastClickMs = Date.now();
        }
      }
    }

    console.log(`[CloakBrowser] Nem érkezett Turnstile token ${Math.round((Date.now() - startedAt) / 1000)}s alatt.`);
    return null;
  } catch (err) {
    console.log(`[CloakBrowser] Megszakadt: ${err.message}`);
    return null;
  } finally {
    closing = true;
    clearTimeout(watchdog);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    if (cdp) cdp.close();
    try { proc.kill('SIGKILL'); } catch {}
    await new Promise(r => setTimeout(r, 300));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

module.exports = { solveTurnstileWithCloakBrowser };

if (require.main === module) {
  const urlArg = process.argv[2] || DEFAULT_TARGET_URL;
  const sitekeyArg = process.argv[3] || DEFAULT_SITEKEY;
  const actionArg = process.argv[4] || null;
  solveTurnstileWithCloakBrowser(urlArg, { sitekey: sitekeyArg, action: actionArg })
    .then((token) => {
      if (token) {
        console.log(`__TURNSTILE_JSON__:${JSON.stringify({ ok: true, token })}`);
        process.exit(0);
      } else {
        console.log(`__TURNSTILE_JSON__:${JSON.stringify({ ok: false, error: 'Token not obtained' })}`);
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error('[CloakBrowser] Hiba:', err.message || err);
      console.log(`__TURNSTILE_JSON__:${JSON.stringify({ ok: false, error: err.message || String(err) })}`);
      process.exit(1);
    });
}
