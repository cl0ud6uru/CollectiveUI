import { and, eq, gt, lt, sql } from "drizzle-orm";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON } from "@collective/webauthn-server";
import { decodeClientDataJSON } from "@collective/webauthn-server/helpers";
import { db, type DbOrTx, type Tx } from "@/db";
import { auditLog, authFlows, localCredentials, localPasskeys, localRecoveryCodes, localSecurity, users } from "@/db/schema";
import { randomToken, sha256Hex } from "@/lib/crypto";
import { authenticateLocalPassword, lockAccounts } from "./local";
import { localEnabled, ldapEnabled } from "./config";
import { authenticateLdapPassword } from "./ldap-account";
import { readLdapIdentity, authenticateLdapAtBinding, type LdapUser } from "./ldap";
import { syncUserOnSignIn } from "./groups";
import { allowFactorAttempt, allowPasswordAttempt } from "./throttle";
import { hasLocalFactors } from "./factor-state";
import { hashPassword, validateNewPassword, verifyPassword } from "./password";
import { checkTotp, createRecoveryCodes, createTotp, recoveryHash, rewrapTotp, securityConfig, SecurityError } from "./factors";
import { teamBotsEnabled } from "@/lib/hermes-team/policy";

export type SecurityActor = { id: string; sessionVersion: number; sessionId: string };
export type SecurityOperation = "add-passkey" | "add-totp" | "remove-passkey" | "remove-totp" | "recovery" | "disable" | "password";
const operations: SecurityOperation[] = ["add-passkey", "add-totp", "remove-passkey", "remove-totp", "recovery", "disable", "password"];
function crossOriginResponse(data: string) {
  const client = decodeClientDataJSON(data);
  return client.crossOrigin === true || client.topOrigin !== undefined;
}
function fail(): never { throw new SecurityError(); }
function operation(value: string): asserts value is SecurityOperation { if (!operations.includes(value as SecurityOperation)) fail(); }
const digestBinding = (value: string) => { if (value.length < 20 || value.length > 200) fail(); return sha256Hex(`binding|${value}`); };
export type FactorProvider = "local" | "ldap";
const enabled = (provider: FactorProvider) => provider === "ldap" ? ldapEnabled() : localEnabled();
const providerOf = (flow: Flow): FactorProvider => flow.data.provider === "ldap" ? "ldap" : "local";
const accountProvider = (user: { identityRealm: string }): FactorProvider => user.identityRealm === "local" ? "local" : "ldap";
function ldapOperation(user: { identityRealm: string }, op: string) {
  if (user.identityRealm !== "local" && ["password", "add-totp", "remove-totp"].includes(op)) fail();
}
type Account = { id: string; sessionVersion: number };
type Flow = typeof authFlows.$inferSelect;

async function issue(q: DbOrTx, purpose: string, binding: string, account?: Account, data: Record<string, string> = {}, seconds = 300) {
  if (seconds <= 0) fail();
  const token = randomToken();
  await q.delete(authFlows).where(lt(authFlows.expiresAt, new Date()));
  await q.insert(authFlows).values({ hash: sha256Hex(token), purpose, bindingHash: digestBinding(binding),
    userId: account?.id, sessionVersion: account?.sessionVersion, data, expiresAt: new Date(Date.now() + seconds * 1000) });
  return token;
}
/** Commit consumption BEFORE verification. A failed verifier/transaction cannot resurrect a proof. */
async function take(token: string, purpose: string, binding: string): Promise<Flow> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) fail();
  const [flow] = await db.delete(authFlows).where(and(eq(authFlows.hash, sha256Hex(token)), eq(authFlows.purpose, purpose),
    eq(authFlows.bindingHash, digestBinding(binding)), gt(authFlows.expiresAt, new Date()))).returning();
  if (!flow) fail();
  return flow;
}
type PreparedAccount = {
  identityRealm: string; upn: string; authSource: string;
  ldapDn: string | null; ldapIdentity: string | null; directory?: LdapUser;
};
/** Directory I/O precedes every account transaction. The saved binding is only a snapshot until locked compare. */
async function prepareAccount(expected: Account, verified?: LdapUser): Promise<PreparedAccount> {
  const [user] = await db.select().from(users).where(eq(users.id, expected.id));
  if (!user || user.disabled || user.sessionVersion !== expected.sessionVersion) fail();
  const base = { identityRealm: user.identityRealm, upn: user.upn, authSource: user.authSource, ldapDn: null, ldapIdentity: null };
  if (user.identityRealm === "local") return base;
  if (!ldapEnabled()) fail();
  const [p] = await db.select().from(localSecurity).where(eq(localSecurity.userId, expected.id));
  if (verified && p?.ldapIdentity && verified.identity !== p.ldapIdentity) fail();
  let directory = verified;
  if (p?.ldapDn && p.ldapIdentity) {
    directory ??= await readLdapIdentity(p.ldapDn, p.ldapIdentity, undefined, user.upn) ?? undefined;
    if (!directory || directory.identity !== p.ldapIdentity || directory.upn !== user.upn) fail();
  } else if (user.authSource !== "ldap") fail();
  return { ...base, ldapDn: p?.ldapDn ?? null, ldapIdentity: p?.ldapIdentity ?? null, directory };
}
async function account(tx: Tx, expected: Account, permanent: boolean, prepared: PreparedAccount) {
  const [row] = await tx.select({ user: users, credential: localCredentials }).from(users)
    .leftJoin(localCredentials, eq(localCredentials.userId, users.id)).where(eq(users.id, expected.id));
  if (!row || row.user.disabled || row.user.sessionVersion !== expected.sessionVersion ||
    row.user.identityRealm !== prepared.identityRealm || row.user.upn !== prepared.upn || row.user.authSource !== prepared.authSource) fail();
  if (row.user.identityRealm === "local") {
    if (!localEnabled() || !row.credential || (row.credential.temporaryExpiresAt && row.credential.temporaryExpiresAt <= new Date()) ||
      (permanent && row.credential.mustChangePassword)) fail();
    return { user: row.user, credential: row.credential };
  }
  if (!ldapEnabled()) fail();
  const [p] = await tx.select().from(localSecurity).where(eq(localSecurity.userId, expected.id));
  // A disable, account rename/realm/provider switch or concurrent binding change cannot bless stale LDAP evidence.
  if ((p?.ldapDn ?? null) !== prepared.ldapDn || (p?.ldapIdentity ?? null) !== prepared.ldapIdentity) fail();
  if (p?.ldapDn && p.ldapIdentity) {
    const identity = prepared.directory;
    if (!identity || identity.identity !== p.ldapIdentity || identity.upn !== row.user.upn) fail();
    if (identity.dn !== p.ldapDn) await tx.update(localSecurity).set({ ldapDn: identity.dn }).where(eq(localSecurity.userId, expected.id));
    const synced = await syncUserOnSignIn({ ...identity, source: "ldap", groups: identity.groups.map(g => ({ externalId: g.dn, displayName: g.name })) }, tx);
    if (synced.id !== row.user.id || synced.disabled) fail();
  } else if (row.user.authSource !== "ldap" || await hasLocalFactors(expected.id, tx)) fail();
  return { user: row.user, credential: null };
}
function flowAccount(flow: Flow): Account { if (!flow.userId || flow.sessionVersion === null) fail(); return { id: flow.userId, sessionVersion: flow.sessionVersion }; }
async function locked<T>(expected: Account, fn: (tx: Tx, row: Awaited<ReturnType<typeof account>>) => Promise<T>, permanent = false, verified?: LdapUser) {
  const prepared = await prepareAccount(expected, verified);
  const result = await db.transaction(async tx => {
    await lockAccounts(tx);
    if (teamBotsEnabled()) {
      const { lockTeamAccessBots } = await import('@/lib/hermes-team/revocation');
      await lockTeamAccessBots(tx);
    }
    return fn(tx, await account(tx, expected, permanent, prepared));
  });
  if (teamBotsEnabled()) {
    const { reconcileTeamActorAccess } = await import('@/lib/hermes-team/revocation');
    await reconcileTeamActorAccess(expected.id);
  }
  return result;
}
async function profile(tx: Tx, id: string) {
  await tx.insert(localSecurity).values({ userId: id, userHandle: randomToken() }).onConflictDoNothing();
  return (await tx.select().from(localSecurity).where(eq(localSecurity.userId, id)))[0];
}
async function audit(tx: Tx, userId: string, action: string) { await tx.insert(auditLog).values({ actorId: userId, action: `security.${action}`, target: userId }); }
async function changed(tx: Tx, userId: string, action: string) {
  await tx.update(users).set({ sessionVersion: sql`${users.sessionVersion} + 1`, authChangedAt: sql`clock_timestamp()` }).where(eq(users.id, userId));
  await tx.delete(authFlows).where(eq(authFlows.userId, userId));
  await audit(tx, userId, action);
  if (teamBotsEnabled()) {
    const { lockTeamAccessBots, queueTeamPrincipalAccessReconciliation } = await import('@/lib/hermes-team/revocation');
    await queueTeamPrincipalAccessReconciliation(tx, await lockTeamAccessBots(tx), userId, userId, true);
  }
}
async function recoveryCodes(tx: Tx, id: string) {
  const codes = createRecoveryCodes();
  await tx.delete(localRecoveryCodes).where(eq(localRecoveryCodes.userId, id));
  await tx.insert(localRecoveryCodes).values(codes.map(code => ({ userId: id, hash: recoveryHash(id, code) })));
  return codes;
}
async function replenishFinalRecoveryCode(tx: Tx, userId: string, recovery: boolean) {
  if (!recovery || (await tx.select({ hash: localRecoveryCodes.hash }).from(localRecoveryCodes).where(eq(localRecoveryCodes.userId, userId)).limit(1)).length) return undefined;
  const codes = await recoveryCodes(tx, userId);
  await changed(tx, userId, "final_recovery_rotated");
  return codes;
}
async function verifyCode(tx: Tx, id: string, code: string, recovery: boolean) {
  if (recovery) {
    if (!/^[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{8}){4}$/.test(code.trim())) fail();
    const rows = await tx.delete(localRecoveryCodes).where(and(eq(localRecoveryCodes.userId, id), eq(localRecoveryCodes.hash, recoveryHash(id, code)))).returning({ hash: localRecoveryCodes.hash });
    if (!rows.length) fail();
    await audit(tx, id, "recovery_used");
  } else {
    const [p] = await tx.select().from(localSecurity).where(eq(localSecurity.userId, id));
    if (!p?.totpSecretEnc) fail();
    const step = await checkTotp(p.totpSecretEnc, id, code, p.totpLastStep ?? undefined);
    await tx.update(localSecurity).set({ totpLastStep: step }).where(eq(localSecurity.userId, id));
  }
}

export async function beginPasswordLogin(username: string, password: string, headers: Headers, binding: string, provider: FactorProvider = "local") {
  const verified = provider === "ldap" ? await authenticateLdapPassword(username, password, headers) : null;
  const user = provider === "ldap" ? verified?.user : await authenticateLocalPassword(username, password, headers);
  if (!user) fail();
  return locked(user, async (tx, { credential }) => {
    if (verified?.identity.identity && !await hasLocalFactors(user.id, tx)) {
      await profile(tx, user.id);
      await tx.update(localSecurity).set({ ldapDn: verified.identity.dn, ldapIdentity: verified.identity.identity }).where(eq(localSecurity.userId, user.id));
    }
    if (!await hasLocalFactors(user.id, tx)) return { mustChangePassword: credential?.mustChangePassword ?? false, ticket: await issue(tx, "login-ticket", binding, user, { provider }, 60) };
    return { flow: await issue(tx, "password-factor", binding, user, { provider }) };
  }, false, verified?.identity);
}
export async function finishPasswordLogin(token: string, code: string, recovery: boolean, binding: string, provider: FactorProvider = "local") {
  const flow = await take(token, "password-factor", binding), expected = flowAccount(flow);
  if (providerOf(flow) !== provider || !enabled(provider) || !await allowFactorAttempt(expected.id)) fail();
  return locked(expected, async (tx, { credential, user }) => {
    if (accountProvider(user) !== provider) fail();
    if (!await hasLocalFactors(expected.id, tx)) fail();
    await verifyCode(tx, expected.id, code, recovery);
    await audit(tx, expected.id, "password_factor_login");
    const codes = await replenishFinalRecoveryCode(tx, expected.id, recovery);
    const current = { id: expected.id, sessionVersion: expected.sessionVersion + (codes ? 1 : 0) };
    return { codes, recoveryRotated: !!codes, mustChangePassword: credential?.mustChangePassword ?? false, ticket: await issue(tx, "login-ticket", binding, current, { provider }, 60) };
  });
}
export async function consumeLoginTicket(token: string, binding: string, provider: FactorProvider = "local") {
  const flow = await take(token, "login-ticket", binding);
  if (providerOf(flow) !== provider || !enabled(provider)) fail();
  return locked(flowAccount(flow), async (tx, { user }) => {
    if (accountProvider(user) !== provider) fail();
    await tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id));
    return { id: user.id, name: user.name, email: user.email, sessionVersion: user.sessionVersion };
  });
}
export async function beginPasskey(binding: string, actor?: SecurityActor, op?: string, provider: FactorProvider = "local") {
  const config = securityConfig();
  if (!actor && !enabled(provider)) fail();
  const options = await generateAuthenticationOptions({ rpID: config.rpID, userVerification: "required" });
  const data = { challenge: options.challenge, origin: config.origin, rpID: config.rpID, op: op ?? "", provider };
  if (actor) {
    operation(op ?? "");
    // Destructive method removal must prove the remaining password path is usable.
    if (op === "disable" || op === "remove-passkey") fail();
    return locked(actor, async (tx, { user }) => {
      ldapOperation(user, op!);
      return { options, flow: await issue(tx, "passkey-reauth", actor.sessionId, actor, { ...data, provider: accountProvider(user) }) };
    }, op !== "password");
  }
  return { options, flow: await issue(db, "passkey-login", binding, undefined, data) };
}
async function assertion(tx: Tx, response: AuthenticationResponseJSON, flow: Flow, id: string) {
  const config = securityConfig();
  if (flow.data.origin !== config.origin || flow.data.rpID !== config.rpID) fail();
  const [p] = await tx.select().from(localSecurity).where(eq(localSecurity.userId, id));
  const [key] = await tx.select().from(localPasskeys).where(and(eq(localPasskeys.id, response.id), eq(localPasskeys.userId, id)));
  if (!p || !key || response.response.userHandle !== p.userHandle) fail();
  if (crossOriginResponse(response.response.clientDataJSON)) fail();
  const result = await verifyAuthenticationResponse({ response, expectedChallenge: flow.data.challenge, expectedOrigin: config.origin, expectedRPID: config.rpID,
    requireUserVerification: true, credential: { id: key.id, publicKey: new Uint8Array(Buffer.from(key.publicKey, "base64url")), counter: key.counter, transports: key.transports } });
  if (!result.verified || result.authenticationInfo.credentialDeviceType !== key.deviceType) fail();
  await tx.update(localPasskeys).set({ counter: result.authenticationInfo.newCounter, backedUp: result.authenticationInfo.credentialBackedUp, lastUsedAt: new Date() }).where(eq(localPasskeys.id, key.id));
}
export async function finishPasskey(token: string, response: AuthenticationResponseJSON, binding: string, actor?: SecurityActor, provider: FactorProvider = "local") {
  const flow = await take(token, actor ? "passkey-reauth" : "passkey-login", actor?.sessionId ?? binding);
  if (!actor && (providerOf(flow) !== provider || !enabled(provider))) fail();
  if (!response || typeof response.id !== "string" || response.id.length > 2048) fail();
  const [key] = await db.select({ userId: localPasskeys.userId }).from(localPasskeys).where(eq(localPasskeys.id, response.id));
  if (!key || !await allowFactorAttempt(key.userId)) fail();
  if (actor && (key.userId !== actor.id || flow.userId !== actor.id || flow.sessionVersion !== actor.sessionVersion)) fail();
  // For discoverable login, snapshot version before verification; under lock all checks are repeated.
  const [user] = await db.select({ id: users.id, sessionVersion: users.sessionVersion }).from(users).where(eq(users.id, key.userId));
  if (!user) fail();
  return locked(actor ?? user, async (tx, { credential, user: currentUser }) => {
    // Anonymous discovery cannot bind an account version until the credential is known.
    // Database-clock timestamps invalidate even an already signed, unsubmitted old assertion.
    if (accountProvider(currentUser) !== providerOf(flow)) fail();
    if (currentUser.identityRealm !== "local") {
      const [p] = await tx.select().from(localSecurity).where(eq(localSecurity.userId, key.userId));
      if (!p?.ldapIdentity || !p.ldapDn) fail();
    }
    if (actor) ldapOperation(currentUser, flow.data.op);
    if (currentUser.authChangedAt && flow.createdAt <= currentUser.authChangedAt) fail();
    await assertion(tx, response, flow, key.userId);
    await audit(tx, key.userId, actor ? "reauth_passkey" : "passkey_login");
    if (actor) return { proof: await issue(tx, `reauth:${flow.data.op}`, actor.sessionId, actor) };
    return { mustChangePassword: credential?.mustChangePassword ?? false, ticket: await issue(tx, "login-ticket", binding, user, { provider }, 60) };
  }, !!actor && flow.data.op !== "password");
}
export async function reauthenticatePassword(actor: SecurityActor, op: string, password: string, code: string, recovery: boolean, headers: Headers) {
  operation(op);
  if (!await allowPasswordAttempt("security-reauth", actor.id, headers) || !await allowFactorAttempt(actor.id)) fail();
  const [user] = await db.select().from(users).where(eq(users.id, actor.id));
  if (!user) fail();
  ldapOperation(user, op);
  let identity: LdapUser | undefined;
  if (user.identityRealm === "local") {
    const [credential] = await db.select().from(localCredentials).where(eq(localCredentials.userId, actor.id));
    if (!credential || !await verifyPassword(password, credential.passwordHash)) fail();
  } else {
    // Stored DN avoids ambiguity for directories whose uid filter does not accept a UPN.
    const [p] = await db.select().from(localSecurity).where(eq(localSecurity.userId, actor.id));
    const verified = p?.ldapDn && p.ldapIdentity
      ? await authenticateLdapAtBinding(p.ldapDn, p.ldapIdentity, password, undefined, user.upn)
      : (await authenticateLdapPassword(user.upn, password, headers))?.identity;
    if (!verified || verified.upn !== user.upn || !verified.identity) fail();
    identity = verified;
  }
  return locked(actor, async tx => {
    if (identity) {
      const p = await profile(tx, actor.id);
      if (p.ldapIdentity && p.ldapIdentity !== identity.identity) fail();
      await tx.update(localSecurity).set({ ldapDn: identity.dn, ldapIdentity: identity.identity }).where(eq(localSecurity.userId, actor.id));
    }
    const protectedAccount = await hasLocalFactors(actor.id, tx);
    if (protectedAccount) await verifyCode(tx, actor.id, code, recovery);
    await audit(tx, actor.id, "reauth_password");
    const codes = await replenishFinalRecoveryCode(tx, actor.id, protectedAccount && recovery);
    if (codes) return { codes, signOut: true, recoveryRotated: true };
    return { proof: await issue(tx, `reauth:${op}`, actor.sessionId, actor, { passwordVerified: "true" }) };
  }, op !== "password", identity);
}
async function takeReauth(actor: SecurityActor, op: string, token: string) {
  const flow = await take(token, `reauth:${op}`, actor.sessionId);
  if (flow.userId !== actor.id || flow.sessionVersion !== actor.sessionVersion) fail();
  return flow;
}
export async function securitySummary(actor: SecurityActor) {
  return locked(actor, async (tx, { user }) => {
    const [p] = await tx.select({ totp: localSecurity.totpSecretEnc }).from(localSecurity).where(eq(localSecurity.userId, actor.id));
    const passkeys = await tx.select({ id: localPasskeys.id, name: localPasskeys.name, createdAt: localPasskeys.createdAt, lastUsedAt: localPasskeys.lastUsedAt, deviceType: localPasskeys.deviceType, backedUp: localPasskeys.backedUp }).from(localPasskeys).where(eq(localPasskeys.userId, actor.id));
    const codes = await tx.select({ hash: localRecoveryCodes.hash }).from(localRecoveryCodes).where(eq(localRecoveryCodes.userId, actor.id));
    return { totp: !!p?.totp, passkeys, recoveryCount: codes.length, ldap: user.identityRealm !== "local" };
  });
}
export async function beginRegistration(actor: SecurityActor, proof: string, name: string) {
  const grant = await takeReauth(actor, "add-passkey", proof);
  if (!name.trim() || name.trim().length > 80) fail();
  return locked(actor, async (tx, { credential, user }) => {
    ldapOperation(user, "add-passkey");
    const p = await profile(tx, actor.id);
    if (user.identityRealm !== "local" && (!p.ldapDn || !p.ldapIdentity)) fail();
    const keys = await tx.select().from(localPasskeys).where(eq(localPasskeys.userId, actor.id));
    if (keys.length >= 10) fail();
    const config = securityConfig();
    const options = await generateRegistrationOptions({ rpID: config.rpID, rpName: config.rpName, userID: new Uint8Array(Buffer.from(p.userHandle, "base64url")),
      userName: credential?.username ?? user.upn, attestationType: "none", excludeCredentials: keys.map(k => ({ id: k.id, transports: k.transports })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" } });
    return { options, flow: await issue(tx, "register", actor.sessionId, actor, { challenge: options.challenge, origin: config.origin, rpID: config.rpID, name: name.trim() }, (grant.expiresAt.getTime() - Date.now()) / 1000) };
  }, true);
}
export async function finishRegistration(actor: SecurityActor, token: string, response: RegistrationResponseJSON) {
  const flow = await take(token, "register", actor.sessionId);
  if (flow.userId !== actor.id || flow.sessionVersion !== actor.sessionVersion || !await allowFactorAttempt(actor.id)) fail();
  return locked(actor, async tx => {
    const config = securityConfig();
    if (flow.data.origin !== config.origin || flow.data.rpID !== config.rpID) fail();
    if (crossOriginResponse(response.response.clientDataJSON)) fail();
    const result = await verifyRegistrationResponse({ response, expectedChallenge: flow.data.challenge, expectedOrigin: config.origin, expectedRPID: config.rpID, requireUserVerification: true });
    if (!result.verified || !result.registrationInfo || response.clientExtensionResults.credProps?.rk === false) fail();
    const keys = await tx.select({ id: localPasskeys.id }).from(localPasskeys).where(eq(localPasskeys.userId, actor.id));
    if (keys.length >= 10) fail();
    const wasProtected = await hasLocalFactors(actor.id, tx);
    const { credential, credentialDeviceType, credentialBackedUp } = result.registrationInfo;
    await tx.insert(localPasskeys).values({ id: credential.id, userId: actor.id, name: flow.data.name, publicKey: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter, deviceType: credentialDeviceType, backedUp: credentialBackedUp, transports: credential.transports ?? [] });
    const codes = wasProtected ? undefined : await recoveryCodes(tx, actor.id);
    await changed(tx, actor.id, "passkey_added");
    return { codes, signOut: true };
  }, true);
}
export async function beginTotp(actor: SecurityActor, proof: string) {
  const grant = await takeReauth(actor, "add-totp", proof);
  return locked(actor, async (tx, { credential, user }) => {
    ldapOperation(user, "add-totp");
    const p = await profile(tx, actor.id);
    if (p.totpSecretEnc) fail();
    if (!credential) fail();
    const totp = createTotp(actor.id, credential.username);
    return { secret: totp.secret, uri: totp.uri, flow: await issue(tx, "totp-enroll", actor.sessionId, actor, { totpEnc: totp.totpEnc }, (grant.expiresAt.getTime() - Date.now()) / 1000) };
  }, true);
}
export async function finishTotp(actor: SecurityActor, token: string, code: string) {
  const flow = await take(token, "totp-enroll", actor.sessionId);
  if (flow.userId !== actor.id || flow.sessionVersion !== actor.sessionVersion || !await allowFactorAttempt(actor.id)) fail();
  return locked(actor, async (tx, { user }) => {
    ldapOperation(user, "add-totp");
    const p = await profile(tx, actor.id);
    if (p.totpSecretEnc) fail();
    const step = await checkTotp(flow.data.totpEnc, actor.id, code);
    const wasProtected = await hasLocalFactors(actor.id, tx);
    await tx.update(localSecurity).set({ totpSecretEnc: rewrapTotp(flow.data.totpEnc, actor.id) ?? flow.data.totpEnc, totpLastStep: step }).where(eq(localSecurity.userId, actor.id));
    const codes = wasProtected ? undefined : await recoveryCodes(tx, actor.id);
    await changed(tx, actor.id, "totp_enabled");
    return { codes, signOut: true };
  }, true);
}
export async function manageSecurity(actor: SecurityActor, op: string, proof: string, value = "") {
  operation(op);
  if (["add-passkey", "add-totp"].includes(op)) fail();
  const grant = await takeReauth(actor, op, proof);
  if ((op === "disable" || op === "remove-passkey") && grant.data.passwordVerified !== "true") fail();
  let passwordHash: string | undefined;
  if (op === "password") {
    validateNewPassword(value);
    // Perform both slow hashes outside the account lock. The locked session version fences a concurrent reset.
    const [credential] = await db.select({ hash: localCredentials.passwordHash }).from(localCredentials)
      .where(eq(localCredentials.userId, actor.id));
    if (!credential || await verifyPassword(value, credential.hash)) fail();
    passwordHash = await hashPassword(value);
  }
  return locked(actor, async (tx, { user }) => {
    ldapOperation(user, op);
    const protectedAccount = await hasLocalFactors(actor.id, tx);
    let codes: string[] | undefined;
    if (op === "remove-passkey") {
      const removed = await tx.delete(localPasskeys).where(and(eq(localPasskeys.id, value), eq(localPasskeys.userId, actor.id))).returning({ id: localPasskeys.id });
      if (!removed.length || !await hasLocalFactors(actor.id, tx)) fail();
    } else if (op === "remove-totp") {
      const [p] = await tx.select().from(localSecurity).where(eq(localSecurity.userId, actor.id));
      if (!p?.totpSecretEnc) fail();
      await tx.update(localSecurity).set({ totpSecretEnc: null, totpLastStep: null }).where(eq(localSecurity.userId, actor.id));
      if (!await hasLocalFactors(actor.id, tx)) fail();
    } else if (op === "recovery") {
      if (!protectedAccount) fail();
      codes = await recoveryCodes(tx, actor.id);
    } else if (op === "disable") {
      if (!protectedAccount) fail();
      await tx.delete(localPasskeys).where(eq(localPasskeys.userId, actor.id));
      await tx.delete(localRecoveryCodes).where(eq(localRecoveryCodes.userId, actor.id));
      await tx.update(localSecurity).set({ totpSecretEnc: null, totpLastStep: null }).where(eq(localSecurity.userId, actor.id));
    } else if (op === "password" && passwordHash) {
      await tx.update(localCredentials).set({ passwordHash, mustChangePassword: false, temporaryExpiresAt: null, updatedAt: new Date() }).where(eq(localCredentials.userId, actor.id));
    }
    await changed(tx, actor.id, op.replaceAll("-", "_"));
    return { codes, signOut: true };
  }, op !== "password");
}
