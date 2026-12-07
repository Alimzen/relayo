export type Channel = 'email' | 'sms' | 'whatsapp' | 'telegram' | 'push';

export interface Recipient {
  /**
   * Email address, or phone number in E.164 format for SMS and WhatsApp. The `whatsapp:+34…` form on the
   * `sms` channel still works with drivers that route on it (Twilio); new code should use the `whatsapp` channel.
   */
  address: string;
  name?: string;
}

export interface Attachment {
  filename: string;
  content: string | Uint8Array;
  contentType?: string;
  /** Content-ID for inline images referenced from the HTML body. */
  cid?: string;
}

/**
 * A template saved with the provider (Relayo's, SendGrid's dynamic templates...), filled with `variables`.
 * Only drivers with the `templates` capability accept it.
 */
export interface MessageTemplate {
  /** The template's id or alias at the provider. */
  id: string;
  variables?: Record<string, unknown>;
  /** Language code of the template, for providers that keep one version per language (WhatsApp: `es`, `en_US`). */
  language?: string;
}

export interface BaseMessage {
  to: Recipient | Recipient[];
  /** Content from a template saved with the provider, instead of writing it here. */
  template?: MessageTemplate;
  /** Send later. Only drivers with the `scheduling` capability accept it. */
  sendAt?: Date;
  /** Travels to every event emitted for this message. */
  metadata?: Record<string, string>;
  tags?: string[];
  idempotencyKey?: string;
  /** Escape hatch for provider-specific options; ignored by drivers that don't recognize them. */
  providerOptions?: Record<string, unknown>;
}

/**
 * One-click unsubscribe. Relayo turns it into `List-Unsubscribe` / `List-Unsubscribe-Post` headers.
 * The url receives a POST with body `List-Unsubscribe=One-Click` when the recipient unsubscribes.
 */
export interface Unsubscribe {
  /** https url for one-click unsubscribe. Put a token in it that identifies the recipient. */
  url?: string;
  /** Address that receives unsubscribe requests by email. */
  mailto?: string;
  /** Advertise one-click (RFC 8058). Default true when `url` is set. */
  oneClick?: boolean;
}

export interface EmailMessage extends BaseMessage {
  from: Recipient;
  replyTo?: Recipient;
  cc?: Recipient[];
  bcc?: Recipient[];
  /** Required unless `template` gives it. */
  subject?: string;
  html?: string;
  text?: string;
  attachments?: Attachment[];
  headers?: Record<string, string>;
  unsubscribe?: Unsubscribe;
}

export interface SmsMessage extends BaseMessage {
  from?: string;
  /** Required unless `template` gives it. */
  body?: string;
}

/** Media sent with a chat message (WhatsApp, Telegram), by public https URL. */
export interface ChatMedia {
  type: 'image' | 'document' | 'video' | 'audio';
  url: string;
  /** Not allowed for `audio`. */
  caption?: string;
  /** Shown for `document`. */
  filename?: string;
}

export type WhatsAppMedia = ChatMedia;

/**
 * WhatsApp message. Free text (`body`, `media`) only reaches users who wrote to you in the last 24 hours;
 * outside that window WhatsApp requires an approved `template`.
 */
export interface WhatsAppMessage extends BaseMessage {
  /** Sender: the provider's phone number id or number. Optional when the driver has a default. */
  from?: string;
  /** Free text. Required unless `template` or `media` gives the content. */
  body?: string;
  media?: ChatMedia;
}

/**
 * Telegram message from a bot. `to` addresses are chat ids (`123456789`, `-1001234567890` for groups and
 * channels) or `@channelusername`, not phone numbers. A user only receives messages after starting the bot.
 */
export interface TelegramMessage extends BaseMessage {
  /** Text, up to 4096 characters. Required unless `media` is given. */
  body?: string;
  /** How Telegram reads `body` and `media.caption`. Default: plain text. */
  format?: 'text' | 'html' | 'markdown';
  media?: ChatMedia;
}

/**
 * Push notification to app installs. `to` addresses are device tokens (FCM registration tokens). Needs at least
 * one of `title`, `body` or `data` (a data-only message reaches the app without showing anything).
 */
export interface PushMessage extends BaseMessage {
  title?: string;
  body?: string;
  /** Custom key-value data delivered to the app; keys and values are strings. */
  data?: Record<string, string>;
  /** https URL of an image shown in the notification. */
  imageUrl?: string;
  /** How long the provider may hold the message for an offline device, in seconds. */
  ttlSeconds?: number;
  /** `high` wakes the device now; `normal` lets the OS batch it. Default depends on the provider. */
  priority?: 'normal' | 'high';
  /** Messages with the same key replace each other while pending. */
  collapseKey?: string;
}

export type MessageFor<C extends Channel> = C extends 'email'
  ? EmailMessage
  : C extends 'sms'
    ? SmsMessage
    : C extends 'whatsapp'
      ? WhatsAppMessage
      : C extends 'telegram'
        ? TelegramMessage
        : PushMessage;
