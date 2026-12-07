# @alimzen/relayo-whatsapp

[WhatsApp Business Cloud API](https://developers.facebook.com/docs/whatsapp/cloud-api) (Meta) driver for [Relayo](https://github.com/Alimzen/relayo): sends text, media and template messages on the `whatsapp` channel and turns Meta's status webhooks into Relayo's normalized events, including `read`.

```sh
npm install @alimzen/relayo @alimzen/relayo-whatsapp
```

No dependencies besides the core; uses `fetch` (Node 20+). Needs `@alimzen/relayo` 0.5 or later (the `whatsapp` channel).

## Sending

```ts
import { createRelayo } from '@alimzen/relayo';
import { whatsapp } from '@alimzen/relayo-whatsapp';

const relayo = createRelayo({
  whatsapp: whatsapp({
    accessToken: process.env.WHATSAPP_ACCESS_TOKEN!, // a system user token
    phoneNumberId: '106540352242922', // the sender's phone number id (not the number)
    appSecret: process.env.META_APP_SECRET!, // signs webhooks
    verifyToken: process.env.WHATSAPP_VERIFY_TOKEN!, // answers the GET handshake
  }),
});

// Free text: only inside the 24-hour window (see below)
await relayo.whatsapp.send({ to: { address: '+34600000000' }, body: 'Your order has shipped.', metadata: { orderId: 'A-1' } });

// Media: public https URL; the text goes in the caption (not for audio)
await relayo.whatsapp.send({
  to: { address: '+34600000000' },
  media: { type: 'document', url: 'https://example.com/invoice.pdf', caption: 'Your invoice', filename: 'invoice.pdf' },
});

// Template: works outside the window
await relayo.whatsapp.send({
  to: { address: '+34600000000' },
  template: { id: 'order_update', language: 'en_US', variables: { '1': 'Ana', '2': 'A-1' } },
});
```

- One request per recipient (`POST /{apiVersion}/{phoneNumberId}/messages`, `Authorization: Bearer`). A number that is not on WhatsApp (or opted out) is skipped among several recipients and reported in `rejectedRecipients`; with a single recipient it throws `RejectedError`.
- `to` goes as `+<digits>` (a `whatsapp:` prefix is dropped). Meta documents that, without the plus sign, it prepends the sender's country code.
- `message.from` overrides `phoneNumberId` with another phone number **id** (digits).
- Options: `apiVersion` (default `v27.0`, the version Meta's current examples use), `baseUrl`, `timeoutMs`, `name`, `defaultTemplateLanguage`, `fetch`.
- `providerOptions` are merged into the request body (e.g. `{ context: { message_id: 'wamid.…' } }` for a reply). Two keys are placed where Meta wants them: `preview_url` (boolean) goes to `text.preview_url`, and `components` replaces the template components (below).
- Capabilities: templates, webhooks. No scheduling, batching, attachments (use `media`) or opens/clicks. `tags` and `idempotencyKey` are not sent: the Cloud API has no field for either.

### Templates

Meta requires a language code: set `template.language` (`es`, `en_US`) or the driver's `defaultTemplateLanguage`, otherwise a `ValidationError` is thrown. `template.id` is the template's name.

`template.variables` become one `body` component:

| Variables | Sent as |
| --- | --- |
| `{ '1': 'Ana', '2': 'A-1' }` (all positive integers) | positional parameters `{{1}}`, `{{2}}`, in numeric order |
| `{ customer_name: 'Ana' }` (any other keys) | named parameters (`parameter_name: 'customer_name'`), in the order given |
| Mixed | `ValidationError` |

Values are sent as `text` parameters (`String(value)`). Headers (including image/document headers), buttons, currency or date parameters are not built from `variables`: pass the complete component list in `providerOptions.components`, which replaces the generated one:

```ts
providerOptions: {
  components: [
    { type: 'header', parameters: [{ type: 'image', image: { link: 'https://example.com/banner.png' } }] },
    { type: 'body', parameters: [{ type: 'text', text: 'Ana' }] },
  ],
}
```

## The 24-hour window

WhatsApp only lets you send free-form messages (`body`, `media`) to someone who wrote to your number in the last 24 hours. Outside the window the API answers error `131047` (`RejectedError`, not retryable) and you must send an approved **template** instead. Starting a conversation always needs a template. This driver has no inbound support, so your application has to track when each user last wrote to you (from your own webhook subscription to inbound `messages`) and choose between text and template.

## Status webhooks

Subscribe your app to the `messages` field of the WhatsApp Business Account. Meta makes a GET request to verify the endpoint and POSTs the statuses.

```ts
const whatsappDriver = whatsapp({ /* … */ });

// 1. The GET handshake: the Relayo Driver has no GET hook, so answer it in your HTTP layer.
app.get('/webhooks/relayo/whatsapp', (req, res) => {
  const challenge = whatsappDriver.verifySubscription(req.query); // or verifySubscription(req.query, token)
  if (challenge === undefined) return res.sendStatus(403);
  res.status(200).type('text/plain').send(challenge);
});

// 2. The statuses: the raw body is needed to check the signature.
app.post('/webhooks/relayo/whatsapp', express.raw({ type: 'application/json' }), async (req, res) => {
  const rawBody = req.body.toString('utf8');
  await relayo.handleWebhook('whatsapp', { headers: req.headers, body: JSON.parse(rawBody), rawBody });
  res.sendStatus(200);
});
```

In NestJS, add a `@Get()` route next to the webhook controller that returns `verifySubscription(query, verifyToken)` (answer `403` via `ForbiddenException` when it returns `undefined`), and enable `rawBody` in `NestFactory.create`. Keep the driver instance (`const whatsappDriver = whatsapp({…})`) so you can call `verifySubscription` on it.

### Signatures

Meta signs each POST with `X-Hub-Signature-256: sha256=<hex>`: an HMAC-SHA256 of the raw body keyed with the app secret. The driver checks it in constant time and needs `rawBody` exactly as received (do not re-serialize the parsed JSON). Without `appSecret` it throws a `ValidationError` unless `webhook: { verifySignature: false }`.

### Events

| Status | Relayo event |
| --- | --- |
| `sent` | `accepted` |
| `delivered` | `delivered` |
| `read` | `read` |
| `failed`, error `131026` (not on WhatsApp, or has not accepted the terms), `131021` | `rejected` · `invalid_recipient` |
| `failed`, error `131047` (outside the 24-hour window), `132000`–`132999` (template problems), `131051`, `131053` | `rejected` · `content_rejected` |
| `failed`, error `131050` (opted out of marketing messages), `130403` (blocked by the business) | `rejected` · `suppressed` |
| `failed`, error `131049` (not delivered "to maintain healthy ecosystem engagement") | `rejected` · `unknown` |
| `failed`, any other error | `failed`, with `diagnostic` |
| `played`, `deleted`, group statuses | ignored |

- Event ids are `${wamid}:${status}`, stable for deduplication (Meta retries failed deliveries for days). The `raw` of each event is its status object. `recipient` is `+<recipient_id>`.
- `providerMessageId` is the `wamid` (`messages[0].id` in the send response). `timestamp` comes from the status' epoch seconds.
- `diagnostic` has the form `#<code> <title> <details>` from `errors[0]`.
- One webhook can carry several statuses; each becomes an event. Chat channels do not use `bounced`.

### How Relayo's id comes back

The send request has no custom field except `biz_opaque_callback_data`, which Meta echoes on the status webhooks. The driver writes `relayo:<messageId>` or `relayo:<messageId>:<base64url JSON metadata>` there, so events carry Relayo's `messageId` and `metadata`. Meta's documented limit is 512 characters; a `metadata` that does not fit throws a `ValidationError` before anything is sent. When a status comes without the field, `messageId` falls back to the wamid.

## Errors

| Meta error | Relayo error |
| --- | --- |
| HTTP `401`; `0`, `190` (token), `3`, `10`, `200`–`299`, `131005` (permissions), `368`, `131031` (account restricted or locked) | `AuthenticationError` |
| HTTP `429`; `4`, `80007`, `130429` (throughput), `131048` (spam limits), `131056` (pair rate limit), `131064` | `RateLimitError` (honors `Retry-After`) |
| HTTP `5xx`, network errors, timeouts; `2`, `131000`, `131016`, `131057`, `133004` | `ProviderUnavailableError` |
| `131026`, `131021`, `131047`, `131049`, `131050`, `130403` | `RejectedError` |
| `132000` (parameter count), `132001` (template missing or not approved), `132007`, `132012`, other `132xxx`; any other bad request | `ValidationError` |

The mapping follows Meta's official error-code table. Codes `1` (invalid request *or* possible server error) and `131049` are ambiguous in the documentation: `1` is treated as a bad request only if the HTTP status is 4xx, and `131049` (a marketing message withheld by Meta; "retrying does not guarantee delivery") as not retryable. Meta announces that from March 2027 `131066` replaces `131049` for template quality or price reasons; `131066` is not mapped specially yet.

## Not verified

Formats were read from Meta's documentation (December 2026) and built into fixtures; nothing was tried against a real account.

- The shape of the media (`image: { link, caption }`, `document: { …, filename }`) and template (`template: { name, language: { code }, components }`, body `parameters`, `parameter_name`) objects follows the message-type and template references; the page that holds the send examples was read, but each type's example was not re-checked line by line.
- Whether `failed` statuses carry `biz_opaque_callback_data`: Meta's reference says it is "only included if message sent with biz_opaque_callback_data" but none of its failed examples show it. The driver falls back to the wamid; correlate failures through `providerMessageId`.
- Whether a template send accepts `biz_opaque_callback_data` at the top level in every account/version: the documented field is a top-level string of the send request; template sends were not confirmed against a live account.
- The default `apiVersion` (`v27.0`) is what Meta's current examples use; other sources say `v26.0` was released in July 2026. Set `apiVersion` if your app is pinned.
- Users identified by a business-scoped user ID (BSUID) without a phone number have no `recipient_id`; the event's `recipient` is then `recipient_user_id`. Sending to a BSUID is not supported (recipients are E.164 numbers).
- Webhook signing: Meta's page does not say how non-ASCII characters are escaped in the signed payload. Keep and pass the raw bytes.
- No inbound messages in this version: user replies, and a user typing STOP, are ignored (Meta documents opt-out through marketing-message preferences and the `user_preferences` webhook, not through a keyword). That webhook is not parsed either.

## License

MIT
