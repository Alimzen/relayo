import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  AuthenticationError,
  ProviderUnavailableError,
  RateLimitError,
  RejectedError,
  ValidationError,
  type Driver,
  type RejectEvent,
  type RelayoError,
  type RelayoEvent,
  type SendResult,
  type WebhookRequest,
  type WhatsAppMessage,
} from '@alimzen/relayo';

/** Prefix of the `biz_opaque_callback_data` string Relayo sends and recognizes on status webhooks. */
export const CALLBACK_DATA_PREFIX = 'relayo:';
/** Documented maximum length of `biz_opaque_callback_data` (raised from 256 to 512 in January 2024). */
export const CALLBACK_DATA_MAX_LENGTH = 512;
/** Default Graph API version: the one Meta's current WhatsApp documentation uses in its examples. */
export const DEFAULT_API_VERSION = 'v27.0';

export interface WhatsAppWebhookOptions {
  /** Set to false to accept unsigned webhooks. Default true: `appSecret` is then required. */
  verifySignature?: boolean;
}

export interface WhatsAppDriverOptions {
  /** Access token, preferably a system user token (these do not expire). */
  accessToken: string;
  /** Id of the sender's phone number (not the number itself). `message.from` overrides it per message. */
  phoneNumberId?: string;
  /** App secret of the Meta app: signs webhooks (`X-Hub-Signature-256`). */
  appSecret?: string;
  /** The string you typed when subscribing the webhook; answers Meta's GET handshake (`verifySubscription`). */
  verifyToken?: string;
  /** Graph API version. Default `v27.0`. */
  apiVersion?: string;
  /** Default `https://graph.facebook.com`. */
  baseUrl?: string;
  /** Request timeout in milliseconds. Default 30 000. */
  timeoutMs?: number;
  /** Language code for templates whose message gives none (`es`, `en_US`). Meta requires one. */
  defaultTemplateLanguage?: string;
  /** Provider name reported in results, events and errors. Defaults to `"whatsapp"`. */
  name?: string;
  webhook?: WhatsAppWebhookOptions;
  fetch?: typeof fetch;
}

export type WhatsAppDriver = Driver<WhatsAppMessage> & {
  /**
   * Answers Meta's GET handshake with this driver's `verifyToken`: returns the `hub.challenge` to send back
   * with status 200, or `undefined` (answer 403).
   */
  verifySubscription(query: SubscriptionQuery): string | undefined;
};

export type SubscriptionQuery = URLSearchParams | Record<string, unknown>;

/**
 * WhatsApp Business Cloud API driver (Meta). One request per recipient to `/{phoneNumberId}/messages`.
 *
 * Relayo's message id and `metadata` travel in `biz_opaque_callback_data`, which Meta echoes on the `sent`,
 * `delivered` and `read` status webhooks. `providerOptions` are merged into the request body; `providerOptions.preview_url`
 * goes to `text.preview_url`, and `providerOptions.components` replaces the template components built from `variables`.
 */
export function whatsapp(options: WhatsAppDriverOptions): WhatsAppDriver {
  if (!options.accessToken) throw new ValidationError('whatsapp() needs an accessToken');
  const name = options.name ?? 'whatsapp';
  const baseUrl = (options.baseUrl ?? 'https://graph.facebook.com').replace(/\/$/, '');
  const apiVersion = options.apiVersion ?? DEFAULT_API_VERSION;
  const doFetch = options.fetch ?? globalThis.fetch;
  const webhook = options.webhook ?? {};

  return {
    name,
    channel: 'whatsapp',
    // Templates are how WhatsApp starts a conversation; there is no scheduling, batching or opens/clicks.
    capabilities: { batch: false, attachments: false, scheduling: false, tracking: false, webhooks: true, templates: true },

    async send(message, context) {
      const phoneNumberId = message.from ?? options.phoneNumberId;
      if (!phoneNumberId) throw new ValidationError(`Driver "${name}" has no sender: set phoneNumberId or message.from`, { provider: name });
      if (!/^\d+$/.test(phoneNumberId)) {
        throw new ValidationError(`WhatsApp sends from a phone number id (digits), not a number: ${JSON.stringify(phoneNumberId)}`, { provider: name });
      }
      const recipients = (Array.isArray(message.to) ? message.to : [message.to]).map((r) => r.address);
      const callbackData = encodeCallbackData(context.messageId, message.metadata);
      const content = toContent(message, options.defaultTemplateLanguage, name);

      // `preview_url` and `components` are not body fields: they go inside `text` and `template`.
      const { preview_url: _preview, components: _components, ...extra } = message.providerOptions ?? {};
      const ids: string[] = [];
      const rejected: string[] = [];
      let lastError: RelayoError | undefined;

      for (const address of recipients) {
        const body = { messaging_product: 'whatsapp', to: toWhatsAppNumber(address), ...content, biz_opaque_callback_data: callbackData, ...extra };
        let response: Response;
        try {
          response = await doFetch(`${baseUrl}/${apiVersion}/${phoneNumberId}/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${options.accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(withPreviewUrl(body, message.providerOptions)),
            signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
          });
        } catch (error) {
          throw new ProviderUnavailableError(`WhatsApp request failed: ${(error as Error).message}`, { provider: name, cause: error });
        }
        if (!response.ok) {
          const error = await errorFromResponse(response, name);
          // A number that is not on WhatsApp (or opted out) only affects that recipient; anything else stops the send.
          if (!(error instanceof RejectedError) || recipients.length === 1) throw error;
          rejected.push(address);
          lastError = error;
          continue;
        }
        const data = (await response.json().catch(() => ({}))) as { messages?: Array<{ id?: string }> };
        const id = data.messages?.[0]?.id;
        if (id) ids.push(id);
      }

      if (!ids.length && lastError) throw lastError;
      const result: SendResult = { messageId: context.messageId, provider: name, status: 'queued' };
      if (ids[0]) result.providerMessageId = ids[0];
      if (rejected.length) result.rejectedRecipients = rejected;
      return result;
    },

    verifyWebhook(req) {
      if (webhook.verifySignature === false) return true;
      if (!options.appSecret) {
        throw new ValidationError(
          `Driver "${name}" has no appSecret; add the app secret or set webhook.verifySignature to false`,
          { provider: name },
        );
      }
      return verifyMetaSignature(req, options.appSecret);
    },

    parseWebhook(req) {
      const body = readBody(req);
      if (!isObject(body) || body.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) {
        throw new ValidationError('Unrecognized WhatsApp webhook payload', { provider: name, raw: body });
      }
      return toEvents(body as unknown as WhatsAppWebhook, name);
    },

    verifySubscription(query) {
      return options.verifyToken ? verifySubscription(query, options.verifyToken) : undefined;
    },
  };
}

/**
 * Meta's GET handshake when the webhook is subscribed: `?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`.
 * Returns the challenge to answer with (status 200, as plain text) when the token matches, otherwise `undefined`.
 */
export function verifySubscription(query: SubscriptionQuery, verifyToken: string): string | undefined {
  const get = (key: string): string | undefined => {
    const raw = query instanceof URLSearchParams ? query.get(key) : (query as Record<string, unknown>)[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (value !== undefined && value !== null) return String(value);
    // Express with `qs` parsing may nest `hub.mode` as `{ hub: { mode } }`.
    const nested = query instanceof URLSearchParams ? undefined : (query as Record<string, unknown>).hub;
    const inner = isObject(nested) ? nested[key.replace(/^hub\./, '')] : undefined;
    return inner === undefined ? undefined : String(Array.isArray(inner) ? inner[0] : inner);
  };
  const token = get('hub.verify_token');
  const challenge = get('hub.challenge');
  if (get('hub.mode') !== 'subscribe' || token === undefined || challenge === undefined || !verifyToken) return undefined;
  return safeEqual(Buffer.from(token), Buffer.from(verifyToken)) ? challenge : undefined;
}

/** `+34600000000` or `whatsapp:+34600000000` → `+34600000000`. Meta accepts the plus sign; without it, it prepends the sender's country code. */
function toWhatsAppNumber(address: string): string {
  return `+${address.replace(/^whatsapp:/, '').replace(/^\+/, '')}`;
}

/** `relayo:<messageId>` or `relayo:<messageId>:<base64url JSON metadata>`, at most 512 characters. */
export function encodeCallbackData(messageId: string, metadata?: Record<string, string>): string {
  let data = `${CALLBACK_DATA_PREFIX}${messageId}`;
  if (metadata && Object.keys(metadata).length) {
    data += `:${Buffer.from(JSON.stringify(metadata), 'utf8').toString('base64url')}`;
  }
  if (data.length > CALLBACK_DATA_MAX_LENGTH) {
    throw new ValidationError(
      `metadata is too large for WhatsApp: it travels in biz_opaque_callback_data, at most ${CALLBACK_DATA_MAX_LENGTH} characters (${data.length} needed)`,
    );
  }
  return data;
}

export function decodeCallbackData(value: string | undefined): { messageId: string; metadata?: Record<string, string> } | undefined {
  if (!value?.startsWith(CALLBACK_DATA_PREFIX)) return undefined;
  const rest = value.slice(CALLBACK_DATA_PREFIX.length);
  const cut = rest.indexOf(':');
  const messageId = cut === -1 ? rest : rest.slice(0, cut);
  if (!messageId) return undefined;
  if (cut === -1) return { messageId };
  try {
    const parsed: unknown = JSON.parse(Buffer.from(rest.slice(cut + 1), 'base64url').toString('utf8'));
    return isObject(parsed) ? { messageId, metadata: parsed as Record<string, string> } : { messageId };
  } catch {
    return { messageId };
  }
}

/** The message-type part of the request: `type` plus the object named after it. */
function toContent(message: WhatsAppMessage, defaultLanguage: string | undefined, provider: string): Record<string, unknown> {
  if (message.template) {
    const language = message.template.language ?? defaultLanguage;
    if (!language) {
      throw new ValidationError('WhatsApp templates need a language: set template.language or defaultTemplateLanguage', { provider });
    }
    const override = message.providerOptions?.components;
    const components = override !== undefined ? override : templateComponents(message.template.variables, provider);
    return {
      type: 'template',
      template: { name: message.template.id, language: { code: language }, ...(components !== undefined && { components }) },
    };
  }
  if (message.media) {
    const { type, url, caption, filename } = message.media;
    return {
      type,
      [type]: { link: url, ...(caption !== undefined && { caption }), ...(type === 'document' && filename !== undefined && { filename }) },
    };
  }
  return { type: 'text', text: { body: message.body ?? '' } };
}

/**
 * Template variables → one `body` component. Keys that are all positive integers (`'1'`, `'2'`) are positional
 * parameters (`{{1}}`, `{{2}}`) in numeric order; any other keys are named parameters (`{{customer_name}}`, sent with
 * `parameter_name`) in the order given. Headers, buttons and media headers need `providerOptions.components`.
 */
export function templateComponents(variables: Record<string, unknown> | undefined, provider?: string): unknown[] | undefined {
  const entries = Object.entries(variables ?? {});
  if (!entries.length) return undefined;
  const positional = entries.every(([key]) => /^[1-9]\d*$/.test(key));
  const named = entries.every(([key]) => !/^\d+$/.test(key));
  if (!positional && !named) {
    throw new ValidationError('WhatsApp template variables must be all positional (\'1\', \'2\'…) or all named, not mixed', provider === undefined ? {} : { provider });
  }
  const ordered = positional ? [...entries].sort((a, b) => Number(a[0]) - Number(b[0])) : entries;
  return [
    {
      type: 'body',
      parameters: ordered.map(([key, value]) => ({
        type: 'text',
        ...(named && { parameter_name: key }),
        text: String(value),
      })),
    },
  ];
}

function withPreviewUrl(body: Record<string, unknown>, providerOptions: Record<string, unknown> | undefined): Record<string, unknown> {
  const text = body.text;
  if (providerOptions && typeof providerOptions.preview_url === 'boolean' && isObject(text)) {
    return { ...body, text: { ...text, preview_url: providerOptions.preview_url } };
  }
  return body;
}

interface GraphError {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
  error_data?: { details?: string };
  fbtrace_id?: string;
}

async function errorFromResponse(response: Response, provider: string): Promise<RelayoError> {
  const text = await response.text().catch(() => '');
  let error: GraphError = {};
  try {
    error = ((JSON.parse(text) as { error?: GraphError }).error ?? {}) as GraphError;
  } catch {
    // not JSON
  }
  const details = error.error_data?.details;
  const detail = [error.message ?? (text.slice(0, 200) || response.statusText), details && details !== error.message ? details : undefined]
    .filter(Boolean)
    .join(' - ');
  const message = `WhatsApp ${response.status}${error.code !== undefined ? ` (#${error.code})` : ''}: ${detail}`;
  const raw = { status: response.status, ...(text && { body: safeJson(text) }) };
  const options = { provider, raw };
  return errorFor(response.status, error.code, message, options, retryAfter(response.headers));
}

/**
 * Maps an HTTP status and a Graph error code (Meta's WhatsApp "error codes" table) to a Relayo error:
 * credentials and permissions → authentication; throttling → rate limit; downtime → provider unavailable;
 * a recipient or content problem → rejected; anything else Meta calls a bad request → validation.
 */
export function errorFor(status: number, code: number | undefined, message: string, options: { provider: string; raw?: unknown }, retryAfterSeconds?: number): RelayoError {
  const rate = (): RelayoError => new RateLimitError(message, retryAfterSeconds === undefined ? options : { ...options, retryAfter: retryAfterSeconds });
  if (status === 429) return rate();
  if (code !== undefined) {
    if (RATE_LIMIT_CODES.has(code)) return rate();
    if (AUTH_CODES.has(code) || (code >= 200 && code <= 299)) return new AuthenticationError(message, options);
    if (UNAVAILABLE_CODES.has(code)) return new ProviderUnavailableError(message, options);
    if (REJECTED_CODES.has(code)) return new RejectedError(message, options);
    if (code >= 132000 && code <= 132999) return new ValidationError(message, options);
  }
  if (status === 401) return new AuthenticationError(message, options);
  if (status >= 500) return new ProviderUnavailableError(message, options);
  return new ValidationError(message, options);
}

/** 4 app throttled, 80007 account throttled, 130429 throughput, 131048 spam limits, 131056 pair limit, 131064 account limit. */
const RATE_LIMIT_CODES = new Set([4, 80007, 130429, 131048, 131056, 131064]);
/** 0 and 190 token, 3, 10 and 200-299 permissions, 131005 permission, 368 and 131031 account restricted or locked. */
const AUTH_CODES = new Set([0, 3, 10, 190, 131005, 368, 131031]);
/** 2 and 131016 service unavailable, 131000 unknown error, 131057 and 133004 maintenance, 2494100 maintenance mode. */
const UNAVAILABLE_CODES = new Set([2, 131000, 131016, 131057, 133004, 2494100]);
/** 131026 not on WhatsApp, 131021 sender = recipient, 131047 24-hour window, 131049 ecosystem engagement, 131050 marketing opt-out, 130403 blocked by the business. */
const REJECTED_CODES = new Set([131026, 131021, 131047, 131049, 131050, 130403]);

function retryAfter(headers: Headers): number | undefined {
  const value = Number(headers.get('retry-after'));
  return value > 0 ? value : undefined;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 500);
  }
}

/** `X-Hub-Signature-256: sha256=<hex>`: HMAC-SHA256 of the raw body keyed with the app secret. */
export function verifyMetaSignature(req: WebhookRequest, appSecret: string): boolean {
  const header = headerValue(req, 'x-hub-signature-256');
  if (!header || req.rawBody === undefined) return false;
  const [scheme, given] = header.split('=');
  if (scheme !== 'sha256' || !given) return false;
  const body = typeof req.rawBody === 'string' ? Buffer.from(req.rawBody, 'utf8') : Buffer.from(req.rawBody);
  const expected = createHmac('sha256', appSecret).update(body).digest('hex');
  return safeEqual(Buffer.from(expected), Buffer.from(given.toLowerCase()));
}

function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

interface WhatsAppStatus {
  id: string;
  status: string;
  timestamp?: string;
  recipient_id?: string;
  recipient_user_id?: string;
  biz_opaque_callback_data?: string;
  errors?: Array<{ code?: number; title?: string; message?: string; error_data?: { details?: string } }>;
}

interface WhatsAppWebhook {
  object: string;
  entry: Array<{ id?: string; changes?: Array<{ field?: string; value?: { statuses?: WhatsAppStatus[] } }> }>;
}

/** Error codes of `failed` statuses that mean the recipient can't be reached. */
const INVALID_RECIPIENT_CODES = new Set([131026, 131021]);
/** The message or its template cannot be sent as it is: window closed (131047), unsupported or unusable content, template problems. */
const CONTENT_CODES = new Set([131047, 131051, 131053]);
/** The recipient (or the business) stopped this conversation: marketing opt-out, user blocked. */
const SUPPRESSED_CODES = new Set([131050, 130403]);

type DiagnosticEvent = RelayoEvent & { diagnostic?: string };

/**
 * Status webhooks as events: `sent` → accepted, `delivered`, `read`; `failed` by its first error code. Inbound
 * messages, and the statuses `played` and `deleted`, are ignored. One webhook may carry many statuses.
 */
export function toEvents(webhook: WhatsAppWebhook, provider: string): RelayoEvent[] {
  const events: RelayoEvent[] = [];
  for (const entry of webhook.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== 'messages') continue;
      for (const status of change.value?.statuses ?? []) {
        const event = statusEvent(status, provider);
        if (event) events.push(event);
      }
    }
  }
  return events;
}

function statusEvent(status: WhatsAppStatus, provider: string): RelayoEvent | undefined {
  if (!status || typeof status.id !== 'string') return undefined;
  const callback = decodeCallbackData(status.biz_opaque_callback_data);
  const recipient = status.recipient_id ? `+${status.recipient_id.replace(/^\+/, '')}` : (status.recipient_user_id ?? '');
  const seconds = Number(status.timestamp);
  const base: DiagnosticEvent = {
    id: `${status.id}:${status.status}`,
    type: 'accepted',
    channel: 'whatsapp',
    provider,
    messageId: callback?.messageId ?? status.id,
    providerMessageId: status.id,
    recipient,
    timestamp: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date(),
    raw: status,
  };
  if (callback?.metadata) base.metadata = callback.metadata;

  switch (status.status) {
    case 'sent':
      return base;
    case 'delivered':
      return { ...base, type: 'delivered' };
    case 'read':
      return { ...base, type: 'read' };
    case 'failed': {
      const error = status.errors?.[0];
      const code = error?.code;
      const diagnostic = error
        ? [code !== undefined ? `#${code}` : undefined, error.title, error.error_data?.details ?? error.message].filter(Boolean).join(' ')
        : undefined;
      const reason = rejectReason(code);
      if (!reason) return { ...base, type: 'failed', ...(diagnostic && { diagnostic }) };
      const event: RejectEvent = { ...base, type: 'rejected', reason, ...(diagnostic && { diagnostic }) };
      return event;
    }
    default:
      return undefined;
  }
}

function rejectReason(code: number | undefined): RejectEvent['reason'] | undefined {
  if (code === undefined) return undefined;
  if (INVALID_RECIPIENT_CODES.has(code)) return 'invalid_recipient';
  if (SUPPRESSED_CODES.has(code)) return 'suppressed';
  if (CONTENT_CODES.has(code) || (code >= 132000 && code <= 132999)) return 'content_rejected';
  if (code === 131049) return 'unknown'; // not delivered "to maintain healthy ecosystem engagement": Meta's call, not the contact's
  return undefined;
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
