import { createHmac } from 'node:crypto';
import {
  AuthenticationError,
  createRelayo,
  ProviderUnavailableError,
  RateLimitError,
  RejectedError,
  ValidationError,
  type RelayoEvent,
} from '@alimzen/relayo';
import { describe, expect, it, vi } from 'vitest';
import { plivo, toEvents, verifyPlivoSignature } from '../src/index.js';

const CALLBACK = 'https://app.example.com/webhooks/relayo/plivo';
const TOKEN = 'auth-token';
const UUID = 'db3ce55a-7f1d-11e1-8ea7-1231380bc196';

type Payload = Record<string, string>;
const fakeFetch = (handler: (payload: Payload) => Response) =>
  vi.fn(async (_url: string | URL | Request, init?: RequestInit) => handler(JSON.parse(init!.body as string) as Payload));

// The documented response of the Send a Message call.
const queued = (uuid = UUID) => Response.json({ message: 'message(s) queued', message_uuid: [uuid], api_id: 'db342550-7f1d-11e1-8ea7-1231380bc196' }, { status: 202 });
const failure = (status: number, error: string) => Response.json({ api_id: '97ceeb52-58b6-11e1-86da-77300b68f8bb', error }, { status });

const driver = (fetch: typeof globalThis.fetch, extra = {}) =>
  plivo({ authId: 'MAXXXXXXXXXXXXXXXXXX', authToken: TOKEN, from: '+14155550123', callbackUrl: CALLBACK, fetch, ...extra });

const sign = (data: string) => createHmac('sha256', TOKEN).update(data).digest('base64');
const NONCE = '05429567804466091622';

/** A delivery report as Plivo posts it (the fields of the documented status callback). */
const report = (status: string, errorCode = '000'): Record<string, string> => ({
  From: '+14155550123',
  To: '+34600111222',
  MessageUUID: UUID,
  Status: status,
  Units: '1',
  TotalRate: '0.00350',
  TotalAmount: '0.00350',
  ErrorCode: errorCode,
  MCC: '214',
  MNC: '07',
});
const form = (params: Record<string, string>) => new URLSearchParams(params).toString();
const REPORT_URL = `${CALLBACK}?relayo_message_id=msg_1`;

/** A V2-signed callback: HMAC over the URL without query + nonce. */
function v2Request(params: Record<string, string>, url = REPORT_URL) {
  const base = url.split('?')[0]!;
  return { headers: { 'x-plivo-signature-v2': sign(base + NONCE), 'x-plivo-signature-v2-nonce': NONCE }, body: form(params), rawBody: form(params), url };
}

describe('plivo driver: sending', () => {
  it('posts JSON to /Message/ with Basic auth, one request per recipient, and Relayo\'s id in the callback url', async () => {
    const fetch = fakeFetch(() => queued());
    const relayo = createRelayo({ sms: driver(fetch), generateId: () => 'msg_1' });

    const result = await relayo.sms.send({ to: [{ address: '+34600111222' }, { address: '+34600333444' }], body: 'Tu código: 1234' });

    expect(result).toMatchObject({ messageId: 'msg_1', providerMessageId: UUID, provider: 'plivo', status: 'queued' });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]![0]).toBe('https://api.plivo.com/v1/Account/MAXXXXXXXXXXXXXXXXXX/Message/');
    const init = fetch.mock.calls[0]![1]!;
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      Authorization: `Basic ${Buffer.from(`MAXXXXXXXXXXXXXXXXXX:${TOKEN}`).toString('base64')}`,
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(init.body as string)).toEqual({
      src: '+14155550123',
      dst: '+34600111222',
      text: 'Tu código: 1234',
      type: 'sms',
      url: `${CALLBACK}?relayo_message_id=msg_1`,
      method: 'POST',
    });
    expect((JSON.parse(fetch.mock.calls[1]![1]!.body as string) as Payload).dst).toBe('+34600333444');
  });

  it('uses the message sender over the default, honours baseUrl, and omits url without callbackUrl', async () => {
    const fetch = fakeFetch(() => queued());
    const sms = plivo({ authId: 'A', authToken: TOKEN, baseUrl: 'https://plivo.test/v1/Account/A/', fetch });
    await sms.send({ to: { address: '+34600111222' }, body: 'hi', from: 'MyShop' }, { messageId: 'm' });
    expect(fetch.mock.calls[0]![0]).toBe('https://plivo.test/v1/Account/A/Message/');
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toEqual({ src: 'MyShop', dst: '+34600111222', text: 'hi', type: 'sms' });
  });

  it('validates its configuration and the message before calling Plivo', async () => {
    expect(() => plivo({ authId: '', authToken: 'x' })).toThrow(ValidationError);
    const fetch = fakeFetch(() => queued());
    const noFrom = plivo({ authId: 'A', authToken: TOKEN, fetch });
    await expect(noFrom.send({ to: { address: '+1' }, body: 'x' }, { messageId: 'm' })).rejects.toBeInstanceOf(ValidationError);
    await expect(driver(fetch).send({ to: { address: '+1' }, body: 'x', sendAt: new Date(Date.now() + 3_600_000) }, { messageId: 'm' })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(driver(fetch).send({ to: { address: '+1' } }, { messageId: 'm' })).rejects.toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
    expect(driver(fetch).capabilities).toMatchObject({ scheduling: false, batch: false, webhooks: true });
  });

  it('maps HTTP errors to Relayo errors with the right retryable flag', async () => {
    const fails = (status: number, error: string) =>
      driver(fakeFetch(() => failure(status, error)))
        .send({ to: { address: '+34600111222' }, body: 'hola' }, { messageId: 'm' })
        .catch((e: unknown) => e);

    const auth = await fails(401, 'authentication failed');
    expect(auth).toBeInstanceOf(AuthenticationError);
    expect((auth as AuthenticationError).retryable).toBe(false);
    const limited = await fails(429, 'rate limit exceeded');
    expect(limited).toBeInstanceOf(RateLimitError);
    expect((limited as RateLimitError).retryable).toBe(true);
    const down = await fails(500, 'server error');
    expect(down).toBeInstanceOf(ProviderUnavailableError);
    expect((down as ProviderUnavailableError).retryable).toBe(true);
    expect(await fails(400, 'dst parameter is missing')).toBeInstanceOf(ValidationError);
    expect(await fails(400, 'insufficient credit')).toBeInstanceOf(ProviderUnavailableError);
    expect(await fails(400, 'invalid destination number')).toBeInstanceOf(RejectedError);
    expect(((await fails(401, 'authentication failed')) as AuthenticationError).message).toContain('Plivo 401');

    const network = await driver(vi.fn(async () => Promise.reject(new TypeError('fetch failed'))) as unknown as typeof fetch)
      .send({ to: { address: '+34600111222' }, body: 'hola' }, { messageId: 'm' })
      .catch((e: unknown) => e);
    expect(network).toBeInstanceOf(ProviderUnavailableError);
  });

  it('skips a rejected recipient among several and reports it; fails if all are rejected', async () => {
    const fetch = fakeFetch((p) => (p.dst === '+34600333444' ? failure(400, 'invalid destination number') : queued()));
    const result = await driver(fetch).send({ to: [{ address: '+34600111222' }, { address: '+34600333444' }], body: 'hola' }, { messageId: 'm' });
    expect(result.rejectedRecipients).toEqual(['+34600333444']);

    const all = driver(fakeFetch(() => failure(400, 'invalid destination number')));
    await expect(all.send({ to: [{ address: '+1' }, { address: '+2' }], body: 'hola' }, { messageId: 'm' })).rejects.toBeInstanceOf(RejectedError);
  });

  it('treats a 2xx without message_uuid as unavailable', async () => {
    const sms = driver(fakeFetch(() => Response.json({ api_id: 'x' })));
    await expect(sms.send({ to: { address: '+1' }, body: 'hola' }, { messageId: 'm' })).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});

describe('plivo driver: signatures', () => {
  const sms = driver(fakeFetch(() => queued()));

  it('accepts a valid V2 signature (URL without query + nonce), also from the Ma header, several signatures included', async () => {
    const req = v2Request(report('delivered'));
    expect(await sms.verifyWebhook!(req)).toBe(true);
    const ma = { ...req, headers: { 'x-plivo-signature-ma-v2': sign(CALLBACK + NONCE), 'x-plivo-signature-v2-nonce': NONCE } };
    expect(await sms.verifyWebhook!(ma)).toBe(true);
    const several = { ...req, headers: { ...req.headers, 'x-plivo-signature-v2': `${sign('other')},${sign(CALLBACK + NONCE)}` } };
    expect(await sms.verifyWebhook!(several)).toBe(true);
    // header names in any case
    expect(await sms.verifyWebhook!({ ...req, headers: { 'X-Plivo-Signature-V2': sign(CALLBACK + NONCE), 'X-Plivo-Signature-V2-Nonce': NONCE } })).toBe(true);
  });

  it('rejects tampered signatures, nonces, tokens, wrong urls and unsigned requests', async () => {
    const req = v2Request(report('delivered'));
    expect(await sms.verifyWebhook!({ ...req, headers: { ...req.headers, 'x-plivo-signature-v2': sign('tampered') } })).toBe(false);
    expect(await sms.verifyWebhook!({ ...req, headers: { ...req.headers, 'x-plivo-signature-v2-nonce': '999' } })).toBe(false);
    expect(await sms.verifyWebhook!({ ...req, url: 'https://evil.example.com/webhooks/relayo/plivo?relayo_message_id=msg_1' })).toBe(false);
    expect(await sms.verifyWebhook!({ ...req, url: `${CALLBACK}/other?relayo_message_id=msg_1` })).toBe(false);
    expect(await sms.verifyWebhook!({ headers: {}, body: form(report('delivered')), url: REPORT_URL })).toBe(false);
    expect(await sms.verifyWebhook!({ ...req, headers: { 'x-plivo-signature-v2': req.headers['x-plivo-signature-v2'] } })).toBe(false); // no nonce
    const wrongToken = driver(fakeFetch(() => queued()), { authToken: 'another' });
    expect(await wrongToken.verifyWebhook!(req)).toBe(false);
    expect(verifyPlivoSignature(req, REPORT_URL, TOKEN)).toBe(true);
  });

  it('resolves relative urls against callbackUrl, needs some url, and supports a webhook token override and opting out', async () => {
    const relative = v2Request(report('delivered'));
    expect(await sms.verifyWebhook!({ ...relative, url: '/webhooks/relayo/plivo?relayo_message_id=msg_1' })).toBe(true);
    expect(() => sms.verifyWebhook!({ headers: {}, body: '' })).toThrow(ValidationError);
    const main = driver(fakeFetch(() => queued()), { authToken: 'sub-token', webhook: { authToken: TOKEN } });
    expect(await main.verifyWebhook!(relative)).toBe(true);
    const open = driver(fakeFetch(() => queued()), { webhook: { verifySignature: false } });
    expect(await open.verifyWebhook!({ headers: {}, body: '' })).toBe(true);
  });

  it('verifies the V3 scheme (query + sorted POST params + nonce) when V3 headers come', async () => {
    const params = report('delivered');
    const sorted = Object.keys(params).sort().map((k) => k + params[k]).join('');
    const v3 = (data: string) => ({ 'x-plivo-signature-v3': sign(data), 'x-plivo-signature-v3-nonce': NONCE });
    const good = { headers: v3(`${REPORT_URL}.${sorted}.${NONCE}`), body: form(params), url: REPORT_URL };
    expect(await sms.verifyWebhook!(good)).toBe(true);
    expect(await sms.verifyWebhook!({ ...good, body: form({ ...params, Status: 'failed' }) })).toBe(false);
    expect(await sms.verifyWebhook!({ ...good, url: `${CALLBACK}?relayo_message_id=msg_2` })).toBe(false);
    // POST without a query: the base ends with "?" (as Plivo's SDKs build it)
    const noQuery = { headers: v3(`${CALLBACK}?${sorted}.${NONCE}`), body: form(params), url: CALLBACK };
    expect(await sms.verifyWebhook!(noQuery)).toBe(true);
    // GET: the query carries the parameters
    const getUrl = `${CALLBACK}?${form({ ...params, relayo_message_id: 'msg_1' })}`;
    const query = [...new URL(getUrl).searchParams.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
    const get = { headers: v3(`${CALLBACK}?${query}.${NONCE}`), body: undefined, url: getUrl };
    expect(await sms.verifyWebhook!(get)).toBe(true);
  });
});

describe('plivo driver: events', () => {
  it('maps the documented statuses, with the id from the callback url and a stable id', () => {
    const [sent] = toEvents(report('sent'), 'msg_1', 'plivo');
    expect(sent).toMatchObject({ type: 'accepted', id: `${UUID}:sent`, messageId: 'msg_1', providerMessageId: UUID, recipient: '+34600111222', channel: 'sms', provider: 'plivo' });
    expect(sent!.raw).toEqual(report('sent'));
    expect(toEvents(report('delivered'), 'msg_1', 'plivo')[0]).toMatchObject({ type: 'delivered', id: `${UUID}:delivered` });
    expect(toEvents(report('read'), 'msg_1', 'plivo')[0]).toMatchObject({ type: 'opened' });
    expect(toEvents(report('queued'), 'msg_1', 'plivo')).toEqual([]);
    expect(toEvents(report('whatever'), 'msg_1', 'plivo')).toEqual([]);
  });

  it('maps ErrorCode like the other SMS drivers do', () => {
    const one = (status: string, code: string) => toEvents(report(status, code), 'm', 'plivo')[0];
    expect(one('undelivered', '070')).toMatchObject({ type: 'bounced', bounceType: 'hard', reason: 'user_unknown' });
    expect(one('undelivered', '50')).toMatchObject({ type: 'bounced', bounceType: 'hard', reason: 'user_unknown' });
    expect(one('undelivered', '080')).toMatchObject({ type: 'bounced', bounceType: 'soft', reason: 'temporary_failure' });
    expect(one('undelivered', '20')).toMatchObject({ type: 'bounced', bounceType: 'soft', reason: 'temporary_failure' });
    expect(one('undelivered', '420')).toMatchObject({ type: 'bounced', bounceType: 'soft', reason: 'temporary_failure' });
    expect(one('undelivered', '30')).toMatchObject({ type: 'bounced', bounceType: 'block', reason: 'content_rejected', diagnostic: 'Plivo error 30' });
    expect(one('failed', '100')).toMatchObject({ type: 'bounced', bounceType: 'block', reason: 'policy_block' });
    expect(one('failed', '451')).toMatchObject({ type: 'bounced', bounceType: 'block', reason: 'rate_limited' });
    expect(one('failed', '200')).toMatchObject({ type: 'rejected', reason: 'suppressed' });
    expect(one('failed', '150')).toMatchObject({ type: 'rejected', reason: 'suppressed' });
    expect(one('failed', '900')).toMatchObject({ type: 'failed' });
    expect(one('failed', '300')).toMatchObject({ type: 'failed' });
    expect(one('failed', '40')).toMatchObject({ type: 'failed' });
    // unknown or missing codes: undelivered is a soft bounce, failed stays failed
    expect(one('undelivered', '9999')).toMatchObject({ type: 'bounced', bounceType: 'soft', reason: 'unknown' });
    expect(one('undelivered', '000')).toMatchObject({ type: 'bounced', bounceType: 'soft', reason: 'unknown' });
    expect(one('failed', '000')).toMatchObject({ type: 'failed' });
  });
});

describe('plivo driver with createRelayo', () => {
  it('sends, then a signed delivery report comes back as an event for the same message id', async () => {
    const fetch = fakeFetch(() => queued());
    const relayo = createRelayo({ sms: driver(fetch), generateId: () => 'msg_1' });
    const seen: RelayoEvent[] = [];
    relayo.on('delivered', (event) => void seen.push(event));

    const sent = await relayo.sms.send({ to: { address: '+34600111222' }, body: 'Your code is 482913', metadata: { userId: '42' } });
    const url = (JSON.parse(fetch.mock.calls[0]![1]!.body as string) as Payload).url!;
    expect(url).toBe(`${CALLBACK}?relayo_message_id=${sent.messageId}`);

    // Plivo posts the report to that url, signed.
    await relayo.handleWebhook('sms', { ...v2Request(report('delivered'), url), provider: 'plivo' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: 'delivered', messageId: 'msg_1', providerMessageId: UUID, provider: 'plivo' });
  });

  it('refuses a report with a bad signature', async () => {
    const relayo = createRelayo({ sms: driver(fakeFetch(() => queued())), generateId: () => 'msg_1' });
    const bad = { ...v2Request(report('delivered')), headers: { 'x-plivo-signature-v2': 'nope', 'x-plivo-signature-v2-nonce': NONCE } };
    await expect(relayo.handleWebhook('sms', bad)).rejects.toThrow();
  });

  it('reads reports posted as JSON or sent in the query (GET)', async () => {
    const sms = driver(fakeFetch(() => queued()));
    const json = JSON.stringify(report('failed', '200'));
    expect((await sms.parseWebhook!({ headers: {}, body: JSON.parse(json), rawBody: json, url: REPORT_URL }))[0]).toMatchObject({ type: 'rejected', messageId: 'msg_1' });
    const get = `${CALLBACK}?${form({ ...report('delivered'), relayo_message_id: 'msg_9' })}`;
    expect((await sms.parseWebhook!({ headers: {}, body: undefined, url: get }))[0]).toMatchObject({ type: 'delivered', messageId: 'msg_9' });
  });
});
