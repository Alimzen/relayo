---
'@alimzen/relayo': minor
'@alimzen/relayo-nestjs': minor
---

New `telegram` and `push` channels: `relayo.telegram.send({ to: { address: '123456789' }, body })` (chat ids or `@channel`, text up to 4096 characters, https media, no templates) and `relayo.push.send({ to: { address: deviceToken }, title, body, data })` (at least a title, a body or data; string-only `data`; https image; `ttlSeconds`, `priority`, `collapseKey`). Both come with their own validation, `memory({ channel: 'telegram' | 'push' })` test drivers, `RelayoService.telegram` / `.push` and their webhook routes in the NestJS controller. `ChatMedia` is now the shared media type of the chat channels (`WhatsAppMedia` stays as an alias).
