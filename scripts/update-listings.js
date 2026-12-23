// Checks every internship link and writes the ones that are really open.
// Run by .github/workflows/check-links.yml, which publishes the result to the
// "listings" branch for the server to read.
//   node scripts/update-listings.js <file> [minutes]
import { readFile, writeFile } from 'node:fs/promises';
import { cleanListings } from '../opportunities.js';
import { checkLink, resolveLink } from '../link-check.js';

const FEED_URL = 'https://raw.githubusercontent.com/vanshb03/Summer2027-Internships/dev/.github/scripts/listings.json';
const KEEP_MS = 48 * 60 * 60 * 1000; // how long an earlier "open" result still counts
const WORKERS = 24;
const PER_HOST = 3;

const [file, minutes = '50'] = process.argv.slice(2);
const stopAt = Date.now() + Number(minutes) * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const res = await fetch(FEED_URL, { signal: AbortSignal.timeout(30000) });
if (!res.ok) throw new Error(`Internship feed answered ${res.status}`);
const listings = cleanListings(await res.json());

let previous = { listings: [] };
try { previous = JSON.parse(await readFile(file, 'utf8')); } catch {}
const known = new Map(previous.listings.map((l) => [l.source, l]));
const results = new Map();
const tally = { live: 0, dead: 0, unknown: 0 };

async function check(listing) {
  const r = await checkLink(listing.url, listing.title);
  tally[r.state]++;
  results.set(listing.url, r);
  return r;
}

// Never-checked links first, then the ones checked longest ago.
const queue = [...listings].sort((a, b) => (known.get(a.url)?.checked ?? 0) - (known.get(b.url)?.checked ?? 0));
const isWorkday = (url) => /\.myworkdayjobs\.com\//.test(url);

// The feed hides the real site behind a short link, so sort by site first.
const workday = [];
const others = [];
const pending = [...queue];
await Promise.all(Array.from({ length: 12 }, async () => {
  while (pending.length) {
    const l = pending.shift();
    const target = await resolveLink(l.url).catch(() => null);
    (target && isWorkday(target) ? workday : others).push({ ...l, host: target ? new URL(target).hostname : 'unknown' });
  }
}));

// Workday refuses fast callers for several minutes, so it gets one slow lane.
async function workdayLane() {
  let gap = 2500;
  while (workday.length && Date.now() < stopAt) {
    const l = workday.shift();
    const r = await check(l);
    if (r.why === 429) {
      workday.push(l);
      gap = Math.min(gap * 1.5, 15000);
      await sleep(Math.min(120_000, Math.max(0, stopAt - Date.now())));
    }
    await sleep(gap);
  }
}

const busy = {};
async function worker() {
  while (others.length && Date.now() < stopAt) {
    const i = others.findIndex((l) => (busy[l.host] ?? 0) < PER_HOST);
    if (i < 0) { await sleep(100); continue; }
    const [l] = others.splice(i, 1);
    busy[l.host] = (busy[l.host] ?? 0) + 1;
    await check(l);
    busy[l.host]--;
  }
}
await Promise.all([workdayLane(), ...Array.from({ length: WORKERS }, worker)]);

const now = Date.now();
const open = [];
for (const l of listings) {
  const r = results.get(l.url);
  const before = known.get(l.url);
  if (r?.state === 'live') open.push({ ...l, url: r.url, source: l.url, checked: now });
  else if (r?.state !== 'dead' && before && now - before.checked < KEEP_MS) open.push({ ...l, url: before.url, source: l.url, checked: before.checked });
}
console.log(`${listings.length} in feed, ${open.length} confirmed open.`, tally, 'not reached:', workday.length + others.length);
// A sudden collapse means the checker or the network broke, not the job market.
if (open.length < 200 || open.length < previous.listings.length / 3) throw new Error('Too few open listings, keeping the old file');
await writeFile(file, JSON.stringify({ updated: now, listings: open }));
