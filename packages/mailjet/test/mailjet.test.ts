import {
  AuthenticationError,
  createRelayo,
  ProviderUnavailableError,
  RateLimitError,
  RejectedError,
  ValidationError,
  type EmailMessage,
} from '@alimzen/relayo';
import { describe, expect, it, vi } from 'vitest';
import { mailjet, toMailjetRequest } from '../src/index.js';
import fixtures from './fixtures/events.json';

const events = fixtures as unknown as Record<string, Record<string, unknown>>;
const GUID = '1ab23cd4-e567-8901-2345-6789f0gh1i2j';

const message: EmailMessage = {
  from: { address: 'facturas@empresa.com', name: 'Facturas' },
  to: { address: 'cliente@example.com' },
  subject: 'Tu factura de octubre',
  html: '<p>Hola</p>',
  metadata: { facturaId: '123' },
  tags: ['facturas'],
};
const minimal: EmailMessage = { from: { address: 'a@empresa.com' }, to: { address: 'b@example.com' }, subject: 's', text: 't' };

const success = (extra: object = {}) => ({
  Messages: [
    {
      Status: 'success',
      CustomID: 'msg_1',
      To: [{ Email: 'cliente@example.com', MessageUUID: 'cb927469-36fd-4c02-bce4-0d199929a207', MessageID: 70650219165027410, MessageHref: 'https://api.mailjet.com/v3/REST/message/70650219165027410' }],
      Cc: [],
      Bcc: [],
      ...extra,
    },
  ],
});
const failure = (...errors: object[]) => ({ Messages: [{ Status: 'error', Errors: errors }] });

const fakeFetch = (response: () => Response | Promise<Response>) =>
  vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => response());

const driver = (fetch = fakeFetch(() => Response.json(success(), { status: 201 })), extra = {}) =>
  mailjet({ apiKey: 'pub', apiSecret: 'priv', fetch, ...extra });

const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
const webhookDriver = () => mailjet({ apiKey: 'pub', apiSecret: 'priv', webhook: { username: 'hook', password: 's3cret' } });
/** An empty `authorization` sends no header. */
const hook = (body: unknown, authorization = basic('hook', 's3cret')) => ({
  headers: authorization ? { authorization } : {},
  body,
  rawBody: JSON.stringify(body),
});

describe('sending', () => {
  it('posts to /v3.1/send with basic auth, CustomID, EventPayload and the campaign', async () => {
    const fetch = fakeFetch(() => Response.json(success(), { status: 201 }));
    const relayo = createRelayo({ email: driver(fetch), generateId: () => 'msg_1' });

    const result = await relayo.email.send(message);

    expect(result).toEqual({
      messageId: 'msg_1',
      providerMessageId: 'cb927469-36fd-4c02-bce4-0d199929a207',
      provider: 'mailjet',
      status: 'queued',
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.mailjet.com/v3.1/send');
    expect(init?.headers).toMatchObject({ Authorization: basic('pub', 'priv'), 'Content-Type': 'application/json' });
    expect(JSON.parse(init!.body as string)).toEqual({
      Messages: [
        {
          From: { Email: 'facturas@empresa.com', Name: 'Facturas' },
          To: [{ Email: 'cliente@example.com' }],
          Subject: 'Tu factura de octubre',
          HTMLPart: '<p>Hola</p>',
          CustomID: 'msg_1',
          EventPayload: '{"facturaId":"123"}',
          CustomCampaign: 'facturas',
        },
      ],
    });
  });

  it('maps cc, bcc, replyTo, text, headers, attachments and inline attachments', () => {
    const body = toMailjetRequest(
      {
        ...minimal,
        html: '<img src="cid:logo">',
        cc: [{ address: 'cc@example.com', name: 'Cc' }],
        bcc: [{ address: 'bcc@example.com' }],
        replyTo: { address: 'soporte@empresa.com' },
        headers: { 'X-Custom': '1' },
        attachments: [
          { filename: 'factura.pdf', content: 'abc', contentType: 'application/pdf' },
          { filename: 'raw.bin', content: new Uint8Array([1, 2]) },
          { filename: 'logo.png', content: new Uint8Array([1, 2]), contentType: 'image/png', cid: 'logo' },
        ],
      },
      { messageId: 'm' },
    ) as { Messages: Array<Record<string, unknown>> };
    expect(body.Messages[0]).toMatchObject({
      TextPart: 't',
      Cc: [{ Email: 'cc@example.com', Name: 'Cc' }],
      Bcc: [{ Email: 'bcc@example.com' }],
      ReplyTo: { Email: 'soporte@empresa.com' },
      Headers: { 'X-Custom': '1' },
      Attachments: [
        { Filename: 'factura.pdf', ContentType: 'application/pdf', Base64Content: 'YWJj' },
        { Filename: 'raw.bin', ContentType: 'application/octet-stream', Base64Content: 'AQI=' },
      ],
      InlinedAttachments: [{ Filename: 'logo.png', ContentType: 'image/png', Base64Content: 'AQI=', ContentID: 'logo' }],
    });
  });

  it('sends a template with TemplateID, TemplateLanguage and Variables, and no content', () => {
    const { subject: _s, text: _t, ...base } = minimal;
    const body = toMailjetRequest({ ...base, template: { id: '1234567', variables: { nombre: 'Ana' } } }, { messageId: 'm' }) as {
      Messages: Array<Record<string, unknown>>;
    };
    expect(body.Messages[0]).toMatchObject({ TemplateID: 1234567, TemplateLanguage: true, Variables: { nombre: 'Ana' } });
    expect(body.Messages[0]).not.toHaveProperty('Subject');
    expect(() => toMailjetRequest({ ...base, template: { id: 'welcome' } }, { messageId: 'm' })).toThrow(/numeric/);
    expect(() => toMailjetRequest({ ...minimal, template: { id: '1' } }, { messageId: 'm' })).toThrow(/html or text/);
  });

  it('merges providerOptions into the message and puts root properties at the root', () => {
    const body = toMailjetRequest(
      { ...minimal, providerOptions: { Priority: 3, TrackOpens: 'disabled', DeduplicateCampaign: true, SandboxMode: true } },
      { messageId: 'm' },
    ) as { Messages: Array<Record<string, unknown>>; SandboxMode?: boolean };
    expect(body.Messages[0]).toMatchObject({ Priority: 3, TrackOpens: 'disabled', DeduplicateCampaign: true });
    expect(body.Messages[0]).not.toHaveProperty('SandboxMode');
    expect(body.SandboxMode).toBe(true);
  });

  it('turns on SandboxMode with the option and still returns a result without ids', async () => {
    const fetch = fakeFetch(() =>
      Response.json({ Messages: [{ Status: 'success', To: [{ Email: 'b@example.com', MessageUUID: '', MessageID: 0 }] }] }, { status: 200 }),
    );
    const result = await createRelayo({ email: driver(fetch, { sandbox: true }) }).email.send(minimal);
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string).SandboxMode).toBe(true);
    expect(result).not.toHaveProperty('providerMessageId');
  });

  it('refuses what Mailjet cannot do, before calling it', async () => {
    expect(() => toMailjetRequest({ ...minimal, sendAt: new Date(Date.now() + 1000) }, { messageId: 'm' })).toThrow(/sendAt/);
    expect(() => toMailjetRequest({ ...minimal, tags: ['a', 'b'] }, { messageId: 'm' })).toThrow(/one tag/);
    expect(() => toMailjetRequest(minimal, { messageId: 'x'.repeat(65) })).toThrow(/CustomID/);
    expect(mailjet({ apiKey: 'a', apiSecret: 'b' }).capabilities).toMatchObject({ scheduling: false, templates: true });
    expect(() => mailjet({ apiKey: 'a', apiSecret: '' })).toThrow(/apiSecret/);
    expect(() => mailjet({ apiKey: '', apiSecret: 'b' })).toThrow(/apiKey/);
  });

  const send = (response: () => Response) =>
    createRelayo({ email: driver(fakeFetch(response)) }).email.send(message).catch((e: unknown) => e);

  it.each([
    ['send-0008 sender not validated (403)', 403, { ErrorCode: 'send-0008', StatusCode: 403, ErrorMessage: 'sender not allowed', ErrorRelatedTo: ['From'] }, AuthenticationError],
    ['send-0007 SenderID not validated (403)', 403, { ErrorCode: 'send-0007', StatusCode: 403, ErrorRelatedTo: ['SenderID'] }, AuthenticationError],
    ['mj-0001 suspended key (401)', 401, { ErrorCode: 'mj-0001', StatusCode: 401, ErrorMessage: 'suspended' }, AuthenticationError],
    ['mj-0004 type mismatch (400)', 400, { ErrorCode: 'mj-0004', StatusCode: 400, ErrorRelatedTo: ['HTMLPart'] }, ValidationError],
    ['send-0003 no content (400)', 400, { ErrorCode: 'send-0003', StatusCode: 400 }, ValidationError],
    ['mj-0013 bad recipient address (400)', 400, { ErrorCode: 'mj-0013', StatusCode: 400, ErrorRelatedTo: ['To[0].Email'] }, RejectedError],
    ['mj-0013 bad sender address (400)', 400, { ErrorCode: 'mj-0013', StatusCode: 400, ErrorRelatedTo: ['From.Email'] }, ValidationError],
  ])('maps the per-message error %s', async (_, status, error, expected) => {
    // A single message that fails comes back as 400 in the guide; 200 shows up with partial failures.
    for (const httpStatus of [status, 200]) {
      const result = await send(() => Response.json(failure(error), { status: httpStatus }));
      expect(result).toBeInstanceOf(expected);
      expect(result).toMatchObject({ provider: 'mailjet', raw: { status: httpStatus, errors: [error] } });
      expect((result as ValidationError).retryable).toBe(false);
    }
  });

  it('puts the most actionable error first when there are several', async () => {
    const error = await send(() =>
      Response.json(failure({ ErrorCode: 'mj-0004', StatusCode: 400 }, { ErrorCode: 'send-0008', StatusCode: 403 }), { status: 400 }),
    );
    expect(error).toBeInstanceOf(AuthenticationError);
    expect((error as Error).message).toContain('mj-0004');
    expect((error as Error).message).toContain('send-0008');
  });

  it('maps global errors that come without a Messages array', async () => {
    const malformed = await send(() => Response.json({ ErrorIdentifier: 'x', ErrorCode: 'mj-0002', ErrorMessage: 'Malformed JSON', StatusCode: 400 }, { status: 400 }));
    expect(malformed).toBeInstanceOf(ValidationError);
    expect(malformed).toMatchObject({ message: expect.stringContaining('Malformed JSON') });
    const creds = await send(() => Response.json({ ErrorCode: 'mj-0015', ErrorMessage: 'bad credentials', StatusCode: 401 }, { status: 401 }));
    expect(creds).toBeInstanceOf(AuthenticationError);
  });

  it('maps 429 to RateLimitError (retryAfter when sent) and 5xx or network failures to ProviderUnavailableError', async () => {
    const limited = await send(() => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '7' } }));
    expect(limited).toBeInstanceOf(RateLimitError);
    expect(limited).toMatchObject({ retryAfter: 7, retryable: true });
    expect(await send(() => new Response('slow down', { status: 429 }))).toMatchObject({ retryable: true, retryAfter: undefined });

    const down = await send(() => Response.json({ ErrorIdentifier: 'abc', ErrorMessage: 'Internal error' }, { status: 500 }));
    expect(down).toBeInstanceOf(ProviderUnavailableError);
    expect(down).toMatchObject({ retryable: true, provider: 'mailjet' });
    expect(await send(() => new Response('<html>bad gateway</html>', { status: 502 }))).toBeInstanceOf(ProviderUnavailableError);
    expect(await send(() => Response.json(failure({ ErrorCode: 'x', StatusCode: 500 }), { status: 200 }))).toBeInstanceOf(ProviderUnavailableError);

    const network = fakeFetch(() => {
      throw new TypeError('fetch failed');
    });
    await expect(createRelayo({ email: driver(network) }).email.send(message)).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});

describe('webhook authentication', () => {
  it('accepts the configured basic auth and rejects anything else', async () => {
    const relayo = createRelayo({ email: webhookDriver() });
    await expect(relayo.handleWebhook('email', hook(events.sent))).resolves.toHaveLength(1);
    for (const authorization of [basic('hook', 'wrong'), basic('other', 's3cret'), 'Bearer s3cret', '']) {
      await expect(relayo.handleWebhook('email', hook(events.sent, authorization))).rejects.toThrow(/Invalid webhook signature/);
    }
  });

  it('reads the Authorization header whatever its case', async () => {
    const req = { headers: { Authorization: basic('hook', 's3cret') }, body: events.sent };
    await expect(createRelayo({ email: webhookDriver() }).handleWebhook('email', req)).resolves.toHaveLength(1);
  });

  it('demands credentials unless verification is off', async () => {
    const req = { headers: {}, body: events.sent };
    await expect(createRelayo({ email: mailjet({ apiKey: 'k', apiSecret: 's' }) }).handleWebhook('email', req)).rejects.toThrow(
      /no webhook.username and webhook.password/,
    );
    await expect(
      createRelayo({ email: mailjet({ apiKey: 'k', apiSecret: 's', webhook: { username: 'only' } }) }).handleWebhook('email', req),
    ).rejects.toThrow(/no webhook.username and webhook.password/);
    await expect(
      createRelayo({ email: mailjet({ apiKey: 'k', apiSecret: 's', webhook: { verifySignature: false } }) }).handleWebhook('email', req),
    ).resolves.toHaveLength(1);
  });
});

describe('webhook events', () => {
  const handle = async (body: unknown) => createRelayo({ email: webhookDriver() }).handleWebhook('email', hook(body));

  it('maps sent with the stable id, CustomID, metadata from Payload and the timestamp', async () => {
    const [event] = await handle(events.sent);
    expect(event).toMatchObject({
      id: `${GUID}:sent:api@mailjet.com:1433333949:`,
      type: 'delivered',
      channel: 'email',
      provider: 'mailjet',
      messageId: 'helloworld',
      providerMessageId: GUID,
      recipient: 'api@mailjet.com',
      timestamp: new Date(1433333949 * 1000),
      metadata: { facturaId: '123' },
      raw: events.sent,
    });
  });

  it.each([
    ['open', 'opened'],
    ['spam', 'complained'],
    ['unsub', 'unsubscribed'],
  ])('maps %s to %s', async (fixture, type) => {
    const [event] = await handle(events[fixture]);
    expect(event).toMatchObject({ type, messageId: 'helloworld', raw: events[fixture] });
    expect(event).not.toHaveProperty('metadata');
  });

  it('keeps the clicked url', async () => {
    const [event] = await handle(events.click);
    expect(event).toMatchObject({ type: 'clicked', url: 'https://mailjet.com' });
  });

  it('maps the documented bounce to a hard user_unknown with its diagnostic', async () => {
    const [event] = await handle(events.bounce);
    expect(event).toMatchObject({
      type: 'bounced',
      bounceType: 'hard',
      reason: 'user_unknown',
      diagnostic: events.bounce!.comment,
      recipient: 'bounce@mailjet.com',
    });
  });

  const bounce = async (patch: Record<string, unknown>) => (await handle({ ...events.bounce, ...patch }))[0];

  it.each([
    ['recipient', 'mailbox inactive', true, 'hard', 'mailbox_disabled'],
    ['recipient', 'quota exceeded', false, 'soft', 'mailbox_full'],
    ['domain', 'invalid domain', true, 'hard', 'domain_invalid'],
    ['domain', 'no mail host', true, 'hard', 'domain_invalid'],
    ['domain', 'typofix', true, 'hard', 'domain_invalid'],
    ['domain', 'relay/access denied', true, 'block', 'policy_block'],
    ['domain', 'greylisted', false, 'soft', 'temporary_failure'],
    ['content', 'bad or empty template', true, 'block', 'content_rejected'],
    ['content', 'error in template language', true, 'block', 'content_rejected'],
    ['spam', 'sender blocked', true, 'block', 'reputation_block'],
    ['spam', 'content blocked', true, 'block', 'content_rejected'],
    ['spam', 'policy issue', true, 'block', 'policy_block'],
    ['system', 'system issue', false, 'soft', 'temporary_failure'],
    ['system', 'protocol issue', false, 'soft', 'temporary_failure'],
    ['system', 'connection issue', false, 'soft', 'temporary_failure'],
  ])('classifies %s / %s (hard_bounce %s) as %s %s', async (related, error, hard, bounceType, reason) => {
    expect(await bounce({ error_related_to: related, error, hard_bounce: hard })).toMatchObject({ bounceType, reason });
  });

  it('does not make a hard bounce of a non-permanent failure, nor of a sender-side one', async () => {
    expect(await bounce({ error: 'user unknown', hard_bounce: false })).toMatchObject({ bounceType: 'soft', reason: 'user_unknown' });
    // Unlisted value in a sender-side group, with a diagnostic that would read as a bad address.
    expect(
      await bounce({ error_related_to: 'spam', error: 'something new', comment: '550 5.1.1 user unknown', hard_bounce: true }),
    ).toMatchObject({ bounceType: 'block' });
    // Unlisted value in the recipient group falls back to classifyBounce on the comment.
    expect(await bounce({ error: 'something new', comment: '550 5.1.1 <x@y.z>: Recipient address rejected', hard_bounce: true })).toMatchObject({
      bounceType: 'hard',
      reason: 'user_unknown',
      smtpCode: 550,
      enhancedCode: '5.1.1',
    });
  });

  it('maps blocked to rejected, with the reason Mailjet gives', async () => {
    const [event] = await handle(events.blocked);
    expect(event).toMatchObject({ type: 'rejected', reason: 'invalid_recipient', diagnostic: 'recipient: user unknown' });
    const blocked = (error: string, related = 'mailjet') => handle({ ...events.blocked, error_related_to: related, error });
    expect((await blocked('preblocked'))[0]).toMatchObject({ reason: 'suppressed' });
    expect((await blocked('blacklisted', 'recipient'))[0]).toMatchObject({ reason: 'suppressed' });
    expect((await blocked('content blocked', 'spam'))[0]).toMatchObject({ reason: 'content_rejected' });
    expect((await blocked('duplicate in campaign'))[0]).toMatchObject({ reason: 'unknown' });
  });

  it('accepts grouped events (an array) and ignores unknown ones', async () => {
    const result = await handle([events.sent, events.open, { event: 'something_new', time: 1, email: 'a@b.c' }, events.click]);
    expect(result.map((e) => e.type)).toEqual(['delivered', 'opened', 'clicked']);
    await expect(handle({ event: 'something_new', time: 1 })).resolves.toEqual([]);
  });

  it('gives the same event the same id and different events different ids', async () => {
    const a = (await handle(events.click))[0]!;
    const b = (await handle(events.click))[0]!;
    const other = (await handle({ ...events.click, url: 'https://mailjet.com/other' }))[0]!;
    expect(a.id).toBe(b.id);
    expect(other.id).not.toBe(a.id);
    expect((await handle(events.open))[0]!.id).not.toBe((await handle({ ...events.open, time: 1433103520 }))[0]!.id);
  });

  it('falls back to the numeric MessageID when there is no GUID or CustomID', async () => {
    const raw = '{"event":"open","time":1433103519,"MessageID":1942177739619,"email":"a@b.c","CustomID":"","Payload":"not json"}';
    const [event] = await createRelayo({ email: webhookDriver() }).handleWebhook('email', {
      headers: { authorization: basic('hook', 's3cret') },
      body: JSON.parse(raw),
      rawBody: raw,
    });
    expect(event).toMatchObject({ messageId: '1942177739619', providerMessageId: '1942177739619' });
    expect(event).not.toHaveProperty('metadata');
  });

  it('rejects payloads that are not Mailjet events', async () => {
    await expect(handle({ hello: 'world' })).rejects.toThrow(/Unrecognized Mailjet webhook payload/);
    await expect(handle([])).rejects.toThrow(/Unrecognized Mailjet webhook payload/);
    await expect(
      createRelayo({ email: webhookDriver() }).handleWebhook('email', { headers: { authorization: basic('hook', 's3cret') }, body: null, rawBody: 'not json' }),
    ).rejects.toThrow(/not valid JSON/);
  });
});

describe('end to end', () => {
  it('sends through createRelayo and maps the delivery webhook back to the same messageId and metadata', async () => {
    const fetch = fakeFetch(() => Response.json(success(), { status: 201 }));
    const relayo = createRelayo({
      email: mailjet({ apiKey: 'pub', apiSecret: 'priv', fetch, webhook: { username: 'hook', password: 's3cret' } }),
      generateId: () => 'msg_e2e',
    });
    const handler = vi.fn();
    relayo.on('delivered', handler);

    const sent = await relayo.email.send(message);
    const body = JSON.parse(fetch.mock.calls[0]![1]!.body as string) as { Messages: Array<{ CustomID: string; EventPayload: string }> };
    // What Mailjet would echo back on the event webhook for that message.
    const event = {
      event: 'sent',
      time: 1433333949,
      MessageID: 70650219165027410,
      Message_GUID: sent.providerMessageId,
      email: 'cliente@example.com',
      CustomID: body.Messages[0]!.CustomID,
      Payload: body.Messages[0]!.EventPayload,
      smtp_reply: 'sent (250 2.0.0 OK)',
    };
    const [mapped] = await relayo.handleWebhook('email', hook(event));

    expect(mapped).toMatchObject({
      type: 'delivered',
      messageId: sent.messageId,
      providerMessageId: sent.providerMessageId,
      recipient: 'cliente@example.com',
      metadata: { facturaId: '123' },
    });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
