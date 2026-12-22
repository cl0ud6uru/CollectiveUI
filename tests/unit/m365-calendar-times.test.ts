import { expect, it, vi } from "vitest";
import type { AgentCtx } from "@/lib/agent/types";
import { m365Tools } from "@/lib/agent/tools/m365";

const h = vi.hoisted(() => ({ graph: vi.fn() }));
vi.mock("@/lib/auth/entra", () => ({ graphFetch: h.graph }));

const time = (dateTime: string, timeZone = "UTC") => ({ dateTime: `${dateTime}.0000000`, timeZone });

it("labels calendar times with their zone and keeps all-day events as dates", async () => {
  h.graph.mockResolvedValue({ value: [
    { subject: "Meeting", isAllDay: false, start: time("2026-10-01T14:00:00"), end: time("2026-10-01T15:00:00") },
    { subject: "Holiday", isAllDay: true, start: time("2026-10-02T00:00:00"), end: time("2026-10-03T00:00:00") },
    { subject: "Zoned", isAllDay: false, start: time("2026-10-01T10:00:00", "Eastern Standard Time"), end: time("2026-10-01T11:00:00", "Eastern Standard Time") },
  ] });
  const calendar = m365Tools({ principal: { user: { id: "owner" } } } as AgentCtx).find((t) => t.name === "m365_calendar")!;
  const result = await calendar.tool.execute!({ start: "2026-10-01", end: "2026-10-03" }, { toolCallId: "call", messages: [], context: undefined });
  expect(h.graph.mock.calls[0][1]).toContain("isAllDay");
  expect(result).toMatchObject({ events: [
    { subject: "Meeting", start: "2026-10-01T14:00:00Z", end: "2026-10-01T15:00:00Z" },
    { subject: "Holiday", allDay: true, start: "2026-10-02", end: "2026-10-03" },
    { subject: "Zoned", start: "2026-10-01T10:00:00 (Eastern Standard Time)", end: "2026-10-01T11:00:00 (Eastern Standard Time)" },
  ] });
});
