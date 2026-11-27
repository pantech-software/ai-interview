/**
 * Realtime event bus. Services publish here; the Socket.IO layer (if running) forwards
 * events to rooms. Keeping this indirection means services never import Socket.IO directly
 * and tests can observe events.
 */
import { EventEmitter } from 'node:events';

export type RealtimeEvent =
  | { scope: 'session'; sessionId: string; event: 'session:processing'; payload: { sessionId: string; stage: string } }
  | { scope: 'session'; sessionId: string; event: 'session:message'; payload: { sessionId: string; message: unknown } }
  | { scope: 'session'; sessionId: string; event: 'session:updated'; payload: { session: unknown } }
  | { scope: 'session'; sessionId: string; event: 'report:ready'; payload: { sessionId: string; overallScore: number } }
  | { scope: 'session'; sessionId: string; event: 'report:failed'; payload: { sessionId: string; message: string } };

export const realtimeBus = new EventEmitter();
realtimeBus.setMaxListeners(50);

export function publish(evt: RealtimeEvent) {
  realtimeBus.emit('event', evt);
}
