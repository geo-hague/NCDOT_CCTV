// merge-tokens.js — writes each camera's baked token into docs/cameras.json by chan.
// Run after combine-tokens.js:  node merge-tokens.js
//
// CHANGES FOR THE PI:
//  - a camera with no fresh token keeps the token it already has (it used to be deleted,
//    which would wipe working tokens after any partial scrape);
//  - docs/cameras.json is only rewritten when a token actually changed, so the Pi doesn't
//    make a pointless commit every run.
const fs = require('fs');
const path = require('path');
const camerasPath = path.join(__dirname, 'docs/cameras.json');
const cameras = JSON.parse(fs.readFileSync(camerasPath, 'utf8'));
const tokens = JSON.parse(fs.readFileSync(path.join(__dirname, 'tokens.json'), 'utf8'));
const byChan = new Map();
for (const e of tokens.entries) if (e.chan) byChan.set(e.chan.toLowerCase(), e);
const chanOf = (u) => { const m = (u || '').match(/(chan-[0-9a-zA-Z_]+)/i); return m ? m[1].toLowerCase() : null; };

const before = JSON.stringify(cameras.cameras);
let matched = 0, kept = 0, missing = 0;
for (const cam of cameras.cameras) {
  const hit = byChan.get(chanOf(cam.videoUrl));
  if (hit) { cam.token = hit.token; matched++; }
  else if (cam.token) { kept++; }
  else { missing++; }
}

if (JSON.stringify(cameras.cameras) === before) {
  console.log('No token changes - docs/cameras.json left untouched.');
} else {
  cameras.updated = new Date().toISOString();
  fs.writeFileSync(camerasPath, JSON.stringify(cameras, null, 2), 'utf8');
  console.log('docs/cameras.json updated.');
}
console.log(`Tokens applied: ${matched}/${cameras.cameras.length} (${kept} kept from before, ${missing} without a token).`);
