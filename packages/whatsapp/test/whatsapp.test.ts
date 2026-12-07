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
import { decodeCallbackData, encodeCallbackData, templateComponents, toEvents, verifySubscription, whatsapp } from '../src/index.js';

const PHONE = '+34600000000';
const SECRET = 'app-secret';
const WAMID = 'wamid.HBgLMzQ2MDAwMDAwMDAVAgARGBI1RjQyNUE3NEYxMzAzMzQ5MkEA';

type Handler = (body: Record<string, any>, url: string) => Response;
const fakeFetch = (handler: Handler) => vi.fn(async (url: string | URL | Request, init?: RequestInit) => handler(JSON.parse(init!.body as string), String(url)));
const accepted = (id = WAMID) => Response.json({ messaging_product: 'whatsapp', contacts: [{ input: '+34600000000', wa_id: '34600000000' }], messages: [{ id }] });
const graphError = (status: number, code: number, message = 'x', details?: string) =>
  Response.json({ error: { message, type: 'OAuthException', code, ...(details && { error_data: { messaging_product: 'whatsapp', details } }), fbtrace_id: 'trace' } }, { status });

const driver = (fetch: typeof globalThis.fetch, extra = {}) =>
  whatsapp({ accessToken: 'token', phoneNumberId: '106540352242922', appSecret: SECRET, verifyToken: 'hello', fetch, ...extra });
const send = (fetch: ReturnType<typeof fakeFetch>, message: Record<string, unknown>, extra = {}) =>
  createRelayo({ whatsapp: driver(fetch, extra), generateId: () => 'msg_1' }).whatsapp.send({ to: { address: PHONE }, ...message } as never);
const sentBody = (fetch: ReturnType<typeof fakeFetch>, call = 0) => JSON.parse(fetch.mock.calls[call]![1]!.body as string) as Record<string, any>;

const status = (s: Record<string, unknown>) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: '102290129340398',
      changes: [
        {
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { display_phone_number: '15550783881', phone_number_id: '106540352242922' },
            statuses: [{ id: WAMID, timestamp: '1750263773', recipient_id: '34600000000', biz_opaque_callback_data: 'relayo:msg_1', ...s }],
          },
        },
      ],
    },
  ],
});
const sign = (raw: string) => `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`;
const failed = (code: number) => status({ status: 'failed', errors: [{ code, title: 'Title', message: 'Message', error_data: { details: 'Details' } }] });

describe('whatsapp driver: sending', () => {
  it('sends text to the phone number id with bearer auth and the callback data', async () => {
    const fetch = fakeFetch(() => accepted());
    const result = await send(fetch, { body: 'Hola', metadata: { userId: '42' } });

    expect(result).toMatchObject({ messageId: 'msg_1', providerMessageId: WAMID, provider: 'whatsapp', status: 'queued' });
    expect(fetch.mock.calls[0]![0]).toBe('https://graph.facebook.com/v27.0/106540352242922/messages');
    expect(fetch.mock.calls[0]![1]!.headers).toMatchObject({ Authorization: 'Bearer token', 'Content-Type': 'application/json' });
    const body = sentBody(fetch);
    expect(body).toEqual({
      messaging_product: 'whatsapp',
      to: PHONE,
      type: 'text',
      text: { body: 'Hola' },
      biz_opaque_callback_data: `relayo:msg_1:${Buffer.from('{"userId":"42"}').toString('base64url')}`,
    });
  });

  it('strips the whatsapp: prefix, sends one request per recipient and honors apiVersion, baseUrl and preview_url', async () => {
    const fetch = fakeFetch(() => accepted());
    const relayo = createRelayo({ whatsapp: driver(fetch, { apiVersion: 'v25.0', baseUrl: 'https://proxy.example.com/' }) });
    await relayo.whatsapp.send({ to: [{ address: `whatsapp:${PHONE}` }, { address: '+34600000001' }], body: 'https://example.com', providerOptions: { preview_url: true, context: { message_id: 'wamid.X' } } });

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]![0]).toBe('https://proxy.example.com/v25.0/106540352242922/messages');
    expect(sentBody(fetch, 0)).toMatchObject({ to: PHONE, text: { body: 'https://example.com', preview_url: true }, context: { message_id: 'wamid.X' } });
    expect(sentBody(fetch, 0)).not.toHaveProperty('preview_url');
    expect(sentBody(fetch, 1).to).toBe('+34600000001');
  });

  it('lets message.from override the phone number id, and requires digits', async () => {
    const fetch = fakeFetch(() => accepted());
    await send(fetch, { body: 'Hola', from: '555000111' });
    expect(fetch.mock.calls[0]![0]).toBe('https://graph.facebook.com/v27.0/555000111/messages');

    await expect(send(fetch, { body: 'Hola', from: '+34611111111' })).rejects.toBeInstanceOf(ValidationError);
    const noSender = createRelayo({ whatsapp: whatsapp({ accessToken: 't', fetch }) });
    await expect(noSender.whatsapp.send({ to: { address: PHONE }, body: 'x' })).rejects.toBeInstanceOf(ValidationError);
    expect(() => whatsapp({ accessToken: '' })).toThrow(ValidationError);
  });

  it('sends media with link, caption and filename', async () => {
    const fetch = fakeFetch(() => accepted());
    await send(fetch, { media: { type: 'image', url: 'https://example.com/a.png', caption: 'Foto' } });
    await send(fetch, { media: { type: 'document', url: 'https://example.com/a.pdf', caption: 'Factura', filename: 'factura.pdf' } });
    await send(fetch, { media: { type: 'audio', url: 'https://example.com/a.mp3' } });
    await send(fetch, { media: { type: 'video', url: 'https://example.com/a.mp4' } });

    expect(sentBody(fetch, 0)).toMatchObject({ type: 'image', image: { link: 'https://example.com/a.png', caption: 'Foto' } });
    expect(sentBody(fetch, 1)).toMatchObject({ type: 'document', document: { link: 'https://example.com/a.pdf', caption: 'Factura', filename: 'factura.pdf' } });
    expect(sentBody(fetch, 2)).toMatchObject({ type: 'audio', audio: { link: 'https://example.com/a.mp3' } });
    expect(sentBody(fetch, 2).audio).not.toHaveProperty('caption');
    expect(sentBody(fetch, 3)).toMatchObject({ type: 'video' });
    expect(sentBody(fetch, 0)).not.toHaveProperty('text');
  });

  it('sends templates: positional variables in numeric order', async () => {
    const fetch = fakeFetch(() => accepted());
    await send(fetch, { template: { id: 'order_update', language: 'es', variables: { '2': 'Madrid', '1': 'Ana', '3': 42 } } });
    expect(sentBody(fetch).type).toBe('template');
    expect(sentBody(fetch).template).toEqual({
      name: 'order_update',
      language: { code: 'es' },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: 'Ana' },
            { type: 'text', text: 'Madrid' },
            { type: 'text', text: '42' },
          ],
        },
      ],
    });
  });

  it('sends templates: named variables, no variables, default language, raw components', async () => {
    const fetch = fakeFetch(() => accepted());
    await send(fetch, { template: { id: 'welcome', language: 'en_US', variables: { customer_name: 'Ana' } } });
    expect(sentBody(fetch, 0).template.components).toEqual([{ type: 'body', parameters: [{ type: 'text', parameter_name: 'customer_name', text: 'Ana' }] }]);

    await send(fetch, { template: { id: 'hello_world', language: 'en_US' } });
    expect(sentBody(fetch, 1).template).toEqual({ name: 'hello_world', language: { code: 'en_US' } });

    await send(fetch, { template: { id: 'welcome' } }, { defaultTemplateLanguage: 'es' });
    expect(sentBody(fetch, 2).template.language).toEqual({ code: 'es' });

    const components = [{ type: 'header', parameters: [{ type: 'image', image: { link: 'https://example.com/h.png' } }] }];
    await send(fetch, { template: { id: 'promo', language: 'es', variables: { '1': 'x' } }, providerOptions: { components } });
    expect(sentBody(fetch, 3).template.components).toEqual(components);
    expect(sentBody(fetch, 3)).not.toHaveProperty('components');

    expect(() => templateComponents({ '1': 'a', name: 'b' })).toThrow(ValidationError);
  });

  it('refuses a template without a language', async () => {
    const fetch = fakeFetch(() => accepted());
    await expect(send(fetch, { template: { id: 'welcome' } })).rejects.toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('merges providerOptions into the body and declares its capabilities', async () => {
    const fetch = fakeFetch(() => accepted());
    await send(fetch, { body: 'Hola', providerOptions: { recipient_type: 'individual' } });
    expect(sentBody(fetch).recipient_type).toBe('individual');
    expect(driver(fetch).capabilities).toEqual({ batch: false, attachments: false, scheduling: false, tracking: false, webhooks: true, templates: true });
    expect(driver(fetch, { name: 'meta' }).name).toBe('meta');
    expect(driver(fetch).channel).toBe('whatsapp');
  });
});

describe('biz_opaque_callback_data', () => {
  it('round-trips the message id and metadata', () => {
    expect(encodeCallbackData('msg_1')).toBe('relayo:msg_1');
    const encoded = encodeCallbackData('msg_1', { orderId: 'A-1', note: 'ñandú' });
    expect(decodeCallbackData(encoded)).toEqual({ messageId: 'msg_1', metadata: { orderId: 'A-1', note: 'ñandú' } });
    expect(decodeCallbackData('relayo:msg_1')).toEqual({ messageId: 'msg_1' });
    expect(decodeCallbackData('campaign-2026')).toBeUndefined();
    expect(decodeCallbackData(undefined)).toBeUndefined();
    expect(decodeCallbackData('relayo:msg_1:!!not-base64-json')).toEqual({ messageId: 'msg_1' });
  });

  it('fits in 512 characters or throws ValidationError before any request', async () => {
    const fetch = fakeFetch(() => accepted());
    const exact = (n: number) => ({ k: 'x'.repeat(n) });
    // find the largest metadata that still fits
    let fits = 0;
    for (let n = 300; n < 420; n++) {
      try {
        encodeCallbackData('msg_1', exact(n));
        fits = n;
      } catch {
        break;
      }
    }
    expect(encodeCallbackData('msg_1', exact(fits)).length).toBeLessThanOrEqual(512);
    expect(() => encodeCallbackData('msg_1', exact(fits + 1))).toThrow(ValidationError);
    await expect(send(fetch, { body: 'Hola', metadata: exact(500) })).rejects.toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('whatsapp driver: errors', () => {
  const fails = async (status: number, code: number, extra?: { retryAfter?: string; to?: unknown[] }) => {
    const fetch = fakeFetch(() => graphError(status, code, 'Boom', 'Some details'));
    const relayo = createRelayo({ whatsapp: driver(fetch) });
    return relayo.whatsapp.send({ to: { address: PHONE }, body: 'Hola' }).catch((e: any) => e);
  };

  it('maps credentials to AuthenticationError', async () => {
    for (const [status, code] of [[401, 190], [400, 190], [403, 10], [400, 200], [403, 368], [400, 131031]] as const) {
      const error = await fails(status, code);
      expect(error).toBeInstanceOf(AuthenticationError);
      expect(error.retryable).toBe(false);
    }
    expect((await fails(401, 190)).message).toContain('(#190)');
    expect((await fails(401, 190)).message).toContain('Some details');
    expect((await fails(401, 190)).provider).toBe('whatsapp');
  });

  it('maps throttling to RateLimitError (retryable)', async () => {
    for (const [status, code] of [[429, 130429], [400, 4], [400, 80007], [400, 131048], [400, 131056], [429, 0]] as const) {
      const error = await fails(status, code);
      expect(error).toBeInstanceOf(RateLimitError);
      expect(error.retryable).toBe(true);
    }
    const retry = createRelayo({ whatsapp: driver(vi.fn(async () => new Response('{}', { status: 429, headers: { 'retry-after': '7' } }))) });
    expect(await retry.whatsapp.send({ to: { address: PHONE }, body: 'x' }).catch((e: any) => e)).toMatchObject({ retryAfter: 7 });
  });

  it('maps downtime and network failures to ProviderUnavailableError (retryable)', async () => {
    for (const [status, code] of [[500, 1], [503, 2], [500, 131000], [400, 131016], [500, 133004]] as const) {
      const error = await fails(status, code);
      expect(error).toBeInstanceOf(ProviderUnavailableError);
      expect(error.retryable).toBe(true);
    }
    const down = createRelayo({ whatsapp: driver(vi.fn(async () => Promise.reject(new TypeError('fetch failed')))) });
    expect(await down.whatsapp.send({ to: { address: PHONE }, body: 'x' }).catch((e: any) => e)).toBeInstanceOf(ProviderUnavailableError);
  });

  it('maps recipient and window problems to RejectedError (not retryable)', async () => {
    for (const code of [131026, 131047, 131049, 131050, 130403, 131021]) {
      const error = await fails(400, code);
      expect(error).toBeInstanceOf(RejectedError);
      expect(error.retryable).toBe(false);
    }
  });

  it('maps template and request problems to ValidationError (not retryable)', async () => {
    for (const code of [132000, 132001, 132007, 132012, 132015, 131008, 131009, 100]) {
      const error = await fails(400, code);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.retryable).toBe(false);
    }
    expect(await fails(400, 0 + 999999)).toBeInstanceOf(ValidationError);
  });

  it('skips a rejected recipient among several and throws when all are rejected', async () => {
    const fetch = fakeFetch((body) => (body.to === '+34600000001' ? graphError(400, 131026) : accepted()));
    const relayo = createRelayo({ whatsapp: driver(fetch) });
    const result = await relayo.whatsapp.send({ to: [{ address: PHONE }, { address: '+34600000001' }], body: 'Hola' });
    expect(result.rejectedRecipients).toEqual(['+34600000001']);

    const all = createRelayo({ whatsapp: driver(fakeFetch(() => graphError(400, 131026))) });
    await expect(all.whatsapp.send({ to: [{ address: PHONE }, { address: '+34600000001' }], body: 'Hola' })).rejects.toBeInstanceOf(RejectedError);
  });
});

describe('whatsapp driver: webhook signature', () => {
  const raw = JSON.stringify(status({ status: 'delivered' }));
  const d = driver(fakeFetch(() => accepted()));

  it('accepts a valid signature, over a string or bytes', async () => {
    expect(await d.verifyWebhook!({ headers: { 'X-Hub-Signature-256': sign(raw) }, body: JSON.parse(raw), rawBody: raw })).toBe(true);
    expect(await d.verifyWebhook!({ headers: { 'x-hub-signature-256': [sign(raw)] }, body: undefined, rawBody: new TextEncoder().encode(raw) })).toBe(true);
  });

  it('rejects a tampered body, a wrong secret and a missing header or rawBody', async () => {
    expect(await d.verifyWebhook!({ headers: { 'x-hub-signature-256': sign(raw) }, body: undefined, rawBody: raw.replace('delivered', 'read') })).toBe(false);
    expect(await d.verifyWebhook!({ headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', 'other').update(raw).digest('hex')}` }, body: undefined, rawBody: raw })).toBe(false);
    expect(await d.verifyWebhook!({ headers: {}, body: JSON.parse(raw), rawBody: raw })).toBe(false);
    expect(await d.verifyWebhook!({ headers: { 'x-hub-signature-256': sign(raw) }, body: JSON.parse(raw) })).toBe(false);
    expect(await d.verifyWebhook!({ headers: { 'x-hub-signature-256': sign(raw).replace('sha256=', 'sha1=') }, body: undefined, rawBody: raw })).toBe(false);
    expect(await d.verifyWebhook!({ headers: { 'x-hub-signature-256': 'sha256=abc' }, body: undefined, rawBody: raw })).toBe(false);
  });

  it('fails clearly without an appSecret unless verifySignature is false', async () => {
    const noSecret = whatsapp({ accessToken: 't', phoneNumberId: '1' });
    expect(() => noSecret.verifyWebhook!({ headers: {}, body: {}, rawBody: raw })).toThrow(ValidationError);
    expect(() => noSecret.verifyWebhook!({ headers: {}, body: {}, rawBody: raw })).toThrow(/appSecret/);
    const open = whatsapp({ accessToken: 't', phoneNumberId: '1', webhook: { verifySignature: false } });
    expect(await open.verifyWebhook!({ headers: {}, body: {}, rawBody: raw })).toBe(true);
  });
});

describe('verifySubscription', () => {
  it('answers the challenge only for a matching token in subscribe mode', () => {
    const query = { 'hub.mode': 'subscribe', 'hub.verify_token': 'hello', 'hub.challenge': '1158201444' };
    expect(verifySubscription(query, 'hello')).toBe('1158201444');
    expect(verifySubscription(new URLSearchParams(query), 'hello')).toBe('1158201444');
    expect(verifySubscription({ hub: { mode: 'subscribe', verify_token: 'hello', challenge: '77' } }, 'hello')).toBe('77');
    expect(verifySubscription({ ...query, 'hub.verify_token': 'nope' }, 'hello')).toBeUndefined();
    expect(verifySubscription({ ...query, 'hub.mode': 'unsubscribe' }, 'hello')).toBeUndefined();
    expect(verifySubscription({ 'hub.mode': 'subscribe', 'hub.challenge': '1' }, 'hello')).toBeUndefined();
    expect(verifySubscription({}, 'hello')).toBeUndefined();
  });

  it('is also on the driver, with its verifyToken', () => {
    const query = { 'hub.mode': 'subscribe', 'hub.verify_token': 'hello', 'hub.challenge': '9' };
    expect(driver(fakeFetch(() => accepted())).verifySubscription(query)).toBe('9');
    expect(whatsapp({ accessToken: 't', phoneNumberId: '1' }).verifySubscription(query)).toBeUndefined();
  });
});

describe('whatsapp driver: status webhooks', () => {
  const one = (payload: unknown) => {
    const events = toEvents(payload as never, 'whatsapp');
    expect(events).toHaveLength(1);
    return events[0]!;
  };

  it('maps sent, delivered and read, with id, recipient, timestamp and the callback data', () => {
    const metadata = { orderId: 'A-1' };
    const callback = encodeCallbackData('msg_1', metadata);
    for (const [s, type] of [['sent', 'accepted'], ['delivered', 'delivered'], ['read', 'read']] as const) {
      const event = one(status({ status: s, biz_opaque_callback_data: callback }));
      expect(event).toMatchObject({
        id: `${WAMID}:${s}`,
        type,
        channel: 'whatsapp',
        provider: 'whatsapp',
        messageId: 'msg_1',
        providerMessageId: WAMID,
        recipient: PHONE.replace('600000000', '600000000'),
        timestamp: new Date(1750263773 * 1000),
        metadata,
      });
      expect((event.raw as { status: string }).status).toBe(s);
    }
  });

  it('falls back to the wamid when the callback data is missing or not Relayo\'s', () => {
    expect(one(status({ status: 'delivered', biz_opaque_callback_data: undefined })).messageId).toBe(WAMID);
    expect(one(status({ status: 'delivered', biz_opaque_callback_data: 'campaign-1' })).messageId).toBe(WAMID);
    expect(one(status({ status: 'delivered', biz_opaque_callback_data: undefined }))).not.toHaveProperty('metadata');
  });

  it('maps failed statuses by their first error code', () => {
    expect(one(failed(131026))).toMatchObject({ type: 'rejected', reason: 'invalid_recipient' });
    expect(one(failed(131047))).toMatchObject({ type: 'rejected', reason: 'content_rejected' });
    expect(one(failed(132001))).toMatchObject({ type: 'rejected', reason: 'content_rejected' });
    expect(one(failed(132012))).toMatchObject({ type: 'rejected', reason: 'content_rejected' });
    expect(one(failed(131050))).toMatchObject({ type: 'rejected', reason: 'suppressed' });
    expect(one(failed(131049))).toMatchObject({ type: 'rejected', reason: 'unknown' });
    const other = one(failed(131000));
    expect(other).toMatchObject({ type: 'failed', diagnostic: '#131000 Title Details' });
    expect(one(status({ status: 'failed' }))).toMatchObject({ type: 'failed' });
    expect(one(failed(131047))).toMatchObject({ diagnostic: '#131047 Title Details', id: `${WAMID}:failed`, messageId: 'msg_1' });
  });

  it('ignores inbound messages, played and unknown statuses, and other fields', () => {
    const inbound = {
      object: 'whatsapp_business_account',
      entry: [{ id: '1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', messages: [{ from: '34600000000', id: 'wamid.IN', type: 'text', text: { body: 'STOP' } }] } }] }],
    };
    expect(toEvents(inbound as never, 'whatsapp')).toEqual([]);
    expect(toEvents(status({ status: 'played' }) as never, 'whatsapp')).toEqual([]);
    expect(toEvents({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'message_template_status_update', value: {} }] }] } as never, 'whatsapp')).toEqual([]);
  });

  it('rejects payloads that are not WhatsApp webhooks', () => {
    const d = driver(fakeFetch(() => accepted()));
    expect(() => d.parseWebhook!({ headers: {}, body: { object: 'page' } })).toThrow(ValidationError);
  });

  it('reads many statuses of one webhook', () => {
    const payload = status({ status: 'delivered' });
    payload.entry[0]!.changes[0]!.value.statuses.push({ id: 'wamid.B', status: 'read', timestamp: '1750263800', recipient_id: '34600000001' } as never);
    const events = toEvents(payload as never, 'whatsapp');
    expect(events.map((e) => [e.id, e.type, e.recipient])).toEqual([
      [`${WAMID}:delivered`, 'delivered', PHONE],
      ['wamid.B:read', 'read', '+34600000001'],
    ]);
  });
});

describe('end to end with createRelayo', () => {
  it('sends, then turns a signed read status into a read event with the metadata', async () => {
    const fetch = fakeFetch(() => accepted());
    const relayo = createRelayo({ whatsapp: driver(fetch), generateId: () => 'msg_1' });
    const seen: RelayoEvent[] = [];
    relayo.on('read', (event) => void seen.push(event));

    const result = await relayo.whatsapp.send({ to: { address: PHONE }, body: 'Hola', metadata: { orderId: 'A-1' } });
    const callback = sentBody(fetch).biz_opaque_callback_data as string;

    const raw = JSON.stringify(status({ status: 'read', biz_opaque_callback_data: callback }));
    const events = await relayo.handleWebhook('whatsapp', { headers: { 'x-hub-signature-256': sign(raw) }, body: JSON.parse(raw), rawBody: raw });

    expect(events).toHaveLength(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: 'read', messageId: result.messageId, providerMessageId: WAMID, recipient: PHONE, metadata: { orderId: 'A-1' }, channel: 'whatsapp' });

    await expect(relayo.handleWebhook('whatsapp', { headers: { 'x-hub-signature-256': 'sha256=00' }, body: JSON.parse(raw), rawBody: raw })).rejects.toThrow();
  });

  it('rejects free text outside the window as a RejectedError through the core', async () => {
    const relayo = createRelayo({ whatsapp: driver(fakeFetch(() => graphError(400, 131047, 'Re-engagement message'))) });
    await expect(relayo.whatsapp.send({ to: { address: PHONE }, body: 'Hola' })).rejects.toBeInstanceOf(RejectedError);
  });
});
