import { describe, it, expect, vi } from 'vitest';
import { EventBus, createEventBus } from '../src/messaging/bus.js';

// ── Basic emit / on ───────────────────────────────────────────────────────────

describe('on / emit', () => {
  it('delivers payload to a registered listener', () => {
    const bus = createEventBus();
    const received: unknown[] = [];
    bus.on('NodeReady', p => received.push(p));
    bus.emit('NodeReady', { mode: 'online' });
    expect(received).toEqual([{ mode: 'online' }]);
  });

  it('delivers to multiple listeners in registration order', () => {
    const bus = createEventBus();
    const order: number[] = [];
    bus.on('PeerReconnected', () => order.push(1));
    bus.on('PeerReconnected', () => order.push(2));
    bus.on('PeerReconnected', () => order.push(3));
    bus.emit('PeerReconnected', { peerId: 'p1' });
    expect(order).toEqual([1, 2, 3]);
  });

  it('does not deliver to listeners on other events', () => {
    const bus = createEventBus();
    const called = vi.fn();
    bus.on('B2BMessageSent', called);
    bus.emit('NodeReady', { mode: 'island' });
    expect(called).not.toHaveBeenCalled();
  });

  it('delivers island mode', () => {
    const bus = createEventBus();
    let mode: 'online' | 'island' | undefined;
    bus.on('NodeReady', p => { mode = p.mode; });
    bus.emit('NodeReady', { mode: 'island' });
    expect(mode).toBe('island');
  });
});

// ── off ───────────────────────────────────────────────────────────────────────

describe('off', () => {
  it('stops delivery after off()', () => {
    const bus = createEventBus();
    const called = vi.fn();
    bus.on('PeerDisconnected', called);
    bus.off('PeerDisconnected', called);
    bus.emit('PeerDisconnected', { peerId: 'p1' });
    expect(called).not.toHaveBeenCalled();
  });

  it('unsubscribe function returned by on() works', () => {
    const bus = createEventBus();
    const called = vi.fn();
    const unsub = bus.on('DIDRotated', called);
    unsub();
    bus.emit('DIDRotated', { hubId: 'h1', newDID: 'did:key:z123' });
    expect(called).not.toHaveBeenCalled();
  });
});

// ── once ──────────────────────────────────────────────────────────────────────

describe('once', () => {
  it('fires exactly once', () => {
    const bus = createEventBus();
    const called = vi.fn();
    bus.once('NodeReady', called);
    bus.emit('NodeReady', { mode: 'online' });
    bus.emit('NodeReady', { mode: 'online' });
    expect(called).toHaveBeenCalledTimes(1);
  });

  it('receives the correct payload', () => {
    const bus = createEventBus();
    let received: unknown;
    bus.once('OutboundQueueDrained', p => { received = p; });
    bus.emit('OutboundQueueDrained', { count: 7 });
    expect(received).toEqual({ count: 7 });
  });
});

// ── onAny (wildcard) ──────────────────────────────────────────────────────────

describe('onAny', () => {
  it('receives every event', () => {
    const bus = createEventBus();
    const events: string[] = [];
    bus.onAny((event) => events.push(event));
    bus.emit('NodeReady', { mode: 'online' });
    bus.emit('PeerReconnected', { peerId: 'p1' });
    bus.emit('OutboundQueueDrained', { count: 1 });
    expect(events).toEqual(['NodeReady', 'PeerReconnected', 'OutboundQueueDrained']);
  });

  it('wildcard unsubscribe stops delivery', () => {
    const bus = createEventBus();
    const called = vi.fn();
    const unsub = bus.onAny(called);
    unsub();
    bus.emit('NodeReady', { mode: 'online' });
    expect(called).not.toHaveBeenCalled();
  });
});

// ── listenerCount ─────────────────────────────────────────────────────────────

describe('listenerCount', () => {
  it('returns 0 for unregistered event', () => {
    const bus = createEventBus();
    expect(bus.listenerCount('NodeReady')).toBe(0);
  });

  it('increments and decrements correctly', () => {
    const bus = createEventBus();
    const a = vi.fn();
    const b = vi.fn();
    bus.on('NodeReady', a);
    bus.on('NodeReady', b);
    expect(bus.listenerCount('NodeReady')).toBe(2);
    bus.off('NodeReady', a);
    expect(bus.listenerCount('NodeReady')).toBe(1);
  });
});

// ── removeAllListeners ────────────────────────────────────────────────────────

describe('removeAllListeners', () => {
  it('removes listeners for a specific event', () => {
    const bus = createEventBus();
    const a = vi.fn();
    const b = vi.fn();
    bus.on('NodeReady', a);
    bus.on('PeerReconnected', b);
    bus.removeAllListeners('NodeReady');
    bus.emit('NodeReady', { mode: 'online' });
    bus.emit('PeerReconnected', { peerId: 'p1' });
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('removes all listeners when called without argument', () => {
    const bus = createEventBus();
    const a = vi.fn();
    const b = vi.fn();
    bus.on('NodeReady', a);
    bus.onAny(b);
    bus.removeAllListeners();
    bus.emit('NodeReady', { mode: 'online' });
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
  });
});

// ── Error isolation ───────────────────────────────────────────────────────────

describe('error isolation', () => {
  it('a throwing listener does not block subsequent listeners', () => {
    const bus = createEventBus();
    const afterThrow = vi.fn();
    bus.on('NodeReady', () => { throw new Error('boom'); });
    bus.on('NodeReady', afterThrow);
    bus.emit('NodeReady', { mode: 'online' });
    expect(afterThrow).toHaveBeenCalledTimes(1);
  });

  it('emits BusError when a listener throws', () => {
    const bus = createEventBus();
    const errors: unknown[] = [];
    bus.on('BusError', p => errors.push(p.error));
    bus.on('NodeReady', () => { throw new Error('listener-fail'); });
    bus.emit('NodeReady', { mode: 'online' });
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('listener-fail');
  });
});

// ── waitFor ───────────────────────────────────────────────────────────────────

describe('waitFor', () => {
  it('resolves with the event payload', async () => {
    const bus = createEventBus();
    const promise = bus.waitFor('B2BMessageReceived');
    bus.emit('B2BMessageReceived', {
      transactionId: 'tx-1',
      fromHub: 'did:key:zabc',
      payload: { test: true },
    });
    const result = await promise;
    expect(result.transactionId).toBe('tx-1');
  });

  it('rejects after timeout', async () => {
    const bus = createEventBus();
    await expect(bus.waitFor('NodeReady', 10)).rejects.toThrow(/timed out/);
  });

  it('auto-unsubscribes after resolution (listenerCount goes back to 0)', async () => {
    const bus = createEventBus();
    const promise = bus.waitFor('OutboundQueueDrained');
    expect(bus.listenerCount('OutboundQueueDrained')).toBe(1);
    bus.emit('OutboundQueueDrained', { count: 3 });
    await promise;
    expect(bus.listenerCount('OutboundQueueDrained')).toBe(0);
  });
});
