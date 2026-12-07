# @alimzen/relayo-brevo

## 0.1.0

### Minor Changes

- b128cf5: New driver: Brevo transactional email through its API, with Relayo's id and metadata mapped back through the `X-Mailin-custom` header, and webhook events (bounces, blocks, spam, opens, clicks...) normalized, authenticated by bearer token, URL credentials or a custom header since Brevo does not sign them.
