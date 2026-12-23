// Internship listings from vanshb03/Summer2027-Internships (MIT licensed, see
// policy.html for credit). Kept in memory and refreshed every few hours, so
// closed roles drop off without anyone editing a list by hand.
const FEED_URL = 'https://raw.githubusercontent.com/vanshb03/Summer2027-Internships/dev/.github/scripts/listings.json';
const REFRESH_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
export const PAGE_SIZE = 20;

const LOCAL = /,\s*(va|md|dc)\b|\b(virginia|maryland|washington,? d\.?c\.?)\b/i;
const NOT_LOCAL = /west virginia/i;
const REMOTE = /remote/i;

// Matched against job titles only, since the feed carries no descriptions. A
// role can fit several fields, and one that fits none still shows unfiltered.
export const FIELDS = {
  coding: /software|developer|front.?end|back.?end|full.?stack|\bweb\b|mobile|\bios\b|android|programm|devops|cloud|platform|\bsde\b|\bswe\b|computer|information technology|\bit\b|\bqa\b|reliability/i,
  ai: /\bai\b|artificial|machine learning|\bml\b|\bdata\b|analytics|deep learning|\bllm|computer vision|\bnlp\b/i,
  cyber: /cyber|security|threat|cryptograph/i,
  engineering: /hardware|electrical|mechanical|embedded|robot|aero|firmware|fpga|asic|manufactur|civil|systems engineer|\bchip|silicon|controls|automation|\brf\b|optic|materials|industrial/i,
  science: /\bbio|health|medic|clinical|chem|pharma|physic|patient|scientific|environmental|energy|laborator/i,
  math: /quant|statistic|actuar|\bmath/i,
  business: /business|financ|marketing|\bsales|accounting|product manage|consult|(?<!machine learning )operations|supply|human resources|\bhr\b|strategy|econom|trading|project manage|program manage|\brisk\b|audit/i,
  design: /\bux\b|\bui\b|graphic|product design|creative|animation|video game|game design/i,
};
const RESEARCH = /research/i;

export const isLocal = (location) => LOCAL.test(location) && !NOT_LOCAL.test(location);

// Outside data: anything malformed is dropped, and only https links survive
// because the browser puts them straight into an href.
export function cleanListings(raw, now = Date.now()) {
  if (!Array.isArray(raw)) throw new Error('Internship feed is not a list');
  const seen = new Set();
  const listings = [];
  for (const r of raw) {
    if (!r?.active || r.is_visible === false) continue;
    if (typeof r.title !== 'string' || typeof r.company_name !== 'string') continue;
    if (typeof r.url !== 'string' || !r.url.startsWith('https://')) continue;
    const posted = Number(r.date_posted) * 1000;
    if (!(now - posted < MAX_AGE_MS)) continue;
    const locations = (Array.isArray(r.locations) ? r.locations : []).filter((l) => typeof l === 'string');
    const key = [r.company_name, r.title, locations].join('|').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    listings.push({
      title: r.title.trim().slice(0, 200),
      company: r.company_name.trim().slice(0, 120),
      locations: locations.slice(0, 20),
      season: typeof r.season === 'string' ? r.season : '',
      citizenOnly: r.sponsorship === 'U.S. Citizenship is Required',
      posted,
      url: r.url,
    });
  }
  return listings.sort((a, b) => b.posted - a.posted);
}

export function searchListings(listings, { q = '', where = 'all', field = '', research = false, page = 1 } = {}) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = listings.filter((l) => {
    if (where === 'local' && !l.locations.some(isLocal)) return false;
    if (where === 'remote' && !l.locations.some((x) => REMOTE.test(x))) return false;
    if (field && !FIELDS[field].test(l.title)) return false;
    if (research && !RESEARCH.test(l.title)) return false;
    if (!words.length) return true;
    const text = [l.title, l.company, ...l.locations].join(' ').toLowerCase();
    return words.every((w) => text.includes(w));
  });
  const start = (page - 1) * PAGE_SIZE;
  return { total: matches.length, results: matches.slice(start, start + PAGE_SIZE), hasMore: start + PAGE_SIZE < matches.length };
}

let listings = null;
let nextFetchAt = 0;
let inFlight = null;

async function refresh() {
  try {
    const res = await fetch(FEED_URL, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`Internship feed answered ${res.status}`);
    const fresh = cleanListings(await res.json());
    if (!fresh.length) throw new Error('Internship feed has no current listings');
    listings = fresh;
    nextFetchAt = Date.now() + REFRESH_MS;
  } catch (err) {
    nextFetchAt = Date.now() + RETRY_MS;
    console.error('Internship feed error:', err.message);
  }
}

// Returns null if the feed has never loaded. When a refresh fails, the last
// good copy keeps being served.
export async function getListings() {
  if (Date.now() >= nextFetchAt) {
    inFlight ??= refresh().finally(() => { inFlight = null; });
    if (!listings) await inFlight;
  } else if (!listings && inFlight) {
    await inFlight;
  }
  return listings;
}
