import assert from 'node:assert/strict';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { isBarcode, parseDate, phaseOf, readWebhook, ThailandPost, ThailandPostError } from '../src/index.ts';
import { createMock } from '../src/mock.ts';

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));
async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const fake = (listener: RequestListener) => listen(createServer(listener));
const code = (want: string) => (e: unknown) => e instanceof ThailandPostError && e.code === want;

/** Builds a valid barcode from eight digits. */
export function barcode(digits: string): string {
  for (let i = 0; i < 10; i++) if (isBarcode(`EB${digits}${i}TH`)) return `EB${digits}${i}TH`;
  throw new Error(digits);
}
const DELIVERED = barcode('00000004');

test('check digit', () => {
  for (const good of ['RC338848854TH', 'ED852942182TH', 'ET180232600TH', 'EF023395845TH']) assert.equal(isBarcode(good), true, good);
  for (const bad of ['RC338848855TH', 'RC383848854TH', 'rc338848854th', 'RC33884885TH', '', 'RC338848854TH\n']) assert.equal(isBarcode(bad), false, bad);
});

test('dates in Buddhist and Christian years', () => {
  assert.equal(parseDate('19/07/2562 18:12:26+07:00')?.toISOString(), '2019-07-19T11:12:26.000Z');
  assert.equal(parseDate('19/07/2019 18:12:26+07:00')?.toISOString(), '2019-07-19T11:12:26.000Z');
  assert.equal(parseDate('10/09/2562 10:17+07:00')?.toISOString(), '2019-09-10T03:17:00.000Z');
  assert.equal(parseDate('29/02/2567 00:30:00+07:00')?.toISOString(), '2024-02-28T17:30:00.000Z'); // a leap day only after subtracting 543
  assert.equal(parseDate('10/09/2562 10:17')?.toISOString(), '2019-09-10T03:17:00.000Z');
  for (const bad of [null, '', 'yesterday', '29/02/2566 10:00:00+07:00', '45/13/2562 10:00:00+07:00']) assert.equal(parseDate(bad), null);
});

test('phases', () => {
  assert.deepEqual(['103', '201', '301', '302', '401', '501', '999'].map(phaseOf), ['accepted', 'in_transit', 'out_for_delivery', 'out_for_delivery', 'failed_attempt', 'delivered', 'unknown']);
});

test('track', async () => {
  const post = new ThailandPost({ apiKey: 'key', baseUrl: await listen(createMock()) });
  const missing = barcode('00000000');
  const { items, quota } = await post.track([DELIVERED.toLowerCase(), missing, DELIVERED]);
  assert.deepEqual(items[DELIVERED]!.map((e) => e.phase), ['accepted', 'in_transit', 'out_for_delivery', 'delivered']);
  assert.equal(items[DELIVERED]![3]!.receiver, 'สมชาย/ผู้รับรับเอง');
  assert.deepEqual(items[missing], []);
  assert.deepEqual(quota, { used: 2, limit: 1500 });
  const { receipts } = await post.trackReceipts('361101377131');
  assert.equal(receipts['361101377131']!['EB000000045TH']!.length, 4);
});

test('wrong input never leaves the machine', async () => {
  const post = new ThailandPost({ apiKey: 'key', baseUrl: 'http://127.0.0.1:1' });
  await assert.rejects(post.track('ส่งด่วน'), code('invalid_input'));
  await assert.rejects(post.track([]), code('invalid_input'));
  await assert.rejects(post.trackReceipts(Array.from({ length: 11 }, (_, i) => `${i}`)), code('invalid_input'));
  await assert.rejects(post.track(DELIVERED), code('unreachable'));
});

test('errors', async () => {
  const url = await listen(createMock({ limit: 1 }));
  await assert.rejects(new ThailandPost({ apiKey: 'bad-key', baseUrl: url }).track(DELIVERED), code('unauthorized'));
  const post = new ThailandPost({ apiKey: 'key', baseUrl: url });
  await post.track(DELIVERED);
  await assert.rejects(post.track(DELIVERED), code('over_quota')); // answered with HTTP 200
});

test('logs in once, and again when the token is withdrawn', async () => {
  let logins = 0;
  let withdrawn = false;
  const url = await fake((req, res) => {
    if (req.url!.endsWith('/authenticate/token')) return void res.end(JSON.stringify({ token: `t${++logins}`, expire: '2999-01-01 00:00:00+07:00' }));
    if (withdrawn && req.headers.authorization === 'Token t1') return void res.writeHead(401).end('{}');
    res.end(JSON.stringify({ status: true, response: { items: [], track_count: {} } })); // PHP sends [] for an empty object
  });
  const post = new ThailandPost({ apiKey: 'key', baseUrl: url });
  await Promise.all([post.track(DELIVERED), post.track(DELIVERED), post.track(DELIVERED)]);
  assert.equal(logins, 1);
  withdrawn = true;
  assert.deepEqual((await post.track(DELIVERED)).items, { [DELIVERED]: [] });
  assert.equal(logins, 2);
});

test('answers that make no sense are errors, not missing parcels', async () => {
  let answer = '';
  const url = await fake((req, res) => void res.end(req.url!.endsWith('/authenticate/token') ? '{"token":"t","expire":"2999-01-01 00:00:00+07:00"}' : answer));
  const post = new ThailandPost({ apiKey: 'key', baseUrl: url });
  for (const [body, want] of [['{"status":true,"response":{}}', 'rejected'], ['{"status":true,"response":{"items":[1],"track_count":{}}}', 'rejected'], ['<html>maintenance', 'unreachable']] as const) {
    answer = body;
    await assert.rejects(post.track(DELIVERED), code(want), body);
  }
  assert.throws(() => new ThailandPost({ apiKey: 'secret\nkey' }), (e: Error) => !String(e).includes('secret'));
});

test('stays under the rate limit', async () => {
  const post = new ThailandPost({ apiKey: 'key', baseUrl: await listen(createMock()) });
  await Promise.all(Array.from({ length: 15 }, () => post.track(DELIVERED))); // with the login that is 16, and the mock blocks after 15 in 3 seconds
});

test('webhook from subscribe to event', async () => {
  let arrived!: (v: [string | undefined, string]) => void;
  const call = new Promise<[string | undefined, string]>((r) => (arrived = r));
  const webhook = await fake((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c)).on('end', () => (res.end(), arrived([req.headers.authorization, body])));
  });
  const post = new ThailandPost({ apiKey: 'key', baseUrl: await listen(createMock({ webhook, webhookKey: 'secret' })) });
  assert.deepEqual((await post.subscribe(DELIVERED)).accepted, [DELIVERED]);
  const [auth, body] = await call;
  const events = await readWebhook(auth, body, 'secret');
  assert.equal(events[0]!.phase, 'delivered');
  await assert.rejects(readWebhook(auth, body, 'other'), code('unauthorized'));
  await assert.rejects(readWebhook(undefined, body, 'secret'), code('unauthorized'));
  await assert.rejects(readWebhook(auth, body, ''), code('invalid_input')); // a forgotten setting must not let everyone in
  await assert.rejects(readWebhook(auth, '{}', 'secret'), code('invalid_input'));
});
