'use strict';

/**
 * Harbor Logic — Website Inquiry Endpoint (/api/inquiry)
 *
 * Receives form submissions from harborlogic.cc (JSON via fetch or
 * application/x-www-form-urlencoded for no-JS fallback), validates inputs,
 * enforces origin/honeypot/rate checks, and writes a structured row to the
 * Notion "Website Inquiries" database.
 *
 * Required Vercel environment variables:
 *   NOTION_API_KEY          — Notion Internal Integration secret scoped only to Website Inquiries
 *   NOTION_INQUIRIES_DB_ID  — Target Notion database ID
 *
 * Optional Vercel environment variables:
 *   NOTION_STATUS_TYPE      — "select" (default), "status", or "none" (omit Status so Notion default applies)
 */

const NOTION_API_URL = 'https://api.notion.com/v1/pages';
const NOTION_VERSION = '2022-06-28';

const ALLOWED_LANES = new Set([
  'Operations Audit',
  'Personal & Solo',
  'Workshop Updates',
  'Real Estate Workshop',
  'Newsletter',
  'Workshop Registration'
]);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Best-effort per-instance burst limiter (serverless instances do not share memory).
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_REQUESTS = 5;
const RATE_MAP_MAX_KEYS = 500;
const rateBuckets = new Map();

function trimAndCap(value, maxLen) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/\r\n/g, '\n').trim().slice(0, maxLen);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

function isAllowedOrigin(origin) {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol === 'https:') {
      if (host === 'harborlogic.cc' || host === 'www.harborlogic.cc') return true;
      if (host.endsWith('.vercel.app') && host.includes('harborlogic')) return true;
    }
    if (process.env.NODE_ENV !== 'production') {
      if (host === 'localhost' || host === '127.0.0.1') return true;
    }
    return false;
  } catch {
    return false;
  }
}

function getClientIp(req) {
  const fwd = req.headers && req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function checkRateLimit(ip, now = Date.now()) {
  if (rateBuckets.size > RATE_MAP_MAX_KEYS) {
    for (const [key, timestamps] of rateBuckets.entries()) {
      const fresh = timestamps.filter((ts) => now - ts < RATE_WINDOW_MS);
      if (fresh.length) rateBuckets.set(key, fresh);
      else rateBuckets.delete(key);
    }
  }
  const recent = (rateBuckets.get(ip) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX_REQUESTS) {
    rateBuckets.set(ip, recent);
    return false;
  }
  recent.push(now);
  rateBuckets.set(ip, recent);
  return true;
}

function resetRateLimitForTests() {
  rateBuckets.clear();
}

function resolveLane(fields) {
  const explicit = trimAndCap(fields.form_lane, 64);
  if (ALLOWED_LANES.has(explicit)) return explicit;

  const subject = trimAndCap(fields._subject, 160).toLowerCase();
  const inquiryLane = trimAndCap(fields.inquiry_lane, 120).toLowerCase();

  if (inquiryLane.includes('personal') || subject.includes('one-on-one')) return 'Personal & Solo';
  if (subject.includes('real estate')) return 'Real Estate Workshop';
  if (subject.includes('registration') || inquiryLane.includes('registration')) return 'Workshop Registration';
  if (subject.includes('workshop')) return 'Workshop Updates';
  if (subject.includes('newsletter')) return 'Newsletter';
  if (subject.includes('audit')) return 'Operations Audit';
  return 'Operations Audit';
}

function sanitizeSourcePath(rawSource, referer) {
  const candidate = trimAndCap(rawSource, 200);
  if (candidate && candidate.startsWith('/')) {
    return candidate.split('?')[0].split('#')[0].slice(0, 200);
  }
  if (referer) {
    try {
      const parsed = new URL(referer);
      return (parsed.pathname || '/').slice(0, 200);
    } catch {
      // ignore invalid referer
    }
  }
  return '/';
}

function buildTopic(lane, fields) {
  const parts = [];
  const helpType = trimAndCap(fields.help_type, 120);
  const need = trimAndCap(fields.need, 120);
  const agents = trimAndCap(fields.agents, 60);
  const aiExp = trimAndCap(fields.ai_experience, 80);
  const workshopName = trimAndCap(fields.workshop_name, 140);

  if (helpType) parts.push(helpType);
  if (need) parts.push(need);
  if (agents) parts.push(`Agents: ${agents}`);
  if (aiExp) parts.push(`AI experience: ${aiExp}`);
  if (workshopName) parts.push(workshopName);

  if (!parts.length) {
    const subject = trimAndCap(fields._subject, 160);
    if (subject) parts.push(subject);
    else parts.push(lane);
  }
  return parts.join(' | ').slice(0, 300);
}

function buildDetails(fields) {
  const chunks = [];
  const aiPref = trimAndCap(fields.ai_preference, 120);
  const note = trimAndCap(fields.note, 1750);
  const taskDesc = trimAndCap(fields.task_description, 1750);
  const recurringTask = trimAndCap(fields.recurring_task, 1000);
  const workshopGoal = trimAndCap(fields.workshop_goal, 800);
  const role = trimAndCap(fields.role, 120);
  const industry = trimAndCap(fields.industry, 120);
  const wantsFollowup = trimAndCap(fields.wants_followup, 40);

  if (aiPref) chunks.push(`AI preference: ${aiPref}`);
  if (note) chunks.push(note);
  if (taskDesc) chunks.push(taskDesc);
  if (recurringTask) chunks.push(`Recurring task: ${recurringTask}`);
  if (workshopGoal) chunks.push(`Workshop goal: ${workshopGoal}`);
  if (role) chunks.push(`Role: ${role}`);
  if (industry) chunks.push(`Industry: ${industry}`);
  if (wantsFollowup) chunks.push(`Post-workshop follow-up opt-in: ${wantsFollowup}`);

  return chunks.join('\n\n').slice(0, 1950);
}

function buildNotionPayload(databaseId, record, statusType = 'select') {
  const properties = {
    Name: {
      title: [{ text: { content: record.name } }]
    },
    Email: {
      email: record.email
    },
    Lane: {
      select: { name: record.lane }
    },
    Organization: {
      rich_text: record.organization ? [{ text: { content: record.organization } }] : []
    },
    Topic: {
      rich_text: record.topic ? [{ text: { content: record.topic } }] : []
    },
    Details: {
      rich_text: record.details ? [{ text: { content: record.details } }] : []
    },
    'Source Page': {
      rich_text: record.sourcePage ? [{ text: { content: record.sourcePage } }] : []
    }
  };

  const normalizedStatusType = String(statusType || 'select').toLowerCase();
  if (normalizedStatusType === 'status') {
    properties.Status = { status: { name: 'New' } };
  } else if (normalizedStatusType !== 'none') {
    properties.Status = { select: { name: 'New' } };
  }

  return {
    parent: { database_id: databaseId },
    properties
  };
}

async function parseRequestBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }

  const contentType = String((req.headers && req.headers['content-type']) || '').toLowerCase();
  let raw = '';

  if (typeof req.body === 'string') {
    raw = req.body;
  } else if (Buffer.isBuffer(req.body)) {
    raw = req.body.toString('utf8');
  } else if (req && typeof req[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > 32 * 1024) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        throw err;
      }
      chunks.push(buf);
    }
    raw = Buffer.concat(chunks).toString('utf8');
  }

  if (!raw.trim()) return {};

  if (contentType.includes('application/json')) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      const err = new Error('Invalid JSON');
      err.statusCode = 400;
      throw err;
    }
  }

  if (contentType.includes('application/x-www-form-urlencoded') || raw.includes('=')) {
    const params = new URLSearchParams(raw);
    const out = {};
    for (const [k, v] of params.entries()) out[k] = v;
    return out;
  }

  return {};
}

function wantsHtmlResponse(req) {
  const accept = String((req.headers && req.headers.accept) || '').toLowerCase();
  return accept.includes('text/html') && !accept.includes('application/json');
}

function sendResponse(req, res, statusCode, payload, htmlTitle, htmlBody) {
  res.setHeader('Cache-Control', 'no-store');
  if (wantsHtmlResponse(req)) {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${escapeHtml(htmlTitle)} — Harbor Logic</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#060a12;color:#e6e2d5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;line-height:1.6}
  main{max-width:480px;background:#0b111c;border:1px solid rgba(230,226,213,0.12);border-radius:12px;padding:32px}
  h1{margin:0 0 12px;font-size:24px;font-weight:500}
  p{margin:0 0 20px;color:rgba(230,226,213,0.78)}
  a{color:#3bc9b7;text-decoration:none;font-weight:600}
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(htmlTitle)}</h1>
  <p>${escapeHtml(htmlBody)}</p>
  <a href="/">Return to Harbor Logic &rarr;</a>
</main>
</body>
</html>`);
    return;
  }
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendResponse(
      req,
      res,
      405,
      { ok: false, error: 'Method not allowed.' },
      'Method not allowed',
      'Please submit inquiries through a form on harborlogic.cc.'
    );
  }

  const origin = req.headers && req.headers.origin;
  if (!isAllowedOrigin(origin)) {
    return sendResponse(
      req,
      res,
      403,
      { ok: false, error: 'Forbidden origin.' },
      'Request blocked',
      'Please submit your inquiry directly from harborlogic.cc.'
    );
  }

  let fields;
  try {
    fields = await parseRequestBody(req);
  } catch (err) {
    const code = err.statusCode || 400;
    return sendResponse(
      req,
      res,
      code,
      { ok: false, error: code === 413 ? 'Submission is too large.' : 'Invalid form submission.' },
      'Submission could not be read',
      'Please go back and try submitting the form again, or email info@harborlogic.cc.'
    );
  }

  // Honeypot check: return silent success without writing to Notion.
  if (trimAndCap(fields._gotcha, 100)) {
    return sendResponse(
      req,
      res,
      200,
      { ok: true },
      'Received',
      'Thanks — your submission has been received.'
    );
  }

  const ip = getClientIp(req);
  if (!checkRateLimit(ip)) {
    return sendResponse(
      req,
      res,
      429,
      { ok: false, error: 'Too many submissions. Please wait a few minutes or email info@harborlogic.cc.' },
      'Please wait a moment',
      'Too many submissions were received in a short time. Please wait a few minutes or email info@harborlogic.cc.'
    );
  }

  const lane = resolveLane(fields);
  const email = trimAndCap(fields.email, 200).toLowerCase();
  const rawName = trimAndCap(fields.name, 200);
  const name = rawName || (lane === 'Newsletter' ? email : '');

  if (!email || !EMAIL_RE.test(email)) {
    return sendResponse(
      req,
      res,
      400,
      { ok: false, error: 'Please enter a valid email address.' },
      'Valid email required',
      'Please go back and enter a valid email address.'
    );
  }

  if (!name) {
    return sendResponse(
      req,
      res,
      400,
      { ok: false, error: 'Please enter your name.' },
      'Name required',
      'Please go back and enter your name.'
    );
  }

  const apiKey = process.env.NOTION_API_KEY;
  const databaseId = process.env.NOTION_INQUIRIES_DB_ID;
  if (!apiKey || !databaseId) {
    console.error('[api/inquiry] Missing NOTION_API_KEY or NOTION_INQUIRIES_DB_ID');
    return sendResponse(
      req,
      res,
      503,
      { ok: false, error: 'Form storage is not configured yet. Please email info@harborlogic.cc.' },
      'Temporarily unavailable',
      'This form is temporarily unavailable. Please email info@harborlogic.cc.'
    );
  }

  const record = {
    name,
    email,
    lane,
    organization: trimAndCap(
      fields.business || fields.business_or_role || fields.brokerage || fields.company,
      200
    ),
    topic: buildTopic(lane, fields),
    details: buildDetails(fields),
    sourcePage: sanitizeSourcePath(fields.source_page, req.headers && req.headers.referer)
  };

  const notionPayload = buildNotionPayload(databaseId, record, process.env.NOTION_STATUS_TYPE);

  try {
    const notionRes = await fetch(NOTION_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Notion-Version': NOTION_VERSION,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(notionPayload)
    });

    if (!notionRes.ok) {
      console.error(`[api/inquiry] Notion API rejected submission (status=${notionRes.status}, lane=${lane})`);
      return sendResponse(
        req,
        res,
        502,
        { ok: false, error: 'Unable to save your inquiry right now. Please try again or email info@harborlogic.cc.' },
        'Could not save inquiry',
        'Something went wrong saving your inquiry. Please try again or email info@harborlogic.cc.'
      );
    }

    return sendResponse(
      req,
      res,
      200,
      { ok: true, lane },
      'Received',
      'Thanks — your submission is in. Michael Wilson will follow up if a reply is needed.'
    );
  } catch (err) {
    console.error(`[api/inquiry] Network error calling Notion API (lane=${lane})`);
    return sendResponse(
      req,
      res,
      502,
      { ok: false, error: 'Unable to save your inquiry right now. Please try again or email info@harborlogic.cc.' },
      'Could not save inquiry',
      'Something went wrong saving your inquiry. Please try again or email info@harborlogic.cc.'
    );
  }
}

module.exports = handler;
module.exports._internals = {
  ALLOWED_LANES,
  isAllowedOrigin,
  resolveLane,
  buildTopic,
  buildDetails,
  buildNotionPayload,
  sanitizeSourcePath,
  resetRateLimitForTests
};
