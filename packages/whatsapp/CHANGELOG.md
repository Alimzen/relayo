# @alimzen/relayo-whatsapp

## 0.1.0

### Minor Changes

- 57f85b6: New driver: WhatsApp Business Cloud API (Meta) on the `whatsapp` channel, with text, media and template messages, and signed status webhooks (`X-Hub-Signature-256`) as Relayo events (`accepted`, `delivered`, `read`, `rejected`, `failed`), mapped back through `biz_opaque_callback_data`.
