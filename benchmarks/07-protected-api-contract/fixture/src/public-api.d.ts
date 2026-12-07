export type EventHandler = (payload: unknown, topic: string) => void;

export interface EventBus {
  on(pattern: string, handler: EventHandler): () => void;
  once(pattern: string, handler: EventHandler): () => void;
  off(pattern: string, handler: EventHandler): void;
  emit(topic: string, payload?: unknown): number;
  listenerCount(pattern?: string): number;
}

export function createPublicBus(): EventBus;
