import { describe, expect, it, vi } from "vitest";
import { createEventBus } from "../../src/core/event-bus.js";
import type { VarysEvent } from "../../src/core/events.js";
import { errorMessage } from "../../src/core/unknown.js";

const at = "2026-10-18T08:30:00.000Z";
const entered: VarysEvent = { type: "person_entered", deviceId: "cam", at };
const left: VarysEvent = { type: "person_left", deviceId: "cam", at };

describe("event bus", () => {
  it("delivers events to handlers of that type only", () => {
    const bus = createEventBus();
    const onEntered = vi.fn();
    const onLeft = vi.fn();
    bus.subscribe("person_entered", onEntered);
    bus.subscribe("person_left", onLeft);

    bus.publish(entered);

    expect(onEntered).toHaveBeenCalledWith(entered);
    expect(onLeft).not.toHaveBeenCalled();
  });

  it("delivers every event to subscribeAll handlers after typed handlers", () => {
    const bus = createEventBus();
    const order: string[] = [];
    bus.subscribeAll((event) => {
      order.push(`all:${event.type}`);
    });
    bus.subscribe("person_entered", () => {
      order.push("typed");
    });

    bus.publish(entered);
    bus.publish(left);

    expect(order).toEqual(["typed", "all:person_entered", "all:person_left"]);
  });

  it("narrows the event type for typed handlers", () => {
    const bus = createEventBus();
    const transcripts: string[] = [];
    bus.subscribe("user_said", (event) => {
      transcripts.push(event.transcript);
    });

    bus.publish({ type: "user_said", deviceId: "cam", at, transcript: "hello" });

    expect(transcripts).toEqual(["hello"]);
  });

  it("stops delivering after unsubscribe", () => {
    const bus = createEventBus();
    const handler = vi.fn();
    const unsubscribe = bus.subscribe("person_entered", handler);
    const unsubscribeAll = bus.subscribeAll(handler);

    unsubscribe();
    unsubscribeAll();
    bus.publish(entered);

    expect(handler).not.toHaveBeenCalled();
  });

  it("keeps separate subscriptions of the same handler independent", () => {
    const bus = createEventBus();
    const handler = vi.fn();
    const first = bus.subscribe("person_entered", handler);
    bus.subscribe("person_entered", handler);

    first();
    bus.publish(entered);

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid events without calling handlers", () => {
    const bus = createEventBus();
    const handler = vi.fn();
    bus.subscribeAll(handler);

    const invalid = { type: "person_entered", deviceId: "", at } as VarysEvent;
    expect(() => bus.publish(invalid)).toThrow();
    expect(handler).not.toHaveBeenCalled();
  });

  it("hands handlers a frozen copy", () => {
    const bus = createEventBus();
    let received: VarysEvent | undefined;
    bus.subscribeAll((event) => {
      received = event;
    });

    bus.publish(entered);

    expect(received).toEqual(entered);
    expect(received).not.toBe(entered);
    expect(Object.isFrozen(received)).toBe(true);
  });

  it("isolates handler failures and reports them", async () => {
    const onHandlerError = vi.fn();
    const bus = createEventBus({ onHandlerError });
    const after = vi.fn();
    bus.subscribe("person_entered", () => {
      throw new Error("sync failure");
    });
    bus.subscribe("person_entered", async () => {
      throw new Error("async failure");
    });
    bus.subscribe("person_entered", after);

    bus.publish(entered);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(after).toHaveBeenCalledOnce();
    expect(onHandlerError).toHaveBeenCalledTimes(2);
    const messages = onHandlerError.mock.calls.map(([error]) => errorMessage(error));
    expect(messages.sort()).toEqual(["async failure", "sync failure"]);
  });

  it("lets handlers unsubscribe while an event is being delivered", () => {
    const bus = createEventBus();
    const calls: string[] = [];
    const unsubscribe = bus.subscribe("person_entered", () => {
      calls.push("once");
      unsubscribe();
    });
    bus.subscribe("person_entered", () => {
      calls.push("always");
    });

    bus.publish(entered);
    bus.publish(entered);

    expect(calls).toEqual(["once", "always", "always"]);
  });
});
