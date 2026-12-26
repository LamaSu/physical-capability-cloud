/**
 * A stand-in for the browser's EventSource, driven by fake timers. Each connection follows the
 * class's current `behavior`:
 *   refuse        ends without ever opening (what a 401, 403, 404, 429 or no server looks like)
 *   open_break    opens, then breaks after one second
 *   deliver       opens and delivers one `eventType` event every ten seconds, never breaking
 *   deliver_break opens, delivers one event after half a second, then breaks after one second
 */
export type StandInBehavior = "refuse" | "open_break" | "deliver" | "deliver_break";

export class STAND_IN_EventSource {
  static behavior: StandInBehavior = "refuse";
  static eventType = "message";
  static eventData = "{}";
  static all: STAND_IN_EventSource[] = [];
  static reset(behavior: StandInBehavior, eventType = "message", eventData = "{}"): void {
    STAND_IN_EventSource.behavior = behavior;
    STAND_IN_EventSource.eventType = eventType;
    STAND_IN_EventSource.eventData = eventData;
    STAND_IN_EventSource.all = [];
  }
  static open(): STAND_IN_EventSource[] {
    return STAND_IN_EventSource.all.filter((es) => !es.closed);
  }

  readonly url: string;
  closed = false;
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  private listeners = new Map<string, Array<(e: MessageEvent) => void>>();
  private timers: ReturnType<typeof setTimeout>[] = [];

  constructor(url: string) {
    this.url = url;
    STAND_IN_EventSource.all.push(this);
    const behavior = STAND_IN_EventSource.behavior;
    const at = (ms: number, fn: () => void) => this.timers.push(setTimeout(() => { if (!this.closed) fn(); }, ms));
    if (behavior === "refuse") at(0, () => this.onerror?.(new Event("error")));
    if (behavior === "open_break") {
      at(0, () => this.onopen?.(new Event("open")));
      at(1_000, () => this.onerror?.(new Event("error")));
    }
    if (behavior === "deliver") {
      at(0, () => this.onopen?.(new Event("open")));
      this.timers.push(setInterval(() => { if (!this.closed) this.emit(); }, 10_000) as unknown as ReturnType<typeof setTimeout>);
    }
    if (behavior === "deliver_break") {
      at(0, () => this.onopen?.(new Event("open")));
      at(500, () => this.emit());
      at(1_000, () => this.onerror?.(new Event("error")));
    }
  }

  addEventListener(type: string, fn: (e: MessageEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(): void {}

  emit(type = STAND_IN_EventSource.eventType, data = STAND_IN_EventSource.eventData): void {
    const e = new MessageEvent(type, { data });
    if (type === "message") this.onmessage?.(e);
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }

  close(): void {
    this.closed = true;
    for (const t of this.timers) { clearTimeout(t); clearInterval(t as unknown as ReturnType<typeof setInterval>); }
  }
}
