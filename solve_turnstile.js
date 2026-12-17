// Keyless CloakBrowser (0.6.x) Turnstile solver for iptvload.org
const DEFAULT_TARGET_URL = 'https://iptvload.org/free-iptv-trial-24-hours/';

async function extractTurnstileToken(page) {
  const domToken = await page.evaluate(() => {
    const selectors = [
      'input[name="cf-turnstile-response"]',
      'input[name="cf_challenge_response"]',
      '#ivl-ts-box input'
    ];
    for (const sel of selectors) {
      const inputs = document.querySelectorAll(sel);
      for (const el of inputs) {
        if (el.value && el.value.trim().length > 10) {
          return el.value.trim();
        }
      }
    }
    if (window.tok && typeof window.tok === 'string' && window.tok.trim().length > 10) {
      return window.tok.trim();
    }
    return null;
  }).catch(() => null);

  return domToken || null;
}

async function getWidgetBoundingBox(page) {
  const candidates = ['#ivl-ts-box', '.cf-turnstile', '[data-sitekey]', 'iframe[src*="challenges.cloudflare.com"]'];
  for (const sel of candidates) {
    try {
      const loc = page.locator(sel).first();
      if ((await loc.count()) > 0) {
        const box = await loc.boundingBox().catch(() => null);
        if (box && box.width > 20 && box.height > 20) {
          return { loc, box };
        }
      }
    } catch {}
  }
  return null;
}

async function solveTurnstileWithCloakBrowser(targetUrl = DEFAULT_TARGET_URL, options = {}) {
  const maxWaitSec = Number(options.maxWaitSec || 25);
  const headless = options.headless !== undefined
    ? Boolean(options.headless)
    : process.env.CB_HEADLESS !== 'false';

  if (!process.env.CLOAKBROWSER_SUPPRESS_FONT_WARNING) {
    process.env.CLOAKBROWSER_SUPPRESS_FONT_WARNING = '1';
  }

  const { launch } = await import('cloakbrowser');
  let browser = null;

  try {
    console.log(`[CloakBrowser] Indítás (headless=${headless}, url=${targetUrl})...`);
    browser = await launch({
      headless,
      humanize: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage']
    });

    const context = await browser.newContext();
    const page = await context.newPage();

    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(1500);

    // Görgessük az űrlapot a viewportba, és indítsuk be a lazy-load eseményeket
    await page.evaluate(() => {
      const form = document.querySelector('form.wpforms-form') || document.querySelector('form');
      if (form) form.scrollIntoView({ behavior: 'instant', block: 'center' });
      window.dispatchEvent(new Event('scroll'));
      window.dispatchEvent(new Event('mousemove'));
    }).catch(() => {});

    await page.waitForTimeout(2000);
    await page.locator('#ivl-ts-box').scrollIntoViewIfNeeded().catch(() => {});

    let seenBoxSec = null;
    let lastClickSec = -99;

    for (let sec = 0; sec < maxWaitSec; sec++) {
      await page.waitForTimeout(1000);

      const token = await extractTurnstileToken(page);
      if (token) {
        console.log(`[CloakBrowser] Turnstile token sikeresen lekérve (${sec + 1}s, len=${token.length}).`);
        return token;
      }

      const found = await getWidgetBoundingBox(page);
      if (found) {
        if (seenBoxSec === null) {
          seenBoxSec = sec;
          await found.loc.scrollIntoViewIfNeeded().catch(() => {});
        }
        const readyToClick = sec - seenBoxSec >= 1 && sec - lastClickSec >= 8;
        if (readyToClick) {
          const box = await found.loc.boundingBox().catch(() => found.box);
          if (box && box.width > 20 && box.height > 20) {
            const cx = box.x + 28;
            const cy = box.y + box.height / 2;
            console.log(`[CloakBrowser] Turnstile checkbox kattintás (${cx.toFixed(1)}, ${cy.toFixed(1)})...`);
            await page.mouse.move(cx, cy, { steps: 15 });
            await page.mouse.click(cx, cy);
            lastClickSec = sec;
          }
        }
      }
    }

    console.log(`[CloakBrowser] Nem érkezett Turnstile token ${maxWaitSec}s alatt.`);
    return null;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

module.exports = { solveTurnstileWithCloakBrowser };

if (require.main === module) {
  const urlArg = process.argv[2] || DEFAULT_TARGET_URL;
  solveTurnstileWithCloakBrowser(urlArg)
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
