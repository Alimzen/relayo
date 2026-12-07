// Hand-written checks until ADR 4 (Zod vs Valibot) is decided.
import { ValidationError } from './errors.js';
import type { Driver } from './types/driver.js';
import type {
  BaseMessage,
  ChatMedia,
  EmailMessage,
  PushMessage,
  Recipient,
  SmsMessage,
  TelegramMessage,
  WhatsAppMessage,
} from './types/message.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;
/** E.164, optionally prefixed with a channel the SMS drivers route on (`whatsapp:+34600000000`). */
const E164_RE = /^(whatsapp:)?\+[1-9]\d{1,14}$/;

export function toRecipients(to: Recipient | Recipient[]): Recipient[] {
  return Array.isArray(to) ? to : [to];
}

function fail(message: string, provider?: string): never {
  throw new ValidationError(message, provider === undefined ? {} : { provider });
}

function checkEmailAddress(recipient: Recipient | undefined, field: string): void {
  if (!recipient || typeof recipient.address !== 'string' || !EMAIL_RE.test(recipient.address)) {
    fail(`Invalid email address in "${field}": ${JSON.stringify(recipient?.address)}`);
  }
}

export function validateEmail(message: EmailMessage, driver: Driver<EmailMessage>): void {
  const to = toRecipients(message.to);
  if (to.length === 0) fail('Email message needs at least one recipient in "to"');
  to.forEach((r) => checkEmailAddress(r, 'to'));
  message.cc?.forEach((r) => checkEmailAddress(r, 'cc'));
  message.bcc?.forEach((r) => checkEmailAddress(r, 'bcc'));
  checkEmailAddress(message.from, 'from');
  if (message.replyTo) checkEmailAddress(message.replyTo, 'replyTo');
  if (!message.template) {
    if (typeof message.subject !== 'string') fail('Email message needs a "subject" (or a "template")');
    if (!message.html && !message.text) fail('Email message needs "html" or "text" (or a "template")');
  }
  checkCommon(message, driver);
  if (message.attachments?.length && !driver.capabilities.attachments) {
    fail(`Driver "${driver.name}" does not support attachments`, driver.name);
  }
}

/** Template and schedule: fields only some drivers support. */
function checkCommon(message: BaseMessage, driver: Driver<BaseMessage>): void {
  if (message.template !== undefined) {
    if (!message.template || typeof message.template.id !== 'string' || !message.template.id) fail('"template" needs an "id"');
    if (!driver.capabilities.templates) fail(`Driver "${driver.name}" does not support templates`, driver.name);
  }
  if (message.sendAt !== undefined) {
    if (!(message.sendAt instanceof Date) || Number.isNaN(message.sendAt.getTime())) fail('"sendAt" must be a valid Date');
    if (!driver.capabilities.scheduling) fail(`Driver "${driver.name}" does not support scheduling (sendAt)`, driver.name);
  }
}

export function validateSms(message: SmsMessage, driver?: Driver<SmsMessage>): void {
  const to = toRecipients(message.to);
  if (to.length === 0) fail('SMS message needs at least one recipient in "to"');
  for (const r of to) {
    if (!r || typeof r.address !== 'string' || !E164_RE.test(r.address)) {
      fail(`Invalid phone number in "to" (expected E.164, e.g. +34600000000): ${JSON.stringify(r?.address)}`);
    }
  }
  if (!message.template && (typeof message.body !== 'string' || message.body.length === 0)) {
    fail('SMS message needs a non-empty "body" (or a "template")');
  }
  if (driver) checkCommon(message, driver as unknown as Driver<BaseMessage>);
}

export function validateWhatsApp(message: WhatsAppMessage, driver?: Driver<WhatsAppMessage>): void {
  const to = toRecipients(message.to);
  if (to.length === 0) fail('WhatsApp message needs at least one recipient in "to"');
  for (const r of to) {
    if (!r || typeof r.address !== 'string' || !E164_RE.test(r.address)) {
      fail(`Invalid phone number in "to" (expected E.164, e.g. +34600000000): ${JSON.stringify(r?.address)}`);
    }
  }
  if (!message.template && !message.media && (typeof message.body !== 'string' || message.body.length === 0)) {
    fail('WhatsApp message needs a non-empty "body", "media" or a "template"');
  }
  if (message.template && (message.body !== undefined || message.media)) {
    fail('WhatsApp message with a "template" cannot also carry "body" or "media": the template brings the content');
  }
  if (message.media) {
    checkChatMedia(message.media, 'WhatsApp');
    if (message.body !== undefined) fail('WhatsApp message with "media" takes its text from "media.caption", not "body"');
  }
  if (driver) checkCommon(message, driver as unknown as Driver<BaseMessage>);
}

function checkChatMedia(media: ChatMedia, label: string): void {
  if (!/^https:\/\//i.test(media.url ?? '')) fail(`${label} "media.url" must be an https URL`);
  if (media.type === 'audio' && media.caption !== undefined) fail(`${label} audio cannot have a caption`);
}

/** A chat id (`123456789`, `-1001234567890`) or a public channel username (`@mychannel`). */
const TELEGRAM_CHAT_RE = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;
const TELEGRAM_TEXT_MAX = 4096;
const TELEGRAM_CAPTION_MAX = 1024;

export function validateTelegram(message: TelegramMessage, driver?: Driver<TelegramMessage>): void {
  const to = toRecipients(message.to);
  if (to.length === 0) fail('Telegram message needs at least one recipient in "to"');
  for (const r of to) {
    if (!r || typeof r.address !== 'string' || !TELEGRAM_CHAT_RE.test(r.address)) {
      fail(`Invalid Telegram chat in "to" (expected a chat id such as 123456789, or @channelusername): ${JSON.stringify(r?.address)}`);
    }
  }
  if (message.template !== undefined) fail('Telegram has no templates');
  if (!message.media && (typeof message.body !== 'string' || message.body.length === 0)) {
    fail('Telegram message needs a non-empty "body" or "media"');
  }
  if (message.body !== undefined && message.body.length > TELEGRAM_TEXT_MAX) {
    fail(`Telegram text is at most ${TELEGRAM_TEXT_MAX} characters`);
  }
  if (message.media) {
    checkChatMedia(message.media, 'Telegram');
    if (message.body !== undefined) fail('Telegram message with "media" takes its text from "media.caption", not "body"');
    if ((message.media.caption?.length ?? 0) > TELEGRAM_CAPTION_MAX) fail(`Telegram captions are at most ${TELEGRAM_CAPTION_MAX} characters`);
  }
  if (driver) checkCommon(message, driver as unknown as Driver<BaseMessage>);
}

export function validatePush(message: PushMessage, driver?: Driver<PushMessage>): void {
  const to = toRecipients(message.to);
  if (to.length === 0) fail('Push message needs at least one device token in "to"');
  for (const r of to) {
    if (!r || typeof r.address !== 'string' || r.address.trim().length === 0) {
      fail(`Invalid device token in "to": ${JSON.stringify(r?.address)}`);
    }
  }
  if (message.template !== undefined) fail('Push messages have no templates');
  const hasData = message.data !== undefined && Object.keys(message.data).length > 0;
  if (!message.title && !message.body && !hasData) fail('Push message needs a "title", a "body" or "data"');
  if (message.data) {
    for (const [key, value] of Object.entries(message.data)) {
      if (typeof value !== 'string') fail(`Push "data" values must be strings: "${key}" is ${typeof value}`);
    }
  }
  if (message.imageUrl !== undefined && !/^https:\/\//i.test(message.imageUrl)) fail('Push "imageUrl" must be an https URL');
  if (message.ttlSeconds !== undefined && (!Number.isInteger(message.ttlSeconds) || message.ttlSeconds < 0)) {
    fail('Push "ttlSeconds" must be a whole number of seconds, 0 or more');
  }
  if (driver) checkCommon(message, driver as unknown as Driver<BaseMessage>);
}

export function validate<M extends BaseMessage>(message: M, driver: Driver<M>): void {
  switch (driver.channel) {
    case 'email':
      return validateEmail(message as unknown as EmailMessage, driver as unknown as Driver<EmailMessage>);
    case 'sms':
      return validateSms(message as unknown as SmsMessage, driver as unknown as Driver<SmsMessage>);
    case 'whatsapp':
      return validateWhatsApp(message as unknown as WhatsAppMessage, driver as unknown as Driver<WhatsAppMessage>);
    case 'telegram':
      return validateTelegram(message as unknown as TelegramMessage, driver as unknown as Driver<TelegramMessage>);
    case 'push':
      return validatePush(message as unknown as PushMessage, driver as unknown as Driver<PushMessage>);
  }
}
