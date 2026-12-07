# @alimzen/relayo-telnyx

## 0.1.0

### Minor Changes

- 381c1f6: New driver: Telnyx SMS through its Messaging API, with Ed25519-signed webhooks (`message.sent`, `message.finalized` and STOP replies) as Relayo events, mapped back through a tag and the `webhook_url` query.
