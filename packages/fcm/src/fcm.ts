import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import {
  AuthenticationError,
  ProviderUnavailableError,
  RateLimitError,
  RejectedError,
  ValidationError,
  type Driver,
  type PushMessage,
  type RelayoError,
  type SendResult,
} from '@alimzen/relayo';

/** The fields of a Google service account key file that the driver reads. Other fields are ignored. */
export interface FcmServiceAccount {
  project_id?: string;
  client_email: string;
  /** PEM private key (`-----BEGIN PRIVATE KEY-----`). Never logged and never part of an error. */
  private_key: string;
  /** Sent as `kid` in the JWT header when present. */
  private_key_id?: string;
  /** Token endpoint and JWT audience. Defaults to `https://oauth2.googleapis.com/token`. */
  token_uri?: string;
  [field: string]: unknown;
}

export interface FcmDriverOptions {
  /**
   * The service account key file, as an object or as the JSON text. Needs `client_email`, `private_key` and,
   * unless `projectId` is set, `project_id`. Not needed when `accessToken` is given.
   */
  serviceAccount?: FcmServiceAccount | string;
  /** Firebase project id. Defaults to the service account's `project_id`. */
  projectId?: string;
  /**
   * Gives the OAuth 2.0 access token yourself (Workload Identity, Application Default Credentials, a token
   * broker...). Called before every request, so cache inside it; called once more after a 401. When set, no
   * service account is needed (but then `projectId` is).
   */
  accessToken?: () => string | Promise<string>;
  /** Sends with FCM's `validate_only`: the request is checked but nothing is delivered. */
  validateOnly?: boolean;
  /**
   * Put Relayo's message id in `fcm_options.analytics_label` (the only place FCM keeps a label; it shows in
   * Firebase's delivery reports and BigQuery export). Off by default: Firebase reports at most 100 unique
   * labels per day, and one label per message uses them up. Ids that are not 1-50 characters of
   * `[a-zA-Z0-9-_.~%]` are skipped.
   */
  analyticsLabelFromMessageId?: boolean;
  /** Default `https://fcm.googleapis.com`. */
  baseUrl?: string;
  /** Where to POST the JWT assertion. Defaults to the service account's `token_uri`, then Google's. */
  tokenUrl?: string;
  /** Default 30000, for each HTTP request (token and send). */
  timeoutMs?: number;
  /** Provider name reported in results and errors. Defaults to `"fcm"`. */
  name?: string;
  fetch?: typeof fetch;
}

const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
/** Refresh the access token this long before it expires. */
const REFRESH_MARGIN_MS = 60_000;
/** FCM keeps messages at most four weeks. */
const MAX_TTL_SECONDS = 2_419_200;
const ANALYTICS_LABEL_RE = /^[a-zA-Z0-9\-_.~%]{1,50}$/;

type Json = Record<string, unknown>;

interface FcmErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: Array<{ '@type'?: string; errorCode?: string; fieldViolations?: Array<{ field?: string; description?: string }> }>;
  };
}

/**
 * Firebase Cloud Messaging driver (HTTP v1) for the `push` channel. One request per device token. FCM has no
 * per-message delivery webhooks, so the driver has none: an invalid token comes back synchronously as a
 * `RejectedError` (or in `rejectedRecipients`), and that is the only feedback there is.
 */
export function fcm(options: FcmDriverOptions): Driver<PushMessage> {
  const name = options.name ?? 'fcm';
  const account = parseServiceAccount(options.serviceAccount, name);
  if (!account && !options.accessToken) {
    throw new ValidationError('fcm() needs a serviceAccount or an accessToken function', { provider: name });
  }
  const projectId = options.projectId ?? account?.projectId;
  if (!projectId) {
    throw new ValidationError('fcm() needs projectId (or a serviceAccount with project_id)', { provider: name });
  }
  const baseUrl = (options.baseUrl ?? 'https://fcm.googleapis.com').replace(/\/$/, '');
  const audience = account?.tokenUri ?? DEFAULT_TOKEN_URL;
  const tokenUrl = options.tokenUrl ?? audience;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const doFetch = options.fetch ?? globalThis.fetch;
  const endpoint = `${baseUrl}/v1/projects/${encodeURIComponent(projectId)}/messages:send`;

  // Access token cache for the service account flow; one refresh in flight at a time.
  let cached: { token: string; expiresAt: number } | undefined;
  let inflight: Promise<string> | undefined;

  async function requestAccessToken(): Promise<{ token: string; expiresInSeconds: number }> {
    const key = account!;
    const now = Math.floor(Date.now() / 1000);
    const header: Json = { alg: 'RS256', typ: 'JWT' };
    if (key.keyId) header.kid = key.keyId;
    const claims: Json = { iss: key.clientEmail, sub: key.clientEmail, scope: SCOPE, aud: audience, iat: now, exp: now + 3600 };
    const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
    const signature = createSign('RSA-SHA256').update(signingInput).sign(key.privateKey);
    const assertion = `${signingInput}.${base64url(signature)}`;

    let response: Response;
    try {
      response = await doFetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new ProviderUnavailableError(`Google OAuth token request failed: ${(error as Error).message}`, { provider: name, cause: error });
    }
    const body = (await response.json().catch(() => ({}))) as { access_token?: unknown; expires_in?: unknown; error?: unknown; error_description?: unknown };
    if (!response.ok) {
      const code = typeof body.error === 'string' ? body.error : '';
      const description = typeof body.error_description === 'string' ? body.error_description : '';
      const message = `Google OAuth token endpoint ${response.status}${code ? ` ${code}` : ''}${description ? `: ${description}` : ''}`;
      const raw = { status: response.status, error: code || undefined, error_description: description || undefined };
      const options = { provider: name, raw };
      if (response.status === 429) {
        const retryAfter = retryAfterSeconds(response.headers);
        throw new RateLimitError(message, retryAfter === undefined ? options : { ...options, retryAfter });
      }
      // invalid_grant (bad key, clock skew, deleted account), invalid_client, invalid_scope... : the credentials.
      if (response.status >= 500) throw new ProviderUnavailableError(message, options);
      throw new AuthenticationError(message, options);
    }
    if (typeof body.access_token !== 'string' || !body.access_token) {
      throw new ProviderUnavailableError('Google OAuth token endpoint answered without an access_token', { provider: name });
    }
    const expiresIn = Number(body.expires_in);
    return { token: body.access_token, expiresInSeconds: expiresIn > 0 ? expiresIn : 3600 };
  }

  async function getAccessToken(): Promise<string> {
    if (options.accessToken) {
      let token: unknown;
      try {
        token = await options.accessToken();
      } catch (error) {
        throw new AuthenticationError(`accessToken() failed: ${(error as Error).message}`, { provider: name, cause: error });
      }
      if (typeof token !== 'string' || !token) throw new AuthenticationError('accessToken() returned no token', { provider: name });
      return token;
    }
    if (cached && Date.now() < cached.expiresAt - REFRESH_MARGIN_MS) return cached.token;
    inflight ??= requestAccessToken()
      .then(({ token, expiresInSeconds }) => {
        cached = { token, expiresAt: Date.now() + expiresInSeconds * 1000 };
        return token;
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  }

  /** Forget a token FCM refused, unless a newer one has already replaced it. */
  function invalidate(token: string): void {
    if (cached?.token === token) cached = undefined;
  }

  /** Sends to one device token and returns FCM's message name. */
  async function sendOne(message: Json): Promise<string | undefined> {
    const body = JSON.stringify(options.validateOnly ? { validate_only: true, message } : { message });
    for (let attempt = 0; ; attempt++) {
      // A custom accessToken function is called again on the retry; the service account flow mints a new token.
      const token = await getAccessToken();
      let response: Response;
      try {
        response = await doFetch(endpoint, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw new ProviderUnavailableError(`FCM request failed: ${(error as Error).message}`, { provider: name, cause: error });
      }
      if (response.ok) {
        const data = (await response.json().catch(() => ({}))) as { name?: string };
        return data.name;
      }
      const raw = (await response.json().catch(() => ({}))) as FcmErrorBody;
      const fcmCode = fcmErrorCode(raw);
      // An expired or revoked access token. THIRD_PARTY_AUTH_ERROR is a 401 too, but about APNs / web push
      // credentials: a new Google token will not fix it.
      if (response.status === 401 && attempt === 0 && fcmCode !== 'THIRD_PARTY_AUTH_ERROR') {
        invalidate(token);
        continue;
      }
      throw errorFromResponse(response, raw, name);
    }
  }

  return {
    name,
    channel: 'push',
    capabilities: { batch: false, attachments: false, scheduling: false, tracking: false, webhooks: false, templates: false },

    async send(message, context) {
      const tokens = (Array.isArray(message.to) ? message.to : [message.to]).map((r) => r.address);
      // Everything checkable locally is checked before the first request goes out.
      const payload = buildMessage(message, context.messageId, options.analyticsLabelFromMessageId === true, name);

      const names: string[] = [];
      const rejected: string[] = [];
      const rejectedRaw: unknown[] = [];
      let lastError: RelayoError | undefined;

      for (const deviceToken of tokens) {
        try {
          const messageName = await sendOne(withTarget(payload, deviceToken));
          if (messageName) names.push(messageName);
        } catch (error) {
          // A dead or foreign token only affects that device; anything else stops the send.
          if (!(error instanceof RejectedError) || tokens.length === 1) throw error;
          rejected.push(deviceToken);
          rejectedRaw.push(error.raw);
          lastError = error;
        }
      }

      if (rejected.length === tokens.length && lastError) {
        throw new RejectedError(`FCM rejected all ${tokens.length} device tokens: ${lastError.message}`, {
          provider: name,
          raw: { rejectedRecipients: rejected, errors: rejectedRaw },
        });
      }
      const result: SendResult = { messageId: context.messageId, provider: name, status: 'queued' };
      if (names[0]) result.providerMessageId = names[0];
      if (rejected.length) result.rejectedRecipients = rejected;
      return result;
    },
  };
}

interface ParsedAccount {
  clientEmail: string;
  privateKey: KeyObject;
  keyId?: string;
  projectId?: string;
  tokenUri?: string;
}

/** Reads and checks the service account. Error messages never carry any part of the input. */
function parseServiceAccount(input: FcmDriverOptions['serviceAccount'], provider: string): ParsedAccount | undefined {
  if (input === undefined) return undefined;
  let value: unknown = input;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input);
    } catch {
      throw new ValidationError('fcm() serviceAccount is not valid JSON', { provider });
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError('fcm() serviceAccount must be the service account key object or its JSON text', { provider });
  }
  const sa = value as Json;
  if (typeof sa.client_email !== 'string' || !sa.client_email) {
    throw new ValidationError('fcm() serviceAccount needs a client_email', { provider });
  }
  if (typeof sa.private_key !== 'string' || !sa.private_key) {
    throw new ValidationError('fcm() serviceAccount needs a private_key', { provider });
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(sa.private_key);
  } catch {
    throw new ValidationError('fcm() serviceAccount private_key is not a valid PEM private key', { provider });
  }
  if (privateKey.asymmetricKeyType !== 'rsa') {
    throw new ValidationError('fcm() serviceAccount private_key must be an RSA key', { provider });
  }
  const parsed: ParsedAccount = { clientEmail: sa.client_email, privateKey };
  if (typeof sa.private_key_id === 'string' && sa.private_key_id) parsed.keyId = sa.private_key_id;
  if (typeof sa.project_id === 'string' && sa.project_id) parsed.projectId = sa.project_id;
  if (typeof sa.token_uri === 'string' && sa.token_uri) parsed.tokenUri = sa.token_uri;
  return parsed;
}

/**
 * Data keys FCM keeps for itself. The error-code reference lists `from`, `gcm` and anything starting with
 * `google`; the message reference lists `from`, `message_type`, `google.*` and `gcm.notification.*`. The
 * driver refuses the union (`gcm` as a prefix too).
 */
function isReservedDataKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower === 'from' || lower === 'message_type' || lower.startsWith('google') || lower.startsWith('gcm');
}

/** The FCM `message` for a push message, without its target. */
function buildMessage(message: PushMessage, messageId: string, labelFromId: boolean, provider: string): Json {
  const fail = (text: string): never => {
    throw new ValidationError(text, { provider });
  };
  for (const key of Object.keys(message.data ?? {})) {
    if (isReservedDataKey(key)) fail(`FCM reserves the data key "${key}" ("from", "message_type" and keys starting with "google" or "gcm")`);
  }
  if (message.ttlSeconds !== undefined && message.ttlSeconds > MAX_TTL_SECONDS) {
    fail(`FCM keeps messages at most ${MAX_TTL_SECONDS} seconds (4 weeks): "ttlSeconds" is ${message.ttlSeconds}`);
  }

  const out: Json = {};
  if (message.title !== undefined || message.body !== undefined || message.imageUrl !== undefined) {
    const notification: Json = {};
    if (message.title !== undefined) notification.title = message.title;
    if (message.body !== undefined) notification.body = message.body;
    if (message.imageUrl !== undefined) notification.image = message.imageUrl;
    out.notification = notification;
  }
  if (message.data && Object.keys(message.data).length > 0) out.data = { ...message.data };

  const hasNotification = out.notification !== undefined;
  const { priority, ttlSeconds, collapseKey } = message;

  const android: Json = {};
  if (priority) android.priority = priority === 'high' ? 'HIGH' : 'NORMAL';
  if (ttlSeconds !== undefined) android.ttl = `${ttlSeconds}s`; // a Duration: seconds with an "s" suffix
  if (collapseKey) android.collapse_key = collapseKey;
  if (Object.keys(android).length) out.android = android;

  const apnsHeaders: Record<string, string> = {};
  // Data-only messages to Apple devices must go with priority 5: FCM answers INVALID_ARGUMENT to 10.
  if (priority) apnsHeaders['apns-priority'] = priority === 'high' && hasNotification ? '10' : '5';
  // APNs wants an absolute time (UNIX epoch seconds); 0 means "try once, now".
  if (ttlSeconds !== undefined) apnsHeaders['apns-expiration'] = ttlSeconds === 0 ? '0' : String(Math.floor(Date.now() / 1000) + ttlSeconds);
  if (collapseKey) apnsHeaders['apns-collapse-id'] = collapseKey;
  if (Object.keys(apnsHeaders).length) out.apns = { headers: apnsHeaders };

  const webHeaders: Record<string, string> = {};
  if (priority) webHeaders.Urgency = priority === 'high' ? 'high' : 'normal';
  if (ttlSeconds !== undefined) webHeaders.TTL = String(ttlSeconds);
  if (Object.keys(webHeaders).length) out.webpush = { headers: webHeaders };

  if (labelFromId && ANALYTICS_LABEL_RE.test(messageId)) out.fcm_options = { analytics_label: messageId };

  return message.providerOptions ? deepMerge(out, message.providerOptions) : out;
}

/** The message for one device: the token is always the target, whatever `providerOptions` said. */
function withTarget(payload: Json, token: string): Json {
  const { topic: _topic, condition: _condition, fid: _fid, ...rest } = payload;
  return { ...rest, token };
}

function isPlainObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Merges `extra` into `base` recursively; arrays and scalars in `extra` replace. Neither input is changed. */
function deepMerge(base: Json, extra: Json): Json {
  const out: Json = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const current = out[key];
    out[key] = isPlainObject(current) && isPlainObject(value) ? deepMerge(current, value) : value;
  }
  return out;
}

function fcmErrorCode(body: FcmErrorBody): string | undefined {
  const detail = body.error?.details?.find((d) => typeof d.errorCode === 'string');
  return detail?.errorCode ?? body.error?.status;
}

/** Whether a 400 INVALID_ARGUMENT blames the device token rather than the payload. */
function blamesToken(body: FcmErrorBody): boolean {
  const violations = body.error?.details?.flatMap((d) => d.fieldViolations ?? []) ?? [];
  if (violations.some((v) => typeof v.field === 'string' && /(^|\.)(token|fid)$/.test(v.field))) return true;
  // The documented example for a malformed token has no fieldViolations, only this message.
  return /registration token is not a valid/i.test(body.error?.message ?? '');
}

/**
 * FCM v1 error responses as Relayo errors, following the error-code reference. The FCM-specific `errorCode`
 * in `details` wins over the generic google.rpc `status` (SENDER_ID_MISMATCH is a 403 PERMISSION_DENIED).
 */
function errorFromResponse(response: Response, body: FcmErrorBody, provider: string): RelayoError {
  const status = response.status;
  const code = fcmErrorCode(body);
  const text = body.error?.message ?? response.statusText;
  const message = `FCM ${status}${code ? ` ${code}` : ''}: ${String(text).slice(0, 300)}`;
  const options = { provider, raw: body };

  switch (code) {
    case 'UNREGISTERED': // the app was uninstalled, or the token expired or was replaced
    case 'SENDER_ID_MISMATCH': // the token belongs to another sender (project)
      return new RejectedError(message, options);
    case 'INVALID_ARGUMENT':
      return blamesToken(body) ? new RejectedError(message, options) : new ValidationError(message, options);
    case 'QUOTA_EXCEEDED': {
      const retryAfter = retryAfterSeconds(response.headers);
      return new RateLimitError(message, retryAfter === undefined ? options : { ...options, retryAfter });
    }
    case 'UNAVAILABLE':
    case 'INTERNAL':
      return unavailable(message, response, options);
    case 'THIRD_PARTY_AUTH_ERROR': // APNs certificate or web push key invalid or missing
    case 'THIRD_PARTY_PERMISSION_DENIED':
    case 'PERMISSION_DENIED':
    case 'UNAUTHENTICATED':
      return new AuthenticationError(message, options);
  }
  // No usable code: go by the HTTP status. A bare 404 is not UNREGISTERED (a wrong project id answers it too,
  // and treating that as a dead token would make apps delete every token they have).
  if (status === 429) return new RateLimitError(message, { ...options, ...optionalRetryAfter(response) });
  if (status === 401 || status === 403) return new AuthenticationError(message, options);
  if (status >= 500) return unavailable(message, response, options);
  return new ValidationError(message, options);
}

function optionalRetryAfter(response: Response): { retryAfter?: number } {
  const retryAfter = retryAfterSeconds(response.headers);
  return retryAfter === undefined ? {} : { retryAfter };
}

/** ProviderUnavailableError has no retry delay of its own; `retryAfter` (seconds) is attached when FCM sent one. */
function unavailable(message: string, response: Response, options: { provider: string; raw: unknown }): ProviderUnavailableError {
  const error = new ProviderUnavailableError(message, options);
  const retryAfter = retryAfterSeconds(response.headers);
  if (retryAfter !== undefined) Object.defineProperty(error, 'retryAfter', { value: retryAfter, enumerable: true });
  return error;
}

/** `Retry-After` as seconds: either a number of seconds or an HTTP date. */
function retryAfterSeconds(headers: Headers): number | undefined {
  const value = headers.get('retry-after');
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds > 0 ? seconds : undefined;
  const date = Date.parse(value);
  if (Number.isNaN(date)) return undefined;
  const wait = Math.ceil((date - Date.now()) / 1000);
  return wait > 0 ? wait : undefined;
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}
