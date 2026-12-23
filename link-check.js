// Decides whether a job posting is still up. Many job sites answer 200 with a
// "this page doesn't exist" screen, so a status code alone isn't proof: a link
// only counts as live when the site's own job API, or the page itself, shows
// the posting.
const TIMEOUT_MS = 12000;
const MAX_BYTES = 1_500_000;
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; job-link-check)', 'Accept-Language': 'en-US' };

const GONE = /(page|job|position|posting|requisition|opportunity|opening)[^.!?]{0,60}(does ?n[o'’]t exist|does not exist|not found|no longer (available|open|active|accepting|exists|posted)|(has|have) (been )?(filled|closed|expired|removed)|is (closed|expired|unavailable))|no longer accepting applications|couldn['’]t find (the|that|this) (page|job)|404 (error|not found)|page not found/i;

// The feed is outside data, so never let it point the server at itself or at
// a private network.
function safeUrl(raw, base) {
  let u;
  try { u = new URL(raw, base); } catch { return null; }
  if (u.protocol === 'http:') u.protocol = 'https:';
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(u.hostname) || /\.(local|internal|localhost|test)$/i.test(u.hostname)) return null;
  return u;
}

async function get(raw, headers = {}) {
  let url = safeUrl(raw);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for (let hop = 0; url && hop < 6; hop++) {
    const res = await fetch(url, { redirect: 'manual', signal, headers: { ...HEADERS, ...headers } });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      await res.body?.cancel();
      url = safeUrl(res.headers.get('location'), url);
      continue;
    }
    let text = '';
    let size = 0;
    const decoder = new TextDecoder();
    for await (const chunk of res.body ?? []) {
      text += decoder.decode(chunk, { stream: true });
      if ((size += chunk.length) > MAX_BYTES) break;
    }
    return { status: res.status, url, text };
  }
  return { status: 0, url: null, text: '' };
}

const json = (r) => { try { return JSON.parse(r.text); } catch { return null; } };

// One entry per job system: where to ask, and what a live posting looks like.
// `ask` returns null when the link isn't in the expected shape.
const SYSTEMS = [
  {
    host: /\.myworkdayjobs\.com$/,
    ask(u) {
      const parts = u.pathname.split('/').filter(Boolean);
      if (/^[a-z]{2}-[a-z]{2}$/i.test(parts[0])) parts.shift();
      if (parts[1] !== 'job') return null;
      return `https://${u.hostname}/wday/cxs/${u.hostname.split('.')[0]}/${parts[0]}/${parts.slice(1).join('/').replace(/\/apply.*$/, '')}`;
    },
    live: (d) => !!d?.jobPostingInfo && d.jobPostingInfo.canApply !== false,
    gone: (r) => /"errorCode":"(S21|S22|HTTP_404)"/.test(r.text),
  },
  {
    host: /(^|\.)eightfold\.ai$|^(careers\.qualcomm|apply\.careers\.microsoft)\.com$/,
    ask(u) {
      const id = u.pathname.match(/\/job\/(\d+)/)?.[1];
      const domain = u.searchParams.get('domain') ?? (u.hostname.endsWith('eightfold.ai') ? `${u.hostname.split('.')[0]}.com` : u.hostname.split('.').slice(-2).join('.'));
      // This one answers 404 once a posting stops taking applications. The
      // older /apply/v2 endpoint keeps returning it.
      return id ? `https://${u.hostname}/api/pcsx/position_details?position_id=${id}&domain=${domain}&hl=en` : null;
    },
    live: (d) => !!d?.data?.name,
  },
  {
    host: /(^|\.)greenhouse\.io$/,
    ask(u) {
      const m = u.pathname.match(/^\/(?!embed)([^/]+)\/jobs\/(\d+)/);
      const board = m?.[1] ?? u.searchParams.get('for');
      const id = m?.[2] ?? u.searchParams.get('token');
      return board && id ? `https://boards-api.greenhouse.io/v1/boards/${board}/jobs/${id}` : null;
    },
    live: (d) => !!d?.id,
  },
  {
    host: /^jobs\.(eu\.)?lever\.co$/,
    ask(u) {
      const [org, id] = u.pathname.split('/').filter(Boolean);
      return org && id ? `https://api.${u.hostname.includes('.eu.') ? 'eu.' : ''}lever.co/v0/postings/${org}/${id}` : null;
    },
    live: (d) => !!d?.id,
  },
  {
    host: /^jobs\.smartrecruiters\.com$/,
    ask(u) {
      const [org, slug] = u.pathname.split('/').filter(Boolean);
      return org && slug ? `https://api.smartrecruiters.com/v1/companies/${org}/postings/${slug.split('-')[0]}` : null;
    },
    live: (d) => !!d?.id && d.active !== false,
  },
  {
    host: /\.oraclecloud\.com$/,
    ask(u) {
      const m = u.pathname.match(/\/sites\/([^/]+)\/(?:.*\/)?job\/(\d+)/);
      return m ? `https://${u.hostname}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?onlyData=true&finder=ById;Id=%22${m[2]}%22,siteNumber=${m[1]}` : null;
    },
    live: (d) => !!d?.items?.length,
    gone: (r) => json(r)?.items?.length === 0,
  },
  {
    host: /\.bamboohr\.com$/,
    ask(u) {
      const id = u.pathname.match(/\/careers\/(\d+)/)?.[1];
      return id ? `https://${u.hostname}/careers/${id}/detail` : null;
    },
    live: (d) => !!d?.result?.jobOpening,
  },
  {
    host: /^apply\.workable\.com$/,
    ask(u) {
      const m = u.pathname.match(/^\/([^/]+)\/j\/([^/]+)/);
      return m ? `https://apply.workable.com/api/v2/accounts/${m[1]}/jobs/${m[2]}` : null;
    },
    live: (d) => !!d?.shortcode && (!d.state || d.state === 'published'),
  },
];

const FILLER = new Set(['intern', 'interns', 'internship', 'internships', 'summer', 'spring', 'fall', 'winter', 'the', 'and', 'for', 'with', 'student', 'program']);
const titleWords = (title) => [...new Set(title.toLowerCase().match(/[a-z][a-z+#]{1,}/g) ?? [])].filter((w) => !FILLER.has(w));
function sameTitle(candidate, title) {
  const words = titleWords(title);
  const text = candidate.toLowerCase();
  return words.length > 0 && words.filter((w) => text.includes(w)).length / words.length >= 0.75;
}

// The longest id in the address. A site that sends a dead posting to its job
// list drops it.
const jobId = (url) => (url.match(/[0-9a-f]{8}-[0-9a-f-]{27}|[A-Z]{0,3}-?\d{4,}/gi) ?? []).sort((a, b) => b.length - a.length)[0];

function structuredJob(text, title) {
  for (const [, block] of text.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let data;
    try { data = JSON.parse(block); } catch { continue; }
    const job = [data, data?.['@graph']].flat(2).find((d) => d?.['@type'] === 'JobPosting');
    if (job && sameTitle(String(job.title ?? ''), title)) return !(Date.parse(job.validThrough) < Date.now());
  }
  return null;
}

function judgePage({ status, url, text }, target, title) {
  if (status === 404 || status === 410) return 'dead';
  if (status !== 200) return 'unknown';
  const id = jobId(target);
  if (id && !decodeURIComponent(url.href).toLowerCase().includes(id.toLowerCase())) return 'dead';
  const structured = structuredJob(text, title);
  if (structured !== null) return structured ? 'live' : 'dead';
  const visible = text.replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  if (GONE.test(visible)) return 'dead';
  // The page has to be about this job. A list of openings can mention the
  // title too, so only the page's own headings count.
  const headings = [
    ...text.matchAll(/<title[^>]*>([^<]*)/gi),
    ...text.matchAll(/<meta[^>]+og:title[^>]+content="([^"]*)"/gi),
    ...text.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi),
    ...text.matchAll(/CandidateOpportunityDetail\(\{[\s\S]{0,400}?"Title":"([^"]*)"/g),
  ].map((m) => m[1].replace(/<[^>]+>/g, ' '));
  return headings.some((h) => sameTitle(h, title)) ? 'live' : 'unknown';
}

// The company's own address behind the feed's short link, or null if there is
// nothing usable there.
export async function resolveLink(raw) {
  const u = safeUrl(raw);
  if (u?.hostname !== 'go.vansh.nyc') return u?.href ?? null;
  const res = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: HEADERS });
  await res.body?.cancel();
  return safeUrl(res.headers.get('location') ?? '')?.href ?? null;
}

// { state: 'live' | 'dead' | 'unknown', url } where url is the company's page.
export async function checkLink(raw, title) {
  let target = raw;
  try {
    target = await resolveLink(raw);
    if (!target) return { state: 'unknown', url: raw, why: 'no address' };
    const u = new URL(target);
    const system = SYSTEMS.find((s) => s.host.test(u.hostname));
    const api = system?.ask(u);
    if (api) {
      const r = await get(api, { Accept: 'application/json' });
      if (r.status === 200 && system.live(json(r), u)) return { state: 'live', url: target };
      if (r.status === 404 || r.status === 410 || system.gone?.(r, u)) return { state: 'dead', url: target };
      return { state: 'unknown', url: target, why: r.status };
    }
    const embedded = u.searchParams.get('gh_jid');
    if (/^\d+$/.test(embedded ?? '')) {
      // Company page wrapped around a Greenhouse posting. The board is usually
      // named after the site; a miss here proves nothing.
      const r = await get(`https://boards-api.greenhouse.io/v1/boards/${u.hostname.split('.').at(-2)}/jobs/${embedded}`);
      return { state: r.status === 200 && json(r)?.id ? 'live' : 'unknown', url: target, why: r.status };
    }
    const page = await get(target);
    return { state: judgePage(page, target, title), url: target, why: page.status };
  } catch (err) {
    return { state: 'unknown', url: target, why: err.name };
  }
}
