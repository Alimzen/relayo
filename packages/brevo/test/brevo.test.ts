import {
  AuthenticationError,
  createRelayo,
  ProviderUnavailableError,
  RateLimitError,
  ValidationError,
  type EmailMessage,
} from '@alimzen/relayo';
import { describe, expect, it, vi } from 'vitest';
import { brevo, toBrevoRequest, type BrevoWebhookOptions } from '../src/index.js';
import fixtures from './fixtures/events.json';

const events = fixtures as unknown as Record<string, Record<string, unknown>>;
const ID = '7b1f3c9e-6a4d-4c1e-9d2b-1f0e8a7c6b5d';
const PROVIDER_ID = '201798300811.5787683@relay.domain.com';

const message: EmailMessage = {
  from: { address: 'facturas@empresa.com', name: 'Facturas' },
  to: { address: 'cliente@example.com' },
  subject: 'Tu factura de octubre',
  html: '<p>Hola</p>',
  metadata: { facturaId: '123' },
  tags: ['facturas'],
};
const minimal: EmailMessage = { from: { address: 'a@empresa.com' }, to: { address: 'b@example.com' }, subject: 's', text: 't' };

const fakeFetch = (response: () => Response | Promise<Response>) =>
  vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => response());

const TOKEN = 'webhook-token-123';
const authed = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) => ({
  headers,
  body,
  rawBody: JSON.stringify(body),
});

describe('sending', () => {
  it('posts to /v3/smtp/email with Relayo id and metadata in X-Mailin-custom', async () => {
    const fetch = fakeFetch(() => Response.json({ messageId: `<${PROVIDER_ID}>` }, { status: 201 }));
    const relayo = createRelayo({ email: brevo({ apiKey: 'xkeysib-key', fetch }), generateId: () => 'msg_1' });

    const result = await relayo.email.send(message);

    expect(result).toEqual({ messageId: 'msg_1', providerMessageId: PROVIDER_ID, provider: 'brevo', status: 'queued' });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({ 'api-key': 'xkeysib-key', 'Content-Type': 'application/json' });
    const body = JSON.parse(init!.body as string) as { headers: Record<string, string> };
    expect(body).toEqual({
      sender: { email: 'facturas@empresa.com', name: 'Facturas' },
      to: [{ email: 'cliente@example.com' }],
      subject: 'Tu factura de octubre',
      htmlContent: '<p>Hola</p>',
      tags: ['facturas'],
      headers: { 'X-Mailin-custom': expect.any(String) },
    });
    expect(JSON.parse(body.headers['X-Mailin-custom']!)).toEqual({
      relayo_message_id: 'msg_1',
      relayo_metadata: { facturaId: '123' },
    });
  });

  it('maps cc, bcc, replyTo, text, headers, attachments and the idempotency key', async () => {
    const fetch = fakeFetch(() => Response.json({ messageId: '<x>' }, { status: 201 }));
    await createRelayo({ email: brevo({ apiKey: 'k', fetch }) }).email.send({
      ...message,
      to: [{ address: 'a@example.com', name: 'Ana' }, { address: 'b@example.com' }],
      cc: [{ address: 'cc@example.com' }],
      bcc: [{ address: 'bcc@example.com', name: 'Bcc' }],
      replyTo: { address: 'soporte@empresa.com', name: 'Soporte' },
      text: 'Hola',
      headers: { 'X-Campaign': 'oct' },
      unsubscribe: { url: 'https://empresa.com/u?t=1' },
      attachments: [
        { filename: 'factura.pdf', content: new Uint8Array([1, 2]), contentType: 'application/pdf' },
        { filename: 'nota.txt', content: 'hola' },
      ],
      idempotencyKey: 'invoice-123',
    });
    const body = JSON.parse(fetch.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({
      to: [{ email: 'a@example.com', name: 'Ana' }, { email: 'b@example.com' }],
      cc: [{ email: 'cc@example.com' }],
      bcc: [{ email: 'bcc@example.com', name: 'Bcc' }],
      replyTo: { email: 'soporte@empresa.com', name: 'Soporte' },
      htmlContent: '<p>Hola</p>',
      textContent: 'Hola',
      attachment: [
        { name: 'factura.pdf', content: 'AQI=' },
        { name: 'nota.txt', content: Buffer.from('hola').toString('base64') },
      ],
      headers: {
        'X-Campaign': 'oct',
        'List-Unsubscribe': '<https://empresa.com/u?t=1>',
        IdempotencyKey: 'invoice-123',
      },
    });
  });

  it('sends a template by numeric id with params, and sendAt as scheduledAt (202)', async () => {
    const fetch = fakeFetch(() => Response.json({}, { status: 202 }));
    const at = new Date('2026-12-25T09:30:00.123Z');
    const result = await createRelayo({ email: brevo({ apiKey: 'k', fetch }) }).email.send({
      from: { address: 'a@empresa.com' },
      to: { address: 'b@example.com' },
      template: { id: '22', variables: { NOMBRE: 'Ana' } },
      sendAt: at,
    });
    expect(result.status).toBe('queued');
    expect(result.providerMessageId).toBeUndefined();
    const body = JSON.parse(fetch.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({ templateId: 22, params: { NOMBRE: 'Ana' }, scheduledAt: '2026-12-25T09:30:00.123Z' });
    expect(body).not.toHaveProperty('subject');
    expect(body).not.toHaveProperty('htmlContent');
  });

  it('merges providerOptions last and honors baseUrl and name', async () => {
    const fetch = fakeFetch(() => Response.json({ messageIds: ['<a@b>', '<c@d>'] }, { status: 201 }));
    const result = await createRelayo({
      email: brevo({ apiKey: 'k', fetch, baseUrl: 'https://proxy.local/', name: 'brevo-eu' }),
    }).email.send({ ...message, providerOptions: { batchId: 'b1', subject: 'Override' } });
    expect(fetch.mock.calls[0]![0]).toBe('https://proxy.local/v3/smtp/email');
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toMatchObject({ batchId: 'b1', subject: 'Override' });
    expect(result).toMatchObject({ provider: 'brevo-eu', providerMessageId: 'a@b' });
  });

  it('truncates display names to the 70 characters Brevo allows', () => {
    const body = toBrevoRequest({ ...minimal, from: { address: 'a@empresa.com', name: 'x'.repeat(100) } }, { messageId: 'm' }) as {
      sender: { name: string };
    };
    expect(body.sender.name).toHaveLength(70);
  });

  it('refuses what Brevo cannot do', () => {
    const ctx = { messageId: 'm' };
    expect(() => toBrevoRequest({ ...minimal, headers: { 'x-mailin-custom': 'mine' } }, ctx)).toThrow(/X-Mailin-custom/);
    expect(() => toBrevoRequest({ ...minimal, template: { id: '5' }, html: '<p>x</p>' }, ctx)).toThrow(/html and text/);
    expect(() => toBrevoRequest({ ...minimal, subject: undefined as never, text: undefined as never, template: { id: 'welcome' } }, ctx)).toThrow(
      /numeric id/,
    );
    expect(() => toBrevoRequest({ ...minimal, attachments: [{ filename: 'l.png', content: 'x', cid: 'logo' }] }, ctx)).toThrow(/inline/);
    expect(() => brevo({ apiKey: '' })).toThrow(ValidationError);
  });

  it.each([
    [400, 'invalid_parameter', ValidationError],
    [400, 'missing_parameter', ValidationError],
    [401, 'unauthorized', AuthenticationError],
    [403, 'permission_denied', AuthenticationError],
    [402, 'not_enough_credits', AuthenticationError],
    [400, 'not_enough_credits', AuthenticationError],
    [400, 'account_under_validation', AuthenticationError],
    [422, 'unprocessable_entity', ValidationError],
    [500, 'internal_error', ProviderUnavailableError],
    [503, 'service_unavailable', ProviderUnavailableError],
  ])('maps HTTP %i %s', async (status, code, expected) => {
    const fetch = fakeFetch(() => Response.json({ code, message: 'nope' }, { status }));
    const error = await createRelayo({ email: brevo({ apiKey: 'k', fetch }) }).email.send(message).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(expected);
    expect(error).toMatchObject({ provider: 'brevo', raw: { status, code, message: 'nope' } });
    expect((error as Error).message).toContain(`Brevo ${status} ${code}: nope`);
  });

  it('maps a non-JSON error body', async () => {
    const fetch = fakeFetch(() => new Response('<html>Bad gateway</html>', { status: 502 }));
    const error = await createRelayo({ email: brevo({ apiKey: 'k', fetch }) }).email.send(message).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect((error as Error).message).toContain('Bad gateway');
  });

  it('maps network failures and timeouts to ProviderUnavailableError', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const error = await createRelayo({ email: brevo({ apiKey: 'k', fetch }) }).email.send(message).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect((error as ProviderUnavailableError).retryable).toBe(true);
  });

  it('maps 429 to RateLimitError with retryAfter from x-sib-ratelimit-reset', async () => {
    const limited = fakeFetch(() =>
      Response.json(
        { code: 'too_many_requests', message: 'slow down' },
        { status: 429, headers: { 'x-sib-ratelimit-limit': '1000', 'x-sib-ratelimit-remaining': '0', 'x-sib-ratelimit-reset': '45' } },
      ),
    );
    const error = (await createRelayo({ email: brevo({ apiKey: 'k', fetch: limited }) })
      .email.send(message)
      .catch((e: unknown) => e)) as RateLimitError;
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.retryAfter).toBe(45);
    expect(error.retryable).toBe(true);

    const standard = fakeFetch(() => Response.json({ message: 'slow' }, { status: 429, headers: { 'retry-after': '7' } }));
    await expect(createRelayo({ email: brevo({ apiKey: 'k', fetch: standard }) }).email.send(message)).rejects.toMatchObject({ retryAfter: 7 });

    const bare = fakeFetch(() => Response.json({ message: 'slow' }, { status: 429 }));
    const noHint = (await createRelayo({ email: brevo({ apiKey: 'k', fetch: bare }) })
      .email.send(message)
      .catch((e: unknown) => e)) as RateLimitError;
    expect(noHint).toBeInstanceOf(RateLimitError);
    expect(noHint.retryAfter).toBeUndefined();
  });
});

describe('webhook authentication', () => {
  const body = events.delivered;
  const make = (webhook: BrevoWebhookOptions) => createRelayo({ email: brevo({ apiKey: 'k', webhook }) });

  it('accepts the configured bearer token and rejects others', async () => {
    const relayo = make({ bearerToken: TOKEN });
    await expect(relayo.handleWebhook('email', authed(body))).resolves.toHaveLength(1);
    for (const headers of [{ authorization: 'Bearer nope' }, { authorization: TOKEN }, { authorization: `Basic ${TOKEN}` }, {}]) {
      await expect(relayo.handleWebhook('email', authed(body, headers))).rejects.toThrow(/Invalid webhook signature/);
    }
  });

  it('checks URL credentials as Basic auth', async () => {
    const relayo = make({ basicAuth: { username: 'relayo', password: 's3cret' } });
    const good = `Basic ${Buffer.from('relayo:s3cret').toString('base64')}`;
    const bad = `Basic ${Buffer.from('relayo:wrong').toString('base64')}`;
    await expect(relayo.handleWebhook('email', authed(body, { Authorization: good }))).resolves.toHaveLength(1);
    await expect(relayo.handleWebhook('email', authed(body, { authorization: bad }))).rejects.toThrow(/Invalid webhook signature/);
  });

  it('checks a custom shared-secret header, ignoring header name case', async () => {
    const relayo = make({ header: { name: 'X-Relayo-Secret', value: 'abc' } });
    await expect(relayo.handleWebhook('email', authed(body, { 'x-relayo-secret': 'abc' }))).resolves.toHaveLength(1);
    await expect(relayo.handleWebhook('email', authed(body, { 'x-relayo-secret': 'abd' }))).rejects.toThrow(/Invalid webhook signature/);
    await expect(relayo.handleWebhook('email', authed(body, {}))).rejects.toThrow(/Invalid webhook signature/);
  });

  it('requires every configured method to match', async () => {
    const relayo = make({ bearerToken: TOKEN, header: { name: 'x-k', value: 'v' } });
    await expect(relayo.handleWebhook('email', authed(body, { authorization: `Bearer ${TOKEN}`, 'x-k': 'v' }))).resolves.toHaveLength(1);
    await expect(relayo.handleWebhook('email', authed(body, { authorization: `Bearer ${TOKEN}` }))).rejects.toThrow(/Invalid webhook signature/);
  });

  it('demands credentials unless verification is off', async () => {
    const req = { headers: {}, body };
    await expect(createRelayo({ email: brevo({ apiKey: 'k' }) }).handleWebhook('email', req)).rejects.toThrow(/no webhook authentication/);
    await expect(make({ verifySignature: false }).handleWebhook('email', req)).resolves.toHaveLength(1);
  });
});

describe('webhook events', () => {
  const driver = () => brevo({ apiKey: 'k', webhook: { bearerToken: TOKEN } });
  const parse = async (fixture: string) => createRelayo({ email: driver() }).handleWebhook('email', authed(events[fixture]));

  it('normalizes a delivery, with Relayo id and metadata from X-Mailin-custom', async () => {
    const [event] = await parse('delivered');
    expect(event).toMatchObject({
      id: `${PROVIDER_ID}:delivered:example@domain.com:1604933654:`,
      type: 'delivered',
      channel: 'email',
      provider: 'brevo',
      messageId: ID,
      providerMessageId: PROVIDER_ID,
      recipient: 'example@domain.com',
      timestamp: new Date(1604933654 * 1000),
      metadata: { facturaId: '123' },
    });
    expect((event!.raw as { event: string }).event).toBe('delivered');
  });

  it.each([
    ['request', 'accepted'],
    ['delivered', 'delivered'],
    ['deferred', 'deferred'],
    ['spam', 'complained'],
    ['error', 'failed'],
    ['unsubscribed', 'unsubscribed'],
    ['opened', 'opened'],
    ['uniqueOpened', 'opened'],
    ['proxyOpen', 'opened'],
    ['uniqueProxyOpen', 'opened'],
    ['click', 'clicked'],
    ['invalidEmail', 'rejected'],
    ['softBounce', 'bounced'],
    ['hardBounce', 'bounced'],
    ['blocked', 'bounced'],
  ])('maps %s to %s', async (fixture, type) => {
    const result = await parse(fixture!);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ type, provider: 'brevo', channel: 'email' });
    expect(result[0]!.raw).toEqual(events[fixture!]);
  });

  it('keeps the clicked link', async () => {
    const [event] = await parse('click');
    expect(event).toMatchObject({ url: 'https://domain.com/product' });
  });

  it('classifies hard bounces from the reason text', async () => {
    expect((await parse('hardBounce'))[0]).toMatchObject({
      bounceType: 'hard',
      reason: 'user_unknown',
      smtpCode: 550,
      enhancedCode: '5.1.1',
      diagnostic: '550 5.1.1 <noexiste@domain.com>: Recipient address rejected: User unknown',
    });
    // Nothing to read in the text: still permanent, because Brevo says so.
    expect((await parse('hardBounceUnknown'))[0]).toMatchObject({ bounceType: 'hard', reason: 'unknown' });
    expect((await parse('hardBounceTemporaryText'))[0]).toMatchObject({ bounceType: 'hard', reason: 'unknown', smtpCode: 451 });
    // A blocklist is the sender's problem, whatever the bounce type.
    expect((await parse('hardBounceBlocklisted'))[0]).toMatchObject({ bounceType: 'block', reason: 'reputation_block' });
  });

  it('classifies soft bounces as soft unless the text blames the sender', async () => {
    expect((await parse('softBounce'))[0]).toMatchObject({ bounceType: 'soft', reason: 'temporary_failure' });
    expect((await parse('softBounceMailboxFull'))[0]).toMatchObject({ bounceType: 'soft', reason: 'mailbox_full', smtpCode: 452, enhancedCode: '4.2.2' });
    // Brevo calls it soft even though the text looks permanent.
    expect((await parse('softBouncePermanentText'))[0]).toMatchObject({ bounceType: 'soft', reason: 'user_unknown' });
  });

  it('treats blocked as a sender-side block', async () => {
    expect((await parse('blocked'))[0]).toMatchObject({ bounceType: 'block', reason: 'policy_block' });
    expect((await parse('blockedWithReason'))[0]).toMatchObject({ bounceType: 'block', reason: 'policy_block', smtpCode: 554 });
  });

  it('turns invalid_email into a rejection of the recipient', async () => {
    expect((await parse('invalidEmail'))[0]).toMatchObject({ type: 'rejected', reason: 'invalid_recipient' });
  });

  it('falls back to the Brevo message id when the header is missing or not Relayo\'s', async () => {
    const { 'X-Mailin-custom': _, ...bare } = events.delivered!;
    const [plain] = await createRelayo({ email: driver() }).handleWebhook('email', authed(bare));
    expect(plain).toMatchObject({ messageId: PROVIDER_ID, providerMessageId: PROVIDER_ID });
    expect(plain).not.toHaveProperty('metadata');

    const [foreign] = await createRelayo({ email: driver() }).handleWebhook('email', authed({ ...bare, 'X-Mailin-custom': 'some_custom_header' }));
    expect(foreign).toMatchObject({ messageId: PROVIDER_ID });
  });

  it('uses the right clock: ts_event, then ts, then ts_epoch (ms)', async () => {
    expect((await parse('delivered'))[0]!.timestamp).toEqual(new Date(1604933654_000));
    expect((await parse('proxyOpen'))[0]!.timestamp).toEqual(new Date(1534486682000));
    const { ts_event: _a, ...noEvent } = events.delivered!;
    const [event] = await createRelayo({ email: driver() }).handleWebhook('email', authed(noEvent));
    expect(event!.timestamp).toEqual(new Date(1604933619_000));
  });

  it('builds stable, distinct event ids and ignores the shared webhook id', async () => {
    const first = (await parse('delivered'))[0]!.id;
    expect((await parse('delivered'))[0]!.id).toBe(first);
    const ids = new Set(
      await Promise.all(['delivered', 'opened', 'click', 'hardBounce'].map(async (f) => (await parse(f))[0]!.id)),
    );
    expect(ids.size).toBe(4);
    // Two clicks in the same second on different links are different events.
    const other = await createRelayo({ email: driver() }).handleWebhook('email', authed({ ...events.click, link: 'https://domain.com/other' }));
    expect(other[0]!.id).not.toBe((await parse('click'))[0]!.id);
  });

  it('handles an empty recipient and a Brevo id with no brackets or domain', async () => {
    const [event] = await parse('uniqueProxyOpen');
    expect(event).toMatchObject({ recipient: '', messageId: 'an#2705147202202651768', type: 'opened' });
  });

  it('handles batched (array) payloads and ignores unknown events', async () => {
    const relayo = createRelayo({ email: driver() });
    const parsed = await relayo.handleWebhook('email', authed([events.delivered, events.click, events.notTransactionalEvent]));
    expect(parsed.map((e) => e.type)).toEqual(['delivered', 'clicked']);
    await expect(relayo.handleWebhook('email', authed(events.notTransactionalEvent))).resolves.toEqual([]);
  });

  it('rejects payloads that are not Brevo events', async () => {
    const relayo = createRelayo({ email: driver() });
    await expect(relayo.handleWebhook('email', authed({ hello: 'world' }))).rejects.toThrow(/Unrecognized Brevo webhook payload/);
    await expect(relayo.handleWebhook('email', authed([events.delivered, 42]))).rejects.toThrow(/Unrecognized Brevo webhook payload/);
  });

  it('reads the raw body when the framework did not parse it', async () => {
    const req = { headers: { authorization: `Bearer ${TOKEN}` }, body: undefined, rawBody: new TextEncoder().encode(JSON.stringify(events.delivered)) };
    await expect(createRelayo({ email: driver() }).handleWebhook('email', req)).resolves.toHaveLength(1);
  });
});

describe('end to end', () => {
  it('sends through createRelayo and maps the webhook back to the same messageId and metadata', async () => {
    let sent: { headers: Record<string, string> } | undefined;
    const fetch = fakeFetch(() => Response.json({ messageId: `<${PROVIDER_ID}>` }, { status: 201 }));
    const relayo = createRelayo({
      email: brevo({ apiKey: 'k', fetch, webhook: { bearerToken: TOKEN } }),
      generateId: () => 'msg_e2e',
    });

    const result = await relayo.email.send(message);
    sent = JSON.parse(fetch.mock.calls[0]![1]!.body as string) as typeof sent;

    // Brevo echoes the header it was given, with its own message id, on the webhook.
    const webhook = { ...events.hardBounce, 'X-Mailin-custom': sent!.headers['X-Mailin-custom'], 'message-id': result.providerMessageId };
    const [event] = await relayo.handleWebhook('email', authed(webhook));

    expect(event).toMatchObject({
      type: 'bounced',
      bounceType: 'hard',
      reason: 'user_unknown',
      messageId: result.messageId,
      providerMessageId: result.providerMessageId,
      provider: 'brevo',
      metadata: { facturaId: '123' },
    });
  });
});
