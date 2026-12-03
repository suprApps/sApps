// Messaging layer public API
export {
  EventBus,
  createEventBus,
  type BusEvents,
  type BusEventName,
} from './bus.js';

export {
  validateB2BMessage,
  isInvalidB2BMessage,
  isReplayedB2BMessage,
  NonceRegistry,
  InvalidB2BMessage,
  ReplayedB2BMessage,
  SAPPS_VOCAB_CONTEXT,
  type ValidateOptions,
} from './schema.js';

export {
  initOutboundQueue,
  enqueue,
  drain,
  markDelivered,
  markDead,
  getQueueItem,
  getQueueItemsByStatus,
  pendingCount,
  DEFAULT_MAX_ATTEMPTS,
  type QueueRow,
  type QueueItemStatus,
  type EnqueueOptions,
  type DrainOptions,
  type DrainResult,
  type DeliveryFn,
} from './outboundQueue.js';

export {
  send,
  receive,
  receiveEnvelope,
  MAX_ENVELOPE_BYTES,
  startDrainLoop,
  startSendSubscriber,
  drainNow,
  DispatchSendError,
  DispatchReceiveError,
  type TransportFn,
  type DispatchContext,
  type ReceiveContext,
} from './dispatch.js';

export {
  MemoryReplayGuard,
  SqliteReplayGuard,
  DEFAULT_REPLAY_WINDOW_MS,
  DEFAULT_REPLAY_MARGIN_MS,
  type ReplayGuard,
  type ReplayGuardOptions,
} from './replayGuard.js';
