import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import {
  AuthenticationError,
  ProviderUnavailableError,
  RateLimitError,
  RejectedError,
  ValidationError,
  type BounceEvent,
  type BounceReason,
  type BounceType,
  type Driver,
  type RejectEvent,
  type RelayoError,
  type RelayoEvent,
  type SendResult,
  type SmsMessage,
  type WebhookRequest,
} from '@alimzen/relayo';

export const SIGNATURE_HEADER = 'telnyx-signature-ed25519';
export const TIMESTAMP_HEADER = 'telnyx-timestamp';
/** Query parameter of the message's `webhook_url` that carries Relayo's message id back. */
export const MESSAGE_ID_PARAM = 'relayo_message_id';
/** Telnyx has no custom fields on messages: Relayo's id and metadata travel as tags with these prefixes. */
export const MESSAGE_ID_TAG = 'relayo_message_id:';
export const METADATA_TAG = 'relayo_metadata:';
/** Encoded metadata allowed in its tag. Telnyx does not document a tag length limit, so this is conservative. */
const MAX_METADATA_LENGTH = 256;

export interface TelnyxWebhookOptions {
  /** The account's webhook public key (Mission Control Portal → Keys & Credentials → Public Key), base64. */
  publicKey?: string;
  /** Seconds a signed webhook stays valid. Default 300; 0 does not check it. */
  toleranceSeconds?: number;
  /** Set to false to accept unsigned webhooks (local development). Default true. */
  verifySignature?: boolean;
}

export interface TelnyxDriverOptions {
  apiKey: string;
  /**
   * Sender: a Telnyx number or short code (E.164) or an alphanumeric sender id (which also needs
   * `messagingProfileId`). Optional when `messagingProfileId` is set: Telnyx then picks a number from its pool.
   */
  from?: string;
  /** Send through this messaging profile (number pool, alphanumeric sender id). */
  messagingProfileId?: string;
  /**
   * Public URL of your webhook for this driver (sent as the message's `webhook_url`). Relayo adds its message
   * id to it. Without it, Telnyx uses the messaging profile's webhook URL.
   */
  webhookUrl?: string;
  baseUrl?: string;
  timeoutMs?: number;
  /** Provider name reported in results, events and errors. Defaults to `"telnyx"`. */
  name?: string;
  webhook?: TelnyxWebhookOptions;
  fetch?: typeof fetch;
}

// ---------------------------------------------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------------------------------------------

interface TelnyxApiError {
  code?: string | number;
  title?: string;
  detail?: string;
}

/** Request errors about one recipient: that number is the problem, not the request. */
const RECIPIENT_ERRORS = new Set([
  '40300', // blocked: the recipient sent STOP
  '40310', // invalid 'to' address
  '42201', // invalid 'to' number (legacy code)
]);
/** Account or sender problems: retrying the same request will not help. */
const AUTH_ERRORS = new Set([
  '40311', // invalid profile secret
  '40312', // profile disabled
  '40313', // missing profile secret
  '40314', // messaging disabled on the account
]);
/** Money or capacity: another provider may still send, and this one may recover. */
const UNAVAILABLE_ERRORS = new Set([
  '40318', // queue full: back off and retry
  '40333', // messaging profile spend limit reached
  '10016', // service unavailable
  '10036', // the same Idempotency-Key is still being processed
]);

function errorFromResponse(status: number, body: { errors?: TelnyxApiError[] }, headers: Headers, provider: string): RelayoError {
  const first = body.errors?.[0];
  const code = first?.code === undefined ? undefined : String(first.code);
  const text = first ? `${first.title ?? ''}${first.detail ? `: ${first.detail}` : ''}`.trim() : '';
  const message = `Telnyx ${status}${code ? ` (${code})` : ''}: ${text || 'request failed'}`;
  const options = { provider, raw: { status, ...body } };

  if (code && RECIPIENT_ERRORS.has(code)) return new RejectedError(message, options);
  if (status === 401 || status === 403 || (code && AUTH_ERRORS.has(code))) return new AuthenticationError(message, options);
  if (status === 429) {
    const retryAfter = Number(headers.get('retry-after'));
    return new RateLimitError(message, { ...options, ...(Number.isFinite(retryAfter) && retryAfter > 0 && { retryAfter }) });
  }
  if (status === 402 || status >= 500 || (code && UNAVAILABLE_ERRORS.has(code))) return new ProviderUnavailableError(message, options);
  // Bad parameters, unknown sender or profile, content refused: the message has to change.
  return new ValidationError(message, options);
}

/** `send_at`: ISO 8601 in UTC, between 5 minutes and 5 days ahead. */
function scheduleAt(date: Date, provider: string): string {
  const ahead = date.getTime() - Date.now();
  if (ahead < 5 * 60_000 || ahead > 5 * 86_400_000) {
    throw new ValidationError('Telnyx schedules messages between 5 minutes and 5 days ahead', { provider });
  }
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** `Idempotency-Key` allows letters, digits, `-` and `_` (1 to 255); anything else is hashed. */
function idempotencyHeader(key: string, index: number): string {
  const safe = /^[A-Za-z0-9_-]{1,240}$/.test(key) ? key : createHash('sha256').update(key).digest('hex');
  // One request per recipient, and a key is only valid for one request.
  return index === 0 ? safe : `${safe}-${index}`;
}

/** The message's `webhook_url` with Relayo's message id in the query. */
function withMessageId(url: string, messageId: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set(MESSAGE_ID_PARAM, messageId);
  return parsed.toString();
}

/**
 * Telnyx SMS driver (Messaging API v2). Sends one message per recipient through `POST /messages`; delivery
 * receipts come back as `message.sent` and `message.finalized` webhooks, signed with Ed25519, and STOP replies
 * as `message.received`.
 */
export function telnyx(options: TelnyxDriverOptions): Driver<SmsMessage> {
  if (!options.apiKey) throw new ValidationError('telnyx() needs an apiKey');
  const name = options.name ?? 'telnyx';
  const baseUrl = (options.baseUrl ?? 'https://api.telnyx.com/v2').replace(/\/$/, '');
  const doFetch = options.fetch ?? globalThis.fetch;
  const webhook = options.webhook ?? {};
  // Parse the key now: a malformed one should fail at start-up, not on the first webhook.
  const publicKey = webhook.publicKey ? parsePublicKey(webhook.publicKey) : undefined;

  return {
    name,
    channel: 'sms',
    capabilities: { batch: false, attachments: false, scheduling: true, tracking: false, webhooks: true, templates: false },

    async send(message, context) {
      const recipients = (Array.isArray(message.to) ? message.to : [message.to]).map((r) => r.address);
      const from = message.from ?? options.from;
      if (!from && !options.messagingProfileId) {
        throw new ValidationError(`Driver "${name}" has no sender: set from or messagingProfileId`, { provider: name });
      }
      if (!message.body) throw new ValidationError(`Driver "${name}" needs a message body`, { provider: name });

      // Telnyx has no custom fields: the id and metadata ride as tags (echoed in `message.finalized`).
      const tags = [...(message.tags ?? []), `${MESSAGE_ID_TAG}${context.messageId}`];
      if (message.metadata) {
        const encoded = Buffer.from(JSON.stringify(message.metadata), 'utf8').toString('base64url');
        if (encoded.length > MAX_METADATA_LENGTH) {
          throw new ValidationError(`metadata is too large for Telnyx: it travels as a tag, encoded in at most ${MAX_METADATA_LENGTH} characters`, { provider: name });
        }
        tags.push(`${METADATA_TAG}${encoded}`);
      }
      const sendAt = message.sendAt && scheduleAt(message.sendAt, name);

      const ids: string[] = [];
      const rejected: string[] = [];
      let lastError: RelayoError | undefined;

      for (const [index, to] of recipients.entries()) {
        const body: Record<string, unknown> = { to, text: message.body, type: 'SMS', tags };
        if (from) body.from = from;
        if (options.messagingProfileId) body.messaging_profile_id = options.messagingProfileId;
        if (options.webhookUrl) body.webhook_url = withMessageId(options.webhookUrl, context.messageId);
        if (sendAt) body.send_at = sendAt;

        let response: Response;
        try {
          response = await doFetch(`${baseUrl}/messages`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${options.apiKey}`,
              'Content-Type': 'application/json',
              'Idempotency-Key': idempotencyHeader(message.idempotencyKey ?? context.messageId, index),
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
          });
        } catch (error) {
          throw new ProviderUnavailableError(`Telnyx request failed: ${(error as Error).message}`, { provider: name, cause: error });
        }

        if (response.ok) {
          const data = (await response.json().catch(() => ({}))) as { data?: { id?: string } };
          ids.push(data.data?.id ?? '');
          continue;
        }
        const failure = (await response.json().catch(() => ({}))) as { errors?: TelnyxApiError[] };
        const error = errorFromResponse(response.status, failure, response.headers, name);
        // A blocked or invalid number only affects that recipient; anything else stops the send.
        if (!(error instanceof RejectedError) || recipients.length === 1) throw error;
        rejected.push(to);
        lastError = error;
      }

      if (!ids.length && lastError) throw lastError;
      const result: SendResult = { messageId: context.messageId, provider: name, status: 'queued' };
      if (ids[0]) result.providerMessageId = ids[0];
      if (rejected.length) result.rejectedRecipients = rejected;
      return result;
    },

    verifyWebhook(req) {
      if (webhook.verifySignature === false) return true;
      if (!publicKey) {
        throw new ValidationError(`Driver "${name}" needs webhook.publicKey to check Telnyx signatures (or webhook.verifySignature: false for local development)`, {
          provider: name,
        });
      }
      if (req.rawBody === undefined) {
        throw new ValidationError(`Driver "${name}" needs req.rawBody to check Telnyx signatures: they cover the exact bytes`, { provider: name });
      }
      return verifyTelnyxSignature(req, publicKey, webhook.toleranceSeconds);
    },

    parseWebhook(req) {
      return toEvents(webhookBody(req), name, req.url);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------------------------------------------

/** DER prefix of an Ed25519 SubjectPublicKeyInfo; the 32 raw key bytes follow. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * Telnyx shows the public key as base64 of the 32 raw bytes. Some of its examples read it as a full
 * SubjectPublicKeyInfo (44 bytes), so both are accepted.
 */
export function parsePublicKey(publicKey: string): KeyObject {
  const bytes = Buffer.from(publicKey.trim(), 'base64');
  try {
    if (bytes.length === 32) return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]), format: 'der', type: 'spki' });
    if (bytes.length === ED25519_SPKI_PREFIX.length + 32 && bytes.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
      return createPublicKey({ key: bytes, format: 'der', type: 'spki' });
    }
  } catch {
    // falls through to the error below
  }
  throw new ValidationError('telnyx(): webhook.publicKey is not a base64 Ed25519 public key (32 raw bytes)');
}

function header(req: WebhookRequest, name: string): string | undefined {
  const value = Object.entries(req.headers).find(([k]) => k.toLowerCase() === name)?.[1];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Telnyx's signature: Ed25519 over `{telnyx-timestamp}|{raw body}`, base64 in `telnyx-signature-ed25519`.
 * Refuses a missing or malformed header, a bad signature and a timestamp older (or newer) than the tolerance.
 */
export function verifyTelnyxSignature(req: WebhookRequest, publicKey: KeyObject | string, toleranceSeconds = 300): boolean {
  const signature = header(req, SIGNATURE_HEADER);
  const timestamp = header(req, TIMESTAMP_HEADER);
  if (!signature || !timestamp || req.rawBody === undefined) return false;
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds)) return false;
  if (toleranceSeconds > 0 && Math.abs(Date.now() / 1000 - seconds) > toleranceSeconds) return false;

  const key = typeof publicKey === 'string' ? parsePublicKey(publicKey) : publicKey;
  const raw = typeof req.rawBody === 'string' ? Buffer.from(req.rawBody, 'utf8') : Buffer.from(req.rawBody);
  const signed = Buffer.concat([Buffer.from(`${timestamp}|`, 'utf8'), raw]);
  const given = Buffer.from(signature, 'base64');
  if (given.length !== 64) return false;
  try {
    return verify(null, signed, key, given);
  } catch {
    return false;
  }
}

interface TelnyxPayload {
  id?: string;
  direction?: string;
  autoresponse_type?: string;
  from?: { phone_number?: string };
  to?: Array<{ phone_number?: string; status?: string }>;
  errors?: TelnyxApiError[];
  tags?: string[];
  webhook_url?: string | null;
}

export interface TelnyxWebhookBody {
  data?: { event_type?: string; id?: string; occurred_at?: string; payload?: TelnyxPayload };
  meta?: { attempt?: number; delivered_to?: string };
}

function webhookBody(req: WebhookRequest): TelnyxWebhookBody {
  const source = req.rawBody ?? req.body;
  if (typeof source === 'string' || source instanceof Uint8Array) {
    return JSON.parse(typeof source === 'string' ? source : Buffer.from(source).toString('utf8')) as TelnyxWebhookBody;
  }
  return (source ?? {}) as TelnyxWebhookBody;
}

type ErrorMapping = { bounceType: BounceType; reason: BounceReason } | { reject: RejectEvent['reason'] } | 'failed';

/**
 * Delivery error codes (`errors[].code`, Messaging Error Codes reference), as Relayo events. The reference and the
 * guides disagree on some codes (e.g. 40001, 40300); this follows the reference.
 */
const DELIVERY_ERRORS: Record<string, ErrorMapping> = {
  '40001': { bounceType: 'hard', reason: 'user_unknown' }, // not routable: landline or non-routable number
  '40002': { bounceType: 'block', reason: 'content_rejected' }, // carrier spam filter, temporary
  '40003': { bounceType: 'block', reason: 'reputation_block' }, // sender permanently blocked as spam
  '40004': { bounceType: 'soft', reason: 'unknown' }, // rejected by the destination carrier
  '40005': { bounceType: 'soft', reason: 'temporary_failure' }, // expired before delivery
  '40006': { bounceType: 'soft', reason: 'temporary_failure' }, // recipient's carrier is down
  '40008': { bounceType: 'soft', reason: 'unknown' }, // carrier did not accept it
  '40009': { bounceType: 'block', reason: 'content_rejected' }, // invalid message body
  '40010': { bounceType: 'block', reason: 'auth_failure' }, // sender not 10DLC registered
  '40011': { bounceType: 'soft', reason: 'rate_limited' }, // upstream throughput exceeded
  '40012': { bounceType: 'hard', reason: 'user_unknown' }, // carrier rejected the destination number
  '40013': 'failed', // carrier rejected our source number
  '40014': { bounceType: 'soft', reason: 'temporary_failure' }, // expired in Telnyx's queue
  '40015': { bounceType: 'block', reason: 'content_rejected' }, // Telnyx's own spam filter
  '40016': { bounceType: 'soft', reason: 'rate_limited' }, // T-Mobile campaign limit
  '40017': { bounceType: 'block', reason: 'content_rejected' }, // AT&T spam rejection
  '40018': { bounceType: 'soft', reason: 'rate_limited' }, // AT&T campaign limit
  '40019': 'failed', // AT&T invalid tag data: our campaign setup
  '40020': { bounceType: 'block', reason: 'policy_block' }, // artificial traffic inflation
  '40329': { bounceType: 'block', reason: 'auth_failure' }, // toll-free number not verified
  '40330': 'failed', // toll-free number not provisioned
  // Request errors that can also show up on a finalized message.
  '40300': { reject: 'suppressed' }, // the recipient sent STOP
  '40310': { reject: 'invalid_recipient' },
  '40322': { reject: 'content_rejected' },
  // Carrier codes listed in the "Send your first message" guide.
  '30003': { bounceType: 'soft', reason: 'temporary_failure' },
  '30004': { bounceType: 'block', reason: 'policy_block' },
  '30005': { bounceType: 'hard', reason: 'user_unknown' },
  '30006': { bounceType: 'hard', reason: 'unknown' },
  '30007': { bounceType: 'block', reason: 'content_rejected' },
  '30008': { bounceType: 'soft', reason: 'rate_limited' },
};

function decodeMetadata(value: string | undefined): Record<string, string> | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
  } catch {
    return undefined;
  }
}

/** Relayo's message id: from its tag, else from the query of the URL Telnyx called (signed `meta.delivered_to` first). */
function messageIdOf(body: TelnyxWebhookBody, requestUrl: string | undefined): string {
  const fromTag = body.data?.payload?.tags?.find((t) => t.startsWith(MESSAGE_ID_TAG));
  if (fromTag) return fromTag.slice(MESSAGE_ID_TAG.length);
  for (const url of [body.meta?.delivered_to, body.data?.payload?.webhook_url, requestUrl]) {
    if (!url) continue;
    try {
      const id = new URL(url, 'http://localhost').searchParams.get(MESSAGE_ID_PARAM);
      if (id) return id;
    } catch {
      // not a URL: try the next one
    }
  }
  return '';
}

/** A webhook body (`message.sent`, `message.finalized` or a `message.received` STOP) as Relayo events. */
export function toEvents(body: TelnyxWebhookBody, provider: string, requestUrl?: string): RelayoEvent[] {
  const data = body.data;
  const payload = data?.payload;
  if (!data || !payload) return [];

  const occurred = data.occurred_at ? new Date(data.occurred_at) : new Date();
  const timestamp = Number.isNaN(occurred.getTime()) ? new Date() : occurred;
  const eventId = data.id ?? '';
  const metadata = decodeMetadata(payload.tags?.find((t) => t.startsWith(METADATA_TAG))?.slice(METADATA_TAG.length));

  // An incoming reply that opts out: Telnyx flags STOP and its synonyms with `autoresponse_type` (plain
  // inbound messages, START and HELP are not events). It maps to no message of ours.
  if (data.event_type === 'message.received') {
    if (payload.autoresponse_type !== 'STOP') return [];
    return [
      {
        id: eventId,
        type: 'unsubscribed',
        channel: 'sms',
        provider,
        messageId: '',
        providerMessageId: payload.id ?? '',
        recipient: payload.from?.phone_number ?? '',
        timestamp,
        raw: body,
      },
    ];
  }
  if (data.event_type !== 'message.sent' && data.event_type !== 'message.finalized') return [];

  const messageId = messageIdOf(body, requestUrl);
  const targets = payload.to?.length ? payload.to : [{}];
  const code = payload.errors?.[0]?.code === undefined ? undefined : String(payload.errors[0].code);
  const first = payload.errors?.[0];
  const diagnostic = first ? [first.title, first.detail].filter(Boolean).join(': ') || (code ? `Telnyx error ${code}` : undefined) : undefined;

  const events: RelayoEvent[] = [];
  for (const target of targets) {
    const base = {
      // The webhook's own id is what Telnyx repeats on retries; one webhook can cover several recipients.
      id: targets.length > 1 ? `${eventId}:${target.phone_number ?? ''}` : eventId,
      channel: 'sms' as const,
      provider,
      messageId,
      providerMessageId: payload.id ?? '',
      recipient: target.phone_number ?? '',
      timestamp,
      ...(metadata && { metadata }),
      raw: body,
    };
    const status = data.event_type === 'message.sent' ? 'sent' : target.status;

    switch (status) {
      case 'sent':
        // Only `message.sent` is "accepted": a finalized message never reports `sent` as its outcome.
        if (data.event_type === 'message.sent') events.push({ ...base, type: 'accepted' });
        break;
      case 'delivered':
        events.push({ ...base, type: 'delivered' });
        break;
      case 'read':
        events.push({ ...base, type: 'opened' });
        break;
      case 'expired': {
        const event: BounceEvent = { ...base, type: 'bounced', bounceType: 'soft', reason: 'temporary_failure', diagnostic: diagnostic ?? 'Expired before delivery' };
        events.push(event);
        break;
      }
      case 'delivery_unconfirmed':
      case 'delivery_failed':
      case 'sending_failed': {
        // delivery_failed: the carrier could not deliver (a recipient or network problem, soft unless the code says more);
        // sending_failed: Telnyx could not send it (our own problem unless the code says more);
        // delivery_unconfirmed: no receipt from the carrier (common on some networks). Not a failure we can prove, but
        // the outcome is unknown, so it is a soft bounce that says so.
        const fallback: ErrorMapping = status === 'sending_failed' ? 'failed' : { bounceType: 'soft', reason: 'unknown' };
        const known = (code && DELIVERY_ERRORS[code]) || fallback;
        if (known === 'failed') {
          events.push({ ...base, type: 'failed' });
        } else if ('reject' in known) {
          const event: RejectEvent = { ...base, type: 'rejected', reason: known.reject, ...(diagnostic && { diagnostic }) };
          events.push(event);
        } else {
          const text = diagnostic ?? (status === 'delivery_unconfirmed' ? 'Delivery unconfirmed by the carrier' : undefined);
          const event: BounceEvent = { ...base, type: 'bounced', ...known, ...(text && { diagnostic: text }) };
          events.push(event);
        }
        break;
      }
      default:
        // queued, sending, or a status Telnyx may add later: nothing to report.
        break;
    }
  }
  return events;
}
