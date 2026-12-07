# @alimzen/relayo-telegram

[Telegram Bot API](https://core.telegram.org/bots/api) driver for [Relayo](https://github.com/Alimzen/relayo): sends text and media from a bot and turns the one signal Telegram gives about delivery (the bot was blocked or removed) into a normalized event.

```sh
npm install @alimzen/relayo @alimzen/relayo-telegram
```

No dependencies besides the core; uses `fetch` (Node 20+).

## Sending

```ts
import { createRelayo } from '@alimzen/relayo';
import { telegram } from '@alimzen/relayo-telegram';

const relayo = createRelayo({
  telegram: telegram({
    botToken: process.env.TELEGRAM_BOT_TOKEN!, // from @BotFather
    webhook: { secretToken: process.env.TELEGRAM_WEBHOOK_SECRET! },
  }),
});

await relayo.telegram.send({ to: { address: '123456789' }, body: 'Your order has shipped' });

await relayo.telegram.send({
  to: { address: '@mychannel' },
  media: { type: 'image', url: 'https://example.com/chart.png', caption: '<b>Weekly report</b>' },
  format: 'html',
});
```

- One request per recipient: `sendMessage`, or `sendPhoto`, `sendDocument`, `sendVideo`, `sendAudio` for `media` (`image`, `document`, `video`, `audio`). The URL goes as the file reference, so Telegram downloads it.
- `format`: `text` (default, no `parse_mode`), `html` → `HTML`, `markdown` → `MarkdownV2`. `format` applies to `body` or to `media.caption`.
- `providerOptions` are merged into the request body: `disable_notification`, `protect_content`, `reply_markup`, `message_thread_id`… Passing `parse_mode` there overrides `format` (for example the legacy `Markdown`).
- `SendResult.providerMessageId` is `<chat id>:<message id>` (for example `123456789:7`). `status` is `sent`: Telegram accepted the message.
- Capabilities: no batch, attachments, scheduling, tracking or templates; webhooks yes.

### Markdown needs escaping

`markdown` is Telegram's **MarkdownV2**, which is strict: outside code and links, every one of `_ * [ ] ( ) ~ \` > # + - = | { } . !` must be escaped with a preceding `\`, or Telegram answers `can't parse entities` (a `ValidationError`). Escape user-provided text yourself, or use `html` (only `<`, `>` and `&` need escaping) or plain `text`.

### Document names

`media.filename` is accepted by Relayo but **not sent**: the Bot API has no parameter to name a file sent by URL, Telegram takes the name from the URL.

## Why chat ids, not phone numbers

A bot cannot message a phone number. `to.address` is a **chat id**: `123456789` for a user, `-1001234567890` for a group or channel, or `@channelusername` for a public channel or supergroup.

- A user can only receive messages **after starting the bot** (opening it and pressing Start, or sending `/start`). Until then Telegram answers `403 bot can't initiate conversation with a user`.
- To get a user's chat id, receive their first message: with your own `getUpdates` or webhook on the `message` update, `message.chat.id` is the id. Store it with your user. (This driver's webhook only reads `my_chat_member`; it does not deliver messages. A bot normally uses a deep link, `https://t.me/<bot>?start=<your-user-token>`, to tie a Telegram chat to an account.)
- A group that is upgraded to a supergroup gets a new id; the old one is rejected with the new id in the error message.

## Limits

- Text up to **4096** characters, captions up to **1024** (Relayo checks both before sending; Telegram counts them after entity parsing).
- Files by URL: 5 MB for photos, 20 MB for other types. Telegram downloads the URL, so it has to be public https.
- Rate limits (from Telegram's [FAQ](https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this)): avoid more than **1 message per second** in a single chat, **20 per minute** in a group, and about **30 messages per second** across all chats, unless paid broadcasts are enabled. Going over answers `429` with `retry_after`; the driver throws a `RateLimitError` with `retryAfter` in seconds, and Relayo's retries (off by default) wait for it.

## Errors

| Bot API answer | Relayo error |
| --- | --- |
| `401` | `AuthenticationError` (also `404`, which Telegram answers for a malformed token) |
| `429` | `RateLimitError`, `retryAfter` from `parameters.retry_after` |
| `5xx`, network failure, timeout | `ProviderUnavailableError` (so `failover()` moves on) |
| `403` (bot blocked by the user, user deactivated, bot kicked from the chat, bot can't start the conversation) | `RejectedError` |
| `400` chat not found / user not found | `RejectedError` |
| `400` with `migrate_to_chat_id` | `RejectedError`, the new id in the message and `raw` |
| any other `400` (can't parse entities, message too long, bad file URL…) | `ValidationError` |

With several recipients, a `RejectedError` for one chat is skipped and listed in `SendResult.rejectedRecipients`; it only throws if every chat was rejected. Any other error stops the send.

The bot token is part of every request URL. The driver removes it from error messages and `raw`, and does not attach network errors as `cause`.

## No delivery receipts

Telegram does **not** report delivery or read status to bots, and has **no custom field** to carry Relayo's message id. So:

- The `SendResult` is the only delivery signal: if `send()` resolved, Telegram accepted the message for that chat. There are no `delivered`, `read`, `bounced` events, and no way to map a later event to a `messageId`.
- Events this driver emits have `messageId: ''` and identify the chat through `recipient`.

## Blocking detection (webhook)

When a user blocks the bot, Telegram sends a `my_chat_member` update. The driver turns it into an `unsubscribed` event, so you can stop messaging that chat. Register the webhook with the provided helper, **once**, because it sets both things people get wrong, the secret and the allowed updates:

```ts
import { setWebhook } from '@alimzen/relayo-telegram';

await setWebhook({
  botToken: process.env.TELEGRAM_BOT_TOKEN!,
  url: 'https://app.example.com/webhooks/relayo/telegram',
  secretToken: process.env.TELEGRAM_WEBHOOK_SECRET!, // 1-256 characters: A-Z a-z 0-9 _ -
});
```

It calls `setWebhook` with `allowed_updates: ['my_chat_member']` (and `drop_pending_updates` if you pass `dropPendingUpdates`), and returns the Bot API result. Then pass each request to Relayo:

```ts
app.post('/webhooks/relayo/telegram', express.json(), async (req, res) => {
  await relayo.handleWebhook('telegram', { headers: req.headers, body: req.body });
  res.sendStatus(200);
});

relayo.on('unsubscribed', (event) => markChatBlocked(event.recipient));
```

| Update | Relayo event |
| --- | --- |
| `my_chat_member`, `new_chat_member.status` `kicked` (a user blocked the bot, or it was banned from a group or channel) | `unsubscribed`, `recipient` = chat id |
| `my_chat_member`, `new_chat_member.status` `left` (the bot was removed from a chat) | `unsubscribed`, `recipient` = chat id |
| `my_chat_member`, status `member` or `administrator` (unblocked, added, promoted) | no event |
| everything else (messages, callback queries, edits…) | no event |

The event id is `telegram:<update_id>`, `raw` is the Update and `timestamp` comes from `date`. There is **no `resubscribed` event**: when a user unblocks the bot, nothing is emitted; clear your own flag when the user writes to the bot again, or when a send succeeds.

### The secret token is not a signature

Telegram does not sign webhook bodies. It repeats the `secret_token` you gave `setWebhook` in the `X-Telegram-Bot-Api-Secret-Token` header, and the driver compares it in constant time. That proves the request knows your secret; it does not protect the body from tampering in transit, so keep the endpoint on HTTPS and the secret private. Without `webhook.secretToken` the driver throws a `ValidationError` instead of accepting unauthenticated updates; `webhook: { verifySignature: false }` turns the check off explicitly.

## Not verified

Checked against the official Bot API documentation (December 2026): the method and parameter names, `parse_mode` values, `my_chat_member` shape and its being part of the default `allowed_updates`, `secret_token` rules, `ResponseParameters` (`retry_after`, `migrate_to_chat_id`), the size limits and the rate limits above. Not tested against a real bot or Telegram's servers; the tests use recorded-shape fakes.

- The exact `description` strings of errors (`bot was blocked by the user`, `chat not found`, `user not found`…) are not listed in the official docs. The driver maps `403` by status alone, and `400` rejections by matching `chat not found`, `user not found` or `PEER_ID_INVALID` in the description; a changed wording would fall back to `ValidationError`.
- Whether `404` is only returned for malformed tokens (mapped to `AuthenticationError`).
- That a `my_chat_member` update for a private chat with status `left` can occur; it is handled like `kicked` anyway.
- The character limits are counted by Relayo on the raw string; Telegram counts after entity parsing, so formatted text can pass Relayo's check and still be refused by Telegram, or the reverse.
- No inbound messages, `getUpdates` polling, multipart uploads or sending by `file_id`.

## License

MIT
