import { createCipheriv, randomBytes } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Integration: needs DATABASE_URL pointing at a migrated database. Skipped otherwise.
const run = process.env.DATABASE_URL ? describe : describe.skip;

const KEY = randomBytes(32).toString("base64");
function legacyEncrypt(plain: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", Buffer.from(KEY, "base64"), iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}

run("rewrapAllSecrets (integration)", () => {
  const ids = { user: `it-u-${Date.now()}`, app: "", mcp: "", bot: "", routine: "" };

  beforeAll(() => {
    vi.stubEnv("ENCRYPTION_KEY", KEY);
    vi.stubEnv("ENCRYPTION_KEYS", "");
    vi.stubEnv("ENCRYPTION_PRIMARY_KID", "");
  });

  afterAll(async () => {
    const { db, pool } = await import("@/db");
    const { aiApps, mcpServers, users } = await import("@/db/schema");
    if (ids.app) await db.delete(aiApps).where(eq(aiApps.id, ids.app));
    if (ids.mcp) await db.delete(mcpServers).where(eq(mcpServers.id, ids.mcp));
    await db.delete(users).where(inArray(users.id, [ids.user, `${ids.user}-factor`, `${ids.user}-enrolling`])); // cascades to bots and routines
    await pool.end();
    vi.unstubAllEnvs();
  });

  it("re-encrypts legacy values and plaintext webhook secrets, and is idempotent", async () => {
    const { db } = await import("@/db");
    const { aiApps, bots, mcpServers, routines, users } = await import("@/db/schema");
    const { AAD, decrypt } = await import("@/lib/crypto");
    const { openWebhookSecret } = await import("@/lib/routines");
    const { rewrapAllSecrets } = await import("@/lib/secrets-rewrap");
    const { appSecretAad } = await import("@/lib/llm/secrets");

    await db.insert(users).values({ id: ids.user, upn: `${ids.user}@corp.local`, name: "IT", authSource: "ldap" });
    [{ id: ids.app }] = await db
      .insert(aiApps)
      .values({ name: "it-app", baseUrl: "http://x/v1", model: "m", apiKeyEnc: legacyEncrypt("sk-legacy") })
      .returning({ id: aiApps.id });
    [{ id: ids.mcp }] = await db
      .insert(mcpServers)
      .values({ name: "it-mcp", url: "http://x/mcp", headersEnc: legacyEncrypt('{"Authorization":"Bearer t"}') })
      .returning({ id: mcpServers.id });
    [{ id: ids.bot }] = await db.insert(bots).values({ ownerId: ids.user, name: "it-bot" }).returning({ id: bots.id });
    [{ id: ids.routine }] = await db
      .insert(routines)
      .values({ ownerId: ids.user, botId: ids.bot, name: "hook", prompt: "p", triggerType: "webhook", webhookSecret: "plaintextsecret123" })
      .returning({ id: routines.id });

    expect(await rewrapAllSecrets()).toBeGreaterThanOrEqual(3);

    const [app] = await db.select().from(aiApps).where(eq(aiApps.id, ids.app));
    expect(app.apiKeyEnc!.startsWith("v2.k0.")).toBe(true);
    // App credentials are now bound to their row.
    expect(decrypt(app.apiKeyEnc!, appSecretAad(ids.app))).toBe("sk-legacy");

    const [mcp] = await db.select().from(mcpServers).where(eq(mcpServers.id, ids.mcp));
    expect(JSON.parse(decrypt(mcp.headersEnc!, AAD.mcpHeaders))).toEqual({ Authorization: "Bearer t" });

    const [routine] = await db.select().from(routines).where(eq(routines.id, ids.routine));
    expect(routine.webhookSecret!.startsWith("v2.")).toBe(true);
    expect(openWebhookSecret(routine.webhookSecret)).toBe("plaintextsecret123");

    // Second pass: nothing of ours left to change.
    await rewrapAllSecrets();
    const [again] = await db.select().from(aiApps).where(eq(aiApps.id, ids.app));
    expect(again.apiKeyEnc).toBe(app.apiKeyEnc);
  });

  it("preserves an enrolled authenticator and pending enrollment after retiring the old worker key", async () => {
    const { db } = await import("@/db");
    const { authFlows, localSecurity, users } = await import("@/db/schema");
    const { createTotp, openTotp, checkTotp } = await import("@/lib/auth/factors");
    const { generate } = await import("otplib");
    const { rewrapAllSecrets } = await import("@/lib/secrets-rewrap");
    const userId = `${ids.user}-factor`, enrollingId = `${ids.user}-enrolling`;
    vi.stubEnv("ENCRYPTION_KEYS", `previous:${randomBytes(32).toString("base64")}`);
    vi.stubEnv("ENCRYPTION_PRIMARY_KID", "previous");
    const active = createTotp(userId, "enrolled"), pending = createTotp(enrollingId, "enrolling");
    await db.insert(users).values([userId, enrollingId].map(id => ({
      id, upn: id, name: "MFA fixture", identityRealm: "local" as const, authSource: "local" as const,
    })));
    await db.insert(localSecurity).values({ userId, userHandle: userId, totpLastStep: 1, totpSecretEnc: active.totpEnc });
    await db.insert(authFlows).values({ hash: enrollingId, bindingHash: "fixture-browser", purpose: "totp-enroll", userId: enrollingId,
      sessionVersion: 0, data: { totpEnc: pending.totpEnc }, expiresAt: new Date(Date.now() + 60_000) });

    vi.stubEnv("ENCRYPTION_PRIMARY_KID", "k0");
    expect(await rewrapAllSecrets()).toBeGreaterThanOrEqual(2);
    vi.stubEnv("ENCRYPTION_KEYS", "");
    const [enrolled] = await db.select().from(localSecurity).where(eq(localSecurity.userId, userId));
    const [flow] = await db.select().from(authFlows).where(eq(authFlows.hash, enrollingId));
    expect(enrolled.totpLastStep).toBe(1);
    expect(openTotp(flow.data.totpEnc, enrollingId)).toBe(pending.secret);
    const code = await generate({ secret: active.secret });
    expect(await checkTotp(enrolled.totpSecretEnc!, userId, code, enrolled.totpLastStep!)).toBeGreaterThan(1);
  });

  it("allows native grant admission to commit its actor foreign key while rotation waits on the connection", async ({ onTestFinished }) => {
    const { Client } = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const { db, schema } = await import("@/db");
    const { encrypt } = await import("@/lib/crypto");
    const { officialPlanMetadata, officialPlanTokenAad, OFFICIAL_PLAN_REQUIRED_SCOPES, rewrapOfficialPlanSecrets } =
      await import("@/lib/hermes-team/official-plan");
    const id = `${ids.user}-official`;
    const account = { id, userId: id, clientId: "fixture-client", hostId: "fixture-host", subject: id };
    const expiresAt = new Date(Date.now() + 60_000);
    vi.stubEnv("ENCRYPTION_KEYS", `previous:${randomBytes(32).toString("base64")}`);
    vi.stubEnv("ENCRYPTION_PRIMARY_KID", "previous");
    await db.transaction(async tx => {
      await tx.insert(schema.users).values({ id, upn: id, name: "Fixture owner", authSource: "ldap" });
      await tx.insert(schema.officialPlanConnections).values({ ...account, scopes: [...OFFICIAL_PLAN_REQUIRED_SCOPES],
        tokenBundleEnc: encrypt("synthetic-bundle", officialPlanTokenAad(account)), expiresAt, catalog: ["fixture-model"],
        catalogRevision: 1, catalogExpiresAt: expiresAt, verifiedAt: new Date() });
      await tx.insert(schema.bots).values({ id, ownerId: id, name: "Fixture team" });
      await tx.insert(schema.hermesTeamDefinitions).values({ botId: id, updatedBy: id, modelPolicy: { mode: "personal_required" } });
      await tx.insert(schema.hermesTeamProfiles).values({ id, botId: id, userId: id, mode: "member", ownerKey: id, requestId: id });
      await tx.insert(schema.conversations).values({ id, userId: id });
      await tx.insert(schema.agentRuns).values({ id, botId: id, userId: id, conversationId: id, messageId: id });
    });
    onTestFinished(async () => {
      await db.delete(schema.hermesTeamCandidateContexts).where(eq(schema.hermesTeamCandidateContexts.id, id));
      await db.delete(schema.hermesTeamProfiles).where(eq(schema.hermesTeamProfiles.id, id));
      await db.delete(schema.hermesTeamDefinitions).where(eq(schema.hermesTeamDefinitions.botId, id));
      await db.delete(schema.users).where(eq(schema.users.id, id));
    });
    vi.stubEnv("ENCRYPTION_PRIMARY_KID", "k0");
    const admission = new Client({ connectionString: process.env.DATABASE_URL });
    await admission.connect();
    let rotation: Promise<unknown> | undefined;
    try {
      await drizzle(admission, { schema }).transaction(async tx => {
        const current = await officialPlanMetadata(id, "fixture-model", tx);
        expect(current?.id).toBe(id);
        rotation = Promise.allSettled([rewrapOfficialPlanSecrets()]);
        // The worker must already hold its owner lock and be waiting for this
        // transaction's connection lock before the insert checks its actor FK.
        await vi.waitFor(async () => {
          await tx.execute(sql`select pg_stat_clear_snapshot()`);
          const waiting = await tx.execute(sql`select pid from pg_stat_activity where datname = current_database()
            and pg_backend_pid() = any(pg_blocking_pids(pid)) and query like '%official_plan_connections%for update%'`);
          expect(waiting.rowCount).toBe(1);
        }, { timeout: 5000 });
        await tx.execute(sql`insert into hermes_team_candidate_contexts
          (id, run_id, bot_id, profile_id, actor_id, session_version, definition_version, mode, model_route,
           personal_connection_id, personal_binding_hash, binding_hash, model_tokens, tool_token_hash, expires_at)
          values (${id}, ${id}, ${id}, ${id}, ${id}, 0, 1, 'member', '{}', ${id}, ${current!.bindingHash},
            repeat('a',64), '{}', repeat('b',64), ${expiresAt})`);
      });
      expect(await rotation).toMatchObject([{ status: "fulfilled", value: { deferred: { official_plan_connections: 1 } } }]);
    } finally {
      await admission.end();
      await rotation;
    }
  }, 15000);
});
