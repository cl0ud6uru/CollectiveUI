import { sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { db } from "@/db";
import { chatgptCompanionAttempts, hermesTeamLearningHandoffs, mcpAppActions, mcpAppInstances } from "@/db/schema";
import { AAD, keyring, rewrap } from "@/lib/crypto";

type WorkflowRow = { id: string; owner: string; ciphertext: string };

async function rewrapPayloads(table: PgTable, id: PgColumn, column: PgColumn, live: SQL,
  aad: (row: WorkflowRow) => string, owner?: PgColumn) {
  let changed = 0;
  let lastId: string | undefined;
  const primaryPrefix = `v2.${keyring().primary}.`;
  // Widget payloads can approach 2 MB each. Read a bounded page and let concurrent writers win.
  for (;;) {
    const page = await db.execute<WorkflowRow>(sql`
      select ${id} as id, ${owner ?? sql`''::text`} as owner, ${column} as ciphertext
      from ${table} where ${live} and not starts_with(${column}, ${primaryPrefix})
      ${lastId === undefined ? sql`` : sql`and ${id} > ${lastId}`}
      order by ${id} limit 8`);
    if (!page.rows.length) return changed;
    for (const row of page.rows) {
      if (!row.ciphertext.startsWith("v2.")) throw new Error("Workflow payload requires row-bound encryption.");
      const next = rewrap(row.ciphertext, aad(row));
      if (!next) continue;
      const result = await db.execute(sql`update ${table} set ${sql.identifier(column.name)} = ${next}
        where ${id} = ${row.id} and ${column} = ${row.ciphertext} returning ${id}`);
      changed += result.rows.length;
    }
    lastId = page.rows[page.rows.length - 1].id;
  }
}

export async function rewrapWorkflowPayloads() {
  const instances = mcpAppInstances, actions = mcpAppActions, attempts = chatgptCompanionAttempts;
  const visible = sql`${instances.expiresAt} > now()`;
  let changed = await rewrapPayloads(instances, instances.id, instances.payloadEnc, visible, row => AAD.mcpAppPayload(row.id));
  changed += await rewrapPayloads(actions, actions.id, actions.resultEnc,
    sql`exists (select 1 from ${instances} where ${instances.id} = ${actions.instanceId} and ${visible})`,
    row => AAD.mcpAppResult(row.id));
  changed += await rewrapPayloads(attempts, attempts.id, attempts.payloadEnc, sql`${attempts.recoveryUntil} > now()`,
    row => AAD.companionPayload(row.id, row.owner), attempts.userId);

  // The database seals learning snapshots at capture. The existing key must survive their usable lifetime.
  const handoffs = hermesTeamLearningHandoffs;
  const [live] = await db.select({ count: sql<number>`count(*)::int` }).from(handoffs)
    .where(sql`${handoffs.state} in ('pending', 'queued', 'running') and ${handoffs.expiresAt} > now()
      and not starts_with(${handoffs.payloadEnc}, ${`v2.${keyring().primary}.`})`);
  return { changed, deferred: { hermes_team_learning_handoffs: live.count } };
}
