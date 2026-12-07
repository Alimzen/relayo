---
"@alimzen/relayo-brevo": minor
---

New driver: Brevo transactional email through its API, with Relayo's id and metadata mapped back through the `X-Mailin-custom` header, and webhook events (bounces, blocks, spam, opens, clicks...) normalized, authenticated by bearer token, URL credentials or a custom header since Brevo does not sign them.
