import { createHash, timingSafeEqual } from 'node:crypto';
import {
  AuthenticationError,
  classifyBounce,
  ProviderUnavailableError,
  RateLimitError,
  RejectedError,
  ValidationError,
  type BounceEvent,
  type BounceReason,
  type BounceType,
  type ClickEvent,
  type Driver,
  type EmailMessage,
  type EventType,
  type Recipient,
  type RejectEvent,
  type RejectReason,
  type RelayoError,
  type RelayoEvent,
  type SendContext,
  type SendResult,
  type WebhookRequest,
} from '@alimzen/relayo';

/** `CustomID` holds at most 64 characters (Mailjet docs); it carries Relayo's message id. */
const CUSTOM_ID_MAX = 64;
const SMTP_CODE = /\b([245]\d\d)\b/;
const STATUS_CODE = /\b([245]\.\d{1,3}\.\d{1,3})\b/;
/** Properties that live at the root of the payload, next to `Messages`, instead of inside a message. */
const ROOT_KEYS = ['SandboxMode', 'AdvanceErrorHandling', 'Globals'] as const;

export interface MailjetWebhookOptions {
  /** Username of the HTTP basic auth in the event callback URL (`https://user:pass@host/path`). */
  username?: string;
  /** Password of the HTTP basic auth in the event callback URL. */
  password?: string;
  /** Set to false to accept unauthenticated webhooks. Default true. */
  verifySignature?: boolean;
}

export interface MailjetDriverOptions {
  /** API key (public), the user of the basic auth. */
  apiKey: string;
  /** Secret key (private), the password of the basic auth. */
  apiSecret: string;
  /** Overrides the API base URL (proxies, tests). */
  baseUrl?: string;
  /** Request timeout in milliseconds. Default 30 000. */
  timeoutMs?: number;
  /** Provider name reported in results, events and errors. Defaults to `"mailjet"`. */
  name?: string;
  webhook?: MailjetWebhookOptions;
  /** Validates and answers like a real send but delivers nothing (`SandboxMode`). */
  sandbox?: boolean;
  fetch?: typeof fetch;
}

/**
 * Mailjet driver (Send API v3.1). Relayo's message id travels as `CustomID` and `metadata` as a JSON
 * `EventPayload`; both come back on every event webhook (`CustomID`, `Payload`). A message takes at most one
 * tag (`CustomCampaign`). `providerOptions` are merged into the message (e.g. `{ Priority: 3, TrackOpens:
 * 'disabled' }`); `SandboxMode`, `AdvanceErrorHandling` and `Globals` go to the root of the payload.
 */
export function mailjet(options: MailjetDriverOptions): Driver<EmailMessage> {
  if (!options.apiKey) throw new ValidationError('mailjet() needs an apiKey');
  if (!options.apiSecret) throw new ValidationError('mailjet() needs an apiSecret');
  const name = options.name ?? 'mailjet';
  const baseUrl = (options.baseUrl ?? 'https://api.mailjet.com').replace(/\/$/, '');
  const doFetch = options.fetch ?? globalThis.fetch;
  const webhook = options.webhook ?? {};
  const auth = `Basic ${Buffer.from(`${options.apiKey}:${options.apiSecret}`).toString('base64')}`;

  return {
    name,
    channel: 'email',
    // Send API v3.1 has no scheduling property. Templates are numeric ids (TemplateID).
    capabilities: { batch: false, attachments: true, scheduling: false, tracking: true, webhooks: true, templates: true },

    async send(message, context) {
      const payload = toMailjetRequest(message, context);
      if (options.sandbox) payload.SandboxMode = true;

      let response: Response;
      try {
        response = await doFetch(`${baseUrl}/v3.1/send`, {
          method: 'POST',
          headers: { Authorization: auth, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
        });
      } catch (error) {
        throw new ProviderUnavailableError(`Mailjet request failed: ${(error as Error).message}`, { provider: name, cause: error });
      }

      const text = await response.text().catch(() => '');
      let body: MailjetSendResponse = {};
      try {
        body = JSON.parse(text) as MailjetSendResponse;
      } catch {
        // not JSON
      }
      // Mailjet can answer 2xx with a per-message error, so the body decides as well as the status.
      const failed = body.Messages?.[0]?.Status === 'error' || body.Messages?.[0]?.Errors?.length;
      if (!response.ok || failed) throw errorFromResponse(response, body, text, name);

      const result: SendResult = { messageId: context.messageId, provider: name, status: 'queued' };
      // The numeric MessageID can exceed what a JSON number holds exactly, so the UUID is the provider id.
      const uuid = body.Messages?.[0]?.To?.find((to) => to.MessageUUID)?.MessageUUID;
      if (uuid) result.providerMessageId = uuid;
      return result;
    },

    verifyWebhook(req) {
      if (webhook.verifySignature === false) return true;
      if (!webhook.username || !webhook.password) {
        throw new ValidationError(
          `Driver "${name}" has no webhook.username and webhook.password; Mailjet does not sign events, so put the same basic auth in the event callback URL (https://user:pass@host/path) or set webhook.verifySignature to false`,
          { provider: name },
        );
      }
      return verifyBasicAuth(header(req, 'authorization'), webhook.username, webhook.password);
    },

    parseWebhook(req) {
      const body = readBody(req);
      // One object per call, or an array of them when the callback is set to grouped events (version 2).
      const items = Array.isArray(body) ? body : [body];
      if (!items.length || items.some((item) => !item || typeof item !== 'object' || typeof (item as MailjetEvent).event !== 'string')) {
        throw new ValidationError('Unrecognized Mailjet webhook payload', { provider: name, raw: body });
      }
      return items.flatMap((item) => parseMailjetEvent(item as MailjetEvent, name));
    },
  };
}

interface MailjetSendResponse {
  Messages?: Array<{
    Status?: string;
    Errors?: MailjetError[];
    To?: Array<{ Email?: string; MessageUUID?: string; MessageID?: number }>;
  }>;
  // Global errors (bad JSON, bad credentials...) come as a bare error object.
  ErrorIdentifier?: string;
  ErrorCode?: string;
  ErrorMessage?: string;
  StatusCode?: number;
}

interface MailjetError {
  ErrorIdentifier?: string;
  ErrorCode?: string;
  StatusCode?: number;
  ErrorMessage?: string;
  ErrorRelatedTo?: string[];
}

export function toMailjetRequest(message: EmailMessage, context: SendContext): Record<string, unknown> {
  if (message.sendAt) throw new ValidationError('Mailjet Send API v3.1 cannot schedule a send: sendAt is not supported');
  if (context.messageId.length > CUSTOM_ID_MAX) {
    throw new ValidationError(`The message id is too long for Mailjet: it travels as CustomID, at most ${CUSTOM_ID_MAX} characters`);
  }
  if ((message.tags?.length ?? 0) > 1) {
    throw new ValidationError(`Mailjet takes one tag per message (CustomCampaign); got ${message.tags!.length}`);
  }
  if (message.template && (message.html !== undefined || message.text !== undefined)) {
    throw new ValidationError('Mailjet does not take html or text with a template: the template brings the content');
  }

  const to = Array.isArray(message.to) ? message.to : [message.to];
  const body: Record<string, unknown> = {
    From: formatAddress(message.from),
    To: to.map(formatAddress),
    CustomID: context.messageId,
  };
  if (message.metadata) body.EventPayload = JSON.stringify(message.metadata);
  if (message.cc?.length) body.Cc = message.cc.map(formatAddress);
  if (message.bcc?.length) body.Bcc = message.bcc.map(formatAddress);
  if (message.replyTo) body.ReplyTo = formatAddress(message.replyTo);
  // A template may bring its own subject.
  if (message.subject !== undefined) body.Subject = message.subject;
  if (message.html !== undefined) body.HTMLPart = message.html;
  if (message.text !== undefined) body.TextPart = message.text;
  if (message.headers && Object.keys(message.headers).length) body.Headers = message.headers;
  if (message.tags?.[0]) body.CustomCampaign = message.tags[0];
  if (message.template) {
    const id = Number(message.template.id);
    if (!/^\d+$/.test(message.template.id) || !Number.isSafeInteger(id)) {
      throw new ValidationError(`Mailjet template ids are numeric (TemplateID); got "${message.template.id}"`);
    }
    body.TemplateID = id;
    if (message.template.variables) {
      body.TemplateLanguage = true;
      body.Variables = message.template.variables;
    }
  }

  const attachments: unknown[] = [];
  const inlined: unknown[] = [];
  for (const a of message.attachments ?? []) {
    const part = {
      Filename: a.filename,
      ContentType: a.contentType ?? 'application/octet-stream',
      Base64Content: Buffer.from(typeof a.content === 'string' ? Buffer.from(a.content, 'utf8') : a.content).toString('base64'),
    };
    if (a.cid) inlined.push({ ...part, ContentID: a.cid });
    else attachments.push(part);
  }
  if (attachments.length) body.Attachments = attachments;
  if (inlined.length) body.InlinedAttachments = inlined;

  const root: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(message.providerOptions ?? {})) {
    if ((ROOT_KEYS as readonly string[]).includes(key)) root[key] = value;
    else body[key] = value;
  }
  return { Messages: [body], ...root };
}

function formatAddress(recipient: Recipient): { Email: string; Name?: string } {
  return recipient.name ? { Email: recipient.address, Name: recipient.name } : { Email: recipient.address };
}

const ERROR_ORDER = [AuthenticationError, RateLimitError, ProviderUnavailableError, RejectedError, ValidationError] as const;
type ErrorClass = (typeof ERROR_ORDER)[number];

/** Which Relayo error one Mailjet error is, by its own status code (it can differ from the HTTP one). */
function classOf(error: MailjetError, httpStatus: number): ErrorClass {
  const status = error.StatusCode ?? httpStatus;
  if (status === 401 || status === 403) return AuthenticationError;
  if (status === 429) return RateLimitError;
  if (status >= 500) return ProviderUnavailableError;
  // An address Mailjet refuses (mj-0013) is the recipient's fault, not the message's.
  if (error.ErrorCode === 'mj-0013' && error.ErrorRelatedTo?.some((field) => /^(to|cc|bcc)\b/i.test(field))) return RejectedError;
  return ValidationError;
}

function errorFromResponse(response: Response, body: MailjetSendResponse, text: string, provider: string): RelayoError {
  const errors: MailjetError[] = body.Messages?.[0]?.Errors?.length
    ? body.Messages[0].Errors
    : body.ErrorCode || body.ErrorMessage
      ? [body]
      : [];
  const status = response.status;
  const detail = errors.length
    ? errors.map((e) => [e.ErrorCode, e.ErrorMessage].filter(Boolean).join(': ')).join('; ')
    : text;
  const message = `Mailjet ${status}: ${detail}`;
  const raw = { status, errors: errors.length ? errors : text };
  const options = { provider, raw };

  // With several errors, the one that says most about what to do next wins.
  const classes = errors.length ? errors.map((e) => classOf(e, status)) : [classOf({}, status)];
  const winner = ERROR_ORDER.find((c) => classes.includes(c)) ?? ValidationError;

  if (winner === RateLimitError) {
    const retryAfter = Number(response.headers.get('retry-after'));
    return new RateLimitError(message, retryAfter > 0 ? { ...options, retryAfter } : options);
  }
  return new winner(message, options);
}

/** Compares the `Authorization: Basic` header with the expected credentials without leaking timing. */
export function verifyBasicAuth(authorization: string | undefined, username: string, password: string): boolean {
  if (!authorization || !/^basic /i.test(authorization)) return false;
  const given = createHash('sha256').update(authorization.slice(6).trim()).digest();
  const expected = createHash('sha256').update(Buffer.from(`${username}:${password}`).toString('base64')).digest();
  return timingSafeEqual(given, expected);
}

/** Event webhook payload (Event API). Properties beyond the common ones depend on `event`. */
export interface MailjetEvent {
  event: string;
  /** Unix timestamp, in seconds. */
  time: number;
  email?: string;
  MessageID?: number | string;
  Message_GUID?: string;
  mj_message_id?: string;
  CustomID?: string;
  Payload?: string;
  customcampaign?: string;
  url?: string;
  blocked?: boolean;
  hard_bounce?: boolean;
  error_related_to?: string;
  error?: string;
  comment?: string;
  smtp_reply?: string;
  source?: string;
  [key: string]: unknown;
}

const TYPES: Record<string, EventType> = {
  sent: 'delivered',
  open: 'opened',
  click: 'clicked',
  bounce: 'bounced',
  blocked: 'rejected',
  spam: 'complained',
  unsub: 'unsubscribed',
};

export function parseMailjetEvent(data: MailjetEvent, provider: string): RelayoEvent[] {
  const type = TYPES[data.event];
  if (!type) return [];
  const providerMessageId = data.Message_GUID || (data.MessageID !== undefined ? String(data.MessageID) : undefined);
  const recipient = data.email ?? '';
  const base: RelayoEvent = {
    // Mailjet resends the same event on retries, with the same message, time and recipient.
    id: [providerMessageId ?? '', data.event, recipient, data.time, data.event === 'click' ? (data.url ?? '') : ''].join(':'),
    type,
    channel: 'email',
    provider,
    messageId: data.CustomID || providerMessageId || '',
    recipient,
    timestamp: new Date(Number(data.time) * 1000),
    raw: data,
  };
  if (providerMessageId) base.providerMessageId = providerMessageId;
  const metadata = decodeMetadata(data.Payload);
  if (metadata) base.metadata = metadata;

  if (type === 'bounced') return [bounced(base, data)];
  if (type === 'rejected') {
    const event: RejectEvent = { ...base, type: 'rejected', reason: rejectReason(data.error) };
    const diagnostic = [data.error_related_to, data.error].filter(Boolean).join(': ');
    if (diagnostic) event.diagnostic = diagnostic;
    return [event];
  }
  if (type === 'clicked') {
    const event: ClickEvent = { ...base, type: 'clicked' };
    if (data.url) event.url = data.url;
    return [event];
  }
  return [base];
}

/** Mailjet's own list of `error` values (webhooks → "Possible values for errors"). */
function rejectReason(error: string | undefined): RejectReason {
  switch (error) {
    case 'preblocked':
    case 'blacklisted':
    case 'spam reporter':
      return 'suppressed';
    case 'user unknown':
    case 'invalid domain':
    case 'typofix':
      return 'invalid_recipient';
    case 'bad or empty template':
    case 'error in template language':
    case 'content blocked':
      return 'content_rejected';
    default:
      return 'unknown';
  }
}

type Classification = { bounceType: BounceType; reason: BounceReason };

/** What each documented `error` value means. The text of `comment` is not reliable enough to decide on its own. */
const MAILJET_ERRORS: Record<string, Classification> = {
  'user unknown': { bounceType: 'hard', reason: 'user_unknown' },
  'mailbox inactive': { bounceType: 'hard', reason: 'mailbox_disabled' },
  'quota exceeded': { bounceType: 'soft', reason: 'mailbox_full' },
  blacklisted: { bounceType: 'block', reason: 'policy_block' },
  'spam reporter': { bounceType: 'block', reason: 'policy_block' },
  'invalid domain': { bounceType: 'hard', reason: 'domain_invalid' },
  'no mail host': { bounceType: 'hard', reason: 'domain_invalid' },
  typofix: { bounceType: 'hard', reason: 'domain_invalid' },
  'relay/access denied': { bounceType: 'block', reason: 'policy_block' },
  greylisted: { bounceType: 'soft', reason: 'temporary_failure' },
  'bad or empty template': { bounceType: 'block', reason: 'content_rejected' },
  'error in template language': { bounceType: 'block', reason: 'content_rejected' },
  'sender blocked': { bounceType: 'block', reason: 'reputation_block' },
  'content blocked': { bounceType: 'block', reason: 'content_rejected' },
  'policy issue': { bounceType: 'block', reason: 'policy_block' },
  'system issue': { bounceType: 'soft', reason: 'temporary_failure' },
  'protocol issue': { bounceType: 'soft', reason: 'temporary_failure' },
  'connection issue': { bounceType: 'soft', reason: 'temporary_failure' },
  preblocked: { bounceType: 'block', reason: 'policy_block' },
  'duplicate in campaign': { bounceType: 'block', reason: 'policy_block' },
};

/** Fallback by the `error_related_to` group when `error` is a value that is not in the documented list. */
const GROUP_TYPES: Record<string, BounceType> = { spam: 'block', content: 'block', mailjet: 'block', system: 'soft' };

function bounced(base: RelayoEvent, data: MailjetEvent): BounceEvent {
  const diagnostic = data.comment || data.error || undefined;
  const smtpCode = Number(SMTP_CODE.exec(data.comment ?? '')?.[1] ?? 0) || undefined;
  const enhancedCode = STATUS_CODE.exec(data.comment ?? '')?.[1];

  const known = MAILJET_ERRORS[(data.error ?? '').toLowerCase()];
  let classification: Classification;
  if (known) classification = known;
  else {
    classification = classifyBounce({
      ...(diagnostic && { diagnostic }),
      ...(smtpCode && { smtpCode }),
      ...(enhancedCode && { enhancedCode }),
    });
    const group = GROUP_TYPES[(data.error_related_to ?? '').toLowerCase()];
    // Sender, content and policy problems say nothing about the recipient.
    if (group && classification.bounceType === 'hard') classification = { ...classification, bounceType: group };
  }
  // `hard_bounce: false` means the failure is not permanent, whatever the text says.
  if (data.hard_bounce === false && classification.bounceType === 'hard') classification = { ...classification, bounceType: 'soft' };

  const event: BounceEvent = { ...base, type: 'bounced', ...classification };
  if (smtpCode) event.smtpCode = smtpCode;
  if (enhancedCode) event.enhancedCode = enhancedCode;
  if (diagnostic) event.diagnostic = diagnostic;
  return event;
}

function decodeMetadata(value: string | undefined): Record<string, string> | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, string>) : undefined;
  } catch {
    return undefined;
  }
}

function readBody(req: WebhookRequest): unknown {
  const source = req.rawBody ?? req.body;
  let text: string | undefined;
  if (typeof source === 'string') text = source;
  else if (source instanceof Uint8Array) text = Buffer.from(source).toString('utf8');
  if (text === undefined) return source;
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError('Mailjet webhook body is not valid JSON');
  }
}

function header(req: WebhookRequest, name: string): string | undefined {
  const value = Object.entries(req.headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(value) ? value[0] : value;
}
