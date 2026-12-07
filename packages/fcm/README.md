# @alimzen/relayo-fcm

[Firebase Cloud Messaging](https://firebase.google.com/docs/cloud-messaging) (HTTP v1) push driver for [Relayo](https://github.com/Alimzen/relayo): sends notifications and data messages to Android, iOS (through APNs) and web push device tokens on the `push` channel.

```sh
npm install @alimzen/relayo @alimzen/relayo-fcm
```

No dependencies besides the core; uses `fetch` and `node:crypto` (Node 20+). The OAuth 2.0 JWT is signed by the driver, so there is no `google-auth-library`.

## Sending

```ts
import { createRelayo } from '@alimzen/relayo';
import { fcm } from '@alimzen/relayo-fcm';

const relayo = createRelayo({
  push: fcm({
    // The service account key file of your Firebase project: the object, or its JSON text.
    serviceAccount: process.env.FIREBASE_SERVICE_ACCOUNT!,
  }),
});

await relayo.push.send({
  to: { address: 'fcm-token-abc' }, // a device (registration) token
  title: 'Order shipped',
  body: 'Your order #42 is on its way',
  data: { orderId: '42' },
  priority: 'high',
  ttlSeconds: 3600,
  collapseKey: 'order-42',
});
```

- `to` addresses are device tokens. One request per token (`POST /v1/projects/{projectId}/messages:send`).
- `title`, `body` and `imageUrl` go in FCM's `notification`; `data` (string values) in `data`. A message with only `data` reaches the app without showing anything.
- Fields that are not set are left out of the request. `providerMessageId` is the `name` FCM answers (`projects/{id}/messages/{id}`).
- Capabilities: no batch, attachments, scheduling, tracking, templates or webhooks.

### Options

| Option | |
| --- | --- |
| `serviceAccount` | Key file as an object or JSON text: `client_email`, `private_key` and `project_id` (or `projectId`) are read; `private_key_id` goes in the JWT `kid`; `token_uri` is the JWT audience and token endpoint. A malformed key throws a `ValidationError` at construction, without echoing it. |
| `accessToken` | `() => string \| Promise<string>`: you authenticate (Workload Identity, Application Default Credentials, a token broker). No service account needed, but then set `projectId`. Called before every request, so cache inside it; called once more after a 401. Wins over `serviceAccount` if both are given. |
| `projectId` | Defaults to the service account's `project_id`. |
| `validateOnly` | Sends FCM's `validate_only`: the request is checked, nothing is delivered. |
| `analyticsLabelFromMessageId` | Puts Relayo's message id in `fcm_options.analytics_label` (see below). Off by default. |
| `baseUrl`, `tokenUrl`, `timeoutMs`, `name`, `fetch` | `https://fcm.googleapis.com`, the service account's `token_uri` or `https://oauth2.googleapis.com/token`, 30000, `"fcm"`, global `fetch`. |

### How the fields map

| `PushMessage` | FCM v1 `message` |
| --- | --- |
| `title`, `body`, `imageUrl` | `notification.title`, `.body`, `.image` |
| `data` | `data` |
| `priority` | `android.priority` `HIGH` / `NORMAL`; `apns.headers["apns-priority"]` `10` / `5`; `webpush.headers.Urgency` `high` / `normal` |
| `ttlSeconds` | `android.ttl` as a duration (`"3600s"`); `apns.headers["apns-expiration"]` as an absolute UNIX time in seconds (`0` stays `0`: try once, now); `webpush.headers.TTL` |
| `collapseKey` | `android.collapse_key`; `apns.headers["apns-collapse-id"]` |

Notes:

- Data-only messages to Apple devices must go with priority 5, and FCM answers `INVALID_ARGUMENT` to 10: so `priority: 'high'` on a message without `title`/`body` sends `apns-priority: 5` (Android still gets `HIGH`).
- FCM keeps a message at most four weeks (2,419,200 s); a larger `ttlSeconds` is a `ValidationError` before any request.
- Data keys FCM keeps for itself are refused with a `ValidationError` before any request: `from`, `message_type` and anything starting with `google` or `gcm`. FCM's two reference pages disagree on the list (the error-code page names `from`, `gcm` and the `google` prefix; the message reference names `from`, `message_type`, `google.` and `gcm.notification.`); the driver refuses both lists, `gcm` as a prefix. `collapse_key` is allowed in `data` (FCM overrides it).
- Payloads are limited to 4096 bytes (keys and values); FCM enforces it and the driver reports its `INVALID_ARGUMENT` as a `ValidationError`.
- The request uses the snake_case names of the official examples (`collapse_key`, `validate_only`, `analytics_label`).

### Platform details with `providerOptions`

`providerOptions` is merged into the FCM `message` (deep merge; arrays and scalars replace) so you can set anything Android, APNs or web push support, or override what the driver derived:

```ts
await relayo.push.send({
  to: { address: 'fcm-token-abc' },
  title: 'Break news',
  body: 'Something happened',
  providerOptions: {
    android: { notification: { channel_id: 'alerts', sound: 'default' } },
    apns: { headers: { 'apns-push-type': 'alert' }, payload: { aps: { sound: 'default', badge: 1 } } }, // iOS, through APNs
    webpush: { fcm_options: { link: 'https://app.example.com/news' } }, // web push
  },
});
```

The target is always the device token: `token` is set last, and `topic`, `condition` and `fid` in `providerOptions` are dropped. Use the snake_case names the driver uses. Sending data-only messages that must wake an iOS app (`content-available`) takes `apns.payload.aps` through `providerOptions`.

## Authentication

The driver signs an RS256 JWT with the service account key (header `alg`, `typ`, `kid`; claims `iss` and `sub` = `client_email`, scope `https://www.googleapis.com/auth/firebase.messaging`, `aud` = `token_uri`, `iat`, `exp` one hour later) and exchanges it at the token endpoint (`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`).

- The access token is cached until 60 seconds before `expires_in`; concurrent sends share one refresh.
- On a 401 from FCM the driver drops the token, gets a new one and retries that request once. A `THIRD_PARTY_AUTH_ERROR` (also a 401, about the APNs or web push credentials) is not retried: a new Google token would not fix it.
- Token endpoint errors: `invalid_grant`, `invalid_client` and the like are `AuthenticationError`; 5xx and network failures are `ProviderUnavailableError`.
- The private key and access tokens are never logged and never part of an error message or `raw`.

With `accessToken` you bring the token yourself, for example on Google Cloud with Application Default Credentials:

```ts
import { GoogleAuth } from 'google-auth-library'; // your dependency, not the driver's

const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/firebase.messaging'] });
fcm({ projectId: 'my-project', accessToken: async () => (await auth.getAccessToken())! });
```

## Errors

| FCM error | HTTP | Relayo error |
| --- | --- | --- |
| `UNREGISTERED` | 404 | `RejectedError`: the token is no longer valid |
| `SENDER_ID_MISMATCH` | 403 | `RejectedError`: the token belongs to another sender (project) |
| `INVALID_ARGUMENT`, pointing at `message.token` (or the documented "not a valid FCM registration token") | 400 | `RejectedError` |
| `INVALID_ARGUMENT`, anything else (payload, ttl, data key, size) | 400 | `ValidationError` |
| `QUOTA_EXCEEDED` | 429 | `RateLimitError`, `retryAfter` from `Retry-After` (seconds or HTTP date) |
| `UNAVAILABLE`, `INTERNAL` | 503, 500 | `ProviderUnavailableError`, with `retryAfter` (seconds) when `Retry-After` came |
| `THIRD_PARTY_AUTH_ERROR`, `THIRD_PARTY_PERMISSION_DENIED`, `PERMISSION_DENIED`, `UNAUTHENTICATED` (after the one refresh) | 401, 403 | `AuthenticationError` |
| network failure, timeout | | `ProviderUnavailableError` |

The FCM-specific `errorCode` in `details` wins over the generic `status` (`SENDER_ID_MISMATCH` is a 403 `PERMISSION_DENIED`). A bare 404 without an FCM error code is a `ValidationError`, not a dead token: a wrong project id answers it for every token.

### An invalid token is a rejection, not a bounce

FCM tells you synchronously that a token is dead; there is no later event. So it is a `RejectedError`, never a `bounced` event, and **your app should delete that token**: it is the only signal you get that the app was uninstalled or the token expired.

With several recipients, a `RejectedError` for one token is skipped and the token goes in `SendResult.rejectedRecipients`; the rest are sent. If every token is rejected the driver throws a `RejectedError` whose `raw.rejectedRecipients` lists them; with one token, the original error. Any other error stops the send at once (tokens before it were already sent).

```ts
const result = await relayo.push.send({ to: tokens.map((address) => ({ address })), title: 'Hi' });
for (const token of result.rejectedRecipients ?? []) await db.deleteDeviceToken(token);

try {
  await relayo.push.send({ to: { address: token }, title: 'Hi' });
} catch (error) {
  if (error instanceof RejectedError) await db.deleteDeviceToken(token);
  else throw error;
}
```

Take care with `SENDER_ID_MISMATCH` and `INVALID_ARGUMENT`: they also come when the service account belongs to the wrong Firebase project. If every token starts failing at once, check the credentials before deleting tokens.

`failover()` stops at a `RejectedError` (it is not retryable, and another provider would not know the token either), which is the right behavior for a dead token; it moves on for `ProviderUnavailableError` and `RateLimitError`.

## What there is not

- **No delivery, open or click events.** FCM has no per-message webhook, so the driver has no `verifyWebhook`/`parseWebhook` and `webhooks` is `false`. `status: 'queued'` means FCM accepted the message, not that the device got it. Delivery data comes only from Firebase's BigQuery export or the FCM Data API (aggregated, Android only): out of scope here.
- **No topics, conditions or Firebase Installation IDs**: tokens only. `providerOptions` cannot change the target.
- **No scheduling, batches, attachments or templates.** (Images go by `imageUrl`.)

### Relayo's message id and analytics labels

FCM keeps nothing of the message that comes back, so the id cannot be mapped to events. The one place that can carry it is `fcm_options.analytics_label` (shown in Firebase's delivery reports and the BigQuery export). Labels must match `^[a-zA-Z0-9-_.~%]{1,50}$`, and Firebase reports at most **100 unique labels per day**, so a label per message wastes them: `analyticsLabelFromMessageId` is off by default. When on, ids that don't fit the pattern are not sent as a label. For campaign-level labels, use `providerOptions: { fcm_options: { analytics_label: 'welcome-series' } }`.

## Not verified

Read from Google's official documentation (December 2026): the REST discovery document (`fcm.googleapis.com/$discovery/rest?version=v1`), the error-code reference, the message priority and delivery pages and the service account OAuth guide. Nothing was tried against a real Firebase project: the tests use a fake `fetch` and a freshly generated RSA key.

- **Not tested against FCM or Google's token endpoint.** Request and error shapes follow the documentation.
- `apns-expiration` as absolute epoch seconds with `0` meaning "once, now", and the `apns-collapse-id` limit (Apple documents 64 bytes): from Apple's APNs documentation, not checked here. The driver does not truncate or reject long collapse keys; FCM answers `INVALID_ARGUMENT`.
- Web push: the `Urgency` and `TTL` headers follow RFC 8030; FCM's page lists them as examples, not an exhaustive set. The web push `Topic` header (collapse for web) is not set.
- The Android `collapse_key` limit (4 distinct keys at a time) is in the reference; the driver does not enforce it.
- The reserved data key list differs between FCM pages (see above). Whether `notification` is also reserved is not documented in what was read; it is not refused.
- With `validateOnly`, the shape of FCM's answer (and so `providerMessageId`) is not documented.
- FCM marks `message.token` as deprecated in favor of `fid` (Firebase Installation ID) and says the field accepts both during the transition; the driver still sends `token`.
- `PERMISSION_DENIED` and `THIRD_PARTY_PERMISSION_DENIED` are mapped to `AuthenticationError`; the error-code page does not say what a client should do beyond checking credentials. `THIRD_PARTY_PERMISSION_DENIED` could as well be seen as a bad subscription.
- Mapping of `INVALID_ARGUMENT` to a rejected token relies on `message.token` in `fieldViolations` or on the documented message text; other wording for a bad token would surface as a `ValidationError`.
- The message length limits of the `notification` fields and the 4096-byte payload limit are not checked by the driver.

## License

MIT
