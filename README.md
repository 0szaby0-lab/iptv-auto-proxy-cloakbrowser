# IPTV Auto Register + Proxy (CloakBrowser Edition)

auto-registers for a free IPTV trial on iptvload.org every 20 hours, then proxies the Xtream Codes API so you use a single permanent username/password in your IPTV player.

## deploy on render.com

1. push this folder to a github repo
2. go to [render.com](https://render.com) → New → Web Service
3. connect your github repo (Docker runtime detected automatically from `render.yaml`)
4. set environment variables:
   - `PROXY_USER` — your custom username (e.g. `myuser`)
   - `PROXY_PASS` — your custom password (e.g. `mypass123`)
5. deploy — **no `CLOAKBROWSER_LICENSE_KEY` needed** (`cloakbrowser@0.6.5` uses the keyless Chromium `146.0.7680.177.3` build, pre-downloaded during Docker build).

## Cloudflare Turnstile Solver

Az elsődleges Turnstile-megoldó a kulcs nélküli **CloakBrowser (`~0.6.5`)** modul ([solve_turnstile.js](solve_turnstile.js)), amely `headless` módban megnyitja az oldalt, a látható tartományba görgeti a `#ivl-ts-box` widgetet, emberi egérmozgással rákattint a checkboxra, és kinyeri a `cf-turnstile-response` tokent. Sikertelen próbálkozás esetén tartalékként megmaradt a `cfsolve` Rust bináris és a `solve_turnstile.py`.

## local test

```bash
npm install
npm run test:turnstile
PROXY_USER=myuser PROXY_PASS=mypass npm start
```
