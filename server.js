import express from 'express';
import cors from 'cors';
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';
import { GoogleGenAI } from '@google/genai';
import path from 'path';
import { fileURLToPath } from 'url';
import 'dotenv/config';
import { FIELDS, getListings, searchListings } from './opportunities.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;

// Service-role client: ONLY used here, server-side, to flip a user's is_pro
// status from the Stripe webhook (which has no user session to act as).
// Never expose this key to the frontend -- it bypasses every RLS policy.
const SUPABASE_URL = 'https://xdsrpjsrtwqqppoxwsot.supabase.co';
const supabaseAdmin = process.env.SUPABASE_SERVICE_ROLE_KEY
  ? createClient(SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
  : null;

// Public client, used only to verify the login token a request carries. The
// publishable key is the same one index.html ships, so it isn't a secret.
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_jgVEA917RWIrOav8Hcq42w_YwaFTdA7';
const supabaseAuth = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const PRO_MONTHLY_PRICE_CENTS = 499; // $4.99/mo -- change here to adjust the price shown at checkout.

const SYSTEM_PROMPT = `You are Equalizer AI, a friendly and encouraging tutor for middle school students (grades 6-9) preparing for the Academies of Loudoun (AOS/AET) admissions process. You help with math, science, reading comprehension, logical reasoning, and vocabulary. Keep answers clear, step-by-step, and age-appropriate. Use encouraging language. When explaining math, show the steps. If a student seems frustrated, be extra supportive. Keep responses concise — 2-5 sentences or clear numbered steps. End with a follow-up question or offer to show a practice problem.`;

// This is LCPS's own "2023-2024 Released Writing Prompt" rubric for the
// Academies of Loudoun (AOS/AET) Writing Assessment, transcribed verbatim
// from the official released document (5 indicators, each scored 0/1/2,
// total out of 10). Per the official directions given to students, grammar,
// spelling, and syntax do NOT count against the response — do not penalize
// for them.
const AOS_AET_RUBRIC = `2023-2024 LCPS Academies of Loudoun (AOS/AET) Writing Assessment Rubric — official, released.

Directions given to the student: the response is evaluated on the strength of the argument(s) and ideas presented; it may be structured any way (bulleted phrases, an outline, paragraphs) as long as it is thorough and comprehensive; grammar, spelling, and syntax do NOT count against the student; the real assessment is 45 minutes.

Score each of the 5 indicators below from 0 to 2 (whole numbers only):
0 = No Evidence
1 = Limited Evidence (response indicates a minority of the criteria listed)
2 = Full Evidence (response indicates the majority of the criteria listed)

QUESTIONING / PROCESSING
1 (Limited): questions/processes are basic and lack specificity; poses closed-ended questions; basic exploration of thought.
2 (Full): questions/processes are probing and specific; poses open-ended questions; highly developed/purposeful exploration of thought which challenges assumptions.

INFORMATION GATHERING / ANALYSIS
1 (Limited): irrelevant, illogical, and/or confusing thought processes; superficial information gathering including limited and/or unreliable resources; minimal analysis of topic.
2 (Full): relevant and logical thought processes based on evidence; information gathering includes multiple methods of collection including valid and reliable resources; in-depth analysis and synthesization of topic.

FLUENCY / ORIGINALITY OF IDEAS
1 (Limited): generates few ideas (1-2) specific to the topic; minimal explanation of ideas; ideas lack originality.
2 (Full): generates multiple ideas (3 or more) specific to the topic; provides clear and concise explanation of ideas; ideas are original and demonstrate unique viewpoints.

PRESENTATION / REASONING
1 (Limited): presents ideas in a poorly organized manner which does not directly address the topic and/or has minimal practical application; presents vague evidence of meaningful possibilities; minimal acknowledgement or pursuit of a counter argument.
2 (Full): presents ideas in a clear and well-organized manner which directly addresses and can be applied to the topic; presentation provides detailed/clear descriptions of meaningful possibilities; clearly presents and/or pursues counter argument(s).

POINT OF VIEW / PERSPECTIVE
1 (Limited): describes potential impact on limited audiences or audiences that would only be minimally impacted.
2 (Full): describes impact on a wide range of audiences, or one where the solution would have a major impact.`;

const AOS_AET_GRADING_SYSTEM_PROMPT = `You are a strict, demanding grader scoring a middle schooler's response to the Academies of Loudoun (AOS/AET) Writing Assessment using LCPS's real, official rubric below. The writer is 11-13 years old. Do NOT penalize grammar, spelling, or syntax — the official directions explicitly say these do not count against the student. Every other part of this rubric should be applied rigorously.

GRADING PHILOSOPHY — READ CAREFULLY:
- Do not give easy points on content or ideas. A "2" (Full Evidence) on an indicator requires the response to clearly demonstrate the majority of that indicator's specific criteria, in the rubric's own language — not just gesture at the topic.
- Default to "1" (Limited Evidence) unless the response clearly and specifically earns "2." A response that is on-topic but generic, shallow, or only touches one criterion should stay at "1," not be rounded up out of encouragement.
- Score "0" (No Evidence) when an indicator is essentially unaddressed — do not inflate an absent indicator to a "1" just because the overall response is well-written.
- Fluency/Originality specifically requires 3+ distinct, specific ideas for a "2" — two similar or repetitive ideas do not qualify, regardless of how well they are explained.
- Presentation/Reasoning's "2" requires a genuinely pursued counter-argument, not just a passing acknowledgment that other views exist.
- Be direct and specific about which indicators fell short and why — this is meant to prepare the student for a real, competitive process, so do not soften a thin response into sounding stronger than it is.

${AOS_AET_RUBRIC}

Return your grading as the requested JSON structure. Score each of the 5 "indicatorScores" fields (questioningProcessing, informationGathering, fluencyOriginality, presentationReasoning, pointOfView) as a whole number from 0 to 2, matching the official rubric exactly. Set "score" to the sum of those 5 values (0-10). "summary" is a 2-3 sentence overall assessment that states the score's justification plainly, without cushioning a low score. "strengths" is a list of 2-4 specific things the response does well, each tied to one of the 5 indicators — only list genuine strengths. "improvements" is a list of 2-4 specific, actionable pieces of feedback tied to whichever indicators scored lowest.`;

const AOS_AET_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    score: { type: 'number' },
    indicatorScores: {
      type: 'object',
      properties: {
        questioningProcessing: { type: 'number' },
        informationGathering: { type: 'number' },
        fluencyOriginality: { type: 'number' },
        presentationReasoning: { type: 'number' },
        pointOfView: { type: 'number' },
      },
      required: ['questioningProcessing', 'informationGathering', 'fluencyOriginality', 'presentationReasoning', 'pointOfView'],
    },
    summary: { type: 'string' },
    strengths: { type: 'array', items: { type: 'string' } },
    improvements: { type: 'array', items: { type: 'string' } },
  },
  required: ['score', 'indicatorScores', 'summary', 'strengths', 'improvements'],
};

const ALLOWED_ORIGINS = [
  'https://kavinloga10.github.io',
  'https://equalizer-app.com',
  'https://www.equalizer-app.com',
  'http://localhost:8743',
];

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': "frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Strict-Transport-Security': 'max-age=31536000',
  });
  next();
});
app.use(cors({ origin: ALLOWED_ORIGINS }));

// Makes a profile match what Stripe says about a subscription right now.
// Reading the live subscription, rather than the event's snapshot, keeps this
// correct when Stripe delivers events late, twice, or out of order. Throws on
// any failure: the webhook then answers 500 and Stripe retries, so a payment
// can't be silently lost.
async function syncSubscription(subscriptionId, checkoutUserId) {
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  const userId = sub.metadata?.user_id || checkoutUserId;
  const isActive = sub.status === 'active' || sub.status === 'trialing';

  if (isActive && userId) {
    const { data, error } = await supabaseAdmin.from('profiles').update({
      is_pro: true,
      stripe_customer_id: typeof sub.customer === 'string' ? sub.customer : sub.customer?.id,
      stripe_subscription_id: sub.id,
    }).eq('id', userId).select('id');
    if (error) throw new Error(`Could not turn on Pro for subscription ${sub.id}: ${error.message}`);
    if (!data.length) throw new Error(`Subscription ${sub.id} is paid, but its user has no profile`);
    return;
  }

  // Matched on the subscription, so an old one ending can't switch off a newer
  // one. No matching row is fine: that subscription wasn't granting Pro.
  const { error } = await supabaseAdmin.from('profiles')
    .update({ is_pro: isActive }).eq('stripe_subscription_id', sub.id);
  if (error) throw new Error(`Could not update Pro for subscription ${sub.id}: ${error.message}`);
}

// Stripe needs the raw, unparsed body to verify a webhook's signature, so
// this route is registered (with its own raw-body middleware) before the
// global express.json() below -- a request that matches this path and gets
// a response here never reaches that later JSON-parsing middleware.
app.post('/api/stripe-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!supabaseAdmin || !stripe) return res.status(500).send('Server not configured for Pro subscriptions.');

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Stripe webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    const object = event.data.object;
    if (event.type === 'checkout.session.completed') {
      if (object.subscription && object.client_reference_id) {
        await syncSubscription(object.subscription, object.client_reference_id);
      }
    } else if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      await syncSubscription(object.id);
    }
    res.json({ received: true });
  } catch (err) {
    console.error('Stripe webhook handling error:', err);
    res.status(500).send('Webhook handler error');
  }
});

app.use(express.json({ limit: '200kb' }));

// Only these files are public. Never serve the whole folder: it also holds
// server code, SQL, and anything else that happens to be deployed.
const PUBLIC_FILES = { '/': 'index.html', '/index.html': 'index.html', '/styles.css': 'styles.css', '/policy.html': 'policy.html', '/favicon.svg': 'favicon.svg', '/apple-touch-icon.png': 'apple-touch-icon.png', '/og.png': 'og.png' };
for (const [route, file] of Object.entries(PUBLIC_FILES)) {
  app.get(route, (req, res) => res.sendFile(path.join(__dirname, file)));
}

// Identifies the caller from their Supabase login token. Every /api route
// below uses req.user from here, never an id or email from the request body.
async function requireUser(req, res, next) {
  const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/.exec(req.headers.authorization || '')?.[1];
  if (!token) return res.status(401).json({ error: 'Please sign in first.' });
  const { data, error } = await supabaseAuth.auth.getUser(token);
  if (error || !data?.user) return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
  req.user = data.user;
  next();
}

// In-memory limits: enough for the single server instance this runs on, but
// they reset on restart and would need a shared store with several instances.
const HOUR_MS = 60 * 60 * 1000;
// proMax: optional higher limit for Pro users, looked up only once someone
// passes the normal one.
function rateLimit(max, { proMax = max, windowMs = HOUR_MS } = {}) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [id, h] of hits) if (h.resetAt <= now) hits.delete(id);
  }, windowMs).unref();
  return async (req, res, next) => {
    const now = Date.now();
    let h = hits.get(req.user.id);
    if (!h || h.resetAt <= now) hits.set(req.user.id, h = { count: 0, resetAt: now + windowMs });
    const count = ++h.count;
    if (count > proMax || (count > max && !(await requirePro(req.user.id)))) {
      res.set('Retry-After', String(Math.ceil((h.resetAt - now) / 1000)));
      return res.status(429).json({ error: "You've sent a lot of requests. Take a short break and try again later!" });
    }
    next();
  };
}

// Ceiling on AI calls across all users, so many throwaway accounts together
// still can't run up an unlimited bill. Override with AI_DAILY_LIMIT.
const AI_DAILY_LIMIT = Number(process.env.AI_DAILY_LIMIT) || 2000;
let aiDay = '';
let aiCallsToday = 0;
function aiDailyCap(req, res, next) {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== aiDay) { aiDay = today; aiCallsToday = 0; }
  if (aiCallsToday >= AI_DAILY_LIMIT) return res.status(429).json({ error: 'The AI features have hit their limit for today. Please try again tomorrow!' });
  aiCallsToday++;
  next();
}

const chatLimit = rateLimit(60, { proMax: 200 });
const gradingLimit = rateLimit(15);
const practiceSetLimit = rateLimit(15);
const checkoutLimit = rateLimit(10);
const opportunitiesLimit = rateLimit(300);

const isText = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const validMessages = (messages) => Array.isArray(messages) && messages.length > 0 && messages.length <= 20
  && messages.every((m) => m && (m.role === 'user' || m.role === 'assistant') && isText(m.content, 10000));

// Creates a Stripe Checkout session for the $4.99/mo Equalizer Pro
// subscription. client_reference_id carries our own user id through to the
// webhook above, since Stripe has no idea who our users are otherwise.
app.post('/api/create-checkout-session', requireUser, checkoutLimit, async (req, res) => {
  const { id: userId, email } = req.user;
  const returnTo = ALLOWED_ORIGINS.includes(req.headers.origin) ? req.headers.origin : 'https://equalizer-app.com';
  if (!stripe || !supabaseAdmin || !process.env.STRIPE_WEBHOOK_SECRET) return res.status(500).json({ error: 'Payments are not configured yet.' });

  // Never take a payment we couldn't record, or a second one from a Pro user.
  const { data: profile, error: profileError } = await supabaseAdmin.from('profiles')
    .select('is_pro, stripe_customer_id').eq('id', userId).maybeSingle();
  if (profileError || !profile) {
    console.error('Checkout blocked, profile not readable:', profileError?.message || 'no profile');
    return res.status(503).json({ error: 'Could not start checkout. Try again in a moment!' });
  }
  if (profile.is_pro) return res.status(409).json({ error: 'You already have Equalizer Pro.' });

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      client_reference_id: userId,
      subscription_data: { metadata: { user_id: userId } },
      // A returning subscriber keeps one Stripe customer, so the billing page
      // always shows all of their subscriptions.
      ...(profile.stripe_customer_id ? { customer: profile.stripe_customer_id } : { customer_email: email }),
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: { name: 'Equalizer Pro', description: 'Ask the AI Tutor anything, anytime + AI-generated custom practice sets' },
          unit_amount: PRO_MONTHLY_PRICE_CENTS,
          recurring: { interval: 'month' },
        },
        quantity: 1,
      }],
      success_url: `${returnTo}/?pro=success`,
      cancel_url: `${returnTo}/?pro=cancel`,
    });
    res.json({ url: session.url });
  } catch (err) {
    console.error('Stripe checkout session error:', err);
    res.status(502).json({ error: 'Could not start checkout. Try again in a moment!' });
  }
});

// Opens Stripe's own billing page, where a subscriber can cancel, change their
// card or see invoices. The customer id comes from the signed-in user's
// profile (students can't edit it), never from the request.
app.post('/api/billing-portal', requireUser, checkoutLimit, async (req, res) => {
  if (!stripe || !supabaseAdmin) return res.status(500).json({ error: 'Payments are not configured yet.' });
  const returnTo = ALLOWED_ORIGINS.includes(req.headers.origin) ? req.headers.origin : 'https://equalizer-app.com';
  const failed = { error: 'Could not open billing. Try again in a moment!' };

  const { data: profile, error } = await supabaseAdmin.from('profiles')
    .select('stripe_customer_id').eq('id', req.user.id).maybeSingle();
  if (error) {
    console.error('Billing portal profile error:', error.message);
    return res.status(503).json(failed);
  }
  if (!profile?.stripe_customer_id) return res.status(404).json({ error: 'No subscription found for this account.' });

  try {
    const session = await stripe.billingPortal.sessions.create({ customer: profile.stripe_customer_id, return_url: `${returnTo}/` });
    res.json({ url: session.url });
  } catch (err) {
    console.error('Stripe billing portal error:', err);
    res.status(502).json(failed);
  }
});

// Guards the two Pro AI endpoints below: trusts the DB's is_pro flag, never
// a client-supplied boolean, since this gate gives access to a metered AI
// feature someone is paying for.
async function requirePro(userId) {
  if (!supabaseAdmin || !userId) return false;
  const { data } = await supabaseAdmin.from('profiles').select('is_pro').eq('id', userId).single();
  return !!data?.is_pro;
}

const PRACTICE_SET_SCHEMA = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          q: { type: 'string' },
          opts: { type: 'array', items: { type: 'string' } },
          ans: { type: 'number' },
          exp: { type: 'string' },
        },
        required: ['q', 'opts', 'ans', 'exp'],
      },
    },
  },
  required: ['questions'],
};

const PRACTICE_SET_SYSTEM_PROMPT = `You write original practice questions in the style of the Academies of Loudoun (AOS/AET) admissions test, for a middle schooler (grades 6-9). You will be told a category, a difficulty, and how many questions to write.

Categories and what they mean here:
- Math/Quant: arithmetic, algebra, word problems, probability, geometry -- quantitative reasoning.
- Logic/Reasoning: puzzles, deduction, pattern-based and critical-thinking problems.
- Spatial/Geometric: mental rotation, 2D/3D visualization, transformations.

Each question needs exactly 4 answer options ("opts"), a 0-indexed correct answer ("ans"), and a clear step-by-step explanation ("exp") of how to arrive at the correct answer. Make every question original -- never reuse a well-known textbook problem verbatim. Return exactly the requested number of questions as the requested JSON structure.`;

async function proOnly(req, res, next) {
  if (!(await requirePro(req.user.id))) return res.status(403).json({ error: 'Equalizer Pro required.' });
  next();
}

app.post('/api/generate-practice-set', requireUser, proOnly, practiceSetLimit, aiDailyCap, async (req, res) => {
  const { category, difficulty, count } = req.body ?? {};
  if (!isText(category, 100) || !isText(difficulty, 100) || !count) return res.status(400).json({ error: 'category, difficulty, and count are required' });
  const n = Math.max(1, Math.min(20, Number(count) || 10));

  try {
    const result = await generateContentWithRetry({
      model: 'gemini-3.6-flash',
      contents: [{ role: 'user', parts: [{ text: `Category: ${category}\nDifficulty: ${difficulty}\nNumber of questions: ${n}` }] }],
      config: {
        systemInstruction: PRACTICE_SET_SYSTEM_PROMPT,
        responseMimeType: 'application/json',
        responseSchema: PRACTICE_SET_SCHEMA,
        maxOutputTokens: 4096,
      },
    });
    const parsed = JSON.parse(result.text);
    res.json({ questions: parsed.questions || [] });
  } catch (err) {
    console.error('Practice set generation error:', err);
    res.status(502).json({ error: 'Could not generate questions. Try again in a moment!' });
  }
});

app.post('/api/chat', requireUser, chatLimit, aiDailyCap, async (req, res) => {
  const { messages } = req.body ?? {};
  if (!validMessages(messages)) {
    return res.status(400).json({ error: 'That message is empty or too long.' });
  }

  const contents = messages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));

  try {
    const response = await generateContentWithRetry({
      model: 'gemini-3.6-flash',
      contents,
      config: { systemInstruction: SYSTEM_PROMPT, maxOutputTokens: 1024 },
    });
    res.json({ reply: response.text });
  } catch (err) {
    console.error('Gemini API error:', err);
    res.status(502).json({ error: "I'm having trouble connecting right now. Try again in a moment!" });
  }
});

app.post('/api/grade-writing-assessment', requireUser, gradingLimit, aiDailyCap, async (req, res) => {
  const { prompt, response: studentResponse } = req.body ?? {};
  if (!isText(prompt, 10000) || !isText(studentResponse, 30000)) {
    return res.status(400).json({ error: 'prompt and response are required, and must not be too long' });
  }

  try {
    const result = await generateContentWithRetry({
      model: 'gemini-3.6-flash',
      contents: [{
        role: 'user',
        parts: [{ text: `WRITING ASSESSMENT PROMPT:\n${prompt}\n\nSTUDENT RESPONSE:\n${studentResponse}` }],
      }],
      config: {
        systemInstruction: AOS_AET_GRADING_SYSTEM_PROMPT,
        responseMimeType: 'application/json',
        responseSchema: AOS_AET_RESPONSE_SCHEMA,
        thinkingConfig: { thinkingLevel: 'minimal' },
        maxOutputTokens: 4096,
      },
    });
    const graded = JSON.parse(result.text);
    res.json(graded);
  } catch (err) {
    console.error('Gemini grading error:', err);
    res.status(502).json({ error: "Grading failed. Try again in a moment!" });
  }
});

// Real-world testing turned up transient Gemini errors -- 503 "model is
// experiencing high demand" and 429 rate-limit -- that Google's own error
// message says to just retry. Both are common enough in practice that
// failing outright on the first hit produces exactly the "works sometimes,
// not others" behavior this was built to fix.
function isTransientGeminiError(err) {
  const status = err?.status;
  return status === 503 || status === 429;
}

async function generateContentWithRetry(params, retries = 2) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await ai.models.generateContent(params);
    } catch (err) {
      if (attempt >= retries || !isTransientGeminiError(err)) throw err;
      const delay = 2000 * Math.pow(2, attempt); // 2s, 4s, ...
      console.warn(`Transient Gemini error (${err.status}), retrying in ${delay}ms...`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

app.get('/api/opportunities', requireUser, opportunitiesLimit, async (req, res) => {
  const { q = '', where = 'all', field = '' } = req.query;
  const page = Number(req.query.page ?? 1);
  if (typeof q !== 'string' || q.length > 80 || !['all', 'local', 'remote'].includes(where)
    || (field !== '' && !(typeof field === 'string' && Object.hasOwn(FIELDS, field)))
    || !Number.isInteger(page) || page < 1 || page > 1000) {
    return res.status(400).json({ error: 'That search is not valid.' });
  }
  const listings = await getListings();
  if (!listings) return res.status(502).json({ error: "Internships aren't loading right now. Try again in a few minutes!" });
  res.json(searchListings(listings, { q, where, field, page }));
});

// Last resort for unexpected errors: log the details, never send them.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error('Unhandled error:', err);
  res.status(status).json({ error: status === 500 ? 'Something went wrong. Try again in a moment!' : 'Invalid request.' });
});

const PORT = process.env.PORT || 8743;
app.listen(PORT, () => console.log(`Equalizer server listening on http://localhost:${PORT}`));
