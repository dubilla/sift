import {
  pgTable,
  text,
  timestamp,
  varchar,
  integer,
  boolean,
  primaryKey,
  real,
  unique,
  jsonb,
  index,
} from "drizzle-orm/pg-core";
import type { ClassificationOutcome } from "../lib/services/classifier-types";

// NextAuth tables
export const users = pgTable("users", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: varchar("name", { length: 255 }),
  email: varchar("email", { length: 255 }).notNull().unique(),
  emailVerified: timestamp("emailVerified", { mode: "date" }),
  image: text("image"),
});

export const accounts = pgTable(
  "accounts",
  {
    userId: text("userId")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    provider: text("provider").notNull(),
    providerAccountId: text("providerAccountId").notNull(),
    refresh_token: text("refresh_token"),
    access_token: text("access_token"),
    expires_at: integer("expires_at"),
    token_type: text("token_type"),
    scope: text("scope"),
    id_token: text("id_token"),
    session_state: text("session_state"),
  },
  (account) => ({
    compoundKey: primaryKey({
      columns: [account.provider, account.providerAccountId],
    }),
    userIdIdx: index("idx_accounts_user_id").on(account.userId),
  })
);

export const sessions = pgTable("sessions", {
  sessionToken: text("sessionToken").primaryKey(),
  userId: text("userId")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expires: timestamp("expires", { mode: "date" }).notNull(),
});

export const mobileAuthCodes = pgTable(
  "mobile_auth_codes",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull().unique(),
    redirectUri: text("redirect_uri").notNull(),
    expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
    usedAt: timestamp("used_at", { mode: "date" }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => ({
    codeHashIdx: index("idx_mobile_auth_codes_code_hash").on(table.codeHash),
    userIdIdx: index("idx_mobile_auth_codes_user_id").on(table.userId),
  })
);

export const mobileSessions = pgTable(
  "mobile_sessions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    deviceName: text("device_name"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    lastUsedAt: timestamp("last_used_at", { mode: "date" }),
    expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
    revokedAt: timestamp("revoked_at", { mode: "date" }),
  },
  (table) => ({
    tokenHashIdx: index("idx_mobile_sessions_token_hash").on(table.tokenHash),
    userIdIdx: index("idx_mobile_sessions_user_id").on(table.userId),
  })
);

export const oauthClients = pgTable("oauth_clients", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text("name").notNull(),
  redirectUris: text("redirect_uris").array().notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
});

export const oauthConnections = pgTable(
  "oauth_connections",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    lastUsedAt: timestamp("last_used_at", { mode: "date" }),
    revokedAt: timestamp("revoked_at", { mode: "date" }),
  },
  (table) => ({
    userIdIdx: index("idx_oauth_connections_user_id").on(table.userId),
    clientIdIdx: index("idx_oauth_connections_client_id").on(table.clientId),
  })
);

export const oauthCodes = pgTable(
  "oauth_codes",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.id, { onDelete: "cascade" }),
    // Set when the code is exchanged, so a replayed code can revoke what it created.
    connectionId: text("connection_id").references(() => oauthConnections.id, {
      onDelete: "cascade",
    }),
    codeHash: text("code_hash").notNull().unique(),
    codeChallenge: text("code_challenge").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
    usedAt: timestamp("used_at", { mode: "date" }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => ({
    userIdIdx: index("idx_oauth_codes_user_id").on(table.userId),
    clientIdIdx: index("idx_oauth_codes_client_id").on(table.clientId),
  })
);

export const oauthTokens = pgTable(
  "oauth_tokens",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    connectionId: text("connection_id")
      .notNull()
      .references(() => oauthConnections.id, { onDelete: "cascade" }),
    accessTokenHash: text("access_token_hash").notNull().unique(),
    accessExpiresAt: timestamp("access_expires_at", { mode: "date" }).notNull(),
    refreshTokenHash: text("refresh_token_hash").notNull().unique(),
    refreshExpiresAt: timestamp("refresh_expires_at", { mode: "date" }).notNull(),
    refreshUsedAt: timestamp("refresh_used_at", { mode: "date" }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => ({
    connectionIdIdx: index("idx_oauth_tokens_connection_id").on(table.connectionId),
  })
);

export const verificationTokens = pgTable(
  "verificationTokens",
  {
    identifier: text("identifier").notNull(),
    token: text("token").notNull(),
    expires: timestamp("expires", { mode: "date" }).notNull(),
  },
  (verificationToken) => ({
    compositePk: primaryKey({
      columns: [verificationToken.identifier, verificationToken.token],
    }),
  })
);

export const userStats = pgTable("user_stats", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id),
  totalUnarchived: integer("total_unarchived").default(0).notNull(),
  totalUnarchivedCount: integer("total_unarchived_count").default(0).notNull(),
  lastSyncedAt: timestamp("last_synced_at"),
  lastInboxZero: timestamp("last_inbox_zero"),
  inboxZeroStreak: integer("inbox_zero_streak").default(0).notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const emails = pgTable(
  "emails",
  {
    id: text("id").primaryKey(), // Will become internal UUID in Step 5
    externalId: text("external_id").notNull().unique(), // Gmail message ID
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    threadId: text("thread_id"),
    subject: text("subject"),
    from: varchar("from", { length: 500 }).notNull(),
    to: text("to"),
    snippet: text("snippet"),
    date: timestamp("date").notNull(),
    archivedAt: timestamp("archived_at"),
    deletedAt: timestamp("deleted_at"),
    hasUnsubscribe: boolean("has_unsubscribe").default(false),
    unsubscribeUrl: text("unsubscribe_url"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    // Smart tagging metadata
    listId: text("list_id"), // List-Id header for mailing list detection
    isNoreply: boolean("is_noreply").default(false), // Sender is noreply/donotreply
    recipientCount: integer("recipient_count").default(1), // Number of recipients
    // Latest classification attempt; null attemptedAt means never attempted
    classificationAttemptedAt: timestamp("classification_attempted_at"),
    classificationOutcome: text("classification_outcome").$type<ClassificationOutcome>(),
    classificationReason: text("classification_reason"),
  },
  (table) => ({
    // Composite index for review classifications query
    // Optimizes: WHERE userId = X AND archivedAt IS NULL AND deletedAt IS NULL ORDER BY date DESC
    reviewClassificationsIdx: index("idx_emails_review_classifications").on(
      table.userId,
      table.archivedAt,
      table.deletedAt,
      table.date
    ),
    // Optimizes the latest-email-per-thread lookup in GET /api/threads
    userThreadDateIdx: index("idx_emails_user_thread_date").on(
      table.userId,
      table.threadId,
      table.date
    ),
  })
);

export const activityLog = pgTable("activity_log", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id),
  action: varchar("action", { length: 50 }).notNull(), // 'archive', 'delete', 'unsubscribe'
  emailId: text("email_id").references(() => emails.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Asana integration tables
export const asanaSettings = pgTable("asana_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  asanaUserGid: text("asana_user_gid"), // Asana user GID for task assignment
  defaultWorkspaceGid: text("default_workspace_gid"),
  defaultWorkspaceName: text("default_workspace_name"),
  defaultProjectGid: text("default_project_gid"),
  defaultProjectName: text("default_project_name"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const asanaTasks = pgTable("asana_tasks", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  emailId: text("email_id").references(() => emails.id),
  asanaTaskGid: text("asana_task_gid").notNull(),
  asanaTaskUrl: text("asana_task_url"),
  taskName: text("task_name").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// User preferences
export const userSettings = pgTable("user_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  taskManager: varchar("task_manager", { length: 20 }).default("asana").notNull(), // 'asana' | 'todoist' | 'crew'
  timezone: text("timezone"), // IANA timezone (e.g., "America/New_York"); null = use browser default
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Todoist integration tables
export const todoistSettings = pgTable("todoist_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  defaultProjectId: text("default_project_id"),
  defaultProjectName: text("default_project_name"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const todoistTasks = pgTable("todoist_tasks", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  emailId: text("email_id").references(() => emails.id),
  todoistTaskId: text("todoist_task_id").notNull(),
  todoistTaskUrl: text("todoist_task_url"),
  taskName: text("task_name").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Readwise Reader integration tables
export const readerSettings = pgTable("reader_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  accessToken: text("access_token").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Crew integration tables
export const crewSettings = pgTable("crew_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  baseUrl: text("base_url").notNull(),
  apiToken: text("api_token").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const crewTasks = pgTable("crew_tasks", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  emailId: text("email_id").references(() => emails.id),
  crewTaskId: text("crew_task_id").notNull(),
  crewTaskUrl: text("crew_task_url"),
  taskName: text("task_name").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Smart tagging tables
export const tags = pgTable(
  "tags",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    name: text("name").notNull().unique(), // 'archivable', 'quick_action', 'asana_task', 'unsubscribable'
    displayName: text("display_name").notNull(), // 'Archive', 'Quick Action', etc.
    description: text("description"), // Help text for the tag
    color: text("color"), // Tailwind color class or hex
    icon: text("icon"), // Emoji or icon identifier
    sortOrder: integer("sort_order").default(0), // For consistent UI ordering
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    // Index for filtering by tag name in review classifications
    nameIdx: index("idx_tags_name").on(table.name),
  })
);

export const emailTags = pgTable(
  "email_tags",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    emailId: text("email_id")
      .notNull()
      .references(() => emails.id, { onDelete: "cascade" }),
    tagId: text("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    source: text("source").notNull(), // 'rule' | 'llm' | 'user'
    confidence: real("confidence"), // 0-1, null for user-applied tags
    classifiedAt: timestamp("classified_at").defaultNow().notNull(),
  },
  (table) => ({
    uniqueEmailTag: unique().on(table.emailId, table.tagId),
    // Index for joining emails to emailTags
    emailIdIdx: index("idx_email_tags_email_id").on(table.emailId),
    // Index for joining tags to emailTags
    tagIdIdx: index("idx_email_tags_tag_id").on(table.tagId),
    // Index for confidence filtering (e.g., "needs review" 0.7-0.8 range)
    confidenceIdx: index("idx_email_tags_confidence").on(table.confidence),
  })
);

// Classification corrections - track user corrections for pattern learning
export const classificationCorrections = pgTable(
  "classification_corrections",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emailId: text("email_id")
      .notNull()
      .references(() => emails.id, { onDelete: "cascade" }),
    oldTagId: text("old_tag_id").references(() => tags.id, { onDelete: "set null" }),
    newTagId: text("new_tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    oldSource: text("old_source"), // 'rule' | 'llm' | 'pattern' | null
    oldConfidence: real("old_confidence"), // Previous confidence score
    correctedAt: timestamp("corrected_at").defaultNow().notNull(),
    appliedToSimilar: boolean("applied_to_similar").default(false),
    correctionContext: jsonb("correction_context"), // Email metadata snapshot
  },
  (table) => ({
    userIdx: index("idx_corrections_user").on(table.userId, table.correctedAt),
    emailIdx: index("idx_corrections_email").on(table.emailId),
    uniqueCorrection: unique("idx_corrections_unique").on(table.emailId, table.newTagId),
  })
);
