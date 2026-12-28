'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const handler = require('../api/inquiry');
const { resetRateLimitForTests } = handler._internals;

function textOf(prop) {
  return (prop && prop.rich_text && prop.rich_text[0] && prop.rich_text[0].text && prop.rich_text[0].text.content) || '';
}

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

    console.log('--- all 5 live website lanes map every field cleanly to Notion ---');

    await test('Operations Audit maps all fields (Name, Email, Lane, Organization, Topic, Details, Source Page, Status)', async () => {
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
          need: 'Workflow or report',
          note: 'Too many manual handoffs.',
          source_page: '/index.html?utm=test'
        }
      }), res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(captured.payload.parent.database_id, process.env.NOTION_INQUIRIES_DB_ID);
      assert.strictEqual(captured.payload.properties.Name.title[0].text.content, 'Alex Example');
      assert.strictEqual(captured.payload.properties.Email.email, 'alex@example.com');
      assert.strictEqual(captured.payload.properties.Lane.select.name, 'Operations Audit');
      assert.strictEqual(textOf(captured.payload.properties.Organization), 'North Shore Hardware');
      assert.strictEqual(textOf(captured.payload.properties.Topic), 'Workflow or report');
      assert.strictEqual(textOf(captured.payload.properties.Details), 'Too many manual handoffs.');
      assert.strictEqual(textOf(captured.payload.properties['Source Page']), '/index.html');
      assert.strictEqual(captured.payload.properties.Status.select.name, 'New');
    });

    await test('Operations Audit falls back to _subject when optional need is blank', async () => {
      let captured;
      global.fetch = async (url, opts) => { captured = JSON.parse(opts.body); return { ok: true, status: 200 }; };
      const res = makeRes();
      await handler(makeReq({
        body: {
          form_lane: 'Operations Audit',
          _subject: 'Operations Audit request — harborlogic.cc',
          name: 'Alex Example',
          email: 'alex@example.com',
          business: 'North Shore Hardware',
          need: '',
          note: '',
          source_page: '/'
        }
      }), res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(textOf(captured.properties.Topic), 'Operations Audit request — harborlogic.cc');
      assert.strictEqual(textOf(captured.properties.Details), '');
    });

    await test('Personal & Solo maps all fields and writes labeled ai_preference into Details for every choice', async () => {
      for (const aiChoice of ['Keep it AI-free', "I'm interested in AI", 'Help me decide']) {
        resetRateLimitForTests();
        let captured;
        global.fetch = async (url, opts) => { captured = JSON.parse(opts.body); return { ok: true, status: 200 }; };
        const res = makeRes();
        await handler(makeReq({
          body: {
            form_lane: 'Personal & Solo',
            _subject: 'Harbor Logic | One-on-one inquiry - Personal systems',
            inquiry_lane: 'One-on-one personal or solo',
            name: 'Sam Example',
            email: 'sam@example.com',
            business_or_role: 'Independent designer',
            help_type: 'Personal systems',
            ai_preference: aiChoice,
            task_description: 'Weekly schedule reset',
            source_page: '/personal-solo'
          }
        }), res);
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(captured.properties.Name.title[0].text.content, 'Sam Example');
        assert.strictEqual(captured.properties.Email.email, 'sam@example.com');
        assert.strictEqual(captured.properties.Lane.select.name, 'Personal & Solo');
        assert.strictEqual(textOf(captured.properties.Organization), 'Independent designer');
        assert.strictEqual(textOf(captured.properties.Topic), 'Personal systems');
        assert.strictEqual(textOf(captured.properties.Details), `AI preference: ${aiChoice}\n\nWeekly schedule reset`);
        assert.strictEqual(textOf(captured.properties['Source Page']), '/personal-solo');
        assert.strictEqual(captured.properties.Status.select.name, 'New');
      }
    });

    await test('Personal & Solo omits AI preference label when ai_preference is blank (explicit AI help type)', async () => {
      let captured;
      global.fetch = async (url, opts) => { captured = JSON.parse(opts.body); return { ok: true, status: 200 }; };
      const res = makeRes();
      await handler(makeReq({
        body: {
          form_lane: 'Personal & Solo',
          _subject: 'Harbor Logic | One-on-one inquiry - Personal AI setup',
          inquiry_lane: 'One-on-one personal or solo',
          name: 'Sam Example',
          email: 'sam@example.com',
          business_or_role: 'Independent designer',
          help_type: 'Personal AI setup',
          task_description: 'Weekly schedule reset',
          source_page: '/personal-solo'
        }
      }), res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(textOf(captured.properties.Topic), 'Personal AI setup');
      assert.strictEqual(textOf(captured.properties.Details), 'Weekly schedule reset');
    });

    await test('Workshop Updates maps all fields (Name, Email, Lane, Organization, Topic, Details, Source Page, Status)', async () => {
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
      assert.strictEqual(captured.properties.Name.title[0].text.content, 'Taylor Example');
      assert.strictEqual(captured.properties.Email.email, 'taylor@example.com');
      assert.strictEqual(captured.properties.Lane.select.name, 'Workshop Updates');
      assert.strictEqual(textOf(captured.properties.Organization), 'Harbor Books');
      assert.strictEqual(textOf(captured.properties.Topic), 'Workshop #1 Updates');
      assert.strictEqual(textOf(captured.properties.Details), '');
      assert.strictEqual(textOf(captured.properties['Source Page']), '/workshops');
      assert.strictEqual(captured.properties.Status.select.name, 'New');
    });

    await test('Real Estate Workshop maps all fields (Name, Email, Lane, Organization, Topic, Details, Source Page, Status)', async () => {
      let captured;
      global.fetch = async (url, opts) => { captured = JSON.parse(opts.body); return { ok: true, status: 200 }; };
      const res = makeRes();
      await handler(makeReq({
        body: {
          form_lane: 'Real Estate Workshop',
          _subject: 'Real Estate Workshop inquiry — harborlogic.cc',
          name: 'Jordan Example',
          email: 'jordan@example.com',
          brokerage: 'Bayview Realty',
          agents: '12',
          note: 'Listing prep and follow-ups',
          source_page: '/real-estate-workshop'
        }
      }), res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(captured.properties.Name.title[0].text.content, 'Jordan Example');
      assert.strictEqual(captured.properties.Email.email, 'jordan@example.com');
      assert.strictEqual(captured.properties.Lane.select.name, 'Real Estate Workshop');
      assert.strictEqual(textOf(captured.properties.Organization), 'Bayview Realty');
      assert.strictEqual(textOf(captured.properties.Topic), 'Agents: 12');
      assert.strictEqual(textOf(captured.properties.Details), 'Listing prep and follow-ups');
      assert.strictEqual(textOf(captured.properties['Source Page']), '/real-estate-workshop');
      assert.strictEqual(captured.properties.Status.select.name, 'New');
    });

    await test('Real Estate Workshop falls back to _subject when optional agents is blank', async () => {
      let captured;
      global.fetch = async (url, opts) => { captured = JSON.parse(opts.body); return { ok: true, status: 200 }; };
      const res = makeRes();
      await handler(makeReq({
        body: {
          form_lane: 'Real Estate Workshop',
          _subject: 'Real Estate Workshop inquiry — harborlogic.cc',
          name: 'Jordan Example',
          email: 'jordan@example.com',
          brokerage: 'Bayview Realty',
          agents: '',
          note: '',
          source_page: '/real-estate-workshop'
        }
      }), res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(textOf(captured.properties.Topic), 'Real Estate Workshop inquiry — harborlogic.cc');
      assert.strictEqual(textOf(captured.properties.Details), '');
    });

    await test('Newsletter maps all fields (email-only signup uses email as Name)', async () => {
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
      assert.strictEqual(captured.properties.Name.title[0].text.content, 'reader@example.com');
      assert.strictEqual(captured.properties.Email.email, 'reader@example.com');
      assert.strictEqual(captured.properties.Lane.select.name, 'Newsletter');
      assert.strictEqual(textOf(captured.properties.Organization), '');
      assert.strictEqual(textOf(captured.properties.Topic), 'Newsletter signup — harborlogic.cc');
      assert.strictEqual(textOf(captured.properties.Details), '');
      assert.strictEqual(textOf(captured.properties['Source Page']), '/blog/your-first-15-minutes-with-ai.html');
      assert.strictEqual(captured.properties.Status.select.name, 'New');
    });

    await test('HTML audit: every field across all 5 live forms is handled by api/inquiry.js', async () => {
      const repoRoot = path.resolve(__dirname, '..');
      const handledFields = new Set([
        'form_lane', '_subject', 'inquiry_lane', '_gotcha',
        'name', 'email', 'business', 'business_or_role', 'brokerage',
        'need', 'help_type', 'ai_preference', 'agents',
        'note', 'task_description'
      ]);
      const formFiles = [
        'index.html',
        'personal-solo.html',
        'workshops.html',
        'real-estate-workshop.html',
        'blog/index.html',
        'blog/_template.html'
      ];
      for (const rel of formFiles) {
        const html = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
        const forms = html.match(/<form[\s\S]*?<\/form>/gi) || [];
        assert.ok(forms.length > 0, `Expected at least one form in ${rel}`);
        for (const formHtml of forms) {
          for (const m of formHtml.matchAll(/\bname="([^"]+)"/g)) {
            assert.ok(handledFields.has(m[1]), `Unhandled form field "${m[1]}" in ${rel}`);
          }
        }
      }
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
