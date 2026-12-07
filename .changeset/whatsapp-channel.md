---
'@alimzen/relayo': minor
'@alimzen/relayo-nestjs': minor
---

New `whatsapp` channel: `createRelayo({ whatsapp })` and `relayo.whatsapp.send({ to, body | media | template })` (`WhatsAppMessage`), with its own validation (E.164 recipients, https media, a template cannot be mixed with body or media), the `memory({ channel: 'whatsapp' })` test driver and the `/webhooks/relayo/whatsapp` route in the NestJS controller (`RelayoService.whatsapp`). New `read` event for chat channels (`opened` stays for email) and an optional `language` in `MessageTemplate`. The `whatsapp:+…` recipients on the `sms` channel keep working.
