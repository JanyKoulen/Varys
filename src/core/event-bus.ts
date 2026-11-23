import { type EventOf, type EventType, eventSchema, type VarysEvent } from "./events.js";
import { errorMessage } from "./unknown.js";

// The one place events are published and heard. Cameras, sounds, schedules and devices publish;
// routines, the recent-events log and the senses agents ask about listen. A handler that fails is
// logged and the others still run, so one broken routine can't stop the rest.

export type EventHandler<E extends VarysEvent = VarysEvent> = (event: E) => void | Promise<void>;
export type Unsubscribe = () => void;

export interface EventBus {
  /** Validates the event, then calls matching handlers in subscription order. */
  publish(event: VarysEvent): void;
  subscribe<T extends EventType>(type: T, handler: EventHandler<EventOf<T>>): Unsubscribe;
  subscribeAll(handler: EventHandler): Unsubscribe;
}

export interface EventBusOptions {
  /** Called when a handler throws or its promise rejects. Defaults to logging on stderr. */
  onHandlerError?: (error: unknown, event: VarysEvent) => void;
}

function logHandlerError(error: unknown, event: VarysEvent): void {
  const message = errorMessage(error);
  console.error(`event handler for ${event.type} failed: ${message}`);
}

export function createEventBus(options: EventBusOptions = {}): EventBus {
  const onHandlerError = options.onHandlerError ?? logHandlerError;
  const byType = new Map<EventType, Set<EventHandler>>();
  const all = new Set<EventHandler>();

  function call(handler: EventHandler, event: VarysEvent): void {
    try {
      const result = handler(event);
      if (result instanceof Promise) {
        result.catch((error: unknown) => onHandlerError(error, event));
      }
    } catch (error) {
      onHandlerError(error, event);
    }
  }

  return {
    publish(event) {
      const parsed = Object.freeze(eventSchema.parse(event));
      // Copy before iterating so handlers can subscribe or unsubscribe while being called.
      const handlers = [...(byType.get(parsed.type) ?? []), ...all];
      for (const handler of handlers) {
        call(handler, parsed);
      }
    },

    subscribe(type, handler) {
      let handlers = byType.get(type);
      if (handlers === undefined) {
        handlers = new Set();
        byType.set(type, handlers);
      }
      const entry: EventHandler = (event) => handler(event as EventOf<typeof type>);
      handlers.add(entry);
      return () => {
        handlers.delete(entry);
      };
    },

    subscribeAll(handler) {
      const entry: EventHandler = (event) => handler(event);
      all.add(entry);
      return () => {
        all.delete(entry);
      };
    },
  };
}
