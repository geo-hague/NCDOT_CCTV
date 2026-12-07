// combine-tokens.js — unions the per-page token files (in ./parts) into tokens.json.
// Run before merge-tokens.js.
//
// CHANGE FOR THE PI: it now starts from the existing tokens.json, so a partial scrape
// (a page that failed, or only some roadways) never throws away tokens that were
// already good. Fresh tokens simply overwrite the old ones for the same camera.
const fs = require('fs');
const path = require('path');

const dir = process.env.PARTS_DIR || 'parts';
const all = {};
let files = 0, carried = 0;

if (fs.existsSync('tokens.json')) {
  try {
    for (const en of (JSON.parse(fs.readFileSync('tokens.json', 'utf8')).entries || [])) {
      if (en.chan) { all[en.chan] = en; carried++; }
    }
  } catch (e) {}
}

function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.json')) {
      try {
        const j = JSON.parse(fs.readFileSync(p, 'utf8'));
        for (const en of (j.entries || [])) if (en.chan) all[en.chan] = en;
        files++;
      } catch (e) {}
    }
  }
}
if (fs.existsSync(dir)) walk(dir);

const entries = Object.values(all);
fs.writeFileSync('tokens.json',
  JSON.stringify({ updated: new Date().toISOString(), count: entries.length, entries }, null, 2), 'utf8');
console.log(`Combined ${entries.length} tokens (${carried} carried over from before) with ${files} fresh shard files -> tokens.json`);
