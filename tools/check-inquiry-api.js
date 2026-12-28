'use strict';

const assert = require('assert');
const handler = require('../api/inquiry');
const { resetRateLimitForTests } = handler._internals;

let passed = 0;
let failed = 0;

async function test(name, fn) {
  resetRateLimitForTests();
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}: ${err.message}`);
    failed++;
  }
}

function makeRes() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    body: '',
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(chunk) { this.body = chunk || ''; }
  };
}

function makeReq({ method = 'POST', headers = {}, body = {}, ip = '203.0.113.10' } = {}) {
  return {
    method,
    headers: {
      origin: 'https://www.harborlogic.cc',
      accept: 'application/json',
      'content-type': 'application/json',
      'x-forwarded-for': ip,
      ...headers
    },
    body
  };
}

(async () => {
  const origFetch = global.fetch;
  const origEnv = { ...process.env };
  const origConsoleError = console.error;
  console.error = () => {};

  try {
    process.env.NOTION_API_KEY = 'ntn_synthetic_test_token';
    process.env.NOTION_INQUIRIES_DB_ID = '00000000-0000-0000-0000-000000000001';
    delete process.env.NOTION_STATUS_TYPE;

    console.log('--- method, origin, honeypot, validation ---');

    await test('rejects GET with 405 and Allow: POST', async () => {
      const res = makeRes();
      await handler(makeReq({ method: 'GET' }), res);
      assert.strictEqual(res.statusCode, 405);
      assert.strictEqual(res.headers.allow, 'POST');
    });

    await test('rejects untrusted third-party Origin with 403', async () => {
      let called = false;
      global.fetch = async () => { called = true; return { ok: true, status: 200 }; };
      const res = makeRes();
      await handler(makeReq({ headers: { origin: 'https://evil.example' }, body: { name: 'A', email: 'a@example.com' } }), res);
      assert.strictEqual(res.statusCode, 403);
      assert.strictEqual(called, false);
    });

    await test('honeypot _gotcha returns silent 200 without calling Notion', async () => {
      let called = false;
      global.fetch = async () => { called = true; return { ok: true, status: 200 }; };
      const res = makeRes();
      await handler(makeReq({ body: { name: 'Bot', email: 'bot@example.com', _gotcha: 'filled' } }), res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(called, false);
    });

    await test('rejects invalid email with 400', async () => {
      const res = makeRes();
      await handler(makeReq({ body: { form_lane: 'Operations Audit', name: 'Alex', email: 'not-an-email' } }), res);
      assert.strictEqual(res.statusCode, 400);
    });

    await test('rejects missing name on non-newsletter lanes with 400', async () => {
      const res = makeRes();
      await handler(makeReq({ body: { form_lane: 'Personal & Solo', email: 'sam@example.com' } }), res);
      assert.strictEqual(res.statusCode, 400);
    });

    console.log('--- all 5 live website lanes map cleanly to Notion ---');

    await test('Operations Audit maps Business, Need, Note, and Source Page', async () => {
      let captured;
      global.fetch = async (url, opts) => {
        captured = { url, headers: opts.headers, payload: JSON.parse(opts.body) };
        return { ok: true, status: 200 };
      };
      const res = makeRes();
      await handler(makeReq({
        body: {
          form_lane: 'Operations Audit',
          _subject: 'Operations Audit request — harborlogic.cc',
          name: 'Alex Example',
          email: 'Alex@Example.com',
          business: 'North Shore Hardware',
          need: 'Operational bottleneck / workflow',
          note: 'Too many manual handoffs.',
          source_page: '/index.html?utm=test'
        }
      }), res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(captured.payload.parent.database_id, process.env.NOTION_INQUIRIES_DB_ID);
      assert.strictEqual(captured.payload.properties.Name.title[0].text.content, 'Alex Example');
      assert.strictEqual(captured.payload.properties.Email.email, 'alex@example.com');
      assert.strictEqual(captured.payload.properties.Lane.select.name, 'Operations Audit');
      assert.strictEqual(captured.payload.properties.Organization.rich_text[0].text.content, 'North Shore Hardware');
      assert.strictEqual(captured.payload.properties.Topic.rich_text[0].text.content, 'Operational bottleneck / workflow');
      assert.strictEqual(captured.payload.properties.Details.rich_text[0].text.content, 'Too many manual handoffs.');
      assert.strictEqual(captured.payload.properties['Source Page'].rich_text[0].text.content, '/index.html');
      assert.strictEqual(captured.payload.properties.Status.select.name, 'New');
    });

    await test('Personal & Solo preserves separate lane, help_type, ai_preference, task_description', async () => {
      let captured;
      global.fetch = async (url, opts) => { captured = JSON.parse(opts.body); return { ok: true, status: 200 }; };
      const res = makeRes();
      await handler(makeReq({
        body: {
          form_lane: 'Personal & Solo',
          inquiry_lane: 'One-on-one personal or solo',
          name: 'Sam Example',
          email: 'sam@example.com',
          business_or_role: 'Independent designer',
          help_type: 'Individual AI education',
          ai_preference: 'Yes — show me practical AI',
          task_description: 'Weekly schedule reset',
          source_page: '/personal-solo'
        }
      }), res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(captured.properties.Lane.select.name, 'Personal & Solo');
      assert.ok(captured.properties.Topic.rich_text[0].text.content.includes('Individual AI education'));
      assert.strictEqual(captured.properties.Details.rich_text[0].text.content, 'Weekly schedule reset');
    });

    await test('Workshop Updates maps cleanly', async () => {
      let captured;
      global.fetch = async (url, opts) => { captured = JSON.parse(opts.body); return { ok: true, status: 200 }; };
      const res = makeRes();
      await handler(makeReq({
        body: {
          form_lane: 'Workshop Updates',
          _subject: 'Workshop #1 Updates',
          name: 'Taylor Example',
          email: 'taylor@example.com',
          business: 'Harbor Books',
          source_page: '/workshops'
        }
      }), res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(captured.properties.Lane.select.name, 'Workshop Updates');
      assert.strictEqual(captured.properties.Organization.rich_text[0].text.content, 'Harbor Books');
    });

    await test('Real Estate Workshop maps brokerage and agent count', async () => {
      let captured;
      global.fetch = async (url, opts) => { captured = JSON.parse(opts.body); return { ok: true, status: 200 }; };
      const res = makeRes();
      await handler(makeReq({
        body: {
          form_lane: 'Real Estate Workshop',
          name: 'Jordan Example',
          email: 'jordan@example.com',
          brokerage: 'Bayview Realty',
          agents: '12',
          note: 'Listing prep and follow-ups',
          source_page: '/real-estate-workshop'
        }
      }), res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(captured.properties.Lane.select.name, 'Real Estate Workshop');
      assert.strictEqual(captured.properties.Organization.rich_text[0].text.content, 'Bayview Realty');
      assert.strictEqual(captured.properties.Topic.rich_text[0].text.content, 'Agents: 12');
    });

    await test('Newsletter accepts email-only signup and uses email as title', async () => {
      let captured;
      global.fetch = async (url, opts) => { captured = JSON.parse(opts.body); return { ok: true, status: 200 }; };
      const res = makeRes();
      await handler(makeReq({
        body: {
          form_lane: 'Newsletter',
          _subject: 'Newsletter signup — harborlogic.cc',
          email: 'reader@example.com',
          source_page: '/blog/your-first-15-minutes-with-ai.html'
        }
      }), res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(captured.properties.Lane.select.name, 'Newsletter');
      assert.strictEqual(captured.properties.Name.title[0].text.content, 'reader@example.com');
    });

    console.log('--- no-JS fallback, error handling, status mode, rate limiting ---');

    await test('no-JS urlencoded POST returns HTML confirmation page', async () => {
      global.fetch = async () => ({ ok: true, status: 200 });
      const res = makeRes();
      await handler(makeReq({
        headers: {
          accept: 'text/html,application/xhtml+xml',
          'content-type': 'application/x-www-form-urlencoded',
          referer: 'https://www.harborlogic.cc/blog/index.html'
        },
        body: 'form_lane=Newsletter&email=nojs%40example.com'
      }), res);
      assert.strictEqual(res.statusCode, 200);
      assert.ok(res.headers['content-type'].includes('text/html'));
      assert.ok(res.body.includes('Return to Harbor Logic'));
    });

    await test('Notion 500 returns safe 502 JSON without leaking secrets', async () => {
      global.fetch = async () => ({ ok: false, status: 500, text: async () => 'secret-internal-detail' });
      const res = makeRes();
      await handler(makeReq({ body: { form_lane: 'Newsletter', email: 'err@example.com' } }), res);
      assert.strictEqual(res.statusCode, 502);
      assert.ok(!res.body.includes('ntn_synthetic_test_token'));
      assert.ok(!res.body.includes('secret-internal-detail'));
    });

    await test('missing env vars returns 503 safely', async () => {
      const saved = process.env.NOTION_API_KEY;
      delete process.env.NOTION_API_KEY;
      const res = makeRes();
      await handler(makeReq({ body: { form_lane: 'Newsletter', email: 'cfg@example.com' } }), res);
      process.env.NOTION_API_KEY = saved;
      assert.strictEqual(res.statusCode, 503);
    });

    await test('NOTION_STATUS_TYPE=status sends Notion status object', async () => {
      process.env.NOTION_STATUS_TYPE = 'status';
      let captured;
      global.fetch = async (url, opts) => { captured = JSON.parse(opts.body); return { ok: true, status: 200 }; };
      const res = makeRes();
      await handler(makeReq({ body: { form_lane: 'Newsletter', email: 'st@example.com' } }), res);
      delete process.env.NOTION_STATUS_TYPE;
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(captured.properties.Status.status.name, 'New');
    });

    await test('rate limiter blocks 6th request from same IP within window with 429', async () => {
      global.fetch = async () => ({ ok: true, status: 200 });
      for (let i = 0; i < 5; i++) {
        const res = makeRes();
        await handler(makeReq({ ip: '198.51.100.42', body: { form_lane: 'Newsletter', email: `u${i}@example.com` } }), res);
        assert.strictEqual(res.statusCode, 200);
      }
      const blocked = makeRes();
      await handler(makeReq({ ip: '198.51.100.42', body: { form_lane: 'Newsletter', email: 'u6@example.com' } }), blocked);
      assert.strictEqual(blocked.statusCode, 429);
    });
  } finally {
    global.fetch = origFetch;
    process.env = origEnv;
    console.error = origConsoleError;
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
