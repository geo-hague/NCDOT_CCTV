// scrape-tokens.js — scrapes ONE 50-camera page (one roadway, one start), in a
// single warm browser. Each job runs on its own GitHub runner (its own IP), so
// no IP ever does more than 50 cameras in a row — which is what keeps DriveNC
// from throttling (matches your original's safe ~50-camera session).
//
// Env:  ROADWAY, START (offset), OUT_FILE
// Run:  node scrape-tokens.js   (needs cameras.json only for the run to exist)

const fs = require('fs');
const path = require('path');

const PAGE_SIZE = 50;
const MAX_WAIT_MS = 20000;   // generous handshake window, like your original
const DEAD_ROW_MS = 5000;    // bail only on rows that fire nothing
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const ROADWAY = process.env.ROADWAY;
const START = parseInt(process.env.START || '0', 10);
const OUT = process.env.OUT_FILE || 'tokens-part.json';

function pageUrl(roadway, start) {
  return `https://www.drivenc.gov/cctv?start=${start}&length=${PAGE_SIZE}` +
         `&filters%5B0%5D%5Bi%5D=3&filters%5B0%5D%5Bs%5D=${encodeURIComponent(roadway)}` +
         `&order%5Bi%5D=1&order%5Bdir%5D=asc`;
}

// Runs INSIDE the page (must be self-contained — Puppeteer serializes it). Finds the
// row's "Show Video" control and either clicks it (mode 'dispatch') or returns its
// on-screen position so a real mouse click can be made (mode 'locate').
// The control is picked as the INNERMOST element whose text is "Show Video": parents
// come before children in document order, so taking the first match (what this used
// to do) clicks a wrapping <td>/<div> whenever the markup puts the same text on both,
// and the click never reaches the button's handler.
function showVideoInPage(rowIndex, mode) {
  const r = document.querySelectorAll('table tbody tr')[rowIndex];
  if (!r) return null;
  r.scrollIntoView({ block: 'center', behavior: 'instant' });
  const label = (el) => (el.textContent || el.value || '').trim().toLowerCase();
  const matches = [...r.querySelectorAll('button, a, span, td, div, input')].filter(el => label(el) === 'show video');
  if (!matches.length) return null;
  const inner = matches[matches.length - 1];
  const target = inner.closest('button, a, [role="button"]') || inner;
  if (mode === 'locate') {
    const b = target.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2, tag: target.tagName };
  }
  const fire = (t) => target.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
  fire('mousedown'); fire('mouseup'); fire('click');
  fire('mousedown'); fire('mouseup'); fire('click');
  return { tag: target.tagName, cls: String(target.className || '').slice(0, 60) };
}

async function run() {
  if (!ROADWAY) { console.error('No ROADWAY set'); process.exit(1); }
  const puppeteer = require('puppeteer');
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-web-security'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 3000 });
  await page.setUserAgent(UA);

  let activity = false;
  let m3u8Urls = [];      // every .m3u8 URL seen during the current attempt
  let clickToken = null;  // token minted by THIS click's GetSecureTokenUriBySourceId POST

  page.on('request', (req) => {
    const u = req.url();
    if (u.includes('GetSecureTokenUriBySourceId') || u.includes('.services.ncdot.gov') ||
        u.includes('m3u8') || u.includes('stream')) activity = true;
    if (u.includes('.m3u8')) m3u8Urls.push(u);
  });

  // The clicked camera's token is the one returned by the POST that the click
  // triggers. Only the clicked camera's playlist carries that exact token; the
  // map's background-preloaded playlists carry different ones. We take the FIRST
  // POST after the click (direct result of clicking) and ignore later ones.
  page.on('response', async (response) => {
    const req = response.request();
    if (req.method() === 'POST' && req.url().includes('GetSecureTokenUriBySourceId') && !clickToken) {
      try {
        const body = await response.text();       // "?token=HEX"
        const m = body.match(/token=([0-9a-fA-F]+)/);
        if (m) clickToken = m[1];
      } catch (e) {}
    }
  });

  // ---- diagnostics (printed once per job, on the first camera that misses) ----
  let allReqs = [];            // every non-static request after the current click
  let consoleErrs = [];        // page JS errors
  let diagPrinted = false;
  const STATIC_RE = /\.(png|jpe?g|gif|svg|ico|css|woff2?|ttf|map)(\?|$)/i;
  page.on('request', (req) => {
    const u = req.url();
    if (!STATIC_RE.test(u) && allReqs.length < 40) allReqs.push(req.method() + ' ' + u.split('?')[0]);
  });
  page.on('pageerror', (e) => { if (consoleErrs.length < 5) consoleErrs.push('pageerror: ' + String(e.message).slice(0, 160)); });
  page.on('console', (m) => { if (m.type() === 'error' && consoleErrs.length < 5) consoleErrs.push('console: ' + m.text().slice(0, 160)); });

  await page.goto(pageUrl(ROADWAY, START), { waitUntil: 'networkidle2', timeout: 120000 });
  await sleep(3000);
  await page.keyboard.press('Escape');

  const rows = await page.evaluate(() => document.querySelectorAll('table tbody tr').length);
  const byChan = {};
  let captured = 0;

  const MAX_ATTEMPTS = 5;       // 1 first-pass attempt + up to 4 retries on the miss list
  const RETRY_WAIT_MS = 8000;   // shorter window on retries

  // One camera attempt: clean, click row, wait, record if captured. Returns true if got a token.
  async function attempt(i, windowMs, real = false) {
    await page.keyboard.press('Escape');
    await sleep(250);
    let chan = null, token = null, host = null;
    activity = false; m3u8Urls = []; clickToken = null; allReqs = [];

    let clickedInfo = null;
    if (real) {
      // Trusted mouse click at the control's position — works even if the site ignores
      // synthetic (dispatched) events. Two quick clicks, since a single one sometimes
      // doesn't "take" (you see this by hand too).
      const pos = await page.evaluate(showVideoInPage, i, 'locate');
      if (!pos) return 'nobutton';
      clickedInfo = pos;
      await page.mouse.click(pos.x, pos.y);
      await sleep(120);
      await page.mouse.click(pos.x, pos.y);
    } else {
      clickedInfo = await page.evaluate(showVideoInPage, i, 'dispatch');
      if (!clickedInfo) return 'nobutton';
    }

    const startT = Date.now();
    while (Date.now() - startT < windowMs) {
      // Match the playlist carrying THIS click's token -> the clicked camera.
      if (!chan && clickToken) {
        const hit = m3u8Urls.find(u => u.includes('token=' + clickToken) && /chan-/i.test(u));
        if (hit) {
          const cM = hit.match(/(chan-[0-9a-zA-Z_]+)/i);
          chan = cM[1].toLowerCase(); token = clickToken;
          try { host = new URL(hit).hostname.split('.')[0]; } catch (e) {}
        }
      }
      if (chan && token) break;
      if (!activity && Date.now() - startT > DEAD_ROW_MS) break;
      await sleep(150);
    }
    let ok = false;
    if (chan && token) { if (!byChan[chan]) captured++; byChan[chan] = { token, host }; ok = true; }
    else if (process.env.DEBUG_MISS) {
      console.log(`  [miss] ${real ? 'real' : 'dispatch'} click: activity=${activity} clickToken=${clickToken ? 'yes' : 'no'} m3u8Seen=${m3u8Urls.length} reqs=${allReqs.length}`);
      if (!diagPrinted) {
        diagPrinted = true;
        const rowHtml = await page.evaluate((idx) => {
          const r = document.querySelectorAll('table tbody tr')[idx];
          return r ? r.outerHTML.replace(/\s+/g, ' ').replace(/(src|href)="[^"]{50,}"/g, '$1="..."').slice(0, 1200) : '(row gone)';
        }, i);
        console.log(`  [diag] url=${page.url()} title=${await page.title()}`);
        console.log(`  [diag] clicked: ${JSON.stringify(clickedInfo)}`);
        console.log(`  [diag] row: ${rowHtml}`);
        console.log(`  [diag] requests after click: ${allReqs.slice(0, 15).join(' | ') || '(none)'}`);
        console.log(`  [diag] page errors: ${consoleErrs.join(' | ') || '(none)'}`);
      }
    }

    await page.evaluate(() => {
      const els = [...document.querySelectorAll('button, a, span, .close, [data-dismiss="modal"]')];
      const c = els.find(el => {
        const t = (el.textContent || '').trim();
        return t.toLowerCase() === 'close' || t === '\u00d7' || el.classList.contains('close');
      });
      if (c) c.click();
    });
    await page.keyboard.press('Escape');
    await sleep(ok ? 500 : 700);
    return ok ? 'ok' : 'miss';
  }

  // PHASE 1: one quick pass over every row. Bounded — no per-camera retries yet.
  const misses = [];
  for (let i = 0; i < rows; i++) {
    const res = await attempt(i, MAX_WAIT_MS);
    if (res === 'miss') misses.push(i);   // rows with no Show Video button return 'nobutton' and are skipped
  }

  // PHASE 2: only the stragglers get the expensive retries.
  for (let pass = 1; pass < MAX_ATTEMPTS && misses.length; pass++) {
    console.log(`retry pass ${pass}: ${misses.length} remaining`);
    const stillMissing = [];
    for (const i of misses) {
      const res = await attempt(i, RETRY_WAIT_MS, pass % 2 === 1);
      if (res !== 'ok') stillMissing.push(i);
    }
    misses.length = 0;
    misses.push(...stillMissing);
  }
  if (misses.length) console.log(`gave up on ${misses.length} rows after ${MAX_ATTEMPTS} attempts`);

  await browser.close();

  const entries = Object.entries(byChan).map(([chan, v]) => ({ chan, ...v }));
  fs.writeFileSync(path.join(__dirname, OUT),
    JSON.stringify({ updated: new Date().toISOString(), count: entries.length, entries }, null, 2), 'utf8');
  console.log(`${ROADWAY} @${START}: rows=${rows} captured=${captured} -> ${OUT}`);
}
run().catch(err => { console.error('Scrape failed:', err); process.exit(1); });
