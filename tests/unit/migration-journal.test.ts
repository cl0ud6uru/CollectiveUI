import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";

it("keeps a SQL migration and a linked Drizzle snapshot for every journal entry", () => {
  const folder = "src/db/migrations";
  const { entries }: { entries: { idx: number; tag: string }[] } =
    JSON.parse(readFileSync(`${folder}/meta/_journal.json`, "utf8"));
  expect(readdirSync(folder).filter(name => name.endsWith(".sql")).sort())
    .toEqual(entries.map(entry => `${entry.tag}.sql`));

  let previousId = "00000000-0000-0000-0000-000000000000";
  for (const { idx, tag } of entries) {
    const snapshot = JSON.parse(readFileSync(`${folder}/meta/${String(idx).padStart(4, "0")}_snapshot.json`, "utf8"));
    expect(snapshot.prevId, tag).toBe(previousId);
    previousId = snapshot.id;
  }
});
