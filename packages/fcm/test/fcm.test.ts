import { createVerify, generateKeyPairSync } from 'node:crypto';
import {
  AuthenticationError,
  createRelayo,
  ProviderUnavailableError,
  RateLimitError,
  RejectedError,
  ValidationError,
  type PushMessage,
} from '@alimzen/relayo';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fcm, type FcmServiceAccount } from '../src/index.js';

// A real keypair, made fresh for every run: no key is committed.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PRIVATE_BODY = PRIVATE_PEM.replace(/-----[A-Z ]+-----|\s/g, '');

const account: FcmServiceAccount = {
  type: 'service_account',
  project_id: 'demo-project',
  private_key_id: 'key-id-1',
  private_key: PRIVATE_PEM,
  client_email: 'relayo@demo-project.iam.gserviceaccount.com',
};

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_URL = 'https://fcm.googleapis.com/v1/projects/demo-project/messages:send';
const TOKEN = 'fcm-token-abc';
const MESSAGE_NAME = 'projects/demo-project/messages/0:1700000000000000%abc';

interface Call {
  url: string;
  init: RequestInit;
  json: any;
  form: URLSearchParams | undefined;
}

/** A fake `fetch` that answers the token endpoint and the send endpoint, and records every call. */
function fakeGoogle(options: { send?: (call: Call, n: number) => Response; token?: (call: Call, n: number) => Response } = {}) {
  const calls: Call[] = [];
  let tokens = 0;
  let sends = 0;
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    const body = init?.body;
    const call: Call = {
      url: href,
      init: init ?? {},
      json: href === TOKEN_URL || typeof body !== 'string' ? undefined : JSON.parse(body),
      form: href === TOKEN_URL ? new URLSearchParams(String(body)) : undefined,
    };
    calls.push(call);
    if (href === TOKEN_URL) {
      tokens++;
      return options.token?.(call, tokens) ?? Response.json({ access_token: `access-${tokens}`, expires_in: 3600, token_type: 'Bearer' });
    }
    sends++;
    return options.send?.(call, sends) ?? Response.json({ name: MESSAGE_NAME });
  });
  return {
    fetch: fetch as unknown as typeof globalThis.fetch,
    calls,
    tokenCalls: () => calls.filter((c) => c.url === TOKEN_URL),
    sendCalls: () => calls.filter((c) => c.url !== TOKEN_URL),
  };
}

const ctx = { messageId: 'msg_1' };
const to = (...tokens: string[]) => tokens.map((address) => ({ address }));
const push = (extra: Partial<PushMessage> = {}): PushMessage => ({ to: { address: TOKEN }, title: 'Hello', body: 'World', ...extra });

const fcmError = (status: number, errorCode: string, rpcStatus: string, message = 'boom', headers: Record<string, string> = {}, extraDetails: unknown[] = []) =>
  new Response(
    JSON.stringify({
      error: {
        code: status,
        message,
        status: rpcStatus,
        details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }, ...extraDetails],
      },
    }),
    { status, headers: { 'content-type': 'application/json', ...headers } },
  );

async function failure(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    () => {
      throw new Error('expected the send to fail');
    },
    (error: unknown) => error,
  );
}

afterEach(() => vi.useRealTimers());

describe('request body', () => {
  it('maps a notification-only message and posts to the project endpoint with a bearer token', async () => {
    const google = fakeGoogle();
    const result = await fcm({ serviceAccount: account, fetch: google.fetch }).send(push(), ctx);

    expect(result).toEqual({ messageId: 'msg_1', provider: 'fcm', status: 'queued', providerMessageId: MESSAGE_NAME });
    const [call] = google.sendCalls();
    expect(call!.url).toBe(SEND_URL);
    expect(call!.init.method).toBe('POST');
    expect(call!.init.headers).toMatchObject({ Authorization: 'Bearer access-1', 'Content-Type': 'application/json' });
    expect(call!.json).toEqual({ message: { token: TOKEN, notification: { title: 'Hello', body: 'World' } } });
  });

  it('maps a data-only message without a notification block', async () => {
    const google = fakeGoogle();
    await fcm({ serviceAccount: account, fetch: google.fetch }).send({ to: { address: TOKEN }, data: { orderId: '42', kind: 'sync' } }, ctx);
    expect(google.sendCalls()[0]!.json).toEqual({ message: { token: TOKEN, data: { orderId: '42', kind: 'sync' } } });
  });

  it('maps the image into the notification', async () => {
    const google = fakeGoogle();
    await fcm({ serviceAccount: account, fetch: google.fetch }).send(push({ imageUrl: 'https://cdn.example.com/a.png' }), ctx);
    expect(google.sendCalls()[0]!.json.message.notification).toEqual({ title: 'Hello', body: 'World', image: 'https://cdn.example.com/a.png' });
  });

  it('maps priority, ttl and collapse key for Android, APNs and web push', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-07T12:00:00Z'));
    const google = fakeGoogle();
    await fcm({ serviceAccount: account, fetch: google.fetch }).send(push({ priority: 'high', ttlSeconds: 3600, collapseKey: 'news' }), ctx);

    const { message } = google.sendCalls()[0]!.json;
    const now = Math.floor(Date.parse('2026-12-07T12:00:00Z') / 1000);
    expect(message.android).toEqual({ priority: 'HIGH', ttl: '3600s', collapse_key: 'news' });
    expect(message.apns).toEqual({
      headers: { 'apns-priority': '10', 'apns-expiration': String(now + 3600), 'apns-collapse-id': 'news' },
    });
    expect(message.webpush).toEqual({ headers: { Urgency: 'high', TTL: '3600' } });
  });

  it('maps normal priority and a zero ttl ("now or never")', async () => {
    const google = fakeGoogle();
    await fcm({ serviceAccount: account, fetch: google.fetch }).send(push({ priority: 'normal', ttlSeconds: 0 }), ctx);
    const { message } = google.sendCalls()[0]!.json;
    expect(message.android).toEqual({ priority: 'NORMAL', ttl: '0s' });
    expect(message.apns.headers).toEqual({ 'apns-priority': '5', 'apns-expiration': '0' });
    expect(message.webpush.headers).toEqual({ Urgency: 'normal', TTL: '0' });
  });

  it('sends data-only messages to Apple with priority 5 even when high is asked (FCM rejects 10)', async () => {
    const google = fakeGoogle();
    await fcm({ serviceAccount: account, fetch: google.fetch }).send({ to: { address: TOKEN }, data: { a: 'b' }, priority: 'high' }, ctx);
    const { message } = google.sendCalls()[0]!.json;
    expect(message.android.priority).toBe('HIGH');
    expect(message.apns.headers['apns-priority']).toBe('5');
  });

  it('omits every block that is not set', async () => {
    const google = fakeGoogle();
    await fcm({ serviceAccount: account, fetch: google.fetch }).send(push(), ctx);
    expect(Object.keys(google.sendCalls()[0]!.json.message).sort()).toEqual(['notification', 'token']);
  });

  it('merges providerOptions deeply into the message and keeps the token as the only target', async () => {
    const google = fakeGoogle();
    await fcm({ serviceAccount: account, fetch: google.fetch }).send(
      push({
        priority: 'high',
        ttlSeconds: 60,
        providerOptions: {
          android: { notification: { channel_id: 'alerts' }, priority: 'NORMAL' },
          apns: { headers: { 'apns-push-type': 'alert' }, payload: { aps: { sound: 'default' } } },
          topic: 'news',
          condition: "'a' in topics",
          token: 'other-token',
        },
      }),
      ctx,
    );
    const { message } = google.sendCalls()[0]!.json;
    expect(message.token).toBe(TOKEN);
    expect(message.topic).toBeUndefined();
    expect(message.condition).toBeUndefined();
    expect(message.android).toEqual({ priority: 'NORMAL', ttl: '60s', notification: { channel_id: 'alerts' } });
    expect(message.apns.headers).toMatchObject({ 'apns-priority': '10', 'apns-push-type': 'alert' });
    expect(message.apns.payload).toEqual({ aps: { sound: 'default' } });
    expect(message.notification).toEqual({ title: 'Hello', body: 'World' });
  });

  it('refuses reserved data keys before any request', async () => {
    const google = fakeGoogle();
    const driver = fcm({ serviceAccount: account, fetch: google.fetch });
    for (const key of ['from', 'message_type', 'google.sent_time', 'google_app_id', 'gcm.notification.title', 'gcm_x']) {
      const error = await failure(driver.send(push({ data: { [key]: 'x' } }), ctx));
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.message).toContain(`"${key}"`);
    }
    // collapse_key is documented as allowed in the payload.
    await driver.send(push({ data: { collapse_key: 'x', orderId: '1' } }), ctx);
    expect(google.tokenCalls()).toHaveLength(1);
    expect(google.sendCalls()).toHaveLength(1);
  });

  it('refuses a ttl over four weeks locally', async () => {
    const google = fakeGoogle();
    const error = await failure(fcm({ serviceAccount: account, fetch: google.fetch }).send(push({ ttlSeconds: 2_419_201 }), ctx));
    expect(error).toBeInstanceOf(ValidationError);
    expect(google.calls).toHaveLength(0);
  });

  it('adds the message id as analytics_label only when asked and allowed', async () => {
    const google = fakeGoogle();
    await fcm({ serviceAccount: account, fetch: google.fetch }).send(push(), ctx);
    expect(google.sendCalls()[0]!.json.message.fcm_options).toBeUndefined();

    const on = fcm({ serviceAccount: account, analyticsLabelFromMessageId: true, fetch: google.fetch });
    await on.send(push(), ctx);
    expect(google.sendCalls()[1]!.json.message.fcm_options).toEqual({ analytics_label: 'msg_1' });
    // 51 characters, and a character outside [a-zA-Z0-9-_.~%]: skipped rather than rejected by FCM.
    await on.send(push(), { messageId: 'x'.repeat(51) });
    await on.send(push(), { messageId: 'has space' });
    expect(google.sendCalls()[2]!.json.message.fcm_options).toBeUndefined();
    expect(google.sendCalls()[3]!.json.message.fcm_options).toBeUndefined();
  });

  it('sends validate_only when validateOnly is set', async () => {
    const google = fakeGoogle();
    await fcm({ serviceAccount: account, validateOnly: true, fetch: google.fetch }).send(push(), ctx);
    expect(google.sendCalls()[0]!.json).toEqual({ validate_only: true, message: { token: TOKEN, notification: { title: 'Hello', body: 'World' } } });
  });

  it('honours projectId, baseUrl and name', async () => {
    const google = fakeGoogle();
    const driver = fcm({ serviceAccount: account, projectId: 'other-project', baseUrl: 'https://fcm.example.test/', name: 'push-eu', fetch: google.fetch });
    const result = await driver.send(push(), ctx);
    expect(google.sendCalls()[0]!.url).toBe('https://fcm.example.test/v1/projects/other-project/messages:send');
    expect(result.provider).toBe('push-eu');
    expect(driver.name).toBe('push-eu');
  });

  it('declares the capabilities and has no webhooks', () => {
    const driver = fcm({ serviceAccount: account, fetch: fakeGoogle().fetch });
    expect(driver.channel).toBe('push');
    expect(driver.name).toBe('fcm');
    expect(driver.capabilities).toEqual({ batch: false, attachments: false, scheduling: false, tracking: false, webhooks: false, templates: false });
    expect(driver.verifyWebhook).toBeUndefined();
    expect(driver.parseWebhook).toBeUndefined();
  });
});

describe('authentication', () => {
  it('signs a valid RS256 JWT assertion for the token endpoint', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-07T12:00:00Z'));
    const google = fakeGoogle();
    await fcm({ serviceAccount: account, fetch: google.fetch }).send(push(), ctx);

    const [call] = google.tokenCalls();
    expect(call!.init.method).toBe('POST');
    expect(call!.init.headers).toMatchObject({ 'Content-Type': 'application/x-www-form-urlencoded' });
    expect(call!.form!.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');

    const assertion = call!.form!.get('assertion')!;
    const [header, claims, signature] = assertion.split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'key-id-1' });
    const iat = Math.floor(Date.parse('2026-12-07T12:00:00Z') / 1000);
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
      iss: account.client_email,
      sub: account.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: TOKEN_URL,
      iat,
      exp: iat + 3600,
    });
    const verifier = createVerify('RSA-SHA256').update(`${header}.${claims}`);
    expect(verifier.verify(publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    // The signature does not verify against another key.
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey;
    expect(createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(other, Buffer.from(signature, 'base64url'))).toBe(false);
  });

  it('accepts the service account as JSON text, and uses its token_uri as audience and endpoint', async () => {
    const google = fakeGoogle({ token: () => Response.json({ access_token: 'access-x', expires_in: 3600 }) });
    const tokenUri = 'https://auth.example.test/token';
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
      String(url) === tokenUri ? google.fetch(TOKEN_URL, init) : google.fetch(url, init),
    ) as unknown as typeof globalThis.fetch;
    await fcm({ serviceAccount: JSON.stringify({ ...account, token_uri: tokenUri }), fetch }).send(push(), ctx);
    expect(vi.mocked(fetch).mock.calls[0]![0]).toBe(tokenUri);
    const claims = JSON.parse(Buffer.from(google.tokenCalls()[0]!.form!.get('assertion')!.split('.')[1]!, 'base64url').toString());
    expect(claims.aud).toBe(tokenUri);
  });

  it('lets tokenUrl override where the assertion is posted', async () => {
    const calls: string[] = [];
    const fetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return String(url).endsWith('/token') ? Response.json({ access_token: 'a', expires_in: 3600 }) : Response.json({ name: 'n' });
    }) as unknown as typeof globalThis.fetch;
    await fcm({ serviceAccount: account, tokenUrl: 'https://proxy.example.test/token', fetch }).send(push(), ctx);
    expect(calls[0]).toBe('https://proxy.example.test/token');
  });

  it('caches the access token until a minute before it expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-07T12:00:00Z'));
    const google = fakeGoogle();
    const driver = fcm({ serviceAccount: account, fetch: google.fetch });

    await driver.send(push(), ctx);
    await driver.send(push(), ctx);
    expect(google.tokenCalls()).toHaveLength(1);

    vi.setSystemTime(new Date('2026-12-07T12:58:00Z')); // 58 min in: still more than 60 s left
    await driver.send(push(), ctx);
    expect(google.tokenCalls()).toHaveLength(1);

    vi.setSystemTime(new Date('2026-12-07T12:59:30Z')); // 30 s left: refresh
    await driver.send(push(), ctx);
    expect(google.tokenCalls()).toHaveLength(2);
    expect(google.sendCalls().map((c) => (c.init.headers as Record<string, string>).Authorization)).toEqual([
      'Bearer access-1',
      'Bearer access-1',
      'Bearer access-1',
      'Bearer access-2',
    ]);
  });

  it('honours a short expires_in', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-07T12:00:00Z'));
    const google = fakeGoogle({ token: (_c, n) => Response.json({ access_token: `short-${n}`, expires_in: 90 }) });
    const driver = fcm({ serviceAccount: account, fetch: google.fetch });
    await driver.send(push(), ctx);
    vi.setSystemTime(new Date('2026-12-07T12:00:40Z'));
    await driver.send(push(), ctx);
    expect(google.tokenCalls()).toHaveLength(2);
  });

  it('shares one refresh between concurrent sends', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const google = fakeGoogle();
    const slow = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === TOKEN_URL) await gate;
      return google.fetch(url, init);
    }) as unknown as typeof globalThis.fetch;
    const driver = fcm({ serviceAccount: account, fetch: slow });

    const sends = [1, 2, 3, 4, 5].map(() => driver.send(push(), ctx));
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await Promise.all(sends);
    expect(google.tokenCalls()).toHaveLength(1);
    expect(google.sendCalls()).toHaveLength(5);
  });

  it('does not cache a failed refresh', async () => {
    const google = fakeGoogle({ token: (_c, n) => (n === 1 ? new Response('down', { status: 503 }) : Response.json({ access_token: 'ok', expires_in: 3600 })) });
    const driver = fcm({ serviceAccount: account, fetch: google.fetch });
    expect(await failure(driver.send(push(), ctx))).toBeInstanceOf(ProviderUnavailableError);
    await driver.send(push(), ctx);
    expect(google.tokenCalls()).toHaveLength(2);
  });

  it('on a 401 drops the token, refreshes once and retries', async () => {
    const google = fakeGoogle({
      send: (call, n) =>
        n === 1
          ? fcmError(401, 'UNAUTHENTICATED', 'UNAUTHENTICATED', 'Request had invalid authentication credentials.')
          : Response.json({ name: MESSAGE_NAME }),
    });
    const driver = fcm({ serviceAccount: account, fetch: google.fetch });
    const result = await driver.send(push(), ctx);

    expect(result.providerMessageId).toBe(MESSAGE_NAME);
    expect(google.tokenCalls()).toHaveLength(2);
    expect(google.sendCalls().map((c) => (c.init.headers as Record<string, string>).Authorization)).toEqual(['Bearer access-1', 'Bearer access-2']);
    // The new token is the cached one.
    await driver.send(push(), ctx);
    expect(google.tokenCalls()).toHaveLength(2);
  });

  it('on a second 401 fails with AuthenticationError and does not retry again', async () => {
    const google = fakeGoogle({ send: () => fcmError(401, 'UNAUTHENTICATED', 'UNAUTHENTICATED', 'invalid credentials') });
    const error = await failure(fcm({ serviceAccount: account, fetch: google.fetch }).send(push(), ctx));
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.retryable).toBe(false);
    expect(google.sendCalls()).toHaveLength(2);
    expect(google.tokenCalls()).toHaveLength(2);
  });

  it('does not refresh on THIRD_PARTY_AUTH_ERROR, a 401 about APNs / web push credentials', async () => {
    const google = fakeGoogle({ send: () => fcmError(401, 'THIRD_PARTY_AUTH_ERROR', 'UNAUTHENTICATED', 'APNs certificate invalid') });
    const error = await failure(fcm({ serviceAccount: account, fetch: google.fetch }).send(push(), ctx));
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(google.sendCalls()).toHaveLength(1);
    expect(google.tokenCalls()).toHaveLength(1);
  });

  it('maps token endpoint failures: invalid_grant and invalid_client are AuthenticationError, 5xx and network are unavailable', async () => {
    const tokenFails = (response: () => Response) =>
      failure(fcm({ serviceAccount: account, fetch: fakeGoogle({ token: response }).fetch }).send(push(), ctx));

    const grant = await tokenFails(() => Response.json({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }, { status: 400 }));
    expect(grant).toBeInstanceOf(AuthenticationError);
    expect(grant.message).toContain('invalid_grant');
    expect(grant.message).toContain('Invalid JWT Signature.');
    expect(await tokenFails(() => Response.json({ error: 'invalid_client' }, { status: 401 }))).toBeInstanceOf(AuthenticationError);
    const unavailable = await tokenFails(() => new Response('oops', { status: 502 }));
    expect(unavailable).toBeInstanceOf(ProviderUnavailableError);
    expect(unavailable.retryable).toBe(true);
    expect(await tokenFails(() => Response.json({ foo: 'bar' }))).toBeInstanceOf(ProviderUnavailableError);

    const offline = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof globalThis.fetch;
    const network = await failure(fcm({ serviceAccount: account, fetch: offline }).send(push(), ctx));
    expect(network).toBeInstanceOf(ProviderUnavailableError);
    expect(network.message).toContain('token request failed');
  });

  it('uses a custom accessToken function and needs no service account', async () => {
    const google = fakeGoogle();
    const accessToken = vi.fn(async () => 'adc-token');
    await fcm({ accessToken, projectId: 'demo-project', fetch: google.fetch }).send(push(), ctx);
    expect(google.tokenCalls()).toHaveLength(0);
    expect(google.sendCalls()[0]!.init.headers).toMatchObject({ Authorization: 'Bearer adc-token' });
    expect(google.sendCalls()[0]!.url).toBe(SEND_URL);
  });

  it('calls the accessToken function again after a 401, once', async () => {
    let n = 0;
    const accessToken = vi.fn(() => `adc-${++n}`);
    const google = fakeGoogle({ send: (_c, count) => (count === 1 ? fcmError(401, 'UNAUTHENTICATED', 'UNAUTHENTICATED') : Response.json({ name: 'n' })) });
    await fcm({ accessToken, projectId: 'demo-project', fetch: google.fetch }).send(push(), ctx);
    expect(accessToken).toHaveBeenCalledTimes(2);

    const failing = fakeGoogle({ send: () => fcmError(401, 'UNAUTHENTICATED', 'UNAUTHENTICATED') });
    const error = await failure(fcm({ accessToken, projectId: 'demo-project', fetch: failing.fetch }).send(push(), ctx));
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(failing.sendCalls()).toHaveLength(2);
  });

  it('wraps a failing or empty accessToken function in AuthenticationError', async () => {
    const google = fakeGoogle();
    const broken = fcm({
      accessToken: () => {
        throw new Error('metadata server unreachable');
      },
      projectId: 'demo-project',
      fetch: google.fetch,
    });
    const error = await failure(broken.send(push(), ctx));
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toContain('metadata server unreachable');
    expect(await failure(fcm({ accessToken: () => '', projectId: 'demo-project', fetch: google.fetch }).send(push(), ctx))).toBeInstanceOf(AuthenticationError);
    expect(google.calls).toHaveLength(0);
  });

  it('prefers accessToken over the service account when both are given', async () => {
    const google = fakeGoogle();
    await fcm({ serviceAccount: account, accessToken: () => 'mine', fetch: google.fetch }).send(push(), ctx);
    expect(google.tokenCalls()).toHaveLength(0);
    expect(google.sendCalls()[0]!.init.headers).toMatchObject({ Authorization: 'Bearer mine' });
  });
});

describe('errors', () => {
  const sendFails = (response: Response, message: PushMessage = push()) =>
    failure(fcm({ serviceAccount: account, fetch: fakeGoogle({ send: () => response }).fetch }).send(message, ctx));

  it('UNREGISTERED (404) is a RejectedError: the token is dead and should be deleted', async () => {
    const error = await sendFails(fcmError(404, 'UNREGISTERED', 'NOT_FOUND', 'Requested entity was not found.'));
    expect(error).toBeInstanceOf(RejectedError);
    expect(error.retryable).toBe(false);
    expect(error.provider).toBe('fcm');
    expect(error.message).toContain('UNREGISTERED');
    expect(error.raw.error.status).toBe('NOT_FOUND');
  });

  it('SENDER_ID_MISMATCH (403) is a RejectedError', async () => {
    const error = await sendFails(fcmError(403, 'SENDER_ID_MISMATCH', 'PERMISSION_DENIED', 'SenderId mismatch'));
    expect(error).toBeInstanceOf(RejectedError);
    expect(error.retryable).toBe(false);
  });

  it('INVALID_ARGUMENT is a RejectedError when it points at the token, a ValidationError otherwise', async () => {
    const badToken = await sendFails(
      fcmError(400, 'INVALID_ARGUMENT', 'INVALID_ARGUMENT', 'Invalid value at message.token', {}, [
        { '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'message.token', description: 'invalid' }] },
      ]),
    );
    expect(badToken).toBeInstanceOf(RejectedError);

    // The documented example of a malformed token carries no fieldViolations, only the message.
    const documented = await sendFails(fcmError(400, 'INVALID_ARGUMENT', 'INVALID_ARGUMENT', 'The registration token is not a valid FCM registration token'));
    expect(documented).toBeInstanceOf(RejectedError);

    const badPayload = await sendFails(
      fcmError(400, 'INVALID_ARGUMENT', 'INVALID_ARGUMENT', "Invalid value at 'message.data[0].value'", {}, [
        { '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'message.data[0].value', description: 'bad' }] },
      ]),
    );
    expect(badPayload).toBeInstanceOf(ValidationError);
    expect(badPayload.retryable).toBe(false);
  });

  it('a bare 404 (no FCM error code, e.g. a wrong project id) is not a dead token', async () => {
    const error = await sendFails(new Response(JSON.stringify({ error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } }), { status: 404 }));
    expect(error).toBeInstanceOf(ValidationError);
  });

  it('QUOTA_EXCEEDED (429) is a RateLimitError with retryAfter from Retry-After', async () => {
    const error = await sendFails(fcmError(429, 'QUOTA_EXCEEDED', 'RESOURCE_EXHAUSTED', 'Quota exceeded', { 'retry-after': '120' }));
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.retryable).toBe(true);
    expect(error.retryAfter).toBe(120);

    const none = await sendFails(fcmError(429, 'QUOTA_EXCEEDED', 'RESOURCE_EXHAUSTED'));
    expect(none).toBeInstanceOf(RateLimitError);
    expect(none.retryAfter).toBeUndefined();
  });

  it('reads Retry-After given as an HTTP date', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-07T12:00:00Z'));
    const error = await sendFails(fcmError(429, 'QUOTA_EXCEEDED', 'RESOURCE_EXHAUSTED', 'x', { 'retry-after': 'Mon, 07 Dec 2026 12:01:00 GMT' }));
    expect(error.retryAfter).toBe(60);
  });

  it('UNAVAILABLE (503) and INTERNAL (500) are ProviderUnavailableError, with retryAfter when sent', async () => {
    const overloaded = await sendFails(fcmError(503, 'UNAVAILABLE', 'UNAVAILABLE', 'overloaded', { 'retry-after': '30' }));
    expect(overloaded).toBeInstanceOf(ProviderUnavailableError);
    expect(overloaded.retryable).toBe(true);
    expect(overloaded.retryAfter).toBe(30);

    const internal = await sendFails(fcmError(500, 'INTERNAL', 'INTERNAL', 'internal'));
    expect(internal).toBeInstanceOf(ProviderUnavailableError);
    expect(internal.retryable).toBe(true);
    expect(internal.retryAfter).toBeUndefined();
  });

  it('THIRD_PARTY_AUTH_ERROR, THIRD_PARTY_PERMISSION_DENIED and PERMISSION_DENIED are AuthenticationError', async () => {
    for (const response of [
      fcmError(401, 'THIRD_PARTY_AUTH_ERROR', 'UNAUTHENTICATED', 'APNs key missing'),
      fcmError(403, 'THIRD_PARTY_PERMISSION_DENIED', 'PERMISSION_DENIED', 'web push denied'),
      new Response(JSON.stringify({ error: { code: 403, message: 'Permission denied', status: 'PERMISSION_DENIED' } }), { status: 403 }),
    ]) {
      const error = await sendFails(response);
      expect(error).toBeInstanceOf(AuthenticationError);
      expect(error.retryable).toBe(false);
    }
  });

  it('falls back to the HTTP status when the body is not an FCM error', async () => {
    expect(await sendFails(new Response('<html>', { status: 502 }))).toBeInstanceOf(ProviderUnavailableError);
    expect(await sendFails(new Response('', { status: 429, headers: { 'retry-after': '5' } }))).toMatchObject({ retryAfter: 5 });
    expect(await sendFails(new Response('', { status: 400 }))).toBeInstanceOf(ValidationError);
  });

  it('network errors and timeouts are ProviderUnavailableError', async () => {
    const google = fakeGoogle();
    const offline = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === TOKEN_URL) return google.fetch(url, init);
      throw new TypeError('fetch failed');
    }) as unknown as typeof globalThis.fetch;
    const error = await failure(fcm({ serviceAccount: account, fetch: offline }).send(push(), ctx));
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error.retryable).toBe(true);

    const hang = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === TOKEN_URL) return google.fetch(url, init);
      return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    }) as unknown as typeof globalThis.fetch;
    const timeout = await failure(fcm({ serviceAccount: account, timeoutMs: 20, fetch: hang }).send(push(), ctx));
    expect(timeout).toBeInstanceOf(ProviderUnavailableError);
  });
});

describe('several tokens', () => {
  const sendTo = (driver: ReturnType<typeof fcm>, ...tokens: string[]) => driver.send({ to: to(...tokens), title: 'Hi' }, ctx);
  const target = (call: Call) => call.json.message.token as string;

  it('sends one request per token and keeps the first message name', async () => {
    const google = fakeGoogle({ send: (_c, n) => Response.json({ name: `projects/demo-project/messages/${n}` }) });
    const result = await sendTo(fcm({ serviceAccount: account, fetch: google.fetch }), 'tok-a', 'tok-b', 'tok-c');
    expect(google.sendCalls().map(target)).toEqual(['tok-a', 'tok-b', 'tok-c']);
    expect(google.tokenCalls()).toHaveLength(1);
    expect(result.providerMessageId).toBe('projects/demo-project/messages/1');
    expect(result.rejectedRecipients).toBeUndefined();
  });

  it('skips a rejected token and reports it in rejectedRecipients', async () => {
    const google = fakeGoogle({ send: (call) => (target(call) === 'tok-b' ? fcmError(404, 'UNREGISTERED', 'NOT_FOUND') : Response.json({ name: 'n1' })) });
    const result = await sendTo(fcm({ serviceAccount: account, fetch: google.fetch }), 'tok-a', 'tok-b', 'tok-c');
    expect(result).toMatchObject({ providerMessageId: 'n1', rejectedRecipients: ['tok-b'], status: 'queued' });
    expect(google.sendCalls()).toHaveLength(3);
  });

  it('throws when every token is rejected, naming them in raw', async () => {
    const google = fakeGoogle({ send: () => fcmError(404, 'UNREGISTERED', 'NOT_FOUND') });
    const error = await failure(sendTo(fcm({ serviceAccount: account, fetch: google.fetch }), 'tok-a', 'tok-b'));
    expect(error).toBeInstanceOf(RejectedError);
    expect(error.raw.rejectedRecipients).toEqual(['tok-a', 'tok-b']);
  });

  it('a single rejected token throws the original error', async () => {
    const google = fakeGoogle({ send: () => fcmError(404, 'UNREGISTERED', 'NOT_FOUND') });
    const error = await failure(sendTo(fcm({ serviceAccount: account, fetch: google.fetch }), 'tok-a'));
    expect(error).toBeInstanceOf(RejectedError);
    expect(error.raw.error.status).toBe('NOT_FOUND');
  });

  it('throws immediately on any other error', async () => {
    const google = fakeGoogle({ send: (call) => (target(call) === 'tok-b' ? fcmError(503, 'UNAVAILABLE', 'UNAVAILABLE') : Response.json({ name: 'n' })) });
    const error = await failure(sendTo(fcm({ serviceAccount: account, fetch: google.fetch }), 'tok-a', 'tok-b', 'tok-c'));
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(google.sendCalls().map(target)).toEqual(['tok-a', 'tok-b']);
  });
});

describe('construction', () => {
  const failsWith = (options: Parameters<typeof fcm>[0]) => {
    try {
      fcm(options);
    } catch (error) {
      return error as Error;
    }
    throw new Error('expected fcm() to throw');
  };

  it('needs a serviceAccount or an accessToken', () => {
    expect(failsWith({})).toBeInstanceOf(ValidationError);
  });

  it('needs a project id', () => {
    const { project_id: _omit, ...noProject } = account;
    expect(failsWith({ serviceAccount: noProject })).toBeInstanceOf(ValidationError);
    expect(failsWith({ accessToken: () => 'x' })).toBeInstanceOf(ValidationError);
    expect(() => fcm({ serviceAccount: noProject, projectId: 'demo-project' })).not.toThrow();
  });

  it('rejects malformed service accounts without echoing them', () => {
    expect(failsWith({ serviceAccount: '{not json' })).toBeInstanceOf(ValidationError);
    expect(failsWith({ serviceAccount: '[]' })).toBeInstanceOf(ValidationError);
    expect(failsWith({ serviceAccount: { ...account, client_email: '' } })).toBeInstanceOf(ValidationError);
    expect(failsWith({ serviceAccount: { ...account, private_key: '' } })).toBeInstanceOf(ValidationError);
    const garbage = failsWith({ serviceAccount: { ...account, private_key: '-----BEGIN PRIVATE KEY-----\nbm90IGEga2V5\n-----END PRIVATE KEY-----\n' } });
    expect(garbage).toBeInstanceOf(ValidationError);
    expect(garbage.message).not.toContain('bm90IGEga2V5');
    expect(garbage.cause).toBeUndefined();

    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(failsWith({ serviceAccount: { ...account, private_key: ec } }).message).toContain('RSA');
  });

  it('a JSON string with a broken key does not leak the key', () => {
    const text = JSON.stringify({ ...account, private_key: PRIVATE_PEM.slice(0, 80) });
    const error = failsWith({ serviceAccount: text });
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).not.toContain(PRIVATE_PEM.slice(27, 60));
  });
});

describe('secrets', () => {
  it('never put the private key or access tokens in errors, raw or results', async () => {
    const SECRET_TOKEN = 'access-secret-value';
    const everything = (error: any) => [error.message, error.stack, JSON.stringify(error.raw ?? null), String(error.cause ?? '')].join('\n');
    const mustBeClean = (text: string) => {
      expect(text).not.toContain(PRIVATE_BODY.slice(0, 60));
      expect(text).not.toContain('PRIVATE KEY');
      expect(text).not.toContain(SECRET_TOKEN);
    };
    const token = () => Response.json({ access_token: SECRET_TOKEN, expires_in: 3600 });

    for (const send of [
      () => fcmError(401, 'UNAUTHENTICATED', 'UNAUTHENTICATED'),
      () => fcmError(404, 'UNREGISTERED', 'NOT_FOUND'),
      () => fcmError(503, 'UNAVAILABLE', 'UNAVAILABLE'),
      () => fcmError(400, 'INVALID_ARGUMENT', 'INVALID_ARGUMENT', 'bad'),
    ]) {
      mustBeClean(everything(await failure(fcm({ serviceAccount: account, fetch: fakeGoogle({ send, token }).fetch }).send(push(), ctx))));
    }
    const grant = fakeGoogle({ token: () => Response.json({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }, { status: 400 }) });
    mustBeClean(everything(await failure(fcm({ serviceAccount: account, fetch: grant.fetch }).send(push(), ctx))));

    const ok = fakeGoogle({ token });
    const result = await fcm({ serviceAccount: account, fetch: ok.fetch }).send(push(), ctx);
    mustBeClean(JSON.stringify(result));
    // The key is only ever in the signed assertion's signature, never in clear in what is sent.
    expect(JSON.stringify(ok.calls.map((c) => [c.url, c.json, c.form?.get('assertion')?.split('.').slice(0, 2)]))).not.toContain(PRIVATE_BODY.slice(0, 60));
  });
});

describe('with Relayo', () => {
  it('sends end to end through createRelayo({ push })', async () => {
    const google = fakeGoogle();
    const relayo = createRelayo({ push: fcm({ serviceAccount: account, fetch: google.fetch }), generateId: () => 'msg_e2e' });

    const result = await relayo.push.send({ to: to('tok-a', 'tok-b'), title: 'Order shipped', data: { orderId: '42' }, priority: 'high', metadata: { userId: '7' } });

    expect(result).toMatchObject({ messageId: 'msg_e2e', provider: 'fcm', providerMessageId: MESSAGE_NAME, status: 'queued' });
    expect(google.sendCalls()).toHaveLength(2);
    expect(google.sendCalls()[0]!.json.message).toMatchObject({ token: 'tok-a', notification: { title: 'Order shipped' }, data: { orderId: '42' }, android: { priority: 'HIGH' } });
  });

  it('surfaces rejectedRecipients and rejections through the core', async () => {
    const google = fakeGoogle({ send: (call) => (call.json.message.token === 'tok-dead' ? fcmError(404, 'UNREGISTERED', 'NOT_FOUND') : Response.json({ name: 'n' })) });
    const relayo = createRelayo({ push: fcm({ serviceAccount: account, fetch: google.fetch }) });

    const mixed = await relayo.push.send({ to: to('tok-ok', 'tok-dead'), body: 'hi' });
    expect(mixed.rejectedRecipients).toEqual(['tok-dead']);

    const error = await failure(relayo.push.send({ to: to('tok-dead'), body: 'hi' }));
    expect(error).toBeInstanceOf(RejectedError);
  });

  it('is validated by the core before it reaches the driver', async () => {
    const google = fakeGoogle();
    const relayo = createRelayo({ push: fcm({ serviceAccount: account, fetch: google.fetch }) });
    expect(await failure(relayo.push.send({ to: to('tok-a') }))).toBeInstanceOf(ValidationError);
    expect(google.calls).toHaveLength(0);
  });
});
