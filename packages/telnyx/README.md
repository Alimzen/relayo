# @alimzen/relayo-telnyx

[Telnyx](https://telnyx.com/products/sms-api) SMS driver for [Relayo](https://github.com/Alimzen/relayo): sends through the Telnyx Messaging API and turns its signed webhooks into Relayo's normalized events.

```sh
npm install @alimzen/relayo @alimzen/relayo-telnyx
```

No dependencies besides the core; uses `fetch` and `node:crypto` (Node 20+).

## Sending

```ts
import { createRelayo } from '@alimzen/relayo';
import { telnyx } from '@alimzen/relayo-telnyx';

const relayo = createRelayo({
  sms: telnyx({
    apiKey: process.env.TELNYX_API_KEY!,
    from: '+13125550001', // a Telnyx number (E.164), a short code, or an alphanumeric sender (needs messagingProfileId)
    webhookUrl: 'https://app.example.com/webhooks/relayo/telnyx',
    webhook: { publicKey: process.env.TELNYX_PUBLIC_KEY! },
  }),
});

await relayo.sms.send({ to: { address: '+34600111222' }, body: 'Your code is 482913', metadata: { userId: '42' } });
```

- `POST /v2/messages` with Bearer auth, one request per recipient (the endpoint takes a single `to`).
- `from` can be left out when `messagingProfileId` is set: Telnyx then sends from the profile's number pool. An alphanumeric sender id needs the profile too.
- `sendAt` goes as `send_at` (UTC, between 5 minutes and 5 days ahead; Telnyx is accurate to the minute). Outside that window the driver throws `ValidationError` before calling Telnyx.
- `idempotencyKey` (or Relayo's message id) goes as `Idempotency-Key`; with several recipients each request gets `-1`, `-2`… appended. Keys with characters Telnyx does not allow are hashed.
- Templates and attachments (MMS) are not supported: `templates: false`.

### How the message id comes back

Telnyx has no `client_state` or custom fields on messages (the send request takes none), so Relayo's id travels in two places:

1. a **tag**, `relayo_message_id:<id>`, which Telnyx repeats in the webhook's `payload.tags`; `metadata` goes the same way as `relayo_metadata:<base64url JSON>`;
2. the **`webhook_url` query** (`?relayo_message_id=<id>`, when you set `webhookUrl`), read back from the signed `meta.delivered_to`, `payload.webhook_url` or `req.url`.

Your own `tags` are sent as they are, next to these. Metadata must encode to at most 256 characters, otherwise `ValidationError` (Telnyx does not document a tag length limit; 256 is conservative). Without `webhookUrl`, Telnyx uses the messaging profile's webhook URL and only the tags carry the id.

### Errors

| Telnyx | Relayo error |
| --- | --- |
| `401`, `403`, `40311`–`40314` (profile secret, profile or messaging disabled) | `AuthenticationError` |
| `429` | `RateLimitError`, with `retryAfter` from the `retry-after` header |
| `5xx`, network errors, timeouts, `402`, `40333` (spend limit), `40318` (queue full), `10036` (same idempotency key in flight) | `ProviderUnavailableError` (retryable; `failover()` moves on) |
| `40300` (recipient sent STOP), `40310` (invalid `to`) | `RejectedError` (skipped among several recipients, reported in `rejectedRecipients`) |
| any other `4xx`: `10004`, `10015` (sender or profile), `40316`, `40302`, `40322`… | `ValidationError` |

## Webhooks

Point the messaging profile's webhook URL (or `webhookUrl`) at your endpoint and pass each request to Relayo. Telnyx signs the exact bytes, so give it the raw body:

```ts
app.post('/webhooks/relayo/telnyx', express.raw({ type: 'application/json' }), async (req, res) => {
  await relayo.handleWebhook('sms', { headers: req.headers, body: undefined, rawBody: req.body, url: req.originalUrl });
  res.sendStatus(204);
});
```

| Telnyx | Relayo event |
| --- | --- |
| `message.sent` | `accepted` |
| `message.finalized`, `delivered` | `delivered` |
| `message.finalized`, `read` | `opened` |
| `message.finalized`, `expired` | `bounced` · soft · `temporary_failure` |
| `message.finalized`, `delivery_failed` | by `errors[0].code`: `40001`, `40012`, `30005` → `bounced` · hard · `user_unknown`; `40005`, `40006`, `40014`, `30003` → soft · `temporary_failure`; `40011`, `40016`, `40018`, `30008` → soft · `rate_limited`; `40002`, `40009`, `40015`, `40017`, `30007` → block · `content_rejected`; `40003` → block · `reputation_block`; `40010`, `40329` → block · `auth_failure`; `40020`, `30004` → block · `policy_block`; `40300` → `rejected` · `suppressed`; `40310` → `rejected` · `invalid_recipient`; `40013`, `40019`, `40330` → `failed`; anything else → soft · `unknown` |
| `message.finalized`, `sending_failed` | `failed` (Telnyx could not send), unless the code gives a carrier cause as above |
| `message.finalized`, `delivery_unconfirmed` | `bounced` · soft · `unknown` ("Delivery unconfirmed by the carrier"), or by code as above |
| `message.received` with `autoresponse_type: "STOP"` | `unsubscribed` (no `messageId`: a reply maps to no message of ours) |
| `queued`, `sending`, plain inbound messages, `START`, `HELP` | no event |

Every event keeps the whole webhook body in `raw`. Its `id` is the webhook's `data.id`, which Telnyx repeats on retries (and with several recipients in one webhook, suffixed with the number), so dedupe on it. `timestamp` is `data.occurred_at`. Telnyx does not guarantee order: `message.finalized` can arrive before `message.sent`.

### Signatures

Telnyx signs every webhook with Ed25519: `telnyx-signature-ed25519` (base64) over `{telnyx-timestamp}|{raw body}`. Pass the account's public key (Mission Control Portal → Keys & Credentials → Public Key):

```ts
telnyx({ ..., webhook: { publicKey: process.env.TELNYX_PUBLIC_KEY!, toleranceSeconds: 300 } });
```

- The key is read as base64 of the 32 raw bytes (what the portal shows) or as a full SPKI; a malformed key fails when the driver is created.
- Webhooks older or newer than five minutes are refused (`toleranceSeconds`, `0` turns it off).
- `verifyWebhook` throws a `ValidationError` without a `publicKey`, and without `rawBody`. For local development only, `webhook: { verifySignature: false }` accepts everything.

## Not verified

Details the Telnyx documentation does not settle, or that were not exercised against the live API (fixtures are built from the documented payloads):

- **Whether Telnyx echoes tags and keeps the `webhook_url` query in every event.** `payload.tags` appears in the documented `message.finalized` example but not in the `message.sent` one; `meta.delivered_to` is documented as "the URL this webhook was delivered to". The driver reads the id from the tag first, then from those URLs.
- **Tag limits** (count, length, characters). Metadata is capped at 256 encoded characters as a precaution.
- **Which HTTP status goes with `40300`** (STOP) and `40310` on send: the driver goes by the error code, not the status.
- **Error code lists disagree across pages.** The Messaging Error Codes reference lists `40001` as "not routable" and `40300` as "blocked (STOP)"; the webhooks guide lists `40001` as "destination number invalid" and `40300` as "unreachable"; the send guide lists `30003`–`30008` carrier codes. The mapping follows the reference and also maps the `300xx` codes.
- **`gw_timeout`** and other statuses outside the documented `to[].status` list (`queued`, `sending`, `sent`, `expired`, `sending_failed`, `delivery_unconfirmed`, `delivered`, `delivery_failed`, `read`) produce no event.
- **Sending to several recipients in one request** (arrays in `to`) is not documented for SMS; the driver always sends one request per recipient.
- The public key's format: the portal and Go/PHP/.NET examples use 32 raw bytes, the Java example an SPKI; both are accepted.

## License

MIT
