import { describe, expect, it } from "vitest";
import { buildCron, cronToText, parseCron } from "@/lib/cron-text";

describe("restricted interval schedules", () => {
  it.each(["*/15 * * * 1-5", "*/15 * 1 * *", "*/15 * 1 * 1", "*/15 * * 6 *", "*/15 * * * 0,6"])("keeps %s unchanged in the routine editor", (cron) => {
    const parsed = parseCron(cron);
    expect(parsed.frequency).toBe("custom");
    expect(buildCron(parsed)).toBe(cron);
    expect(cronToText(cron)).toBe(cron);
  });

  it("still opens an unrestricted interval in the friendly editor", () => {
    expect(parseCron("*/15 * * * *")).toMatchObject({ frequency: "minutes", minutes: 15 });
  });
});
