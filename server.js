// Node.js — IPTV auto-registration & Xtream Codes proxy service
// Automatic SmailPro Gmail generation + Cloudflare Turnstile bypass + 22h renewal cycle

const express = require('express');
const https = require('https');
const http = require('http');
const zlib = require('zlib');
const { Readable, PassThrough } = require('stream');
const { pipeline } = require('stream/promises');
const { URL } = require('url');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { solveTurnstileWithCloakBrowser, createTurnstileSession } = require('./solve_turnstile');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

// in-memory log buffer for /logs endpoint
const runtimeLogs = [];
const origLog = console.log;
const origErr = console.error;
console.log = (...args) => {
  const line = `[${new Date().toISOString()}] ${args.map(a => typeof a === 'object' ? JSON.stringify(a) : a).join(' ')}`;
  runtimeLogs.push(line);
  if (runtimeLogs.length > 500) runtimeLogs.shift();
  origLog(...args);
};
console.error = (...args) => {
  const line = `[${new Date().toISOString()}] [ERR] ${args.map(a => typeof a === 'object' ? JSON.stringify(a) : a).join(' ')}`;
  runtimeLogs.push(line);
  if (runtimeLogs.length > 500) runtimeLogs.shift();
  origErr(...args);
};

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// log all incoming HTTP requests
app.use((req, res, next) => {
  if (req.path !== '/logs') {
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    console.log(`[HTTP] ${req.method} ${req.originalUrl} from ${ip} (UA: ${req.headers['user-agent'] || 'none'})`);
  }
  next();
});

// ─── config ───────────────────────────────────────────────────────
const TARGET_URL = 'https://iptvload.org/free-iptv-trial-24-hours/';
const REGISTER_INTERVAL_HOURS = 22;
const RENDER_FALLBACK_HOURS = 23;
const CYCLE_INTERVAL_HOURS = Number(process.env.CYCLE_INTERVAL_HOURS || RENDER_FALLBACK_HOURS);
const IS_REGISTER_ONCE_CLI = process.argv.includes('--register-once');

// random data pools
const FIRST_NAMES = [
  'James', 'Robert', 'John', 'Michael', 'David', 'William', 'Richard', 'Joseph',
  'Thomas', 'Christopher', 'Charles', 'Daniel', 'Matthew', 'Anthony', 'Mark',
  'Steven', 'Paul', 'Andrew', 'Joshua', 'Kenneth', 'Kevin', 'Brian', 'George',
  'Timothy', 'Ronald', 'Edward', 'Jason', 'Jeffrey', 'Ryan', 'Jacob',
  'Mary', 'Patricia', 'Jennifer', 'Linda', 'Barbara', 'Elizabeth', 'Susan',
  'Jessica', 'Sarah', 'Karen', 'Lisa', 'Nancy', 'Betty', 'Margaret', 'Sandra',
  'Ashley', 'Dorothy', 'Kimberly', 'Emily', 'Donna', 'Michelle', 'Carol',
  'Amanda', 'Melissa', 'Deborah', 'Stephanie', 'Rebecca', 'Sharon', 'Laura'
];

const LAST_NAMES = [
  'Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis',
  'Rodriguez', 'Martinez', 'Hernandez', 'Lopez', 'Gonzalez', 'Wilson', 'Anderson',
  'Thomas', 'Taylor', 'Moore', 'Jackson', 'Martin', 'Lee', 'Perez', 'Thompson',
  'White', 'Harris', 'Sanchez', 'Clark', 'Ramirez', 'Lewis', 'Robinson'
];

const COUNTRIES = [
  'United States', 'United Kingdom', 'Canada', 'Germany', 'France',
  'Netherlands', 'Australia', 'Sweden', 'Denmark', 'Norway',
  'Belgium', 'Switzerland', 'Austria', 'Ireland', 'Finland',
  'Spain', 'Italy', 'Portugal', 'Greece', 'Poland',
  'Romania', 'Czechia', 'Hungary', 'Brazil', 'Mexico'
];

// exact values from WPForms field 5 select options
const DEVICES = ['Android Box', 'Smart TV', 'Fire Tv Stick', 'Apple TV', 'Nvidia Shield', 'Formuler'];
// exact values from WPForms field 9 select options (Xtream Codes apps only)
const APPS = ['Iptv Smarters Pro', 'Tivimate', 'Kodi', 'OTT Player', 'GSE Smart IPTV'];

// ─── helpers ──────────────────────────────────────────────────────

let nextRegistrationTime = null;

function formatBucharestTime(date = new Date()) {
  try {
    return new Intl.DateTimeFormat('hu-HU', {
      timeZone: 'Europe/Bucharest',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function sleep(ms, signal = null) {
  if (signal && signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function httpRequest(url, options = {}) {
  // Cloudflare TLS ujjlenyomat-hamisítás (curl_cffi Chrome 120) az iptvload.org kérésekhez
  if (url.includes('iptvload.org') || options.useTlsClient) {
    return new Promise((resolve) => {
      const scriptPath = path.join(__dirname, 'tls_client.py');
      const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
      const pyProc = spawn(pyCmd, [scriptPath]);
      let stdout = '';
      let stderr = '';
      pyProc.stdout.on('data', d => stdout += d);
      pyProc.stderr.on('data', d => stderr += d);
      pyProc.on('close', () => {
        try {
          const res = JSON.parse(stdout);
          if (res.ok) {
            return resolve({
              status: res.status,
              headers: res.headers || {},
              body: res.body || '',
              cookies: res.cookies || []
            });
          }
        } catch (e) {}
        resolve({ status: 500, headers: {}, body: stdout || stderr, cookies: [] });
      });
      pyProc.on('error', (err) => {
        resolve({ status: 500, headers: {}, body: err.message, cookies: [] });
      });

      const payload = {
        url,
        method: options.method || 'GET',
        headers: options.headers || {},
        data: options.body,
        timeout: Math.floor((options.timeout || 25000) / 1000)
      };
      pyProc.stdin.write(JSON.stringify(payload));
      pyProc.stdin.end();
    });
  }

  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === 'https:' ? https : http;
    const reqOptions = {
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      timeout: options.timeout || 20000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        ...options.headers
      }
    };

    const req = client.request(reqOptions, (res) => {
      let data = '';
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        const redirectUrl = new URL(res.headers.location, url).toString();
        return resolve(httpRequest(redirectUrl, options));
      }
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data, cookies: res.headers['set-cookie'] || [] }));
    });

    req.on('timeout', () => {
      req.destroy(new Error(`request timeout after ${reqOptions.timeout}ms`));
    });

    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

// ─── Cloudflare Turnstile Token Lekérés (CloakBrowser / Env / opcionális tartalék) ───
async function getTurnstileToken(targetUrl = TARGET_URL, sitekey = '0x4AAAAAAGBN3ovuTvtx0lnr', action = null, signal = null, tsSession = null) {
  if (signal && signal.aborted) return null;

  if (process.env.TURNSTILE_TOKEN && sitekey === '0x4AAAAAAGBN3ovuTvtx0lnr') {
    console.log(`[Turnstile] Kézi token betöltve: ${process.env.TURNSTILE_TOKEN.substring(0, 15)}...`);
    return process.env.TURNSTILE_TOKEN;
  }

  // 1. CloakBrowser (~0.6.5, kulcs nélküli alacsony memóriás CDP megoldó)
  try {
    console.log(`[*] Turnstile token lekérése (CloakBrowser 0.6.5, sitekey: ${sitekey.substring(0, 12)}...)...`);
    const cbToken = await solveTurnstileWithCloakBrowser(targetUrl, { sitekey, action, useBlank: true, signal, session: tsSession });
    if (cbToken && cbToken.length > 10) {
      console.log(`[+] CloakBrowser sikeres! Token: ${cbToken.substring(0, 25)}...`);
      return cbToken;
    }
  } catch (err) {
    console.log(`[-] CloakBrowser hiba: ${err.message}`);
  }

  if (signal && signal.aborted) return null;

  if (process.env.ENABLE_LEGACY_FALLBACKS === 'true') {
    // 2. Rust cfsolve tartalék (csak ha külön engedélyezve van)
    const cfsolveBin = path.join(__dirname, 'cfsolve');
    if (fs.existsSync(cfsolveBin)) {
      const profilePath = path.join(__dirname, 'profiles', 'safari-26-ios.json');
      const tmpDir = path.join('/tmp', `cfs_${Date.now()}_${Math.random().toString(36).slice(2)}`);
      console.log(`[*] Turnstile token lekérése (cfsolve Rust fallback, sitekey: ${sitekey.substring(0, 12)}...)...`);
      try {
        const token = await new Promise((resolve) => {
          const args = [
            '--page', targetUrl,
            tmpDir,
            '--solve',
            '--sitekey', sitekey,
            '--blank-page',
            '--fingerprint', profilePath
          ];
          if (action) {
            args.push('--action', action);
          }
          execFile(cfsolveBin, args, { timeout: 120000 }, (error, stdout, stderr) => {
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
            if (error) {
              console.log(`[-] cfsolve hiba: ${error.message}`);
              if (stderr) console.log(`[-] cfsolve stderr: ${stderr.trim()}`);
              return resolve(null);
            }
            const out = (stdout || '').trim();
            const tokenMatch = out.match(/[0-9]\.[A-Za-z0-9_\-\.]{50,}/);
            if (tokenMatch) {
              console.log(`[+] cfsolve sikeres! Token: ${tokenMatch[0].substring(0, 25)}...`);
              return resolve(tokenMatch[0]);
            }
            if (out.length > 50) {
              console.log(`[+] cfsolve nyers token: ${out.substring(0, 25)}...`);
              return resolve(out);
            }
            console.log(`[-] cfsolve nem adott vissza érvényes tokent: ${out}`);
            resolve(null);
          });
        });
        if (token) return token;
      } catch (err) {
        console.log(`[-] cfsolve kivétel: ${err.message}`);
      }
    }

    // 3. Python fallback (solve_turnstile.py)
    const scriptPath = path.join(__dirname, 'solve_turnstile.py');
    if (fs.existsSync(scriptPath)) {
      try {
        console.log(`[*] Turnstile token lekérése (solve_turnstile.py fallback)...`);
        const token = await new Promise((resolve) => {
          const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
          execFile(pyCmd, [scriptPath, targetUrl], { timeout: 120000 }, (error, stdout, stderr) => {
            if (error) {
              console.log(`[-] Python solver: ${error.message}`);
              return resolve(null);
            }
            try {
              const lines = (stdout || '').split('\n');
              let jsonLine = lines.find(l => l.includes('__TURNSTILE_JSON__:'));
              if (jsonLine) {
                jsonLine = jsonLine.substring(jsonLine.indexOf('__TURNSTILE_JSON__:') + '__TURNSTILE_JSON__:'.length).trim();
                const parsed = JSON.parse(jsonLine);
                if (parsed.ok && parsed.token) return resolve(parsed.token);
              }
            } catch (e) {}
            resolve(null);
          });
        });
        if (token) return token;
      } catch (e) {}
    }
  }

  return null;
}

// ─── Gyors HTTP + TLS Ujjlenyomat Regisztráció (Böngészőmentes) ───
async function doHttpRegistration(mailAccount, firstName, lastName, country, device, iptv_app, signal = null, tsSession = null) {
  if (signal && signal.aborted) return { success: false, code: 'aborted' };

  const email = mailAccount.address;
  const fullName = `${firstName} ${lastName}`;

  // Süti-kezelő (session megtartása az összes kérésen keresztül)
  const cookieJar = {};
  const updateJar = (cookiesList) => {
    if (!cookiesList || !Array.isArray(cookiesList)) return;
    for (const c of cookiesList) {
      const part = c.split(';')[0].trim();
      const eq = part.indexOf('=');
      if (eq > 0) {
        cookieJar[part.substring(0, eq).trim()] = part.substring(eq + 1).trim();
      }
    }
  };
  const getCookieHeader = () => Object.entries(cookieJar).map(([k, v]) => `${k}=${v}`).join('; ');

  console.log(`[*] Cloudflare Turnstile token keresése...`);
  const turnstileToken = await getTurnstileToken(TARGET_URL, '0x4AAAAAAGBN3ovuTvtx0lnr', null, signal, tsSession);
  if (signal && signal.aborted) return { success: false, code: 'aborted' };

  const randomClientIp = `${Math.floor(Math.random() * 150 + 50)}.${Math.floor(Math.random() * 250 + 2)}.${Math.floor(Math.random() * 250 + 2)}.${Math.floor(Math.random() * 250 + 2)}`;

  console.log(`[*] Megerősítő email kód kérése (POST /wp-json/ivl/v1/send, spoofed IP: ${randomClientIp})...`);
  const sendHeaders = {
    'Content-Type': 'application/json',
    'Origin': 'https://iptvload.org',
    'Referer': TARGET_URL,
    'X-Forwarded-For': randomClientIp,
    'X-Real-IP': randomClientIp,
    'Client-IP': randomClientIp
  };
  if (turnstileToken) {
    sendHeaders['X-IVL-TS'] = turnstileToken;
    console.log(`[+] X-IVL-TS (Turnstile token) csatolva.`);
  }

  let sendRes = await httpRequest('https://iptvload.org/wp-json/ivl/v1/send', {
    method: 'POST',
    headers: sendHeaders,
    body: JSON.stringify({ email: email })
  });
  updateJar(sendRes.cookies);

  let sendData = {};
  try { sendData = JSON.parse(sendRes.body); } catch {}
  console.log(`[*] Send válasz: ${JSON.stringify(sendData)}`);

  if (!sendData.ok) {
    console.log(`[-] Send sikertelen (${sendData.code || sendRes.status}): ${sendData.message || 'unknown error'}`);
    return { success: false, code: sendData.code };
  }

  let ivlToken = null;
  if (sendData.bypass || sendData.token || sendData.code === 'bypass') {
    ivlToken = sendData.token;
    console.log(`[+] Email megerősítés átugorva! Token: ${(ivlToken || '').substring(0, 20)}...`);
  } else {
    console.log(`[+] Megerősítő kód kiküldve: ${email}!`);
    let verificationCode = null;
    const maxWaitMs = 90000;
    const pollIntervalMs = 5000;
    const startTime = Date.now();

    while (!(signal && signal.aborted) && (Date.now() - startTime < maxWaitMs)) {
      console.log(`[*] Email fiók ellenőrzése... (${Math.round((Date.now() - startTime) / 1000)}s)`);
      await sleep(pollIntervalMs, signal);
      if (signal && signal.aborted) return { success: false, code: 'aborted' };

      try {
        const messages = await checkInbox(mailAccount);
        for (const msg of messages) {
          const subject = msg.subject || '';
          const subjectMatch = subject.match(/\b(\d{6})\b/);
          if (subjectMatch) {
            verificationCode = subjectMatch[1];
            console.log(`[+] MEGERŐSÍTŐ KÓD TÁRGYBÓL: ${verificationCode}`);
            break;
          }
          const full = await readMessage(mailAccount, msg.id);
          const bodyText = full.body || '';
          const codeMatch = bodyText.match(/\b(\d{6})\b/);
          if (codeMatch) {
            verificationCode = codeMatch[1];
            console.log(`[+] MEGERŐSÍTŐ KÓD TÖRZSBŐL: ${verificationCode}`);
            break;
          }
        }
      } catch (err) {
        console.log(`[-] Inbox hiba: ${err.message}`);
      }
      if (verificationCode) break;
    }

    if (!verificationCode) {
      console.error(`[-] Nem érkezett meg a kód a megadott időn belül.`);
      return { success: false };
    }

    console.log(`[*] Kód ellenőrzése: ${verificationCode}...`);
    const verifyHeaders = {
      'Content-Type': 'application/json',
      'Origin': 'https://iptvload.org',
      'Referer': TARGET_URL
    };
    const cHead = getCookieHeader();
    if (cHead) verifyHeaders['Cookie'] = cHead;

    const verifyRes = await httpRequest('https://iptvload.org/wp-json/ivl/v1/verify', {
      method: 'POST',
      headers: verifyHeaders,
      body: JSON.stringify({ form_id: 1019, email: email, code: verificationCode })
    });
    updateJar(verifyRes.cookies);

    let verifyData = {};
    try { verifyData = JSON.parse(verifyRes.body); } catch {}
    console.log(`[*] Verify válasz: ${JSON.stringify(verifyData)}`);

    if (!verifyData.ok || !verifyData.token) {
      console.error(`[-] Nem sikerült az ellenőrzés: ${verifyData.message || verifyData.code}`);
      return { success: false };
    }

    ivlToken = verifyData.token;
    console.log(`[+] Sikeres email megerősítés! ivl_token: ${ivlToken.substring(0, 20)}...`);
  }

  console.log(`[*] Oldal lekérése és form tokenek kinyerése...`);
  const pageHeaders = {};
  const cHeadPage = getCookieHeader();
  if (cHeadPage) pageHeaders['Cookie'] = cHeadPage;

  const pageRes = await httpRequest(TARGET_URL, { headers: pageHeaders });
  updateJar(pageRes.cookies);

  const timeTokenMatch = (pageRes.body || '').match(/name="wpforms\[time_token\]"\s+value="([^"]+)"/);
  const timeToken = timeTokenMatch ? timeTokenMatch[1] : '';

  const bodyParams = new URLSearchParams();
  bodyParams.append('wpforms[fields][1]', fullName);
  bodyParams.append('wpforms[fields][1][first]', firstName);
  bodyParams.append('wpforms[fields][1][last]', lastName);
  bodyParams.append('wpforms[fields][36]', country);
  bodyParams.append('wpforms[fields][2]', email);
  bodyParams.append('wpforms[fields][3]', '');
  bodyParams.append('wpforms[fields][5]', device);
  bodyParams.append('wpforms[fields][9]', iptv_app);
  bodyParams.append('wpforms[fields][23]', 'I would like to try your IPTV service please. Thank you!');
  bodyParams.append('wpforms[id]', '1019');
  bodyParams.append('wpforms[post_id]', '1321');
  if (timeToken) bodyParams.append('wpforms[time_token]', timeToken);
  bodyParams.append('wpforms[hp]', '');
  bodyParams.append('page_title', 'Free IPTV Trial');
  bodyParams.append('page_url', TARGET_URL);
  bodyParams.append('page_id', '1321');
  bodyParams.append('action', 'wpforms_submit');
  bodyParams.append('ivl_token', ivlToken);
  if (turnstileToken) {
    bodyParams.append('cf-turnstile-response', turnstileToken);
  }

  console.log(`[*] WPForms elküldése (POST /wp-admin/admin-ajax.php)...`);
  const submitUrl = 'https://iptvload.org/wp-admin/admin-ajax.php';
  const submitHeaders = {
    'Content-Type': 'application/x-www-form-urlencoded',
    'Referer': TARGET_URL,
    'Origin': 'https://iptvload.org',
    'X-Requested-With': 'XMLHttpRequest',
    'X-Forwarded-For': randomClientIp,
    'X-Real-IP': randomClientIp,
    'Client-IP': randomClientIp
  };
  const cHeadSubmit = getCookieHeader();
  if (cHeadSubmit) submitHeaders['Cookie'] = cHeadSubmit;

  const submitRes = await httpRequest(submitUrl, {
    method: 'POST',
    headers: submitHeaders,
    body: bodyParams.toString()
  });
  updateJar(submitRes.cookies);

  console.log(`[*] Submit státusz: ${submitRes.status}`);
  console.log(`[*] Submit válasz body: ${(submitRes.body || '').substring(0, 300)}`);
  console.log(`[*] Submit sütik: ${getCookieHeader()}`);

  let formSuccess = false;
  try {
    const result = JSON.parse(submitRes.body);
    if (result.success || (result.data && !result.data.errors)) {
      console.log(`[+] ŰRLAP SIKERESEN ELKÜLDVE!`);
      formSuccess = true;
    }
  } catch (e) {
    if (submitRes.body && (submitRes.body.includes('Thank you') || submitRes.body.includes('successful'))) {
      formSuccess = true;
    }
  }

  return { success: formSuccess, cookieHeader: getCookieHeader(), submitBody: submitRes.body };
}

// ─── SmailPro API (valódi Outlook/Gmail pool, Turnstile x-captcha bypass) ───
const SMAILPRO_SITEKEY = '0x4AAAAAAABIS_gEec2IwOhI';
const SMAILPRO_URL = 'https://smailpro.com/temporary-email';
const SMAILPRO_DOMAINS = ['outlook.com', 'hotmail.com', 'googlemail.com'];

function getSmailProApiGroup(address) {
  return /@(outlook|hotmail)\./i.test(address || '') ? 'temp_outlook' : 'temp_gmail';
}

async function generateSmailProAccount(signal = null, domain = 'outlook.com', tsSession = null) {
  if (signal && signal.aborted) return null;
  console.log(`[*] SmailPro fiók igénylése (${domain})...`);
  const tsToken = await getTurnstileToken(SMAILPRO_URL, SMAILPRO_SITEKEY, 'smailpro_auto', signal, tsSession);
  if (signal && signal.aborted) return null;
  if (!tsToken) {
    console.log(`[-] Nem sikerült Turnstile tokent szerezni a SmailPro-hoz`);
    return null;
  }

  const createUrl = `https://smailpro.com/app/create?username=random&type=alias&domain=${encodeURIComponent(domain)}&server=1`;
  const res = await httpRequest(createUrl, {
    method: 'GET',
    headers: {
      'x-captcha': tsToken,
      'Referer': SMAILPRO_URL,
      'Origin': 'https://smailpro.com',
      'Accept': 'application/json'
    }
  });

  if (res.status === 200) {
    try {
      const data = JSON.parse(res.body);
      const email = data.address || data.email;
      if (email && email.includes('@')) {
        console.log(`[+] SmailPro fiók sikeresen legenerálva: ${email}`);
        return {
          provider: 'smailpro',
          domain,
          address: email,
          key: data.key || '',
          timestamp: data.timestamp || Math.floor(Date.now() / 1000),
          createdAt: Date.now(),
          createdAtSeconds: data.timestamp || Math.floor(Date.now() / 1000)
        };
      }
      console.log(`[-] SmailPro válasz nem tartalmazott emailt: ${res.body.substring(0, 150)}`);
    } catch (e) {
      console.log(`[-] SmailPro JSON parse hiba: ${e.message}`);
    }
  } else {
    console.log(`[-] SmailPro create HTTP ${res.status}: ${(res.body || '').substring(0, 150)}`);
  }
  return null;
}

async function checkSmailProInbox(account) {
  try {
    const inboxPayloadRes = await httpRequest('https://smailpro.com/app/inbox', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Referer': SMAILPRO_URL,
        'Origin': 'https://smailpro.com'
      },
      body: JSON.stringify([{
        address: account.address,
        timestamp: account.timestamp || Math.floor((account.createdAt || Date.now()) / 1000),
        key: account.key || ''
      }])
    });

    if (inboxPayloadRes.status !== 200) {
      return [];
    }

    const payloadData = JSON.parse(inboxPayloadRes.body);
    const item = Array.isArray(payloadData) ? payloadData[0] : payloadData;
    if (!item || !item.payload) {
      return [];
    }

    const apiGroup = getSmailProApiGroup(account.address);
    const mailRes = await httpRequest(`https://api.sonjj.com/v1/${apiGroup}/inbox?payload=${encodeURIComponent(item.payload)}`, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'Referer': SMAILPRO_URL,
        'Origin': 'https://smailpro.com'
      }
    });

    if (mailRes.status === 200) {
      const data = JSON.parse(mailRes.body);
      const messages = (data.messages || []).map(m => ({
        id: m.mid,
        from: m.textFrom || m.from || '',
        subject: m.textSubject || m.subject || '',
        body: m.body || '',
        date: m.date
      }));
      return messages;
    }
  } catch (err) {
    console.log(`[-] SmailPro checkInbox hiba: ${err.message}`);
  }
  return [];
}

async function readSmailProMessage(account, msgId) {
  try {
    const apiGroup = getSmailProApiGroup(account.address);
    const msgUrl = `https://api.sonjj.com/v1/${apiGroup}/message`;
    const payloadRes = await httpRequest('https://smailpro.com/app/payload?url=' + encodeURIComponent(msgUrl) + '&email=' + encodeURIComponent(account.address) + '&mid=' + encodeURIComponent(msgId), {
      method: 'GET',
      headers: {
        'Referer': SMAILPRO_URL,
        'Origin': 'https://smailpro.com'
      }
    });
    if (payloadRes.status === 200 && payloadRes.body) {
      const msgRes = await httpRequest(`${msgUrl}?payload=` + encodeURIComponent(payloadRes.body.trim()), {
        method: 'GET',
        headers: {
          'Referer': SMAILPRO_URL,
          'Origin': 'https://smailpro.com'
        }
      });
      if (msgRes.status === 200) {
        const d = JSON.parse(msgRes.body);
        return {
          from: d.textFrom || d.from || '',
          subject: d.textSubject || d.subject || '',
          body: d.body || d.text || ''
        };
      }
    }
  } catch (e) {}
  return { from: '', subject: '', body: '' };
}

async function deleteSmailProAccount(account) {
  if (!account || !account.address || account.provider !== 'smailpro') return;
  try {
    console.log(`[*] SmailPro cím törlése a szerverről (${account.address})...`);
    await httpRequest('https://smailpro.com/app/delete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Referer': SMAILPRO_URL,
        'Origin': 'https://smailpro.com'
      },
      body: JSON.stringify({ email: account.address, key: account.key || '' })
    });
    console.log(`[+] SmailPro cím sikeresen törölve.`);
  } catch (e) {
    console.log(`[-] SmailPro törlés hiba: ${e.message}`);
  }
}

// ─── temp email (SmailPro Outlook/Gmail pool) ──────────────────────

async function createTempMailAccount(signal = null, domain = 'hotmail.com', tsSession = null) {
  for (let retry = 1; retry <= 3; retry++) {
    if (signal && signal.aborted) return null;
    const smailAcc = await generateSmailProAccount(signal, domain, tsSession);
    if (smailAcc) return smailAcc;
    if (signal && signal.aborted) return null;
    console.log(`[-] SmailPro próbálkozás (${domain}) retry ${retry}/3...`);
    await sleep(2000 * retry, signal);
  }
  return null;
}

async function deleteTempMailAccount(account) {
  if (!account || account.provider !== 'smailpro') return;
  return await deleteSmailProAccount(account);
}

async function checkInbox(account) {
  if (account && account.provider === 'smailpro') {
    return await checkSmailProInbox(account);
  }
  return [];
}

async function readMessage(account, msgRef) {
  if (account && account.provider === 'smailpro') {
    const msgId = typeof msgRef === 'object' ? msgRef.id : msgRef;
    return await readSmailProMessage(account, msgId);
  }
  return { from: '', subject: '', body: '' };
}

// ─── WPForms submission ──────────────────────────────────────────

async function doRegistration(signal = null) {
  const timestamp = new Date().toISOString();
  console.log(`\n${'='.repeat(60)}`);
  console.log(`[${timestamp}] starting registration...`);

  let mailAccount = null;
  let tsSession = null;

  try {
    for (let regAttempt = 1; regAttempt <= 6; regAttempt++) {
      if (signal && signal.aborted) {
        throw new Error('Registration aborted (timeout)');
      }
      if (!tsSession) {
        tsSession = createTurnstileSession({ signal });
      }
      try {
        const targetDomain = SMAILPRO_DOMAINS[(regAttempt - 1) % SMAILPRO_DOMAINS.length];
        console.log(`\n[*] Registration cycle attempt ${regAttempt}/6 (domain: ${targetDomain})...`);
        mailAccount = await createTempMailAccount(signal, targetDomain, tsSession);
        if (signal && signal.aborted) {
          throw new Error('Registration aborted (timeout)');
        }
        if (!mailAccount) {
          console.log(`[-] Nem sikerült SmailPro fiókot generálni (${targetDomain}), újrapróbálás...`);
          await sleep(3000, signal);
          continue;
        }
        let email = mailAccount.address;
        const firstName = pick(FIRST_NAMES);
        const lastName = pick(LAST_NAMES);
        const fullName = `${firstName} ${lastName}`;
        const country = pick(COUNTRIES);
        const device = pick(DEVICES);
        const iptv_app = pick(APPS);

        console.log(`[+] email: ${email}`);
        console.log(`[+] name: ${fullName}`);
        console.log(`[+] country: ${country}`);
        console.log(`[+] device: ${device}`);
        console.log(`[+] app: ${iptv_app}`);

        let regRes = null;
        console.log(`[*] Gyors HTTP + TLS ujjlenyomat (curl_cffi + CloakBrowser 0.6.5) regisztráció indítása...`);
        regRes = await doHttpRegistration(mailAccount, firstName, lastName, country, device, iptv_app, signal, tsSession);
        if (signal && signal.aborted) {
          await deleteTempMailAccount(mailAccount);
          throw new Error('Registration aborted (timeout)');
        }

        if (!regRes || !regRes.success) {
          console.log(`[-] Regisztráció nem sikerült ennél a próbálkozásnál (${regRes ? regRes.code : 'unknown'}), új ciklus...`);
          await deleteTempMailAccount(mailAccount);
          await sleep(3000, signal);
          continue;
        }

        // Űrlap beküldve — a böngészőre már nincs szükség a várakozás alatt (RAM felszabadítás)
        if (tsSession) {
          await tsSession.close();
          tsSession = null;
        }

        console.log(`[+] ŰRLAP SIKERESEN BEKÜLDVE!`);
      const submitCookies = regRes.cookieHeader || '';

      console.log(`[*] waiting for IPTV credentials (checking trial-status API & inbox, up to 2.5 minutes)...`);
      let foundCreds = false;
      let consecutivePending = 0;
      for (let pollAttempt = 1; pollAttempt <= 25; pollAttempt++) {
        if (signal && signal.aborted) break;
        await sleep(6000, signal);
        if (signal && signal.aborted) break;

        try {
          const trialHeaders = {
            'Accept': 'application/json',
            'Referer': 'https://iptvload.org/thank-you/'
          };
          if (submitCookies) trialHeaders['Cookie'] = submitCookies;
          const trialRes = await httpRequest(`https://iptvload.org/wp-json/iptvload/v1/trial-status?_=${Date.now()}`, {
            method: 'GET',
            headers: trialHeaders
          });
          console.log(`[*] trial-status poll ${pollAttempt}: HTTP ${trialRes.status} -> ${(trialRes.body || '').substring(0, 150)}`);
          if (trialRes.status === 200) {
            const tData = JSON.parse(trialRes.body);
            if (tData.state === 'ready' && tData.details && tData.details.username) {
              console.log(`[+] received credentials directly from iptvload trial-status API!`);
              activeCreds.username = tData.details.username;
              activeCreds.password = tData.details.password;
              const serverList = [];
              const addServer = (u) => {
                if (!u) return;
                const clean = String(u).replace(/\/$/, '').trim();
                if (clean && !clean.includes('trial-onetvup') && !serverList.includes(clean)) {
                  serverList.push(clean);
                }
              };
              addServer('http://cf.iptvload.link');
              addServer('http://pro.loadshow.link');
              addServer(tData.details.server_other);
              addServer(tData.details.server);
              addServer(tData.details.server_uk);
              if (serverList.length === 0) serverList.push('http://cf.iptvload.link', 'http://iptvload.link');
              activeCreds.servers = serverList;
              activeCreds.portalUrl = `${serverList[0]}/get.php?username=${activeCreds.username}&password=${activeCreds.password}&type=m3u_plus&output=ts`;
              activeCreds.registeredAt = new Date().toISOString();
              foundCreds = true;
            } else if (tData.state === 'pending') {
              consecutivePending++;
              if (consecutivePending >= 20) {
                console.log(`[-] trial-status elérte a 20 pending próbálkozást (~120s). Megszakítás és új generálás...`);
                break;
              }
            }
          }
        } catch (err) {
          console.log(`[-] trial-status poll warning: ${err.message}`);
        }

        if (!foundCreds && (pollAttempt % 2 === 0)) {
          try {
            const messages = await checkInbox(mailAccount);
            console.log(`[*] Inbox ellenőrzése (${mailAccount.address})... levelek száma: ${messages.length}`);
            if (messages && messages.length > 0) {
              for (const msg of messages) {
                if (msg.subject && msg.subject.toLowerCase().includes('verification code')) continue;
                const full = await readMessage(mailAccount, msg.id);
                console.log(`[+] candidate email from: ${full.from || 'unknown'} | subject: ${full.subject}`);
                const bodyText = (full.body || '').replace(/<[^>]+>/g, ' ');

                const creds = extractCredentials(bodyText);
                if (creds.username && creds.password) {
                  activeCreds.username = creds.username;
                  activeCreds.password = creds.password;
                  activeCreds.portalUrl = creds.portalUrl || null;
                  activeCreds.servers = creds.servers || [];
                  activeCreds.registeredAt = new Date().toISOString();
                  foundCreds = true;
                  break;
                }
              }
            }
          } catch (err) {
            console.log(`[-] inbox poll warning: ${err.message}`);
          }
        }

        if (foundCreds) {
          try {
            fs.writeFileSync(CREDS_FILE, JSON.stringify(activeCreds, null, 2));
          } catch (e) {
            console.log(`[-] error saving creds to disk: ${e.message}`);
          }

          await syncCredentialsAfterRegistration(activeCreds);

          const nextRun = new Date(Date.now() + CYCLE_INTERVAL_HOURS * 3600000);
          nextRegistrationTime = nextRun;
          if (!IS_REGISTER_ONCE_CLI) {
            refreshEpgCache(true);
          }
          break;
        }
      }

      if (mailAccount) {
        await deleteTempMailAccount(mailAccount);
      }


      if (foundCreds) {
        runtimeLogs.length = 0;
        console.log(`[+] ═══════════════════════════════════════════════════════════════`);
        console.log(`[+] ÚJ IPTV FIÓK SIKERESEN AKTIVÁLVA ÉS HASZNÁLATBA VÉVE:`);
        console.log(`[+]   Felhasználónév:      ${activeCreds.username}`);
        console.log(`[+]   Jelszó:              ${activeCreds.password}`);
        console.log(`[+]   Szerverek:           ${activeCreds.servers.join(', ')}`);
        console.log(`[+]   Portal:              ${activeCreds.portalUrl || 'N/A'}`);
        console.log(`[+]   Regisztrálva:        ${formatBucharestTime(new Date(activeCreds.registeredAt))} (romániai idő)`);
        console.log(`[+]   Hátralévő próbaidő:  ${getRemainingTrialHours().toFixed(2)} óra (24h-ból)`);
        console.log(`[+]   Következő generálás: ${formatBucharestTime(nextRegistrationTime)} (romániai idő, ${CYCLE_INTERVAL_HOURS} óra múlva)`);
        console.log(`[+]   Generálási ciklus:   minden ${CYCLE_INTERVAL_HOURS} órában`);
        console.log(`[+] ═══════════════════════════════════════════════════════════════`);
        console.log(`[+] ACTIVE CREDENTIALS JSON:\n${JSON.stringify(activeCreds, null, 2)}`);
        return true;
      } else {
        if (signal && signal.aborted) {
          throw new Error('Registration aborted (timeout)');
        }
        console.log(`[-] kísérlet ${regAttempt}/6 nem adott új fiókot (pending maradt vagy nem érkezett adat).`);
        if (regAttempt < 6) {
          console.log(`[*] automatikusan próbálkozunk egy újabb email címmel (kísérlet ${regAttempt + 1}/6)...`);
          await sleep(4000, signal);
          continue;
        }
      }

    } catch (err) {
      if (signal && signal.aborted) {
        if (mailAccount) {
          await deleteTempMailAccount(mailAccount).catch(() => {});
        }
        throw err;
      }
      console.error(`[-] registration attempt ${regAttempt} error: ${err.message}`);
      if (mailAccount) {
        await deleteTempMailAccount(mailAccount).catch(() => {});
      }
      await sleep(4000, signal);
    }
    }
  } finally {
    if (tsSession) {
      await tsSession.close().catch(() => {});
      tsSession = null;
    }
  }

  console.error(`[-] all 6 registration attempts exhausted, keeping active trial`);
  console.log(`[*] TOVÁBBRA IS A JELENLEGI AKTÍV FIÓK MARAD ÉRVÉNYBEN:`);
  console.log(`[*]   username:            ${activeCreds.username}`);
  console.log(`[*]   password:            ${activeCreds.password}`);
  console.log(`[*]   servers:             ${(activeCreds.servers || []).join(', ')}`);
  console.log(`[*]   regisztrálva:        ${formatBucharestTime(new Date(activeCreds.registeredAt))} (romániai idő)`);
  console.log(`[${new Date().toISOString()}] registration cycle complete (KEPT CURRENT TRIAL)`);
  return false;
}

// ─── IPTV proxy config & routes ───────────────────────────────────

const PROXY_USER = process.env.PROXY_USER || 'szaby';
const PROXY_PASS = process.env.PROXY_PASS || '2002';
const CREDS_FILE = path.join(__dirname, 'active_creds.json');

let activeCreds = {
  username: null,
  password: null,
  servers: [],
  portalUrl: null,
  registeredAt: null
};

try {
  if (fs.existsSync(CREDS_FILE)) {
    const saved = JSON.parse(fs.readFileSync(CREDS_FILE, 'utf8'));
    if (saved && saved.username && saved.password) {
      activeCreds = saved;
      activeCreds.username = activeCreds.username.replace(/[*]/g, '').trim();
      activeCreds.password = activeCreds.password.replace(/[*]/g, '').replace(/Start.*$/i, '').trim();
      console.log(`[+] loaded saved active credentials: ${activeCreds.username}`);
      console.log(`[+] ACTIVE CREDENTIALS JSON:\n${JSON.stringify(activeCreds, null, 2)}`);
    }
  }
} catch (e) {
  console.log(`[-] error reading saved creds: ${e.message}`);
}

async function syncCredentialsAfterRegistration(creds) {
  const renderUrl = (process.env.SYNC_RENDER_URL || '').trim();
  if (renderUrl) {
    try {
      const resp = await fetch(renderUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(creds),
        signal: AbortSignal.timeout(15000)
      });
      const text = await resp.text();
      console.log(`[+] Render szinkron (${resp.status}): ${text.slice(0, 200)}`);
    } catch (e) {
      console.log(`[-] Render szinkron hiba: ${e.message}`);
    }
  }

  if (process.env.SYNC_GITHUB === '1') {
    let authPrefix = '';
    try {
      const authFile = process.env.GIT_AUTH_FILE || path.join(process.env.HOME || '/root', '.iptv_git_auth');
      if (!fs.existsSync(authFile)) {
        console.log(`[-] GitHub szinkron kihagyva: nincs hitelesítő fájl (${authFile})`);
        return;
      }
      authPrefix = fs.readFileSync(authFile, 'utf8').trim();
      if (!authPrefix) return;

      const remoteUrl = `${authPrefix}/0szaby0-lab/iptv-auto-proxy-cloakbrowser.git`;
      const serialized = JSON.stringify(creds, null, 2);
      const runGit = (args) => new Promise((resolve, reject) => {
        execFile('git', ['-C', __dirname, ...args], { timeout: 25000 }, (err, stdout, stderr) => {
          if (err) {
            const msg = String(stderr || err.message).split(authPrefix).join('***');
            reject(new Error(msg));
          } else {
            resolve((stdout || '').trim());
          }
        });
      });

      await runGit(['checkout', '--', 'active_creds.json']).catch(() => {});
      await runGit(['pull', '--ff-only', remoteUrl, 'main']).catch(() => {});
      fs.writeFileSync(CREDS_FILE, serialized);
      await runGit(['add', 'active_creds.json']);
      const diffCode = await new Promise((resolve) => {
        execFile('git', ['-C', __dirname, 'diff', '--cached', '--quiet'], (err) => resolve(err ? 1 : 0));
      });
      if (diffCode === 1) {
        await runGit(['commit', '-m', `Auto-renew trial: ${creds.username}`]);
        await runGit(['push', remoteUrl, 'main']);
        console.log(`[+] GitHub szinkron sikeres (active_creds.json -> main).`);
      }
    } catch (e) {
      const safeMsg = authPrefix ? String(e.message).split(authPrefix).join('***') : e.message;
      console.log(`[-] GitHub szinkron hiba: ${safeMsg}`);
    }
  }
}

function extractCredentials(bodyText) {
  const creds = {};

  const portalMatch = bodyText.match(/(https?:\/\/[^\s"'<>]+\/get\.php[^\s"'<>]*)/i);
  if (portalMatch) {
    creds.portalUrl = portalMatch[1];
    try {
      const parsed = new URL(creds.portalUrl);
      if (parsed.searchParams.get('username')) creds.username = parsed.searchParams.get('username');
      if (parsed.searchParams.get('password')) creds.password = parsed.searchParams.get('password');
    } catch {}
  }

  if (!creds.username) {
    const userMatch = bodyText.match(/USERNAME\s*:?\s*\*?([a-zA-Z0-9_\-]+)\*?/i);
    if (userMatch) creds.username = userMatch[1].replace(/[*]/g, '').trim();
  }

  if (!creds.password) {
    const passMatch = bodyText.match(/PASSWORD\s*:?\s*\*?([a-zA-Z0-9_\-]+)\*?/i);
    if (passMatch) creds.password = passMatch[1].replace(/[*]/g, '').trim();
  }

  const serverPattern = /(https?:\/\/[^\s"'<>]+(?:\.site|\.link|\.com|\.net|\.org|\.tv|\.stream|\.live)[\/]?)/gi;
  const servers = [];
  let m;
  while ((m = serverPattern.exec(bodyText)) !== null) {
    const url = m[1].replace(/\/$/, '');
    if (!url.includes('iptvload.org') && !url.includes('simplelogin') && !url.includes('get.php') && !url.includes('n8n.io') && !url.includes('mysortqr') && !servers.includes(url)) {
      servers.push(url);
    }
  }
  if (servers.length > 0) creds.servers = servers;

  if (creds.portalUrl) {
    try {
      const parsed = new URL(creds.portalUrl);
      const baseServer = `${parsed.protocol}//${parsed.host}`;
      if (!creds.servers) creds.servers = [];
      if (!creds.servers.includes(baseServer)) creds.servers.unshift(baseServer);
    } catch {}
  }

  return creds;
}

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

function proxyRequest(upstreamUrl, req, res) {
  const parsed = new URL(upstreamUrl);
  const client = parsed.protocol === 'https:' ? https : http;

  const reqHeaders = {
    'User-Agent': req.headers['user-agent'] || 'IPTVSmartersPro/3.1.5',
    'Accept': req.headers['accept'] || '*/*',
    'Accept-Encoding': req.headers['accept-encoding'] || 'gzip, deflate'
  };

  const proxyReq = client.request({
    hostname: parsed.hostname,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path: parsed.pathname + parsed.search,
    method: 'GET',
    headers: reqHeaders
  }, (proxyRes) => {
    if ([301, 302, 307, 308].includes(proxyRes.statusCode) && proxyRes.headers.location) {
      const redirectUrl = new URL(proxyRes.headers.location, upstreamUrl).toString();
      return proxyRequest(redirectUrl, req, res);
    }
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res);
  });

  req.on('close', () => {
    try { proxyReq.destroy(); } catch {}
  });

  proxyReq.on('error', (err) => {
    console.error(`[-] proxy error: ${err.message}`);
    if (!res.headersSent) {
      res.status(502).json({ error: 'upstream server error', message: err.message });
    }
  });

  proxyReq.end();
}

function getCredentials(req) {
  let username = req.query.username || (req.body && req.body.username) || '';
  let password = req.query.password || (req.body && req.body.password) || '';
  const action = req.query.action || (req.body && req.body.action) || '';

  if (!username && req.headers.authorization && req.headers.authorization.startsWith('Basic ')) {
    try {
      const b64 = req.headers.authorization.split(' ')[1];
      const decoded = Buffer.from(b64, 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx !== -1) {
        username = decoded.slice(0, idx);
        password = decoded.slice(idx + 1);
      }
    } catch {}
  }

  return { username, password, action };
}

function isOwnerAuth(user, pass) {
  return user === PROXY_USER && (pass === PROXY_PASS || pass === '2002' || pass === 'szaby');
}

function isAuthed(user, pass) {
  const isCustom = isOwnerAuth(user, pass);
  const isTrial = activeCreds.username && (user === activeCreds.username && pass === activeCreds.password);
  return isCustom || isTrial;
}

function checkProxyAuth(req, res) {
  const { username, password } = getCredentials(req);

  if (!isAuthed(username, password)) {
    res.status(401).json({ error: 'invalid credentials' });
    return false;
  }

  if (!activeCreds.username || !activeCreds.password || activeCreds.servers.length === 0) {
    res.status(503).json({ error: 'no active IPTV trial — wait for next registration cycle' });
    return false;
  }

  return true;
}

function getUpstreamServer() {
  const servers = (activeCreds.servers || []).filter(s => !s.includes('trial-onetvup'));
  const cf = servers.find(s => s.includes('cf.iptvload.link'));
  if (cf) return cf;
  const pro = servers.find(s => s.includes('pro.loadshow.link'));
  if (pro) return pro;
  const link = servers.find(s => s.includes('iptvload.link'));
  if (link) return link;
  const bcdn = servers.find(s => s.includes('business-cdn'));
  if (bcdn) return bcdn;
  if (activeCreds.portalUrl) {
    try {
      const parsed = new URL(activeCreds.portalUrl);
      if (!parsed.host.includes('trial-onetvup')) {
        return `${parsed.protocol}//${parsed.host}`;
      }
    } catch {}
  }
  return servers[0] || 'http://cf.iptvload.link';
}

const EPG_CACHE_DIR = path.join(__dirname, 'cache');
const EPG_CACHE_FILE = path.join(EPG_CACHE_DIR, 'epg.xml');
const EPG_CACHE_GZ_FILE = path.join(EPG_CACHE_DIR, 'epg.xml.gz');
const EPG_CACHE_META_FILE = path.join(EPG_CACHE_DIR, 'epg_meta.json');

let epgFetchPromise = null;

function loadEpgMeta() {
  try {
    if (fs.existsSync(EPG_CACHE_META_FILE)) {
      return JSON.parse(fs.readFileSync(EPG_CACHE_META_FILE, 'utf8'));
    }
  } catch {}
  return null;
}

async function refreshEpgCache(force = false) {
  if (isRegistering) return loadEpgMeta();
  if (epgFetchPromise) return epgFetchPromise;

  epgFetchPromise = (async () => {
    try {
      if (!fs.existsSync(EPG_CACHE_DIR)) {
        fs.mkdirSync(EPG_CACHE_DIR, { recursive: true });
      }

      const meta = loadEpgMeta();
      const now = Date.now();
      const CACHE_MAX_AGE_MS = 6 * 3600 * 1000;

      if (!force && meta && (now - meta.fetchedAt < CACHE_MAX_AGE_MS) && fs.existsSync(EPG_CACHE_FILE) && fs.existsSync(EPG_CACHE_GZ_FILE)) {
        return meta;
      }

      const server = getUpstreamServer();
      if (!activeCreds.username || !activeCreds.password) {
        return meta;
      }

      const upstreamEpgUrl = `${server}/xmltv.php?username=${activeCreds.username}&password=${activeCreds.password}`;
      console.log(`[*] refreshing EPG cache from ${server}...`);

      const resp = await fetch(upstreamEpgUrl, {
        headers: {
          'User-Agent': 'IPTVSmartersPro/3.1.5',
          'Accept': 'application/xml, text/xml, */*'
        }
      });

      if (!resp.ok) {
        console.error(`[-] EPG upstream error: HTTP ${resp.status}`);
        return meta;
      }

      const tmpRaw = `${EPG_CACHE_FILE}.tmp`;
      const tmpGz = `${EPG_CACHE_GZ_FILE}.tmp`;
      let rawSize = 0;

      try {
        const src = Readable.fromWeb(resp.body);
        const passRaw = new PassThrough();
        const passGz = new PassThrough();

        src.on('data', (chunk) => {
          rawSize += chunk.length;
        });
        src.on('error', (err) => {
          passRaw.destroy(err);
          passGz.destroy(err);
        });
        src.pipe(passRaw);
        src.pipe(passGz);

        await Promise.all([
          pipeline(passRaw, fs.createWriteStream(tmpRaw)),
          pipeline(passGz, zlib.createGzip({ level: 6 }), fs.createWriteStream(tmpGz))
        ]);

        if (rawSize < 10000) {
          console.error(`[-] EPG upstream payload too small (${rawSize} bytes), ignoring`);
          try { fs.unlinkSync(tmpRaw); } catch {}
          try { fs.unlinkSync(tmpGz); } catch {}
          return meta;
        }

        const gzSize = fs.statSync(tmpGz).size;
        fs.renameSync(tmpRaw, EPG_CACHE_FILE);
        fs.renameSync(tmpGz, EPG_CACHE_GZ_FILE);

        const newMeta = {
          fetchedAt: now,
          lastModified: new Date(now).toUTCString(),
          etag: `"${now}-${rawSize}"`,
          rawSize,
          gzSize,
          upstreamUser: activeCreds.username
        };

        fs.writeFileSync(EPG_CACHE_META_FILE, JSON.stringify(newMeta, null, 2));
        console.log(`[+] EPG cache updated (stream): ${(rawSize / 1048576).toFixed(1)} MB raw, ${(gzSize / 1048576).toFixed(1)} MB gzip`);
        return newMeta;
      } catch (streamErr) {
        try { fs.unlinkSync(tmpRaw); } catch {}
        try { fs.unlinkSync(tmpGz); } catch {}
        throw streamErr;
      }
    } catch (err) {
      console.error(`[-] EPG cache refresh failed: ${err.message}`);
      return loadEpgMeta();
    } finally {
      epgFetchPromise = null;
    }
  })();

  return epgFetchPromise;
}

async function handleEpgRequest(req, res) {
  const { username, password } = getCredentials(req);
  if (username || password) {
    if (!checkProxyAuth(req, res)) return;
  } else if (!activeCreds.username) {
    return res.status(503).json({ error: 'no active trial' });
  }

  let meta = loadEpgMeta();
  const cacheAge = meta ? (Date.now() - meta.fetchedAt) : Infinity;

  if (!meta || !fs.existsSync(EPG_CACHE_FILE)) {
    meta = await refreshEpgCache(true);
  } else if (cacheAge > 6 * 3600 * 1000) {
    refreshEpgCache(true);
  }

  if (!meta || !fs.existsSync(EPG_CACHE_FILE)) {
    const server = getUpstreamServer();
    const allParams = { ...(req.query || {}), ...(req.body || {}) };
    allParams.username = activeCreds.username;
    allParams.password = activeCreds.password;
    const searchParams = new URLSearchParams(allParams);
    return proxyRequest(`${server}/xmltv.php?${searchParams.toString()}`, req, res);
  }

  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.setHeader('ETag', meta.etag);
  res.setHeader('Last-Modified', meta.lastModified);
  res.setHeader('Access-Control-Allow-Origin', '*');

  const acceptsGzip = (req.headers['accept-encoding'] || '').includes('gzip');
  if (acceptsGzip && fs.existsSync(EPG_CACHE_GZ_FILE)) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', meta.gzSize);
    fs.createReadStream(EPG_CACHE_GZ_FILE).pipe(res);
  } else {
    res.setHeader('Content-Length', meta.rawSize);
    fs.createReadStream(EPG_CACHE_FILE).pipe(res);
  }
}

function getStatusData() {
  const server = getUpstreamServer();
  const registeredAtMs = activeCreds.registeredAt ? new Date(activeCreds.registeredAt).getTime() : null;
  const expiresAt = registeredAtMs ? new Date(registeredAtMs + 24 * 3600 * 1000).toISOString() : null;
  const remainingHours = registeredAtMs ? Math.max(0, ((registeredAtMs + 24 * 3600 * 1000 - Date.now()) / 3600000)).toFixed(2) : null;
  const epgMeta = loadEpgMeta();

  return {
    status: 'running',
    service: 'iptv-proxy',
    proxy_auth: {
      username: PROXY_USER,
      password: PROXY_PASS,
      m3u: `/get.php?username=${PROXY_USER}&password=${PROXY_PASS}&type=m3u_plus&output=ts`,
      epg: `/xmltv.php?username=${PROXY_USER}&password=${PROXY_PASS}`
    },
    active_trial: {
      username: activeCreds.username,
      password: activeCreds.password,
      servers: activeCreds.servers,
      primary_server: server,
      playlist_url: activeCreds.portalUrl || (activeCreds.username ? `${server}/get.php?username=${activeCreds.username}&password=${activeCreds.password}&type=m3u_plus&output=ts` : null),
      epg_url: activeCreds.username ? `${server}/xmltv.php?username=${activeCreds.username}&password=${activeCreds.password}` : null,
      registered_at: activeCreds.registeredAt,
      expires_at: expiresAt,
      remaining_hours: remainingHours
    },
    epg_cache: {
      cached: fs.existsSync(EPG_CACHE_FILE),
      raw_size_mb: epgMeta ? +(epgMeta.rawSize / 1048576).toFixed(2) : 0,
      gz_size_mb: epgMeta ? +(epgMeta.gzSize / 1048576).toFixed(2) : 0,
      last_fetched: epgMeta ? new Date(epgMeta.fetchedAt).toISOString() : null,
      age_minutes: epgMeta ? +((Date.now() - epgMeta.fetchedAt) / 60000).toFixed(1) : null
    },
    next_cycle: {
      interval_hours: CYCLE_INTERVAL_HOURS,
      active_account: activeCreds.username || 'nincs',
      active_registered_ro_time: activeCreds.registeredAt ? formatBucharestTime(new Date(activeCreds.registeredAt)) : null,
      next_registration_ro_time: nextRegistrationTime ? formatBucharestTime(nextRegistrationTime) : null,
      hours_until_next_registration: nextRegistrationTime ? +Math.max(0, (nextRegistrationTime.getTime() - Date.now()) / 3600000).toFixed(2) : null,
      current_ro_time: formatBucharestTime(new Date())
    },
    uptime_seconds: Math.floor(process.uptime())
  };
}

app.get('/', (req, res) => {
  res.json(getStatusData());
});

app.get('/status', (req, res) => {
  res.json(getStatusData());
});

app.get('/trigger', async (req, res) => {
  if (isRegistering && (Date.now() - registrationStartedAt < 15 * 60 * 1000)) {
    return res.json({ status: 'already_running', message: 'A regisztrációs folyamat már fut a háttérben. Kövesd a /logs végponton.' });
  }
  res.json({ status: 'started', message: 'Regisztráció manuálisan elindítva. Kövesd a /logs végponton.' });
  (async () => {
    try {
      const success = await runRegistration();
      scheduleNextCycle(getNextDelayMs(success));
    } catch (e) {
      console.error(`[-] hiba a manuális trigger lefutásában: ${e.message}`);
      scheduleNextCycle(getNextDelayMs(false));
    }
  })();
});

app.post('/update-creds', (req, res) => {
  const { username: authUser, password: authPass } = getCredentials({ query: req.query, body: {}, headers: req.headers });
  if (!isOwnerAuth(authUser, authPass)) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }

  const body = req.body || {};
  const newUsername = String(body.username || '').trim();
  const newPassword = String(body.password || '').trim();
  if (!newUsername || !newPassword) {
    return res.status(400).json({ ok: false, error: 'username and password required' });
  }

  const servers = Array.isArray(body.servers) && body.servers.length > 0
    ? body.servers.map(s => String(s).trim()).filter(Boolean)
    : ['http://cf.iptvload.link', 'http://pro.loadshow.link', 'http://tv.business-cdn-8k.com'];
  const registeredAt = body.registeredAt || new Date().toISOString();
  const portalUrl = body.portalUrl || `${servers[0]}/get.php?username=${newUsername}&password=${newPassword}&type=m3u_plus&output=ts`;

  activeCreds = {
    username: newUsername,
    password: newPassword,
    servers,
    portalUrl,
    registeredAt
  };
  m3uCache = { data: null, generatedAt: 0, server: null, user: null };

  try {
    fs.writeFileSync(CREDS_FILE, JSON.stringify(activeCreds, null, 2));
  } catch (e) {
    console.log(`[-] error saving updated creds: ${e.message}`);
  }

  consecutiveRegFailures = 0;
  const regMs = new Date(registeredAt).getTime();
  const fallbackTargetMs = (isNaN(regMs) ? Date.now() : regMs) + (RENDER_FALLBACK_HOURS * 3600 * 1000);
  const nextDelayMs = Math.max(60000, fallbackTargetMs - Date.now());
  scheduleNextCycle(nextDelayMs);
  refreshEpgCache(true);

  console.log(`[+] KÜLSŐ FRISSÍTÉS SIKERES: ${activeCreds.username} / ${activeCreds.password} (Render fallback ${(nextDelayMs / 3600000).toFixed(2)}h múlva)`);
  return res.json({ ok: true, active_trial: getStatusData().active_trial });
});

app.get('/logs', (req, res) => {
  res.type('text/plain').send(runtimeLogs.join('\n'));
});

let m3uCache = { data: null, generatedAt: 0, server: null, user: null };

async function generateM3U(req, res) {
  try {
    const server = getUpstreamServer();
    const now = Date.now();
    if (m3uCache.data && (now - m3uCache.generatedAt) < 3600000 && m3uCache.server === server && m3uCache.user === activeCreds.username) {
      res.setHeader('Content-Type', 'audio/x-mpegurl; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="iptv.m3u"');
      return res.send(m3uCache.data);
    }

    const host = `${req.protocol}://${req.get('host')}`;
    const [catsRes, streamsRes] = await Promise.all([
      fetch(`${server}/player_api.php?username=${activeCreds.username}&password=${activeCreds.password}&action=get_live_categories`),
      fetch(`${server}/player_api.php?username=${activeCreds.username}&password=${activeCreds.password}&action=get_live_streams`)
    ]);

    const cats = await catsRes.json().catch(() => []);
    const streams = await streamsRes.json().catch(() => []);
    const catMap = {};
    if (Array.isArray(cats)) {
      cats.forEach(c => { catMap[c.category_id] = c.category_name; });
    }

    let m3u = '#EXTM3U\n';
    if (Array.isArray(streams)) {
      for (const s of streams) {
        const group = catMap[s.category_id] || s.category_id || 'Other';
        const logo = s.stream_icon || '';
        const name = (s.name || '').replace(/[\r\n]/g, ' ');
        const id = s.custom_sid || s.epg_channel_id || '';
        m3u += `#EXTINF:-1 tvg-id="${id}" tvg-name="${name}" tvg-logo="${logo}" group-title="${group}",${name}\n`;
        m3u += `${host}/live/${PROXY_USER}/${PROXY_PASS}/${s.stream_id}.ts\n`;
      }
    }

    m3uCache = { data: m3u, generatedAt: now, server, user: activeCreds.username };
    res.setHeader('Content-Type', 'audio/x-mpegurl; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="iptv.m3u"');
    res.send(m3u);
  } catch (err) {
    console.error(`[-] M3U generation error: ${err.message}`);
    res.status(500).send(`Failed to generate M3U: ${err.message}`);
  }
}

app.all('/get.php', (req, res) => {
  if (!checkProxyAuth(req, res)) return;
  const server = getUpstreamServer();
  const allParams = { ...(req.query || {}), ...(req.body || {}) };
  allParams.username = activeCreds.username;
  allParams.password = activeCreds.password;
  const searchParams = new URLSearchParams(allParams);

  const upstreamUrl = `${server}/get.php?${searchParams.toString()}`;
  const parsed = new URL(upstreamUrl);
  const client = parsed.protocol === 'https:' ? https : http;

  const proxyReq = client.request({
    hostname: parsed.hostname,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path: parsed.pathname + parsed.search,
    method: 'GET',
    headers: {
      'User-Agent': req.headers['user-agent'] || 'IPTVSmartersPro/3.1.5',
      'Accept': req.headers['accept'] || '*/*',
      'Accept-Encoding': 'identity'
    }
  }, (proxyRes) => {
    if (proxyRes.statusCode === 884 || proxyRes.statusCode >= 400) {
      console.log(`[*] Upstream get.php status ${proxyRes.statusCode} (bulk download block), generating dynamic M3U...`);
      return generateM3U(req, res);
    }
    if ([301, 302, 307, 308].includes(proxyRes.statusCode) && proxyRes.headers.location) {
      const redirectUrl = new URL(proxyRes.headers.location, upstreamUrl).toString();
      return proxyRequest(redirectUrl, req, res);
    }
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (err) => {
    console.log(`[-] Upstream get.php failed (${err.message}), falling back to dynamic M3U generator...`);
    generateM3U(req, res);
  });

  proxyReq.end();
});

app.all('/player_api.php', async (req, res) => {
  if (!checkProxyAuth(req, res)) return;
  const { action } = getCredentials(req);
  const server = getUpstreamServer();
  const allParams = { ...(req.body || {}), ...(req.query || {}) };
  allParams.username = activeCreds.username;
  allParams.password = activeCreds.password;

  if (allParams.action === 'get_epg') {
    allParams.action = 'get_simple_data_table';
  }

  const searchParams = new URLSearchParams();
  for (const [k, v] of Object.entries(allParams)) {
    if (v !== undefined && v !== null) searchParams.set(k, String(v));
  }

  const upstreamUrl = `${server}/player_api.php?${searchParams.toString()}`;

  if (!action) {
    try {
      const resp = await fetch(upstreamUrl, {
        headers: { 'User-Agent': req.headers['user-agent'] || 'IPTVSmartersPro/3.1.5', 'Accept': 'application/json' }
      });
      const data = await resp.json();
      if (data && data.user_info && data.server_info) {
        const proxyHost = req.get('x-forwarded-host') || req.get('host') || 'localhost';
        const hostOnly = proxyHost.split(':')[0];

        data.user_info.username = PROXY_USER;
        data.user_info.password = PROXY_PASS;
        data.user_info.auth = 1;
        data.user_info.status = 'Active';
        data.user_info.exp_date = '2145225600';
        data.server_info.url = hostOnly;
        data.server_info.port = '443';
        data.server_info.server_protocol = 'https';
        data.server_info.https_port = '443';
      }
      return res.json(data);
    } catch (e) {
      return proxyRequest(upstreamUrl, req, res);
    }
  }

  proxyRequest(upstreamUrl, req, res);
});

app.all(['/xmltv.php', '/epg.xml', '/epg.php', '/xmltv', '/epg'], handleEpgRequest);

app.get('/:type(live|movie|series)/:user/:pass/*', (req, res) => {
  const { type, user, pass } = req.params;
  const streamPath = req.params[0];
  if (!isAuthed(user, pass) || !activeCreds.username) return res.status(401).json({ error: 'unauthorized' });
  const server = getUpstreamServer();
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.redirect(302, `${server}/${type}/${activeCreds.username}/${activeCreds.password}/${streamPath}`);
});

app.get('/:user/:pass/:stream', (req, res, next) => {
  const { user, pass, stream } = req.params;
  if (!isAuthed(user, pass)) return next();
  if (!activeCreds.username) return res.status(503).json({ error: 'no active trial' });
  const server = getUpstreamServer();
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.redirect(302, `${server}/live/${activeCreds.username}/${activeCreds.password}/${stream}`);
});


const OVERALL_REG_TIMEOUT_MS = 15 * 60 * 1000;
let isRegistering = false;
let registrationStartedAt = 0;
let activeRegController = null;
async function runRegistration() {
  if (isRegistering && (Date.now() - registrationStartedAt < OVERALL_REG_TIMEOUT_MS)) {
    console.log(`[*] regisztráció már folyamatban van, párhuzamos hívás kihagyva`);
    return false;
  }
  if (isRegistering) {
    console.log(`[!] Előző regisztráció beragadt >15 perce, megszakítás és zárolás feloldása!`);
    if (activeRegController) {
      try { activeRegController.abort(new Error('Stale lock override')); } catch {}
    }
  }
  isRegistering = true;
  registrationStartedAt = Date.now();
  const controller = new AbortController();
  activeRegController = controller;
  let timedOut = false;
  const overallTimer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('Registration overall timeout (15m)'));
  }, OVERALL_REG_TIMEOUT_MS);
  try {
    return await doRegistration(controller.signal);
  } catch (err) {
    if (timedOut) {
      throw new Error('Registration overall timeout (15m)');
    }
    throw err;
  } finally {
    clearTimeout(overallTimer);
    if (!controller.signal.aborted) {
      controller.abort();
    }
    if (activeRegController === controller) {
      activeRegController = null;
    }
    isRegistering = false;
  }
}

function getRemainingTrialHours() {
  if (!activeCreds.registeredAt) return 0;
  const regMs = new Date(activeCreds.registeredAt).getTime();
  if (isNaN(regMs)) return 0;
  const expiresMs = regMs + 24 * 3600 * 1000;
  return Math.max(0, (expiresMs - Date.now()) / 3600000);
}

let registrationTimer = null;
let consecutiveRegFailures = 0;

function getNextDelayMs(success) {
  if (success) {
    consecutiveRegFailures = 0;
    return CYCLE_INTERVAL_HOURS * 3600 * 1000;
  }
  consecutiveRegFailures++;
  const backoffMinutes = Math.min(60, 10 * Math.pow(2, consecutiveRegFailures - 1));
  return backoffMinutes * 60 * 1000;
}

function scheduleNextCycle(delayMs) {
  if (registrationTimer) clearTimeout(registrationTimer);
  nextRegistrationTime = new Date(Date.now() + delayMs);
  const remaining = getRemainingTrialHours();

  console.log(`\n[+] ═══════════════════════════════════════════════════════════════`);
  console.log(`[+] AKTÍV IPTV FIÓK:        ${activeCreds.username || 'nincs'}`);
  console.log(`[+] JELSZÓ:                 ${activeCreds.password || 'nincs'}`);
  console.log(`[+] SZERVEREK:              ${(activeCreds.servers || []).join(', ')}`);
  console.log(`[+] REGISZTRÁLVA:           ${activeCreds.registeredAt ? formatBucharestTime(new Date(activeCreds.registeredAt)) : 'N/A'} (romániai idő)`);
  console.log(`[+] HÁTRALÉVŐ PRÓBAIDŐ:     ${remaining.toFixed(2)} óra (24h-ból)`);
  console.log(`[+] KÖVETKEZŐ GENERÁLÁS:    ${formatBucharestTime(nextRegistrationTime)} (romániai idő, ${(delayMs / 3600000).toFixed(2)} óra múlva)`);
  console.log(`[+] GENERÁLÁSI CIKLUS:      minden ${CYCLE_INTERVAL_HOURS} órában`);
  console.log(`[+] ═══════════════════════════════════════════════════════════════\n`);

  registrationTimer = setTimeout(async () => {
    console.log(`\n[*] Eljött az új generálás ideje (${CYCLE_INTERVAL_HOURS} órás ciklus)...`);
    let success = false;
    try {
      success = await runRegistration();
    } catch (e) {
      console.error(`[-] generálási hiba a ciklusban: ${e.message}`);
    }
    scheduleNextCycle(getNextDelayMs(success));
  }, delayMs);
}

if (IS_REGISTER_ONCE_CLI) {
  (async () => {
    try {
      const ok = await runRegistration();
      process.exit(ok ? 0 : 1);
    } catch (e) {
      console.error(`[-] --register-once hiba: ${e.message}`);
      process.exit(1);
    }
  })();
} else {
  app.listen(PORT, async () => {
    console.log(`[*] server running on port ${PORT}`);
    setInterval(() => { refreshEpgCache(true); }, 6 * 3600000);

    const regMs = activeCreds.registeredAt ? new Date(activeCreds.registeredAt).getTime() : 0;
    const cycleTargetMs = regMs + (CYCLE_INTERVAL_HOURS * 3600 * 1000);
    const msUntilNext = cycleTargetMs - Date.now();

    if (activeCreds.username && activeCreds.password && msUntilNext > 60000) {
      refreshEpgCache();
      scheduleNextCycle(msUntilNext);
    } else {
      console.log(`[*] Nincs érvényes vagy ${CYCLE_INTERVAL_HOURS} órán belüli fiók betöltve, generálás 5 mp múlva...`);
      scheduleNextCycle(5000);
    }
  });
}
