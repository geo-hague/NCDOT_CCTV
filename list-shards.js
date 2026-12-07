// list-shards.js — prints "ROADWAY<TAB>START" lines: the DriveNC pages (50 cameras each)
// that pi-refresh.sh should scrape. This replaces gen-chunks.js for the Pi.
//
// Roads covered: interstates, US highways and NC routes (names starting "I-", "US-",
// "NC-" or the same with a space). Local streets are skipped.
//
// MODE (set by the argument you give pi-refresh.sh):
//   main  (default)  only the MAIN roads below             -> the quick one
//   rest             every other covered road
//   all              MAIN roads first, then the rest
// Env:  MAIN_ROADS="I-40,I-440,I-540,I-85"  change the priority roads
//       ONLY=I-26,US-17  scrape just these roads (testing; overrides MODE)
const fs = require('fs');

const MAIN = (process.env.MAIN_ROADS || 'I-40,I-440,I-540,I-85').split(',').map(s => s.trim()).filter(Boolean);
const mode = process.env.MODE || 'main';
const only = (process.env.ONLY || '').split(',').map(s => s.trim()).filter(Boolean);

const cams = JSON.parse(fs.readFileSync('docs/cameras.json', 'utf8')).cameras;
const byRoad = new Map();
for (const c of cams) byRoad.set(c.roadway, (byRoad.get(c.roadway) || 0) + 1);

const isCovered = (r) => /^(I|US|NC)[- ]/.test(r);   // I-26, US-70 BUS, NC-55, "US 29", "NC 540 Toll", ...
const covered = [...byRoad.keys()].filter(isCovered);
const main = MAIN.filter(r => byRoad.has(r));
for (const r of MAIN) if (!byRoad.has(r)) console.error(`warning: priority road "${r}" is not in cameras.json`);
const rest = covered.filter(r => !MAIN.includes(r));

let roads;
if (only.length) roads = only.filter(r => byRoad.has(r));
else if (mode === 'main') roads = main;
else if (mode === 'rest') roads = rest;
else if (mode === 'all') roads = [...main, ...rest];
else { console.error(`unknown mode "${mode}" (use main, rest or all)`); process.exit(1); }

// 50 cameras per page, plus a small cushion in case DriveNC lists a few more than
// cameras.json (an empty extra page is harmless).
const out = [];
for (const r of roads) for (let s = 0; s < byRoad.get(r) + 5; s += 50) out.push([r, s]);

console.error(`mode=${only.length ? 'ONLY' : mode}: ${roads.length} roads, ${out.length} pages.`);
for (const [r, s] of out) console.log(`${r}\t${s}`);
