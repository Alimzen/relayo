import { createHmac, timingSafeEqual } from 'node:crypto';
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

/** Query parameter of the callback URL that carries Relayo's message id back. */
export const MESSAGE_ID_PARAM = 'relayo_message_id';

export interface PlivoWebhookOptions {
  /**
   * Auth Token used to check signatures, when it is not the one of `authToken` (e.g. a callback signed with the
   * main account's token while sending through a subaccount). Defaults to `authToken`.
   */
  authToken?: string;
  /** Set to false to accept unsigned callbacks (local development). Default true. */
  verifySignature?: boolean;
}

export interface PlivoDriverOptions {
  /** Auth ID of the account (or subaccount): also part of the API path. */
  authId: string;
  authToken: string;
  /** Sender: a Plivo number (E.164), a short code or an alphanumeric sender id where the country allows it. */
  from?: string;
  /**
   * Public URL of your webhook for this driver, e.g. `https://app.example.com/webhooks/relayo/plivo`. Plivo posts
   * each message's delivery reports there; Relayo adds the message id to it, so the events map back.
   */
  callbackUrl?: string;
  /** Default `https://api.plivo.com/v1/Account/{authId}`. */
  baseUrl?: string;
  timeoutMs?: number;
  /** Provider name reported in results, events and errors. Defaults to `"plivo"`. */
  name?: string;
  webhook?: PlivoWebhookOptions;
  fetch?: typeof fetch;
}

type Mapping = { bounceType: BounceType; reason: BounceReason } | { reject: RejectEvent['reason'] } | 'failed';

/** Plivo's SMS error codes (`ErrorCode` of delivery reports), as Relayo events. */
const REPORT_ERRORS: Record<number, Mapping> = {
  10: { bounceType: 'block', reason: 'content_rejected' }, // rejected by the carrier as an invalid message
  20: { bounceType: 'soft', reason: 'temporary_failure' }, // carrier network error
  30: { bounceType: 'block', reason: 'content_rejected' }, // spam filter
  40: 'failed', // invalid source number: our own sender
  50: { bounceType: 'hard', reason: 'user_unknown' }, // invalid destination (or landline)
  60: { bounceType: 'block', reason: 'policy_block' }, // loop detected
  70: { bounceType: 'hard', reason: 'user_unknown' }, // destination permanently unavailable
  80: { bounceType: 'soft', reason: 'temporary_failure' }, // destination temporarily unavailable
  90: 'failed', // no route available
  100: { bounceType: 'block', reason: 'policy_block' }, // prohibited by the carrier
  110: 'failed', // message too long
  120: 'failed', // MMS payload too large
  130: 'failed', // unsupported media
  140: 'failed', // media processing failed
  150: { reject: 'suppressed' }, // India DND registry
  160: { bounceType: 'block', reason: 'auth_failure' }, // DLT registration
  200: { reject: 'suppressed' }, // the recipient replied STOP
  300: 'failed', // Plivo failed to dispatch
  420: { bounceType: 'soft', reason: 'temporary_failure' }, // expired in Plivo's queue
  450: { bounceType: 'block', reason: 'policy_block' }, // destination country disabled
  451: { bounceType: 'block', reason: 'rate_limited' }, // hourly threshold
  452: { bounceType: 'block', reason: 'policy_block' }, // potential SMS pumping
  900: 'failed', // insufficient credit
  910: 'failed', // account disabled
  950: { bounceType: 'soft', reason: 'rate_limited' }, // 10DLC daily limit (T-Mobile)
  960: { bounceType: 'block', reason: 'auth_failure' }, // toll-free limit or unverified
  1000: { bounceType: 'soft', reason: 'unknown' },
};

/**
 * Plivo SMS driver. Sends one message per recipient through the Message API; delivery reports come back to
 * `callbackUrl` (signed with your auth token) with Relayo's message id in the URL.
 */
export function plivo(options: PlivoDriverOptions): Driver<SmsMessage> {
  if (!options.authId || !options.authToken) throw new ValidationError('plivo() needs authId and authToken');
  const name = options.name ?? 'plivo';
  const baseUrl = (options.baseUrl ?? `https://api.plivo.com/v1/Account/${encodeURIComponent(options.authId)}`).replace(/\/$/, '');
  const doFetch = options.fetch ?? globalThis.fetch;
  const auth = `Basic ${Buffer.from(`${options.authId}:${options.authToken}`).toString('base64')}`;
  const webhookToken = options.webhook?.authToken ?? options.authToken;

  return {
    name,
    channel: 'sms',
    // Scheduling is not in Plivo's Message API; reports are signed, with no templates or tracking for SMS.
    capabilities: { batch: false, attachments: false, scheduling: false, tracking: false, webhooks: true, templates: false },

    async send(message, context) {
      if (message.sendAt) throw new ValidationError('Plivo has no scheduled sending in its Message API', { provider: name });
      const recipients = (Array.isArray(message.to) ? message.to : [message.to]).map((r) => r.address);
      const from = message.from ?? options.from;
      if (!from) throw new ValidationError(`Driver "${name}" has no sender: set from`, { provider: name });
      if (!message.body) throw new ValidationError(`Driver "${name}" needs a message body`, { provider: name });
      const ids: string[] = [];
      const rejected: string[] = [];
      let lastError: RelayoError | undefined;

      // One request per recipient: each gets its own message_uuid without relying on their order in a batch.
      for (const to of recipients) {
        const payload: Record<string, string> = { src: from, dst: to, text: message.body, type: 'sms' };
        if (options.callbackUrl) {
          payload.url = withMessageId(options.callbackUrl, context.messageId);
          payload.method = 'POST';
        }

        let response: Response;
        try {
          response = await doFetch(`${baseUrl}/Message/`, {
            method: 'POST',
            headers: { Authorization: auth, 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
          });
        } catch (error) {
          throw new ProviderUnavailableError(`Plivo request failed: ${(error as Error).message}`, { provider: name, cause: error });
        }
        if (response.ok) {
          const data = (await response.json().catch(() => ({}))) as { message_uuid?: string[] | string };
          const uuid = Array.isArray(data.message_uuid) ? data.message_uuid[0] : data.message_uuid;
          if (!uuid) throw new ProviderUnavailableError('Plivo accepted the request but returned no message_uuid', { provider: name, raw: data });
          ids.push(uuid);
          continue;
        }
        const error = await errorFromResponse(response, name);
        // A bad number only affects that recipient; anything else stops the send.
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
      if (options.webhook?.verifySignature === false) return true;
      const url = resolveUrl(req.url, options.callbackUrl);
      if (!url) {
        throw new ValidationError(`Driver "${name}" needs req.url (and callbackUrl for relative URLs) to check Plivo signatures`, { provider: name });
      }
      return verifyPlivoSignature(req, url, webhookToken);
    },

    parseWebhook(req) {
      const params = reportParams(req);
      const url = resolveUrl(req.url, options.callbackUrl);
      const messageId = (url ? new URL(url).searchParams.get(MESSAGE_ID_PARAM) : null) ?? params[MESSAGE_ID_PARAM] ?? '';
      return toEvents(params, messageId, name);
    },
  };
}

/** Callback URL with Relayo's message id, so the report maps back to the message. */
function withMessageId(callback: string, messageId: string): string {
  const url = new URL(callback);
  url.searchParams.set(MESSAGE_ID_PARAM, messageId);
  return url.toString();
}

function resolveUrl(url: string | undefined, base: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url, base).toString();
  } catch {
    return undefined;
  }
}

/** A report's fields, whether Plivo posted a form or JSON, or sent them in the query (GET). */
export function reportParams(req: WebhookRequest): Record<string, string> {
  const params = bodyParams(req);
  if (!Object.keys(params).length && req.url) {
    return Object.fromEntries(new URL(req.url, 'http://localhost').searchParams);
  }
  return params;
}

/** Only the parameters of the body (not the query), as a POST callback carries them. */
function bodyParams(req: WebhookRequest): Record<string, string> {
  const source = req.rawBody ?? req.body;
  let params: Record<string, unknown> = {};
  if (typeof source === 'string' || source instanceof Uint8Array) {
    const text = (typeof source === 'string' ? source : Buffer.from(source).toString('utf8')).trim();
    params = text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : Object.fromEntries(new URLSearchParams(text));
  } else if (source && typeof source === 'object') {
    params = source as Record<string, unknown>;
  }
  return Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]));
}

function header(req: WebhookRequest, wanted: string): string | undefined {
  const value = Object.entries(req.headers).find(([k]) => k.toLowerCase() === wanted)?.[1];
  return Array.isArray(value) ? value[0] : value;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const sign = (token: string, data: string): string => createHmac('sha256', token).update(data).digest('base64');

/**
 * Plivo's callback signature. SMS callbacks carry `X-Plivo-Signature-V2` (and `-Ma-V2`, signed with the main
 * account's token): base64 HMAC-SHA256, keyed by the auth token, of the URL without its query string plus the
 * `X-Plivo-Signature-V2-Nonce`. If V3 headers come instead (Plivo documents them for Voice), the V3 scheme is
 * used: the URL with its query, then the POST parameters sorted as name+value, then `.` and the nonce.
 * Several comma-separated signatures (one per active token) are accepted.
 */
export function verifyPlivoSignature(req: WebhookRequest, url: string, authToken: string): boolean {
  const v3 = [header(req, 'x-plivo-signature-v3'), header(req, 'x-plivo-signature-ma-v3')];
  const v2 = [header(req, 'x-plivo-signature-v2'), header(req, 'x-plivo-signature-ma-v2')];
  const v3Nonce = header(req, 'x-plivo-signature-v3-nonce');
  const v2Nonce = header(req, 'x-plivo-signature-v2-nonce');

  let expected: string;
  let given: Array<string | undefined>;
  try {
    if (v3[0] || v3[1]) {
      if (!v3Nonce) return false;
      expected = sign(authToken, `${v3BaseUrl(req, url)}.${v3Nonce}`);
      given = v3;
    } else if ((v2[0] || v2[1]) && v2Nonce) {
      const parsed = new URL(url);
      expected = sign(authToken, `${parsed.protocol}//${parsed.host}${parsed.pathname}${v2Nonce}`);
      given = v2;
    } else {
      return false;
    }
  } catch {
    return false;
  }
  return given.some((value) => value?.split(',').some((signature) => safeEqual(signature.trim(), expected)));
}

/** V3 base string: URL (sorted query) and, for POST, the sorted parameters as name+value. */
function v3BaseUrl(req: WebhookRequest, url: string): string {
  const parsed = new URL(url);
  const query = [...parsed.searchParams.entries()];
  const post = Object.entries(bodyParams(req));
  const grouped = new Map<string, string[]>();
  for (const [key, value] of query) grouped.set(key, [...(grouped.get(key) ?? []), value]);
  const queryString = [...grouped.keys()]
    .sort()
    .flatMap((key) => grouped.get(key)!.sort().map((value) => `${key}=${value}`))
    .join('&');
  let base = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  if (queryString || post.length) base += `?${queryString}`;
  if (queryString && post.length) base += '.';
  return base + post.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, value]) => key + value).join('');
}

/** One delivery report as Relayo events. */
export function toEvents(params: Record<string, string>, messageId: string, provider: string): RelayoEvent[] {
  const uuid = params.MessageUUID ?? '';
  const status = params.Status;
  const code = Number(params.ErrorCode ?? 0) || 0;
  const base = {
    id: `${uuid}:${status}`,
    channel: 'sms' as const,
    provider,
    messageId,
    providerMessageId: uuid,
    recipient: params.To ?? '',
    timestamp: new Date(),
    raw: params,
  };
  const diagnostic = code ? `Plivo error ${code}` : undefined;

  switch (status) {
    case 'sent':
      return [{ ...base, type: 'accepted' }];
    case 'delivered':
      return [{ ...base, type: 'delivered' }];
    case 'read':
      return [{ ...base, type: 'opened' }];
    case 'undelivered':
    case 'failed': {
      const known = REPORT_ERRORS[code] ?? (status === 'undelivered' ? ({ bounceType: 'soft', reason: 'unknown' } as const) : 'failed');
      if (known === 'failed') return [{ ...base, type: 'failed', ...(diagnostic && { diagnostic }) } as RelayoEvent];
      if ('reject' in known) {
        const event: RejectEvent = { ...base, type: 'rejected', reason: known.reject, ...(diagnostic && { diagnostic }) };
        return [event];
      }
      const event: BounceEvent = { ...base, type: 'bounced', ...known, ...(diagnostic && { diagnostic }) };
      return [event];
    }
    default:
      // queued: nothing to report yet.
      return [];
  }
}

async function errorFromResponse(response: Response, provider: string): Promise<RelayoError> {
  const body = (await response.json().catch(() => ({}))) as { error?: string; api_id?: string };
  const detail = typeof body.error === 'string' ? body.error : response.statusText;
  const message = `Plivo ${response.status}: ${detail}`;
  const options = { provider, raw: { status: response.status, ...body } };
  if (response.status === 401 || response.status === 403) return new AuthenticationError(message, options);
  if (response.status === 429) return new RateLimitError(message, options);
  if (response.status >= 500) return new ProviderUnavailableError(message, options);
  // Plivo documents no error codes for 400s, only the `error` text: these two readings are heuristics.
  if (/insufficient|credit|balance/i.test(detail)) return new ProviderUnavailableError(message, options);
  if (/invalid.*(destination|dst)|(destination|dst).*(invalid|not valid)/i.test(detail)) return new RejectedError(message, options);
  return new ValidationError(message, options);
}
