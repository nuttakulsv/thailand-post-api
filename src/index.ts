export type Phase = 'accepted' | 'in_transit' | 'out_for_delivery' | 'failed_attempt' | 'delivered' | 'unknown';
export type Language = 'TH' | 'EN' | 'CN';

export interface TrackEvent {
  barcode: string;
  /** Thailand Post's own code, such as "501". */
  code: string;
  /** What the code means for your program. */
  phase: Phase;
  description: string;
  detail: string;
  at: Date | null;
  location: string;
  postcode: string;
  /** Only on the delivery event. */
  receiver: string | null;
  /** Link to the picture of the signature. */
  signature: string | null;
  officer: { name: string | null; tel: string | null };
  office: { name: string | null; tel: string | null };
}

export interface Quota {
  used: number;
  limit: number;
}

export interface TrackResult {
  /** Oldest event first. An empty list means Thailand Post knows nothing about the barcode yet. */
  items: Record<string, TrackEvent[]>;
  quota: Quota;
}

export interface Options {
  /** The key from track.thailandpost.co.th/dashboard. It stays on your server. */
  apiKey: string;
  /** Change to http://localhost:9500 for the mock. */
  baseUrl?: string;
  webhookUrl?: string;
  timeoutMs?: number;
}

export type ErrorCode = 'invalid_input' | 'unauthorized' | 'over_quota' | 'rejected' | 'unreachable';

export class ThailandPostError extends Error {
  code: ErrorCode;
  constructor(code: ErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ThailandPostError';
    this.code = code;
  }
}

const MAX_BARCODES = 1000;
const MAX_RECEIPTS = 10;
// Thailand Post blocks a caller for 30 seconds after 15 calls in 3 seconds. Less than half of that,
// because a delayed batch can arrive together with the next one.
const CALLS = 7;
const WINDOW_MS = 3000;

/** Checks the format and the check digit of a barcode such as RC338848854TH. Good for catching typos in a form. */
export function isBarcode(value: string): boolean {
  if (!/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(value)) return false;
  const sum = [8, 6, 4, 2, 3, 5, 9, 7].reduce((total, weight, i) => total + weight * Number(value[i + 2]), 0);
  const digit = 11 - (sum % 11);
  return Number(value[10]) === (digit === 10 ? 0 : digit === 11 ? 5 : digit);
}

export function phaseOf(code: string): Phase {
  if (code === '501') return 'delivered';
  if (code === '401') return 'failed_attempt';
  if (code.startsWith('3')) return 'out_for_delivery';
  if (code.startsWith('2')) return 'in_transit';
  if (code.startsWith('1')) return 'accepted';
  return 'unknown';
}

/** Reads "19/07/2562 18:12:26+07:00". The year may be Buddhist or not, and seconds may be missing. */
export function parseDate(value: unknown): Date | null {
  const m = typeof value === 'string' && /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{2}:\d{2}(?::\d{2})?)([+-]\d{2}:\d{2})?$/.exec(value.trim());
  if (!m) return null;
  const year = Number(m[3]) > 2400 ? Number(m[3]) - 543 : Number(m[3]);
  const day = `${year}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
  const date = new Date(`${day}T${m[4]}${m[5] ?? '+07:00'}`);
  // JavaScript turns 29 February of an ordinary year into 1 March.
  const real = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || real.toISOString().slice(0, 10) !== day ? null : date;
}

export class ThailandPost {
  #key: string;
  #track: Endpoint;
  #hook: Endpoint;
  #calls: number[] = [];
  #timeout: number;

  constructor(options: Options) {
    // Checked here, because fetch() would repeat a malformed key in its error message.
    if (!/^[\x21-\x7e]+$/.test(options.apiKey ?? '')) throw new ThailandPostError('invalid_input', 'apiKey is missing, or has spaces or line breaks in it');
    this.#key = options.apiKey;
    this.#timeout = options.timeoutMs ?? 30_000;
    const base = options.baseUrl;
    this.#track = { url: `${trim(base ?? 'https://trackapi.thailandpost.co.th')}/post/api/v1` };
    this.#hook = { url: `${trim(options.webhookUrl ?? base ?? 'https://trackwebhook.thailandpost.co.th')}/post/api/v1` };
  }

  /** Every event of up to 1,000 barcodes. Each barcode uses one of the day's quota. */
  async track(barcodes: string | string[], language: Language = 'TH'): Promise<TrackResult> {
    const barcode = checkBarcodes(barcodes);
    const res = await this.#send(this.#track, 'track', { status: 'all', language, barcode });
    const items = mapOf(res.items);
    return { items: Object.fromEntries(barcode.map((b) => [b, toEvents(items[b])])), quota: toQuota(res) };
  }

  /** Every parcel on up to 10 receipts, by receipt number and then by barcode. */
  async trackReceipts(receipts: string | string[], language: Language = 'TH'): Promise<{ receipts: Record<string, Record<string, TrackEvent[]>>; quota: Quota }> {
    const receiptNo = unique(receipts);
    if (!receiptNo.length || receiptNo.length > MAX_RECEIPTS) throw new ThailandPostError('invalid_input', `send 1 to ${MAX_RECEIPTS} receipt numbers`);
    const res = await this.#send(this.#track, 'receipt/track', { status: 'all', language, receiptNo });
    const found = mapOf(res.receipts);
    return {
      receipts: Object.fromEntries(receiptNo.map((r) => [r, Object.fromEntries(Object.entries(mapOf(found[r] ?? {})).map(([b, events]) => [b, toEvents(events)]))])),
      quota: toQuota(res),
    };
  }

  /**
   * Asks Thailand Post to call your webhook when these parcels move.
   * With previous, it also sends what has already happened, and that costs twice the quota.
   */
  async subscribe(barcodes: string | string[], { language = 'TH', previous = false }: { language?: Language; previous?: boolean } = {}): Promise<{ accepted: string[]; refused: string[]; quota: Quota }> {
    const barcode = checkBarcodes(barcodes);
    const res = await this.#send(this.#hook, 'hook', { status: 'all', language, barcode, req_previous_status: previous });
    const ok = new Set((Array.isArray(res.items) ? res.items : []).filter((i) => object(i).status === true).map((i) => String(object(i).barcode)));
    return { accepted: barcode.filter((b) => ok.has(b)), refused: barcode.filter((b) => !ok.has(b)), quota: toQuota(res) };
  }

  async #send(at: Endpoint, path: string, body: object): Promise<Record<string, unknown>> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.#login(at);
      const res = await this.#post(`${at.url}/${path}`, token, body);
      // The token can be withdrawn before it expires, so get a new one, once.
      if (res.status === 401 || res.status === 403) {
        if (at.login === token) at.login = undefined;
        if (attempt === 0) continue;
      }
      const answer = await read(res);
      if (answer.status !== true) throw new ThailandPostError('rejected', String(answer.message ?? 'Thailand Post refused the request'));
      const response = object(answer.response);
      // Without this, a change on their side would look like parcels that do not exist.
      if (!response.track_count) throw unexpected();
      return response;
    }
  }

  #login(at: Endpoint): Promise<Login> {
    const fresh = () =>
      (async () => {
        const answer = await read(await this.#post(`${at.url}/authenticate/token`, { token: this.#key, expires: 0 }));
        if (typeof answer.token !== 'string' || !answer.token) throw new ThailandPostError('unauthorized', String(answer.message ?? 'no token in the answer'));
        const expires = Date.parse(String(answer.expire).replace(' ', 'T'));
        return { token: answer.token, expires: Number.isNaN(expires) ? Date.now() + 3600_000 : expires };
      })();
    // Calls that arrive together share one login.
    if (at.login && at.login.expires - 60_000 > Date.now()) return Promise.resolve(at.login);
    return (at.pending ??= fresh()
      .then((login) => (at.login = login))
      .finally(() => (at.pending = undefined)));
  }

  async #post(url: string, login: Login, body?: object): Promise<Response> {
    await this.#pace();
    try {
      return await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Token ${login.token}`, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(this.#timeout),
        redirect: 'error',
      });
    } catch (cause) {
      throw new ThailandPostError('unreachable', 'could not reach Thailand Post', { cause });
    }
  }

  async #pace(): Promise<void> {
    for (;;) {
      const now = Date.now();
      this.#calls = this.#calls.filter((t) => now - t < WINDOW_MS);
      if (this.#calls.length < CALLS) break;
      await new Promise((r) => setTimeout(r, WINDOW_MS - (now - this.#calls[0]!) + 5));
    }
    this.#calls.push(Date.now());
  }
}

/**
 * Checks a call from Thailand Post and returns the events in it.
 * webhookKey is the one you typed in when you registered the webhook URL.
 */
export async function readWebhook(authorization: string | null | undefined, body: string, webhookKey: string): Promise<TrackEvent[]> {
  if (!webhookKey) throw new ThailandPostError('invalid_input', 'webhookKey is missing');
  if (!(await same(authorization ?? '', `Bearer ${webhookKey}`))) throw new ThailandPostError('unauthorized', 'the webhook key is wrong');
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch (cause) {
    throw new ThailandPostError('invalid_input', 'the webhook body is not JSON', { cause });
  }
  const items = object(data).items;
  if (!Array.isArray(items)) throw new ThailandPostError('invalid_input', 'the webhook body has no items');
  return items.map(toEvent);
}

interface Login {
  token: string;
  expires: number;
}
interface Endpoint {
  url: string;
  login?: Login | undefined;
  pending?: Promise<Login> | undefined;
}

const trim = (url: string) => url.replace(/\/+$/, '');
const object = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const unexpected = () => new ThailandPostError('rejected', 'Thailand Post sent an answer this library does not understand');
/** An object by barcode. PHP sends [] when it is empty. */
const mapOf = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || (Array.isArray(v) && v.length)) throw unexpected();
  return v as Record<string, unknown>;
};
const text = (v: unknown) => (v == null || v === '' ? null : String(v));
const unique = (v: string | string[]) => [...new Set((Array.isArray(v) ? v : [v]).map((s) => s.trim().toUpperCase()).filter(Boolean))];

function checkBarcodes(value: string | string[]): string[] {
  const barcodes = unique(value);
  // The check digit is left to isBarcode(), so that an unusual but real barcode can still be asked for.
  const wrong = barcodes.filter((b) => !/^[A-Z0-9]{8,35}$/.test(b));
  if (wrong.length) throw new ThailandPostError('invalid_input', `not a valid barcode: ${wrong.slice(0, 5).join(', ')}`);
  if (!barcodes.length || barcodes.length > MAX_BARCODES) throw new ThailandPostError('invalid_input', `send 1 to ${MAX_BARCODES} barcodes`);
  return barcodes;
}

async function read(res: Response): Promise<Record<string, unknown>> {
  const raw = await res.text().catch((cause) => {
    throw new ThailandPostError('unreachable', 'the connection to Thailand Post broke off', { cause });
  });
  let answer: Record<string, unknown> = {};
  try {
    answer = object(JSON.parse(raw));
  } catch {
    if (res.ok) throw new ThailandPostError('unreachable', 'Thailand Post sent a page instead of data, it may be down for maintenance');
  }
  const message = String(answer.message ?? `HTTP ${res.status}`);
  // Going over the limit is answered with either 429 or 200.
  if (res.status === 429 || /over quota/i.test(message)) throw new ThailandPostError('over_quota', message);
  if (res.status === 401 || res.status === 403) throw new ThailandPostError('unauthorized', message);
  if (!res.ok) throw new ThailandPostError(res.status >= 500 ? 'unreachable' : 'rejected', message);
  return answer;
}

function toQuota(res: Record<string, unknown>): Quota {
  const q = object(res.track_count);
  return { used: Number(q.count_number ?? 0), limit: Number(q.track_count_limit ?? 0) };
}

function toEvents(value: unknown): TrackEvent[] {
  const events = (Array.isArray(value) ? value : []).map(toEvent);
  return events.sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0));
}

function toEvent(value: unknown): TrackEvent {
  const e = object(value);
  const code = String(e.status ?? '');
  return {
    barcode: String(e.barcode ?? ''),
    code,
    phase: phaseOf(code),
    description: text(e.status_description) ?? '',
    detail: (text(e.statusDetail) ?? '').trim(),
    at: parseDate(e.status_date),
    location: text(e.location) ?? '',
    postcode: text(e.postcode) ?? '',
    receiver: text(e.receiver_name),
    signature: text(e.signature),
    officer: { name: text(e.delivery_officer_name), tel: text(e.delivery_officer_tel) },
    office: { name: text(e.office_name), tel: text(e.office_tel) },
  };
}

/** Compares without telling, through timing, how much of the key was right. */
async function same(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map(async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))));
  return x!.reduce((diff, byte, i) => diff | (byte ^ y![i]!), 0) === 0;
}
