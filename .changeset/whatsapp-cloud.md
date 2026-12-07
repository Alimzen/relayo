---
"@alimzen/relayo-whatsapp": minor
---

New driver: WhatsApp Business Cloud API (Meta) on the `whatsapp` channel, with text, media and template messages, and signed status webhooks (`X-Hub-Signature-256`) as Relayo events (`accepted`, `delivered`, `read`, `rejected`, `failed`), mapped back through `biz_opaque_callback_data`.
