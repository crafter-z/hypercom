import { expect, it, vi } from 'vitest';
import { ViewBinarySender, type ViewBinaryChunkMessage } from './pluginViewBinary';
it('registers the fast ACK before dispatch', async () => {
  let sender!: ViewBinarySender; const send = vi.fn();
  sender = new ViewBinarySender({ documentId: () => 'doc', ready: () => true, send,
    sendFast: async args => { expect(sender.acknowledge({ documentId: 'doc', transferId: args.transferId, seq: 0, done: true, ok: true })).toBe(true); return true; } });
  await sender.send('frame', new Uint8Array([1,2,3])); expect(send).not.toHaveBeenCalled();
});
it('falls back when the fast transport declines', async () => {
  let sender!: ViewBinarySender;
  const send = vi.fn(async (message: ViewBinaryChunkMessage) => { sender.acknowledge({ ...message, ok: true }); });
  sender = new ViewBinarySender({ documentId: () => 'doc', ready: () => true, send, sendFast: async () => false });
  await sender.send('frame', new Uint8Array([1])); expect(send).toHaveBeenCalledTimes(1);
});
