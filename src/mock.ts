#!/usr/bin/env node
// A stand-in for Thailand Post on your own machine. Any API key works, except "bad-key".
// The last digit before the check digit decides how far a parcel has come, see README.
import { createServer, type Server } from 'node:http';
import { argv, env } from 'node:process';
import { pathToFileURL } from 'node:url';

const STEPS = [
  ['103', 'รับฝาก', 'รับฝากสิ่งของ [ที่ทำการไปรษณีย์ สามเสนใน]', 'สามเสนใน', '10400'],
  ['201', 'อยู่ระหว่างการขนส่ง', 'สิ่งของส่งออกจาก [ที่ทำการไปรษณีย์ สามเสนใน] ไปยัง [ศูนย์ไปรษณีย์เชียงใหม่]', 'สามเสนใน', '10400'],
  ['301', 'อยู่ระหว่างการนำจ่าย', 'สิ่งของอยู่ระหว่างการนำจ่าย [ที่ทำการไปรษณีย์ เชียงใหม่]', 'เชียงใหม่', '50000'],
  ['501', 'นำจ่ายสำเร็จ', 'นำจ่ายสำเร็จ [ที่ทำการไปรษณีย์ เชียงใหม่] ', 'เชียงใหม่', '50000'],
] as const;
const FAILED = ['401', 'นำจ่ายไม่สำเร็จ', 'นำจ่ายไม่สำเร็จ [ที่ทำการไปรษณีย์ เชียงใหม่]', 'เชียงใหม่', '50000'] as const;

/** 0 = not found, 1 to 4 = that many steps, 5 = a failed attempt, the rest = delivered. */
function events(barcode: string, now = Date.now()) {
  const n = Number(barcode[9]);
  const steps = n === 5 ? [...STEPS.slice(0, 3), FAILED] : STEPS.slice(0, n > 5 ? 4 : n);
  return steps.map(([status, status_description, statusDetail, location, postcode], i) => {
    const delivered = status === '501';
    const status_date = thaiDate(now - (steps.length - i) * 9 * 3600_000);
    return {
      barcode, status, status_description, status_date, statusDetail, location, postcode,
      delivery_status: delivered ? 'S' : null,
      delivery_description: delivered ? 'ผู้รับได้รับสิ่งของเรียบร้อยแล้ว' : null,
      delivery_datetime: delivered ? status_date : null,
      receiver_name: delivered ? 'สมชาย/ผู้รับรับเอง' : null,
      signature: delivered ? 'https://example.com/signature.png' : null,
      delivery_officer_name: null, delivery_officer_tel: null, office_name: null, office_tel: null, call_center_tel: '1545',
    };
  });
}

function thaiDate(ms: number): string {
  const [date, time] = new Date(ms + 7 * 3600_000).toISOString().split('T') as [string, string];
  const [y, m, d] = date.split('-') as [string, string, string];
  return `${d}/${m}/${Number(y) + 543} ${time.slice(0, 8)}+07:00`;
}

export interface MockOptions {
  /** Where subscribe() sends its events, such as http://localhost:3000/webhook */
  webhook?: string | undefined;
  webhookKey?: string;
  limit?: number;
}

export function createMock({ webhook, webhookKey = 'dev-webhook-key', limit = 1500 }: MockOptions = {}): Server {
  let used = 0;
  let calls: number[] = [];
  return createServer((req, res) => {
    const reply = (status: number, body: object) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      const now = Date.now();
      calls = [...calls.filter((t) => now - t < 3000), now];
      if (calls.length > 15) return reply(200, { message: 'blocked, your request over quota!!', status: false });
      const path = (req.url ?? '').replace('/post/api/v1/', '');
      const auth = /^Token (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      if (req.method !== 'POST') return reply(405, { message: 'use POST' });
      if (path === 'authenticate/token') {
        if (!auth || auth === 'bad-key') return reply(401, { message: 'Invalid token', status: false });
        return reply(200, { expire: `${new Date(now + 30 * 86400_000 + 7 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')}+07:00`, token: 'mock-token' });
      }
      if (auth !== 'mock-token') return reply(401, { message: 'Unauthorized', status: false });
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw);
      } catch {
        return reply(400, { code: 0, message: 'the body is not JSON' });
      }
      if (!body || typeof body !== 'object') return reply(400, { code: 0, message: 'the body is not an object' });
      const list = (body.barcode ?? body.receiptNo) as unknown;
      if (!Array.isArray(list) || !list.length || !list.every((s) => typeof s === 'string')) return reply(400, { code: 0, message: 'barcode or receiptNo is missing' });
      const cost = list.length * (body.req_previous_status ? 2 : 1);
      if (used + cost > limit) return reply(200, { message: 'blocked, your request over quota!!', status: false });
      used += cost;
      const done = (response: object) => reply(200, { response: { ...response, track_count: { track_date: thaiDate(now).slice(0, 10), count_number: used, track_count_limit: limit } }, message: 'successful', status: true });
      if (path === 'track') return done({ items: Object.fromEntries(list.map((b) => [b, events(b)])) });
      if (path === 'receipt/track') return done({ receipts: Object.fromEntries(list.map((r) => [r, { EB000000045TH: events('EB000000045TH') }])) });
      if (path === 'hook') {
        done({ items: list.map((barcode) => ({ barcode, status: true })) });
        const items = list.flatMap((b) => events(b).slice(body.req_previous_status ? 0 : -1));
        if (webhook && items.length)
          fetch(webhook, {
            method: 'POST',
            headers: { Authorization: `Bearer ${webhookKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ items, track_datetime: thaiDate(now).replace(/:\d\d\+/, '+') }),
          }).catch((e) => console.error(`webhook ${webhook}: ${e.cause?.code ?? e.message}`));
        return;
      }
      reply(404, { message: 'not found' });
    });
  });
}

if (argv[1] && import.meta.url === pathToFileURL((await import('node:fs')).realpathSync(argv[1])).href) {
  const port = Number(env.PORT ?? 9500);
  createMock({ webhook: env.WEBHOOK, ...(env.WEBHOOK_KEY ? { webhookKey: env.WEBHOOK_KEY } : {}) }).listen(port, '127.0.0.1', () => {
    console.log(`Thailand Post (จำลอง) ที่ http://localhost:${port}`);
    if (env.WEBHOOK) console.log(`ส่ง webhook ไปที่ ${env.WEBHOOK}`);
  });
}
