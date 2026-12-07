import { timingSafeEqual } from 'node:crypto';
import {
  AuthenticationError,
  classifyBounce,
  ProviderUnavailableError,
  RateLimitError,
  ValidationError,
  type BounceClassification,
  type BounceEvent,
  type ClickEvent,
  type Driver,
  type EmailMessage,
  type EventType,
  type Recipient,
  type RejectEvent,
  type RelayoError,
  type RelayoEvent,
  type SendContext,
  type SendResult,
  type WebhookRequest,
} from '@alimzen/relayo';

export const MESSAGE_ID_KEY = 'relayo_message_id';
export const METADATA_KEY = 'relayo_metadata';
/** Brevo echoes this custom header on every transactional webhook (other custom headers do not come back). */
export const CUSTOM_HEADER = 'X-Mailin-custom';
/** Maximum length Brevo documents for sender, recipient and reply-to display names. */
const MAX_NAME = 70;
const SMTP_CODE = /\b([245]\d\d)\b/;
const STATUS_CODE = /\b([245]\.\d{1,3}\.\d{1,3})\b/;

export interface BrevoWebhookOptions {
  /**
   * Brevo does not sign webhooks. When the webhook is created with `auth: { token }`, Brevo is documented to
   * send that token; this driver expects it as `Authorization: Bearer <token>`.
   */
  bearerToken?: string;
  /** Credentials put in the webhook URL (`https://user:pass@example.com/hook`): checked as HTTP Basic auth. */
  basicAuth?: { username: string; password: string };
  /** A custom header configured on the webhook (`headers: [{ key, value }]`) acting as a shared secret. */
  header?: { name: string; value: string };
  /**
   * Set to false to accept webhooks without authentication (e.g. behind an IP allowlist of Brevo's ranges or
   * your own gateway). Default true: with no credentials configured, webhooks are refused with an error.
   */
  verifySignature?: boolean;
}

export interface BrevoDriverOptions {
  apiKey: string;
  /** Overrides the API base URL (proxies, tests). */
  baseUrl?: string;
  /** Request timeout in milliseconds. Default 30 000. */
  timeoutMs?: number;
  /** Provider name reported in results, events and errors. Defaults to `"brevo"`. */
  name?: string;
  webhook?: BrevoWebhookOptions;
  fetch?: typeof fetch;
}

/**
 * Brevo driver (transactional email API). Relayo's message id and `metadata` travel as JSON in the
 * `X-Mailin-custom` header, which Brevo echoes on every webhook. `providerOptions` are merged into the
 * request body (e.g. `{ messageVersions, batchId }`).
 */
export function brevo(options: BrevoDriverOptions): Driver<EmailMessage> {
  if (!options.apiKey) throw new ValidationError('brevo() needs an apiKey');
  const name = options.name ?? 'brevo';
  const baseUrl = (options.baseUrl ?? 'https://api.brevo.com').replace(/\/$/, '');
  const doFetch = options.fetch ?? globalThis.fetch;
  const webhook = options.webhook ?? {};

  return {
    name,
    channel: 'email',
    // Templates by numeric id (templateId + params) and scheduledAt; no batch here (messageVersions via providerOptions).
    capabilities: { batch: false, attachments: true, scheduling: true, tracking: true, webhooks: true, templates: true },

    async send(message, context) {
      let response: Response;
      try {
        response = await doFetch(`${baseUrl}/v3/smtp/email`, {
          method: 'POST',
          headers: { 'api-key': options.apiKey, accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify(toBrevoRequest(message, context)),
          signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
        });
      } catch (error) {
        throw new ProviderUnavailableError(`Brevo request failed: ${(error as Error).message}`, { provider: name, cause: error });
      }
      if (!response.ok) throw await errorFromResponse(response, name);

      // 201: sent; 202: scheduled (the body is not documented).
      const body = (await response.json().catch(() => ({}))) as { messageId?: string; messageIds?: string[] } | null;
      const result: SendResult = { messageId: context.messageId, provider: name, status: 'queued' };
      const providerId = body?.messageId ?? body?.messageIds?.[0];
      if (providerId) result.providerMessageId = stripBrackets(providerId);
      return result;
    },

    verifyWebhook(req) {
      if (webhook.verifySignature === false) return true;
      if (!webhook.bearerToken && !webhook.basicAuth && !webhook.header) {
        throw new ValidationError(
          `Driver "${name}" has no webhook authentication; Brevo does not sign webhooks, so set an auth token, URL credentials or a custom header on the webhook and here (webhook.bearerToken, webhook.basicAuth or webhook.header), or set webhook.verifySignature to false`,
          { provider: name },
        );
      }
      // Everything configured must match.
      if (webhook.bearerToken && !checkBearer(req, webhook.bearerToken)) return false;
      if (webhook.basicAuth && !checkBasicAuth(req, webhook.basicAuth)) return false;
      if (webhook.header && !safeEqual(header(req, webhook.header.name.toLowerCase()), webhook.header.value)) return false;
      return true;
    },

    parseWebhook(req) {
      const body = readBody(req);
      // Batched webhooks (`batched: true`) are an array of events; the batch body shape is not documented.
      const items = Array.isArray(body) ? body : [body];
      const events: RelayoEvent[] = [];
      for (const item of items) {
        if (!item || typeof item !== 'object' || typeof (item as BrevoWebhookEvent).event !== 'string') {
          throw new ValidationError('Unrecognized Brevo webhook payload', { provider: name, raw: body });
        }
        events.push(...parseBrevoEvent(item as BrevoWebhookEvent, name));
      }
      return events;
    },
  };
}

export function toBrevoRequest(message: EmailMessage, context: SendContext): Record<string, unknown> {
  const customHeaders = { ...message.headers };
  if (Object.keys(customHeaders).some((key) => key.toLowerCase() === CUSTOM_HEADER.toLowerCase())) {
    throw new ValidationError(`Brevo driver uses the ${CUSTOM_HEADER} header to map webhooks back to Relayo; remove it from headers`);
  }
  const custom: Record<string, unknown> = { [MESSAGE_ID_KEY]: context.messageId };
  if (message.metadata && Object.keys(message.metadata).length) custom[METADATA_KEY] = message.metadata;
  const headers: Record<string, string> = { ...customHeaders, [CUSTOM_HEADER]: JSON.stringify(custom) };
  // Brevo's docs show `IdempotencyKey` among the custom headers and an error for already processed requests.
  if (message.idempotencyKey) headers.IdempotencyKey = message.idempotencyKey;

  const to = Array.isArray(message.to) ? message.to : [message.to];
  const body: Record<string, unknown> = {
    sender: formatAddress(message.from),
    to: to.map(formatAddress),
    headers,
  };
  // A template brings its own subject and content.
  if (message.subject !== undefined) body.subject = message.subject;
  if (message.template) {
    // Brevo ignores htmlContent and textContent next to a template.
    if (message.html !== undefined || message.text !== undefined) {
      throw new ValidationError('Brevo ignores html and text when a template is used: the template brings the content');
    }
    const id = Number(message.template.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError(`Brevo templates are identified by a numeric id; got "${message.template.id}"`);
    }
    body.templateId = id;
    if (message.template.variables) body.params = message.template.variables;
  }
  if (message.sendAt) body.scheduledAt = message.sendAt.toISOString();
  if (message.cc?.length) body.cc = message.cc.map(formatAddress);
  if (message.bcc?.length) body.bcc = message.bcc.map(formatAddress);
  if (message.replyTo) body.replyTo = formatAddress(message.replyTo);
  if (message.html !== undefined) body.htmlContent = message.html;
  if (message.text !== undefined) body.textContent = message.text;
  if (message.tags?.length) body.tags = message.tags;
  if (message.attachments?.length) {
    body.attachment = message.attachments.map((a) => {
      if (a.cid) throw new ValidationError('Brevo has no documented way to send inline (cid) attachments');
      return {
        name: a.filename,
        content: Buffer.from(typeof a.content === 'string' ? Buffer.from(a.content, 'utf8') : a.content).toString('base64'),
      };
    });
  }
  return { ...body, ...message.providerOptions };
}

function formatAddress(recipient: Recipient): { email: string; name?: string } {
  return recipient.name ? { email: recipient.address, name: recipient.name.slice(0, MAX_NAME) } : { email: recipient.address };
}

/** Errors that are about the account (credits, permissions, key) rather than the message. */
const ACCOUNT_CODES = new Set([
  'unauthorized',
  'permission_denied',
  'not_enough_credits',
  'account_under_validation',
  'api-key not found',
  'Authentication failed',
  'Insufficient credits',
]);

async function errorFromResponse(response: Response, provider: string): Promise<RelayoError> {
  const text = await response.text().catch(() => '');
  let body: { code?: string; message?: string } = {};
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    // not JSON
  }
  const status = response.status;
  const code = body.code ?? '';
  const detail = body.message ?? text;
  const message = `Brevo ${status}${code ? ` ${code}` : ''}: ${detail}`;
  const options = { provider, raw: { status, code, message: detail } };

  if (status === 429) {
    // x-sib-ratelimit-reset: seconds until the limit resets ("typically seconds", per Brevo's docs).
    const retryAfter = Number(response.headers.get('x-sib-ratelimit-reset') ?? response.headers.get('retry-after'));
    return new RateLimitError(message, retryAfter > 0 ? { ...options, retryAfter } : options);
  }
  if (status === 401 || status === 402 || status === 403 || ACCOUNT_CODES.has(code)) return new AuthenticationError(message, options);
  if (status >= 500) return new ProviderUnavailableError(message, options);
  return new ValidationError(message, options);
}

function checkBearer(req: WebhookRequest, token: string): boolean {
  const value = header(req, 'authorization');
  return value?.startsWith('Bearer ') ? safeEqual(value.slice(7).trim(), token) : false;
}

function checkBasicAuth(req: WebhookRequest, credentials: { username: string; password: string }): boolean {
  const value = header(req, 'authorization');
  if (!value?.startsWith('Basic ')) return false;
  const given = Buffer.from(value.slice(6).trim(), 'base64').toString('utf8');
  return safeEqual(given, `${credentials.username}:${credentials.password}`);
}

function safeEqual(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Fields of Brevo's transactional email webhooks; only the ones used here are typed. */
export interface BrevoWebhookEvent {
  event: string;
  email?: string;
  id?: number;
  date?: string;
  ts?: number;
  ts_event?: number;
  ts_epoch?: number;
  'message-id'?: string;
  subject?: string;
  [CUSTOM_HEADER]?: string;
  reason?: string;
  link?: string;
  tags?: string[];
  tag?: string;
}

const TYPES: Record<string, EventType> = {
  request: 'accepted',
  delivered: 'delivered',
  deferred: 'deferred',
  soft_bounce: 'bounced',
  hard_bounce: 'bounced',
  blocked: 'bounced',
  invalid_email: 'rejected',
  spam: 'complained',
  error: 'failed',
  unsubscribed: 'unsubscribed',
  opened: 'opened',
  unique_opened: 'opened',
  proxy_open: 'opened',
  unique_proxy_open: 'opened',
  click: 'clicked',
};

export function parseBrevoEvent(webhook: BrevoWebhookEvent, provider: string): RelayoEvent[] {
  const type = TYPES[webhook.event];
  if (!type) return [];

  const custom = readCustom(webhook[CUSTOM_HEADER]);
  const providerMessageId = webhook['message-id'] ? stripBrackets(webhook['message-id']) : undefined;
  const timestamp = eventTime(webhook);
  const recipient = webhook.email ?? '';
  // The webhook `id` is not a per-event id (Brevo documents it as "webhook id"), so build one.
  const at = webhook.ts_event ?? webhook.ts ?? webhook.ts_epoch ?? webhook.date ?? '';
  const id = [providerMessageId ?? '', webhook.event, recipient, at, webhook.event === 'click' ? (webhook.link ?? '') : ''].join(':');

  const base: RelayoEvent = {
    id,
    type,
    channel: 'email',
    provider,
    messageId: custom.messageId ?? providerMessageId ?? '',
    recipient,
    timestamp,
    raw: webhook,
  };
  if (providerMessageId) base.providerMessageId = providerMessageId;
  if (custom.metadata) base.metadata = custom.metadata;

  switch (webhook.event) {
    case 'hard_bounce':
    case 'soft_bounce':
    case 'blocked':
      return [bounced(base, webhook)];
    case 'invalid_email': {
      const event: RejectEvent = { ...base, type: 'rejected', reason: 'invalid_recipient' };
      if (webhook.reason) event.diagnostic = webhook.reason;
      return [event];
    }
    case 'click': {
      const event: ClickEvent = { ...base, type: 'clicked' };
      if (webhook.link) event.url = webhook.link;
      return [event];
    }
    default:
      return [base];
  }
}

/** Brevo's own classification (hard / soft / blocked) bounds what the reason text can say. */
function bounced(base: RelayoEvent, webhook: BrevoWebhookEvent): RelayoEvent {
  const diagnostic = webhook.reason?.replace(/^smtp;\s*/i, '').trim() || undefined;
  const smtpCode = Number(SMTP_CODE.exec(diagnostic ?? '')?.[1] ?? 0) || undefined;
  const enhancedCode = STATUS_CODE.exec(diagnostic ?? '')?.[1];
  const parsed = classifyBounce({
    ...(diagnostic && { diagnostic }),
    ...(smtpCode && { smtpCode }),
    ...(enhancedCode && { enhancedCode }),
  });

  let classification: BounceClassification;
  if (webhook.event === 'blocked') {
    // Sender-side by definition: never invalidate the contact for it.
    classification = parsed.bounceType === 'block' ? parsed : { bounceType: 'block', reason: 'policy_block' };
  } else if (webhook.event === 'soft_bounce') {
    // Temporary by Brevo's word; a block (reputation, policy...) or full mailbox keeps what the text says.
    classification =
      parsed.bounceType === 'hard'
        ? { bounceType: 'soft', reason: parsed.reason === 'unknown' ? 'temporary_failure' : parsed.reason }
        : parsed;
  } else {
    // hard_bounce: permanent unless the text points at the sender.
    classification =
      parsed.bounceType === 'soft' && parsed.reason !== 'mailbox_full'
        ? { bounceType: 'hard', reason: parsed.reason === 'temporary_failure' ? 'unknown' : parsed.reason }
        : parsed;
  }

  const event: BounceEvent = { ...base, type: 'bounced', ...classification };
  if (smtpCode) event.smtpCode = smtpCode;
  if (enhancedCode) event.enhancedCode = enhancedCode;
  if (diagnostic) event.diagnostic = diagnostic;
  return event;
}

/** `ts_event` is UTC seconds; `ts_epoch` UTC milliseconds. `date` is CET/CEST, so it is not used. */
function eventTime(webhook: BrevoWebhookEvent): Date {
  if (typeof webhook.ts_event === 'number') return new Date(webhook.ts_event * 1000);
  if (typeof webhook.ts === 'number') return new Date(webhook.ts * 1000);
  if (typeof webhook.ts_epoch === 'number') return new Date(webhook.ts_epoch);
  return new Date();
}

function readCustom(value: string | undefined): { messageId?: string; metadata?: Record<string, string> } {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return {};
    const result: { messageId?: string; metadata?: Record<string, string> } = {};
    const id = parsed[MESSAGE_ID_KEY];
    if (typeof id === 'string') result.messageId = id;
    const metadata = parsed[METADATA_KEY];
    if (metadata && typeof metadata === 'object') result.metadata = metadata as Record<string, string>;
    return result;
  } catch {
    // Not written by Relayo.
    return {};
  }
}

/** Brevo answers `<id@relay.domain.com>`; its webhooks carry the id without the brackets. */
function stripBrackets(id: string): string {
  return id.replace(/^<|>$/g, '');
}

function readBody(req: WebhookRequest): unknown {
  const source = req.rawBody ?? req.body;
  if (typeof source === 'string') return JSON.parse(source);
  if (source instanceof Uint8Array) return JSON.parse(Buffer.from(source).toString('utf8'));
  return source;
}

function header(req: WebhookRequest, name: string): string | undefined {
  const value = Object.entries(req.headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(value) ? value[0] : value;
}
