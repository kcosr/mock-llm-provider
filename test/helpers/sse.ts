/**
 * Parse an SSE text payload into event objects.
 *
 * Each event block is `event: <name>\ndata: <json>\n\n`. Multiple data lines
 * are joined with newlines per the SSE spec.
 */
export interface SseEvent {
  event: string;
  data: unknown;
  raw: string;
}

export function parseSseEvents(body: string): SseEvent[] {
  const blocks = body.split(/\n\n+/).map((b) => b.replace(/\r/g, ""));
  const events: SseEvent[] = [];
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let eventName: string | null = null;
    const dataLines: string[] = [];
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
    if (!eventName) continue;
    const dataText = dataLines.join("\n");
    let data: unknown = dataText;
    try {
      data = JSON.parse(dataText);
    } catch {
      // leave as text
    }
    events.push({ event: eventName, data, raw: block });
  }
  return events;
}

export function eventNames(events: SseEvent[]): string[] {
  return events.map((e) => e.event);
}

export function findEvent(events: SseEvent[], name: string): SseEvent | undefined {
  return events.find((e) => e.event === name);
}

export function findEvents(events: SseEvent[], name: string): SseEvent[] {
  return events.filter((e) => e.event === name);
}

/** Find an event by name or throw — used in tests to avoid non-null asserts. */
export function requireEvent(events: SseEvent[], name: string): SseEvent {
  const found = events.find((e) => e.event === name);
  if (!found) {
    throw new Error(
      `expected SSE event "${name}", got: ${events.map((e) => e.event).join(", ") || "(none)"}`,
    );
  }
  return found;
}
