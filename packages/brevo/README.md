# @alimzen/relayo-brevo

[Brevo](https://www.brevo.com) (formerly Sendinblue) driver for [Relayo](../core): sends transactional email through the
Brevo API and turns its webhooks into Relayo events. No SDK, no runtime dependencies.

```sh
npm install @alimzen/relayo @alimzen/relayo-brevo
```

## Sending

```ts
import { createRelayo } from '@alimzen/relayo';
import { brevo } from '@alimzen/relayo-brevo';

const relayo = createRelayo({
  email: brevo({
    apiKey: process.env.BREVO_API_KEY!,
    webhook: { bearerToken: process.env.BREVO_WEBHOOK_TOKEN! },
  }),
});

await relayo.email.send({ ...message, idempotencyKey: `invoice-${invoice.id}` });
```

| Option | |
| --- | --- |
| `apiKey` | Required (sent as the `api-key` header) |
| `webhook.bearerToken` | Token of the webhook (`auth.token`), expected as `Authorization: Bearer <token>` |
| `webhook.basicAuth` | `{ username, password }` put in the webhook URL (`https://user:pass@host/path`) |
| `webhook.header` | `{ name, value }`: a custom header configured on the webhook, used as a shared secret |
| `webhook.verifySignature` | Set to `false` to accept unauthenticated webhooks |
| `timeoutMs`, `baseUrl`, `fetch`, `name` | Request timeout (default 30 000), endpoint and fetch overrides, provider name (default `"brevo"`) |

- Relayo's `messageId` and your `metadata` travel as JSON in the `X-Mailin-custom` header, the one custom header Brevo
  documents as coming back on webhooks. The driver owns that header: setting it in `headers` is refused. Brevo
  documents no size limit for it, so keep `metadata` small.
- Message `tags` become Brevo `tags`, which also come back on webhooks (Brevo documents no limit on their number).
- `idempotencyKey` is sent as the `IdempotencyKey` custom header, as in Brevo's own request example.
- `cc`, `bcc`, `replyTo`, `html`, `text`, `headers` and `attachments` (base64 content) map directly. Display names are
  cut to Brevo's 70 characters. Inline (`cid`) attachments are refused: Brevo documents no way to send them.
- `providerOptions` are merged into the request body (e.g. `{ batchId, messageVersions }`).

| Brevo answer | Relayo error | Retryable |
| --- | --- | --- |
| 401, 402, 403; codes `unauthorized`, `permission_denied`, `not_enough_credits`, `account_under_validation`, `api-key not found`, `Authentication failed`, `Insufficient credits` | `AuthenticationError` | no |
| 429 | `RateLimitError` (`retryAfter` from `x-sib-ratelimit-reset`, then `retry-after`) | yes |
| 5xx; network errors and timeouts | `ProviderUnavailableError` | yes |
| Other 4xx (`invalid_parameter`, `missing_parameter`, `out_of_range`, `duplicate_request`...) | `ValidationError` | no |

## Templates and scheduling

`template: { id, variables }` sends a Brevo template: `id` must be the numeric template id (`templateId`) and
`variables` become `params` (only for templates in Brevo's new template language). Brevo ignores `html` and `text`
next to a template, so Relayo refuses them. `sendAt` becomes `scheduledAt` (UTC); Brevo may deliver it up to 5 minutes
late and answers `202`.

## Receiving events

Brevo does **not** sign webhooks. Its documentation offers an IP allowlist of Brevo's ranges, and the "create webhook"
endpoint accepts `auth` (`token`) and custom `headers`. Pick one and configure the same value here; without it
`handleWebhook` throws an error naming the missing option, unless `webhook.verifySignature` is `false`. When
several options are set, all of them must match. Create the webhook with `type: "transactional"` and pass each request
to `relayo.handleWebhook('email', req)`; `rawBody` is not needed.

| Brevo event | Relayo event |
| --- | --- |
| `request` | `accepted` |
| `delivered` | `delivered` |
| `deferred` | `deferred` |
| `hard_bounce` | `bounced`, `hard`, classified from `reason` (a sender-side cause such as a blocklist becomes `block`) |
| `soft_bounce` | `bounced`, `soft` (a sender-side cause becomes `block`) |
| `blocked` | `bounced`, `block` (`policy_block` unless `reason` says more) |
| `invalid_email` | `rejected` (`invalid_recipient`) |
| `spam` | `complained` |
| `unsubscribed` | `unsubscribed` |
| `opened`, `unique_opened`, `proxy_open`, `unique_proxy_open` | `opened` |
| `click` | `clicked` (with `url`) |
| `error` | `failed` |

Other events are ignored. Notes:

- The Relayo `messageId` and `metadata` come from `X-Mailin-custom`; without it (mail not sent by this driver) the event
  carries Brevo's `message-id` (without brackets) as both `messageId` and `providerMessageId`.
- `timestamp` is `ts_event` (UTC seconds), then `ts`, then `ts_epoch` (UTC milliseconds). The `date` field is in
  CET/CEST and is not used.
- Event ids are built from `message-id`, event name, recipient, time (and link for clicks). Brevo's `id` field is
  documented as a "webhook id" and is not used for deduplication.
- Brevo sends a plain and a `unique_` variant of opens: if you subscribe to both, the first open yields two `opened`
  events. Proxy opens (mail privacy proxies) are reported as `opened`; check `raw.event` to tell them apart.
- Batched webhooks (`batched: true`) are accepted when the body is an array of events.

## Not verified

Checked against developers.brevo.com (December 2026); these details are not in the documentation, so they are
assumptions or untested:

- The value of `auth.type` for webhook token authentication, and so the exact header Brevo sends: `Bearer <token>`
  is assumed. If it differs, use `webhook.header` with a custom header.
- The body shape of batched webhooks (an array of events is assumed) and the body of the `202` scheduled response.
- Size limits of `X-Mailin-custom`, number and length of `tags`, and attachment limits.
- Whether the `IdempotencyKey` header deduplicates sends and which HTTP status a duplicate gets (`duplicate_request`
  and `Request already processed` are listed error codes).
- Whether `List-Unsubscribe` (from `unsubscribe`) is honored: Brevo says standard headers are not supported.
- Which `reason` text Brevo sends for `hard_bounce`, `soft_bounce` and `deferred` (documented only as free text), and
  whether `blocked`, `spam` and `invalid_email` carry any; the semantics of `blocked` are not described.
- The documented `error` example payload shows `"event": "invalid_email"`; the event name `error` follows the field
  table.
- Whether `opened` also fires for the first open next to `unique_opened`.
