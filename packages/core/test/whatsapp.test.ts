import { describe, expect, it } from 'vitest';
import { createRelayo, failover, memory, ValidationError, type RelayoEvent } from '../src/index.js';

const to = { address: '+34600000000' };
const driver = (capabilities = {}) => memory({ channel: 'whatsapp', capabilities });

describe('whatsapp channel', () => {
  it('sends free text through the whatsapp driver with a core-generated messageId', async () => {
    const whatsapp = driver();
    const relayo = createRelayo({ whatsapp, generateId: () => 'msg_1' });

    const result = await relayo.whatsapp.send({ to, body: 'Tu pedido salió', metadata: { pedido: '7' } });

    expect(result).toMatchObject({ messageId: 'msg_1', provider: 'memory', status: 'sent' });
    expect(whatsapp.sent[0]!.message.body).toBe('Tu pedido salió');
  });

  it('works per account and rejects a driver configured for the wrong channel', async () => {
    const whatsapp = driver();
    const relayo = createRelayo({ accounts: { ventas: { whatsapp } } });
    await relayo.account('ventas').whatsapp.send({ to, body: 'hola' });
    expect(whatsapp.sent).toHaveLength(1);

    expect(() => createRelayo({ whatsapp: memory({ channel: 'sms' }) as never })).toThrow(ValidationError);
    await expect(createRelayo({ email: memory() }).whatsapp.send({ to, body: 'x' })).rejects.toThrow(/No whatsapp driver configured/);
  });

  describe('validation', () => {
    const relayo = createRelayo({ whatsapp: driver({ templates: true }) });

    it('needs E.164 numbers', async () => {
      await expect(relayo.whatsapp.send({ to: { address: '600000000' }, body: 'hola' })).rejects.toThrow(ValidationError);
    });

    it('needs content: body, media or template', async () => {
      await expect(relayo.whatsapp.send({ to })).rejects.toThrow(/needs a non-empty "body", "media" or a "template"/);
      await expect(relayo.whatsapp.send({ to, body: '' })).rejects.toThrow(ValidationError);
      await expect(relayo.whatsapp.send({ to, template: { id: 'pedido', language: 'es', variables: { 1: 'Ana' } } })).resolves.toMatchObject({ status: 'sent' });
      await expect(relayo.whatsapp.send({ to, media: { type: 'image', url: 'https://cdn.example.com/a.png', caption: 'Foto' } })).resolves.toMatchObject({ status: 'sent' });
    });

    it('does not mix a template with body or media', async () => {
      await expect(relayo.whatsapp.send({ to, template: { id: 'pedido' }, body: 'hola' })).rejects.toThrow(/cannot also carry/);
      await expect(
        relayo.whatsapp.send({ to, template: { id: 'pedido' }, media: { type: 'image', url: 'https://cdn.example.com/a.png' } }),
      ).rejects.toThrow(/cannot also carry/);
    });

    it('checks media: https only, no caption on audio, text in the caption', async () => {
      await expect(relayo.whatsapp.send({ to, media: { type: 'image', url: 'http://cdn.example.com/a.png' } })).rejects.toThrow(/https/);
      await expect(relayo.whatsapp.send({ to, media: { type: 'audio', url: 'https://cdn.example.com/a.ogg', caption: 'x' } })).rejects.toThrow(/audio/);
      await expect(relayo.whatsapp.send({ to, body: 'x', media: { type: 'image', url: 'https://cdn.example.com/a.png' } })).rejects.toThrow(/caption/);
    });

    it('refuses templates on drivers without the templates capability', async () => {
      const plain = createRelayo({ whatsapp: driver() });
      await expect(plain.whatsapp.send({ to, template: { id: 'pedido' } })).rejects.toThrow(/does not support templates/);
    });
  });

  it('works with failover() and routes webhooks and read events through the channel', async () => {
    const first = memory({ channel: 'whatsapp', name: 'first', fail: () => undefined });
    const second = memory({ channel: 'whatsapp', name: 'second' });
    const relayo = createRelayo({ whatsapp: failover([first, second]) });
    const seen: RelayoEvent[] = [];
    relayo.on('read', (event) => {
      seen.push(event);
    });

    const { messageId } = await relayo.whatsapp.send({ to, body: 'hola' });
    const event = first.createEvent(messageId, 'read');
    expect(event.channel).toBe('whatsapp');

    await relayo.handleWebhook('whatsapp', { headers: {}, body: event, provider: 'first' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: 'read', channel: 'whatsapp', messageId });
  });
});
