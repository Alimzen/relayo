import { createHash, timingSafeEqual } from 'node:crypto';
import {
  AuthenticationError,
  ProviderUnavailableError,
  RateLimitError,
  RejectedError,
  ValidationError,
  type Driver,
  type RelayoError,
  type RelayoEvent,
  type SendResult,
  type TelegramMessage,
  type WebhookRequest,
} from '@alimzen/relayo';

export const DEFAULT_BASE_URL = 'https://api.telegram.org';
/** Header Telegram adds to every webhook request when `secret_token` was given to `setWebhook`. */
export const SECRET_TOKEN_HEADER = 'x-telegram-bot-api-secret-token';
/** `secret_token` of `setWebhook`: 1-256 characters, only A-Z, a-z, 0-9, `_` and `-`. */
const SECRET_TOKEN_RE = /^[A-Za-z0-9_-]{1,256}$/;

export interface TelegramWebhookOptions {
  /** The `secret_token` given to `setWebhook`. Required unless `verifySignature` is false. */
  secretToken?: string;
  /** Set to false to accept webhooks without checking the secret token. Default true. */
  verifySignature?: boolean;
}

export interface TelegramDriverOptions {
  /** Bot token from @BotFather, `123456:ABC-DEF…`. It travels in the URL path; the driver never puts it in errors. */
  botToken: string;
  /** Default `https://api.telegram.org`. */
  baseUrl?: string;
  /** Request timeout in milliseconds. Default 30 000. */
  timeoutMs?: number;
  /** Provider name reported in results, events and errors. Defaults to `"telegram"`. */
  name?: string;
  webhook?: TelegramWebhookOptions;
  fetch?: typeof fetch;
}

interface TelegramResponse {
  ok?: boolean;
  result?: unknown;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

const PARSE_MODES = { html: 'HTML', markdown: 'MarkdownV2' } as const;
const MEDIA_METHODS = {
  image: { method: 'sendPhoto', field: 'photo' },
  document: { method: 'sendDocument', field: 'document' },
  video: { method: 'sendVideo', field: 'video' },
  audio: { method: 'sendAudio', field: 'audio' },
} as const;

/**
 * Telegram Bot API driver. One request per recipient (`sendMessage`, or `sendPhoto`, `sendDocument`,
 * `sendVideo`, `sendAudio` for `media`).
 *
 * Telegram has no custom field to carry Relayo's message id and sends no delivery or read receipts: the
 * `SendResult` is the only delivery signal, and the webhook only reports that the bot was blocked or removed.
 * `providerOptions` are merged into the request body (`disable_notification`, `protect_content`,
 * `reply_markup`, even `parse_mode`).
 */
export function telegram(options: TelegramDriverOptions): Driver<TelegramMessage> {
  if (!options.botToken) throw new ValidationError('telegram() needs a botToken');
  const name = options.name ?? 'telegram';
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
  const doFetch = options.fetch ?? globalThis.fetch;
  const webhook = options.webhook ?? {};
  const timeoutMs = options.timeoutMs ?? 30_000;

  return {
    name,
    channel: 'telegram',
    capabilities: { batch: false, attachments: false, scheduling: false, tracking: false, webhooks: true, templates: false },

    async send(message, context) {
      const recipients = (Array.isArray(message.to) ? message.to : [message.to]).map((r) => r.address);
      const parseMode = message.format ? PARSE_MODES[message.format as keyof typeof PARSE_MODES] : undefined;
      const { method, content } = toContent(message, parseMode);
      const ids: string[] = [];
      const rejected: string[] = [];
      let lastError: RelayoError | undefined;

      for (const address of recipients) {
        const body = { chat_id: toChatId(address), ...content, ...message.providerOptions };
        let data: TelegramResponse;
        try {
          data = await callApi({ baseUrl, botToken: options.botToken, method, body, doFetch, timeoutMs, provider: name });
        } catch (error) {
          // A chat that blocked the bot or does not exist only affects that recipient; anything else stops the send.
          if (!(error instanceof RejectedError) || recipients.length === 1) throw error;
          rejected.push(address);
          lastError = error;
          continue;
        }
        const id = providerMessageId(data.result);
        if (id) ids.push(id);
      }

      if (!ids.length && lastError) throw lastError;
      const result: SendResult = { messageId: context.messageId, provider: name, status: 'sent' };
      if (ids[0]) result.providerMessageId = ids[0];
      if (rejected.length) result.rejectedRecipients = rejected;
      return result;
    },

    verifyWebhook(req) {
      if (webhook.verifySignature === false) return true;
      if (!webhook.secretToken) {
        throw new ValidationError(
          `Driver "${name}" has no webhook.secretToken; pass the secret_token given to setWebhook or set webhook.verifySignature to false`,
          { provider: name },
        );
      }
      return verifySecretToken(req, webhook.secretToken);
    },

    parseWebhook(req) {
      const body = readBody(req);
      if (!isObject(body) || typeof body.update_id !== 'number') {
        throw new ValidationError('Unrecognized Telegram update', { provider: name, raw: body });
      }
      return toEvents(body as unknown as TelegramUpdate, name);
    },
  };
}

export interface SetWebhookOptions {
  botToken: string;
  /** Public HTTPS URL of your webhook endpoint. */
  url: string;
  /** Sent back by Telegram in `X-Telegram-Bot-Api-Secret-Token`: 1-256 characters of A-Z, a-z, 0-9, `_`, `-`. */
  secretToken: string;
  baseUrl?: string;
  /** Drop the updates Telegram has queued for the bot. */
  dropPendingUpdates?: boolean;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/**
 * Registers the webhook with the secret token and `allowed_updates: ['my_chat_member']`, the only update the
 * driver turns into events. Returns the Bot API result (`true`). Errors never contain the bot token.
 */
export async function setWebhook(options: SetWebhookOptions): Promise<unknown> {
  if (!options.botToken) throw new ValidationError('setWebhook() needs a botToken');
  if (!/^https:\/\//i.test(options.url ?? '')) throw new ValidationError('Telegram webhooks need an https URL');
  if (!SECRET_TOKEN_RE.test(options.secretToken ?? '')) {
    throw new ValidationError('Telegram secretToken is 1-256 characters of A-Z, a-z, 0-9, "_" and "-"');
  }
  const data = await callApi({
    baseUrl: (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, ''),
    botToken: options.botToken,
    method: 'setWebhook',
    body: {
      url: options.url,
      secret_token: options.secretToken,
      allowed_updates: ['my_chat_member'],
      ...(options.dropPendingUpdates !== undefined && { drop_pending_updates: options.dropPendingUpdates }),
    },
    doFetch: options.fetch ?? globalThis.fetch,
    timeoutMs: options.timeoutMs ?? 30_000,
    provider: 'telegram',
  });
  return data.result;
}

/** `chat_id` of a request: numeric ids as numbers (they fit in 52 bits), `@channelusername` as is. */
function toChatId(address: string): number | string {
  const id = Number(address);
  return /^-?\d+$/.test(address) && Number.isSafeInteger(id) ? id : address;
}

/** The Bot API method and its content fields; the caption or text carries `parse_mode` only when a format is set. */
function toContent(message: TelegramMessage, parseMode: string | undefined): { method: string; content: Record<string, unknown> } {
  const mode = parseMode === undefined ? {} : { parse_mode: parseMode };
  if (message.media) {
    const { type, url, caption } = message.media;
    const { method, field } = MEDIA_METHODS[type];
    // The Bot API has no way to name a file sent by URL: `media.filename` is not sent.
    return { method, content: { [field]: url, ...(caption !== undefined && { caption, ...mode }) } };
  }
  return { method: 'sendMessage', content: { text: message.body ?? '', ...mode } };
}

function providerMessageId(result: unknown): string | undefined {
  if (!isObject(result) || typeof result.message_id !== 'number') return undefined;
  const chat = result.chat;
  const chatId = isObject(chat) && (typeof chat.id === 'number' || typeof chat.id === 'string') ? chat.id : undefined;
  return chatId === undefined ? String(result.message_id) : `${chatId}:${result.message_id}`;
}

interface CallOptions {
  baseUrl: string;
  botToken: string;
  method: string;
  body: Record<string, unknown>;
  doFetch: typeof fetch;
  timeoutMs: number;
  provider: string;
}

/** POSTs a Bot API method. Throws Relayo errors; every message is scrubbed of the bot token. */
async function callApi(call: CallOptions): Promise<TelegramResponse> {
  const { botToken, provider } = call;
  let response: Response;
  try {
    response = await call.doFetch(`${call.baseUrl}/bot${botToken}/${call.method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(call.body),
      signal: AbortSignal.timeout(call.timeoutMs),
    });
  } catch (error) {
    // No `cause`: network errors may carry the request URL, which contains the token.
    throw new ProviderUnavailableError(`Telegram request failed: ${redact((error as Error).message, botToken)}`, { provider });
  }
  const text = await response.text().catch(() => '');
  let data: TelegramResponse = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (isObject(parsed)) data = parsed as TelegramResponse;
  } catch {
    // not JSON
  }
  if (response.ok && data.ok !== false) return data;

  const status = data.error_code ?? response.status;
  const description = data.description ?? (text.slice(0, 200) || response.statusText);
  const message = redact(`Telegram ${status}: ${description}`, botToken);
  const raw = JSON.parse(redact(JSON.stringify({ status: response.status, body: Object.keys(data).length ? data : text.slice(0, 500) }), botToken)) as unknown;
  const retryAfter = data.parameters?.retry_after ?? headerSeconds(response.headers);
  return Promise.reject(errorFor(status, description, message, { provider, raw }, retryAfter, data.parameters?.migrate_to_chat_id));
}

/**
 * Bot API error → Relayo error. 401 credentials → authentication; 429 flood control → rate limit with `retry_after`;
 * 5xx → provider unavailable; 403 (the user blocked the bot, was deactivated, the bot was removed or cannot start
 * the conversation) and 400 for a chat that does not exist or moved to a supergroup → rejected; any other 400
 * (unparsable entities, text too long, bad file URL…) → validation.
 */
export function errorFor(
  status: number,
  description: string,
  message: string,
  options: { provider: string; raw?: unknown },
  retryAfter?: number,
  migrateToChatId?: number,
): RelayoError {
  if (status === 429) return new RateLimitError(message, retryAfter === undefined ? options : { ...options, retryAfter });
  // 404 is what Telegram answers for a malformed bot token.
  if (status === 401 || status === 404) return new AuthenticationError(message, options);
  if (status >= 500) return new ProviderUnavailableError(message, options);
  if (status === 403) return new RejectedError(message, options);
  if (migrateToChatId !== undefined) {
    return new RejectedError(`${message} (the group is now a supergroup: use chat id ${migrateToChatId})`, options);
  }
  if (status === 400 && /chat not found|user not found|peer_id_invalid/i.test(description)) return new RejectedError(message, options);
  return new ValidationError(message, options);
}

function redact(text: string, token: string): string {
  return text.split(token).join('[bot token]').split(encodeURIComponent(token)).join('[bot token]');
}

function headerSeconds(headers: Headers): number | undefined {
  const value = Number(headers.get('retry-after'));
  return value > 0 ? value : undefined;
}

/** The header must equal `secretToken`. A shared secret, not a signature: it does not cover the body. */
export function verifySecretToken(req: WebhookRequest, secretToken: string): boolean {
  const given = headerValue(req, SECRET_TOKEN_HEADER);
  if (given === undefined) return false;
  // Hashing first makes both sides the same length for the constant-time comparison.
  const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(given), digest(secretToken));
}

interface ChatMemberStatus {
  status?: string;
  user?: unknown;
}

interface TelegramUpdate {
  update_id: number;
  my_chat_member?: {
    chat?: { id?: number | string; type?: string };
    from?: unknown;
    date?: number;
    old_chat_member?: ChatMemberStatus;
    new_chat_member?: ChatMemberStatus;
  };
}

/**
 * One Update as events. Only `my_chat_member` is read: the bot becoming `kicked` (a user blocked it, or it was
 * banned from a group or channel) or `left` (removed from a chat) is `unsubscribed` for that chat. Unblocking
 * (`member` again) has no event. Messages, callback queries, edits and the rest are ignored.
 */
export function toEvents(update: TelegramUpdate, provider: string): RelayoEvent[] {
  const change = update.my_chat_member;
  const status = change?.new_chat_member?.status;
  if (!change || (status !== 'kicked' && status !== 'left')) return [];
  const chatId = change.chat?.id;
  if (chatId === undefined) return [];
  const seconds = Number(change.date);
  return [
    {
      id: `telegram:${update.update_id}`,
      type: 'unsubscribed',
      channel: 'telegram',
      provider,
      // Telegram never saw Relayo's id: the event cannot be tied to a message, only to the chat.
      messageId: '',
      recipient: String(chatId),
      timestamp: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date(),
      raw: update,
    },
  ];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBody(req: WebhookRequest): unknown {
  const source = req.rawBody ?? req.body;
  if (typeof source === 'string') return JSON.parse(source);
  if (source instanceof Uint8Array) return JSON.parse(Buffer.from(source).toString('utf8'));
  return source;
}

function headerValue(req: WebhookRequest, name: string): string | undefined {
  const value = Object.entries(req.headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(value) ? value[0] : value;
}
