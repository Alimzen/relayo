import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import {
  AuthenticationError,
  createRelayo,
  ProviderUnavailableError,
  RateLimitError,
  RejectedError,
  ValidationError,
  type BounceEvent,
  type RejectEvent,
} from '@alimzen/relayo';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MESSAGE_ID_PARAM, METADATA_TAG, MESSAGE_ID_TAG, telnyx, toEvents, verifyTelnyxSignature, type TelnyxWebhookBody } from '../src/index.js';

const WEBHOOK = 'https://app.example.com/webhooks/relayo/telnyx';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
/** The portal shows the key as base64 of the 32 raw bytes: the last 32 bytes of the SPKI DER. */
const PUBLIC_KEY_B64 = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
const PUBLIC_KEY_SPKI_B64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

afterEach(() => vi.useRealTimers());

type Handler = (body: Record<string, unknown>, init: RequestInit) => Response;
function fakeFetch(handler: Handler) {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => handler(JSON.parse(init!.body as string) as Record<string, unknown>, init!));
}
const sentBody = (fetch: ReturnType<typeof fakeFetch>, call = 0) => JSON.parse(fetch.mock.calls[call]![1]!.body as string) as Record<string, unknown>;

const accepted = (id = 'ac012cbf-5e09-46af-a69a-7c0e2d90993c') => Response.json({ data: { id, record_type: 'message', direction: 'outbound', to: [{ phone_number: '+34600111222', status: 'queued' }] } });
const failure = (status: number, code: string, title: string, headers: Record<string, string> = {}) =>
  Response.json({ errors: [{ code, title, detail: title }] }, { status, headers });

const driver = (fetch: typeof globalThis.fetch, extra = {}) => telnyx({ apiKey: 'KEY123', from: '+13125550001', webhookUrl: WEBHOOK, fetch, ...extra });

/** Payloads built from the examples in Telnyx's "Receiving Webhooks for Messaging" guide. */
function webhook(eventType: string, payload: Record<string, unknown>, extra: { id?: string; deliveredTo?: string } = {}): TelnyxWebhookBody {
  const body = {
    data: {
      event_type: eventType,
      id: extra.id ?? '4ee8c3a6-4995-4309-a3c6-38e3db9ea4be',
      occurred_at: '2026-10-18T21:32:14.148+00:00',
      payload: {
        completed_at: '2026-10-18T21:32:14.148+00:00',
        direction: 'outbound',
        errors: [],
        from: { carrier: 'Telnyx', line_type: 'Wireless', phone_number: '+13125550001' },
        id: 'ac012cbf-5e09-46af-a69a-7c0e2d90993c',
        media: [],
        parts: 1,
        record_type: 'message',
        tags: [`${MESSAGE_ID_TAG}msg_1`],
        text: 'Hello there!',
        to: [{ carrier: 'T-MOBILE USA, INC.', line_type: 'Wireless', phone_number: '+34600111222', status: 'delivered' }],
        type: 'SMS',
        webhook_url: `${WEBHOOK}?${MESSAGE_ID_PARAM}=msg_1`,
        ...payload,
      },
      record_type: 'event',
    },
    meta: { attempt: 1, delivered_to: extra.deliveredTo ?? `${WEBHOOK}?${MESSAGE_ID_PARAM}=msg_1` },
  };
  // The real payloads carry many more fields than the driver reads.
  return body as TelnyxWebhookBody;
}
const finalized = (status: string, errors: Array<{ code: string; title: string; detail?: string }> = []) =>
  webhook('message.finalized', { to: [{ phone_number: '+34600111222', status }], errors });

/** A signed request the way Telnyx sends it. */
function signedRequest(body: unknown, key: KeyObject = privateKey, timestamp = String(Math.floor(Date.now() / 1000))) {
  const rawBody = JSON.stringify(body);
  const signature = sign(null, Buffer.from(`${timestamp}|${rawBody}`), key).toString('base64');
  return { headers: { 'telnyx-signature-ed25519': signature, 'telnyx-timestamp': timestamp }, body, rawBody };
}

describe('telnyx send', () => {
  it('sends one request per recipient, with Relayo\'s id in a tag and in webhook_url', async () => {
    const fetch = fakeFetch(() => accepted());
    const relayo = createRelayo({ sms: driver(fetch), generateId: () => 'msg_1' });

    const result = await relayo.sms.send({
      to: [{ address: '+34600111222' }, { address: '+34600333444' }],
      body: 'Tu código: 1234',
      tags: ['otp'],
      metadata: { userId: '42' },
    });

    expect(result).toMatchObject({ messageId: 'msg_1', providerMessageId: 'ac012cbf-5e09-46af-a69a-7c0e2d90993c', provider: 'telnyx', status: 'queued' });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]![0]).toBe('https://api.telnyx.com/v2/messages');
    const init = fetch.mock.calls[0]![1]!;
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer KEY123', 'Content-Type': 'application/json', 'Idempotency-Key': 'msg_1' });
    expect(fetch.mock.calls[1]![1]!.headers).toMatchObject({ 'Idempotency-Key': 'msg_1-1' });
    expect(sentBody(fetch)).toEqual({
      from: '+13125550001',
      to: '+34600111222',
      text: 'Tu código: 1234',
      type: 'SMS',
      webhook_url: `${WEBHOOK}?${MESSAGE_ID_PARAM}=msg_1`,
      tags: ['otp', `${MESSAGE_ID_TAG}msg_1`, `${METADATA_TAG}${Buffer.from('{"userId":"42"}').toString('base64url')}`],
    });
    expect(sentBody(fetch, 1).to).toBe('+34600333444');
  });

  it('uses the message\'s from, a messaging profile instead of a number, and the caller\'s idempotency key', async () => {
    const fetch = fakeFetch(() => accepted());
    const profile = telnyx({ apiKey: 'k', messagingProfileId: 'prof-1', fetch, baseUrl: 'https://telnyx.test/v2/' });
    await createRelayo({ sms: profile }).sms.send({ to: { address: '+34600111222' }, body: 'hola', from: 'MyShop', idempotencyKey: 'order 42!' });

    expect(fetch.mock.calls[0]![0]).toBe('https://telnyx.test/v2/messages');
    const body = sentBody(fetch);
    expect(body).toMatchObject({ from: 'MyShop', messaging_profile_id: 'prof-1' });
    expect(body).not.toHaveProperty('webhook_url');
    // Not a valid Idempotency-Key as written: hashed.
    expect(fetch.mock.calls[0]![1]!.headers).toMatchObject({ 'Idempotency-Key': expect.stringMatching(/^[a-f0-9]{64}$/) });
  });

  it('needs a sender, a body and an api key', async () => {
    const fetch = fakeFetch(() => accepted());
    expect(() => telnyx({ apiKey: '' })).toThrow(ValidationError);
    await expect(createRelayo({ sms: telnyx({ apiKey: 'k', fetch }) }).sms.send({ to: { address: '+34600111222' }, body: 'x' })).rejects.toThrow(/no sender/);
    await expect(createRelayo({ sms: driver(fetch) }).sms.send({ to: { address: '+34600111222' }, body: '' })).rejects.toThrow(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('schedules with send_at between 5 minutes and 5 days ahead', async () => {
    vi.useFakeTimers({ now: new Date('2026-10-18T12:00:00Z'), toFake: ['Date'] });
    const fetch = fakeFetch(() => accepted());
    const relayo = createRelayo({ sms: driver(fetch) });
    expect(driver(fetch).capabilities.scheduling).toBe(true);

    await relayo.sms.send({ to: { address: '+34600111222' }, body: 'hola', sendAt: new Date('2026-10-18T13:30:00.250Z') });
    expect(sentBody(fetch).send_at).toBe('2026-10-18T13:30:00Z');

    await expect(relayo.sms.send({ to: { address: '+34600111222' }, body: 'hola', sendAt: new Date('2026-10-18T12:02:00Z') })).rejects.toThrow(ValidationError);
    await expect(relayo.sms.send({ to: { address: '+34600111222' }, body: 'hola', sendAt: new Date('2026-10-25T12:00:00Z') })).rejects.toThrow(ValidationError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses metadata that does not fit in a tag', async () => {
    const relayo = createRelayo({ sms: driver(fakeFetch(() => accepted())) });
    await expect(relayo.sms.send({ to: { address: '+34600111222' }, body: 'x', metadata: { blob: 'x'.repeat(400) } })).rejects.toThrow(/too large/);
  });
});

describe('telnyx error mapping', () => {
  const fails = (response: () => Response) =>
    createRelayo({ sms: driver(fakeFetch(response)) })
      .sms.send({ to: { address: '+34600111222' }, body: 'hola' })
      .catch((e: unknown) => e);

  it('maps authentication, rate limits and outages', async () => {
    expect(await fails(() => failure(401, '10009', 'Authentication failed'))).toBeInstanceOf(AuthenticationError);
    const forbidden = await fails(() => failure(403, '40305', 'Invalid from address'));
    expect(forbidden).toBeInstanceOf(AuthenticationError);

    const limited = (await fails(() => failure(429, '10010', 'Too many requests', { 'retry-after': '7' }))) as RateLimitError;
    expect(limited).toBeInstanceOf(RateLimitError);
    expect(limited.retryable).toBe(true);
    expect(limited.retryAfter).toBe(7);
    expect(((await fails(() => failure(429, '10010', 'Too many requests'))) as RateLimitError).retryAfter).toBeUndefined();

    for (const response of [() => failure(500, '10001', 'oops'), () => failure(503, '10016', 'down'), () => failure(402, '10002', 'no funds'), () => failure(400, '40333', 'Spend limit reached'), () => failure(409, '10036', 'in progress')]) {
      const error = (await fails(response)) as ProviderUnavailableError;
      expect(error).toBeInstanceOf(ProviderUnavailableError);
      expect(error.retryable).toBe(true);
    }
    const network = await createRelayo({
      sms: driver(vi.fn(async () => { throw new TypeError('fetch failed'); })),
    }).sms.send({ to: { address: '+34600111222' }, body: 'x' }).catch((e: unknown) => e);
    expect(network).toBeInstanceOf(ProviderUnavailableError);
  });

  it('maps per-recipient problems to RejectedError and bad parameters to ValidationError', async () => {
    const stop = (await fails(() => failure(400, '40300', 'Blocked due to STOP message'))) as RejectedError;
    expect(stop).toBeInstanceOf(RejectedError);
    expect(stop.retryable).toBe(false);
    expect(stop.message).toContain('40300');
    expect(await fails(() => failure(400, '40310', 'Invalid \'to\' address'))).toBeInstanceOf(RejectedError);

    for (const response of [() => failure(400, '10004', 'Invalid source number.'), () => failure(400, '10015', 'invalid profile'), () => failure(422, '40316', 'No content'), () => failure(409, '40321', 'No usable numbers')]) {
      const error = (await fails(response)) as ValidationError;
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.retryable).toBe(false);
    }
    // A body that is not JSON still maps by status.
    expect(await fails(() => new Response('<html>bad gateway</html>', { status: 502 }))).toBeInstanceOf(ProviderUnavailableError);
  });

  it('skips a blocked number among several recipients and reports it', async () => {
    const fetch = fakeFetch((body) => (body.to === '+34600333444' ? failure(400, '40300', 'Blocked due to STOP message') : accepted()));
    const result = await createRelayo({ sms: driver(fetch) }).sms.send({ to: [{ address: '+34600111222' }, { address: '+34600333444' }], body: 'hola' });
    expect(result.rejectedRecipients).toEqual(['+34600333444']);
    expect(result.providerMessageId).toBeDefined();
  });
});

describe('telnyx signature', () => {
  const body = finalized('delivered');
  const verifier = (extra = {}) => driver(fakeFetch(() => accepted()), { webhook: { publicKey: PUBLIC_KEY_B64, ...extra } });

  it('accepts a valid signature, with the key as raw bytes or as SPKI', async () => {
    const req = signedRequest(body);
    expect(await verifier().verifyWebhook!(req)).toBe(true);
    expect(await driver(fakeFetch(() => accepted()), { webhook: { publicKey: PUBLIC_KEY_SPKI_B64 } }).verifyWebhook!(req)).toBe(true);
    // Express-style header arrays and mixed-case names.
    expect(await verifier().verifyWebhook!({ ...req, headers: { 'Telnyx-Signature-Ed25519': [req.headers['telnyx-signature-ed25519']], 'Telnyx-Timestamp': req.headers['telnyx-timestamp'] } })).toBe(true);
    // Raw bytes work like the string.
    expect(await verifier().verifyWebhook!({ ...req, rawBody: Buffer.from(req.rawBody) })).toBe(true);
  });

  it('refuses a tampered body, a signature from another key, a bad signature and missing headers', async () => {
    const req = signedRequest(body);
    const tampered = { ...req, rawBody: req.rawBody.replace('delivered', 'delivery_failed') };
    expect(await verifier().verifyWebhook!(tampered)).toBe(false);
    // The timestamp is part of what is signed.
    expect(await verifier().verifyWebhook!({ ...req, headers: { ...req.headers, 'telnyx-timestamp': String(Number(req.headers['telnyx-timestamp']) + 1) } })).toBe(false);

    const other = generateKeyPairSync('ed25519');
    expect(await verifier().verifyWebhook!(signedRequest(body, other.privateKey))).toBe(false);

    expect(await verifier().verifyWebhook!({ ...req, headers: { ...req.headers, 'telnyx-signature-ed25519': 'not-base64-at-all' } })).toBe(false);
    expect(await verifier().verifyWebhook!({ ...req, headers: { 'telnyx-timestamp': req.headers['telnyx-timestamp'] } })).toBe(false);
    expect(await verifier().verifyWebhook!({ ...req, headers: { 'telnyx-signature-ed25519': req.headers['telnyx-signature-ed25519'] } })).toBe(false);
    expect(await verifier().verifyWebhook!({ ...req, headers: {} })).toBe(false);
    expect(await verifier().verifyWebhook!({ ...req, headers: { ...req.headers, 'telnyx-timestamp': 'yesterday' } })).toBe(false);
  });

  it('refuses stale and future timestamps, unless tolerance is turned off', async () => {
    const old = signedRequest(body, privateKey, String(Math.floor(Date.now() / 1000) - 400));
    expect(await verifier().verifyWebhook!(old)).toBe(false);
    expect(await verifier({ toleranceSeconds: 600 }).verifyWebhook!(old)).toBe(true);
    expect(await verifier({ toleranceSeconds: 0 }).verifyWebhook!(old)).toBe(true);
    expect(await verifier().verifyWebhook!(signedRequest(body, privateKey, String(Math.floor(Date.now() / 1000) + 400)))).toBe(false);
    expect(verifyTelnyxSignature(signedRequest(body), publicKey)).toBe(true);
  });

  it('needs the public key and the raw body, unless verification is turned off', async () => {
    const req = signedRequest(body);
    const noKey = driver(fakeFetch(() => accepted()));
    expect(() => noKey.verifyWebhook!(req)).toThrow(/webhook\.publicKey/);
    expect(() => noKey.verifyWebhook!(req)).toThrow(ValidationError);
    expect(await driver(fakeFetch(() => accepted()), { webhook: { verifySignature: false } }).verifyWebhook!({ headers: {}, body })).toBe(true);
    expect(() => verifier().verifyWebhook!({ headers: req.headers, body })).toThrow(/rawBody/);
    expect(() => driver(fakeFetch(() => accepted()), { webhook: { publicKey: 'definitely not a key' } })).toThrow(ValidationError);
  });
});

describe('telnyx events', () => {
  it('turns message.sent into accepted and a delivered receipt into delivered, mapped back by tag', () => {
    const [sent] = toEvents(webhook('message.sent', { to: [{ phone_number: '+34600111222', status: 'sent' }] }, { id: 'evt-sent' }), 'telnyx');
    expect(sent).toMatchObject({ type: 'accepted', id: 'evt-sent', messageId: 'msg_1', providerMessageId: 'ac012cbf-5e09-46af-a69a-7c0e2d90993c', recipient: '+34600111222', channel: 'sms', provider: 'telnyx' });

    const events = toEvents(finalized('delivered'), 'telnyx');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'delivered',
      id: '4ee8c3a6-4995-4309-a3c6-38e3db9ea4be',
      messageId: 'msg_1',
      timestamp: new Date('2026-10-18T21:32:14.148Z'),
    });
    expect(events[0]!.raw).toMatchObject({ data: { event_type: 'message.finalized' } });
  });

  it('finds the message id in the URL when there is no tag, and propagates metadata from its tag', () => {
    const noTag = webhook('message.finalized', { tags: [], to: [{ phone_number: '+34600111222', status: 'delivered' }] }, { deliveredTo: `${WEBHOOK}?${MESSAGE_ID_PARAM}=from_url&x=1` });
    expect(toEvents(noTag, 'telnyx')[0]!.messageId).toBe('from_url');
    const onlyRequest = webhook('message.finalized', { tags: [], webhook_url: null }, { deliveredTo: WEBHOOK });
    expect(toEvents(onlyRequest, 'telnyx', `/hooks/telnyx?${MESSAGE_ID_PARAM}=from_req`)[0]!.messageId).toBe('from_req');
    expect(toEvents(onlyRequest, 'telnyx')[0]!.messageId).toBe('');

    const withMeta = webhook('message.finalized', { tags: [`${MESSAGE_ID_TAG}msg_1`, 'otp', `${METADATA_TAG}${Buffer.from('{"userId":"42"}').toString('base64url')}`] });
    expect(toEvents(withMeta, 'telnyx')[0]!.metadata).toEqual({ userId: '42' });
    const badMeta = webhook('message.finalized', { tags: [`${METADATA_TAG}%%%`] });
    expect(toEvents(badMeta, 'telnyx')[0]).not.toHaveProperty('metadata');
  });

  it('maps delivery failures by error code', () => {
    const bounce = (status: string, code: string) => toEvents(finalized(status, [{ code, title: 'Some title', detail: 'Some detail' }]), 'telnyx')[0] as BounceEvent;

    expect(bounce('delivery_failed', '40001')).toMatchObject({ type: 'bounced', bounceType: 'hard', reason: 'user_unknown', diagnostic: 'Some title: Some detail' });
    expect(bounce('delivery_failed', '40012')).toMatchObject({ bounceType: 'hard', reason: 'user_unknown' });
    expect(bounce('delivery_failed', '40006')).toMatchObject({ bounceType: 'soft', reason: 'temporary_failure' });
    expect(bounce('delivery_failed', '40002')).toMatchObject({ bounceType: 'block', reason: 'content_rejected' });
    expect(bounce('delivery_failed', '40003')).toMatchObject({ bounceType: 'block', reason: 'reputation_block' });
    expect(bounce('delivery_failed', '40010')).toMatchObject({ bounceType: 'block', reason: 'auth_failure' });
    expect(bounce('delivery_failed', '40016')).toMatchObject({ bounceType: 'soft', reason: 'rate_limited' });
    expect(bounce('delivery_failed', '40020')).toMatchObject({ bounceType: 'block', reason: 'policy_block' });
    // No known code: a soft, unknown bounce.
    expect(bounce('delivery_failed', '99999')).toMatchObject({ bounceType: 'soft', reason: 'unknown' });
    expect(toEvents(finalized('delivery_failed'), 'telnyx')[0]).toMatchObject({ type: 'bounced', bounceType: 'soft', reason: 'unknown' });

    expect(bounce('delivery_unconfirmed', '40006')).toMatchObject({ type: 'bounced', bounceType: 'soft', reason: 'temporary_failure' });
    expect(toEvents(finalized('delivery_unconfirmed'), 'telnyx')[0]).toMatchObject({ type: 'bounced', bounceType: 'soft', reason: 'unknown', diagnostic: 'Delivery unconfirmed by the carrier' });
    expect(toEvents(finalized('expired'), 'telnyx')[0]).toMatchObject({ type: 'bounced', bounceType: 'soft', reason: 'temporary_failure' });
  });

  it('maps Telnyx-side failures to failed, and opt-outs and invalid numbers to rejected', () => {
    expect(toEvents(finalized('sending_failed'), 'telnyx')[0]).toMatchObject({ type: 'failed' });
    expect(toEvents(finalized('sending_failed', [{ code: '40013', title: 'Invalid source number' }]), 'telnyx')[0]).toMatchObject({ type: 'failed' });
    expect(toEvents(finalized('sending_failed', [{ code: '40006', title: 'Recipient unavailable' }]), 'telnyx')[0]).toMatchObject({ type: 'bounced', bounceType: 'soft' });
    expect(toEvents(finalized('delivery_failed', [{ code: '40300', title: 'Blocked due to STOP message' }]), 'telnyx')[0] as RejectEvent).toMatchObject({ type: 'rejected', reason: 'suppressed' });
    expect(toEvents(finalized('delivery_failed', [{ code: '40310', title: 'Invalid to' }]), 'telnyx')[0]).toMatchObject({ type: 'rejected', reason: 'invalid_recipient' });
  });

  it('ignores intermediate statuses, other events and plain inbound messages', () => {
    for (const status of ['queued', 'sending', 'sent']) expect(toEvents(finalized(status), 'telnyx')).toEqual([]);
    expect(toEvents(webhook('message.received', { direction: 'inbound', text: 'Hello from Telnyx!' }), 'telnyx')).toEqual([]);
    expect(toEvents(webhook('message.received', { direction: 'inbound', text: 'HELP', autoresponse_type: 'HELP' }), 'telnyx')).toEqual([]);
    expect(toEvents(webhook('message.received', { direction: 'inbound', text: 'START', autoresponse_type: 'START' }), 'telnyx')).toEqual([]);
    expect(toEvents(webhook('something.else', {}), 'telnyx')).toEqual([]);
    expect(toEvents({}, 'telnyx')).toEqual([]);
  });

  it('turns a STOP reply into unsubscribed', () => {
    const stop = webhook(
      'message.received',
      { direction: 'inbound', text: 'STOP', autoresponse_type: 'STOP', id: 'inbound-1', from: { phone_number: '+34600111222' }, to: [{ phone_number: '+13125550001' }], tags: [] },
      { id: 'evt-stop' },
    );
    expect(toEvents(stop, 'telnyx')).toEqual([
      expect.objectContaining({ type: 'unsubscribed', id: 'evt-stop', recipient: '+34600111222', messageId: '', providerMessageId: 'inbound-1', channel: 'sms', raw: stop }),
    ]);
  });

  it('keeps one event per recipient when a webhook covers several', () => {
    const group = webhook('message.finalized', {
      to: [
        { phone_number: '+34600111222', status: 'delivered' },
        { phone_number: '+34600333444', status: 'delivery_failed' },
      ],
    });
    const events = toEvents(group, 'telnyx');
    expect(events.map((e) => [e.type, e.recipient])).toEqual([
      ['delivered', '+34600111222'],
      ['bounced', '+34600333444'],
    ]);
    expect(new Set(events.map((e) => e.id)).size).toBe(2);
  });
});

describe('telnyx end to end', () => {
  it('sends through createRelayo and handles the signed webhooks back to the message', async () => {
    const fetch = fakeFetch(() => accepted());
    const relayo = createRelayo({
      sms: driver(fetch, { webhook: { publicKey: PUBLIC_KEY_B64 } }),
      generateId: () => 'msg_1',
    });
    const received: Array<{ id: string; type: string; messageId: string; metadata?: Record<string, string> | undefined }> = [];
    relayo.on('*', (event) => {
      received.push({ id: event.id, type: event.type, messageId: event.messageId, metadata: event.metadata });
    });

    const result = await relayo.sms.send({ to: { address: '+34600111222' }, body: 'Your code is 482913', metadata: { userId: '42' } });
    expect(result.messageId).toBe('msg_1');

    // Telnyx echoes what the request carried: take it from the request we made.
    const request = sentBody(fetch) as { tags: string[]; webhook_url: string };
    const echoed = { tags: request.tags, webhook_url: request.webhook_url };
    const deliveredTo = request.webhook_url;

    const sent = signedRequest(webhook('message.sent', { ...echoed, to: [{ phone_number: '+34600111222', status: 'sent' }] }, { id: 'evt-1', deliveredTo }));
    const done = signedRequest(webhook('message.finalized', { ...echoed, to: [{ phone_number: '+34600111222', status: 'delivered' }] }, { id: 'evt-2', deliveredTo }));

    await relayo.handleWebhook('sms', sent);
    await relayo.handleWebhook('sms', done);
    // Telnyx retries: the same event arrives again, with the same id for the app to dedupe on.
    await relayo.handleWebhook('sms', done);

    expect(received).toEqual([
      { id: 'evt-1', type: 'accepted', messageId: 'msg_1', metadata: { userId: '42' } },
      { id: 'evt-2', type: 'delivered', messageId: 'msg_1', metadata: { userId: '42' } },
      { id: 'evt-2', type: 'delivered', messageId: 'msg_1', metadata: { userId: '42' } },
    ]);
  });

  it('rejects a webhook with a bad signature', async () => {
    const relayo = createRelayo({ sms: driver(fakeFetch(() => accepted()), { webhook: { publicKey: PUBLIC_KEY_B64 } }) });
    const forged = signedRequest(finalized('delivered'), generateKeyPairSync('ed25519').privateKey);
    await expect(relayo.handleWebhook('sms', forged)).rejects.toMatchObject({ code: 'webhook_verification_failed' });
  });
});
