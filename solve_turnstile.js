// Keyless CloakBrowser (0.6.5) direct-CDP Turnstile solver (single-session low CPU/RAM for Render 512MB)
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

const DEFAULT_TARGET_URL = 'https://iptvload.org/free-iptv-trial-24-hours/';
const DEFAULT_SITEKEY = '0x4AAAAAAGBN3ovuTvtx0lnr';

function cleanupStaleChromeProfiles(maxAgeMs = 20 * 60 * 1000) {
  try {
    const now = Date.now();
    for (const name of fs.readdirSync('/tmp')) {
      if (!name.startsWith('cb_prof_')) continue;
      const fullPath = path.join('/tmp', name);
      try {
        const st = fs.statSync(fullPath);
        if (now - st.mtimeMs >= maxAgeMs) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        }
      } catch {}
    }
  } catch {}
}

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

  off(method, fn) {
    const list = this.handlers.get(method);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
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

function createTurnstileSession(sessionOpts = {}) {
  const signal = sessionOpts.signal || null;
  const headless = sessionOpts.headless !== undefined
    ? Boolean(sessionOpts.headless)
    : process.env.CB_HEADLESS !== 'false';
  const windowSize = sessionOpts.windowSize || process.env.CB_WINDOW_SIZE || '1024,768';
  const maxOldSpaceMb = Number(sessionOpts.maxOldSpaceMb || 96);

  let proc = null;
  let cdp = null;
  let userDataDir = null;
  let chromeExited = false;
  let closing = false;
  let usedInitialTab = false;

  const killChrome = () => {
    const activeCdp = cdp;
    const activeProc = proc;
    cdp = null;
    proc = null;
    chromeExited = true;
    if (activeCdp) {
      if (!activeCdp.closed) {
        try { activeCdp.send('Browser.close', {}, undefined, 1500).catch(() => {}); } catch {}
      }
      setTimeout(() => {
        try { activeCdp.close(); } catch {}
        if (activeProc) {
          try { activeProc.kill('SIGKILL'); } catch {}
        }
      }, 300);
    } else if (activeProc) {
      try { activeProc.kill('SIGKILL'); } catch {}
    }
  };

  const onSessionAbort = () => {
    closing = true;
    console.log(`[CloakBrowser] Külső megszakítás (timeout/abort), Chrome leállítása...`);
    killChrome();
  };
  if (signal) {
    signal.addEventListener('abort', onSessionAbort, { once: true });
  }

  async function ensureStarted() {
    if (proc && cdp && !cdp.closed && !chromeExited) return;

    cleanupStaleChromeProfiles();

    if (!process.env.CLOAKBROWSER_SUPPRESS_FONT_WARNING) {
      process.env.CLOAKBROWSER_SUPPRESS_FONT_WARNING = '1';
    }

    const { buildLaunchOptions } = await import('cloakbrowser');
    const opts = await buildLaunchOptions({ headless });

    if (userDataDir) {
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    }
    userDataDir = `/tmp/cb_prof_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    fs.mkdirSync(userDataDir, { recursive: true });
    chromeExited = false;
    usedInitialTab = false;

    const fpPlatform = process.env.CB_FP_PLATFORM || (process.platform === 'linux' ? 'linux' : '');
    const baseArgs = (opts.args || ['--no-sandbox']).filter(a => !(fpPlatform && String(a).startsWith('--fingerprint-platform=')));

    const chromeArgs = [
      ...baseArgs,
      fpPlatform ? `--fingerprint-platform=${fpPlatform}` : '',
      headless ? '--headless=new' : '',
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-port=0',
      `--window-size=${windowSize}`,
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-translate',
      '--no-first-run',
      '--mute-audio',
      '--renderer-process-limit=1',
      `--js-flags=--max-old-space-size=${maxOldSpaceMb}`,
      (process.env.DISABLE_BROWSER_PROXY !== '1' && process.env.PROXY_URL) ? `--proxy-server=${process.env.PROXY_URL}` : '',
      'about:blank'
    ].filter(Boolean);

    console.log(`[CloakBrowser] Közös Chrome indítás (${windowSize}, V8=${maxOldSpaceMb}MB, headless=${headless}, fp=${fpPlatform || 'default'})...`);
    const currentProc = spawn(opts.executablePath, chromeArgs, {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: opts.env || process.env
    });
    proc = currentProc;

    currentProc.once('exit', (code, sig) => {
      if (proc === currentProc) chromeExited = true;
      if (!closing && ((code !== null && code !== 0) || sig)) {
        console.log(`[CloakBrowser] Chromium kilépett (code=${code}, sig=${sig}).`);
      }
      if (cdp && proc === currentProc) cdp.close();
    });

    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('DevTools WebSocket timeout (15s)')), 15000);
      const rl = readline.createInterface({ input: currentProc.stderr });
      rl.on('line', (line) => {
        const m = line.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) {
          clearTimeout(timer);
          rl.close();
          resolve(m[1]);
        }
      });
      currentProc.once('exit', (code) => {
        clearTimeout(timer);
        rl.close();
        reject(new Error(`Chromium kilépett indításkor (code=${code})`));
      });
    });

    cdp = new SimpleCdpClient(wsUrl);
  }

  async function solve(targetUrl = DEFAULT_TARGET_URL, options = {}) {
    const sitekey = options.sitekey || DEFAULT_SITEKEY;
    const action = options.action || null;
    const callSignal = options.signal || signal;
    const maxWallMs = Number(options.maxWallMs || 95000);
    const initialClickDelayMs = Number(options.initialClickDelayMs || process.env.CB_CLICK_DELAY_MS || 11000);
    const clickCooldownMs = Number(options.clickCooldownMs || 16000);
    const pollIntervalMs = Number(options.pollIntervalMs || 1000);
    const useBlank = options.useBlank !== undefined ? Boolean(options.useBlank) : true;

    if (closing || (callSignal && callSignal.aborted)) {
      console.log(`[CloakBrowser] Indítás kihagyva: a folyamat megszakítva.`);
      return null;
    }

    let solveTimedOut = false;
    const startedAt = Date.now();
    const isAborted = () => closing || chromeExited || solveTimedOut || Boolean(callSignal && callSignal.aborted) || (Date.now() - startedAt > maxWallMs);

    const watchdog = setTimeout(() => {
      solveTimedOut = true;
      console.log(`[CloakBrowser] Solve timeout (${Math.round(maxWallMs / 1000)}s), Chrome újraindításra jelölve...`);
      killChrome();
    }, maxWallMs + 3000);

    let targetId = null;
    let ownTarget = false;
    let sessionId = null;
    let consoleListener = null;
    let fetchListener = null;
    let netListener = null;
    let solved = false;

    try {
      await ensureStarted();
      if (isAborted()) return null;

      console.log(`[CloakBrowser] Turnstile megoldás (blank=${useBlank}, url=${targetUrl}, sitekey=${sitekey.slice(0, 12)}...)...`);

      if (!usedInitialTab) {
        usedInitialTab = true;
        const { targetInfos } = await cdp.send('Target.getTargets');
        const pageTarget = targetInfos.find(t => t.type === 'page');
        if (pageTarget) {
          targetId = pageTarget.targetId;
        }
      }
      if (!targetId) {
        ownTarget = true;
        const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
        targetId = created.targetId;
      }

      const attached = await cdp.send('Target.attachToTarget', {
        targetId,
        flatten: true
      });
      sessionId = attached.sessionId;

      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Network.enable', {}, sessionId);
      netListener = (ev, evSess) => {
        if (evSess !== sessionId) return;
        const st = ev.response && ev.response.status;
        const u = ev.response && ev.response.url;
        if (st >= 400 && u && u.includes('cloudflare')) {
          console.log(`[CloakBrowser HTTP ${st}] ${u.slice(0, 120)}`);
        }
      };
      cdp.on('Network.responseReceived', netListener);

      consoleListener = (ev, evSess) => {
        if (evSess !== sessionId) return;
        const txt = (ev.args || []).map(a => a.value ?? a.description ?? '').join(' ');
        if (txt.includes('[TS]') || ev.type === 'error') {
          console.log(`[CloakBrowser Console:${ev.type}] ${txt}`);
        }
      };
      cdp.on('Runtime.consoleAPICalled', consoleListener);

      const normalizedTarget = targetUrl.replace(/\/$/, '');

      if (useBlank && sitekey) {
        const harnessHtml = `<!doctype html><html><head><link rel="icon" href="data:,"></head><body style="margin:40px"><div id="ivl-ts-box"></div><input type="hidden" id="tok"><script>window.__tsStatus="init";window.onTs=function(){window.__tsStatus="api_loaded";var cfg={sitekey:${JSON.stringify(sitekey)},callback:function(t){window.__tsStatus="solved";document.getElementById("tok").value=t;},"error-callback":function(e){window.__tsStatus="err:"+e;},"expired-callback":function(){window.__tsStatus="expired";},"timeout-callback":function(){window.__tsStatus="timeout";},"unsupported-callback":function(){window.__tsStatus="unsupported";}};if(${JSON.stringify(action || '')}){cfg.action=${JSON.stringify(action)};}turnstile.render("#ivl-ts-box",cfg);};</script><script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onTs" async></script></body></html>`;
        const harnessB64 = Buffer.from(harnessHtml, 'utf8').toString('base64');

        await cdp.send('Fetch.enable', { patterns: [{ urlPattern: `${normalizedTarget}*` }] }, sessionId);
        fetchListener = async (ev, evSess) => {
          if (evSess !== sessionId || isAborted()) return;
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
        };
        cdp.on('Fetch.requestPaused', fetchListener);
      } else {
        await cdp.send('Network.enable', {}, sessionId);
        await cdp.send('Network.setBlockedURLs', {
          urls: [
            '*.png', '*.jpg', '*.jpeg', '*.gif', '*.webp', '*.svg', '*.woff', '*.woff2', '*.ttf', '*.mp4', '*.webm',
            '*googlesyndication*', '*doubleclick*', '*google-analytics*', '*googletagmanager*', '*facebook*', '*yandex*', '*hotjar*'
          ]
        }, sessionId);
      }

      await cdp.send('Page.navigate', { url: targetUrl }, sessionId, 15000);
      await new Promise(r => setTimeout(r, 1500));

      if (process.env.CB_SKIP_FP !== '1') {
        const fpEv = await cdp.send('Runtime.evaluate', {
          expression: `(() => {
            try {
              const c = document.createElement('canvas');
              const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
              const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
              const renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : (gl ? gl.getParameter(gl.RENDERER) : 'no_gl');
              return JSON.stringify({ gl: renderer, wd: navigator.webdriver, ua: navigator.userAgent.slice(0, 60) });
            } catch (e) { return e.message; }
          })()`
        }, sessionId, 5000).catch(() => null);
        if (fpEv && fpEv.result && fpEv.result.value) {
          console.log(`[CloakBrowser FP] ${fpEv.result.value}`);
        }
      }

      if (!useBlank && !isAborted()) {
        await cdp.send('Runtime.evaluate', {
          expression: `(() => {
            const f = document.querySelector('form.wpforms-form') || document.querySelector('form');
            if (f) f.scrollIntoView({ behavior: 'instant', block: 'center' });
            window.dispatchEvent(new Event('scroll'));
            window.dispatchEvent(new Event('mousemove'));
          })()`
        }, sessionId).catch(() => {});
        await new Promise(r => setTimeout(r, 1500));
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
        await new Promise(r => setTimeout(r, pollIntervalMs));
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
          solved = true;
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
      clearTimeout(watchdog);
      if (solved && cdp && !cdp.closed) {
        if (consoleListener) cdp.off('Runtime.consoleAPICalled', consoleListener);
        if (fetchListener) cdp.off('Fetch.requestPaused', fetchListener);
        if (netListener) cdp.off('Network.responseReceived', netListener);
        if (ownTarget && targetId) {
          await cdp.send('Target.closeTarget', { targetId }, undefined, 5000).catch(() => {});
        } else if (sessionId) {
          await cdp.send('Fetch.disable', {}, sessionId, 3000).catch(() => {});
          await cdp.send('Page.navigate', { url: 'about:blank' }, sessionId, 5000).catch(() => {});
          await cdp.send('Target.detachFromTarget', { sessionId }, undefined, 3000).catch(() => {});
        }
      } else if (!solved) {
        // Sikertelen megoldásnál friss Chrome példányt kényszerítünk a következő próbálkozásra
        killChrome();
        if (userDataDir) {
          try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
          userDataDir = null;
        }
      }
    }
  }

  async function close() {
    closing = true;
    if (signal) signal.removeEventListener('abort', onSessionAbort);
    killChrome();
    await new Promise(r => setTimeout(r, 250));
    if (userDataDir) {
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
      userDataDir = null;
    }
  }

  return {
    solve,
    close,
    getPid: () => (proc ? proc.pid : null)
  };
}

async function solveTurnstileWithCloakBrowser(targetUrl = DEFAULT_TARGET_URL, options = {}) {
  if (options.session) {
    return await options.session.solve(targetUrl, options);
  }
  const session = createTurnstileSession(options);
  try {
    return await session.solve(targetUrl, options);
  } finally {
    await session.close();
  }
}

module.exports = { solveTurnstileWithCloakBrowser, createTurnstileSession };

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
