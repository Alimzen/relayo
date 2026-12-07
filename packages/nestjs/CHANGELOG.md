# @alimzen/relayo-nestjs

## 0.4.0

### Minor Changes

- 5eaee27: New `telegram` and `push` channels: `relayo.telegram.send({ to: { address: '123456789' }, body })` (chat ids or `@channel`, text up to 4096 characters, https media, no templates) and `relayo.push.send({ to: { address: deviceToken }, title, body, data })` (at least a title, a body or data; string-only `data`; https image; `ttlSeconds`, `priority`, `collapseKey`). Both come with their own validation, `memory({ channel: 'telegram' | 'push' })` test drivers, `RelayoService.telegram` / `.push` and their webhook routes in the NestJS controller. `ChatMedia` is now the shared media type of the chat channels (`WhatsAppMedia` stays as an alias).
- 5eaee27: New `whatsapp` channel: `createRelayo({ whatsapp })` and `relayo.whatsapp.send({ to, body | media | template })` (`WhatsAppMessage`), with its own validation (E.164 recipients, https media, a template cannot be mixed with body or media), the `memory({ channel: 'whatsapp' })` test driver and the `/webhooks/relayo/whatsapp` route in the NestJS controller (`RelayoService.whatsapp`). New `read` event for chat channels (`opened` stays for email) and an optional `language` in `MessageTemplate`. The `whatsapp:+…` recipients on the `sms` channel keep working.

## 0.3.0

### Minor Changes

- 4af7dca: New `@alimzen/relayo-twilio`: SMS through Twilio, with signed status callbacks and STOP replies as Relayo events. `WebhookRequest.url` carries the URL the provider called (Twilio signs it), and the NestJS webhook controller fills it in.

## 0.2.0

### Minor Changes

- 350fcd0: `@OnRelayoEvent()` now works on controllers too (it was silently ignored there), and the module logs every handler it subscribes at startup. `RelayoService.account(name)` and `accounts`, and `?account=<name>` on the webhook routes. Needs `@alimzen/relayo` 0.3.

## 0.1.0

### Minor Changes

- aa0b119: First release: `createRelayo` with message, event and error contracts, `failover()`, `classifyBounce`, an in-memory test driver, an SMTP driver built on Nodemailer, an Amazon SES driver with signed SNS webhooks, a SendGrid driver with the signed Event Webhook, and a NestJS module (`RelayoModule`, `RelayoService`, `@OnRelayoEvent`, webhook controller).
