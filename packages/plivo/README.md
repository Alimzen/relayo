# @alimzen/relayo-plivo

[Plivo](https://www.plivo.com/sms-api/) SMS driver for [Relayo](https://github.com/Alimzen/relayo): sends through the Plivo Message API and turns its signed delivery reports into Relayo's normalized events.

```sh
npm install @alimzen/relayo @alimzen/relayo-plivo
```

No dependencies besides the core; uses `fetch` (Node 20+).

## Sending

```ts
import { createRelayo } from '@alimzen/relayo';
import { plivo } from '@alimzen/relayo-plivo';

const relayo = createRelayo({
  sms: plivo({
    authId: process.env.PLIVO_AUTH_ID!,
    authToken: process.env.PLIVO_AUTH_TOKEN!,
    from: '+14155550123', // a Plivo number (E.164), a short code or an alphanumeric sender where the country allows it
    callbackUrl: 'https://app.example.com/webhooks/relayo/plivo',
  }),
});

await relayo.sms.send({ to: { address: '+34600111222' }, body: 'Your code is 482913', metadata: { userId: '42' } });
```

- `POST {baseUrl}/Message/` with a JSON body (`src`, `dst`, `text`, `type: "sms"`, `url`, `method: "POST"`) and Basic auth (`authId:authToken`). `baseUrl` defaults to `https://api.plivo.com/v1/Account/{authId}`.
- One request per recipient. Plivo accepts several destinations joined by `<` in `dst`, but the maximum per request is not stated in the Message API reference (not verified), and a request per recipient gives each its own `message_uuid` and lets one bad number be skipped (`rejectedRecipients`) instead of failing the rest. `providerMessageId` is the first `message_uuid` of the response.
- Relayo's message id travels in the query of the callback `url` (`?relayo_message_id=…`), the only way Plivo gives to correlate a report with a message; without `callbackUrl` there are no reports to map.
- No scheduling: the Message API has no send-at parameter (only `message_expiry`), so `sendAt` throws `ValidationError`. No templates or attachments for SMS.
- Errors: `401`/`403` → `AuthenticationError`, `429` → `RateLimitError`, `5xx` and network failures → `ProviderUnavailableError` (so `failover()` moves on). Plivo documents no error codes for `400`, only the `error` text, so the reading of that text is a heuristic: text mentioning insufficient credit or balance → `ProviderUnavailableError`; an invalid destination → `RejectedError` (skipped among several recipients); anything else → `ValidationError`. Not verified against real error bodies.

## Delivery reports

Plivo posts each message's status to the `url` of the send request. Point `callbackUrl` at your webhook and pass each request to Relayo, with its URL (the signature covers it):

```ts
app.post('/webhooks/relayo/plivo', express.urlencoded({ extended: false }), async (req, res) => {
  await relayo.handleWebhook('sms', {
    headers: req.headers,
    body: req.body,
    url: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
    provider: 'plivo',
  });
  res.sendStatus(200);
});
```

Reports posted as a form or JSON, or sent in the query (GET), are all read. Plivo expects a `200` and retries three times (after 60, 120 and 240 seconds) otherwise. Event ids are `MessageUUID:Status`, stable for deduplication.

| Plivo `Status` | Relayo event |
| --- | --- |
| `queued` | none |
| `sent` | `accepted` |
| `delivered` | `delivered` |
| `read` (WhatsApp only) | `opened` |
| `undelivered` / `failed` | by `ErrorCode` (below); `undelivered` without a known code → `bounced` · soft · `unknown`, `failed` without one → `failed` |

| `ErrorCode` | Relayo event |
| --- | --- |
| `50`, `70` (invalid destination, permanently unavailable) | `bounced` · hard · `user_unknown` |
| `20`, `80`, `420` (carrier network, temporarily unavailable, expired in queue) | `bounced` · soft · `temporary_failure` |
| `1000` (unknown), `950` (10DLC daily limit) | `bounced` · soft · `unknown` / `rate_limited` |
| `10`, `30` (invalid message, spam filter) | `bounced` · block · `content_rejected` |
| `60`, `100`, `450`, `452` (loop, prohibited by carrier, country disabled, SMS pumping) | `bounced` · block · `policy_block` |
| `451` (hourly threshold) | `bounced` · block · `rate_limited` |
| `160`, `960` (DLT, toll-free verification) | `bounced` · block · `auth_failure` |
| `150`, `200` (India DND, the recipient replied STOP) | `rejected` · `suppressed` |
| `40`, `90`, `110`, `120`–`140`, `300`, `900`, `910` (own sender, no route, too long, media, dispatch, credit, account) | `failed` |

Codes come from Plivo's [error code list](https://www.plivo.com/docs/messaging/troubleshooting/error-codes); `2xxx` codes concern incoming messages and the WhatsApp codes (`310`–`380`) are not mapped (they become `failed` / soft bounce by status). Reports carry no timestamp, so the event time is when it was received.

### Signatures

Plivo's SMS documentation says every callback carries `X-Plivo-Signature-V2`, `X-Plivo-Signature-Ma-V2` and `X-Plivo-Signature-V2-Nonce`: a base64 HMAC-SHA256, keyed with your Auth Token, of the callback URL **without its query string** followed by the nonce. The `-Ma-` variant is signed with the main account's token; either header is accepted, and comma-separated lists (one signature per active token) too. The driver checks it by default, comparing in constant time.

- If `X-Plivo-Signature-V3` headers arrive instead (Plivo documents V3 for Voice), the V3 scheme is checked: URL with sorted query, then the sorted POST parameters as name+value, then `.` and the nonce. Whether SMS callbacks ever carry V3 is not verified.
- The V2 signature does not cover the query, so `relayo_message_id` is not protected by it; someone holding a captured callback could replay it with a different id in the query. V3 does cover the query.
- Plivo gives no timestamp, so there is no tolerance window; the nonce is unique per request (store it if you need replay protection).
- `webhook: { authToken }` checks against another token (e.g. callbacks signed with the main account's while sending through a subaccount); `webhook: { verifySignature: false }` accepts unsigned callbacks (local development only).
- Behind a proxy, pass the public URL Plivo called (`url`), not the internal one.

## Not verified

Maximum destinations per request; whether SMS callbacks carry V3 signatures; the `error` text of `400` responses; the exact `ErrorCode` format in reports (`000` for success is documented for the message object; the driver reads it as a number); a `rejected` status (not in Plivo's documented list). Payload fixtures in the tests are built from the documented callback parameters and send response, not captured from live traffic.

## License

MIT
