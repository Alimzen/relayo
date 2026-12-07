import {
  AuthenticationError,
  createRelayo,
  ProviderUnavailableError,
  RateLimitError,
  RejectedError,
  ValidationError,
  WebhookVerificationError,
  type RelayoEvent,
} from '@alimzen/relayo';
import { describe, expect, it, vi } from 'vitest';
import { setWebhook, telegram, toEvents, verifySecretToken } from '../src/index.js';

const TOKEN = '123456:ABC-DEF';
const SECRET = 'secret_token-1';
const CHAT = '123456789';

type Handler = (method: string, body: Record<string, any>, url: string) => Response;
const fakeFetch = (handler: Handler) =>
  vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    return handler(href.split('/').pop()!, JSON.parse(init!.body as string), href);
  });
const ok = (messageId = 7, chatId: number = 123456789) => Response.json({ ok: true, result: { message_id: messageId, chat: { id: chatId, type: 'private' }, date: 1750263773 } });
const apiError = (status: number, description: string, parameters?: Record<string, unknown>) =>
  Response.json({ ok: false, error_code: status, description, ...(parameters && { parameters }) }, { status });

const driver = (fetch: typeof globalThis.fetch, extra = {}) => telegram({ botToken: TOKEN, webhook: { secretToken: SECRET }, fetch, ...extra });
const send = (fetch: ReturnType<typeof fakeFetch>, message: Record<string, unknown>, extra = {}) =>
  createRelayo({ telegram: driver(fetch, extra), generateId: () => 'msg_1' }).telegram.send({ to: { address: CHAT }, ...message } as never);
const sentBody = (fetch: ReturnType<typeof fakeFetch>, call = 0) => JSON.parse(fetch.mock.calls[call]![1]!.body as string) as Record<string, any>;
const sentUrl = (fetch: ReturnType<typeof fakeFetch>, call = 0) => String(fetch.mock.calls[call]![0]);

const myChatMember = (status: string, extra: Record<string, unknown> = {}) => ({
  update_id: 900001,
  my_chat_member: {
    chat: { id: 123456789, first_name: 'Ana', type: 'private' },
    from: { id: 123456789, is_bot: false, first_name: 'Ana' },
    date: 1750263773,
    old_chat_member: { user: { id: 555, is_bot: true, first_name: 'Shop' }, status: 'member' },
    new_chat_member: { user: { id: 555, is_bot: true, first_name: 'Shop' }, status },
    ...extra,
  },
});
const hook = (update: unknown, headers: Record<string, string> = { 'X-Telegram-Bot-Api-Secret-Token': SECRET }) => ({
  headers,
  body: update,
  rawBody: JSON.stringify(update),
});

describe('telegram driver: sending', () => {
  it('sends text to sendMessage with the token in the path and a numeric chat id', async () => {
    const fetch = fakeFetch(() => ok(7));
    const result = await send(fetch, { body: 'Hola', metadata: { userId: '42' } });

    expect(result).toMatchObject({ messageId: 'msg_1', providerMessageId: '123456789:7', provider: 'telegram', status: 'sent' });
    expect(sentUrl(fetch)).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(fetch.mock.calls[0]![1]!.headers).toMatchObject({ 'Content-Type': 'application/json' });
    expect(sentBody(fetch)).toEqual({ chat_id: 123456789, text: 'Hola' });
  });

  it('keeps @channelusername and negative group ids', async () => {
    const fetch = fakeFetch(() => ok());
    await createRelayo({ telegram: driver(fetch) }).telegram.send({ to: [{ address: '@mychannel' }, { address: '-1001234567890' }], body: 'Hi' });
    expect(sentBody(fetch, 0).chat_id).toBe('@mychannel');
    expect(sentBody(fetch, 1).chat_id).toBe(-1001234567890);
  });

  it('honours baseUrl without a trailing slash', async () => {
    const fetch = fakeFetch(() => ok());
    await send(fetch, { body: 'Hi' }, { baseUrl: 'http://localhost:8081/' });
    expect(sentUrl(fetch)).toBe(`http://localhost:8081/bot${TOKEN}/sendMessage`);
  });

  it.each([
    ['html', 'HTML'],
    ['markdown', 'MarkdownV2'],
  ])('maps format %s to parse_mode %s', async (format, parseMode) => {
    const fetch = fakeFetch(() => ok());
    await send(fetch, { body: '<b>Hi</b>', format });
    expect(sentBody(fetch)).toEqual({ chat_id: 123456789, text: '<b>Hi</b>', parse_mode: parseMode });
  });

  it('sends no parse_mode for text format', async () => {
    const fetch = fakeFetch(() => ok());
    await send(fetch, { body: 'a_b*c', format: 'text' });
    expect(sentBody(fetch)).not.toHaveProperty('parse_mode');
  });

  it.each([
    ['image', 'sendPhoto', 'photo'],
    ['document', 'sendDocument', 'document'],
    ['video', 'sendVideo', 'video'],
    ['audio', 'sendAudio', 'audio'],
  ])('sends %s media through %s', async (type, method, field) => {
    const fetch = fakeFetch(() => ok());
    await send(fetch, { media: { type, url: 'https://example.com/f.bin' } });
    expect(sentUrl(fetch)).toBe(`https://api.telegram.org/bot${TOKEN}/${method}`);
    expect(sentBody(fetch)).toEqual({ chat_id: 123456789, [field]: 'https://example.com/f.bin' });
  });

  it('puts the caption and parse_mode on media, and never sends filename', async () => {
    const fetch = fakeFetch(() => ok());
    await send(fetch, { media: { type: 'document', url: 'https://example.com/i.pdf', caption: '<b>Invoice</b>', filename: 'invoice.pdf' }, format: 'html' });
    expect(sentBody(fetch)).toEqual({ chat_id: 123456789, document: 'https://example.com/i.pdf', caption: '<b>Invoice</b>', parse_mode: 'HTML' });
  });

  it('merges providerOptions into the body', async () => {
    const fetch = fakeFetch(() => ok());
    await send(fetch, { body: 'Hi', providerOptions: { disable_notification: true, protect_content: true, reply_markup: { inline_keyboard: [[{ text: 'Go', url: 'https://example.com' }]] } } });
    expect(sentBody(fetch)).toEqual({
      chat_id: 123456789,
      text: 'Hi',
      disable_notification: true,
      protect_content: true,
      reply_markup: { inline_keyboard: [[{ text: 'Go', url: 'https://example.com' }]] },
    });
  });

  it('declares its capabilities and channel', () => {
    const d = telegram({ botToken: TOKEN });
    expect(d).toMatchObject({ name: 'telegram', channel: 'telegram', capabilities: { batch: false, attachments: false, scheduling: false, tracking: false, webhooks: true, templates: false } });
    expect(telegram({ botToken: TOKEN, name: 'tg-alerts' }).name).toBe('tg-alerts');
    expect(() => telegram({ botToken: '' })).toThrow(ValidationError);
  });
});

describe('telegram driver: errors', () => {
  const failWith = (response: () => Response, message: Record<string, unknown> = { body: 'Hi' }) => send(fakeFetch(response), message).then(() => undefined, (e: unknown) => e);

  it('maps 401 to AuthenticationError (not retryable)', async () => {
    const error = await failWith(() => apiError(401, 'Unauthorized'));
    expect(error).toBeInstanceOf(AuthenticationError);
    expect((error as AuthenticationError).retryable).toBe(false);
  });

  it('maps 429 to RateLimitError with retryAfter from parameters', async () => {
    const error = (await failWith(() => apiError(429, 'Too Many Requests: retry after 17', { retry_after: 17 }))) as RateLimitError;
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.retryAfter).toBe(17);
    expect(error.retryable).toBe(true);
  });

  it('falls back to the Retry-After header on a 429', async () => {
    const error = (await failWith(() => new Response('{"ok":false,"error_code":429,"description":"Too Many Requests"}', { status: 429, headers: { 'retry-after': '3' } }))) as RateLimitError;
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.retryAfter).toBe(3);
  });

  it('maps 5xx to ProviderUnavailableError (retryable)', async () => {
    const error = await failWith(() => apiError(502, 'Bad Gateway'));
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect((error as ProviderUnavailableError).retryable).toBe(true);
  });

  it('maps a non-JSON 5xx page to ProviderUnavailableError', async () => {
    expect(await failWith(() => new Response('<html>boom</html>', { status: 503 }))).toBeInstanceOf(ProviderUnavailableError);
  });

  it('maps network failures and timeouts to ProviderUnavailableError', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(send(fetch as never, { body: 'Hi' })).rejects.toBeInstanceOf(ProviderUnavailableError);
    const slow = vi.fn(async (_url: unknown, init?: RequestInit) => {
      await new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
      return ok();
    });
    await expect(send(slow as never, { body: 'Hi' }, { timeoutMs: 10 })).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it.each([
    'Forbidden: bot was blocked by the user',
    'Forbidden: user is deactivated',
    'Forbidden: bot was kicked from the group chat',
    "Forbidden: bot can't initiate conversation with a user",
  ])('maps 403 "%s" to RejectedError (not retryable)', async (description) => {
    const error = await failWith(() => apiError(403, description));
    expect(error).toBeInstanceOf(RejectedError);
    expect((error as RejectedError).retryable).toBe(false);
    expect((error as Error).message).toContain(description);
  });

  it.each(['Bad Request: chat not found', 'Bad Request: user not found'])('maps 400 "%s" to RejectedError', async (description) => {
    expect(await failWith(() => apiError(400, description))).toBeInstanceOf(RejectedError);
  });

  it('maps a group upgraded to a supergroup to RejectedError carrying the new id', async () => {
    const error = (await failWith(() => apiError(400, 'Bad Request: group chat was upgraded to a supergroup chat', { migrate_to_chat_id: -1001234567890 }))) as RejectedError;
    expect(error).toBeInstanceOf(RejectedError);
    expect(error.message).toContain('-1001234567890');
    expect(JSON.stringify(error.raw)).toContain('-1001234567890');
  });

  it.each([
    "Bad Request: can't parse entities: Can't find end of the entity starting at byte offset 4",
    'Bad Request: message is too long',
    'Bad Request: wrong file identifier/HTTP URL specified',
    'Bad Request: failed to get HTTP URL content',
  ])('maps 400 "%s" to ValidationError', async (description) => {
    const error = await failWith(() => apiError(400, description));
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).retryable).toBe(false);
  });

  it('never leaks the bot token in errors, raw or causes', async () => {
    const cases = [
      () => apiError(401, `Unauthorized for /bot${TOKEN}/sendMessage`),
      () => apiError(400, `Bad Request: bad ${TOKEN}`),
      () => apiError(429, 'Too Many Requests', { retry_after: 1 }),
      () => apiError(403, 'Forbidden: bot was blocked by the user'),
      () => new Response(`upstream ${TOKEN} exploded`, { status: 500 }),
    ];
    for (const make of cases) {
      const error = await failWith(make);
      expect(error).toBeInstanceOf(Error);
      expect(JSON.stringify({ message: (error as Error).message, raw: (error as any).raw, cause: (error as any).cause })).not.toContain(TOKEN);
    }
    const network = vi.fn(async (url: string | URL | Request) => {
      throw new TypeError(`fetch failed for ${String(url)}`, { cause: new Error(String(url)) });
    });
    const error = (await send(network as never, { body: 'Hi' }).catch((e: unknown) => e)) as ProviderUnavailableError;
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error.message).not.toContain(TOKEN);
    expect(error.cause).toBeUndefined();
  });
});

describe('telegram driver: several recipients', () => {
  const many = (fetch: ReturnType<typeof fakeFetch>) =>
    createRelayo({ telegram: driver(fetch), generateId: () => 'msg_1' }).telegram.send({ to: [{ address: '111' }, { address: '222' }, { address: '333' }], body: 'Hi' });

  it('skips rejected chats and reports them', async () => {
    const fetch = fakeFetch((_m, body) => (body.chat_id === 222 ? apiError(403, 'Forbidden: bot was blocked by the user') : ok(5, body.chat_id)));
    const result = await many(fetch);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(result.rejectedRecipients).toEqual(['222']);
    expect(result.providerMessageId).toBe('111:5');
  });

  it('throws when every recipient was rejected', async () => {
    const fetch = fakeFetch(() => apiError(403, 'Forbidden: bot was blocked by the user'));
    await expect(many(fetch)).rejects.toBeInstanceOf(RejectedError);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('stops on a non-rejection error', async () => {
    const fetch = fakeFetch((_m, body) => (body.chat_id === 222 ? apiError(429, 'Too Many Requests', { retry_after: 2 }) : ok()));
    await expect(many(fetch)).rejects.toBeInstanceOf(RateLimitError);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('has no rejectedRecipients when all succeed', async () => {
    const result = await many(fakeFetch(() => ok()));
    expect(result).not.toHaveProperty('rejectedRecipients');
  });
});

describe('telegram driver: webhook verification', () => {
  const d = driver(fakeFetch(() => ok()));
  const req = (headers: Record<string, string | string[] | undefined>) => ({ headers, body: {} });

  it('accepts the right secret token, in any header case', () => {
    expect(d.verifyWebhook!(req({ 'X-Telegram-Bot-Api-Secret-Token': SECRET }))).toBe(true);
    expect(d.verifyWebhook!(req({ 'x-telegram-bot-api-secret-token': [SECRET] }))).toBe(true);
  });

  it('rejects a wrong, empty or missing token', () => {
    expect(d.verifyWebhook!(req({ 'x-telegram-bot-api-secret-token': 'nope' }))).toBe(false);
    expect(d.verifyWebhook!(req({ 'x-telegram-bot-api-secret-token': SECRET + 'x' }))).toBe(false);
    expect(d.verifyWebhook!(req({ 'x-telegram-bot-api-secret-token': '' }))).toBe(false);
    expect(d.verifyWebhook!(req({}))).toBe(false);
    expect(verifySecretToken(req({}), SECRET)).toBe(false);
  });

  it('throws a clear error when no secretToken is configured', () => {
    const bare = telegram({ botToken: TOKEN });
    expect(() => bare.verifyWebhook!(req({}))).toThrow(ValidationError);
    expect(() => bare.verifyWebhook!(req({}))).toThrow(/secretToken/);
  });

  it('accepts anything with verifySignature false', () => {
    expect(telegram({ botToken: TOKEN, webhook: { verifySignature: false } }).verifyWebhook!(req({}))).toBe(true);
  });
});

describe('telegram driver: events', () => {
  const parse = (update: unknown) => telegram({ botToken: TOKEN, webhook: { secretToken: SECRET } }).parseWebhook!(hook(update)) as RelayoEvent[];

  it.each(['kicked', 'left'])('turns the bot becoming %s into unsubscribed', (status) => {
    const update = myChatMember(status);
    const events = parse(update);
    expect(events).toEqual([
      {
        id: 'telegram:900001',
        type: 'unsubscribed',
        channel: 'telegram',
        provider: 'telegram',
        messageId: '',
        recipient: '123456789',
        timestamp: new Date(1750263773 * 1000),
        raw: update,
      },
    ]);
  });

  it('uses the chat id of groups as the recipient', () => {
    const update = myChatMember('kicked', { chat: { id: -1001234567890, title: 'Team', type: 'supergroup' } });
    expect(parse(update)[0]!.recipient).toBe('-1001234567890');
  });

  it('emits nothing when the bot is unblocked or promoted', () => {
    expect(parse({ ...myChatMember('member'), update_id: 2 })).toEqual([]);
    expect(parse({ ...myChatMember('administrator'), update_id: 3 })).toEqual([]);
  });

  it('ignores messages, callback queries, edits and other updates', () => {
    expect(parse({ update_id: 10, message: { message_id: 1, chat: { id: 123456789 }, text: 'hi' } })).toEqual([]);
    expect(parse({ update_id: 11, callback_query: { id: 'x', data: 'y' } })).toEqual([]);
    expect(parse({ update_id: 12, edited_message: { message_id: 1 } })).toEqual([]);
    expect(parse({ update_id: 13, my_chat_member: { chat: { id: 1 } } })).toEqual([]);
  });

  it('reads string and bytes bodies, and refuses payloads that are not updates', () => {
    const d = telegram({ botToken: TOKEN, webhook: { secretToken: SECRET } });
    const raw = JSON.stringify(myChatMember('kicked'));
    expect(d.parseWebhook!({ headers: {}, body: undefined, rawBody: new TextEncoder().encode(raw) })).toHaveLength(1);
    expect(() => d.parseWebhook!({ headers: {}, body: { hello: 'world' } })).toThrow(ValidationError);
    expect(toEvents({ update_id: 1 }, 'telegram')).toEqual([]);
  });
});

describe('setWebhook', () => {
  it('registers the url with the secret and only my_chat_member updates', async () => {
    const fetch = fakeFetch(() => Response.json({ ok: true, result: true, description: 'Webhook was set' }));
    const result = await setWebhook({ botToken: TOKEN, url: 'https://app.example.com/hooks/telegram', secretToken: SECRET, dropPendingUpdates: true, fetch });
    expect(result).toBe(true);
    expect(sentUrl(fetch)).toBe(`https://api.telegram.org/bot${TOKEN}/setWebhook`);
    expect(sentBody(fetch)).toEqual({ url: 'https://app.example.com/hooks/telegram', secret_token: SECRET, allowed_updates: ['my_chat_member'], drop_pending_updates: true });
  });

  it('omits drop_pending_updates by default and honours baseUrl', async () => {
    const fetch = fakeFetch(() => Response.json({ ok: true, result: true }));
    await setWebhook({ botToken: TOKEN, url: 'https://app.example.com/h', secretToken: SECRET, baseUrl: 'http://localhost:8081', fetch });
    expect(sentUrl(fetch)).toBe(`http://localhost:8081/bot${TOKEN}/setWebhook`);
    expect(sentBody(fetch)).not.toHaveProperty('drop_pending_updates');
  });

  it('strips the token from errors', async () => {
    const fetch = fakeFetch(() => apiError(401, `Unauthorized ${TOKEN}`));
    const error = (await setWebhook({ botToken: TOKEN, url: 'https://app.example.com/h', secretToken: SECRET, fetch }).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(JSON.stringify({ m: error.message, raw: (error as any).raw })).not.toContain(TOKEN);
    const network = vi.fn(async (url: string | URL | Request) => {
      throw new TypeError(`fetch failed ${String(url)}`);
    });
    const down = (await setWebhook({ botToken: TOKEN, url: 'https://app.example.com/h', secretToken: SECRET, fetch: network as never }).catch((e: unknown) => e)) as Error;
    expect(down).toBeInstanceOf(ProviderUnavailableError);
    expect(down.message).not.toContain(TOKEN);
  });

  it('validates the url and the secret token locally', async () => {
    const fetch = fakeFetch(() => Response.json({ ok: true, result: true }));
    await expect(setWebhook({ botToken: TOKEN, url: 'http://app.example.com/h', secretToken: SECRET, fetch })).rejects.toBeInstanceOf(ValidationError);
    await expect(setWebhook({ botToken: TOKEN, url: 'https://app.example.com/h', secretToken: 'has space', fetch })).rejects.toBeInstanceOf(ValidationError);
    await expect(setWebhook({ botToken: TOKEN, url: 'https://app.example.com/h', secretToken: '', fetch })).rejects.toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('createRelayo({ telegram })', () => {
  it('sends, then turns a my_chat_member webhook into an unsubscribed event', async () => {
    const fetch = fakeFetch(() => ok(9));
    const relayo = createRelayo({ telegram: driver(fetch), generateId: () => 'msg_1' });
    const seen: RelayoEvent[] = [];
    relayo.on('unsubscribed', (event) => void seen.push(event));

    const result = await relayo.telegram.send({ to: { address: CHAT }, body: 'Order shipped' });
    expect(result).toMatchObject({ messageId: 'msg_1', providerMessageId: '123456789:9' });

    const events = await relayo.handleWebhook('telegram', hook(myChatMember('kicked')));
    expect(events).toHaveLength(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: 'unsubscribed', channel: 'telegram', recipient: CHAT, provider: 'telegram' });

    const none = await relayo.handleWebhook('telegram', hook(myChatMember('member')));
    expect(none).toEqual([]);
    expect(seen).toHaveLength(1);
  });

  it('refuses a webhook with the wrong secret token', async () => {
    const relayo = createRelayo({ telegram: driver(fakeFetch(() => ok())) });
    await expect(relayo.handleWebhook('telegram', hook(myChatMember('kicked'), { 'x-telegram-bot-api-secret-token': 'wrong' }))).rejects.toBeInstanceOf(WebhookVerificationError);
  });

  it('validates messages before sending (chat ids, caption without body)', async () => {
    const fetch = fakeFetch(() => ok());
    const relayo = createRelayo({ telegram: driver(fetch) });
    await expect(relayo.telegram.send({ to: { address: '+34600000000' }, body: 'Hi' })).rejects.toBeInstanceOf(ValidationError);
    await expect(relayo.telegram.send({ to: { address: CHAT }, body: 'x'.repeat(4097) })).rejects.toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });
});
