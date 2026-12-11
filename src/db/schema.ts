import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { newId } from "../lib/ids";
import type { BotPetDefault, CatalogPet, PetManifest, PetPreferences } from "../lib/pets/shared";
import type {
  AppKind,
  BillingSource,
  CredentialMode,
  ModelPurpose,
  ProviderKind,
  UserCredentialProvider,
  UserCredentialStatus,
  UsageCompletionStatus,
} from "../lib/llm/kinds";
import type {
  RoutineRunTrigger,
  TriggerConfig,
  TriggerConnectionStatus,
  TriggerEventStatus,
  TriggerType,
} from "../lib/triggers/types";
import type { McpDrift, McpServerInfo, McpServerStatus, McpToolDef, McpToolPolicy, McpTrust } from "../lib/mcp/kinds";

/** pgvector column without a fixed dimension, so any embedding model can be used. */
const vector = customType<{ data: number[]; driverData: string }>({
  dataType() {
    return "vector";
  },
  toDriver(value) {
    return `[${value.join(",")}]`;
  },
  fromDriver(value) {
    return JSON.parse(value) as number[];
  },
});

const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

const id = () =>
  text("id")
    .primaryKey()
    .$defaultFn(() => newId());
const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

// ---------------------------------------------------------------------------
// Identity & access
// ---------------------------------------------------------------------------

export const users = pgTable("users", {
  id: id(),
  upn: text("upn").notNull(), // directory UPN or namespaced local username
  identityRealm: text("identity_realm").$type<"directory" | "local">().notNull().default("directory"),
  sessionVersion: integer("session_version").notNull().default(0),
  authChangedAt: timestamp("auth_changed_at", { withTimezone: true }),
  email: text("email"),
  name: text("name").notNull(),
  authSource: text("auth_source").$type<"entra" | "ldap" | "local">().notNull(),
  isAdmin: boolean("is_admin").notNull().default(false), // manual grant; group-based admin is computed
  disabled: boolean("disabled").notNull().default(false),
  prefs: jsonb("prefs").$type<UserPrefs>().notNull().default({}),
  createdAt: createdAt(),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
}, (t) => [uniqueIndex("users_realm_upn_idx").on(t.identityRealm, t.upn),
  check("users_identity_realm_check", sql`(${t.identityRealm} = 'local' and ${t.authSource} = 'local') or (${t.identityRealm} = 'directory' and ${t.authSource} in ('entra', 'ldap'))`)]);

/** Personal remote dashboard sessions; no passwords or dashboard secrets in user projections. */
export const remoteHermesConnections = pgTable('remote_hermes_connections', {
  id: id(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  baseUrl: text('base_url').notNull(),
  authMode: text('auth_mode').$type<'password' | 'sessionToken'>().notNull(),
  secretEnc: text('secret_enc').notNull(),
  version: text('version'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, t => [uniqueIndex('remote_hermes_owner_url_idx').on(t.userId, t.baseUrl),
  check('remote_hermes_auth_mode_check', sql`${t.authMode} in ('password', 'sessionToken')`)]);

export const remoteHermesSessions = pgTable('remote_hermes_sessions', {
  id: id(),
  connectionId: text('connection_id').notNull().references(() => remoteHermesConnections.id, { onDelete: 'cascade' }),
  profile: text('profile').notNull(),
  storedId: text('stored_id').notNull(),
  runtimeId: text('runtime_id'),
  title: text('title').notNull().default('New Hermes chat'),
  status: text('status').$type<'idle' | 'admitting' | 'running' | 'waiting' | 'uncertain'>().notNull().default('idle'),
  admissionAt: timestamp('admission_at', { withTimezone: true }),
  admissionRequestId: text('admission_request_id'),
  revision: integer('revision').notNull().default(0),
  queueRequestId: text('queue_request_id'),
  queueStatus: text('queue_status').$type<'admitting' | 'queued' | 'uncertain'>(),
  /** Invalidates process-local runtime/cache bindings after an owner-confirmed native recovery. */
  ownershipGeneration: bigint('ownership_generation', { mode: 'number' }).notNull().default(0),
  createdAt: createdAt(), updatedAt: updatedAt(),
}, t => [uniqueIndex('remote_hermes_session_native_idx').on(t.connectionId, t.profile, t.storedId),
  check('remote_hermes_session_status_check', sql`${t.status} in ('idle','admitting','running','waiting','uncertain')`),
  check('remote_hermes_session_ownership_generation_check', sql`${t.ownershipGeneration} >= 0`),
  check('remote_hermes_queue_check', sql`(${t.queueRequestId} is null) = (${t.queueStatus} is null) and (${t.queueStatus} is null or ${t.queueStatus} in ('admitting','queued','uncertain'))`)]);

/** Durable election state for process-local native socket hubs. Native fencing proof is recorded
 * separately and only after the opt-in native owner adapter acknowledges the exact epoch. */
export const remoteHermesHubOwners = pgTable('remote_hermes_hub_owners', {
  connectionId: text('connection_id').primaryKey().references(() => remoteHermesConnections.id, { onDelete: 'cascade' }),
  ownerInstanceId: text('owner_instance_id').notNull(),
  generation: bigint('generation', { mode: 'number' }).notNull().default(1),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }).notNull(),
  socketEpoch: bigint('socket_epoch', { mode: 'number' }).notNull().default(0),
  nativeProtocol: text('native_protocol'),
  nativeGeneration: bigint('native_generation', { mode: 'number' }),
  nativeSocketEpoch: bigint('native_socket_epoch', { mode: 'number' }),
  createdAt: createdAt(), updatedAt: updatedAt(),
}, t => [
  check('remote_hermes_hub_owner_generation_check', sql`${t.generation} > 0`),
  check('remote_hermes_hub_owner_socket_epoch_check', sql`${t.socketEpoch} >= 0`),
  check('remote_hermes_hub_native_fence_check', sql`((${t.nativeProtocol} is null and ${t.nativeGeneration} is null and ${t.nativeSocketEpoch} is null) or (${t.nativeProtocol} = 'collective.native-hub-owner.v1' and ${t.nativeGeneration} > 0 and ${t.nativeSocketEpoch} = ${t.socketEpoch})) is true`),
]);

/** Write-ahead receipts prevent an HTTP retry from submitting the same prompt twice. No prompt text is stored. */
export const remoteHermesTurns = pgTable('remote_hermes_turns', {
  id: id(),
  sessionId: text('session_id').notNull().references(() => remoteHermesSessions.id, { onDelete: 'cascade' }),
  requestId: text('request_id').notNull(),
  digest: text('digest').notNull(),
  createdAt: createdAt(),
}, t => [uniqueIndex('remote_hermes_turn_receipt_idx').on(t.sessionId, t.requestId)]);

/** Application permission only; absence is denial. Runtime data remains in broker-owned storage. */
export const dockerHermesEnrollments = pgTable("docker_hermes_enrollments", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  cleanup: text("cleanup").$type<"none" | "pending" | "stopping" | "failed" | "stopped">().notNull().default("none"),
  error: text("error"),
  changedBy: text("changed_by").references(() => users.id, { onDelete: "set null" }),
  updatedAt: updatedAt(),
}, (t) => [check("docker_hermes_cleanup_check", sql`${t.cleanup} in ('none', 'pending', 'stopping', 'failed', 'stopped')`)]);

/** Password material is deliberately separate from user records sent to UI components. */
export const localCredentials = pgTable("local_credentials", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  mustChangePassword: boolean("must_change_password").notNull().default(true),
  temporaryExpiresAt: timestamp("temporary_expires_at", { withTimezone: true }),
  updatedAt: updatedAt(),
});
/** Factor secrets and public credentials are never included in ordinary user projections. */
export const localSecurity = pgTable("local_security", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  userHandle: text("user_handle").notNull().unique(),
  totpSecretEnc: text("totp_secret_enc"),
  totpLastStep: bigint("totp_last_step", { mode: "number" }),
  ldapDn: text("ldap_dn"),
  ldapIdentity: text("ldap_identity"),
});
export const localPasskeys = pgTable("local_passkeys", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => localSecurity.userId, { onDelete: "cascade" }),
  name: text("name").notNull(),
  publicKey: text("public_key").notNull(),
  counter: bigint("counter", { mode: "number" }).notNull(),
  deviceType: text("device_type").notNull(),
  backedUp: boolean("backed_up").notNull(),
  transports: jsonb("transports").$type<NonNullable<import("@collective/webauthn-server").WebAuthnCredential["transports"]>>().notNull(),
  createdAt: createdAt(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
}, t => [index("local_passkeys_user_idx").on(t.userId),
  check("local_passkeys_counter_check", sql`${t.counter} >= 0`),
  check("local_passkeys_device_type_check", sql`${t.deviceType} in ('singleDevice', 'multiDevice')`)]);
export const localRecoveryCodes = pgTable("local_recovery_codes", {
  hash: text("hash").primaryKey(),
  userId: text("user_id").notNull().references(() => localSecurity.userId, { onDelete: "cascade" }),
}, t => [index("local_recovery_user_idx").on(t.userId)]);
export const authFlows = pgTable("auth_flows", {
  hash: text("hash").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  purpose: text("purpose").notNull(),
  bindingHash: text("binding_hash").notNull(),
  userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
  sessionVersion: integer("session_version"),
  data: jsonb("data").$type<Record<string, string>>().notNull().default({}),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, t => [index("auth_flows_expiry_idx").on(t.expiresAt), index("auth_flows_user_idx").on(t.userId)]);
export const localLoginAliases = pgTable("local_login_aliases", {
  login: text("login").primaryKey(),
  userId: text("user_id").notNull().references(() => localCredentials.userId, { onDelete: "cascade" }),
});
export const authThrottle = pgTable("auth_throttle", {
  key: text("key").primaryKey(),
  attempts: integer("attempts").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (t) => [index("auth_throttle_expiry_idx").on(t.expiresAt)]);
/**
 * Native app sign-ins (src/lib/auth/mobile.ts). Only token hashes are stored. A token is bound to the account's
 * sessionVersion at issue, so anything that revokes web sessions (password reset, new factor, disable) revokes it too.
 */
export const mobileSessions = pgTable("mobile_sessions", {
  id: id(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  deviceName: text("device_name").notNull(),
  sessionVersion: integer("session_version").notNull(),
  authProvider: text("auth_provider"),
  createdAt: createdAt(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, (t) => [index("mobile_sessions_user_idx").on(t.userId)]);

/** One-time, PKCE-bound codes handed to the app's callback URL after the person approves a sign-in in the browser. */
export const mobileAuthCodes = pgTable("mobile_auth_codes", {
  hash: text("hash").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  sessionVersion: integer("session_version").notNull(),
  authProvider: text("auth_provider"),
  codeChallenge: text("code_challenge").notNull(),
  deviceName: text("device_name").notNull(),
  createdAt: createdAt(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (t) => [index("mobile_auth_codes_expiry_idx").on(t.expiresAt)]);

export const localAuthBootstrap = pgTable("local_auth_bootstrap", {
  id: integer("id").primaryKey(),
  createdAt: createdAt(),
}, (t) => [check("local_auth_bootstrap_singleton", sql`${t.id} = 1`)]);

export type UserPrefs = {
  /** Personal bot navigation only; inaccessible/deleted IDs are ignored on reads. */
  botOrder?: string[];
  /** Server-recorded accepted direct-chat sends. Copied history and background work never write this map. */
  botLastSentAt?: Record<string, string>;
  customInstructions?: string;
  memoryEnabled?: boolean;
  learningEnabled?: boolean;
  /** Where new chats start: at most one of a model or a bot. Unset follows the organization default. */
  defaultAppId?: string;
  defaultBotId?: string;
};

export const userExternalGroups = pgTable(
  "user_external_groups",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    source: text("source").$type<"entra" | "ldap">().notNull(),
    externalId: text("external_id").notNull(), // Entra object id or LDAP DN (lower-cased)
    displayName: text("display_name"),
  },
  (t) => [primaryKey({ columns: [t.userId, t.source, t.externalId] })],
);

/** Delegated OAuth tokens (Entra) used by the Microsoft 365 connector. Encrypted at rest. */
export const userTokens = pgTable("user_tokens", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").notNull().default("entra"),
  accessTokenEnc: text("access_token_enc").notNull(),
  refreshTokenEnc: text("refresh_token_enc"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  scope: text("scope"),
  updatedAt: updatedAt(),
});

/**
 * A user's own connection to an outside AI service (today: their ChatGPT plan via "Sign in with ChatGPT").
 * Tokens live only in secret_enc (encrypted JSON bound to the row); the other columns are non-secret account facts
 * read from the sign-in claims. Refresh tokens rotate and are single-use, so refreshes happen under a row lock
 * (src/lib/llm/chatgpt/store.ts).
 */
export const userCredentials = pgTable(
  "user_credentials",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").$type<UserCredentialProvider>().notNull(),
    secretEnc: text("secret_enc").notNull(),
    /** ChatGPT account (workspace or personal) id; sent as ChatGPT-Account-ID. */
    accountId: text("account_id").notNull(),
    planType: text("plan_type"),
    email: text("email"),
    /** The provider's id for the person (chatgpt_user_id), used to stop two portal users sharing one account. */
    externalSubject: text("external_subject"),
    residency: text("residency"),
    isFedramp: boolean("is_fedramp").notNull().default(false),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastRefreshAt: timestamp("last_refresh_at", { withTimezone: true }),
    status: text("status").$type<UserCredentialStatus>().notNull().default("active"),
    statusReason: text("status_reason"),
    /** Last plan usage the provider reported (percentages and reset times, no secrets). */
    rateLimits: jsonb("rate_limits").$type<Record<string, unknown>>(),
    rateLimitsAt: timestamp("rate_limits_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("user_credentials_user_provider_idx").on(t.userId, t.provider),
    uniqueIndex("user_credentials_subject_idx")
      .on(t.provider, t.accountId, t.externalSubject)
      .where(sql`${t.externalSubject} is not null`),
    check("user_credentials_provider_check", sql`${t.provider} in ('chatgpt')`),
    check("user_credentials_status_check", sql`${t.status} in ('active', 'needs_reauth')`),
  ],
);

/**
 * A ChatGPT device-code sign-in in progress (at most one per user, 15 minutes). Server-side only: the browser
 * sees the user code, never the device auth id, and each poll makes at most one upstream request.
 */
export const chatgptDeviceLogins = pgTable("chatgpt_device_logins", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  deviceAuthEnc: text("device_auth_enc").notNull(),
  userCode: text("user_code").notNull(),
  intervalSec: integer("interval_sec").notNull(),
  nextPollAt: timestamp("next_poll_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

export const groups = pgTable("groups", {
  id: id(),
  name: text("name").notNull().unique(),
  description: text("description"),
  isAdmin: boolean("is_admin").notNull().default(false),
  canCreateBots: boolean("can_create_bots").notNull().default(true),
  createdAt: createdAt(),
});

export const groupMappings = pgTable(
  "group_mappings",
  {
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    source: text("source").$type<"entra" | "ldap">().notNull(),
    externalId: text("external_id").notNull(),
    displayName: text("display_name"),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.source, t.externalId] })],
);

/** Explicit portal membership is independent of synchronized directory groups. */
export const groupMembers = pgTable("group_members", {
  groupId: text("group_id").notNull().references(() => groups.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
}, t => [primaryKey({ columns: [t.groupId, t.userId] }), index("group_members_user_idx").on(t.userId)]);

/** Durable web-session revocation; only a domain-separated SHA-256 identity is stored. */
export const webSessions = pgTable("web_sessions", {
  sessionIdHash: text("session_id_hash").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  sessionVersion: integer("session_version").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, t => [index("web_sessions_owner_idx").on(t.userId), index("web_sessions_expiry_idx").on(t.expiresAt),
  check("web_sessions_version_check", sql`${t.sessionVersion} >= 0`),
  check("web_sessions_hash_check", sql`${t.sessionIdHash} ~ '^[a-f0-9]{64}$'`)]);

// ---------------------------------------------------------------------------
// AI apps (OpenAI-compatible endpoints)
// ---------------------------------------------------------------------------

/** Company API credentials. Model audience is deliberately kept on ai_apps/app_access. */
export const providerConnections = pgTable("provider_connections", {
  id: id(),
  name: text("name").notNull(),
  provider: text("provider").$type<import("@/lib/llm/catalog").SavedProviderKind>().notNull().default("openai"),
  baseUrl: text("base_url"),
  organization: text("organization"),
  project: text("project"),
  credentialEnc: text("secret_enc").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  check("provider_connections_provider_check", sql`${t.provider} in ('openai', 'openai-compatible', 'openrouter')`),
  check("provider_connections_openrouter_target_check", sql`${t.provider} <> 'openrouter' or ${t.baseUrl} = 'https://openrouter.ai/api/v1'`),
  check("provider_connections_compatible_target_check", sql`${t.provider} not in ('openai-compatible', 'openrouter') or (${t.baseUrl} is not null and ${t.organization} is null and ${t.project} is null)`),
]);

/** Metadata-only, one-use handoff for an administrator to enter a provider key in the secure Admin form. */
export const architectProviderConnectionDrafts = pgTable("architect_provider_connection_drafts", {
  id: id(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  sessionVersion: integer("session_version").notNull(),
  botId: text("bot_id").notNull().references(() => bots.id, { onDelete: "cascade" }),
  conversationId: text("conversation_id").notNull().references(() => conversations.id, { onDelete: "cascade" }),
  provider: text("provider").$type<import("@/lib/llm/catalog").SavedProviderKind>().notNull(),
  name: text("name").notNull(),
  baseUrl: text("base_url"),
  organization: text("organization"),
  project: text("project"),
  createdAt: createdAt(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  connectionId: text("connection_id"),
}, (t) => [
  index("architect_provider_drafts_owner_expiry_idx").on(t.userId, t.expiresAt),
  index("architect_provider_drafts_context_idx").on(t.botId, t.conversationId),
  check("architect_provider_drafts_session_check", sql`${t.sessionVersion} >= 0`),
  check("architect_provider_drafts_provider_check", sql`${t.provider} in ('openai', 'openai-compatible', 'openrouter')`),
  check("architect_provider_drafts_name_check", sql`length(trim(${t.name})) between 1 and 80`),
  check("architect_provider_drafts_consumed_check", sql`(${t.consumedAt} is null) = (${t.connectionId} is null)`),
]);

/** Dedicated read-only billing credentials; never an inference connection or bot credential. */
export const providerBillingAccounts = pgTable("provider_billing_accounts", {
  id: id(),
  name: text("name").notNull(),
  organization: text("organization").notNull(),
  adminKeyEnc: text("admin_key_enc").notNull(),
  enabled: boolean("enabled").notNull().default(false),
  showHealthBar: boolean("show_health_bar").notNull().default(false),
  revision: integer("revision").notNull().default(1),
  snapshot: jsonb("snapshot").$type<import("@/lib/billing/contracts").SpendingSnapshot>(),
  lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
  lastError: text("last_error"),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const aiApps = pgTable(
  "ai_apps",
  {
    id: id(),
    name: text("name").notNull(),
    description: text("description"),
    icon: text("icon"), // emoji
    kind: text("kind").$type<AppKind>().notNull().default("model"),
    /** Wire protocol / vendor; see src/lib/llm/catalog.ts. Existing apps are OpenAI-compatible endpoints. */
    provider: text("provider")
      .$type<ProviderKind>()
      .notNull()
      .default("openai-compatible"),
    /** Non-secret per-provider settings (region, project, organization, flags), validated by the catalog. */
    providerConfig: jsonb("provider_config")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    credentialMode: text("credential_mode")
      .$type<CredentialMode>()
      .notNull()
      .default("org"),
    /** Required for OpenAI-compatible apps; optional (vendor default) or unused for native providers. */
    baseUrl: text("base_url"),
    /** Encrypted secret: an API key, or JSON for multi-part credentials (AWS keys, service accounts). */
    apiKeyEnc: text("api_key_enc"),
    providerConnectionId: text("provider_connection_id").references(() => providerConnections.id, { onDelete: "restrict" }),
    model: text("model").notNull(),
    systemPrompt: text("system_prompt"),
    temperature: real("temperature"),
    maxTokens: integer("max_tokens"),
    /** Optional model input context window; maxTokens remains the generation reserve. */
    contextWindowTokens: integer("context_window_tokens"),
    supportsVision: boolean("supports_vision").notNull().default(false),
    supportsTools: boolean("supports_tools").notNull().default(false),
    embeddingModel: text("embedding_model"), // if set, this endpoint can also produce embeddings
    isPublic: boolean("is_public").notNull().default(true),
    enabled: boolean("enabled").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("ai_apps_provider_connection_idx").on(t.providerConnectionId),
    check("ai_apps_provider_connection_check", sql`${t.providerConnectionId} is null or (${t.provider} in ('openai', 'openai-compatible', 'openrouter') and ${t.credentialMode} = 'org' and ${t.apiKeyEnc} is null)`),
    check("ai_apps_kind_check", sql`${t.kind} in ('model', 'runtime')`),
    check(
      "ai_apps_provider_check",
      sql`${t.provider} in ('openai-compatible', 'openrouter', 'openai', 'azure', 'anthropic', 'bedrock', 'vertex-anthropic', 'chatgpt', 'hermes')`,
    ),
    check(
      "ai_apps_credential_mode_check",
      sql`${t.credentialMode} in ('org', 'user', 'user_or_org')`,
    ),
    // A ChatGPT plan is always the user's own; it can never be a company credential.
    check(
      "ai_apps_chatgpt_user_check",
      sql`${t.provider} <> 'chatgpt' or ${t.credentialMode} = 'user'`,
    ),
    check(
      "ai_apps_base_url_check",
      sql`${t.provider} not in ('openai-compatible', 'hermes') or ${t.baseUrl} is not null`,
    ),
  ],
);

export const appAccess = pgTable(
  "app_access",
  {
    appId: text("app_id")
      .notNull()
      .references(() => aiApps.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.appId, t.groupId] })],
);

// ---------------------------------------------------------------------------
// Chats
// ---------------------------------------------------------------------------

export const folders = pgTable("folders", {
  id: id(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: createdAt(),
});

export const conversations = pgTable(
  "conversations",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    appId: text("app_id").references(() => aiApps.id, { onDelete: "set null" }),
    botId: text("bot_id").references(() => bots.id, { onDelete: "set null" }),
    folderId: text("folder_id").references(() => folders.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull().default("New chat"),
    pinned: boolean("pinned").notNull().default(false),
    archived: boolean("archived").notNull().default(false),
    currentLeafId: text("current_leaf_id"),
    nativeSearchMode: text("native_search_mode").$type<"off" | "auto">(),
    source: text("source")
      .$type<"chat" | "routine" | "delegation">()
      .notNull()
      .default("chat"),
    isGroup: boolean("is_group").notNull().default(false), // group chat with several bots (see conversationBots)
    /** Canonical UI home for this user/bot. Existing conversations remain ordinary chats. */
    isBotHome: boolean("is_bot_home").notNull().default(false),
    /** Durable rollover receipt: retries from a retired home return its original successor. */
    homeSuccessorId: text("home_successor_id"),
    memoryProcessedAt: timestamp("memory_processed_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("conversations_user_idx").on(t.userId, t.updatedAt),
    index("conversations_user_bot_idx").on(t.userId, t.botId, t.updatedAt),
    uniqueIndex("conversations_bot_home_idx").on(t.userId, t.botId).where(sql`${t.isBotHome} and ${t.botId} is not null`),
    // botId may become null after bot deletion; the transcript remains readable.
    check("conversations_bot_home_check", sql`not ${t.isBotHome} or (not ${t.isGroup} and not ${t.archived} and ${t.source} = 'chat' and ${t.appId} is null)`),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    parentId: text("parent_id"),
    role: text("role").$type<"user" | "assistant" | "system">().notNull(),
    parts: jsonb("parts").$type<unknown[]>().notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    model: text("model"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    /** Who paid for this reply. NULL = written before the usage ledger existed (see src/lib/usage.ts). */
    billingSource: text("billing_source").$type<BillingSource>(),
    providerKind: text("provider_kind").$type<ProviderKind>(),
    appId: text("app_id"), // no FK: app deletion must not rewrite the messages table
    feedback: smallint("feedback"),
    searchText: text("search_text").notNull().default(""),
    searchTsv: tsvector("search_tsv").generatedAlwaysAs(
      sql`to_tsvector('english', search_text)`,
    ),
    createdAt: createdAt(),
  },
  (t) => [
    index("messages_conversation_idx").on(t.conversationId, t.createdAt),
    index("messages_tsv_idx").using("gin", t.searchTsv),
    index("messages_app_idx").on(t.appId),
    index("messages_attachment_parts_idx").using("gin", t.parts),
  ],
);

export const attachments = pgTable("attachments", {
  id: id(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  filename: text("filename").notNull(),
  mediaType: text("media_type").notNull(),
  size: integer("size").notNull(),
  storageKey: text("storage_key").notNull(),
  extractedText: text("extracted_text"),
  // Keep the storage key until physical deletion succeeds; readers and new references refuse a tombstone.
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  uploadComplete: boolean("upload_complete").notNull().default(true),
  createdAt: createdAt(),
}, (t) => [index("attachments_cleanup_idx").on(t.createdAt)]);

export const sharedLinks = pgTable("shared_links", {
  id: text("id").primaryKey(), // the share token
  conversationId: text("conversation_id")
    .notNull()
    .references(() => conversations.id, { onDelete: "cascade" }),
  cutoffMessageId: text("cutoff_message_id").notNull(),
  createdBy: text("created_by")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, (t) => [index("shared_links_conversation_idx").on(t.conversationId)]);

// ---------------------------------------------------------------------------
// Bots (agents)
// ---------------------------------------------------------------------------

export const bots = pgTable("bots", {
  id: id(),
  ownerId: text("owner_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  avatar: text("avatar"), // "blob:<shape>:<color>" or an emoji
  label: text("label"), // short role tag shown next to the name, e.g. "Chief of Staff"
  description: text("description"), // the bot's job
  instructions: text("instructions"),
  boundaries: text("boundaries"),
  appId: text("app_id").references(() => aiApps.id, { onDelete: "set null" }),
  visibility: text("visibility")
    .$type<"private" | "groups" | "org">()
    .notNull()
    .default("private"),
  maxSteps: integer("max_steps").notNull().default(10),
  starters: jsonb("starters").$type<string[]>().notNull().default([]),
  enabled: boolean("enabled").notNull().default(true),
  /** Service bots are admin-managed, MCP-only and usable only in direct chats after publication. */
  executionMode: text("execution_mode").$type<"caller" | "service">().notNull().default("caller"),
  /** Admin-managed native Team Bot definition, never a personal broker binding. */
  hermesTeam: boolean("hermes_team").notNull().default(false),
  /** Explicit opt-in to discovery by the installation coordinator; never an audience or tool grant. */
  coordinatorEligible: boolean("coordinator_eligible").notNull().default(false),
  /** Suggested delegator for new bots; never an audience or tool grant. */
  isCoordinator: boolean("is_coordinator").notNull().default(false),
  revision: integer("revision").notNull().default(1),
  publishedRevision: integer("published_revision"),
  publishedConfigHash: text("published_config_hash"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const botAccess = pgTable(
  "bot_access",
  {
    botId: text("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.botId, t.groupId] })],
);

/** Individually selected bot users receive audience access, never edit rights. */
export const botUserAccess = pgTable("bot_user_access", {
  botId: text("bot_id").notNull().references(() => bots.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
}, t => [primaryKey({ columns: [t.botId, t.userId] }), index("bot_user_access_user_idx").on(t.userId)]);

/** "smart": run without asking only when a trusted MCP server marks the tool read-only; otherwise ask. */
export type ApprovalMode = "auto" | "ask" | "smart";

/** Per-tool choices for MCP servers and workspace: tool selection and approval overrides. */
export type BotToolConfig = { tools?: string[]; approvals?: Record<string, ApprovalMode> };

export const botTools = pgTable(
  "bot_tools",
  {
    botId: text("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    toolKey: text("tool_key").notNull(), // e.g. "web_search", "mcp:<serverId>", "m365"
    approval: text("approval").$type<ApprovalMode>().notNull().default("auto"),
    config: jsonb("config").$type<BotToolConfig>(),
  },
  (t) => [primaryKey({ columns: [t.botId, t.toolKey] }), check("bot_tools_approval_check", sql`${t.approval} in ('auto', 'ask', 'smart')`)],
);

export const botDelegates = pgTable(
  "bot_delegates",
  {
    botId: text("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    delegateBotId: text("delegate_bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.botId, t.delegateBotId] })],
);

/** Members of a group chat, in order (the first is the lead that answers un-addressed messages). */
export const conversationBots = pgTable(
  "conversation_bots",
  {
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    botId: text("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.botId] })],
);

/** Per-user sidebar preferences for bots (pin / hide). Hiding never pauses a bot or its routines. */
export const userBotPrefs = pgTable(
  "user_bot_prefs",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    botId: text("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    pinned: boolean("pinned").notNull().default(false),
    hidden: boolean("hidden").notNull().default(false),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.botId] })],
);

const petBytes = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/** Approved shared art has its own lifecycle; private imports are never implicitly published. */
export const petCatalog = pgTable("pet_catalog", {
  id: text("id").primaryKey().$defaultFn(newId),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  manifest: jsonb("manifest").$type<PetManifest>().notNull(),
  sprite: petBytes("sprite").notNull(),
  /** Optional 2× WebP rendition of `sprite`, same layout and revision. Never imported or exported with a v2 package. */
  spriteHd: petBytes("sprite_hd"),
  revision: text("revision").notNull().$defaultFn(newId),
  status: text("status").$type<CatalogPet["status"]>().notNull().default("draft"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [check("pet_catalog_sprite_size", sql`octet_length(${t.sprite}) between 1 and 4194304`),
  check("pet_catalog_sprite_hd_size", sql`${t.spriteHd} is null or octet_length(${t.spriteHd}) between 1 and 12582912`),
  check("pet_catalog_status", sql`${t.status} in ('draft', 'published', 'unpublished')`)]);

/** Durable, private receipts for explicitly consented pet-art generation. A running slot is never replayed on reload. */
export const petGenerationJobs = pgTable("pet_generation_jobs", {
  id: text("id").primaryKey().$defaultFn(newId),
  ownerId: text("owner_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** Keep the saved connection ID as historical provenance without blocking credential removal. */
  providerConnectionId: text("provider_connection_id").notNull(),
  modelId: text("model_id").notNull(),
  displayName: text("display_name").notNull(),
  description: text("description").notNull(),
  credit: text("credit").notNull().default("AI generated with OpenAI"),
  reference: petBytes("reference"),
  appearance: petBytes("appearance"),
  appearanceState: text("appearance_state").notNull().default("needs_consent"),
  appearanceAttempt: integer("appearance_attempt").notNull().default(0),
  appearanceConsentAt: timestamp("appearance_consent_at", { withTimezone: true }),
  appearanceApprovedAt: timestamp("appearance_approved_at", { withTimezone: true }),
  appearanceInputTokens: integer("appearance_input_tokens"),
  appearanceOutputTokens: integer("appearance_output_tokens"),
  appearanceErrorCode: text("appearance_error_code"),
  buildConsentAt: timestamp("build_consent_at", { withTimezone: true }),
  preview: petBytes("preview"),
  previewErrorCode: text("preview_error_code"),
  catalogPetId: text("catalog_pet_id").references(() => petCatalog.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("pet_generation_jobs_owner_idx").on(t.ownerId, t.createdAt),
  check("pet_generation_jobs_appearance_state_check", sql`${t.appearanceState} in ('needs_consent', 'queued', 'running', 'succeeded', 'failed', 'uncertain', 'approved')`),
  check("pet_generation_jobs_reference_size", sql`${t.reference} is null or octet_length(${t.reference}) between 1 and 1048576`),
  check("pet_generation_jobs_appearance_size", sql`${t.appearance} is null or octet_length(${t.appearance}) between 1 and 4194304`),
  check("pet_generation_jobs_preview_size", sql`${t.preview} is null or octet_length(${t.preview}) between 1 and 4194304`),
  check("pet_generation_jobs_usage_nonnegative", sql`(${t.appearanceInputTokens} is null or ${t.appearanceInputTokens} >= 0) and (${t.appearanceOutputTokens} is null or ${t.appearanceOutputTokens} >= 0)`)]);

export const petGenerationSlots = pgTable("pet_generation_slots", {
  id: text("id").primaryKey().$defaultFn(newId),
  jobId: text("job_id").notNull().references(() => petGenerationJobs.id, { onDelete: "cascade" }),
  slotKey: text("slot_key").notNull(),
  attempt: integer("attempt").notNull().default(1),
  prompt: text("prompt").notNull(),
  consentVersion: integer("consent_version").notNull().default(1),
  consentSummary: text("consent_summary").notNull(),
  status: text("status").notNull().default("queued"),
  consentAt: timestamp("consent_at", { withTimezone: true }).notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  image: petBytes("image"),
  inputTokens: integer("input_tokens"),
  outputTokens: integer("output_tokens"),
  costMicros: bigint("cost_micros", { mode: "number" }),
  errorCode: text("error_code"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex("pet_generation_slots_job_slot_attempt_idx").on(t.jobId, t.slotKey, t.attempt),
  index("pet_generation_slots_job_status_idx").on(t.jobId, t.status),
  check("pet_generation_slots_status_check", sql`${t.status} in ('queued', 'running', 'succeeded', 'failed', 'uncertain')`),
  check("pet_generation_slots_consent_version_check", sql`${t.consentVersion} > 0`),
  check("pet_generation_slots_image_size", sql`${t.image} is null or octet_length(${t.image}) between 1 and 4194304`),
  check("pet_generation_slots_usage_nonnegative", sql`(${t.inputTokens} is null or ${t.inputTokens} >= 0) and (${t.outputTokens} is null or ${t.outputTokens} >= 0) and (${t.costMicros} is null or ${t.costMicros} >= 0)`)]);

export const botPetDefaults = pgTable("bot_pet_defaults", {
  botId: text("bot_id").primaryKey().references(() => bots.id, { onDelete: "cascade" }),
  appearance: text("appearance").$type<BotPetDefault["appearance"]>().notNull(),
  catalogId: text("catalog_id").references(() => petCatalog.id, { onDelete: "restrict" }),
  updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [check("bot_pet_default_choice", sql`(${t.appearance} in ('moss', 'ember', 'off') and ${t.catalogId} is null) or (${t.appearance} = 'catalog' and ${t.catalogId} is not null)`)]);

/** Private companion preferences and one bounded, normalized raster per user/bot. */
export const botPets = pgTable("bot_pets", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  botId: text("bot_id").notNull().references(() => bots.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  mode: text("mode").$type<PetPreferences["mode"]>().notNull().default("follow"),
  appearance: text("appearance").$type<PetPreferences["appearance"]>().notNull().default("moss"),
  catalogId: text("catalog_id").references(() => petCatalog.id, { onDelete: "restrict" }),
  motion: text("motion").$type<PetPreferences["motion"]>().notNull().default("auto"),
  custom: jsonb("custom").$type<PetManifest>(),
  sprite: petBytes("sprite"),
  revision: text("revision"),
}, (t) => [primaryKey({ columns: [t.userId, t.botId] }),
  check("bot_pets_sprite_size", sql`${t.sprite} is null or octet_length(${t.sprite}) <= 4194304`),
  check("bot_pets_mode", sql`${t.mode} in ('follow', 'personal', 'off')`),
  check("bot_pets_choice", sql`(${t.appearance} in ('moss', 'ember', 'custom') and ${t.catalogId} is null) or (${t.appearance} = 'catalog' and ${t.catalogId} is not null)`),
]);

export type BotTemplateSnapshot = {
  name: string;
  avatar: string | null;
  label: string | null;
  description: string | null;
  instructions: string | null;
  boundaries: string | null;
  starters: string[];
  maxSteps: number;
  tools: { key: string; approval: ApprovalMode; config?: BotToolConfig | null }[];
  skills: {
    slug: string;
    name: string;
    description: string;
    instructions: string;
    expectedOutput: string | null;
    boundaries: string | null;
  }[];
  routines: {
    name: string;
    prompt: string;
    triggerType: TriggerType;
    cron: string | null;
    timezone: string;
  }[];
};

/** Shareable template links: a snapshot of a bot's configuration that others can add as their own copy. */
export const botTemplates = pgTable("bot_templates", {
  id: text("id").primaryKey(), // share token
  botId: text("bot_id")
    .notNull()
    .references(() => bots.id, { onDelete: "cascade" }),
  createdBy: text("created_by")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  snapshot: jsonb("snapshot").$type<BotTemplateSnapshot>().notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

export const knowledgeChunks = pgTable(
  "knowledge_chunks",
  {
    id: id(),
    botId: text("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    attachmentId: text("attachment_id")
      .notNull()
      .references(() => attachments.id, { onDelete: "cascade" }),
    chunkIndex: integer("chunk_index").notNull(),
    content: text("content").notNull(),
    embedding: vector("embedding"),
    tsv: tsvector("tsv").generatedAlwaysAs(
      sql`to_tsvector('english', content)`,
    ),
  },
  (t) => [
    index("knowledge_bot_idx").on(t.botId),
    index("knowledge_attachment_idx").on(t.attachmentId),
    index("knowledge_tsv_idx").using("gin", t.tsv),
  ],
);

export const memories = pgTable(
  "memories",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    botId: text("bot_id").references(() => bots.id, { onDelete: "cascade" }), // null = shared across bots
    content: text("content").notNull(),
    embedding: vector("embedding"),
    sourceConversationId: text("source_conversation_id").references(
      () => conversations.id,
      {
        onDelete: "set null",
      },
    ),
    pinned: boolean("pinned").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("memories_user_idx").on(t.userId, t.botId)],
);

export const skills = pgTable(
  "skills",
  {
    id: id(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    botId: text("bot_id").references(() => bots.id, { onDelete: "cascade" }), // null = available to all my bots
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    instructions: text("instructions").notNull(),
    expectedOutput: text("expected_output"),
    boundaries: text("boundaries"),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("skills_bot_slug_idx").on(t.botId, t.slug).where(sql`${t.botId} is not null`),
    uniqueIndex("skills_shared_slug_idx").on(t.ownerId, t.slug).where(sql`${t.botId} is null`),
  ],
);

/** Learned procedures are separate from the owner's manually authored skill library. */
export const botLearnings = pgTable("bot_learnings", {
  id: id(),
  botId: text("bot_id").notNull().references(() => bots.id, { onDelete: "cascade" }),
  // null = shared with this bot's audience; otherwise private to this user and bot.
  userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
  topic: text("topic").notNull(),
  pinned: boolean("pinned").notNull().default(false),
  useCount: integer("use_count").notNull().default(0),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  lastCuratedAt: timestamp("last_curated_at", { withTimezone: true }),
  kind: text("kind").$type<"preference" | "procedure" | "policy">().notNull(),
  status: text("status").$type<import("@/lib/agent/learning/types").LessonStatus>().notNull().default("active"),
  content: jsonb("content").$type<import("@/lib/agent/learning/types").LessonContent>().notNull(),
  verification: text("verification").notNull(),
  version: integer("version").notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, t => [
  uniqueIndex("bot_learnings_shared_topic_idx").on(t.botId, t.topic).where(sql`${t.userId} is null`),
  uniqueIndex("bot_learnings_user_topic_idx").on(t.botId, t.userId, t.topic).where(sql`${t.userId} is not null`),
  check("bot_learnings_status_check", sql`${t.status} in ('active', 'pending', 'archived')`),
  check("bot_learnings_kind_check", sql`${t.kind} in ('preference', 'procedure', 'policy')`),
  check("bot_learnings_preference_scope_check", sql`${t.kind} <> 'preference' or ${t.userId} is not null`),
]);

export const botLearningRevisions = pgTable("bot_learning_revisions", {
  id: id(),
  learningId: text("learning_id").notNull().references(() => botLearnings.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  status: text("status").$type<import("@/lib/agent/learning/types").LessonStatus>().notNull(),
  kind: text("kind").$type<"preference" | "procedure" | "policy">().notNull(),
  content: jsonb("content").$type<import("@/lib/agent/learning/types").LessonContent>().notNull(),
  verification: text("verification").notNull(),
  sourceConversationId: text("source_conversation_id").references(() => conversations.id, { onDelete: "set null" }),
  // Retained as audit provenance only, never exposed to another bot user.
  sourceRunId: text("source_run_id"),
  createdAt: createdAt(),
}, t => [
  uniqueIndex("bot_learning_revisions_version_idx").on(t.learningId, t.version),
  check("bot_learning_revisions_kind_check", sql`${t.kind} in ('preference', 'procedure', 'policy')`),
]);

/** Durable outbox and idempotency receipt for a completed native run's learning review. */
export const botLearningReviews = pgTable("bot_learning_reviews", {
  runId: text("run_id").primaryKey().references(() => agentRuns.id, { onDelete: "cascade" }),
  attempts: integer("attempts").notNull().default(0),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  createdAt: createdAt(),
});

export const routines = pgTable("routines", {
  id: id(),
  ownerId: text("owner_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  botId: text("bot_id")
    .notNull()
    .references(() => bots.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  prompt: text("prompt").notNull(),
  triggerType: text("trigger_type").$type<TriggerType>().notNull(),
  cron: text("cron"),
  timezone: text("timezone").notNull().default("UTC"),
  webhookSecret: text("webhook_secret"),
  /** Event triggers only: provider, connection and match rules (src/lib/triggers/types.ts). Null for cron/webhook. */
  triggerConfig: jsonb("trigger_config").$type<TriggerConfig>(),
  /** Denormalized from triggerConfig so inbound events find candidate routines by index. */
  triggerProvider: text("trigger_provider"),
  triggerConnectionId: text("trigger_connection_id").references(() => triggerConnections.id, { onDelete: "set null" }),
  enabled: boolean("enabled").notNull().default(true),
  notifyEmail: boolean("notify_email").notNull().default(false),
  nextRunAt: timestamp("next_run_at", { withTimezone: true }),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [
  index("routines_event_idx")
    .on(t.triggerProvider, t.triggerConnectionId)
    .where(sql`${t.enabled} and ${t.triggerType} = 'event'`),
  check("routines_trigger_type_check", sql`${t.triggerType} in ('cron', 'webhook', 'event')`),
]);

/** An org-wide integration install (e.g. the admin-installed Slack workspace) that event routines bind to. */
export const triggerConnections = pgTable("trigger_connections", {
  id: id(),
  provider: text("provider").notNull(),
  /** The provider's own id for the install, e.g. a Slack team_id. */
  externalId: text("external_id").notNull(),
  displayName: text("display_name").notNull(),
  /** Encrypted provider credentials (bot token etc.). */
  credentials: text("credentials"),
  scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
  status: text("status").$type<TriggerConnectionStatus>().notNull().default("active"),
  installedBy: text("installed_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("trigger_connections_provider_external_idx").on(t.provider, t.externalId)]);

/** Inbound provider events: dedupe key, dispatch outbox and audit log (purged after 30 days). */
export const triggerEvents = pgTable("trigger_events", {
  id: id(),
  provider: text("provider").notNull(),
  connectionId: text("connection_id").references(() => triggerConnections.id, { onDelete: "cascade" }),
  externalEventId: text("external_event_id").notNull(),
  eventType: text("event_type").notNull(),
  status: text("status").$type<TriggerEventStatus>().notNull().default("received"),
  matchedCount: integer("matched_count").notNull().default(0),
  payload: jsonb("payload"),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
}, (t) => [
  uniqueIndex("trigger_events_provider_external_idx").on(t.provider, t.externalEventId),
  index("trigger_events_received_idx").on(t.receivedAt),
]);

export type RoutineRunStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "succeeded"
  | "failed";

export const routineRuns = pgTable(
  "routine_runs",
  {
    id: id(),
    routineId: text("routine_id")
      .notNull()
      .references(() => routines.id, { onDelete: "cascade" }),
    status: text("status")
      .$type<RoutineRunStatus>()
      .notNull()
      .default("queued"),
    trigger: text("trigger")
      .$type<RoutineRunTrigger>()
      .notNull(),
    /** Event-triggered runs: the provider event id, unique per routine so redelivered events never run twice. */
    triggerEventId: text("trigger_event_id"),
    /** Signed webhook retries keep one durable run per sender delivery ID. */
    webhookDeliveryId: text("webhook_delivery_id"),
    webhookPayloadHash: text("webhook_payload_hash"),
    payload: jsonb("payload"),
    conversationId: text("conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    error: text("error"),
    /** Last queue admission attempt; queued rows form a recoverable, fairly retried outbox. */
    lastEnqueueAt: timestamp("last_enqueue_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("routine_runs_routine_idx").on(t.routineId, t.createdAt),
    index("routine_runs_conversation_idx").on(t.conversationId),
    uniqueIndex("routine_runs_trigger_event_idx").on(t.routineId, t.triggerEventId).where(sql`${t.triggerEventId} is not null`),
    uniqueIndex("routine_runs_webhook_delivery_idx").on(t.routineId, t.webhookDeliveryId).where(sql`${t.webhookDeliveryId} is not null`),
    check("routine_runs_webhook_delivery_check", sql`(${t.webhookDeliveryId} is null and ${t.webhookPayloadHash} is null) or
      (${t.trigger} = 'webhook' and ${t.webhookDeliveryId} is not null and ${t.webhookPayloadHash} is not null
       and ${t.webhookDeliveryId} ~ '^[A-Za-z0-9_-]{16,100}$' and ${t.webhookPayloadHash} ~ '^[a-f0-9]{64}$')`),
  ],
);

export type ToolCallStatus =
  | "pending_approval"
  | "approved"
  | "denied"
  | "done"
  | "error";

export const toolCalls = pgTable(
  "tool_calls",
  {
    id: text("id").primaryKey(), // Scoped audit id; legacy rows retain their original id.
    runId: text("run_id"),
    providerCallId: text("provider_call_id"),
    conversationId: text("conversation_id").references(() => conversations.id, {
      onDelete: "cascade",
    }),
    messageId: text("message_id"),
    userId: text("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    botId: text("bot_id").references(() => bots.id, { onDelete: "set null" }),
    toolName: text("tool_name").notNull(),
    input: jsonb("input"),
    output: jsonb("output"),
    status: text("status").$type<ToolCallStatus>().notNull(),
    decidedBy: text("decided_by"),
    durationMs: integer("duration_ms"),
    createdAt: createdAt(),
  },
  (t) => [
    index("tool_calls_created_idx").on(t.createdAt),
    index("tool_calls_conversation_idx").on(t.conversationId),
    index("tool_calls_user_bot_created_idx").on(t.userId, t.botId, t.createdAt),
    uniqueIndex("tool_calls_message_call_idx").on(t.messageId, t.providerCallId),
  ],
);

export const toolGrants = pgTable(
  "tool_grants",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    botId: text("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    toolName: text("tool_name").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.botId, t.toolName] })],
);

/**
 * Usage ledger: one row per model call (each step of a multi-step turn, delegates, titles, memory extraction,
 * drafts, embeddings). Survives chat deletion. message_id/app_id/bot_id are plain text so rows never block deletes.
 */
/** Durable reservation: an interrupted response retains its reservation, so retry cannot overspend. */
export const hostedSearchBudgets = pgTable("hosted_search_budgets", {
  messageId: text("message_id").primaryKey(),
  conversationId: text("conversation_id").notNull().references(() => conversations.id, { onDelete: "cascade" }),
  maxCalls: integer("max_calls").notNull(),
  reservedCalls: integer("reserved_calls").notNull().default(0),
}, t => [
  check("hosted_search_budget_check", sql`${t.maxCalls} between 1 and 10 and ${t.reservedCalls} between 0 and ${t.maxCalls}`),
  index("hosted_search_budgets_conversation_idx").on(t.conversationId),
]);

export const usageEvents = pgTable(
  "usage_events",
  {
    id: id(),
    createdAt: createdAt(),
    userId: text("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    conversationId: text("conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    messageId: text("message_id"),
    toolCallId: text("tool_call_id"),
    runId: text("run_id"),
    botId: text("bot_id"),
    appId: text("app_id"),
    providerKind: text("provider_kind").$type<ProviderKind>().notNull(),
    model: text("model").notNull(),
    purpose: text("purpose").$type<ModelPurpose>().notNull(),
    billingSource: text("billing_source").$type<BillingSource>().notNull(),
    credentialId: text("credential_id"),
    /** Historical routing facts. Never join current model/connection configuration to assign spend. */
    providerConnectionId: text("provider_connection_id"),
    providerOrganization: text("provider_organization"),
    providerProject: text("provider_project"),
    billingRoute: text("billing_route"),
    /** Null for historical rows without lifecycle evidence; started is a Live session, not a completed call. */
    completionStatus: text("completion_status").$type<UsageCompletionStatus>(),
    /** Total input tokens, including cached reads and writes. */
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    cacheReadTokens: integer("cache_read_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    reasoningTokens: integer("reasoning_tokens"),
    costMicros: bigint("cost_micros", { mode: "number" }),
    hostedSearchCalls: integer("hosted_search_calls"),
    searchToolCostEstimateMicros: bigint("search_tool_cost_estimate_micros", { mode: "number" }),
  },
  (t) => [
    index("usage_events_created_idx").on(t.createdAt),
    index("usage_events_user_idx").on(t.userId, t.createdAt),
    index("usage_events_conversation_idx").on(t.conversationId),
    index("usage_events_message_idx").on(t.messageId),
    index("usage_events_app_idx").on(t.appId),
    index("usage_events_bot_idx").on(t.botId),
    check("usage_events_completion_status_check", sql`${t.completionStatus} is null or ${t.completionStatus} in ('complete', 'incomplete', 'started')`),
    check("usage_events_api_cost_check", sql`(${t.billingSource} = 'org' and ${t.providerKind} not in ('chatgpt', 'hermes') and (${t.billingRoute} is null or ${t.billingRoute} like 'api:%')) or (${t.costMicros} is null and ${t.searchToolCostEstimateMicros} is null)`),
  ],
);

/** Local native model admission only. Root reply identity survives every delegated turn and continuation. */
export const nativeRunBudgets = pgTable("native_run_budgets", {
  rootMessageId: text("root_message_id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  policy: jsonb("policy").$type<import("@/lib/llm/run-budget-policy").NativeRunBudgetPolicy>().notNull(),
  usedTokens: bigint("used_tokens", { mode: "number" }).notNull().default(0),
  reservedTokens: bigint("reserved_tokens", { mode: "number" }).notNull().default(0),
  usedCostMicros: bigint("used_cost_micros", { mode: "number" }).notNull().default(0),
  reservedCostMicros: bigint("reserved_cost_micros", { mode: "number" }).notNull().default(0),
  exhausted: boolean("exhausted").notNull().default(false),
  createdAt: createdAt(),
}, t => [check("native_run_budget_nonnegative", sql`${t.usedTokens} >= 0 and ${t.reservedTokens} >= 0 and ${t.usedCostMicros} >= 0 and ${t.reservedCostMicros} >= 0`)]);

/** Ambiguous dispatches retain their reservation; receipt settlement and release are idempotent. */
export const nativeRunBudgetAttempts = pgTable("native_run_budget_attempts", {
  id: text("id").primaryKey(),
  rootMessageId: text("root_message_id").notNull().references(() => nativeRunBudgets.rootMessageId, { onDelete: "cascade" }),
  runId: text("run_id"),
  appId: text("app_id"),
  provider: text("provider").notNull(), model: text("model").notNull(), purpose: text("purpose").notNull(),
  state: text("state").$type<"reserved" | "dispatched" | "uncertain" | "settled" | "released">().notNull().default("reserved"),
  inputReserved: bigint("input_reserved", { mode: "number" }).notNull(),
  outputReserved: bigint("output_reserved", { mode: "number" }).notNull(),
  costReservedMicros: bigint("cost_reserved_micros", { mode: "number" }).notNull(),
  inputTokens: bigint("input_tokens", { mode: "number" }), outputTokens: bigint("output_tokens", { mode: "number" }),
  costMicros: bigint("cost_micros", { mode: "number" }),
  createdAt: createdAt(), settledAt: timestamp("settled_at", { withTimezone: true }),
}, t => [index("native_budget_attempts_root_idx").on(t.rootMessageId), check("native_budget_attempt_nonnegative", sql`${t.inputReserved} >= 0 and ${t.outputReserved} >= 0 and ${t.costReservedMicros} >= 0 and (${t.inputTokens} is null or ${t.inputTokens} >= 0) and (${t.outputTokens} is null or ${t.outputTokens} >= 0) and (${t.costMicros} is null or ${t.costMicros} >= 0)`), check("native_budget_attempt_state", sql`${t.state} in ('reserved', 'dispatched', 'uncertain', 'settled', 'released')`)]);

export const mcpServers = pgTable(
  "mcp_servers",
  {
    id: id(),
    name: text("name").notNull(),
    description: text("description"),
    url: text("url").notNull(),
    transport: text("transport")
      .$type<"http" | "sse">()
      .notNull()
      .default("http"),
    headersEnc: text("headers_enc"), // encrypted JSON of extra headers (e.g. Authorization)
    isPublic: boolean("is_public").notNull().default(true),
    status: text("status").$type<McpServerStatus>().notNull().default("draft"),
    trust: text("trust").$type<McpTrust>().notNull().default("untrusted"),
    /** Header carrying the signed per-user identity (src/lib/mcp/identity.ts); null = not sent. */
    identityHeader: text("identity_header"),
    identitySecretEnc: text("identity_secret_enc"), // row-bound AAD "mcp_servers.identity_secret_enc|<id>"
    /** The accepted tool list (from Test or the refresh job); bots only see these tools. */
    toolsSnapshot: jsonb("tools_snapshot").$type<McpToolDef[]>(),
    toolsHash: text("tools_hash"),
    toolsDrift: jsonb("tools_drift").$type<McpDrift>(),
    serverInfo: jsonb("server_info").$type<McpServerInfo>(),
    toolPolicy: jsonb("tool_policy").$type<McpToolPolicy>().notNull().default({}),
    policyRevision: integer("policy_revision").notNull().default(1),
    resultBudgetKb: integer("result_budget_kb").notNull().default(64),
    timeoutMs: integer("timeout_ms").notNull().default(60_000),
    lastTestedAt: timestamp("last_tested_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: createdAt(),
  },
  (t) => [
    check("mcp_servers_status_check", sql`${t.status} in ('draft', 'enabled', 'disabled', 'needs_review')`),
    check("mcp_servers_trust_check", sql`${t.trust} in ('untrusted', 'trusted')`),
    check("mcp_servers_budget_check", sql`${t.resultBudgetKb} between 1 and 1024`),
    check("mcp_servers_timeout_check", sql`${t.timeoutMs} between 1000 and 600000`),
  ],
);

/** A person's account for a fixed admin-reviewed MCP endpoint. Never a shared server credential. */
export const mcpMemberConnections = pgTable("mcp_member_connections", {
  id: id(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  serverId: text("server_id").notNull().references(() => mcpServers.id, { onDelete: "cascade" }),
  /** A changed endpoint or reviewed server policy requires a new personal connection. */
  targetHash: text("target_hash").notNull(),
  /** Row, owner and endpoint-bound encrypted personal headers; no OAuth refresh is implied. */
  headersEnc: text("headers_enc").notNull(),
  status: text("status").$type<"active" | "revoked">().notNull().default("active"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revision: integer("revision").notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, t => [
  uniqueIndex("mcp_member_connections_owner_server_idx").on(t.userId, t.serverId),
  check("mcp_member_connections_status_check", sql`${t.status} in ('active', 'revoked')`),
  check("mcp_member_connections_revision_check", sql`${t.revision} > 0`),
  check("mcp_member_connections_target_check", sql`${t.targetHash} ~ '^[a-f0-9]{64}$'`),
]);

/**
 * Each person's workspace sandbox (P5). The container itself lives in Docker (sandboxd is the source of truth for
 * its state); this row maps the person to an unguessable ref and tracks retention. No credential columns.
 */
export const sandboxes = pgTable("sandboxes", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  ref: text("ref").notNull().unique(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  /** Set when the person is disabled: the workspace is destroyed after this time (cleared on re-enable). */
  deleteAfter: timestamp("delete_after", { withTimezone: true }),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------------------
// Reusable workspace recipes and private instances (additive to legacy sandboxes)
// ---------------------------------------------------------------------------

export const workspaceTemplates = pgTable("workspace_templates", {
  id: id(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex("workspace_templates_slug_idx").on(t.slug),
  check("workspace_templates_slug_check", sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(${t.slug}) <= 80`)]);

/** Published recipe identity/content is frozen by the migration's database trigger. */
export const workspaceTemplateVersions = pgTable("workspace_template_versions", {
  id: id(),
  templateId: text("template_id").notNull().references(() => workspaceTemplates.id),
  version: integer("version").notNull(),
  recipe: jsonb("recipe").$type<import("../lib/workspaces/contracts").WorkspaceRecipe>().notNull(),
  recipeHash: text("recipe_hash").notNull(),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  retiredAt: timestamp("retired_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("workspace_template_versions_number_idx").on(t.templateId, t.version),
  check("workspace_template_versions_positive_check", sql`${t.version} > 0`),
  check("workspace_template_versions_hash_check", sql`${t.recipeHash} ~ '^[a-f0-9]{64}$'`),
  check("workspace_template_versions_recipe_check", sql`jsonb_typeof(${t.recipe}) = 'object' and ${t.recipe} @> '{"schemaVersion":1,"networkPolicy":"none"}'::jsonb`),
  check("workspace_template_versions_retirement_check", sql`${t.retiredAt} is null or (${t.publishedAt} is not null and ${t.retiredAt} >= ${t.publishedAt})`)]);

export const workspaceInstances = pgTable("workspace_instances", {
  id: id(),
  ownerUserId: text("owner_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  templateVersionId: text("template_version_id").references(() => workspaceTemplateVersions.id),
  origin: text("origin").$type<import("../lib/workspaces/contracts").WorkspaceInstanceOrigin>().notNull(),
  sandboxRef: text("sandbox_ref").notNull(),
  runtimeProfileKey: text("runtime_profile_key").notNull(),
  provisionState: text("provision_state").$type<import("../lib/workspaces/contracts").WorkspaceProvisionState>().notNull().default("missing"),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  deleteAfter: timestamp("delete_after", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("workspace_instances_ref_idx").on(t.sandboxRef),
  uniqueIndex("workspace_instances_owner_id_idx").on(t.ownerUserId, t.id),
  uniqueIndex("workspace_instances_legacy_owner_idx").on(t.ownerUserId).where(sql`${t.origin} = 'legacy_personal'`),
  index("workspace_instances_retention_idx").on(t.deleteAfter),
  check("workspace_instances_ref_check", sql`${t.sandboxRef} ~ '^[a-z0-9]{20}$'`),
  check("workspace_instances_origin_check", sql`(${t.origin} = 'legacy_personal' and ${t.templateVersionId} is null) or (${t.origin} = 'template' and ${t.templateVersionId} is not null)`),
  check("workspace_instances_state_check", sql`${t.provisionState} in ('missing', 'provisioning', 'ready', 'unavailable')`),
  check("workspace_instances_profile_check", sql`${t.runtimeProfileKey} ~ '^[a-z0-9][a-z0-9._-]{0,79}$'`)]);

/** Shared bots still resolve to the ACTING user's private instance. */
export const workspaceBotBindings = pgTable("workspace_bot_bindings", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  botId: text("bot_id").notNull().references(() => bots.id, { onDelete: "cascade" }),
  instanceId: text("instance_id").notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [primaryKey({ columns: [t.userId, t.botId] }),
  foreignKey({ name: "workspace_bot_bindings_owner_instance_fk",
    columns: [t.userId, t.instanceId], foreignColumns: [workspaceInstances.ownerUserId, workspaceInstances.id] }),
  index("workspace_bot_bindings_instance_idx").on(t.instanceId)]);

export const mcpServerAccess = pgTable(
  "mcp_server_access",
  {
    serverId: text("server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.serverId, t.groupId] })],
);

/** Non-transferable admin authorization for one exact tool on one published bot revision. */
export const botMcpGrants = pgTable("bot_mcp_grants", {
  id: id(),
  botId: text("bot_id").notNull().references(() => bots.id, { onDelete: "cascade" }),
  botRevision: integer("bot_revision").notNull(),
  serverId: text("server_id").notNull().references(() => mcpServers.id, { onDelete: "cascade" }),
  serverRevision: integer("server_revision").notNull(),
  toolName: text("tool_name").notNull(),
  toolHash: text("tool_hash").notNull(),
  effect: text("effect").$type<"read" | "write">().notNull().default("write"),
  requireApproval: boolean("require_approval").notNull().default(true),
  constraints: jsonb("constraints").$type<import("@/lib/bots/service-policy").ArgumentConstraint[]>().notNull(),
  grantedBy: text("granted_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, (t) => [
  index("bot_mcp_grants_bot_idx").on(t.botId, t.botRevision),
  index("bot_mcp_grants_server_idx").on(t.serverId),
  uniqueIndex("bot_mcp_grants_active_idx").on(t.botId, t.serverId, t.toolName).where(sql`${t.revokedAt} is null`),
  check("bot_mcp_grants_effect_check", sql`${t.effect} in ('read', 'write')`),
  check("bot_mcp_grants_write_approval_check", sql`${t.effect} <> 'write' or ${t.requireApproval}`),
]);

export const inboxItems = pgTable(
  "inbox_items",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind")
      .$type<"approval" | "routine_result" | "routine_error" | "task_result" | "task_error">()
      .notNull(),
    title: text("title").notNull(),
    body: text("body"),
    conversationId: text("conversation_id").references(() => conversations.id, {
      onDelete: "cascade",
    }),
    routineRunId: text("routine_run_id").references(() => routineRuns.id, {
      onDelete: "cascade",
    }),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("inbox_user_idx").on(t.userId, t.createdAt)],
);

// ---------------------------------------------------------------------------
// Durable runs (src/lib/runs): every direct-chat and routine turn runs in the worker
// ---------------------------------------------------------------------------

export type AgentRunStatus = "queued" | "running" | "waiting" | "waiting_tasks" | "succeeded" | "failed" | "cancelled" | "interrupted";

/** One row per assistant message; an approval pauses it (`waiting`) and the answer requeues its next segment. */
/** Short-lived leases for the actual speaker in a streamed group reply. Independent rows preserve concurrent work. */
export const groupBotWork = pgTable("group_bot_work", {
  id: id(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  conversationId: text("conversation_id").notNull().references(() => conversations.id, { onDelete: "cascade" }),
  botId: text("bot_id").notNull().references(() => bots.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, t => [
  index("group_bot_work_owner_idx").on(t.userId, t.expiresAt),
  index("group_bot_work_expiry_idx").on(t.expiresAt),
  index("group_bot_work_conversation_idx").on(t.conversationId),
]);

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: id(),
    /** The acting principal: credentials, sandbox and tools belong to this user. */
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** The assistant message this run writes (no FK: the row appears when the first segment is saved). */
    messageId: text("message_id").notNull(),
    /** The user message being answered. */
    parentMessageId: text("parent_message_id"),
    appId: text("app_id"), // snapshots for audit; the executor re-checks access every segment
    botId: text("bot_id"),
    routineRunId: text("routine_run_id").references(() => routineRuns.id, { onDelete: "set null" }),
    /** Started by a schedule or webhook (nobody watching the first segment). */
    background: boolean("background").notNull().default(false),
    /** Inline delegates are owned by their parent invocation, never by the job queue. */
    executionMode: text("execution_mode").$type<"worker" | "inline_delegate" | "async_delegate">().notNull().default("worker"),
    /** Created for an approval that was pending before durable runs existed: continues, but has no events to replay. */
    legacy: boolean("legacy").notNull().default(false),
    status: text("status").$type<AgentRunStatus>().notNull().default("queued"),
    segment: integer("segment").notNull().default(0),
    /** Last event seq before the current segment; a continuation's live tail starts after it. */
    boundarySeq: integer("boundary_seq").notNull().default(0),
    lastSeq: integer("last_seq").notNull().default(0),
    /** Worker instance executing the current segment; every executor write is fenced on it. */
    holder: text("holder"),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
    /** Provider state needed to continue after a pause without the live stream (e.g. Hermes run, event cursor). */
    resumeState: jsonb("resume_state").$type<Record<string, unknown>>(),
    billingSource: text("billing_source").$type<BillingSource>(),
    /** User-facing, redacted. */
    error: text("error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("agent_runs_message_idx").on(t.messageId),
    uniqueIndex("agent_runs_active_conversation_idx")
      .on(t.conversationId)
      .where(sql`${t.status} in ('running', 'waiting_tasks') or (${t.status} = 'queued' and ${t.executionMode} <> 'async_delegate')`),
    index("agent_runs_user_active_idx")
      .on(t.userId)
      .where(sql`${t.status} in ('queued', 'running')`),
    index("agent_runs_conversation_idx").on(t.conversationId, t.updatedAt),
    index("agent_runs_user_bot_activity_idx").on(t.userId, t.botId, t.updatedAt),
    index("agent_runs_open_idx")
      .on(t.status, t.heartbeatAt)
      .where(sql`${t.status} in ('queued', 'running', 'waiting', 'waiting_tasks')`),
    index("agent_runs_finished_idx").on(t.finishedAt),
    index("agent_runs_routine_idx").on(t.routineRunId),
    check(
      "agent_runs_status_check",
      sql`${t.status} in ('queued', 'running', 'waiting', 'waiting_tasks', 'succeeded', 'failed', 'cancelled', 'interrupted')`,
    ),
    check("agent_runs_seq_check", sql`${t.boundarySeq} <= ${t.lastSeq}`),
    check("agent_runs_execution_mode_check", sql`${t.executionMode} in ('worker', 'inline_delegate', 'async_delegate')`),
    check("agent_runs_inline_check", sql`${t.executionMode} <> 'inline_delegate' or (${t.status} not in ('queued', 'waiting', 'waiting_tasks') and ${t.routineRunId} is null and ${t.segment} = 0)`),
    check("agent_runs_async_check", sql`${t.executionMode} <> 'async_delegate' or (${t.routineRunId} is null and ${t.background})`),
  ],
);

/** Preferences never change the shared Hermes profile. Admission snapshots them under the user's run lock. */
export const codexBotConfigs = pgTable('codex_bot_configs', {
  botId: text('bot_id').primaryKey().references(() => bots.id, { onDelete: 'cascade' }),
  policy: jsonb('policy').$type<import('@/lib/codex/config').CodexPolicy>().notNull(),
});

/** Retained independently of chat deletion until upstream termination is confirmed. Never contains secrets. */
export const codexRuns = pgTable('codex_runs', {
  runId: text('run_id').primaryKey(), userId: text('user_id').notNull(),
  runtimeId: text('runtime_id').notNull(), binding: text('binding').notNull(),
  funding: text('funding').$type<'api' | 'chatgpt_subscription'>().notNull(),
  threadId: text('thread_id'), turnId: text('turn_id'), baselineTurnId: text('baseline_turn_id'),
  phase: text('phase').$type<'reserved' | 'ready' | 'dispatching' | 'running' | 'terminal' | 'stop_unconfirmed'>().notNull(),
  updatedAt: updatedAt(),
}, t => [index('codex_runs_recovery_idx').on(t.phase, t.updatedAt), index('codex_runs_owner_idx').on(t.userId),
  uniqueIndex('codex_runs_owner_active_idx').on(t.userId).where(sql`${t.phase} <> 'terminal'`),
  check('codex_runs_funding_check', sql`${t.funding} in ('api', 'chatgpt_subscription')`),
  check('codex_runs_phase_check', sql`${t.phase} in ('reserved', 'ready', 'dispatching', 'running', 'terminal', 'stop_unconfirmed')`)]);

export const hermesChatSettings = pgTable("hermes_chat_settings", {
  conversationId: text("conversation_id").primaryKey().references(() => conversations.id, { onDelete: "cascade" }),
  targetKey: text("target_key").notNull(),
  model: text("model"),
  revision: integer("revision").notNull().default(0),
});

/** Durable upstream identity, retained after agent_runs.resume_state is cleared on completion. No credentials. */
export const hermesRunContexts = pgTable("hermes_run_contexts", {
  runId: text("run_id").primaryKey().references(() => agentRuns.id, { onDelete: "cascade" }),
  targetKey: text("target_key").notNull(),
  model: text("model"),
  upstreamRunId: text("upstream_run_id"),
  stopState: text("stop_state").$type<"pending" | "confirmed">(),
  /** Null on historical rows: missing identity alone never proves non-admission. */
  admissionState: text("admission_state").$type<"prepared" | "attempted" | "rejected">(),
  provisionId: text("provision_id"),
}, (t) => [check("hermes_run_contexts_admission_check", sql`${t.admissionState} in ('prepared', 'attempted', 'rejected')`)]);

/** Operator-registered isolation boundary, one per user. Deletion is intentionally restricted. */
export const hermesConnections = pgTable("hermes_connections", {
  id: id(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
  boundaryId: text("boundary_id").notNull(),
  dashboardUrl: text("dashboard_url").notNull(),
  runsUrl: text("runs_url").notNull(),
  protocol: text("protocol").notNull(),
  expectedVersion: text("expected_version").notNull(),
  expectedDisplayVersion: text("expected_display_version").notNull(),
  provider: text("provider").notNull(),
  credentialsEnc: text("secret_enc").notNull(),
  quota: integer("quota").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex("hermes_connections_user_idx").on(t.userId),
  uniqueIndex("hermes_connections_boundary_idx").on(t.boundaryId),
  uniqueIndex("hermes_connections_dashboard_idx").on(t.dashboardUrl),
  uniqueIndex("hermes_connections_runs_idx").on(t.runsUrl),
  check("hermes_connections_quota_check", sql`${t.quota} between 1 and 100`),
]);

/** Durable reservation survives remote failure and conversation deletion. Never garbage-collect profile memory. */
export const hermesProvisions = pgTable("hermes_provisions", {
  id: id(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
  botId: text("bot_id").notNull(), // retained tombstone after a bot is removed
  appId: text("app_id").notNull(),
  connectionId: text("connection_id").notNull().references(() => hermesConnections.id, { onDelete: "restrict" }),
  profile: text("profile").notNull(),
  keySlot: integer("key_slot").notNull(),
  specHash: text("spec_hash").notNull(),
  status: text("status").$type<"pending" | "provisioning" | "ready" | "failed">().notNull().default("pending"),
  createAttempted: boolean("create_attempted").notNull().default(false),
  lease: text("lease"),
  retryAfter: timestamp("retry_after", { withTimezone: true }),
  attempts: integer("attempts").notNull().default(0),
  error: text("error"), // controlled public messages only; never upstream bodies
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex("hermes_provisions_user_bot_idx").on(t.userId, t.botId),
  uniqueIndex("hermes_provisions_slot_idx").on(t.connectionId, t.keySlot),
  uniqueIndex("hermes_provisions_profile_idx").on(t.connectionId, t.profile),
  check("hermes_provisions_status_check", sql`${t.status} in ('pending', 'provisioning', 'ready', 'failed')`),
]);

/** A run's UI message stream, in order; the browser tails it live and a reload replays it. */
export const runEvents = pgTable(
  "run_events",
  {
    runId: text("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    segment: integer("segment").notNull(),
    kind: text("kind").$type<"chunk" | "segment-end">().notNull().default("chunk"),
    chunk: jsonb("chunk").$type<Record<string, unknown>>(),
    /** Live-only chunks (title, notices): relayed to the tail, never replayed. */
    transient: boolean("transient").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.seq] }),
    check("run_events_kind_check", sql`${t.kind} in ('chunk', 'segment-end')`),
  ],
);

/** An immutable assignment. Nullable navigation refs preserve receipts after a conversation is deleted. */
export const delegatedTasks = pgTable("delegated_tasks", {
  id: id(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  originConversationId: text("origin_conversation_id").references(() => conversations.id, { onDelete: "set null" }),
  /** Server-allocated turn id, retained for idempotency even before/after the origin message exists. */
  originMessageId: text("origin_message_id").notNull(),
  originToolCallId: text("origin_tool_call_id").notNull(),
  parentRunId: text("parent_run_id").references(() => agentRuns.id, { onDelete: "set null" }),
  parentTaskId: text("parent_task_id"),
  rootTaskId: text("root_task_id").notNull(),
  rootMessageId: text("root_message_id").notNull(),
  assignerBotId: text("assigner_bot_id").notNull(),
  receiverBotId: text("receiver_bot_id").notNull(),
  assignerName: text("assigner_name").notNull(),
  receiverName: text("receiver_name").notNull(),
  childConversationId: text("child_conversation_id").references(() => conversations.id, { onDelete: "set null" }),
  childRunId: text("child_run_id").references(() => agentRuns.id, { onDelete: "set null" }),
  /** Conversation order, independent of invocation ancestry and provider call IDs. */
  turn: integer("turn").notNull().default(1),
  continuedFromTaskId: text("continued_from_task_id"),
  inputHash: text("input_hash").notNull(),
  mode: text("mode").$type<"sync" | "async">().notNull().default("sync"),
  parentSegment: integer("parent_segment").notNull().default(0),
  depth: integer("depth").notNull(),
  ancestry: jsonb("ancestry").$type<{ from: string; to: string; mode?: "manual" | "coordinator" }[]>().notNull(),
  sessionVersion: integer("session_version").notNull(),
  deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
  returnedAt: timestamp("returned_at", { withTimezone: true }),
  parentResultSeq: integer("parent_result_seq"),
  notifiedAt: timestamp("notified_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex("delegated_tasks_origin_idx").on(t.userId, t.originMessageId, t.originToolCallId),
  uniqueIndex("delegated_tasks_conversation_turn_idx").on(t.childConversationId, t.turn),
  uniqueIndex("delegated_tasks_run_idx").on(t.childRunId),
  index("delegated_tasks_receiver_idx").on(t.userId, t.receiverBotId, t.createdAt),
  index("delegated_tasks_root_idx").on(t.userId, t.rootMessageId),
  index("delegated_tasks_origin_conversation_idx").on(t.originConversationId),
  index("delegated_tasks_parent_idx").on(t.parentRunId),
  index("delegated_tasks_async_pending_idx").on(t.parentRunId, t.parentSegment).where(sql`${t.mode} = 'async' and ${t.returnedAt} is null`),
  check("delegated_tasks_mode_check", sql`${t.mode} in ('sync', 'async')`),
  check("delegated_tasks_segment_check", sql`${t.parentSegment} >= 0`),
  check("delegated_tasks_turn_check", sql`${t.turn} >= 1`),
  check("delegated_tasks_depth_check", sql`${t.depth} between 1 and 2`),
]);

// ---------------------------------------------------------------------------
// Settings & audit
// ---------------------------------------------------------------------------

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: updatedAt(),
});

export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    actorId: text("actor_id").references(() => users.id, {
      onDelete: "set null",
    }),
    action: text("action").notNull(),
    target: text("target"),
    details: jsonb("details"),
    createdAt: createdAt(),
  },
  (t) => [index("audit_created_idx").on(t.createdAt)],
);

export type User = typeof users.$inferSelect;
export type AiApp = typeof aiApps.$inferSelect;
export type Conversation = typeof conversations.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type Bot = typeof bots.$inferSelect;
export type Skill = typeof skills.$inferSelect & { aliases?: string[]; pinned?: boolean; mandatory?: boolean };
export type Routine = typeof routines.$inferSelect;
export type TriggerConnection = typeof triggerConnections.$inferSelect;
export type TriggerEvent = typeof triggerEvents.$inferSelect;
export type McpServer = typeof mcpServers.$inferSelect;
export type SandboxRow = typeof sandboxes.$inferSelect;
export type UsageEvent = typeof usageEvents.$inferInsert;
export type UserCredential = typeof userCredentials.$inferSelect;
export type Attachment = typeof attachments.$inferSelect;
export type AgentRun = typeof agentRuns.$inferSelect;
export type RunEvent = typeof runEvents.$inferSelect;

// Owner-scoped, short-lived ActivityKit update-token registrations (never push-to-start tokens).
export const liveActivities = pgTable("live_activities", {
  sessionId: text("session_id").notNull().references(() => mobileSessions.id, { onDelete: "cascade" }),
  activityId: text("activity_id").notNull(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  runId: text("run_id").notNull().references(() => agentRuns.id, { onDelete: "cascade" }),
  tokenEnc: text("token_enc").notNull(),
  tokenHash: text("token_hash").notNull(),
  tokenVersion: bigint("token_version", { mode: "number" }).notNull(),
  fingerprint: text("fingerprint"),
  deliveryTimestamp: integer("delivery_timestamp").notNull().default(0),
  deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  attempts: integer("attempts").notNull().default(0),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
}, t => [primaryKey({ columns: [t.sessionId, t.activityId] }),
  uniqueIndex("live_activities_token_idx").on(t.tokenHash),
  uniqueIndex("live_activities_run_idx").on(t.sessionId, t.runId),
  index("live_activities_due_idx").on(t.nextAttemptAt),
]);

// ---------------------------------------------------------------------------
// Hermes Team Bots: definitions reuse the existing bot/audience catalog.
// Retained runtime records intentionally restrict deletion; offboarding is a tombstone.
// ---------------------------------------------------------------------------
export const hermesTeamDefinitions = pgTable('hermes_team_definitions', {
  botId: text('bot_id').primaryKey().references(() => bots.id, { onDelete: 'restrict' }),
  enabled: boolean('enabled').notNull().default(false),
  version: integer('version').notNull().default(1),
  publishedRevision: integer('published_revision').notNull().default(0),
  modelPolicy: jsonb('model_policy').$type<import('../lib/hermes-team/types').TeamModelPolicy>().notNull(),
  toolPolicy: jsonb('tool_policy').$type<import('../lib/hermes-team/types').TeamToolPolicy>().notNull().default({ capabilities: [] }),
  updatedBy: text('updated_by').notNull().references(() => users.id, { onDelete: 'restrict' }),
  createdAt: createdAt(), updatedAt: updatedAt(),
}, t => [check('hermes_team_definition_version_check', sql`${t.version} > 0 and ${t.publishedRevision} >= 0`)]);
export const hermesTeamMaintainers = pgTable('hermes_team_maintainers', {
  botId: text('bot_id').notNull().references(() => hermesTeamDefinitions.botId, { onDelete: 'restrict' }),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
}, t => [primaryKey({ columns: [t.botId, t.userId] })]);
export const hermesTeamProfiles = pgTable('hermes_team_profiles', {
  id: id(), botId: text('bot_id').notNull().references(() => hermesTeamDefinitions.botId, { onDelete: 'restrict' }),
  /** NULL for shared admin working state; members retain their server-derived owner. */
  userId: text('user_id').references(() => users.id, { onDelete: 'restrict' }),
  mode: text('mode').$type<import('../lib/hermes-team/types').TeamMode>().notNull(),
  ownerKey: text('owner_key').notNull(),
  requestId: text('request_id').notNull(),
  binding: jsonb('binding').$type<Record<string, unknown>>(),
  state: text('state').$type<import('../lib/hermes-team/types').TeamProfileState>().notNull().default('preparing'),
  installedRevision: integer('installed_revision'),
  createdAt: createdAt(), updatedAt: updatedAt(),
}, t => [uniqueIndex('hermes_team_profile_member_idx').on(t.botId, t.userId).where(sql`${t.mode} = 'member'`),
  uniqueIndex('hermes_team_profile_admin_idx').on(t.botId).where(sql`${t.mode} = 'admin'`),
  check('hermes_team_profile_mode_check', sql`(${t.mode} = 'member' and ${t.userId} is not null and ${t.ownerKey} = ${t.userId}) or (${t.mode} = 'admin' and ${t.userId} is null and ${t.ownerKey} = 'team-admin:' || ${t.botId})`),
  check('hermes_team_profile_state_check', sql`${t.state} in ('preparing','connection_needed','ready','updating','needs_attention','revoked')`)]);
export const hermesTeamChats = pgTable('hermes_team_chats', {
  conversationId: text('conversation_id').primaryKey().references(() => conversations.id, { onDelete: 'cascade' }),
  profileId: text('profile_id').notNull().references(() => hermesTeamProfiles.id, { onDelete: 'restrict' }),
  modelChoice:text('model_choice').$type<'default'|'personal'>().notNull().default('default'),
  mode: text('mode').$type<import('../lib/hermes-team/types').TeamMode>().notNull(),
}, t => [check('hermes_team_chat_model_choice_check',sql`${t.modelChoice} in ('default','personal')`),check('hermes_team_chat_mode_check', sql`${t.mode} in ('member','admin')`)]);
export const hermesTeamRevisions = pgTable('hermes_team_revisions', {
  id: id(), botId: text('bot_id').notNull().references(() => hermesTeamDefinitions.botId, { onDelete: 'restrict' }),
  revision: integer('revision').notNull(), manifestHash: text('manifest_hash').notNull(),
  /** Immutable bounded resources only; no native profile/auth/history/memory clone. */
  manifest: jsonb('manifest').$type<Record<string, unknown>>().notNull(),
  releaseNote: text('release_note').notNull(), publishedBy: text('published_by').notNull().references(() => users.id, { onDelete: 'restrict' }),
  createdAt: createdAt(),
}, t => [uniqueIndex('hermes_team_revision_idx').on(t.botId, t.revision), check('hermes_team_revision_positive_check', sql`${t.revision} > 0`)]);
export const hermesTeamCaptures = pgTable('hermes_team_captures', {
  id: id(), botId: text('bot_id').notNull().references(() => hermesTeamDefinitions.botId, { onDelete: 'restrict' }),
  capturedBy: text('captured_by').notNull().references(() => users.id, { onDelete: 'restrict' }),
  expectedRevision: integer('expected_revision').notNull(), definitionVersion: integer('definition_version').notNull(),
  manifestHash: text('manifest_hash').notNull(), manifest: jsonb('manifest').$type<Record<string, unknown>>().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(), createdAt: createdAt(),
});
export const hermesTeamResourceStates = pgTable('hermes_team_resource_states', {
  profileId: text('profile_id').notNull().references(() => hermesTeamProfiles.id, { onDelete: 'restrict' }),
  packageId: text('package_id').notNull(), installedHash: text('installed_hash'),
  override: text('override').$type<'modified' | 'deleted' | 'keep' | null>(),
  conflictRevision: integer('conflict_revision'), updatedAt: updatedAt(),
}, t => [primaryKey({ columns: [t.profileId, t.packageId] }), check('hermes_team_override_check', sql`${t.override} is null or ${t.override} in ('modified','deleted','keep')`)]);
export const hermesTeamOperations = pgTable('hermes_team_operations', {
  id: id(), botId: text('bot_id').notNull().references(() => hermesTeamDefinitions.botId, { onDelete: 'restrict' }),
  profileId: text('profile_id').references(() => hermesTeamProfiles.id, { onDelete: 'restrict' }),
  actorId: text('actor_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  requestId: text('request_id').notNull(), kind: text('kind').$type<'provision' | 'publish' | 'update' | 'revoke' | 'resolve' | 'rollback'>().notNull(),
  digest: text('digest').notNull(), state: text('state').$type<'pending' | 'complete' | 'needs_attention'>().notNull().default('pending'),
  result: jsonb('result').$type<Record<string, unknown>>(), createdAt: createdAt(), updatedAt: updatedAt(),
}, t => [uniqueIndex('hermes_team_operation_receipt_idx').on(t.botId, t.actorId, t.requestId),
  check('hermes_team_operation_kind_check', sql`${t.kind} in ('provision','publish','update','revoke','resolve','rollback')`),
  check('hermes_team_operation_state_check', sql`${t.state} in ('pending','complete','needs_attention')`)]);
export const hermesTeamRunAttribution = pgTable('hermes_team_run_attribution', {
  runId: text('run_id').primaryKey().references(() => agentRuns.id, { onDelete: 'cascade' }),
  profileId: text('profile_id').notNull().references(() => hermesTeamProfiles.id, { onDelete: 'restrict' }),
  botId: text('bot_id').notNull(), actorId: text('actor_id').notNull(),
  definitionVersion: integer('definition_version').notNull(), teamRevision: integer('team_revision'),
  mode: text('mode').$type<import('../lib/hermes-team/types').TeamMode>().notNull(),
  modelSource: text('model_source').$type<'admin' | 'personal'>().notNull(),
  /** NULL retains pre-capability historical attribution without fabricating verification evidence. */
  admission: jsonb('admission').$type<import('../lib/hermes-team/run-attribution').TeamRunAdmissionDetails>(),
}, t => [check('hermes_team_run_admission_check', sql`${t.admission} is null or (
  jsonb_typeof(${t.admission}) = 'object' and octet_length(${t.admission}::text) <= 8192
  and ${t.admission} ?& array['version','routeId','adapterId','integration','model','billing','connectionId','gatewayGrantId','evidence','purposes']
  and ${t.admission}->>'version' = '1' and ${t.admission}->>'billing' = ${t.modelSource}
  and jsonb_typeof(${t.admission}->'purposes') = 'object' and ${t.admission}->'purposes' <> '{}'::jsonb
  and ((${t.admission}->'purposes') - array['reply','learning','utility','subagent']) = '{}'::jsonb
  and (${t.admission} - array['version','routeId','adapterId','integration','model','billing','connectionId','gatewayGrantId','evidence','purposes']) = '{}'::jsonb
) is true`)]);

/** Unregistered native gateway candidates. Opaque grant hashes only; provider credentials never enter these rows. */
export const hermesTeamCandidateContexts = pgTable('hermes_team_candidate_contexts', {
  id: id(), runId: text('run_id').notNull().references(() => agentRuns.id, { onDelete: 'restrict' }),
  botId: text('bot_id').notNull().references(() => hermesTeamDefinitions.botId, { onDelete: 'restrict' }),
  profileId: text('profile_id').notNull().references(() => hermesTeamProfiles.id, { onDelete: 'restrict' }),
  actorId: text('actor_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  sessionVersion: integer('session_version').notNull(), definitionVersion: integer('definition_version').notNull(),
  teamRevision: integer('team_revision'), mode: text('mode').$type<'member' | 'admin'>().notNull(),
  modelRoute: jsonb('model_route').$type<import('../lib/hermes-team/model-policy').VerifiedTeamModelRoute>().notNull(),
  personalConnectionId: text('personal_connection_id'), personalBindingHash:text('personal_binding_hash'), bindingHash: text('binding_hash').notNull(),
  modelTokens: jsonb('model_tokens').$type<Record<import('../lib/hermes-team/model-policy').TeamModelPurpose, string>>().notNull(),
  toolTokenHash: text('tool_token_hash').notNull(), expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  /** A distinct one-use native snapshot handoff capability; never a model or tool token. */
  learningTokenHash:text('learning_token_hash'),
  workerHolder:text('worker_holder'),workerSegment:integer('worker_segment'),
  retirementState:text('retirement_state').$type<'pending'|'confirmed'|'needs_attention'>(),
  nativeStoppedAt:timestamp('native_stopped_at',{withTimezone:true}),
  revokedAt: timestamp('revoked_at', { withTimezone: true }), createdAt: createdAt(),
}, t => [uniqueIndex('hermes_team_candidate_run_idx').on(t.runId), uniqueIndex('hermes_team_candidate_profile_active_idx').on(t.profileId).where(sql`${t.revokedAt} is null`),
  check('hermes_team_candidate_mode_check', sql`${t.mode} in ('member','admin')`),
  check('hermes_team_candidate_route_bound', sql`jsonb_typeof(${t.modelRoute}) = 'object' and octet_length(${t.modelRoute}::text) <= 8192`),
  check('hermes_team_candidate_context_versions_check', sql`${t.sessionVersion} >= 0 and ${t.definitionVersion} > 0 and (${t.teamRevision} is null or ${t.teamRevision} > 0)`),
  check('hermes_team_candidate_context_hash_check', sql`${t.bindingHash} ~ '^[a-f0-9]{64}$' and ${t.toolTokenHash} ~ '^[a-f0-9]{64}$'`),
  check('hermes_team_candidate_personal_binding_check',sql`${t.personalBindingHash} is null or ${t.personalBindingHash} ~ '^[a-f0-9]{64}$'`),
  check('hermes_team_candidate_learning_hash_check',sql`${t.learningTokenHash} is null or ${t.learningTokenHash} ~ '^[a-f0-9]{64}$'`),
  check('hermes_team_candidate_retirement_check',sql`(${t.retirementState} is null or ${t.retirementState} in ('pending','confirmed','needs_attention')) and (${t.nativeStoppedAt} is null or ${t.retirementState} = 'confirmed') and (${t.workerSegment} is null or ${t.workerSegment} >= 0)`),
  check('hermes_team_candidate_context_tokens_bound', sql`jsonb_typeof(${t.modelTokens}) = 'object' and octet_length(${t.modelTokens}::text) <= 512`)]);

export const hermesTeamCandidateRequests = pgTable('hermes_team_candidate_requests', {
  id: id(), contextId: text('context_id').notNull().references(() => hermesTeamCandidateContexts.id, { onDelete: 'restrict' }),
  requestId: text('request_id').notNull(), kind: text('kind').$type<'model' | 'tool'>().notNull(),
  purpose: text('purpose').$type<import('../lib/hermes-team/model-policy').TeamModelPurpose | null>(),
  inputHash: text('input_hash').notNull(), outputReserved: integer('output_reserved').notNull().default(0),
  inputReservedBytes:integer('input_reserved_bytes').notNull().default(0),
  state: text('state').$type<'reserved' | 'running' | 'complete' | 'needs_attention'>().notNull().default('reserved'),
  /** Private bounded response replay; never exposed in rollout or maintainer views. */
  response: jsonb('response').$type<{ status: number; contentType: string; body: string }>(),
  createdAt: createdAt(), updatedAt: updatedAt(),
}, t => [uniqueIndex('hermes_team_candidate_request_idx').on(t.contextId, t.kind, t.requestId),
  check('hermes_team_candidate_request_kind_check', sql`${t.kind} in ('model','tool')`),
  check('hermes_team_candidate_request_state_check', sql`${t.state} in ('reserved','running','complete','needs_attention')`),
  check('hermes_team_candidate_request_reserve_check', sql`${t.outputReserved} between 0 and 256 and ${t.inputReservedBytes} between 0 and 64000`),
  check('hermes_team_candidate_request_hash_check', sql`${t.inputHash} ~ '^[a-f0-9]{64}$' and length(${t.requestId}) between 1 and 100`),
  check('hermes_team_candidate_request_response_bound', sql`${t.response} is null or (jsonb_typeof(${t.response}) = 'object' and octet_length(${t.response}::text) <= 12582912)`),
  check('hermes_team_candidate_request_purpose_check', sql`${t.purpose} is null or ${t.purpose} in ('reply','learning','utility','subagent')`)]);

export const hermesTeamCandidateApprovals = pgTable('hermes_team_candidate_approvals', {
  id: id(), contextId: text('context_id').notNull().references(() => hermesTeamCandidateContexts.id, { onDelete: 'restrict' }),
  inputHash: text('input_hash').notNull(), attribution: jsonb('attribution').$type<import('../lib/hermes-team/tool-policy').TeamToolAttribution>().notNull(),
  input: jsonb('input').$type<unknown>().notNull(),
  state: text('state').$type<'pending' | 'approved' | 'rejected' | 'consumed'>().notNull().default('pending'),
  requestId: text('request_id'), expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(), createdAt: createdAt(), updatedAt: updatedAt(),
}, t => [uniqueIndex('hermes_team_candidate_approval_request_idx').on(t.contextId,t.requestId),check('hermes_team_candidate_approval_state_check', sql`${t.state} in ('pending','approved','rejected','consumed')`),
  check('hermes_team_candidate_approval_attribution_bound', sql`jsonb_typeof(${t.attribution}) = 'object' and octet_length(${t.attribution}::text) <= 8192`),
  check('hermes_team_candidate_approval_input_bound', sql`octet_length(${t.input}::text) <= 128000 and ${t.inputHash} ~ '^[a-f0-9]{64}$'`)]);

/** One native final review per foreground context; private snapshot stays encrypted and actor-bound. */
export const hermesTeamLearningHandoffs=pgTable('hermes_team_learning_handoffs',{
  id:id(),sourceContextId:text('source_context_id').notNull().references(()=>hermesTeamCandidateContexts.id,{onDelete:'restrict'}),
  reviewId:text('review_id').notNull(),childRunId:text('child_run_id').references(()=>agentRuns.id,{onDelete:'restrict'}),
  actorId:text('actor_id').notNull().references(()=>users.id,{onDelete:'restrict'}),
  botId:text('bot_id').notNull().references(()=>hermesTeamDefinitions.botId,{onDelete:'restrict'}),
  profileId:text('profile_id').notNull().references(()=>hermesTeamProfiles.id,{onDelete:'restrict'}),
  sessionVersion:integer('session_version').notNull(),definitionVersion:integer('definition_version').notNull(),teamRevision:integer('team_revision'),
  mode:text('mode').$type<'member'|'admin'>().notNull(),bindingHash:text('binding_hash').notNull(),routeHash:text('route_hash').notNull(),
  snapshotHash:text('snapshot_hash').notNull(),snapshotBytes:integer('snapshot_bytes').notNull(),payloadEnc:text('payload_enc').notNull(),
  state:text('state').$type<'pending'|'queued'|'running'|'complete'|'cancelled'|'needs_attention'>().notNull().default('pending'),
  expiresAt:timestamp('expires_at',{withTimezone:true}).notNull(),createdAt:createdAt(),updatedAt:updatedAt(),
},t=>[uniqueIndex('hermes_team_learning_source_idx').on(t.sourceContextId),uniqueIndex('hermes_team_learning_review_idx').on(t.sourceContextId,t.reviewId),
  uniqueIndex('hermes_team_learning_child_idx').on(t.childRunId),
  check('hermes_team_learning_state_check',sql`${t.state} in ('pending','queued','running','complete','cancelled','needs_attention')`),
  check('hermes_team_learning_identity_check',sql`${t.mode} in ('member','admin') and ${t.sessionVersion} >= 0 and ${t.definitionVersion} > 0 and (${t.teamRevision} is null or ${t.teamRevision} > 0)`),
  check('hermes_team_learning_hash_check',sql`${t.bindingHash} ~ '^[a-f0-9]{64}$' and ${t.routeHash} ~ '^[a-f0-9]{64}$' and ${t.snapshotHash} ~ '^[a-f0-9]{64}$'`),
  check('hermes_team_learning_snapshot_check',sql`${t.snapshotBytes} between 1 and 64000 and octet_length(${t.payloadEnc}) <= 100000 and length(${t.reviewId}) = 36`),
]);

/** Distinct official plan OAuth account; never reuses native Codex user_credentials. */
export const officialPlanConnections=pgTable('official_plan_connections',{
  id:id(),userId:text('user_id').notNull().references(()=>users.id,{onDelete:'cascade'}),
  clientId:text('client_id').notNull(),hostId:text('host_id').notNull(),subject:text('subject').notNull(),
  provenance:jsonb('provenance').$type<import('@/lib/hermes-team/official-plan-provenance').OfficialPlanProvenance>(),
  selected:boolean('selected').notNull().default(true),status:text('status').$type<'active'|'needs_reauth'|'revoked'>().notNull().default('active'),
  scopes:jsonb('scopes').$type<string[]>().notNull(),expiresAt:timestamp('expires_at',{withTimezone:true}).notNull(),
  tokenBundleEnc:text('token_bundle_enc').notNull(),revision:integer('revision').notNull().default(1),
  catalog:jsonb('catalog').$type<string[]>().notNull(),catalogRevision:integer('catalog_revision').notNull(),
  catalogExpiresAt:timestamp('catalog_expires_at',{withTimezone:true}).notNull(),verifiedAt:timestamp('verified_at',{withTimezone:true}).notNull(),
  createdAt:createdAt(),updatedAt:updatedAt(),
},t=>[uniqueIndex('official_plan_selected_owner_idx').on(t.userId).where(sql`${t.selected}`),
  check('official_plan_status_check',sql`${t.status} in ('active','needs_reauth','revoked')`),
  check('official_plan_identity_bound',sql`length(${t.clientId}) between 1 and 256 and length(${t.hostId}) between 1 and 256 and length(${t.subject}) between 1 and 256`),
  check('official_plan_revision_check',sql`${t.revision} > 0 and ${t.catalogRevision} = ${t.revision}`),
  check('official_plan_payload_bound',sql`${t.tokenBundleEnc} like 'v2.%' and octet_length(${t.tokenBundleEnc}) <= 50000 and jsonb_typeof(${t.scopes}) = 'array' and octet_length(${t.scopes}::text) <= 4096 and jsonb_typeof(${t.catalog}) = 'array' and jsonb_array_length(${t.catalog}) <= 100 and octet_length(${t.catalog}::text) <= 24000`),
]);

/** Owner/session-bound one-shot loopback authorization. Secrets never appear in status APIs. */
export const chatgptCompanionAttempts = pgTable('chatgpt_companion_attempts', {
  id: text('id').primaryKey(), userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sessionVersion: integer('session_version').notNull(), hostId: text('host_id').notNull(), origin: text('origin').notNull(),
  launchHash: text('launch_hash').notNull(), returnHash: text('return_hash'), payloadEnc: text('payload_enc').notNull(),
  enableCodex: boolean('enable_codex').notNull().default(false), custodyHash: text('custody_hash'),
  state: text('state').$type<'created' | 'paired' | 'receiving' | 'complete' | 'cancelled' | 'needs_attention' | 'expired'>().notNull().default('created'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(), recoveryUntil: timestamp('recovery_until', { withTimezone: true }).notNull(),
  createdAt: createdAt(), updatedAt: updatedAt(),
}, t => [uniqueIndex('chatgpt_companion_open_owner_idx').on(t.userId).where(sql`${t.state} in ('created', 'paired', 'receiving')`),
  check('chatgpt_companion_state_check', sql`${t.state} in ('created', 'paired', 'receiving', 'complete', 'cancelled', 'needs_attention', 'expired')`),
  check('chatgpt_companion_identity_check', sql`${t.sessionVersion} >= 0 and length(${t.id}) = 36 and length(${t.hostId}) between 1 and 256 and length(${t.origin}) between 1 and 2048`),
  check('chatgpt_companion_secret_check', sql`${t.launchHash} ~ '^[a-f0-9]{64}$' and (${t.returnHash} is null or ${t.returnHash} ~ '^[a-f0-9]{64}$') and (${t.custodyHash} is null or ${t.custodyHash} ~ '^[a-f0-9]{64}$') and ${t.payloadEnc} like 'v2.%' and octet_length(${t.payloadEnc}) <= 64000`),
  check('chatgpt_companion_expiry_check', sql`${t.expiresAt} > ${t.createdAt} and ${t.expiresAt} <= ${t.createdAt} + interval '10 minutes' and ${t.recoveryUntil} >= ${t.expiresAt} and ${t.recoveryUntil} <= ${t.createdAt} + interval '1 day'`),
]);

export const officialPlanAuthAttempts=pgTable('official_plan_auth_attempts',{
  id:id(),userId:text('user_id').notNull().references(()=>users.id,{onDelete:'cascade'}),sessionVersion:integer('session_version').notNull(),
  transportId:text('transport_id').notNull(),hostId:text('host_id').notNull(),redirectUri:text('redirect_uri').notNull(),
  stateHash:text('state_hash').notNull(),returnTokenHash:text('return_token_hash').notNull(),payloadEnc:text('secret_enc').notNull(),
  expectedConnectionId:text('expected_connection_id'),expectedRevision:integer('expected_revision'),
  callbackHash:text('callback_hash'),state:text('state').$type<'pending'|'exchanging'|'complete'|'cancelled'|'needs_attention'|'expired'>().notNull().default('pending'),
  expiresAt:timestamp('expires_at',{withTimezone:true}).notNull(),createdAt:createdAt(),updatedAt:updatedAt(),
},t=>[uniqueIndex('official_plan_auth_state_idx').on(t.stateHash),
  uniqueIndex('official_plan_auth_open_owner_idx').on(t.userId).where(sql`${t.state} in ('pending','exchanging')`),
  check('official_plan_auth_state_check',sql`${t.state} in ('pending','exchanging','complete','cancelled','needs_attention','expired')`),
  check('official_plan_auth_identity_check',sql`${t.sessionVersion} >= 0 and length(${t.transportId}) between 1 and 128 and length(${t.hostId}) between 1 and 256 and length(${t.redirectUri}) <= 256 and (${t.expectedRevision} is null or ${t.expectedRevision} > 0) and ((${t.expectedConnectionId} is null) = (${t.expectedRevision} is null))`),
  check('official_plan_auth_secret_check',sql`${t.stateHash} ~ '^[a-f0-9]{64}$' and ${t.returnTokenHash} ~ '^[a-f0-9]{64}$' and (${t.callbackHash} is null or ${t.callbackHash} ~ '^[a-f0-9]{64}$') and ${t.payloadEnc} like 'v2.%' and octet_length(${t.payloadEnc}) <= 64000 and ${t.expiresAt} > ${t.createdAt} and ${t.expiresAt} <= ${t.createdAt} + interval '10 minutes'`),
]);

/** A rotating token is never exchanged twice after unknown I/O, including a new request UUID. */
export const officialPlanAuthOperations=pgTable('official_plan_auth_operations',{
  id:id(),userId:text('user_id').notNull().references(()=>users.id,{onDelete:'cascade'}),connectionId:text('connection_id').notNull().references(()=>officialPlanConnections.id,{onDelete:'cascade'}),
  sessionVersion:integer('session_version').notNull(),credentialRevision:integer('credential_revision').notNull(),
  kind:text('kind').$type<'refresh'|'revoke'>().notNull(),state:text('state').$type<'running'|'complete'|'cancelled'|'needs_attention'>().notNull().default('running'),
  createdAt:createdAt(),updatedAt:updatedAt(),
},t=>[uniqueIndex('official_plan_auth_operation_revision_idx').on(t.connectionId,t.kind,t.credentialRevision),
  check('official_plan_auth_operation_state_check',sql`${t.kind} in ('refresh','revoke') and ${t.state} in ('running','complete','cancelled','needs_attention') and ${t.sessionVersion} >= 0 and ${t.credentialRevision} > 0`),
]);

/** Dormant VM transfer receipts. No tokens, browser paths or OAuth callback codes. */
export const officialPlanTransfers=pgTable('official_plan_transfers',{
  id:id(),userId:text('user_id').notNull().references(()=>users.id,{onDelete:'cascade'}),sessionVersion:integer('session_version').notNull(),
  transportId:text('transport_id').notNull(),hostId:text('host_id').notNull(),clientId:text('client_id').notNull(),subject:text('subject').notNull(),workspaceId:text('workspace_id'),
  expectedConnectionId:text('expected_connection_id'),expectedRevision:integer('expected_revision'),
  refreshHash:text('refresh_hash'),
  state:text('state').$type<'pending'|'importing'|'complete'|'cancelled'|'needs_attention'>().notNull().default('pending'),
  expiresAt:timestamp('expires_at',{withTimezone:true}).notNull(),createdAt:createdAt(),updatedAt:updatedAt(),
},t=>[uniqueIndex('official_plan_transfer_open_owner_idx').on(t.userId).where(sql`${t.state} in ('pending','importing')`),
  uniqueIndex('official_plan_transfer_refresh_owner_idx').on(t.refreshHash),
  index('official_plan_transfer_unresolved_idx').on(t.expectedConnectionId,t.expectedRevision).where(sql`${t.state} in ('importing','needs_attention')`),
  check('official_plan_transfer_state_check',sql`${t.state} in ('pending','importing','complete','cancelled','needs_attention')`),
  check('official_plan_transfer_identity_check',sql`${t.sessionVersion} >= 0 and length(${t.transportId}) between 1 and 256 and length(${t.hostId}) between 1 and 256 and length(${t.clientId}) between 1 and 256 and length(${t.subject}) between 1 and 256 and (${t.workspaceId} is null or length(${t.workspaceId}) between 1 and 256) and ((${t.expectedConnectionId} is null) = (${t.expectedRevision} is null)) and (${t.expectedRevision} is null or ${t.expectedRevision} > 0)`),
  check('official_plan_transfer_receipt_check',sql`(${t.refreshHash} is null or ${t.refreshHash} ~ '^[a-f0-9]{64}$') and ${t.expiresAt} > ${t.createdAt} and ${t.expiresAt} <= ${t.createdAt} + interval '10 minutes'`),
]);

export type WorkspaceTemplateRow = typeof workspaceTemplates.$inferSelect;
export type WorkspaceTemplateVersionRow = typeof workspaceTemplateVersions.$inferSelect;
export type WorkspaceInstanceRow = typeof workspaceInstances.$inferSelect;
export type WorkspaceBotBindingRow = typeof workspaceBotBindings.$inferSelect;

/** One personal runtime connection per caller. Contains only account metadata; Codex owns tokens. */
export const personalCodexAccounts = pgTable('personal_codex_accounts', {
  userId: text('user_id').primaryKey().references(() => users.id),
  credentialBinding: text('credential_binding').notNull(),
  email: text('email').notNull(), workspaceId: text('workspace_id').notNull(), planType: text('plan_type').notNull(),
  connected: boolean('connected').notNull().default(true), updatedAt: updatedAt(),
}, t => [uniqueIndex('personal_codex_account_owner_idx').on(sql`lower(${t.email})`).where(sql`${t.connected}`)]);

/** Native thread lineage survives runtime replacement; chats/bots never own runtime volumes. */
export const codexThreads = pgTable('codex_threads', {
  conversationId: text('conversation_id').primaryKey().references(() => conversations.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(), binding: text('binding').notNull(), appId: text('app_id').notNull(),
  threadId: text('thread_id').notNull(), lastMessageId: text('last_message_id'),
  tokenTotals: jsonb('token_totals').$type<import('@/lib/codex/session').CodexTokenUsage>(), updatedAt: updatedAt(),
});

/** Explicit escalation choices. A decision never grants broader runtime/network permissions. */
export const codexApprovals = pgTable('codex_approvals', {
  id: text('id').primaryKey(), runId: text('run_id').notNull(), userId: text('user_id').notNull(),
  binding: text('binding').notNull(), threadId: text('thread_id').notNull(), turnId: text('turn_id').notNull(),
  decision: text('decision').$type<'decline' | 'cancel'>(), expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, t => [index('codex_approvals_run_idx').on(t.runId), check('codex_approval_decision_check', sql`${t.decision} is null or ${t.decision} in ('decline', 'cancel')`)]);

/** Native MCP App data is separate from messages, model history, search, shares and tool audit output. */
export const mcpAppInstances = pgTable('mcp_app_instances', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  botId: text('bot_id').notNull().references(() => bots.id, { onDelete: 'cascade' }),
  serverId: text('server_id').notNull().references(() => mcpServers.id, { onDelete: 'cascade' }),
  toolName: text('tool_name').notNull(), definitionHash: text('definition_hash').notNull(),
  binding: text('binding').notNull(), sessionVersion: integer('session_version').notNull(), runId: text('run_id'),
  payloadEnc: text('payload_enc').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(), createdAt: createdAt(),
}, t => [index('mcp_app_instances_conversation_idx').on(t.conversationId),
  check('mcp_app_instance_payload_bound', sql`octet_length(${t.payloadEnc}) <= 2000000`)]);

/** An approval covers one immutable input; claiming dispatch is atomic and never retried after uncertainty. */
export const mcpAppActions = pgTable('mcp_app_actions', {
  id: text('id').primaryKey(),
  instanceId: text('instance_id').notNull().references(() => mcpAppInstances.id, { onDelete: 'cascade' }),
  toolName: text('tool_name').notNull(), definitionHash: text('definition_hash').notNull(),
  input: jsonb('input').$type<Record<string, unknown>>().notNull(),
  status: text('status').$type<'pending' | 'running' | 'done' | 'denied' | 'error'>().notNull(),
  resultEnc: text('result_enc'), createdAt: createdAt(),
}, t => [index('mcp_app_actions_instance_idx').on(t.instanceId),
  check('mcp_app_action_status_check', sql`${t.status} in ('pending', 'running', 'done', 'denied', 'error')`),
  check('mcp_app_action_input_bound', sql`octet_length(${t.input}::text) <= 65536`),
  check('mcp_app_action_result_bound', sql`${t.resultEnc} is null or octet_length(${t.resultEnc}) <= 2000000`)]);


// The recovery journal has its own protocol module; re-export it into Drizzle's schema.
export { remoteHermesRecoveries } from './remote-hermes-recovery-schema';
