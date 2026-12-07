# @alimzen/relayo-mailjet

[Mailjet](https://www.mailjet.com) driver for [Relayo](../core): sends through the Send API v3.1 and turns the
Event API webhooks into Relayo events. No SDK, no runtime dependencies.

```sh
npm install @alimzen/relayo @alimzen/relayo-mailjet
```

## Sending

```ts
import { createRelayo } from '@alimzen/relayo';
import { mailjet } from '@alimzen/relayo-mailjet';

const relayo = createRelayo({
  email: mailjet({
    apiKey: process.env.MJ_APIKEY_PUBLIC!,
    apiSecret: process.env.MJ_APIKEY_PRIVATE!,
    webhook: { username: 'relayo', password: process.env.MAILJET_WEBHOOK_PASSWORD! },
  }),
});

await relayo.email.send(message);
```

| Option | |
| --- | --- |
| `apiKey`, `apiSecret` | Required. Public and private API keys (basic auth) |
| `webhook.username`, `webhook.password` | Basic auth that Mailjet sends with each event (see below) |
| `webhook.verifySignature` | Set to `false` to accept unauthenticated webhooks |
| `sandbox` | Sends with `SandboxMode`: Mailjet validates and answers, but delivers nothing |
| `timeoutMs`, `baseUrl`, `fetch`, `name` | Request timeout (default 30 000), endpoint and fetch overrides, provider name (default `"mailjet"`) |

- Relayo's `messageId` travels as `CustomID` (Mailjet allows at most 64 characters; a longer id is refused with
  a `ValidationError`) and your `metadata` as `EventPayload` (JSON). Both come back on every event webhook
  (`CustomID`, `Payload`). The result's `providerMessageId` is the message UUID.
- One message per call (`capabilities.batch` is `false`). `to` may hold several recipients; `cc`, `bcc`,
  `replyTo`, `html`, `text` and `headers` map to their Mailjet fields. Mailjet refuses some headers (`Message-Id`,
  `Date`, `X-Mailjet-*`...: see its list of forbidden headers); that comes back as a `ValidationError`.
- `attachments` become `Attachments`; those with a `cid` become `InlinedAttachments` with `ContentID`. Mailjet
  wants a content type, so `application/octet-stream` is sent when you give none. The payload is limited to 15 MB.
- A message takes at most one `tags` entry, sent as `CustomCampaign`; more are refused with a `ValidationError`.
- `providerOptions` are merged into the message (`{ Priority: 3, TrackOpens: 'disabled', DeduplicateCampaign: true }`).
  `SandboxMode`, `AdvanceErrorHandling` and `Globals` go to the root of the payload instead.
- `idempotencyKey` is ignored: the Send API documents no idempotency mechanism.

| Mailjet answer | Relayo error | Retryable |
| --- | --- | --- |
| 401, 403, or per-message error with those codes (`mj-0001`, `mj-0015`, `send-0006`/`0007`/`0008`: key suspended or invalid, sender or domain not validated) | `AuthenticationError` | no |
| 429 (`retryAfter` from the `Retry-After` header, if Mailjet sends it) | `RateLimitError` | yes |
| 5xx, network errors, timeouts | `ProviderUnavailableError` | yes |
| `mj-0013` (invalid address) on `To`, `Cc` or `Bcc` | `RejectedError` | no |
| Any other error (`send-0003`, `mj-0002`, `mj-0004`... and 400) | `ValidationError` | no |

Mailjet can answer 2xx while a message has `Status: "error"`, so the body is checked as well as the status. With
several errors on one message, the first of this list wins: authentication, rate limit, unavailable, rejected,
validation. The message lists every `ErrorCode: ErrorMessage`, and `raw.errors` keeps them as received.

## Templates and scheduling

`template: { id, variables }` sends a Mailjet template: `id` must be the numeric template id (`TemplateID`).
With `variables`, the driver sets `TemplateLanguage: true` and sends them as `Variables`. Mailjet answers an
error when you send `html` or `text` that duplicates the template content, so the driver refuses both with a
template.

Send API v3.1 documents no scheduling property, so `capabilities.scheduling` is `false` and a message with
`sendAt` is refused with a `ValidationError`.

## Receiving events

Mailjet does **not** sign its events. Its documentation recommends an HTTPS callback URL with basic auth in it,
so that only Mailjet can reach you: set the event callback URL (Event Tracking in your account, or the
`/eventcallbackurl` resource) to `https://relayo:<password>@your.host/webhooks/mailjet`, put the same pair in
`webhook.username` and `webhook.password`, and pass each request to `relayo.handleWebhook('email', req)`. The
driver compares the `Authorization: Basic` header in constant time. Without credentials it throws a clear error
unless `webhook.verifySignature` is `false`.

The body is one JSON object per event; if the callback is set to group events (`version` 2) it is an array,
and both are accepted. Mailjet retries every 30 seconds for 24 hours unless it gets a `200`.

| Mailjet event | Relayo event |
| --- | --- |
| `sent` (accepted by the receiving server) | `delivered` |
| `open` | `opened` |
| `click` | `clicked` (with `url`) |
| `bounce` | `bounced` |
| `blocked` (Mailjet did not try) | `rejected` |
| `spam` | `complained` |
| `unsub` | `unsubscribed` |

Bounces use Mailjet's documented `error_related_to` / `error` values before the text of `comment` (which is
still kept as `diagnostic`, with the SMTP codes it contains):

| `error` | Relayo `bounceType` / `reason` |
| --- | --- |
| `user unknown` | `hard` / `user_unknown` |
| `mailbox inactive` | `hard` / `mailbox_disabled` |
| `quota exceeded` | `soft` / `mailbox_full` |
| `invalid domain`, `no mail host`, `typofix` | `hard` / `domain_invalid` |
| `greylisted`; `system issue`, `protocol issue`, `connection issue` | `soft` / `temporary_failure` |
| `relay/access denied`, `policy issue`, `blacklisted`, `spam reporter` | `block` / `policy_block` |
| `sender blocked` | `block` / `reputation_block` |
| `content blocked`, `bad or empty template`, `error in template language` | `block` / `content_rejected` |

`hard_bounce: false` turns a `hard` into `soft`. A value that is not in the list is classified from `comment`
with `classifyBounce`, and a `hard` result in the `spam`, `content` or `mailjet` groups becomes `block`. `blocked`
events become `rejected`: `preblocked`, `blacklisted` and `spam reporter` are `suppressed`; `user unknown`,
`invalid domain` and `typofix` are `invalid_recipient`; template and content errors are `content_rejected`;
anything else is `unknown`.

Event ids derive from the message, event, recipient and time (and the link, for clicks), so Mailjet's retries
produce the same id. Unknown event types are ignored.

## Not verified

Things the Mailjet documentation (dev.mailjet.com, checked December 2026) does not state, or that were not
exercised against a live account:

- A limit for `EventPayload` or `CustomCampaign` (only `CustomID` has one, 64 characters). `metadata` is sent as
  JSON in `EventPayload` without a size check; Mailjet's own limit for the whole payload is 15 MB.
- The HTTP status of a send that fails validation or partly fails: the guide shows the body and `StatusCode: 400`
  but not the HTTP status, and the reference lists 201 for success. The driver treats any 2xx with an error
  status in the body, and any non-2xx, as a failure.
- Whether 429 answers carry `Retry-After`, and the format of their body (`retryAfter` is set only if the header
  is a number of seconds).
- The `webhook.username`/`password` check relies on Mailjet sending the credentials of the callback URL as an
  `Authorization: Basic` header, as the docs recommend; no other authentication (token, signature) is documented.
- Webhook samples are the ones in the docs (`Message_GUID` is shown there, but is not described in the event
  properties list); without it the driver falls back to the numeric `MessageID`, which may be rounded when it has
  17 digits. Mailjet's table of `error` values is read as grouped by `error_related_to` the way the page renders.
- Scheduling (`sendAt`) and idempotency keys: no property documented for either in Send API v3.1.
