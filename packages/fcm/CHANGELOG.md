# @alimzen/relayo-fcm

## 0.1.0

### Minor Changes

- edf6238: New driver: push notifications through Firebase Cloud Messaging (HTTP v1) for the `push` channel, authenticating with a service account (JWT signed with `node:crypto`, cached token) or your own access token. An invalid or foreign device token is a `RejectedError` (or an entry in `rejectedRecipients`), not a bounce.
