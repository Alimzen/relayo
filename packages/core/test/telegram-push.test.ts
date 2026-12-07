import { describe, expect, it } from 'vitest';
import { createRelayo, failover, memory, RejectedError, ValidationError } from '../src/index.js';

describe('telegram channel', () => {
  const telegram = memory({ channel: 'telegram' });
  const relayo = createRelayo({ telegram });

  it('sends text to chat ids, groups and channel usernames', async () => {
    await expect(relayo.telegram.send({ to: { address: '123456789' }, body: 'Tu pedido salió' })).resolves.toMatchObject({ status: 'sent' });
    await expect(relayo.telegram.send({ to: { address: '-1001234567890' }, body: 'hola', format: 'html' })).resolves.toMatchObject({ status: 'sent' });
    await expect(relayo.telegram.send({ to: [{ address: '@mychannel' }, { address: '42' }], body: 'hola' })).resolves.toMatchObject({ status: 'sent' });
    expect(telegram.sent).toHaveLength(3);
  });

  it('refuses phone numbers and malformed chats: the address is a chat id, not a number', async () => {
    for (const address of ['+34600000000', 'mychannel', '@abc', '12ab', '']) {
      await expect(relayo.telegram.send({ to: { address }, body: 'x' })).rejects.toThrow(ValidationError);
    }
  });

  it('needs body or media, and keeps to Telegram limits', async () => {
    const to = { address: '123456789' };
    await expect(relayo.telegram.send({ to })).rejects.toThrow(/non-empty "body" or "media"/);
    await expect(relayo.telegram.send({ to, body: 'x'.repeat(4097) })).rejects.toThrow(/4096/);
    await expect(relayo.telegram.send({ to, body: 'x'.repeat(4096) })).resolves.toMatchObject({ status: 'sent' });
    const media = { type: 'image', url: 'https://cdn.example.com/a.png' } as const;
    await expect(relayo.telegram.send({ to, media: { ...media, caption: 'ok' } })).resolves.toMatchObject({ status: 'sent' });
    await expect(relayo.telegram.send({ to, media: { ...media, caption: 'x'.repeat(1025) } })).rejects.toThrow(/1024/);
    await expect(relayo.telegram.send({ to, body: 'x', media })).rejects.toThrow(/caption/);
    await expect(relayo.telegram.send({ to, media: { ...media, url: 'http://cdn.example.com/a.png' } })).rejects.toThrow(/https/);
    await expect(relayo.telegram.send({ to, body: 'x', template: { id: 't' } })).rejects.toThrow(/no templates/);
  });

  it('is configured per channel and per account', async () => {
    expect(() => createRelayo({ telegram: memory({ channel: 'sms' }) as never })).toThrow(ValidationError);
    await expect(createRelayo({ email: memory() }).telegram.send({ to: { address: '1' }, body: 'x' })).rejects.toThrow(/No telegram driver configured/);
    const bot = memory({ channel: 'telegram' });
    await createRelayo({ accounts: { alertas: { telegram: bot } } }).account('alertas').telegram.send({ to: { address: '1' }, body: 'x' });
    expect(bot.sent).toHaveLength(1);
  });
});

describe('push channel', () => {
  const push = memory({ channel: 'push' });
  const relayo = createRelayo({ push });
  const to = { address: 'fcm-token-abc:123' };

  it('sends a notification, a data-only message and several tokens', async () => {
    await expect(relayo.push.send({ to, title: 'Pedido', body: 'Salió hoy', data: { pedido: '7' }, priority: 'high', ttlSeconds: 3600 })).resolves.toMatchObject({ status: 'sent' });
    await expect(relayo.push.send({ to, data: { sync: '1' } })).resolves.toMatchObject({ status: 'sent' });
    await expect(relayo.push.send({ to: [to, { address: 'other-token' }], title: 'Hola' })).resolves.toMatchObject({ status: 'sent' });
    expect(push.sent).toHaveLength(3);
  });

  it('validates tokens and content', async () => {
    await expect(relayo.push.send({ to: [], title: 'x' })).rejects.toThrow(/at least one device token/);
    await expect(relayo.push.send({ to: { address: '  ' }, title: 'x' })).rejects.toThrow(/Invalid device token/);
    await expect(relayo.push.send({ to })).rejects.toThrow(/"title", a "body" or "data"/);
    await expect(relayo.push.send({ to, data: {} })).rejects.toThrow(ValidationError);
    await expect(relayo.push.send({ to, title: 'x', data: { n: 1 as never } })).rejects.toThrow(/must be strings/);
    await expect(relayo.push.send({ to, title: 'x', imageUrl: 'http://cdn.example.com/a.png' })).rejects.toThrow(/https/);
    await expect(relayo.push.send({ to, title: 'x', ttlSeconds: -1 })).rejects.toThrow(/ttlSeconds/);
    await expect(relayo.push.send({ to, title: 'x', ttlSeconds: 1.5 })).rejects.toThrow(/ttlSeconds/);
    await expect(relayo.push.send({ to, title: 'x', template: { id: 't' } })).rejects.toThrow(/no templates/);
  });

  it('reports an invalid token as a rejection, so failover stops and the app can drop the token', async () => {
    const first = memory({ channel: 'push', name: 'fcm', fail: () => new RejectedError('Requested entity was not found (UNREGISTERED)', { provider: 'fcm' }) });
    const second = memory({ channel: 'push', name: 'other' });
    const r = createRelayo({ push: failover([first, second]) });
    await expect(r.push.send({ to, title: 'x' })).rejects.toThrow(RejectedError);
    expect(second.sent).toHaveLength(0);
  });

  it('routes webhooks and events through the channel', async () => {
    const telegram = memory({ channel: 'telegram' });
    const r = createRelayo({ push, telegram });
    const seen: string[] = [];
    r.on('*', (event) => {
      seen.push(`${event.channel}:${event.type}`);
    });
    const { messageId } = await r.push.send({ to, title: 'x' });
    await r.handleWebhook('push', { headers: {}, body: push.createEvent(messageId, 'delivered') });
    const sent = await r.telegram.send({ to: { address: '1' }, body: 'x' });
    await r.handleWebhook('telegram', { headers: {}, body: telegram.createEvent(sent.messageId, 'delivered') });
    expect(seen).toEqual(['push:delivered', 'telegram:delivered']);
  });
});
