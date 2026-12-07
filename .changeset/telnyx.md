---
"@alimzen/relayo-telnyx": minor
---

New driver: Telnyx SMS through its Messaging API, with Ed25519-signed webhooks (`message.sent`, `message.finalized` and STOP replies) as Relayo events, mapped back through a tag and the `webhook_url` query.
