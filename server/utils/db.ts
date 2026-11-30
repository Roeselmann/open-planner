import { isAgentIcon, type AgentIcon } from '../../shared/utils/agent-icons'
import Database from 'better-sqlite3'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  ActivityKind, AppleFeedback, Attachment, Board, BoardCredentials, BoardMember, BoardRole, BoardSummary, Category, CategoryColor,
  CategorySummary, DueTicket, IntegrationProvider, JiraIntegration, JiraIssue, Label, LabelSummary, Lane, LaneSummary, Person, SyncRun, Ticket, TicketActivityEntry, TicketAuthor, TicketComment,
  LinkDisplay, LinkPreview, TicketLink, TicketLinkInput, TicketPriority, TicketRecurrence, TicketRound, RecurrenceFrequency, RoundOutcome, TicketSchedule, TicketSource, DependencyRef, SubticketRef, TicketDecision, TicketDecisionInput, TicketTodo, TicketTodoInput, TicketType, TicketTypeColor, TicketTypeIcon, TicketTypeIconName, TicketTypeRef, TicketTypeSummary, TimelineNode,
  AgentAccess, AgentAccessMode, AgentAccount, AgentGrantRole, UserAccount, UserBoardMembership, UserRole, UserStatus, Workspace, WorkspaceMember, WorkspaceRole, WorkspaceSummary
} from '../../shared/types/domain'
import type { Actor } from './actor'

/**
 * Whoever a history entry is written for: an actor, or the server itself — `system`, with
 * nobody behind it — when the calendar moves something on its own.
 */
export interface ActivityAuthor {
  principalId: string | null
  agentId: string | null
  channel: TicketActivityEntry['channel']
}

/** The calendar, as the author of what it does: a live window passing, a new round starting. */
export const SYSTEM_AUTHOR: ActivityAuthor = { principalId: null, agentId: null, channel: 'system' }
import { decisionAnswer } from '../../shared/utils/todo-progress'
import { nextRound as nextRoundOf, occurrenceOnOrBefore, reopenableRound, roundCloses } from '../../shared/utils/recurrence'
import { DEFAULT_TICKET_TYPES, DEFAULT_WORKSPACE_NAME } from '../../shared/utils/constants'
import { boardToday, daysUntil, DEFAULT_TIME_ZONE, dueLevel, liveLevel } from '../../shared/utils/due-date'
import { decryptSecret, encryptSecret, secretKeyAvailable } from './secret-box'
import { hashStoredPassword } from './password'
import { getServerConfig } from './config'

let database: Database.Database | null = null

/** Whether a `users` row is somebody who can sign in, or merely somebody we know of. */
type UserKind = 'account' | 'contact' | 'service'

/** The denormalised author columns on `tickets`, without the read-time resolution. */
export interface AuthorSnapshot {
  firstName: string
  lastName: string
  email: string
}

const schema = `
CREATE TABLE IF NOT EXISTS boards (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL,
  sync_limit INTEGER NOT NULL DEFAULT 100,
  auto_author INTEGER NOT NULL DEFAULT 1 CHECK (auto_author IN (0, 1)),
  due_warning_days INTEGER NOT NULL DEFAULT 7,
  due_alert_days INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS board_integrations (
  id TEXT PRIMARY KEY,
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('testflight', 'jira')),
  /* The settings a browser may see, as JSON. Secrets never go in here. */
  config TEXT NOT NULL DEFAULT '{}',
  /* The one secret a provider needs — a .p8, an API token — sealed by secret-box. */
  secret TEXT,
  secret_label TEXT,
  secret_updated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (board_id, provider)
);
CREATE TABLE IF NOT EXISTS lanes (
  id TEXT PRIMARY KEY,
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  position INTEGER NOT NULL,
  is_import INTEGER NOT NULL DEFAULT 0 CHECK (is_import IN (0, 1)),
  is_done INTEGER NOT NULL DEFAULT 0 CHECK (is_done IN (0, 1))
);
CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  board_id TEXT REFERENCES boards(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  color TEXT NOT NULL DEFAULT 'neutral'
);
CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  ticket_number INTEGER NOT NULL UNIQUE,
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  lane_id TEXT NOT NULL REFERENCES lanes(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL,
  priority TEXT NOT NULL CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  due_date TEXT,
  build_number TEXT,
  link TEXT,
  cover_attachment_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('manual', 'testflight_screenshot', 'testflight_crash', 'jira_issue')),
  external_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  category_id TEXT REFERENCES categories(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS labels (
  id TEXT PRIMARY KEY,
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE
);
CREATE TABLE IF NOT EXISTS ticket_labels (
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  label_id TEXT NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
  PRIMARY KEY (ticket_id, label_id)
);
CREATE TABLE IF NOT EXISTS ticket_todos (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
  position INTEGER NOT NULL,
  UNIQUE (ticket_id, position)
);
CREATE TABLE IF NOT EXISTS apple_feedback (
  ticket_id TEXT PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
  feedback_type TEXT NOT NULL CHECK (feedback_type IN ('screenshot', 'crash')),
  comment TEXT,
  tester_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  device_model TEXT,
  os_version TEXT,
  locale TEXT,
  build_id TEXT,
  build_version TEXT,
  build_bundle_id TEXT,
  source_created_at TEXT NOT NULL,
  raw_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jira_issues (
  ticket_id TEXT PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
  issue_id TEXT NOT NULL,
  issue_key TEXT NOT NULL,
  project_key TEXT,
  issue_type TEXT,
  status TEXT,
  status_category TEXT,
  jira_priority TEXT,
  reporter_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reporter_name TEXT,
  assignee_name TEXT,
  url TEXT NOT NULL,
  labels_json TEXT NOT NULL DEFAULT '[]',
  source_created_at TEXT NOT NULL,
  source_updated_at TEXT,
  raw_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('screenshot', 'crashlog', 'file')),
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  relative_path TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE COLLATE NOCASE,
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  kind TEXT NOT NULL DEFAULT 'account' CHECK (kind IN ('account', 'contact')),
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  status TEXT CHECK (status IS NULL OR status IN ('invited', 'active', 'disabled')),
  session_version INTEGER NOT NULL DEFAULT 1,
  invite_token_hash TEXT,
  invite_expires_at TEXT,
  anonymized_at TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE TABLE IF NOT EXISTS board_members (
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'editor' CHECK (role IN ('admin', 'editor', 'viewer')),
  -- Whether this membership may be worked through a token — the API, or an agent over MCP.
  -- Another axis than the role, not a rank above it: it says how somebody may act, not how much.
  may_automate INTEGER NOT NULL DEFAULT 0,
  added_at TEXT NOT NULL,
  PRIMARY KEY (board_id, user_id)
);
CREATE TABLE IF NOT EXISTS ticket_comments (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ticket_activity (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_runs (
  id TEXT PRIMARY KEY,
  board_id TEXT REFERENCES boards(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'testflight',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'partial', 'failed')),
  imported_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_feedback_created ON apple_feedback(source_created_at);
CREATE INDEX IF NOT EXISTS idx_attachments_ticket ON attachments(ticket_id);
CREATE INDEX IF NOT EXISTS idx_ticket_todos_ticket ON ticket_todos(ticket_id, position);
`

// Indexes over columns that only exist once `ensureBoards` has run.
const boardIndexes = `
CREATE INDEX IF NOT EXISTS idx_sync_runs_board_started ON sync_runs(board_id, started_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_lanes_board_import ON lanes(board_id) WHERE is_import = 1;
CREATE INDEX IF NOT EXISTS idx_lanes_board ON lanes(board_id, position);
CREATE INDEX IF NOT EXISTS idx_tickets_board ON tickets(board_id, archived_at, lane_id, position);
CREATE INDEX IF NOT EXISTS idx_tickets_category ON tickets(category_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_ticket_number ON tickets(ticket_number);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_external ON tickets(board_id, external_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_board_name ON categories(board_id, name COLLATE NOCASE);
`

// Kept out of `boardIndexes`, which `ensureBoards` execs while tickets still name people
// by email — the columns these cover do not exist until `ensurePersonIdentity` has run.
const personIndexes = `
CREATE INDEX IF NOT EXISTS idx_users_kind ON users(kind);
CREATE INDEX IF NOT EXISTS idx_tickets_assignee ON tickets(board_id, assignee_id);
CREATE INDEX IF NOT EXISTS idx_tickets_author ON tickets(board_id, author_id);
`

// Kept out of `boardIndexes`, which `ensureBoards` execs before labels are board-scoped.
const labelIndexes = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_labels_board_name ON labels(board_id, name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_ticket_labels_label ON ticket_labels(label_id);
`

/** How many of the newest feedback submissions a sync looks at, per feedback type. */
export const DEFAULT_SYNC_LIMIT = 100

/** How many days ahead of its due date a card turns orange, and red: a week, and the day before. */
export const DEFAULT_DUE_WARNING_DAYS = 7
export const DEFAULT_DUE_ALERT_DAYS = 1

/** The type a board's imports land with unless somebody picks another: the plain "Ticket". */
export const DEFAULT_IMPORT_TYPE_NAME = 'Ticket'

/** The lane set every board starts with. The first entry is the canonical import lane. */
const defaultLanes: Array<{ name: string; isImport: boolean; isDone?: boolean }> = [
  { name: 'Import', isImport: true },
  { name: 'Backlog', isImport: false },
  { name: 'Open', isImport: false },
  { name: 'Question', isImport: false },
  { name: 'In Progress', isImport: false },
  { name: 'Done', isImport: false, isDone: true },
]

/** The lane a brand-new board created from the UI starts with. */
const newBoardLanes: Array<{ name: string; isImport: boolean; isDone?: boolean }> = [
  { name: 'Import', isImport: true },
  { name: 'Backlog', isImport: false },
  { name: 'In Progress', isImport: false },
  { name: 'Done', isImport: false, isDone: true },
]

/** Maps the retired `tickets.status` enum onto the seeded default lanes. */
const legacyStatusLaneNames: Record<string, string> = {
  import: 'Import',
  backlog: 'Backlog',
  open: 'Open',
  question: 'Question',
  in_progress: 'In Progress',
  done: 'Done',
}

/** Runs `work` in one transaction: everything it writes lands, or none of it. */
export function atomically<T>(work: () => T): T {
  return getDb().transaction(work)()
}

export function getDb() {
  if (database) return database
  const path = process.env.DATABASE_PATH || './data/open-bugster.sqlite'
  mkdirSync(dirname(path), { recursive: true })
  database = new Database(path)
  database.pragma('journal_mode = WAL')
  database.pragma('foreign_keys = ON')
  database.pragma('busy_timeout = 5000')
  // Out of the way of the migrations below: a table rebuild that renames a table a view
  // reads from fails while the view exists. `ensureAgentGrants` puts it back at the end.
  database.exec('DROP VIEW IF EXISTS board_access')
  database.exec(schema)
  ensureQuestionStatus(database)
  ensureTicketCategory(database)
  ensureImportStatus(database)
  ensureTicketComment(database)
  ensureTicketNumber(database)
  ensureTicketBuildNumber(database)
  ensureManualAttachmentKind(database)
  ensureTicketTodos(database)
  ensureBoards(database)
  ensureLabelBoard(database)
  database.exec(labelIndexes)
  ensureLanesWithoutColor(database)
  ensureCategoryColor(database)
  ensureBoardSyncLimit(database)
  // Ahead of the comment-thread migration, which reads `tickets.author_email`.
  ensureTicketAuthor(database, configuredAdminAuthor())
  const seededOwner = ensureUsers(database, configuredOwnerSeed())
  if (seededOwner && !process.env.APP_PASSWORD_HASH?.trim() && process.env.APP_ADMIN_PASSWORD?.trim()) {
    console.info('[open-planner] Owner account seeded from APP_ADMIN_PASSWORD. The variable is never read again — you can remove it now.')
  }
  warnWhenNobodyCanSignIn(database)
  ensureTicketAssignee(database)
  ensureTicketCommentThread(database)
  ensureActivityLog(database)
  ensureBoardAutoAuthor(database)
  ensureBoardDescription(database)
  ensureBoardDueWarnings(database)
  ensureLaneDone(database)
  // Last of the email-era migrations: every one above still speaks in email columns.
  ensurePersonIdentity(database)
  // From here on, person ids only.
  // After the person-id rebuild, which lists the ticket columns by hand and would drop a newer one.
  ensureTicketLink(database)
  ensureTicketCoverAttachment(database)
  ensureActorContext(database)
  ensureAuditLog(database)
  // Before `personIndexes` below, which puts `idx_users_kind` back after the table rebuild.
  ensureServiceIdentities(database)
  ensureApiTokens(database)
  // After `ensureApiTokens`: an OAuth connection is an API token that a client keeps fresh.
  ensureOAuth(database)
  ensureIdempotencyKeys(database)
  ensureWebhooks(database)
  ensureBoardMemberAutomation(database)
  ensureWorkspaces(database)
  ensureWorkspaceDescription(database)
  ensureWorkspaceTimeZone(database)
  ensureTicketTypes(database)
  // After `ensureTicketTypes`: the column references the table that migration creates.
  ensureBoardImportType(database)
  // The import sources grow beyond TestFlight: credentials move off the board row, runs and
  // tickets learn which provider they came from. Before `boardIndexes`, which the tickets
  // rebuild below would otherwise have to put back itself.
  ensureBoardIntegrations(database)
  ensureSyncRunProvider(database)
  ensureTicketSourceJira(database)
  // After every rebuild of `tickets`: the copy reads the old column, and the table hangs off it.
  ensureTicketLinks(database)
  ensureTicketCardImages(database)
  // After every rebuild of `tickets` too, for the same reason.
  ensureUploadSlots(database)
  // After every rebuild of `tickets` as well: the new column points into that table.
  ensureTodoSubtickets(database)
  ensureTodoDecisions(database)
  // Agents (service identities) say what they are for; people leave it empty.
  ensureUserDescription(database)
  ensureUserAvatars(database)
  // After every table it reads from: the view joins boards, users and both kinds of grant.
  ensureAgentGrants(database)
  // After every rebuild of `tickets`: a plain column the rebuilds above do not know about.
  ensureTicketStartDate(database)
  ensureTicketLiveWindow(database)
  ensureLaneLive(database)
  ensureTicketDependencies(database)
  ensureTicketSchedule(database)
  ensureTicketTimes(database)
  ensureTicketStrictOrder(database)
  ensureTicketRecurrence(database)
  // Not in `boardIndexes`: that block also runs inside `ensureBoards`, before an upgrading
  // database has been given the ticket_activity table. Serves the board-wide digest query.
  database.exec('CREATE INDEX IF NOT EXISTS idx_ticket_activity_created ON ticket_activity(created_at DESC)')
  database.exec(boardIndexes)
  database.exec(personIndexes)
  clearImportedDescriptions(database)
  restoreImportedTitles(database)
  database.pragma('optimize')
  return database
}

/** Only ever used to backfill the author snapshot on tickets that predate accounts. */
function configuredAdminAuthor(): AuthorSnapshot | null {
  const firstName = process.env.APP_ADMIN_FIRST_NAME?.trim() || ''
  const lastName = process.env.APP_ADMIN_LAST_NAME?.trim() || ''
  const email = process.env.APP_ADMIN_EMAIL?.trim() || ''
  return firstName && lastName && email ? { firstName, lastName, email } : null
}

/**
 * The bootstrap credential comes in one of two shapes: APP_PASSWORD_HASH for operators
 * who never want the password on disk, and plain APP_ADMIN_PASSWORD for everyone else,
 * hashed here at the moment of seeding. The hash wins when both are set, so a leftover
 * plain password cannot silently replace a deliberately provided hash.
 */
function configuredOwnerPasswordHash(): string {
  const hash = process.env.APP_PASSWORD_HASH?.trim() || ''
  if (hash) return hash
  const password = process.env.APP_ADMIN_PASSWORD?.trim() || ''
  if (!password) return ''
  if (password.length < 12) {
    console.warn('[open-planner] APP_ADMIN_PASSWORD has fewer than 12 characters and was ignored. Choose a longer password and restart.')
    return ''
  }
  return hashStoredPassword(password)
}

/**
 * The bootstrap identity, read once on first start to seed the owner account. After that
 * the `users` table is the only source of truth and these variables are ignored.
 */
function configuredOwnerSeed(): OwnerSeed | null {
  const passwordHash = configuredOwnerPasswordHash()
  if (!passwordHash) return null
  const username = process.env.APP_USERNAME?.trim() || 'admin'
  return {
    email: (process.env.APP_ADMIN_EMAIL?.trim() || `${username}@localhost`).toLowerCase(),
    firstName: process.env.APP_ADMIN_FIRST_NAME?.trim() || username,
    lastName: process.env.APP_ADMIN_LAST_NAME?.trim() || '',
    passwordHash,
  }
}

/**
 * How many rows can actually sign in. Contacts share the table with accounts, so a bare
 * `COUNT(*)` would read an imported TestFlight tester as a provisioned instance and skip
 * seeding the owner. Tolerates the pre-`kind` shape, since this runs mid-migration.
 */
function countAccountRows(db: Database.Database): number {
  const scoped = tableColumns(db, 'users').has('kind') ? " WHERE kind = 'account'" : ''
  return (db.prepare(`SELECT COUNT(*) AS value FROM users${scoped}`).get() as { value: number }).value
}

/**
 * A first start without a bootstrap credential seeds no owner, and the login page then
 * rejects every attempt with the same deliberately vague message. Say so on the console
 * rather than leaving the operator to guess why their password does not work.
 */
function warnWhenNobodyCanSignIn(db: Database.Database) {
  if (countAccountRows(db) > 0) return
  console.warn('[open-planner] No account exists yet, so nobody can sign in: neither APP_ADMIN_PASSWORD nor APP_PASSWORD_HASH is set.')
  console.warn('[open-planner] Set APP_ADMIN_EMAIL and APP_ADMIN_PASSWORD (12+ characters) in .env or the environment, then restart.')
}

/**
 * Everybody in `users`, by id. `hydrateTicket` runs once per row, so reading a person per
 * ticket would add an N+1 on top of the sub-queries it already makes; every write to
 * `users` drops the cache instead.
 */
let directoryCache: Map<string, Person> | null = null

function personDirectory(): Map<string, Person> {
  if (directoryCache) return directoryCache
  const rows = getDb().prepare(`
    SELECT u.id, u.email, u.first_name, u.last_name, u.kind, u.status, u.anonymized_at, u.icon, a.updated_at AS avatar_at
    FROM users u LEFT JOIN user_avatars a ON a.user_id = u.id
  `).all() as Array<{
    id: string; email: string | null; first_name: string; last_name: string; kind: UserKind; status: UserStatus | null; anonymized_at: string | null
    icon: string | null; avatar_at: string | null
  }>
  directoryCache = new Map(rows.map(row => [row.id, {
    id: row.id,
    email: row.email,
    firstName: row.first_name,
    lastName: row.last_name,
    isAccount: row.kind === 'account',
    isService: row.kind === 'service',
    status: row.status,
    anonymizedAt: row.anonymized_at,
    avatarUrl: avatarUrlFor(row.id, row.avatar_at),
    icon: row.kind === 'service' && isAgentIcon(row.icon) ? row.icon : null,
  }]))
  return directoryCache
}

/** Versioned by the upload time, so the image can be cached for good and a new one still shows. */
function avatarUrlFor(id: string, updatedAt: string | null): string | null {
  return updatedAt ? `/api/avatars/${id}?v=${encodeURIComponent(updatedAt)}` : null
}

/** How somebody is drawn, from the directory, for the lists that are built by their own query. */
export function avatarOf(id: string): { avatarUrl: string | null; icon: AgentIcon | null } {
  const person = personById(id)
  return { avatarUrl: person?.avatarUrl ?? null, icon: person?.icon ?? null }
}

export function getUserAvatar(id: string): { mime: string; data: Buffer; updatedAt: string } | null {
  const row = getDb().prepare('SELECT mime, data, updated_at AS updatedAt FROM user_avatars WHERE user_id = ?').get(id) as { mime: string; data: Buffer; updatedAt: string } | undefined
  return row || null
}

/** The photo a portrait was cut from and where the cut sits, for moving it later. */
export function getUserAvatarSource(id: string): { original: Buffer; position: number } | null {
  const row = getDb().prepare('SELECT original, position FROM user_avatars WHERE user_id = ? AND original IS NOT NULL').get(id) as { original: Buffer; position: number | null } | undefined
  return row ? { original: row.original, position: row.position ?? 0.5 } : null
}

export function setUserAvatar(id: string, mime: string, data: Buffer, source?: { original: Buffer; position: number }): void {
  getDb().prepare(`
    INSERT INTO user_avatars (user_id, mime, data, updated_at, original, position) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at,
      original = excluded.original, position = excluded.position
  `).run(id, mime, data, new Date().toISOString(), source?.original ?? null, source?.position ?? null)
  invalidateUserDirectory()
}

export function removeUserAvatar(id: string): boolean {
  const changed = getDb().prepare('DELETE FROM user_avatars WHERE user_id = ?').run(id).changes
  if (changed) invalidateUserDirectory()
  return changed > 0
}

export function invalidateUserDirectory() {
  directoryCache = null
}

/**
 * The person a stored id points at. Null only where the column itself is null — a ticket
 * whose person was hard-deleted, or an entry that never had one.
 */
export function personById(id: string | null | undefined): Person | null {
  return id ? personDirectory().get(id) || null : null
}

/** The id an address belongs to, creating a contact row when nobody holds it yet. */
export function upsertContactByEmail(email: string, name?: { firstName?: string | null; lastName?: string | null }): string {
  const normalised = email.trim().toLowerCase()
  const existing = getDb().prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE').get(normalised) as { id: string } | undefined
  if (existing) return existing.id
  const id = randomUUID()
  getDb().prepare(`
    INSERT INTO users (id, email, first_name, last_name, kind, role, status, created_at)
    VALUES (?, ?, ?, ?, 'contact', 'member', NULL, ?)
  `).run(id, normalised, name?.firstName || '', name?.lastName || '', new Date().toISOString())
  invalidateUserDirectory()
  return id
}

/** The activity payload keys whose value is a person id rather than a plain value. */
const personPayloadKeys: Partial<Record<ActivityKind, string[]>> = {
  assigned: ['from', 'to'],
  unassigned: ['from', 'to'],
  author: ['from', 'to'],
}

/** Quotes a value as a SQL string literal for statements that cannot be parameterised. */
function sqlText(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function tableColumns(db: Database.Database, table: string): Set<string> {
  return new Set((db.pragma(`table_info(${table})`) as Array<{ name: string }>).map(column => column.name))
}

/**
 * The migrations below predate boards and all inspect the retired `tickets.status`
 * column. Once `ensureBoards` has replaced it with `lane_id` they would misread the
 * schema and rebuild the table again, so every one of them stops here.
 */
function alreadyOnLanes(db: Database.Database): boolean {
  return tableColumns(db, 'tickets').has('lane_id')
}

/**
 * The same stop sign for the migrations that predate `ensurePersonIdentity`. Those add the
 * very email columns it replaces with user ids, so on a converted database — including
 * every fresh one, which `schema` already creates in the target shape — they must not run.
 */
function alreadyOnPersonIds(db: Database.Database): boolean {
  return tableColumns(db, 'tickets').has('author_id')
}

export function ensureQuestionStatus(db: Database.Database) {
  if (alreadyOnLanes(db)) return false
  const table = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'tickets'").get() as { sql: string } | undefined
  if (!table || table.sql.includes("'question'")) return false

  db.exec('CREATE TABLE IF NOT EXISTS categories (id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE)')
  const hasCategory = tableColumns(db, 'tickets').has('category_id')
  const hasComment = tableColumns(db, 'tickets').has('comment')
  db.pragma('foreign_keys = OFF')
  try {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE tickets_migration (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        comment TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('backlog', 'open', 'question', 'in_progress', 'done')),
        position INTEGER NOT NULL,
        priority TEXT NOT NULL CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
        due_date TEXT,
        source TEXT NOT NULL CHECK (source IN ('manual', 'testflight_screenshot', 'testflight_crash')),
        external_id TEXT UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        category_id TEXT REFERENCES categories(id) ON DELETE SET NULL
      );
      INSERT INTO tickets_migration (id, title, description, comment, status, position, priority, due_date, source, external_id, created_at, updated_at, archived_at, category_id)
      SELECT id, title, description, ${hasComment ? 'comment' : "''"}, status, position, priority, due_date, source, external_id, created_at, updated_at, archived_at, ${hasCategory ? 'category_id' : 'NULL'} FROM tickets;
      DROP TABLE tickets;
      ALTER TABLE tickets_migration RENAME TO tickets;
      COMMIT;
    `)
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw error
  } finally {
    db.pragma('foreign_keys = ON')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_tickets_category ON tickets(category_id)')
  const foreignKeyErrors = db.pragma('foreign_key_check') as unknown[]
  if (foreignKeyErrors.length) throw new Error('The SQLite migration created invalid foreign keys.')
  return true
}

export function ensureTicketCategory(db: Database.Database) {
  if (alreadyOnLanes(db)) return false
  db.exec('CREATE TABLE IF NOT EXISTS categories (id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE)')
  const hasCategory = tableColumns(db, 'tickets').has('category_id')
  if (!hasCategory) db.exec('ALTER TABLE tickets ADD COLUMN category_id TEXT REFERENCES categories(id) ON DELETE SET NULL')
  db.exec('CREATE INDEX IF NOT EXISTS idx_tickets_category ON tickets(category_id)')
  return !hasCategory
}

export function ensureImportStatus(db: Database.Database) {
  if (alreadyOnLanes(db)) return false
  const table = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'tickets'").get() as { sql: string } | undefined
  if (!table || table.sql.includes("'import'")) return false

  const hasCategory = tableColumns(db, 'tickets').has('category_id')
  const hasComment = tableColumns(db, 'tickets').has('comment')
  db.pragma('foreign_keys = OFF')
  try {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE tickets_migration (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        comment TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('import', 'backlog', 'open', 'question', 'in_progress', 'done')),
        position INTEGER NOT NULL,
        priority TEXT NOT NULL CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
        due_date TEXT,
        source TEXT NOT NULL CHECK (source IN ('manual', 'testflight_screenshot', 'testflight_crash')),
        external_id TEXT UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        category_id TEXT REFERENCES categories(id) ON DELETE SET NULL
      );
      INSERT INTO tickets_migration (id, title, description, comment, status, position, priority, due_date, source, external_id, created_at, updated_at, archived_at, category_id)
      SELECT id, title, description, ${hasComment ? 'comment' : "''"},
        CASE
          WHEN status = 'backlog' AND archived_at IS NULL AND source IN ('testflight_screenshot', 'testflight_crash') THEN 'import'
          ELSE status
        END,
        position, priority, due_date, source, external_id, created_at, updated_at, archived_at, ${hasCategory ? 'category_id' : 'NULL'}
      FROM tickets;
      DROP TABLE tickets;
      ALTER TABLE tickets_migration RENAME TO tickets;
      WITH ranked AS (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY status ORDER BY position, created_at, id) - 1 AS next_position
        FROM tickets
        WHERE archived_at IS NULL AND status IN ('import', 'backlog')
      )
      UPDATE tickets
      SET position = (SELECT next_position FROM ranked WHERE ranked.id = tickets.id)
      WHERE id IN (SELECT id FROM ranked);
      COMMIT;
    `)
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw error
  } finally {
    db.pragma('foreign_keys = ON')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_tickets_category ON tickets(category_id)')
  const foreignKeyErrors = db.pragma('foreign_key_check') as unknown[]
  if (foreignKeyErrors.length) throw new Error('The SQLite migration created invalid foreign keys.')
  return true
}

export function ensureTicketComment(db: Database.Database) {
  if (alreadyOnLanes(db)) return false
  const hasComment = tableColumns(db, 'tickets').has('comment')
  if (!hasComment) db.exec("ALTER TABLE tickets ADD COLUMN comment TEXT NOT NULL DEFAULT ''")
  return !hasComment
}

export function ensureTicketTodos(db: Database.Database) {
  const existed = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'ticket_todos'").get())
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticket_todos (
      id TEXT PRIMARY KEY,
      ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
      position INTEGER NOT NULL,
      UNIQUE (ticket_id, position)
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_todos_ticket ON ticket_todos(ticket_id, position);
  `)
  return !existed
}

/**
 * Lets a to-do stand for a ticket of its own — a subticket, on this board or another one of
 * the workspace. Such a row reads its title and whether it is done from that ticket; deleting
 * the subticket takes the row with it.
 */
export function ensureTodoSubtickets(db: Database.Database) {
  if (tableColumns(db, 'ticket_todos').has('subticket_id')) return false
  db.transaction(() => {
    db.exec('ALTER TABLE ticket_todos ADD COLUMN subticket_id TEXT REFERENCES tickets(id) ON DELETE CASCADE')
    db.exec('CREATE INDEX IF NOT EXISTS idx_ticket_todos_subticket ON ticket_todos(subticket_id) WHERE subticket_id IS NOT NULL')
  })()
  return true
}

/**
 * Lets a to-do be a decision: a question with answers to pick from. The question is the row's
 * text, the rest one JSON column; who decided and when sit beside it for the history.
 */
export function ensureTodoDecisions(db: Database.Database) {
  if (tableColumns(db, 'ticket_todos').has('decision')) return false
  db.transaction(() => {
    db.exec('ALTER TABLE ticket_todos ADD COLUMN decision TEXT')
    db.exec('ALTER TABLE ticket_todos ADD COLUMN decided_by TEXT REFERENCES users(id) ON DELETE SET NULL')
    db.exec('ALTER TABLE ticket_todos ADD COLUMN decided_at TEXT')
  })()
  return true
}

export function ensureUserDescription(db: Database.Database) {
  if (tableColumns(db, 'users').has('description')) return false
  db.exec("ALTER TABLE users ADD COLUMN description TEXT NOT NULL DEFAULT ''")
  return true
}

/** A portrait per person, and an icon per agent. The image lives in its own table, out of `SELECT *`. */
export function ensureUserAvatars(db: Database.Database) {
  if (!tableColumns(db, 'users').has('icon')) db.exec('ALTER TABLE users ADD COLUMN icon TEXT')
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_avatars (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      mime TEXT NOT NULL,
      data BLOB NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)
  // The photo the portrait was cut from, and where along its long side the circle sits, so
  // the cut can be moved later without uploading again. Null for portraits from before this.
  const columns = tableColumns(db, 'user_avatars')
  if (!columns.has('original')) db.exec('ALTER TABLE user_avatars ADD COLUMN original BLOB')
  if (!columns.has('position')) db.exec('ALTER TABLE user_avatars ADD COLUMN position REAL')
  // A portrait from before the original was kept is its own original: the editor then opens
  // on it rather than on a file picker, and says why there is nothing to move.
  db.exec('UPDATE user_avatars SET original = data, position = 0.5 WHERE original IS NULL')
}

/**
 * How an agent reaches boards beyond the ones it was added to by hand: every board of a
 * workspace, or every board of the instance (`workspace_id` null), at one role. People have
 * no such grant — for them a board membership stays a deliberate, per-board decision.
 *
 * `board_access` is what every read of "who is on this board" goes through: the explicit
 * memberships plus the boards an agent's grants open, one row per board and person, the
 * higher role winning. Recreated on every start so its definition can change with the code.
 */
export function ensureAgentGrants(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_grants (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_grants_scope ON agent_grants(user_id, COALESCE(workspace_id, '*'));
    DROP VIEW IF EXISTS board_access;
    CREATE VIEW board_access AS
    SELECT board_id, user_id, role, may_automate, added_at, via FROM (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY board_id, user_id
        ORDER BY CASE role WHEN 'admin' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END DESC,
                 CASE via WHEN 'board' THEN 0 WHEN 'workspace' THEN 1 ELSE 2 END
      ) AS rank
      FROM (
        SELECT board_id, user_id, role, may_automate, added_at, 'board' AS via FROM board_members
        UNION ALL
        SELECT b.id, g.user_id, g.role, 1, g.created_at,
               CASE WHEN g.workspace_id IS NULL THEN 'instance' ELSE 'workspace' END
        FROM agent_grants g
        JOIN users u ON u.id = g.user_id AND u.kind = 'service'
        JOIN boards b ON g.workspace_id IS NULL OR b.workspace_id = g.workspace_id
      )
    )
    WHERE rank = 1;
  `)
}

export function ensureTicketNumber(db: Database.Database) {
  const hasTicketNumber = tableColumns(db, 'tickets').has('ticket_number')
  if (!hasTicketNumber) db.exec('ALTER TABLE tickets ADD COLUMN ticket_number INTEGER')

  const missing = db.prepare(`
    SELECT id
    FROM tickets
    WHERE ticket_number IS NULL
    ORDER BY created_at, id
  `).all() as Array<{ id: string }>

  if (missing.length) {
    const highest = (db.prepare('SELECT COALESCE(MAX(ticket_number), 0) AS value FROM tickets').get() as { value: number }).value
    const assign = db.prepare('UPDATE tickets SET ticket_number = ? WHERE id = ?')
    db.transaction(() => missing.forEach((ticket, index) => assign.run(highest + index + 1, ticket.id)))()
  }

  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_ticket_number ON tickets(ticket_number)')
  return !hasTicketNumber
}

export function ensureTicketAuthor(db: Database.Database, author: AuthorSnapshot | null = null) {
  if (alreadyOnPersonIds(db)) return false
  const columns = tableColumns(db, 'tickets')
  const authorColumns: Array<[string, string]> = [
    ['author_first_name', 'TEXT'],
    ['author_last_name', 'TEXT'],
    ['author_email', 'TEXT'],
  ]
  const missingColumns = authorColumns.filter(([name]) => !columns.has(name))

  for (const [name, type] of missingColumns) db.exec(`ALTER TABLE tickets ADD COLUMN ${name} ${type}`)

  if (author && columns.has('source')) {
    db.prepare(`
      UPDATE tickets
      SET author_first_name = COALESCE(author_first_name, ?),
          author_last_name = COALESCE(author_last_name, ?),
          author_email = COALESCE(author_email, ?)
      WHERE source = 'manual'
        AND (author_first_name IS NULL OR author_last_name IS NULL OR author_email IS NULL)
    `).run(author.firstName, author.lastName, author.email)
  }

  return missingColumns.length > 0
}

export function ensureTicketBuildNumber(db: Database.Database) {
  const hasBuildNumber = tableColumns(db, 'tickets').has('build_number')
  if (!hasBuildNumber) db.exec('ALTER TABLE tickets ADD COLUMN build_number TEXT')
  return !hasBuildNumber
}

/**
 * The image a ticket's card shows, picked by a person. No foreign key: a pick that names a
 * deleted attachment simply reads as no pick. After the rebuilds, like the link.
 */
export function ensureTicketCoverAttachment(db: Database.Database) {
  const hasCover = tableColumns(db, 'tickets').has('cover_attachment_id')
  if (!hasCover) db.exec('ALTER TABLE tickets ADD COLUMN cover_attachment_id TEXT')
  return !hasCover
}

/**
 * The pictures a ticket's card shows, as a JSON list of attachment and link ids; NULL while
 * nobody picked. Takes over from `cover_attachment_id`, whose one pick becomes a list of one.
 * That column is still written alongside, for an instance rolled back to a version that knew
 * only the one. No foreign keys, like the cover: a pick whose picture is gone reads as unpicked.
 */
export function ensureTicketCardImages(db: Database.Database) {
  if (tableColumns(db, 'tickets').has('card_images')) return false
  db.transaction(() => {
    db.exec('ALTER TABLE tickets ADD COLUMN card_images TEXT')
    db.exec('UPDATE tickets SET card_images = json_array(cover_attachment_id) WHERE cover_attachment_id IS NOT NULL')
  })()
  return true
}

/** An optional reference elsewhere on every ticket. After the rebuilds that list columns by hand. */
export function ensureTicketLink(db: Database.Database) {
  const hasLink = tableColumns(db, 'tickets').has('link')
  if (!hasLink) db.exec('ALTER TABLE tickets ADD COLUMN link TEXT')
  return !hasLink
}

/**
 * A ticket's links, any number of them, each with what its page said about itself. Takes
 * over from `tickets.link`, which is copied in once and then left alone — never read again,
 * but still there for an instance rolled back to a version that knew only the one. A copied
 * link stays the plain address it always was until somebody asks for its preview.
 *
 * The thumbnail lives beside the ticket's attachments; `preview_image` is its path relative
 * to the attachment root.
 */
export function ensureTicketLinks(db: Database.Database) {
  const existed = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'ticket_links'").get())
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticket_links (
      id TEXT PRIMARY KEY,
      ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      display TEXT NOT NULL DEFAULT 'text' CHECK (display IN ('preview', 'text')),
      position INTEGER NOT NULL,
      preview_status TEXT NOT NULL DEFAULT 'pending' CHECK (preview_status IN ('pending', 'ready', 'none')),
      preview_title TEXT,
      preview_description TEXT,
      preview_site TEXT,
      preview_image TEXT,
      preview_fetched_at TEXT,
      UNIQUE (ticket_id, position)
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_links_ticket ON ticket_links(ticket_id, position);
  `)
  if (existed) return false
  db.prepare(`
    INSERT INTO ticket_links (id, ticket_id, url, display, position, preview_status)
    SELECT lower(hex(randomblob(16))), id, link, 'text', 0, 'pending'
    FROM tickets WHERE link IS NOT NULL AND trim(link) != ''
  `).run()
  return true
}

export function ensureManualAttachmentKind(db: Database.Database) {
  const table = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'attachments'").get() as { sql: string } | undefined
  if (!table || table.sql.includes("'file'")) return false
  db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE attachments_migration (
      id TEXT PRIMARY KEY,
      ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('screenshot', 'crashlog', 'file')),
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      relative_path TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
    INSERT INTO attachments_migration SELECT * FROM attachments;
    DROP TABLE attachments;
    ALTER TABLE attachments_migration RENAME TO attachments;
    COMMIT;
    CREATE INDEX IF NOT EXISTS idx_attachments_ticket ON attachments(ticket_id);
  `)
  return true
}

/** Reads the legacy .p8 once so an upgraded instance keeps syncing without a re-upload. */
function legacyPrivateKey(path: string): { pem: string; filename: string } | null {
  if (!path) return null
  try {
    const pem = readFileSync(path, 'utf8')
    if (!pem.includes('BEGIN PRIVATE KEY')) return null
    return { pem, filename: path.split('/').pop() || 'AuthKey.p8' }
  } catch {
    return null
  }
}

/**
 * Introduces boards and lanes. Everything that existed before becomes one board named
 * "Workboard" whose lanes mirror the retired status enum, so no ticket changes column.
 */
export function ensureBoards(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS boards (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      position INTEGER NOT NULL,
      sync_limit INTEGER NOT NULL DEFAULT 100,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lanes (
      id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      position INTEGER NOT NULL,
      is_import INTEGER NOT NULL DEFAULT 0 CHECK (is_import IN (0, 1))
    );
  `)
  if ((db.prepare('SELECT COUNT(*) AS value FROM boards').get() as { value: number }).value > 0) return false

  const config = getServerConfig()
  const legacyKey = legacyPrivateKey(config.ascPrivateKeyPath)
  const boardId = randomUUID()
  const now = new Date().toISOString()
  const laneIdByName = new Map<string, string>()
  const ticketColumns = tableColumns(db, 'tickets')
  const needsTicketRebuild = ticketColumns.has('status')
  const categoryColumns = tableColumns(db, 'categories')
  const needsCategoryRebuild = !categoryColumns.has('board_id')
  const syncRunColumns = tableColumns(db, 'sync_runs')

  db.pragma('foreign_keys = OFF')
  try {
    db.exec('BEGIN IMMEDIATE')

    db.prepare("INSERT INTO boards (id, name, position, created_at) VALUES (?, 'Workboard', 0, ?)").run(boardId, now)
    // The single-board era's ASC_* variables become the Workboard's TestFlight connection.
    const sealedKey = legacyKey && secretKeyAvailable() ? legacyKey : null
    if (config.ascIssuerId || config.ascKeyId || config.ascAppId || sealedKey) {
      db.prepare(`INSERT INTO board_integrations (id, board_id, provider, config, secret, secret_label, secret_updated_at, created_at, updated_at)
        VALUES (?, ?, 'testflight', ?, ?, ?, ?, ?, ?)`).run(
        randomUUID(),
        boardId,
        JSON.stringify({ issuerId: config.ascIssuerId, keyId: config.ascKeyId, appId: config.ascAppId }),
        sealedKey ? encryptSecret(sealedKey.pem) : null,
        sealedKey ? sealedKey.filename : null,
        sealedKey ? now : null,
        now,
        now
      )
    }

    const insertLane = db.prepare('INSERT INTO lanes (id, board_id, name, position, is_import) VALUES (?, ?, ?, ?, ?)')
    defaultLanes.forEach((lane, position) => {
      const id = randomUUID()
      laneIdByName.set(lane.name, id)
      insertLane.run(id, boardId, lane.name, position, lane.isImport ? 1 : 0)
    })
    // On a fresh database the column is already there, and `ensureLaneDone` will not mark
    // anything; on an old one it comes later and marks the rightmost lane, which is this one.
    if (tableColumns(db, 'lanes').has('is_done')) {
      const doneLane = defaultLanes.find(lane => lane.isDone)
      if (doneLane) db.prepare('UPDATE lanes SET is_done = 1 WHERE id = ?').run(laneIdByName.get(doneLane.name))
    }

    if (needsCategoryRebuild) {
      db.exec(`
        CREATE TABLE categories_migration (
          id TEXT PRIMARY KEY,
          board_id TEXT REFERENCES boards(id) ON DELETE CASCADE,
          name TEXT NOT NULL COLLATE NOCASE
        );
      `)
      db.prepare('INSERT INTO categories_migration (id, board_id, name) SELECT id, ?, name FROM categories').run(boardId)
      db.exec('DROP TABLE categories; ALTER TABLE categories_migration RENAME TO categories;')
    }

    if (needsTicketRebuild) {
      const laneCase = Object.entries(legacyStatusLaneNames)
        .map(([status, name]) => `WHEN ${sqlText(status)} THEN ${sqlText(laneIdByName.get(name)!)}`)
        .join(' ')
      db.exec(`
        CREATE TABLE tickets_migration (
          id TEXT PRIMARY KEY,
          ticket_number INTEGER NOT NULL UNIQUE,
          board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
          lane_id TEXT NOT NULL REFERENCES lanes(id),
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          comment TEXT NOT NULL DEFAULT '',
          position INTEGER NOT NULL,
          priority TEXT NOT NULL CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
          due_date TEXT,
          build_number TEXT,
          source TEXT NOT NULL CHECK (source IN ('manual', 'testflight_screenshot', 'testflight_crash')),
          external_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          archived_at TEXT,
          author_first_name TEXT,
          author_last_name TEXT,
          author_email TEXT,
          category_id TEXT REFERENCES categories(id) ON DELETE SET NULL
        );
        INSERT INTO tickets_migration (id, ticket_number, board_id, lane_id, title, description, comment, position, priority, due_date, build_number, source, external_id, created_at, updated_at, archived_at, author_first_name, author_last_name, author_email, category_id)
        SELECT id, ticket_number, ${sqlText(boardId)},
          CASE status ${laneCase} ELSE ${sqlText(laneIdByName.get('Backlog')!)} END,
          title, description, comment, position, priority, due_date, build_number, source, external_id, created_at, updated_at, archived_at,
          author_first_name, author_last_name, author_email, category_id
        FROM tickets;
        DROP TABLE tickets;
        ALTER TABLE tickets_migration RENAME TO tickets;
      `)
    }

    if (!syncRunColumns.has('board_id')) {
      db.exec('ALTER TABLE sync_runs ADD COLUMN board_id TEXT REFERENCES boards(id) ON DELETE CASCADE')
      db.prepare('UPDATE sync_runs SET board_id = ?').run(boardId)
    }

    db.exec('COMMIT')
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw error
  } finally {
    db.pragma('foreign_keys = ON')
  }

  db.exec(boardIndexes)
  const foreignKeyErrors = db.pragma('foreign_key_check') as unknown[]
  if (foreignKeyErrors.length) throw new Error('The SQLite migration created invalid foreign keys.')
  return true
}

/**
 * Labels used to be global: one row per name, shared by every board. They become a per-board
 * taxonomy here, which also means the old `UNIQUE(name)` has to go — and SQLite can only drop
 * a constraint by rebuilding the table.
 */
export function ensureLabelBoard(db: Database.Database) {
  if (tableColumns(db, 'labels').has('board_id')) return false

  const owners = db.prepare(`
    SELECT tl.label_id AS labelId, t.board_id AS boardId
    FROM ticket_labels tl JOIN tickets t ON t.id = tl.ticket_id
    GROUP BY tl.label_id, t.board_id
  `).all() as Array<{ labelId: string; boardId: string }>

  const boardsByLabel = new Map<string, string[]>()
  for (const row of owners) {
    const boards = boardsByLabel.get(row.labelId) || []
    boards.push(row.boardId)
    boardsByLabel.set(row.labelId, boards)
  }

  db.pragma('foreign_keys = OFF')
  try {
    db.exec('BEGIN IMMEDIATE')
    db.exec(`
      CREATE TABLE labels_migration (
        id TEXT PRIMARY KEY,
        board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        name TEXT NOT NULL COLLATE NOCASE
      );
    `)

    const legacy = db.prepare('SELECT id, name FROM labels').all() as Array<{ id: string; name: string }>
    const insert = db.prepare('INSERT INTO labels_migration (id, board_id, name) VALUES (?, ?, ?)')
    const repoint = db.prepare(`
      UPDATE ticket_labels SET label_id = ?
      WHERE label_id = ? AND ticket_id IN (SELECT id FROM tickets WHERE board_id = ?)
    `)

    for (const label of legacy) {
      // A label nobody uses simply does not survive — that is the new rule applied to the backlog.
      const boards = boardsByLabel.get(label.id) || []
      boards.forEach((boardId, index) => {
        if (index === 0) {
          insert.run(label.id, boardId, label.name)
          return
        }
        // The same name on a second board becomes its own row, and that board's links follow it.
        const id = randomUUID()
        insert.run(id, boardId, label.name)
        repoint.run(id, label.id, boardId)
      })
    }

    db.exec('DROP TABLE labels; ALTER TABLE labels_migration RENAME TO labels;')
    db.exec('DELETE FROM ticket_labels WHERE label_id NOT IN (SELECT id FROM labels)')
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  } finally {
    db.pragma('foreign_keys = ON')
  }

  const foreignKeyErrors = db.pragma('foreign_key_check') as unknown[]
  if (foreignKeyErrors.length) throw new Error('The SQLite migration created invalid foreign keys.')
  return true
}

/** Categories carry a colour tone so they stand apart on the board. */
export function ensureCategoryColor(db: Database.Database) {
  if (tableColumns(db, 'categories').has('color')) return false
  db.exec("ALTER TABLE categories ADD COLUMN color TEXT NOT NULL DEFAULT 'neutral'")
  return true
}

/** Lane colours never reached the UI, so the column and its picker are gone. */
export function ensureLanesWithoutColor(db: Database.Database) {
  if (!tableColumns(db, 'lanes').has('color')) return false
  db.exec('ALTER TABLE lanes DROP COLUMN color')
  return true
}

export function ensureBoardSyncLimit(db: Database.Database) {
  const hasSyncLimit = tableColumns(db, 'boards').has('sync_limit')
  if (!hasSyncLimit) db.exec(`ALTER TABLE boards ADD COLUMN sync_limit INTEGER NOT NULL DEFAULT ${DEFAULT_SYNC_LIMIT}`)
  return !hasSyncLimit
}

/** The instance owner seeded on first start, read from the bootstrap environment variables. */
export interface OwnerSeed {
  email: string
  firstName: string
  lastName: string
  passwordHash: string
}

/**
 * Introduces accounts and board membership. On a database that has never had a user, the
 * bootstrap environment variables become the owner and every existing board is handed to
 * them, so an installation that upgrades keeps signing in with the credentials it had.
 */
export function ensureUsers(db: Database.Database, seed: OwnerSeed | null = null) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      first_name TEXT NOT NULL DEFAULT '',
      last_name TEXT NOT NULL DEFAULT '',
      password_hash TEXT,
      role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
      status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'disabled')),
      session_version INTEGER NOT NULL DEFAULT 1,
      invite_token_hash TEXT,
      invite_expires_at TEXT,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS board_members (
      board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'editor' CHECK (role IN ('admin', 'editor', 'viewer')),
      added_at TEXT NOT NULL,
      PRIMARY KEY (board_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_board_members_user ON board_members(user_id);
  `)

  const populated = countAccountRows(db) > 0
  if (populated || !seed) return false

  const id = randomUUID()
  const now = new Date().toISOString()
  db.transaction(() => {
    db.prepare(`
      INSERT INTO users (id, email, first_name, last_name, password_hash, role, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'owner', 'active', ?)
    `).run(id, seed.email, seed.firstName, seed.lastName, seed.passwordHash, now)
    const boards = db.prepare('SELECT id FROM boards').all() as Array<{ id: string }>
    const addMember = db.prepare("INSERT OR IGNORE INTO board_members (board_id, user_id, role, added_at) VALUES (?, ?, 'admin', ?)")
    for (const board of boards) addMember.run(board.id, id, now)
  })()
  invalidateUserDirectory()
  return true
}

export function ensureTicketAssignee(db: Database.Database) {
  if (alreadyOnPersonIds(db)) return false
  const hasAssignee = tableColumns(db, 'tickets').has('assignee_email')
  if (!hasAssignee) db.exec('ALTER TABLE tickets ADD COLUMN assignee_email TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS idx_tickets_assignee ON tickets(board_id, assignee_email)')
  return !hasAssignee
}

/**
 * Turns the single internal comment field into a thread. The old text becomes the first
 * entry, attributed to the ticket author, and the column goes away — leaving it in place
 * would keep a second, silently diverging copy of the same information.
 *
 * Deliberately not named `ensureTicketComment`: that legacy migration adds the very column
 * this one removes, and runs earlier in `getDb`. On a pre-boards database the order is
 * add, rebuild, migrate, drop, which is why this has to stay last.
 */
export function ensureTicketCommentThread(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticket_comments (
      id TEXT PRIMARY KEY,
      ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      author_email TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_comments_ticket ON ticket_comments(ticket_id, created_at);
  `)
  if (!tableColumns(db, 'tickets').has('comment')) return false

  const carried = db.prepare(`
    SELECT id, comment, author_email, created_at, updated_at
    FROM tickets
    WHERE comment IS NOT NULL AND TRIM(comment) <> ''
  `).all() as Array<{ id: string; comment: string; author_email: string | null; created_at: string; updated_at: string }>

  db.transaction(() => {
    const insert = db.prepare('INSERT INTO ticket_comments (id, ticket_id, author_email, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    for (const ticket of carried) {
      // An imported ticket has no author; its carried-over note becomes an unattributed entry.
      insert.run(randomUUID(), ticket.id, ticket.author_email || '', ticket.comment, ticket.updated_at || ticket.created_at, ticket.updated_at || ticket.created_at)
    }
    db.exec('ALTER TABLE tickets DROP COLUMN comment')
  })()
  return true
}

export function ensureActivityLog(db: Database.Database) {
  const existed = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'ticket_activity'").get())
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticket_activity (
      id TEXT PRIMARY KEY,
      ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      actor_email TEXT,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_activity_ticket ON ticket_activity(ticket_id, created_at DESC);
  `)
  return !existed
}

/**
 * Adds the per-board switch that decides whether an import attributes its ticket to the
 * tester's account. On by default: attributing is what people expect from a board whose
 * testers are colleagues, and a board that would rather keep imports anonymous turns it off.
 */
export function ensureBoardAutoAuthor(db: Database.Database) {
  if (tableColumns(db, 'boards').has('auto_author')) return false
  db.exec('ALTER TABLE boards ADD COLUMN auto_author INTEGER NOT NULL DEFAULT 1')
  return true
}

/**
 * Adds the line shown under the board title. Empty rather than null, so every board has a
 * description and the UI only has to ask whether it is blank.
 */
/**
 * The type a board's TestFlight imports land with. Nullable: gone with the type itself.
 * Every board starts on its workspace's "Ticket" type — on upgrade day the existing boards
 * are pointed at it once, the same way `createBoard` does for a new one.
 */
export function ensureBoardImportType(db: Database.Database) {
  if (tableColumns(db, 'boards').has('import_type_id')) return false
  db.exec('ALTER TABLE boards ADD COLUMN import_type_id TEXT REFERENCES ticket_types(id) ON DELETE SET NULL')
  db.prepare(`UPDATE boards SET import_type_id = (${DEFAULT_IMPORT_TYPE_SQL}) WHERE import_type_id IS NULL`).run()
  return true
}

/** The "Ticket" type of a board's workspace, or NULL where the workspace has none. */
const DEFAULT_IMPORT_TYPE_SQL = `
  SELECT tt.id FROM ticket_types tt
  WHERE tt.workspace_id = boards.workspace_id AND tt.name = '${DEFAULT_IMPORT_TYPE_NAME}' COLLATE NOCASE
  ORDER BY tt.position LIMIT 1
`

export function ensureBoardDescription(db: Database.Database) {
  if (tableColumns(db, 'boards').has('description')) return false
  db.exec(`ALTER TABLE boards ADD COLUMN description TEXT NOT NULL DEFAULT ''`)
  return true
}

/**
 * Adds the two lead times that colour a card by its due date: orange from `due_warning_days`
 * before, red from `due_alert_days` before. Existing boards start on the defaults.
 */
export function ensureBoardDueWarnings(db: Database.Database) {
  const columns = tableColumns(db, 'boards')
  if (columns.has('due_warning_days') && columns.has('due_alert_days')) return false
  if (!columns.has('due_warning_days')) db.exec(`ALTER TABLE boards ADD COLUMN due_warning_days INTEGER NOT NULL DEFAULT ${DEFAULT_DUE_WARNING_DAYS}`)
  if (!columns.has('due_alert_days')) db.exec(`ALTER TABLE boards ADD COLUMN due_alert_days INTEGER NOT NULL DEFAULT ${DEFAULT_DUE_ALERT_DAYS}`)
  return true
}

/**
 * Adds the switch that says a lane holds finished work: its tickets no longer warn about
 * their due date. Until now the rightmost lane of a board played that part, so on upgrade day
 * that lane — the import lane aside — is the one that gets marked.
 */
export function ensureLaneDone(db: Database.Database) {
  if (tableColumns(db, 'lanes').has('is_done')) return false
  db.transaction(() => {
    db.exec('ALTER TABLE lanes ADD COLUMN is_done INTEGER NOT NULL DEFAULT 0 CHECK (is_done IN (0, 1))')
    db.exec(`
      UPDATE lanes SET is_done = 1 WHERE id IN (
        SELECT (SELECT l.id FROM lanes l WHERE l.board_id = b.id AND l.is_import = 0 ORDER BY l.position DESC LIMIT 1)
        FROM boards b
      )
    `)
  })()
  return true
}

/** The email columns `ensurePersonIdentity` replaces, as `[table, column]`. */
const legacyPersonColumns: Array<[string, string]> = [
  ['tickets', 'author_email'],
  ['tickets', 'assignee_email'],
  ['ticket_comments', 'author_email'],
  ['ticket_activity', 'actor_email'],
  ['apple_feedback', 'tester_email'],
]

/**
 * Rebuilds `users` so that everybody a ticket can point at has a row, not just the people
 * who can sign in. Existing rows become `account`; `kind = 'contact'` is everyone else.
 *
 * `email` and `status` lose their NOT NULL along the way, which is what makes anonymizing
 * possible at all — a scrubbed row keeps its id and its history, and gives up the address.
 */
function rebuildUsersWithKind(db: Database.Database) {
  db.pragma('foreign_keys = OFF')
  try {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE users_migration (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE COLLATE NOCASE,
        first_name TEXT NOT NULL DEFAULT '',
        last_name TEXT NOT NULL DEFAULT '',
        password_hash TEXT,
        kind TEXT NOT NULL DEFAULT 'account' CHECK (kind IN ('account', 'contact')),
        role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
        status TEXT CHECK (status IS NULL OR status IN ('invited', 'active', 'disabled')),
        session_version INTEGER NOT NULL DEFAULT 1,
        invite_token_hash TEXT,
        invite_expires_at TEXT,
        anonymized_at TEXT,
        created_at TEXT NOT NULL,
        last_login_at TEXT
      );
      INSERT INTO users_migration (id, email, first_name, last_name, password_hash, kind, role, status, session_version, invite_token_hash, invite_expires_at, created_at, last_login_at)
      SELECT id, email, first_name, last_name, password_hash, 'account', role, status, session_version, invite_token_hash, invite_expires_at, created_at, last_login_at
      FROM users;
      DROP TABLE users;
      ALTER TABLE users_migration RENAME TO users;
      COMMIT;
    `)
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw error
  } finally {
    db.pragma('foreign_keys = ON')
  }
}

/**
 * Gives every address that appears anywhere in the history a row of its own. The name
 * snapshot the tickets carried is the only name these people have, so it moves with them —
 * and then stops being a second copy that anonymizing would miss.
 */
function seedContactsFromEmails(db: Database.Database) {
  // The author columns lead the union so that it names the result columns; `MAX` then skips
  // the NULLs the other sources contribute and keeps whichever snapshot exists.
  const sources = legacyPersonColumns
    .map(([table, column]) => {
      const names = column === 'author_email' && table === 'tickets'
        ? 'author_first_name AS first_name, author_last_name AS last_name'
        : 'NULL AS first_name, NULL AS last_name'
      return `SELECT ${column} AS email, ${names} FROM ${table} WHERE TRIM(COALESCE(${column}, '')) <> ''`
    })
    .join(' UNION ALL ')

  const rows = db.prepare(`
    SELECT LOWER(TRIM(email)) AS email, MAX(first_name) AS first_name, MAX(last_name) AS last_name
    FROM (${sources})
    GROUP BY LOWER(TRIM(email))
  `).all() as Array<{ email: string; first_name: string | null; last_name: string | null }>

  const payloadEmails = activityPayloadEmails(db)
  for (const email of payloadEmails) {
    if (!rows.some(row => row.email === email)) rows.push({ email, first_name: null, last_name: null })
  }

  const now = new Date().toISOString()
  const insert = db.prepare(`
    INSERT INTO users (id, email, first_name, last_name, kind, role, status, created_at)
    SELECT ?, ?, ?, ?, 'contact', 'member', NULL, ?
    WHERE NOT EXISTS (SELECT 1 FROM users WHERE email = ? COLLATE NOCASE)
  `)
  db.transaction(() => {
    for (const row of rows) {
      insert.run(randomUUID(), row.email, row.first_name || '', row.last_name || '', now, row.email)
    }
  })()
}

/** Every address buried in an activity payload, which the column scan above cannot see. */
function activityPayloadEmails(db: Database.Database): string[] {
  const rows = db.prepare('SELECT kind, payload FROM ticket_activity').all() as Array<{ kind: ActivityKind; payload: string }>
  const found = new Set<string>()
  for (const row of rows) {
    for (const key of personPayloadKeys[row.kind] || []) {
      const value = safeJson(row.payload)[key]
      if (value && value.includes('@')) found.add(value.trim().toLowerCase())
    }
  }
  return [...found]
}

/**
 * An assignment entry recorded who it named as a raw address, so anonymizing an account
 * would leave it named in its own history. Swap those for ids while the mapping is still
 * a plain email lookup.
 */
function rewriteActivityPayloadToIds(db: Database.Database) {
  const byEmail = new Map((db.prepare('SELECT id, email FROM users').all() as Array<{ id: string; email: string | null }>)
    .filter(row => row.email)
    .map(row => [row.email!.trim().toLowerCase(), row.id]))
  const rows = db.prepare('SELECT id, kind, payload FROM ticket_activity').all() as Array<{ id: string; kind: ActivityKind; payload: string }>
  const update = db.prepare('UPDATE ticket_activity SET payload = ? WHERE id = ?')
  db.transaction(() => {
    for (const row of rows) {
      const keys = personPayloadKeys[row.kind]
      if (!keys) continue
      const payload = safeJson(row.payload)
      let touched = false
      for (const key of keys) {
        const value = payload[key]
        if (!value || !value.includes('@')) continue
        payload[key] = byEmail.get(value.trim().toLowerCase()) || null
        touched = true
      }
      if (touched) update.run(JSON.stringify(payload), row.id)
    }
  })()
}

/** Swaps the email column on every table that names a person for a real foreign key. */
function rebuildPersonColumns(db: Database.Database) {
  db.pragma('foreign_keys = OFF')
  try {
    db.exec(`
      BEGIN IMMEDIATE;

      CREATE TABLE tickets_migration (
        id TEXT PRIMARY KEY,
        ticket_number INTEGER NOT NULL UNIQUE,
        board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        lane_id TEXT NOT NULL REFERENCES lanes(id),
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL,
        priority TEXT NOT NULL CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
        due_date TEXT,
        build_number TEXT,
        source TEXT NOT NULL CHECK (source IN ('manual', 'testflight_screenshot', 'testflight_crash')),
        external_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        category_id TEXT REFERENCES categories(id) ON DELETE SET NULL
      );
      INSERT INTO tickets_migration (id, ticket_number, board_id, lane_id, title, description, position, priority, due_date, build_number, source, external_id, created_at, updated_at, archived_at, author_id, assignee_id, category_id)
      SELECT t.id, t.ticket_number, t.board_id, t.lane_id, t.title, t.description, t.position, t.priority, t.due_date, t.build_number,
             t.source, t.external_id, t.created_at, t.updated_at, t.archived_at, author.id, assignee.id, t.category_id
      FROM tickets t
      LEFT JOIN users author ON author.email = TRIM(t.author_email)
      LEFT JOIN users assignee ON assignee.email = TRIM(t.assignee_email);
      DROP TABLE tickets;
      ALTER TABLE tickets_migration RENAME TO tickets;

      CREATE TABLE ticket_comments_migration (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO ticket_comments_migration (id, ticket_id, author_id, body, created_at, updated_at)
      SELECT c.id, c.ticket_id, author.id, c.body, c.created_at, c.updated_at
      FROM ticket_comments c
      LEFT JOIN users author ON author.email = TRIM(c.author_email);
      DROP TABLE ticket_comments;
      ALTER TABLE ticket_comments_migration RENAME TO ticket_comments;

      CREATE TABLE ticket_activity_migration (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      INSERT INTO ticket_activity_migration (id, ticket_id, actor_id, kind, payload, created_at)
      SELECT a.id, a.ticket_id, actor.id, a.kind, a.payload, a.created_at
      FROM ticket_activity a
      LEFT JOIN users actor ON actor.email = TRIM(a.actor_email);
      DROP TABLE ticket_activity;
      ALTER TABLE ticket_activity_migration RENAME TO ticket_activity;

      CREATE TABLE apple_feedback_migration (
        ticket_id TEXT PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
        feedback_type TEXT NOT NULL CHECK (feedback_type IN ('screenshot', 'crash')),
        comment TEXT,
        tester_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        device_model TEXT,
        os_version TEXT,
        locale TEXT,
        build_id TEXT,
        build_version TEXT,
        build_bundle_id TEXT,
        source_created_at TEXT NOT NULL,
        raw_json TEXT NOT NULL
      );
      INSERT INTO apple_feedback_migration (ticket_id, feedback_type, comment, tester_id, device_model, os_version, locale, build_id, build_version, build_bundle_id, source_created_at, raw_json)
      SELECT f.ticket_id, f.feedback_type, f.comment, tester.id, f.device_model, f.os_version, f.locale, f.build_id, f.build_version, f.build_bundle_id, f.source_created_at, f.raw_json
      FROM apple_feedback f
      LEFT JOIN users tester ON tester.email = TRIM(f.tester_email);
      DROP TABLE apple_feedback;
      ALTER TABLE apple_feedback_migration RENAME TO apple_feedback;

      COMMIT;
    `)
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw error
  } finally {
    db.pragma('foreign_keys = ON')
  }
}

/**
 * Replaces every stored email address with a user id.
 *
 * Everybody a ticket, comment, activity entry or TestFlight import names gets a row in
 * `users` — accounts as before, everyone else as a `contact`. Pointing at people by id is
 * what finally makes a person editable: an address can change and an account can be
 * anonymized without rewriting a single row of the history that refers to them.
 *
 * Has to run last. Every migration above it still speaks in email columns.
 */
export function ensurePersonIdentity(db: Database.Database) {
  if (alreadyOnPersonIds(db)) return false

  rebuildUsersWithKind(db)
  seedContactsFromEmails(db)
  rewriteActivityPayloadToIds(db)
  rebuildPersonColumns(db)

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_ticket_comments_ticket ON ticket_comments(ticket_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_ticket_activity_ticket ON ticket_activity(ticket_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_feedback_created ON apple_feedback(source_created_at);
  `)

  // The import rule, applied to what was imported before it existed. Every board starts with
  // the switch on, so a board that opts out afterwards keeps the authors it already gained.
  db.prepare(`
    UPDATE tickets SET author_id = (
      SELECT f.tester_id FROM apple_feedback f
      JOIN users u ON u.id = f.tester_id AND u.kind = 'account'
      WHERE f.ticket_id = tickets.id
    )
    WHERE source IN ('testflight_screenshot', 'testflight_crash') AND author_id IS NULL
  `).run()

  const foreignKeyErrors = db.pragma('foreign_key_check') as unknown[]
  if (foreignKeyErrors.length) throw new Error('The SQLite migration created invalid foreign keys.')
  return true
}

export function clearImportedDescriptions(db: Database.Database) {
  return db.prepare("UPDATE tickets SET description = '' WHERE source IN ('testflight_screenshot', 'testflight_crash') AND description <> ''").run().changes
}

export function restoreImportedTitles(db: Database.Database) {
  const rows = db.prepare(`
    SELECT t.id, t.title, af.comment
    FROM tickets t
    JOIN apple_feedback af ON af.ticket_id = t.id
    WHERE t.source IN ('testflight_screenshot', 'testflight_crash')
  `).all() as Array<{ id: string; title: string; comment: string | null }>
  const update = db.prepare('UPDATE tickets SET title = ? WHERE id = ?')
  let changes = 0
  db.transaction(() => {
    for (const row of rows) {
      const title = row.comment?.replace(/\s+/g, ' ').trim()
      const shortenedTitle = title && title.length > 110 ? `${title.slice(0, 107)}…` : null
      if (shortenedTitle === row.title) changes += update.run(title, row.id).changes
    }
  })()
  return changes
}

/*
 * Everything below runs *after* `ensurePersonIdentity` and speaks in person ids from the
 * start. Nothing here may reintroduce an email column: the whole point of that migration is
 * that a person can be renamed, re-addressed or anonymized without rewriting history.
 */

/**
 * Records how a change arrived, not just who is behind it.
 *
 * `actor_id` already answers who is responsible. These two answer what performed the change
 * and over which surface, so a ticket's history can say "moved by Markus via Claude" instead
 * of quietly attributing an agent's work to a person who was not at the keyboard.
 *
 * Existing rows default to `web`, which is true of every entry written before agents existed.
 */
export function ensureActorContext(db: Database.Database) {
  const columns = tableColumns(db, 'ticket_activity')
  if (columns.has('channel')) return false
  db.exec(`
    ALTER TABLE ticket_activity ADD COLUMN agent_id TEXT;
    ALTER TABLE ticket_activity ADD COLUMN channel TEXT NOT NULL DEFAULT 'web';
  `)
  return true
}

/**
 * The audit trail, which is a different thing from a ticket's timeline and deliberately not
 * the same table.
 *
 * `ticket_activity` is written for people to read on a ticket, and dies with that ticket —
 * its cascade is correct there and disqualifying here. This one is append-only, survives the
 * deletion of whatever it describes, and covers what a ticket-scoped table structurally
 * cannot: a board removed, a role changed, a key uploaded, a token minted, a sign-in refused.
 *
 * `board_id` carries no foreign key on purpose, so an entry outlives the board it names.
 * Everything else that identifies a person is an id, never a name or an address, which is
 * what lets `anonymizeUser` empty this log of identifying data without touching a row.
 */
export function ensureAuditLog(db: Database.Database) {
  const existed = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'audit_log'").get())
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY,
      at TEXT NOT NULL,
      board_id TEXT,
      principal_id TEXT,
      agent_id TEXT,
      token_id TEXT,
      channel TEXT NOT NULL DEFAULT 'web',
      operation TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT,
      changes TEXT NOT NULL DEFAULT '{}',
      result TEXT NOT NULL DEFAULT 'ok',
      ip TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_board ON audit_log(board_id, at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_principal ON audit_log(principal_id, at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_operation ON audit_log(operation, at DESC);
  `)
  return !existed
}

/**
 * Widens `users.kind` to admit a third kind of person: a machine.
 *
 * A service identity is a first-class principal — it holds board memberships and roles like
 * anyone, shows up in the history as itself rather than as somebody it borrowed, and can be
 * disabled the same way. What it does not have is a password or a session; it acts only
 * through a token.
 *
 * SQLite cannot widen a CHECK constraint, so the table is rebuilt. `idx_users_kind` goes with
 * the old table and comes back when `personIndexes` runs a few lines later in `getDb`.
 */
export function ensureServiceIdentities(db: Database.Database) {
  const current = (db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'users'").get() as { sql: string } | undefined)?.sql || ''
  if (current.includes("'service'")) return false

  db.pragma('foreign_keys = OFF')
  try {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE users_service_migration (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE COLLATE NOCASE,
        first_name TEXT NOT NULL DEFAULT '',
        last_name TEXT NOT NULL DEFAULT '',
        password_hash TEXT,
        kind TEXT NOT NULL DEFAULT 'account' CHECK (kind IN ('account', 'contact', 'service')),
        role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
        status TEXT CHECK (status IS NULL OR status IN ('invited', 'active', 'disabled')),
        session_version INTEGER NOT NULL DEFAULT 1,
        invite_token_hash TEXT,
        invite_expires_at TEXT,
        anonymized_at TEXT,
        created_at TEXT NOT NULL,
        last_login_at TEXT
      );
      INSERT INTO users_service_migration
        SELECT id, email, first_name, last_name, password_hash, kind, role, status, session_version,
               invite_token_hash, invite_expires_at, anonymized_at, created_at, last_login_at
        FROM users;
      DROP TABLE users;
      ALTER TABLE users_service_migration RENAME TO users;
      COMMIT;
    `)
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw error
  } finally {
    db.pragma('foreign_keys = ON')
  }
  return true
}

/**
 * The credentials a non-browser caller presents.
 *
 * Only a hash is stored, so a copy of the database hands out no working tokens. `scopes` and
 * `board_id` are a ceiling on what the credential may do, never a grant: what a token can
 * reach is always the intersection of its scopes with what its principal could already do.
 */
export function ensureApiTokens(db: Database.Database) {
  const existed = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'api_tokens'").get())
  db.exec(`
    CREATE TABLE IF NOT EXISTS api_tokens (
      id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      agent_label TEXT,
      token_hash TEXT NOT NULL UNIQUE,
      scopes TEXT NOT NULL DEFAULT '["read"]',
      board_id TEXT REFERENCES boards(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      created_by TEXT,
      expires_at TEXT,
      last_used_at TEXT,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_api_tokens_principal ON api_tokens(principal_id, revoked_at);
  `)
  return !existed
}

/**
 * OAuth 2.1, for agent connectors that sign people in rather than take a pasted token.
 *
 * A client registers itself (`oauth_clients`), a person approves it and gets a one-time code
 * (`oauth_codes`), and the client trades the code for an ordinary API token. That token is a
 * row in `api_tokens` like any other — same scopes, same ceiling, same revocation — that also
 * remembers which client holds it and carries a refresh secret. Refreshing rotates both
 * secrets in place, so one approval stays one row however long the client keeps using it.
 */
export function ensureOAuth(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_clients (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      redirect_uris TEXT NOT NULL,
      auth_method TEXT NOT NULL DEFAULT 'none',
      secret_hash TEXT,
      client_uri TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_codes (
      code_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
      principal_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_by TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      scopes TEXT NOT NULL,
      board_id TEXT REFERENCES boards(id) ON DELETE CASCADE,
      agent_label TEXT,
      resource TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      token_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_codes_expires ON oauth_codes(expires_at);
  `)
  const columns = tableColumns(db, 'api_tokens')
  if (!columns.has('oauth_client_id')) db.exec('ALTER TABLE api_tokens ADD COLUMN oauth_client_id TEXT REFERENCES oauth_clients(id) ON DELETE CASCADE')
  if (!columns.has('access_expires_at')) db.exec('ALTER TABLE api_tokens ADD COLUMN access_expires_at TEXT')
  if (!columns.has('refresh_hash')) db.exec('ALTER TABLE api_tokens ADD COLUMN refresh_hash TEXT')
  if (!columns.has('refresh_expires_at')) db.exec('ALTER TABLE api_tokens ADD COLUMN refresh_expires_at TEXT')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_api_tokens_refresh ON api_tokens(refresh_hash) WHERE refresh_hash IS NOT NULL')
}

/**
 * Replayed responses for `Idempotency-Key`.
 *
 * n8n and every other workflow tool retries. Without this, a retried `POST /tickets` after a
 * timeout files the ticket twice — and the caller cannot tell, because the response it never
 * received is the only place the first id appeared.
 *
 * The request fingerprint is stored alongside, so reusing one key for a different request is
 * a 409 rather than a silently wrong replay.
 */
export function ensureIdempotencyKeys(db: Database.Database) {
  const existed = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'idempotency_keys'").get())
  db.exec(`
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      status INTEGER NOT NULL,
      body TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (key, principal_id)
    );
    CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency_keys(created_at);
  `)
  return !existed
}

export interface IdempotentRecord {
  fingerprint: string
  status: number
  body: string | null
}

export function findIdempotent(key: string, principalId: string): IdempotentRecord | null {
  const row = getDb().prepare('SELECT fingerprint, status, body FROM idempotency_keys WHERE key = ? AND principal_id = ?')
    .get(key, principalId) as IdempotentRecord | undefined
  return row ?? null
}

export function saveIdempotent(key: string, principalId: string, record: IdempotentRecord) {
  getDb().prepare(`
    INSERT INTO idempotency_keys (key, principal_id, fingerprint, status, body, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (key, principal_id) DO NOTHING
  `).run(key, principalId, record.fingerprint, record.status, record.body, new Date().toISOString())
}

/**
 * One-time upload addresses, handed to an agent that has a file on disk and a shell.
 *
 * The secret in the address is the credential, so only its hash is kept, as for tokens. The
 * row remembers who asked and through which token, so the upload is attributed — and
 * refused — exactly as if that token had made it. `used_at` makes it single-use.
 */
export function ensureUploadSlots(db: Database.Database) {
  const existed = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'upload_slots'").get())
  db.exec(`
    CREATE TABLE IF NOT EXISTS upload_slots (
      id TEXT PRIMARY KEY,
      secret_hash TEXT NOT NULL UNIQUE,
      ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      principal_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_id TEXT REFERENCES api_tokens(id) ON DELETE CASCADE,
      channel TEXT NOT NULL,
      filename TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_upload_slots_expires ON upload_slots(expires_at);
  `)
  return !existed
}

/** Keys are only useful for as long as a client might still retry. */
export function pruneIdempotent(hours = 24): number {
  const cutoff = new Date(Date.now() - hours * 3_600_000).toISOString()
  return getDb().prepare('DELETE FROM idempotency_keys WHERE created_at < ?').run(cutoff).changes
}

/**
 * Where a board sends its events, and what happened when it tried.
 *
 * Board-scoped rather than instance-wide: a webhook spends the trust of the board whose
 * tickets it describes, and a board admin should be able to wire up their own without being
 * handed every other board's activity.
 *
 * The secret is stored in the clear on purpose — unlike a password or a token, the server has
 * to reproduce it to sign each delivery, so there is nothing a hash could be checked against.
 * It is generated here rather than supplied, so it is always long enough to matter.
 */
/**
 * Adds the per-membership automation permission.
 *
 * Existing memberships are granted it, because on an instance that is already running an
 * agent or a script, an upgrade that silently starts refusing them would look like an
 * outage. New memberships default to off: it is a permission a board admin gives out.
 */
export function ensureBoardMemberAutomation(db: Database.Database) {
  if (tableColumns(db, 'board_members').has('may_automate')) return false
  db.exec('ALTER TABLE board_members ADD COLUMN may_automate INTEGER NOT NULL DEFAULT 0')
  db.exec('UPDATE board_members SET may_automate = 1')
  return true
}

/**
 * Adds the level above boards.
 *
 * `boards.workspace_id` has no NOT NULL because SQLite cannot add one without a constant
 * default; the adoption below is what makes it always set in practice, and it doubles as
 * the safety net for any row that ever ends up without one.
 *
 * Runs its statements every start on purpose: an instance always keeps at least one
 * workspace, so a fresh database gets its first one here, under the same name an upgraded
 * one gets — the upgrade is invisible until somebody creates a second.
 */
export function ensureWorkspaces(db: Database.Database) {
  const migrated = !tableColumns(db, 'boards').has('workspace_id')
  if (migrated) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_members (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
        added_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, user_id)
      );
      ALTER TABLE boards ADD COLUMN workspace_id TEXT REFERENCES workspaces(id);
    `)
  }
  const count = (db.prepare('SELECT COUNT(*) AS value FROM workspaces').get() as { value: number }).value
  if (count === 0) {
    db.prepare('INSERT INTO workspaces (id, name, position, created_at) VALUES (?, ?, 0, ?)')
      .run(randomUUID(), DEFAULT_WORKSPACE_NAME, new Date().toISOString())
  }
  db.prepare('UPDATE boards SET workspace_id = (SELECT id FROM workspaces ORDER BY position, created_at LIMIT 1) WHERE workspace_id IS NULL').run()
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_boards_workspace ON boards(workspace_id, position);
    CREATE INDEX IF NOT EXISTS idx_workspace_members_user ON workspace_members(user_id);
  `)
  return migrated
}

/**
 * Adds the line shown next to the workspace name in the header. Empty rather than null,
 * for the same reason as the board description: the UI only asks whether it is blank.
 */
export function ensureWorkspaceDescription(db: Database.Database) {
  if (tableColumns(db, 'workspaces').has('description')) return false
  db.exec(`ALTER TABLE workspaces ADD COLUMN description TEXT NOT NULL DEFAULT ''`)
  return true
}

/** The time zone a workspace's dates and times of day are read in. Existing ones keep Berlin, the clock they always had. */
export function ensureWorkspaceTimeZone(db: Database.Database) {
  if (tableColumns(db, 'workspaces').has('time_zone')) return false
  db.exec(`ALTER TABLE workspaces ADD COLUMN time_zone TEXT NOT NULL DEFAULT '${DEFAULT_TIME_ZONE}'`)
  return true
}

/**
 * Ticket types: a workspace-owned vocabulary for what kind of thing a ticket is, and a
 * nullable pointer from each ticket. Mirrors `ensureWorkspaces`: the column on `tickets` is
 * what tells an upgrading database from one that has been here before, and every workspace
 * that exists at that moment gets the default set once — never again, so a workspace that
 * deletes "Todo" does not find it back after a restart.
 */
export function ensureTicketTypes(db: Database.Database) {
  const migrated = !tableColumns(db, 'tickets').has('type_id')
  if (migrated) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ticket_types (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name TEXT NOT NULL COLLATE NOCASE,
        color TEXT NOT NULL DEFAULT 'neutral',
        icon_kind TEXT NOT NULL CHECK (icon_kind IN ('lucide', 'image')),
        icon_value TEXT NOT NULL,
        position INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      ALTER TABLE tickets ADD COLUMN type_id TEXT REFERENCES ticket_types(id) ON DELETE SET NULL;
    `)
    for (const { id } of db.prepare('SELECT id FROM workspaces').all() as Array<{ id: string }>) seedDefaultTicketTypes(db, id)
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ticket_types_workspace_name ON ticket_types(workspace_id, name COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_ticket_types_workspace ON ticket_types(workspace_id, position);
    CREATE INDEX IF NOT EXISTS idx_tickets_type ON tickets(type_id);
  `)
  return migrated
}

function seedDefaultTicketTypes(db: Database.Database, workspaceId: string) {
  const insert = db.prepare('INSERT INTO ticket_types (id, workspace_id, name, color, icon_kind, icon_value, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const now = new Date().toISOString()
  DEFAULT_TICKET_TYPES.forEach((type, position) => {
    const [kind, value] = iconColumns(type.icon)
    insert.run(randomUUID(), workspaceId, type.name, type.color, kind, value, position, now)
  })
}

export function ensureWebhooks(db: Database.Database) {
  const existed = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'webhooks'").get())
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhooks (
      id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      events TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      created_by TEXT,
      /* Set when deliveries have failed for long enough that nobody is listening. */
      disabled_at TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_delivery_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_webhooks_board ON webhooks(board_id, enabled);

    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id TEXT PRIMARY KEY,
      webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
      event TEXT NOT NULL,
      at TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1,
      status INTEGER,
      error TEXT,
      duration_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries ON webhook_deliveries(webhook_id, at DESC);
  `)
  return !existed
}

/**
 * Moves a board's App Store Connect credentials off the `boards` row and into
 * `board_integrations`, one row per board and provider. A second import source then costs a
 * row rather than six columns. The `asc_*` columns are dropped once their values are across.
 */
export function ensureBoardIntegrations(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS board_integrations (
      id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('testflight', 'jira')),
      config TEXT NOT NULL DEFAULT '{}',
      secret TEXT,
      secret_label TEXT,
      secret_updated_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (board_id, provider)
    );
  `)
  if (!tableColumns(db, 'boards').has('asc_issuer_id')) return false
  type LegacyRow = {
    id: string; asc_issuer_id: string; asc_key_id: string; asc_app_id: string
    asc_private_key: string | null; asc_key_filename: string | null; asc_key_uploaded_at: string | null
  }
  const rows = db.prepare('SELECT id, asc_issuer_id, asc_key_id, asc_app_id, asc_private_key, asc_key_filename, asc_key_uploaded_at FROM boards').all() as LegacyRow[]
  const now = new Date().toISOString()
  const insert = db.prepare(`
    INSERT OR IGNORE INTO board_integrations (id, board_id, provider, config, secret, secret_label, secret_updated_at, created_at, updated_at)
    VALUES (?, ?, 'testflight', ?, ?, ?, ?, ?, ?)
  `)
  db.transaction(() => {
    for (const row of rows) {
      if (!(row.asc_issuer_id || row.asc_key_id || row.asc_app_id || row.asc_private_key)) continue
      // The key is already sealed; it moves as it is.
      insert.run(randomUUID(), row.id, JSON.stringify({ issuerId: row.asc_issuer_id, keyId: row.asc_key_id, appId: row.asc_app_id }),
        row.asc_private_key, row.asc_key_filename, row.asc_key_uploaded_at, now, now)
    }
    for (const column of ['asc_issuer_id', 'asc_key_id', 'asc_app_id', 'asc_private_key', 'asc_key_filename', 'asc_key_uploaded_at']) {
      db.exec(`ALTER TABLE boards DROP COLUMN ${column}`)
    }
  })()
  return true
}

/** Every sync run names the provider it pulled from; the ones before there was a choice were TestFlight. */
export function ensureSyncRunProvider(db: Database.Database) {
  const had = tableColumns(db, 'sync_runs').has('provider')
  if (!had) db.exec("ALTER TABLE sync_runs ADD COLUMN provider TEXT NOT NULL DEFAULT 'testflight'")
  db.exec('CREATE INDEX IF NOT EXISTS idx_sync_runs_board_provider ON sync_runs(board_id, provider, started_at DESC)')
  return !had
}

/**
 * Widens the CHECK on `tickets.source` to admit `jira_issue`. SQLite cannot alter a
 * constraint, so the table is rebuilt from its own stored definition — which keeps every
 * column a later migration added — and its indexes are put back afterwards.
 */
/**
 * Gives a ticket a start beside its due date, so it spans days on a timeline rather than
 * marking one. Existing tickets have none and behave exactly as before.
 */
export function ensureTicketStartDate(db: Database.Database) {
  if (tableColumns(db, 'tickets').has('start_date')) return false
  db.exec('ALTER TABLE tickets ADD COLUMN start_date TEXT')
  return true
}

/**
 * The days a ticket is out in the world — a campaign's run, an asset until its approval
 * expires — kept apart from the days it is worked on. Existing tickets have none.
 */
export function ensureTicketLiveWindow(db: Database.Database) {
  const columns = tableColumns(db, 'tickets')
  if (columns.has('live_from') && columns.has('live_until')) return false
  if (!columns.has('live_from')) db.exec('ALTER TABLE tickets ADD COLUMN live_from TEXT')
  if (!columns.has('live_until')) db.exec('ALTER TABLE tickets ADD COLUMN live_until TEXT')
  return true
}

/**
 * A third kind of lane beside open and done: live. Work there is finished, so its due date is
 * quiet and it ticks off as a subticket, but it is still running, so its live window warns.
 */
export function ensureLaneLive(db: Database.Database) {
  if (tableColumns(db, 'lanes').has('is_live')) return false
  db.exec('ALTER TABLE lanes ADD COLUMN is_live INTEGER NOT NULL DEFAULT 0 CHECK (is_live IN (0, 1))')
  return true
}

/**
 * Finish-to-start dependencies: the blocked ticket starts once the blocker ends. Either side
 * going takes the row with it; the operations keep both in one workspace and out of cycles.
 */
export function ensureTicketDependencies(db: Database.Database) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'ticket_dependencies'").get()
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticket_dependencies (
      blocker_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      blocked_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (blocker_id, blocked_id),
      CHECK (blocker_id <> blocked_id)
    );
    CREATE INDEX IF NOT EXISTS ticket_dependencies_blocked ON ticket_dependencies (blocked_id);
  `)
  return !exists
}

/**
 * Says how a ticket sits in time instead of reading it off its dates: none, a milestone (one
 * day, an event) or a lifecycle (work across days, then a live window). Existing tickets are
 * sorted once: start and due on the same day with no live window were drawn as a milestone
 * and become one, keeping the day as due date; anything else with a date is a lifecycle.
 */
export function ensureTicketSchedule(db: Database.Database) {
  if (tableColumns(db, 'tickets').has('schedule')) return false
  db.transaction(() => {
    db.exec("ALTER TABLE tickets ADD COLUMN schedule TEXT NOT NULL DEFAULT 'none' CHECK (schedule IN ('none', 'milestone', 'lifecycle'))")
    db.exec(`UPDATE tickets SET schedule = 'milestone', start_date = NULL
      WHERE start_date IS NOT NULL AND start_date = due_date AND live_from IS NULL AND live_until IS NULL`)
    db.exec(`UPDATE tickets SET schedule = 'lifecycle'
      WHERE schedule = 'none' AND COALESCE(start_date, due_date, live_from, live_until) IS NOT NULL`)
  })()
  return true
}

/**
 * An optional time of day, HH:MM in the workspace's time zone, beside the days that are an
 * event: a milestone's or a round's due date, and the start and end of a live window. The
 * days stay plain dates, so a client that knows nothing of times reads them as before.
 */
export function ensureTicketTimes(db: Database.Database) {
  const columns = tableColumns(db, 'tickets')
  const missing = ['due_time', 'live_from_time', 'live_until_time'].filter(name => !columns.has(name))
  for (const name of missing) db.exec(`ALTER TABLE tickets ADD COLUMN ${name} TEXT`)
  return missing.length > 0
}

/** A to-do list worked strictly top to bottom: its subtickets then wait on each other in turn. */
export function ensureTicketStrictOrder(db: Database.Database) {
  if (tableColumns(db, 'tickets').has('strict_order')) return false
  db.exec('ALTER TABLE tickets ADD COLUMN strict_order INTEGER NOT NULL DEFAULT 0 CHECK (strict_order IN (0, 1))')
  return true
}

/**
 * Recurring tickets: the rule beside the ticket, and a row per round gone by. The schedule
 * column keeps saying `milestone` for them — its check predates recurring tickets, and a
 * recurring ticket is a milestone that comes round again — so a rule is what tells them
 * apart (see `domainSchedule`). The return lane goes with its lane; the rounds with their ticket.
 */
export function ensureTicketRecurrence(db: Database.Database) {
  const columns = tableColumns(db, 'tickets')
  const existed = columns.has('recurrence_frequency')
  db.transaction(() => {
    if (!columns.has('recurrence_frequency')) db.exec("ALTER TABLE tickets ADD COLUMN recurrence_frequency TEXT CHECK (recurrence_frequency IN ('daily', 'weekly', 'monthly', 'yearly'))")
    if (!columns.has('recurrence_interval')) db.exec('ALTER TABLE tickets ADD COLUMN recurrence_interval INTEGER NOT NULL DEFAULT 1 CHECK (recurrence_interval >= 1)')
    if (!columns.has('recurrence_anchor')) db.exec('ALTER TABLE tickets ADD COLUMN recurrence_anchor TEXT')
    if (!columns.has('recurrence_until')) db.exec('ALTER TABLE tickets ADD COLUMN recurrence_until TEXT')
    if (!columns.has('recurrence_reset_todos')) db.exec('ALTER TABLE tickets ADD COLUMN recurrence_reset_todos INTEGER NOT NULL DEFAULT 1 CHECK (recurrence_reset_todos IN (0, 1))')
    if (!columns.has('recurrence_lane_id')) db.exec('ALTER TABLE tickets ADD COLUMN recurrence_lane_id TEXT REFERENCES lanes(id) ON DELETE SET NULL')
    db.exec(`
      CREATE TABLE IF NOT EXISTS ticket_rounds (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        due_date TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('done', 'missed', 'skipped')),
        todos_done INTEGER NOT NULL DEFAULT 0,
        todos_total INTEGER NOT NULL DEFAULT 0,
        open_todos TEXT NOT NULL DEFAULT '[]',
        closed_at TEXT NOT NULL,
        closed_by TEXT,
        UNIQUE (ticket_id, due_date)
      );
      CREATE INDEX IF NOT EXISTS idx_ticket_rounds_ticket ON ticket_rounds (ticket_id, due_date DESC);
    `)
    // How the ticket stood before the round closed, so the round can be opened again (`reopenRound`).
    if (!tableColumns(db, 'ticket_rounds').has('snapshot')) db.exec('ALTER TABLE ticket_rounds ADD COLUMN snapshot TEXT')
  })()
  return !existed
}

/**
 * Every finish-to-start dependency, as rows of (blocker_id, blocked_id, via_id): the ones set by
 * hand, with via_id null, and the ones a strict to-do list implies, with via_id the ticket
 * holding the list — there each subticket waits on the subticket before it. The latter are
 * never stored, so reordering the list or switching it to loose leaves nothing to clean up.
 */
const ALL_DEPENDENCIES = `(
  SELECT blocker_id, blocked_id, NULL AS via_id FROM ticket_dependencies
  UNION ALL
  SELECT previous, subticket_id, ticket_id FROM (
    SELECT td.ticket_id, td.subticket_id, LAG(td.subticket_id) OVER (PARTITION BY td.ticket_id ORDER BY td.position) AS previous
    FROM ticket_todos td JOIN tickets p ON p.id = td.ticket_id
    WHERE td.subticket_id IS NOT NULL AND p.strict_order = 1
  ) WHERE previous IS NOT NULL AND previous != subticket_id
)`

export function ensureTicketSourceJira(db: Database.Database) {
  const definition = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'tickets'").get() as { sql: string } | undefined
  if (!definition || definition.sql.includes("'jira_issue'")) return false
  const indexes = (db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'tickets' AND sql IS NOT NULL").all() as Array<{ sql: string }>).map(row => row.sql)
  const create = definition.sql
    .replace(/^CREATE TABLE\s+"?tickets"?\s*\(/i, 'CREATE TABLE tickets_migration (')
    .replace("'testflight_crash')", "'testflight_crash', 'jira_issue')")
  if (!create.startsWith('CREATE TABLE tickets_migration') || !create.includes("'jira_issue'")) {
    throw new Error('The tickets table definition was not recognised; the Jira migration did not run.')
  }
  const columns = [...tableColumns(db, 'tickets')].join(', ')
  db.pragma('foreign_keys = OFF')
  try {
    db.exec('BEGIN IMMEDIATE')
    db.exec(create)
    db.exec(`INSERT INTO tickets_migration (${columns}) SELECT ${columns} FROM tickets`)
    db.exec('DROP TABLE tickets')
    db.exec('ALTER TABLE tickets_migration RENAME TO tickets')
    for (const sql of indexes) db.exec(sql)
    db.exec('COMMIT')
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw error
  } finally {
    db.pragma('foreign_keys = ON')
  }
  const foreignKeyErrors = db.pragma('foreign_key_check') as unknown[]
  if (foreignKeyErrors.length) throw new Error('The SQLite migration created invalid foreign keys.')
  return true
}

type BoardRow = {
  id: string; name: string; description: string; position: number
  sync_limit: number; auto_author: number; import_type_id: string | null; created_at: string
  due_warning_days: number; due_alert_days: number
  // Nullable in the column (SQLite cannot add NOT NULL after the fact), never null in
  // practice: `ensureWorkspaces` adopts every orphan on start.
  workspace_id: string
}

type WorkspaceRow = { id: string; name: string; description: string; time_zone?: string; position: number; created_at: string }

type LaneRow = { id: string; board_id: string; name: string; position: number; is_import: number; is_done: number; is_live: number }

type TicketRow = {
  id: string; ticket_number: number; board_id: string; lane_id: string; title: string; description: string
  position: number; priority: TicketPriority; schedule?: TicketSchedule; start_date: string | null; due_date: string | null; live_from: string | null; live_until: string | null; due_time?: string | null; live_from_time?: string | null; live_until_time?: string | null; build_number: string | null; link: string | null; cover_attachment_id: string | null; card_images: string | null
  source: TicketSource; external_id: string | null; created_at: string; updated_at: string; archived_at: string | null
  category_id: string | null; author_id: string | null; assignee_id: string | null; type_id: string | null
  strict_order?: number
  recurrence_frequency?: RecurrenceFrequency | null; recurrence_interval?: number; recurrence_anchor?: string | null
  recurrence_until?: string | null; recurrence_reset_todos?: number; recurrence_lane_id?: string | null
}

/** The rule stored beside a ticket; null for one that does not recur. */
function recurrenceOf(row: Pick<TicketRow, 'recurrence_frequency' | 'recurrence_interval' | 'recurrence_anchor' | 'recurrence_until' | 'recurrence_reset_todos' | 'recurrence_lane_id'>): TicketRecurrence | null {
  if (!row.recurrence_frequency || !row.recurrence_anchor) return null
  return {
    frequency: row.recurrence_frequency,
    interval: row.recurrence_interval ?? 1,
    anchor: row.recurrence_anchor,
    until: row.recurrence_until ?? null,
    resetTodos: row.recurrence_reset_todos !== 0,
    returnLaneId: row.recurrence_lane_id ?? null
  }
}

/** A recurring ticket is stored as a milestone with a rule; see `ensureTicketRecurrence`. */
function domainSchedule(row: { schedule?: TicketSchedule; recurrence_frequency?: string | null }): TicketSchedule {
  return row.recurrence_frequency ? 'recurring' : row.schedule ?? 'none'
}

function storedSchedule(schedule: TicketSchedule): TicketSchedule {
  return schedule === 'recurring' ? 'milestone' : schedule
}

/** The rule's columns in the order the writes below list them. */
function recurrenceColumns(recurrence: TicketRecurrence | null): [string | null, number, string | null, string | null, number, string | null] {
  return recurrence
    ? [recurrence.frequency, recurrence.interval, recurrence.anchor, recurrence.until, recurrence.resetTodos ? 1 : 0, recurrence.returnLaneId]
    : [null, 1, null, null, 1, null]
}

/** How many past rounds a ticket carries; older ones stay in the table and the history. */
const ROUNDS_SHOWN = 12

type RoundRow = { due_date: string; outcome: RoundOutcome; todos_done: number; todos_total: number; open_todos: string; closed_at: string; closed_by: string | null }

function toRound(row: RoundRow): TicketRound {
  let open: string[] = []
  try {
    const parsed = JSON.parse(row.open_todos)
    if (Array.isArray(parsed)) open = parsed.map(String)
  } catch {
    // An unreadable list shows as none; the counts still stand.
  }
  return { date: row.due_date, outcome: row.outcome, todosDone: row.todos_done, todosTotal: row.todos_total, openTodos: open, closedAt: row.closed_at, closedBy: personById(row.closed_by) }
}

export function listRounds(ticketId: string, limit = ROUNDS_SHOWN): TicketRound[] {
  return (getDb().prepare('SELECT due_date, outcome, todos_done, todos_total, open_todos, closed_at, closed_by FROM ticket_rounds WHERE ticket_id = ? ORDER BY due_date DESC LIMIT ?')
    .all(ticketId, limit) as RoundRow[]).map(toRound)
}

type TicketTypeRow = {
  id: string; workspace_id: string; name: string; color: TicketTypeColor
  icon_kind: TicketTypeIcon['kind']; icon_value: string; position: number; created_at: string
}

function toTicketType(row: TicketTypeRow): TicketType {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    color: row.color,
    icon: row.icon_kind === 'image' ? { kind: 'image', dataUrl: row.icon_value } : { kind: 'lucide', name: row.icon_value as TicketTypeIconName },
    position: row.position,
    createdAt: row.created_at
  }
}

/** What a ticket carries of its type — everything but the image bytes. */
function toTicketTypeRef(type: TicketType): TicketTypeRef {
  return { id: type.id, name: type.name, color: type.color, icon: type.icon.kind === 'image' ? { kind: 'image' } : type.icon }
}

function iconColumns(icon: TicketTypeIcon): [TicketTypeIcon['kind'], string] {
  return icon.kind === 'image' ? ['image', icon.dataUrl] : ['lucide', icon.name]
}

function toBoard(row: BoardRow): Board {
  return { id: row.id, workspaceId: row.workspace_id, name: row.name, description: row.description, position: row.position, syncLimit: row.sync_limit, autoAuthor: Boolean(row.auto_author), importTypeId: row.import_type_id ?? null, dueWarningDays: row.due_warning_days, dueAlertDays: row.due_alert_days, createdAt: row.created_at }
}

type IntegrationRow = {
  id: string; board_id: string; provider: IntegrationProvider; config: string
  secret: string | null; secret_label: string | null; secret_updated_at: string | null
  created_at: string; updated_at: string
}

function integrationRow(boardId: string, provider: IntegrationProvider): IntegrationRow | undefined {
  return getDb().prepare('SELECT * FROM board_integrations WHERE board_id = ? AND provider = ?').get(boardId, provider) as IntegrationRow | undefined
}

/** The non-secret settings of a connection. Only strings live in here, so anything else reads as absent. */
function integrationConfig(row: IntegrationRow | undefined): Record<string, string> {
  if (!row) return {}
  try {
    const parsed = JSON.parse(row.config) as Record<string, unknown>
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  } catch {
    return {}
  }
}

interface IntegrationPatch {
  /** Merged over the stored settings; a key set to '' clears it. */
  config?: Record<string, string>
  /** Present means replace the secret — with null to remove it. Absent leaves it alone. */
  secret?: string | null
  secretLabel?: string | null
}

function upsertIntegration(boardId: string, provider: IntegrationProvider, patch: IntegrationPatch) {
  const db = getDb()
  const existing = integrationRow(boardId, provider)
  const now = new Date().toISOString()
  const config = JSON.stringify({ ...integrationConfig(existing), ...(patch.config || {}) })
  const replaceSecret = 'secret' in patch
  const secret = replaceSecret ? patch.secret ?? null : existing?.secret ?? null
  const secretLabel = replaceSecret ? patch.secretLabel ?? null : existing?.secret_label ?? null
  const secretUpdatedAt = replaceSecret ? (patch.secret ? now : null) : existing?.secret_updated_at ?? null
  if (existing) {
    db.prepare('UPDATE board_integrations SET config = ?, secret = ?, secret_label = ?, secret_updated_at = ?, updated_at = ? WHERE id = ?')
      .run(config, secret, secretLabel, secretUpdatedAt, now, existing.id)
  } else {
    db.prepare('INSERT INTO board_integrations (id, board_id, provider, config, secret, secret_label, secret_updated_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), boardId, provider, config, secret, secretLabel, secretUpdatedAt, now, now)
  }
}

function toCredentials(boardId: string): BoardCredentials {
  const row = integrationRow(boardId, 'testflight')
  const config = integrationConfig(row)
  return {
    issuerId: config.issuerId || '',
    keyId: config.keyId || '',
    appId: config.appId || '',
    keyFilename: row?.secret_label ?? null,
    keyUploadedAt: row?.secret_updated_at ?? null,
    complete: Boolean(config.issuerId && config.keyId && config.appId && row?.secret)
  }
}

function toJiraIntegration(boardId: string): JiraIntegration {
  const row = integrationRow(boardId, 'jira')
  const config = integrationConfig(row)
  return {
    siteUrl: config.siteUrl || '',
    email: config.email || '',
    jql: config.jql || '',
    tokenLabel: row?.secret_label ?? null,
    tokenUpdatedAt: row?.secret_updated_at ?? null,
    complete: Boolean(config.siteUrl && config.email && config.jql && row?.secret)
  }
}

function toLane(row: LaneRow): Lane {
  return { id: row.id, boardId: row.board_id, name: row.name, position: row.position, isImport: Boolean(row.is_import), isDone: Boolean(row.is_done), isLive: Boolean(row.is_live) }
}

/** Who is asking. Omitted for internal callers and tests, which see every board as an admin. */
export interface BoardViewer {
  userId: string
  instanceAdmin: boolean
}

export function boardMembers(boardId: string): BoardMember[] {
  const rows = getDb().prepare(`
    SELECT u.id AS userId, u.email, u.first_name AS firstName, u.last_name AS lastName, u.status,
           m.role, m.may_automate AS mayAutomate, m.added_at AS addedAt, u.kind = 'service' AS isService, m.via
    FROM board_access m
    JOIN users u ON u.id = m.user_id
    WHERE m.board_id = ?
    ORDER BY u.first_name COLLATE NOCASE, u.last_name COLLATE NOCASE, u.email COLLATE NOCASE
  `).all(boardId) as Array<Omit<BoardMember, 'mayAutomate' | 'isService' | 'avatarUrl' | 'icon'> & { mayAutomate: number; isService: number }>
  // SQLite has no boolean, so the flag arrives as 0 or 1 and is mapped rather than cast.
  // A board administrator always holds it: they may hand it to anybody, themselves included,
  // so withholding it from them would be a lock with the key beside it. The stored value is
  // left untouched, so demoting somebody to editor brings back whatever they were given.
  // An agent can only ever act through a token, so for it the flag is its membership: adding
  // it to a board without letting it work there would be a member who cannot do anything.
  return rows.map(row => ({
    ...row,
    ...avatarOf(row.userId),
    isService: Boolean(row.isService),
    mayAutomate: row.role === 'admin' || Boolean(row.isService) || Boolean(row.mayAutomate),
  }))
}

/**
 * Whether somebody may work this board through a token rather than the browser.
 *
 * Absent membership reads as false; the caller has already decided what a non-member is told.
 */
export function boardAutomationAllowed(boardId: string, userId: string): boolean {
  const row = getDb().prepare(`
    SELECT m.role, m.may_automate, u.kind FROM board_access m JOIN users u ON u.id = m.user_id
    WHERE m.board_id = ? AND m.user_id = ?
  `).get(boardId, userId) as { role: BoardRole; may_automate: number; kind: string } | undefined
  if (!row) return false
  // Same rule as `boardMembers` reports: an agent's membership is its permission to automate.
  return row.role === 'admin' || row.kind === 'service' || Boolean(row.may_automate)
}

function toWorkspace(row: WorkspaceRow): Workspace {
  return { id: row.id, name: row.name, description: row.description, timeZone: row.time_zone ?? DEFAULT_TIME_ZONE, position: row.position, createdAt: row.created_at }
}

export function workspaceMembers(workspaceId: string): WorkspaceMember[] {
  return (getDb().prepare(`
    SELECT u.id AS userId, u.email, u.first_name AS firstName, u.last_name AS lastName, u.status,
           m.role, m.added_at AS addedAt
    FROM workspace_members m
    JOIN users u ON u.id = m.user_id
    WHERE m.workspace_id = ?
    ORDER BY u.first_name COLLATE NOCASE, u.last_name COLLATE NOCASE, u.email COLLATE NOCASE
  `).all(workspaceId) as Array<Omit<WorkspaceMember, 'avatarUrl' | 'icon'>>).map(row => ({ ...row, ...avatarOf(row.userId) }))
}

/** The explicit role somebody holds on a workspace, or null when they hold none. */
export function workspaceRoleFor(workspaceId: string, userId: string): WorkspaceRole | null {
  const row = getDb().prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?').get(workspaceId, userId) as { role: WorkspaceRole } | undefined
  return row?.role || null
}

/**
 * Everybody who shares a workspace with this user: a member of one the user is in, or on a
 * board of one. "In" a workspace reads the same both ways — a membership row, or any of its
 * boards letting them in — so two people on different boards of one workspace count, and two
 * people in different workspaces of the same instance do not.
 *
 * It is what somebody without instance rights may be shown of the account list: the people
 * they could already come across, and nobody else's customers.
 */
export function principalsSharingWorkspaceWith(userId: string): Set<string> {
  const rows = getDb().prepare(`
    WITH mine AS (
      SELECT workspace_id FROM workspace_members WHERE user_id = ?
      UNION
      SELECT b.workspace_id FROM boards b JOIN board_access a ON a.board_id = b.id WHERE a.user_id = ?
    )
    SELECT user_id FROM workspace_members WHERE workspace_id IN (SELECT workspace_id FROM mine)
    UNION
    SELECT a.user_id FROM board_access a JOIN boards b ON b.id = a.board_id WHERE b.workspace_id IN (SELECT workspace_id FROM mine)
  `).all(userId, userId) as Array<{ user_id: string }>
  return new Set(rows.map(row => row.user_id))
}

/** Whether one of the workspace's boards lets this user in, membership row or not. */
export function workspaceReachableThroughBoards(workspaceId: string, userId: string): boolean {
  return Boolean(getDb().prepare(`
    SELECT 1 FROM boards b
    JOIN board_access m ON m.board_id = b.id AND m.user_id = ?
    WHERE b.workspace_id = ?
    LIMIT 1
  `).get(userId, workspaceId))
}

function toWorkspaceSummary(row: WorkspaceRow, viewer?: BoardViewer | null): WorkspaceSummary {
  return {
    ...toWorkspace(row),
    members: workspaceMembers(row.id),
    boardCount: (getDb().prepare('SELECT COUNT(*) AS value FROM boards WHERE workspace_id = ?').get(row.id) as { value: number }).value,
    // Same rule as the board summary: an instance admin — or an internal call — holds every
    // workspace. Everybody else gets their explicit role, or null for board-derived visibility.
    role: !viewer || viewer.instanceAdmin ? 'admin' : workspaceRoleFor(row.id, viewer.userId)
  }
}

export function listWorkspaces(viewer?: BoardViewer | null): WorkspaceSummary[] {
  const db = getDb()
  const scoped = viewer && !viewer.instanceAdmin
  const rows = (scoped
    ? db.prepare(`
        SELECT DISTINCT w.* FROM workspaces w
        LEFT JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = ?
        LEFT JOIN boards b ON b.workspace_id = w.id
        LEFT JOIN board_access bm ON bm.board_id = b.id AND bm.user_id = ?
        WHERE wm.user_id IS NOT NULL OR bm.user_id IS NOT NULL
        ORDER BY w.position, w.created_at
      `).all(viewer.userId, viewer.userId)
    : db.prepare('SELECT * FROM workspaces ORDER BY position, created_at').all()) as WorkspaceRow[]
  return rows.map(row => toWorkspaceSummary(row, viewer))
}

export function findWorkspace(id: string): Workspace | null {
  const row = getDb().prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as WorkspaceRow | undefined
  return row ? toWorkspace(row) : null
}

export function findWorkspaceSummary(id: string, viewer?: BoardViewer | null): WorkspaceSummary | null {
  const row = getDb().prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as WorkspaceRow | undefined
  return row ? toWorkspaceSummary(row, viewer) : null
}

export function countWorkspaces(): number {
  return (getDb().prepare('SELECT COUNT(*) AS value FROM workspaces').get() as { value: number }).value
}

export function countWorkspaceBoards(workspaceId: string): number {
  return (getDb().prepare('SELECT COUNT(*) AS value FROM boards WHERE workspace_id = ?').get(workspaceId) as { value: number }).value
}

/** Where a board lands when nobody named a workspace: the first one, by position. */
export function defaultWorkspaceId(): string {
  return (getDb().prepare('SELECT id FROM workspaces ORDER BY position, created_at LIMIT 1').get() as { id: string }).id
}

export function createWorkspace(name: string, creatorId: string | null = null): WorkspaceSummary {
  const db = getDb()
  const id = randomUUID()
  const now = new Date().toISOString()
  const position = (db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS position FROM workspaces').get() as { position: number }).position
  db.transaction(() => {
    db.prepare('INSERT INTO workspaces (id, name, position, created_at) VALUES (?, ?, ?, ?)').run(id, name, position, now)
    // The creator is an instance admin today, but an explicit row keeps their hold on the
    // workspace even if that instance role is ever taken away — same move as `createBoard`.
    if (creatorId) {
      db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role, added_at) VALUES (?, ?, 'admin', ?)").run(id, creatorId, now)
    }
    seedDefaultTicketTypes(db, id)
  })()
  return findWorkspaceSummary(id, creatorId ? { userId: creatorId, instanceAdmin: false } : null)!
}

export function updateWorkspace(id: string, input: { name?: string; description?: string; timeZone?: string }, viewer?: BoardViewer | null): WorkspaceSummary | null {
  const db = getDb()
  const row = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as WorkspaceRow | undefined
  if (!row) return null
  // `??` keeps an omitted field as it was, while an empty string really clears it.
  db.prepare('UPDATE workspaces SET name = ?, description = ?, time_zone = ? WHERE id = ?')
    .run(input.name ?? row.name, input.description ?? row.description, input.timeZone ?? row.time_zone ?? DEFAULT_TIME_ZONE, id)
  return findWorkspaceSummary(id, viewer)
}

/** The guards — no boards left behind, never the last workspace — belong to the operation. */
export function deleteWorkspace(id: string): boolean {
  return getDb().prepare('DELETE FROM workspaces WHERE id = ?').run(id).changes > 0
}

/** Takes any principal, like `setBoardMember`: a service identity may hold a workspace role. */
export function setWorkspaceMember(workspaceId: string, userId: string, role: WorkspaceRole): WorkspaceMember | null {
  if (!findWorkspace(workspaceId) || !findPrincipal(userId)) return null
  getDb().prepare(`
    INSERT INTO workspace_members (workspace_id, user_id, role, added_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role
  `).run(workspaceId, userId, role, new Date().toISOString())
  return workspaceMembers(workspaceId).find(member => member.userId === userId) || null
}

export function removeWorkspaceMember(workspaceId: string, userId: string): boolean {
  return getDb().prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?').run(workspaceId, userId).changes > 0
}

/** Re-homes a board. Membership travels with it, so nobody gains or loses any access. */
export function moveBoardToWorkspace(boardId: string, workspaceId: string, viewer?: BoardViewer | null): BoardSummary | null {
  const db = getDb()
  if (!findBoard(boardId) || !findWorkspace(workspaceId)) return null
  db.transaction(() => {
    const position = (db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS position FROM boards WHERE workspace_id = ?').get(workspaceId) as { position: number }).position
    db.prepare('UPDATE boards SET workspace_id = ?, position = ? WHERE id = ?').run(workspaceId, position, boardId)
    retargetTicketTypes(db, boardId, workspaceId)
    retargetImportType(db, boardId, workspaceId)
  })()
  return findBoardSummary(boardId, viewer)
}

/** The board's own import type follows the same rule as its tickets' types. */
function retargetImportType(db: Database.Database, boardId: string, workspaceId: string) {
  db.prepare(`
    UPDATE boards SET import_type_id = (
      SELECT target.id FROM ticket_types target
      JOIN ticket_types source ON source.name = target.name COLLATE NOCASE
      WHERE source.id = boards.import_type_id AND target.workspace_id = ?
    )
    WHERE id = ? AND import_type_id IS NOT NULL
  `).run(workspaceId, boardId)
}

/**
 * Points a board's tickets at the types of the workspace it now lives in, matched by name;
 * a type the new workspace does not know becomes "no type". Types belong to a workspace, so
 * a ticket must never keep naming one from a workspace its board has left.
 */
function retargetTicketTypes(db: Database.Database, boardId: string, workspaceId: string) {
  db.prepare(`
    UPDATE tickets SET type_id = (
      SELECT target.id FROM ticket_types target
      JOIN ticket_types source ON source.name = target.name COLLATE NOCASE
      WHERE source.id = tickets.type_id AND target.workspace_id = ?
    )
    WHERE board_id = ? AND type_id IS NOT NULL
  `).run(workspaceId, boardId)
}

export interface BoardDuplicateOptions {
  name: string
  workspaceId: string
  /** Off copies the structure — lanes, categories, labels, members — and nothing on it. */
  includeTickets: boolean
  creatorId: string | null
}

/** A file the caller still has to copy on disk; both paths are attachment-root-relative. */
export interface AttachmentCopy {
  from: string
  to: string
}

/**
 * Copies a board.
 *
 * Deliberately not copied, ever: the App Store Connect credentials (two boards spending one
 * Apple key would import every submission twice, and the key is the board's own), webhooks
 * (their secrets and receivers belong to the original), comments, activity, sync history and
 * audit entries (history stays where it happened).
 *
 * Attachment rows are written here, pointing at fresh paths; the bytes are copied by the
 * caller afterwards, because this transaction is synchronous and the filesystem is not.
 */
export function duplicateBoard(sourceId: string, options: BoardDuplicateOptions): { board: BoardSummary; attachmentCopies: AttachmentCopy[] } | null {
  const db = getDb()
  const source = db.prepare('SELECT * FROM boards WHERE id = ?').get(sourceId) as BoardRow | undefined
  if (!source || !findWorkspace(options.workspaceId)) return null
  const id = randomUUID()
  const now = new Date().toISOString()
  const attachmentCopies: AttachmentCopy[] = []
  db.transaction(() => {
    const position = (db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS position FROM boards WHERE workspace_id = ?').get(options.workspaceId) as { position: number }).position
    db.prepare('INSERT INTO boards (id, workspace_id, name, description, position, sync_limit, auto_author, import_type_id, due_warning_days, due_alert_days, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, options.workspaceId, options.name, source.description, position, source.sync_limit, source.auto_author, source.import_type_id ?? null, source.due_warning_days, source.due_alert_days, now)
    if (options.workspaceId !== source.workspace_id) retargetImportType(db, id, options.workspaceId)

    const laneIds = new Map<string, string>()
    for (const lane of db.prepare('SELECT * FROM lanes WHERE board_id = ? ORDER BY position').all(sourceId) as LaneRow[]) {
      const laneId = randomUUID()
      laneIds.set(lane.id, laneId)
      db.prepare('INSERT INTO lanes (id, board_id, name, position, is_import, is_done, is_live) VALUES (?, ?, ?, ?, ?, ?, ?)').run(laneId, id, lane.name, lane.position, lane.is_import, lane.is_done, lane.is_live)
    }

    const categoryIds = new Map<string, string>()
    for (const category of db.prepare('SELECT id, name, color FROM categories WHERE board_id = ?').all(sourceId) as Array<{ id: string; name: string; color: string }>) {
      const categoryId = randomUUID()
      categoryIds.set(category.id, categoryId)
      db.prepare('INSERT INTO categories (id, board_id, name, color) VALUES (?, ?, ?, ?)').run(categoryId, id, category.name, category.color)
    }

    const labelIds = new Map<string, string>()
    for (const label of db.prepare('SELECT id, name FROM labels WHERE board_id = ?').all(sourceId) as Array<{ id: string; name: string }>) {
      const labelId = randomUUID()
      labelIds.set(label.id, labelId)
      db.prepare('INSERT INTO labels (id, board_id, name) VALUES (?, ?, ?)').run(labelId, id, label.name)
    }

    // The team travels with the structure. The duplicator ends up an admin either way —
    // exactly as if they had created the board by hand.
    db.prepare('INSERT INTO board_members (board_id, user_id, role, may_automate, added_at) SELECT ?, user_id, role, may_automate, ? FROM board_members WHERE board_id = ?')
      .run(id, now, sourceId)
    if (options.creatorId) {
      db.prepare(`
        INSERT INTO board_members (board_id, user_id, role, added_at) VALUES (?, ?, 'admin', ?)
        ON CONFLICT (board_id, user_id) DO UPDATE SET role = 'admin'
      `).run(id, options.creatorId, now)
    }

    if (options.includeTickets) {
      // Numbers are unique instance-wide, so the whole batch draws from one counter read
      // once — the per-row MAX subquery `createTicket` uses would rescan for every ticket.
      let nextNumber = (db.prepare('SELECT COALESCE(MAX(ticket_number), 0) AS value FROM tickets').get() as { value: number }).value
      const insertTicket = db.prepare(`
        INSERT INTO tickets (id, ticket_number, board_id, lane_id, title, description, position, priority, schedule, start_date, due_date, live_from, live_until, due_time, live_from_time, live_until_time, build_number, source, external_id, created_at, updated_at, archived_at, author_id, assignee_id, category_id, type_id,
          strict_order, recurrence_frequency, recurrence_interval, recurrence_anchor, recurrence_until, recurrence_reset_todos, recurrence_lane_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const labelsOf = db.prepare('SELECT label_id FROM ticket_labels WHERE ticket_id = ?')
      const attachLabel = db.prepare('INSERT INTO ticket_labels (ticket_id, label_id) VALUES (?, ?)')
      // A copied subticket becomes a plain to-do: the ticket it stood for stays where it is.
      const todosOf = db.prepare(`
        SELECT COALESCE(st.title, td.text) AS text, CASE WHEN st.id IS NULL THEN td.completed ELSE COALESCE(MAX(sl.is_done, sl.is_live), 0) END AS completed, td.position,
          td.decision, td.decided_by, td.decided_at
        FROM ticket_todos td LEFT JOIN tickets st ON st.id = td.subticket_id LEFT JOIN lanes sl ON sl.id = st.lane_id
        WHERE td.ticket_id = ? ORDER BY td.position
      `)
      const insertTodo = db.prepare('INSERT INTO ticket_todos (id, ticket_id, text, completed, position, decision, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      const feedbackOf = db.prepare('SELECT * FROM apple_feedback WHERE ticket_id = ?')
      const insertFeedback = db.prepare(`
        INSERT INTO apple_feedback (ticket_id, feedback_type, comment, tester_id, device_model, os_version, locale, build_id, build_version, build_bundle_id, source_created_at, raw_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const linksOf = db.prepare('SELECT * FROM ticket_links WHERE ticket_id = ? ORDER BY position')
      const insertLink = db.prepare(`INSERT INTO ticket_links (id, ticket_id, url, display, position, preview_status, preview_title, preview_description, preview_site, preview_image, preview_fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      const attachmentsOf = db.prepare('SELECT * FROM attachments WHERE ticket_id = ?')
      const setCardImages = db.prepare('UPDATE tickets SET card_images = ?, cover_attachment_id = ? WHERE id = ?')
      const insertAttachment = db.prepare('INSERT INTO attachments (id, ticket_id, kind, filename, mime_type, size, relative_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')

      for (const ticket of db.prepare('SELECT * FROM tickets WHERE board_id = ?').all(sourceId) as TicketRow[]) {
        const ticketId = randomUUID()
        nextNumber += 1
        insertTicket.run(
          ticketId, nextNumber, id, laneIds.get(ticket.lane_id)!, ticket.title, ticket.description,
          ticket.position, ticket.priority, ticket.schedule ?? 'none', ticket.start_date, ticket.due_date, ticket.live_from, ticket.live_until,
          ticket.due_time ?? null, ticket.live_from_time ?? null, ticket.live_until_time ?? null, ticket.build_number, ticket.source,
          ticket.external_id, ticket.created_at, ticket.updated_at, ticket.archived_at,
          ticket.author_id, ticket.assignee_id, ticket.category_id ? categoryIds.get(ticket.category_id) ?? null : null,
          ticket.type_id,
          // The series comes along, its return lane mapped onto the copy's lanes; past rounds stay behind.
          ticket.strict_order ?? 0, ticket.recurrence_frequency ?? null, ticket.recurrence_interval ?? 1, ticket.recurrence_anchor ?? null, ticket.recurrence_until ?? null,
          ticket.recurrence_reset_todos ?? 1, ticket.recurrence_lane_id ? laneIds.get(ticket.recurrence_lane_id) ?? null : null
        )
        for (const row of labelsOf.all(ticket.id) as Array<{ label_id: string }>) {
          const labelId = labelIds.get(row.label_id)
          if (labelId) attachLabel.run(ticketId, labelId)
        }
        for (const todo of todosOf.all(ticket.id) as Array<{ text: string; completed: number; position: number; decision: string | null; decided_by: string | null; decided_at: string | null }>) {
          insertTodo.run(randomUUID(), ticketId, todo.text, todo.completed, todo.position, todo.decision, todo.decided_by, todo.decided_at)
        }
        const feedback = feedbackOf.get(ticket.id) as {
          feedback_type: string; comment: string | null; tester_id: string | null; device_model: string | null
          os_version: string | null; locale: string | null; build_id: string | null; build_version: string | null
          build_bundle_id: string | null; source_created_at: string; raw_json: string
        } | undefined
        if (feedback) {
          insertFeedback.run(
            ticketId, feedback.feedback_type, feedback.comment, feedback.tester_id, feedback.device_model,
            feedback.os_version, feedback.locale, feedback.build_id, feedback.build_version,
            feedback.build_bundle_id, feedback.source_created_at, feedback.raw_json
          )
        }
        // Old id to new, for the card's picked pictures.
        const copiedIds = new Map<string, string>()
        const copiedAttachments = new Set<string>()
        for (const link of linksOf.all(ticket.id) as TicketLinkRow[]) {
          // A thumbnail is a file like any attachment, and is copied with them.
          const imagePath = link.preview_image ? join(ticketId, `link-${randomUUID()}.jpg`) : null
          const linkId = randomUUID()
          copiedIds.set(link.id, linkId)
          insertLink.run(linkId, ticketId, link.url, link.display, link.position, link.preview_status, link.preview_title, link.preview_description, link.preview_site, imagePath, link.preview_fetched_at)
          if (link.preview_image && imagePath) attachmentCopies.push({ from: link.preview_image, to: imagePath })
        }
        for (const attachment of attachmentsOf.all(ticket.id) as Array<{ id: string; kind: string; filename: string; mime_type: string; size: number; relative_path: string; created_at: string }>) {
          const relativePath = join(ticketId, `${randomUUID()}${extname(attachment.relative_path)}`)
          const attachmentId = randomUUID()
          copiedIds.set(attachment.id, attachmentId)
          copiedAttachments.add(attachmentId)
          insertAttachment.run(attachmentId, ticketId, attachment.kind, attachment.filename, attachment.mime_type, attachment.size, relativePath, attachment.created_at)
          attachmentCopies.push({ from: attachment.relative_path, to: relativePath })
        }
        const picked = pickedCardImages(ticket.card_images, [...copiedIds.keys()].map(key => ({ id: key })))
        if (picked) {
          const copied = picked.map(pick => copiedIds.get(pick)!)
          setCardImages.run(JSON.stringify(copied), copied.find(pick => copiedAttachments.has(pick)) ?? null, ticketId)
        }
      }
      // Copied verbatim above; a copy landing in another workspace speaks that workspace's types.
      if (options.workspaceId !== source.workspace_id) retargetTicketTypes(db, id, options.workspaceId)
    }
  })()
  return {
    board: findBoardSummary(id, options.creatorId ? { userId: options.creatorId, instanceAdmin: false } : null)!,
    attachmentCopies
  }
}

/** Same contract as `reorderLanes`: every board of the workspace exactly once, or nothing. */
export function reorderWorkspaceBoards(workspaceId: string, orderedIds: string[]): boolean {
  const db = getDb()
  const existing = (db.prepare('SELECT id FROM boards WHERE workspace_id = ?').all(workspaceId) as Array<{ id: string }>).map(row => row.id)
  if (!existing.length) return false
  const known = new Set(existing)
  if (orderedIds.length !== known.size || orderedIds.some(id => !known.has(id))) return false
  const update = db.prepare('UPDATE boards SET position = ? WHERE id = ? AND workspace_id = ?')
  db.transaction(() => orderedIds.forEach((id, position) => update.run(position, id, workspaceId)))()
  return true
}

function toBoardSummary(row: BoardRow, viewer?: BoardViewer | null): BoardSummary {
  const members = boardMembers(row.id)
  const own = viewer ? members.find(member => member.userId === viewer.userId)?.role || null : null
  return {
    ...toBoard(row),
    credentials: toCredentials(row.id),
    jira: toJiraIntegration(row.id),
    lanes: listLanes(row.id),
    ticketCount: (getDb().prepare('SELECT COUNT(*) AS value FROM tickets WHERE board_id = ? AND archived_at IS NULL').get(row.id) as { value: number }).value,
    members,
    // An instance admin keeps full control of every board — outranking even a membership
    // row that says otherwise — so nobody can lock themselves out of their own server.
    // No viewer at all means an internal call, which is likewise unrestricted.
    role: !viewer || viewer.instanceAdmin ? 'admin' : own || 'viewer'
  }
}

export function listBoards(viewer?: BoardViewer | null): BoardSummary[] {
  const db = getDb()
  const scoped = viewer && !viewer.instanceAdmin
  // Board positions live per workspace now, so the workspaces order the list first.
  const rows = (scoped
    ? db.prepare(`
        SELECT b.* FROM boards b
        JOIN board_access m ON m.board_id = b.id AND m.user_id = ?
        JOIN workspaces w ON w.id = b.workspace_id
        ORDER BY w.position, w.created_at, b.position, b.created_at
      `).all(viewer.userId)
    : db.prepare(`
        SELECT b.* FROM boards b
        JOIN workspaces w ON w.id = b.workspace_id
        ORDER BY w.position, w.created_at, b.position, b.created_at
      `).all()) as BoardRow[]
  return rows.map(row => toBoardSummary(row, viewer))
}

/** The boards a user may see, or null when they may see all of them. */
export function accessibleBoardIds(viewer: BoardViewer): string[] | null {
  if (viewer.instanceAdmin) return null
  return (getDb().prepare('SELECT board_id FROM board_access WHERE user_id = ?').all(viewer.userId) as Array<{ board_id: string }>)
    .map(row => row.board_id)
}

/** The role a user holds on a board, or null when they hold none. */
export function boardRoleFor(boardId: string, userId: string): BoardRole | null {
  const row = getDb().prepare('SELECT role FROM board_access WHERE board_id = ? AND user_id = ?').get(boardId, userId) as { role: BoardRole } | undefined
  return row?.role || null
}

export function findBoard(id: string): Board | null {
  const row = getDb().prepare('SELECT * FROM boards WHERE id = ?').get(id) as BoardRow | undefined
  return row ? toBoard(row) : null
}

export function findBoardSummary(id: string, viewer?: BoardViewer | null): BoardSummary | null {
  const row = getDb().prepare('SELECT * FROM boards WHERE id = ?').get(id) as BoardRow | undefined
  return row ? toBoardSummary(row, viewer) : null
}

export function countBoards(): number {
  return (getDb().prepare('SELECT COUNT(*) AS value FROM boards').get() as { value: number }).value
}

export interface BoardCreateOptions {
  description?: string
  /**
   * The board's lanes, left to right, instead of the seeded Import/Backlog/In Progress/Done.
   * None of them is an import lane: that one belongs to the TestFlight and Jira connections,
   * which a board opened this way simply does not have until somebody sets one up in the UI.
   * Done and live exclude each other as they do in `updateLane`; live wins.
   */
  lanes?: Array<{ name: string; isDone?: boolean; isLive?: boolean }>
}

export function createBoard(name: string, creatorId: string | null = null, workspaceId?: string, options: BoardCreateOptions = {}): BoardSummary {
  const db = getDb()
  const id = randomUUID()
  const now = new Date().toISOString()
  // Callers that predate workspaces — and clients that never picked one — land in the default.
  const workspace = workspaceId ?? defaultWorkspaceId()
  const position = (db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS position FROM boards WHERE workspace_id = ?').get(workspace) as { position: number }).position
  // One transaction with the board itself, so a board never exists without its lanes — the
  // first non-import lane is its default lane, and every ticket write expects one to be there.
  const lanes = options.lanes?.length
    ? options.lanes.map(lane => ({ name: lane.name, isImport: false, isDone: Boolean(lane.isDone) && !lane.isLive, isLive: Boolean(lane.isLive) }))
    : newBoardLanes.map(lane => ({ ...lane, isDone: Boolean(lane.isDone), isLive: false }))
  db.transaction(() => {
    db.prepare('INSERT INTO boards (id, workspace_id, name, description, position, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, workspace, name, options.description ?? '', position, now)
    db.prepare(`UPDATE boards SET import_type_id = (${DEFAULT_IMPORT_TYPE_SQL}) WHERE id = ?`).run(id)
    const insertLane = db.prepare('INSERT INTO lanes (id, board_id, name, position, is_import, is_done, is_live) VALUES (?, ?, ?, ?, ?, ?, ?)')
    lanes.forEach((lane, lanePosition) => insertLane.run(randomUUID(), id, lane.name, lanePosition, lane.isImport ? 1 : 0, lane.isDone ? 1 : 0, lane.isLive ? 1 : 0))
    if (creatorId) {
      db.prepare("INSERT INTO board_members (board_id, user_id, role, added_at) VALUES (?, ?, 'admin', ?)").run(id, creatorId, now)
    }
  })()
  return findBoardSummary(id, creatorId ? { userId: creatorId, instanceAdmin: false } : null)!
}

export interface BoardUpdateInput {
  name?: string
  description?: string
  issuerId?: string
  keyId?: string
  appId?: string
  syncLimit?: number
  autoAuthor?: boolean
  /** Omitted leaves it alone; null clears it. */
  importTypeId?: string | null
  dueWarningDays?: number
  dueAlertDays?: number
  /** The Jira connection's settings; the token has its own route. */
  jira?: { siteUrl?: string; email?: string; jql?: string }
}

export function updateBoard(id: string, input: BoardUpdateInput, viewer?: BoardViewer | null): BoardSummary | null {
  const db = getDb()
  const row = db.prepare('SELECT * FROM boards WHERE id = ?').get(id) as BoardRow | undefined
  if (!row) return null
  db.transaction(() => {
    db.prepare('UPDATE boards SET name = ?, description = ?, sync_limit = ?, auto_author = ?, import_type_id = ?, due_warning_days = ?, due_alert_days = ? WHERE id = ?').run(
      input.name ?? row.name,
      input.description ?? row.description,
      input.syncLimit ?? row.sync_limit,
      input.autoAuthor === undefined ? row.auto_author : Number(input.autoAuthor),
      input.importTypeId === undefined ? row.import_type_id : input.importTypeId,
      input.dueWarningDays ?? row.due_warning_days,
      input.dueAlertDays ?? row.due_alert_days,
      id
    )
    const testflight = pick({ issuerId: input.issuerId, keyId: input.keyId, appId: input.appId })
    if (testflight) upsertIntegration(id, 'testflight', { config: testflight })
    const jira = input.jira && pick({ siteUrl: input.jira.siteUrl, email: input.jira.email, jql: input.jira.jql })
    if (jira) upsertIntegration(id, 'jira', { config: jira })
  })()
  return findBoardSummary(id, viewer)
}

/** The keys that were actually sent, or null when none were. */
function pick(values: Record<string, string | undefined>): Record<string, string> | null {
  const present = Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined)
  return present.length ? Object.fromEntries(present) : null
}

/** Returns the ids of the deleted tickets so the caller can drop their attachment folders. */
export class BoardNotEmptyError extends Error {
  constructor(public ticketCount: number, public archivedCount: number) {
    super(`This board still holds ${ticketCount} ticket${ticketCount === 1 ? '' : 's'}${archivedCount ? `, ${archivedCount} of them archived` : ''}. Only an empty board can be deleted this way.`)
  }
}

/**
 * Returns the ids of the deleted tickets so the caller can drop their attachment folders.
 *
 * `onlyIfEmpty` refuses a board with any ticket on it, archived ones included. The count and
 * the delete share one transaction, so a ticket filed in between cannot be swept away with it.
 */
export function deleteBoard(id: string, options: { onlyIfEmpty?: boolean; actor?: Actor | null } = {}): { ticketIds: string[]; keptTodos: number; droppedDependencies: number } | null {
  const db = getDb()
  const board = findBoard(id)
  if (!board) return null
  return db.transaction(() => {
    const rows = db.prepare('SELECT id, archived_at FROM tickets WHERE board_id = ?').all(id) as Array<{ id: string; archived_at: string | null }>
    if (options.onlyIfEmpty && rows.length) throw new BoardNotEmptyError(rows.length, rows.filter(row => row.archived_at).length)
    const left = detachFromOtherBoards(db, board, options.actor ?? null)
    db.prepare('DELETE FROM boards WHERE id = ?').run(id)
    return { ticketIds: rows.map(row => row.id), ...left }
  })()
}

/** The links from tickets on other boards into this one: what deleting it would cut. */
function linksIntoBoard(db: Database.Database, boardId: string) {
  const subtickets = db.prepare(`
    SELECT td.id AS todoId, td.ticket_id AS parentId, st.ticket_number AS number, st.title,
           COALESCE(MAX(sl.is_done, sl.is_live), 0) AS done
    FROM ticket_todos td
    JOIN tickets st ON st.id = td.subticket_id
    JOIN tickets p ON p.id = td.ticket_id
    LEFT JOIN lanes sl ON sl.id = st.lane_id
    WHERE st.board_id = ? AND p.board_id != ?
  `).all(boardId, boardId) as Array<{ todoId: string; parentId: string; number: number; title: string; done: number }>
  const dependencies = db.prepare(`
    SELECT d.blocked_id AS waitingId, b.ticket_number AS number, b.title
    FROM ticket_dependencies d
    JOIN tickets b ON b.id = d.blocker_id
    JOIN tickets w ON w.id = d.blocked_id
    WHERE b.board_id = ? AND w.board_id != ?
  `).all(boardId, boardId) as Array<{ waitingId: string; number: number; title: string }>
  return { subtickets, dependencies }
}

/**
 * What a board's deletion would leave behind on other boards, for the dialog that asks first.
 * `parents` are tickets elsewhere holding a subticket here; `waiting` ones that wait on a
 * ticket here.
 */
export function boardDeletionImpact(boardId: string): { tickets: number; archived: number; parents: number; subtickets: number; waiting: number } | null {
  const db = getDb()
  if (!findBoard(boardId)) return null
  const counts = db.prepare('SELECT COUNT(*) AS tickets, COUNT(archived_at) AS archived FROM tickets WHERE board_id = ?').get(boardId) as { tickets: number; archived: number }
  const { subtickets, dependencies } = linksIntoBoard(db, boardId)
  return {
    ...counts,
    parents: new Set(subtickets.map(row => row.parentId)).size,
    subtickets: subtickets.length,
    waiting: new Set(dependencies.map(row => row.waitingId)).size
  }
}

/**
 * Before a board's tickets go, tickets on other boards let go of them — visibly.
 *
 * Both links cascade with the ticket they point at, so left alone a parent elsewhere would
 * simply have a shorter to-do list afterwards, and might read as finished because the one
 * open step was a ticket on the board somebody deleted. Instead the step stays, as a plain
 * to-do under the subticket's title: open if the subticket was, ticked if it had reached a
 * done lane. The parent's history says what happened and why, and so does that of a ticket
 * that was waiting on one of these.
 */
function detachFromOtherBoards(db: Database.Database, board: Board, actor: Actor | null): { keptTodos: number; droppedDependencies: number } {
  const { subtickets, dependencies } = linksIntoBoard(db, board.id)
  const now = new Date().toISOString()
  const keep = db.prepare('UPDATE ticket_todos SET subticket_id = NULL, text = ?, completed = ? WHERE id = ?')
  const touch = db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?')
  for (const row of subtickets) {
    keep.run(row.title, row.done ? 1 : 0, row.todoId)
    touch.run(now, row.parentId)
    recordActivity(row.parentId, actor, 'subticket', { change: 'board_deleted', number: String(row.number), title: row.title, board: board.name })
  }
  for (const row of dependencies) {
    touch.run(now, row.waitingId)
    recordActivity(row.waitingId, actor, 'waits_on', { change: 'removed', reason: 'board_deleted', number: String(row.number), title: row.title, board: board.name })
  }
  return { keptTodos: subtickets.length, droppedDependencies: dependencies.length }
}

export function setBoardPrivateKey(id: string, pem: string, filename: string, viewer?: BoardViewer | null): BoardSummary | null {
  if (!findBoard(id)) return null
  upsertIntegration(id, 'testflight', { secret: encryptSecret(pem), secretLabel: filename })
  return findBoardSummary(id, viewer)
}

export function clearBoardPrivateKey(id: string, viewer?: BoardViewer | null): BoardSummary | null {
  if (!findBoard(id)) return null
  upsertIntegration(id, 'testflight', { secret: null })
  return findBoardSummary(id, viewer)
}

/** `label` is what the settings page shows in the token's place; it must not reveal the token. */
export function setBoardJiraToken(id: string, token: string, label: string, viewer?: BoardViewer | null): BoardSummary | null {
  if (!findBoard(id)) return null
  upsertIntegration(id, 'jira', { secret: encryptSecret(token), secretLabel: label })
  return findBoardSummary(id, viewer)
}

export function clearBoardJiraToken(id: string, viewer?: BoardViewer | null): BoardSummary | null {
  if (!findBoard(id)) return null
  upsertIntegration(id, 'jira', { secret: null })
  return findBoardSummary(id, viewer)
}

/** The import options every provider shares, read once per sync. */
function importOptions(row: BoardRow) {
  return { syncLimit: row.sync_limit, autoAuthor: Boolean(row.auto_author), importTypeId: row.import_type_id ?? null }
}

/** Server-only: decrypts the stored key. Never expose the result over the API. */
export function boardSyncCredentials(id: string): { issuerId: string; keyId: string; appId: string; privateKeyPem: string | null; syncLimit: number; autoAuthor: boolean; importTypeId: string | null } | null {
  const row = getDb().prepare('SELECT * FROM boards WHERE id = ?').get(id) as BoardRow | undefined
  if (!row) return null
  const integration = integrationRow(id, 'testflight')
  const config = integrationConfig(integration)
  return {
    issuerId: config.issuerId || '',
    keyId: config.keyId || '',
    appId: config.appId || '',
    privateKeyPem: integration?.secret ? decryptSecret(integration.secret) : null,
    ...importOptions(row)
  }
}

/** Server-only: decrypts the stored API token. Never expose the result over the API. */
export function boardJiraCredentials(id: string): { siteUrl: string; email: string; jql: string; token: string | null; syncLimit: number; autoAuthor: boolean; importTypeId: string | null } | null {
  const row = getDb().prepare('SELECT * FROM boards WHERE id = ?').get(id) as BoardRow | undefined
  if (!row) return null
  const integration = integrationRow(id, 'jira')
  const config = integrationConfig(integration)
  return {
    siteUrl: config.siteUrl || '',
    email: config.email || '',
    jql: config.jql || '',
    token: integration?.secret ? decryptSecret(integration.secret) : null,
    ...importOptions(row)
  }
}

export function listLanes(boardId: string): LaneSummary[] {
  const db = getDb()
  const rows = db.prepare('SELECT * FROM lanes WHERE board_id = ? ORDER BY position, name').all(boardId) as LaneRow[]
  const counts = db.prepare(`
    SELECT lane_id, SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN archived_at IS NULL THEN 0 ELSE 1 END) AS archived
    FROM tickets WHERE board_id = ? GROUP BY lane_id
  `).all(boardId) as Array<{ lane_id: string; active: number; archived: number }>
  const countByLane = new Map(counts.map(row => [row.lane_id, row]))
  return rows.map(row => ({
    ...toLane(row),
    ticketCount: countByLane.get(row.id)?.active || 0,
    archivedCount: countByLane.get(row.id)?.archived || 0
  }))
}

export function findLane(id: string): Lane | null {
  const row = getDb().prepare('SELECT * FROM lanes WHERE id = ?').get(id) as LaneRow | undefined
  return row ? toLane(row) : null
}

export function importLaneFor(boardId: string): Lane | null {
  const row = getDb().prepare('SELECT * FROM lanes WHERE board_id = ? AND is_import = 1').get(boardId) as LaneRow | undefined
  return row ? toLane(row) : null
}

/**
 * The board's import lane, added when it has none.
 *
 * Every board the UI opens is seeded with one; a board opened with lanes of its own (over the
 * API or MCP) is not, and there is no way to give a lane that role afterwards. Rather than have
 * an import refuse such a board for good, the lane appears the first time one is needed: named
 * Import, leftmost, where the seeded one sits. The board hides it while it is empty.
 */
export function ensureImportLane(boardId: string): Lane | null {
  const existing = importLaneFor(boardId)
  if (existing) return existing
  const db = getDb()
  if (!findBoard(boardId)) return null
  const id = randomUUID()
  db.transaction(() => {
    db.prepare('UPDATE lanes SET position = position + 1 WHERE board_id = ?').run(boardId)
    db.prepare('INSERT INTO lanes (id, board_id, name, position, is_import) VALUES (?, ?, ?, 0, 1)').run(id, boardId, 'Import')
  })()
  return findLane(id)
}

/** Where manual tickets are created and archived tickets land when their lane disappears. */
export function defaultLaneFor(boardId: string): Lane | null {
  const db = getDb()
  const row = (db.prepare('SELECT * FROM lanes WHERE board_id = ? AND is_import = 0 ORDER BY position LIMIT 1').get(boardId)
    || db.prepare('SELECT * FROM lanes WHERE board_id = ? ORDER BY position LIMIT 1').get(boardId)) as LaneRow | undefined
  return row ? toLane(row) : null
}

/** Added at the right end. Done and live exclude each other as in `updateLane`; live wins. */
export function createLane(boardId: string, name: string, flags: { isDone?: boolean; isLive?: boolean } = {}): Lane | null {
  const db = getDb()
  if (!findBoard(boardId)) return null
  const id = randomUUID()
  const isLive = Boolean(flags.isLive)
  const isDone = Boolean(flags.isDone) && !isLive
  const position = (db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS position FROM lanes WHERE board_id = ?').get(boardId) as { position: number }).position
  db.prepare('INSERT INTO lanes (id, board_id, name, position, is_import, is_done, is_live) VALUES (?, ?, ?, ?, 0, ?, ?)').run(id, boardId, name, position, Number(isDone), Number(isLive))
  return findLane(id)
}

/** Done and live exclude each other: switching one on switches the other off. */
export function updateLane(id: string, input: { name?: string; isDone?: boolean; isLive?: boolean }): Lane | null {
  const db = getDb()
  const lane = findLane(id)
  if (!lane) return null
  let isDone = input.isDone ?? lane.isDone
  let isLive = input.isLive ?? lane.isLive
  if (input.isLive) isDone = false
  else if (input.isDone) isLive = false
  // The import lane only ever holds new arrivals; it is neither.
  if (lane.isImport) isDone = isLive = false
  db.prepare('UPDATE lanes SET name = ?, is_done = ?, is_live = ? WHERE id = ?').run(input.name ?? lane.name, Number(isDone), Number(isLive), id)
  return findLane(id)
}

export function reorderLanes(boardId: string, orderedIds: string[]): LaneSummary[] | null {
  const db = getDb()
  const existing = listLanes(boardId)
  if (!existing.length) return null
  const known = new Set(existing.map(lane => lane.id))
  if (orderedIds.length !== known.size || orderedIds.some(id => !known.has(id))) return null
  const update = db.prepare('UPDATE lanes SET position = ? WHERE id = ? AND board_id = ?')
  db.transaction(() => orderedIds.forEach((id, position) => update.run(position, id, boardId)))()
  return listLanes(boardId)
}

/** `empty` deletes only a lane with no open tickets on it, and refuses otherwise. */
export type LaneDeleteMode = 'move' | 'archive' | 'empty'

export class LaneDeleteError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message)
  }
}

/**
 * Removes a lane. Its tickets either move to `targetLaneId` or are archived; archived
 * tickets are still reassigned to a surviving lane so restoring them has a destination.
 */
export function deleteLane(id: string, mode: LaneDeleteMode, targetLaneId?: string): LaneSummary[] {
  const db = getDb()
  const lane = findLane(id)
  if (!lane) throw new LaneDeleteError(404, 'Lane not found.')
  if (lane.isImport) throw new LaneDeleteError(409, 'The import lane cannot be deleted.')
  const siblings = listLanes(lane.boardId).filter(item => item.id !== id)
  if (!siblings.length) throw new LaneDeleteError(409, 'A board needs at least one lane.')

  const fallback = siblings.find(item => !item.isImport) || siblings[0]!
  const target = mode === 'move'
    ? siblings.find(item => item.id === targetLaneId)
    : fallback
  if (mode === 'move' && !target) throw new LaneDeleteError(422, 'Pick a lane to move the tickets to.')

  const now = new Date().toISOString()
  db.transaction(() => {
    // Counted inside the transaction, so a ticket landing in the lane meanwhile is refused
    // rather than quietly moved. Archived tickets do not count: they go to the fallback lane
    // as in `archive` mode, so restoring one still has somewhere to return to.
    if (mode === 'empty') {
      const open = (db.prepare('SELECT COUNT(*) AS value FROM tickets WHERE lane_id = ? AND archived_at IS NULL').get(id) as { value: number }).value
      if (open) throw new LaneDeleteError(409, `This lane still holds ${open} ticket${open === 1 ? '' : 's'}. Move them to another lane or archive them.`)
    }
    if (mode === 'archive') {
      db.prepare('UPDATE tickets SET archived_at = ?, updated_at = ? WHERE lane_id = ? AND archived_at IS NULL').run(now, now, id)
    }
    db.prepare('UPDATE tickets SET lane_id = ?, updated_at = ? WHERE lane_id = ?').run(target!.id, now, id)
    db.prepare('DELETE FROM lanes WHERE id = ?').run(id)
    if (mode === 'move') reindexLane(target!.id)
    const remaining = db.prepare('SELECT id FROM lanes WHERE board_id = ? ORDER BY position, name').all(lane.boardId) as Array<{ id: string }>
    const update = db.prepare('UPDATE lanes SET position = ? WHERE id = ?')
    remaining.forEach((item, position) => update.run(position, item.id))
  })()
  return listLanes(lane.boardId)
}

function hydrateTicket(row: TicketRow): Ticket {
  const db = getDb()
  const category = row.category_id
    ? db.prepare('SELECT id, name, color FROM categories WHERE id = ?').get(row.category_id) as Category | undefined
    : undefined
  const fullType = row.type_id ? findTicketType(row.type_id) : null
  const type = fullType ? toTicketTypeRef(fullType) : null
  const labels = db.prepare(`SELECT l.id, l.name FROM labels l JOIN ticket_labels tl ON tl.label_id = l.id WHERE tl.ticket_id = ? ORDER BY l.name`).all(row.id) as Label[]
  const feedbackRow = db.prepare('SELECT * FROM apple_feedback WHERE ticket_id = ?').get(row.id) as Record<string, string | null> | undefined
  const jiraRow = db.prepare('SELECT * FROM jira_issues WHERE ticket_id = ?').get(row.id) as JiraIssueRow | undefined
  const attachmentRows = db.prepare('SELECT id, kind, filename, mime_type, size FROM attachments WHERE ticket_id = ? ORDER BY created_at').all(row.id) as Array<{ id: string; kind: Attachment['kind']; filename: string; mime_type: string; size: number }>
  const todoRows = db.prepare(`
    SELECT td.id, td.text, td.completed, td.position, td.subticket_id, td.decision, td.decided_by, td.decided_at,
      st.ticket_number AS sub_number, st.title AS sub_title, st.board_id AS sub_board_id, st.lane_id AS sub_lane_id,
      st.archived_at AS sub_archived_at, sb.name AS sub_board_name, sl.name AS sub_lane_name, MAX(sl.is_done, sl.is_live) AS sub_done
    FROM ticket_todos td
    LEFT JOIN tickets st ON st.id = td.subticket_id
    LEFT JOIN boards sb ON sb.id = st.board_id
    LEFT JOIN lanes sl ON sl.id = st.lane_id
    WHERE td.ticket_id = ? ORDER BY td.position
  `).all(row.id) as TodoRow[]
  const links = (db.prepare('SELECT * FROM ticket_links WHERE ticket_id = ? ORDER BY position').all(row.id) as TicketLinkRow[]).map(toTicketLink)
  const commentCount = (db.prepare('SELECT COUNT(*) AS value FROM ticket_comments WHERE ticket_id = ?').get(row.id) as { value: number }).value
  const feedback: AppleFeedback | null = feedbackRow ? {
    feedbackType: feedbackRow.feedback_type as 'screenshot' | 'crash',
    comment: feedbackRow.comment ?? null,
    tester: personById(feedbackRow.tester_id),
    deviceModel: feedbackRow.device_model ?? null,
    osVersion: feedbackRow.os_version ?? null,
    locale: feedbackRow.locale ?? null,
    buildId: feedbackRow.build_id ?? null,
    buildVersion: feedbackRow.build_version ?? null,
    buildBundleId: feedbackRow.build_bundle_id ?? null,
    sourceCreatedAt: feedbackRow.source_created_at as string
  } : null
  const attachments: Attachment[] = attachmentRows.map(item => ({
    id: item.id,
    kind: item.kind,
    filename: item.filename,
    mimeType: item.mime_type,
    size: item.size,
    url: `/api/attachments/${item.id}`
  }))
  const author: TicketAuthor | null = personById(row.author_id)
  const todos: TicketTodo[] = todoRows.map(toTicketTodo)
  const cardImageIds = pickedCardImages(row.card_images, [...attachments, ...links])
  const recurrence = recurrenceOf(row)
  return {
    id: row.id,
    ticketNumber: row.ticket_number,
    boardId: row.board_id,
    laneId: row.lane_id,
    title: row.title,
    description: row.description,
    position: row.position,
    priority: row.priority,
    schedule: domainSchedule(row),
    startDate: row.start_date ?? null,
    dueDate: row.due_date,
    liveFrom: row.live_from ?? null,
    liveUntil: row.live_until ?? null,
    dueTime: row.due_date ? row.due_time ?? null : null,
    liveFromTime: row.live_from ? row.live_from_time ?? null : null,
    liveUntilTime: row.live_until ? row.live_until_time ?? null : null,
    recurrence,
    nextRound: recurrence && row.due_date ? nextRoundOf(recurrence, row.due_date) : null,
    rounds: recurrence ? listRounds(row.id) : [],
    buildNumber: row.build_number || feedback?.buildVersion || null,
    link: links[0]?.url ?? null,
    links,
    cardImageIds,
    coverAttachmentId: cardImageIds?.find(pick => attachments.some(item => item.id === pick)) ?? null,
    source: row.source,
    externalId: row.external_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
    author,
    assignee: personById(row.assignee_id),
    commentCount,
    category: category || null,
    type,
    labels,
    feedback,
    jira: jiraRow ? toJiraIssue(jiraRow) : null,
    attachments,
    todos,
    strictOrder: Boolean(row.strict_order),
    waitsOn: dependencyRefs('waitsOn', row.id)
  }
}

/**
 * The dates worth watching on the viewer's boards, each with the colour its board's lead
 * times give it: open work by its due date, and work in a live lane by the end of its live
 * window — there the due date has gone quiet, and what can still go wrong is a campaign that
 * outlives its run. Finished work in a done lane is left out. Ordered by workspace and board,
 * the most pressing first.
 */
/** The time zone of a board's workspace, which its days and times of day are read in. */
export function boardTimeZone(boardId: string): string {
  const row = getDb().prepare('SELECT w.time_zone FROM boards b JOIN workspaces w ON w.id = b.workspace_id WHERE b.id = ?').get(boardId) as { time_zone: string } | undefined
  return row?.time_zone ?? DEFAULT_TIME_ZONE
}

/** Today on a board: the date in its workspace's time zone. */
export function boardTodayOf(boardId: string, now = new Date()): string {
  return boardToday(now, boardTimeZone(boardId))
}

/** `today` as given (tests pin it), else today in that time zone. */
function todayIn(timeZone: string | null | undefined, today?: string): string {
  return today ?? boardToday(new Date(), timeZone ?? DEFAULT_TIME_ZONE)
}

export function listDueTickets(viewer: BoardViewer, today?: string): DueTicket[] {
  const scoped = !viewer.instanceAdmin
  const rows = getDb().prepare(`
    SELECT t.id, t.ticket_number, t.title, l.is_live,
      CASE WHEN l.is_live = 1 THEN t.live_until ELSE t.due_date END AS watched,
      b.id AS board_id, b.name AS board_name,
      b.due_warning_days, b.due_alert_days, w.id AS workspace_id, w.name AS workspace_name, w.time_zone
    FROM tickets t
    JOIN boards b ON b.id = t.board_id
    JOIN lanes l ON l.id = t.lane_id
    JOIN workspaces w ON w.id = b.workspace_id
    ${scoped ? 'JOIN board_access m ON m.board_id = b.id AND m.user_id = @userId' : ''}
    WHERE t.archived_at IS NULL AND l.is_done = 0
      AND CASE WHEN l.is_live = 1 THEN t.live_until ELSE t.due_date END IS NOT NULL
    ORDER BY w.position, w.created_at, b.position, b.created_at, watched, t.ticket_number
  `).all(scoped ? { userId: viewer.userId } : {}) as Array<{
    id: string; ticket_number: number; title: string; is_live: number; watched: string; board_id: string; board_name: string
    due_warning_days: number; due_alert_days: number; workspace_id: string; workspace_name: string; time_zone: string
  }>
  return rows.map(row => {
    const day = todayIn(row.time_zone, today)
    return {
      id: row.id, ticketNumber: row.ticket_number, title: row.title,
      kind: row.is_live ? 'live' as const : 'due' as const,
      date: row.watched,
      today: day,
      level: row.is_live
        ? liveLevel(row.watched, day, row.due_warning_days)
        : dueLevel(row.watched, day, { warningDays: row.due_warning_days, alertDays: row.due_alert_days }),
      boardId: row.board_id, boardName: row.board_name, workspaceId: row.workspace_id, workspaceName: row.workspace_name
    }
  })
}

/**
 * How late a go-live may still be announced: long enough to cover a server that was down over
 * a weekend, short enough that the first run after an upgrade does not announce every campaign
 * that went out months ago.
 */
export const LIVE_START_GRACE_DAYS = 7

/** What the clock noticed about one ticket's live window, written to its history once. */
export interface LiveSignal {
  ticketId: string
  boardId: string
  kind: 'went_live' | 'live_ending' | 'live_ended'
  /** The day the signal is about: `liveFrom` for going live, `liveUntil` for the end. */
  date: string
}

/**
 * Notes, once each, the moments a live window passes on its own, without anybody touching
 * the ticket: the first day out (`went_live`), the end coming into the board's warning range
 * (`live_ending`), and the last day gone by while the ticket is still in a live lane
 * (`live_ended`). Each lands in the ticket's history from the `system` channel, which is what
 * makes it show up in `whats_new` — and the caller sends the matching webhook.
 *
 * Once means once per date: the history entry carries the day it is about, so a window that is
 * moved signals again for its new date, and one that stays put never repeats itself however
 * often this runs. Going live does not care about the lane — the world does not wait for the
 * board to catch up, and a receiver can see from the lane whether it has. The end does: a
 * ticket already taken out of its live lane was taken down, and needs nobody's attention.
 * A go-live more than `LIVE_START_GRACE_DAYS` ago, or one whose window has already closed,
 * is not announced after the fact.
 */
export function sweepLiveWindows(pinnedToday?: string): LiveSignal[] {
  const db = getDb()
  const candidates = db.prepare(`
    SELECT t.id, t.board_id, t.live_from, t.live_until, l.is_live, b.due_warning_days, w.time_zone
    FROM tickets t
    JOIN lanes l ON l.id = t.lane_id
    JOIN boards b ON b.id = t.board_id
    JOIN workspaces w ON w.id = b.workspace_id
    WHERE t.archived_at IS NULL AND (t.live_from IS NOT NULL OR (t.live_until IS NOT NULL AND l.is_live = 1))
  `).all() as Array<{ id: string; board_id: string; live_from: string | null; live_until: string | null; is_live: number; due_warning_days: number; time_zone: string }>

  const noted = db.prepare(`SELECT 1 FROM ticket_activity WHERE ticket_id = ? AND kind = ? AND json_extract(payload, '$.date') = ?`)
  const signals: LiveSignal[] = []
  for (const row of candidates) {
    const wanted: Array<Omit<LiveSignal, 'ticketId' | 'boardId'>> = []
    const today = todayIn(row.time_zone, pinnedToday)
    const untilDays = row.live_until ? daysUntil(row.live_until, today) : null
    const fromDays = row.live_from ? daysUntil(row.live_from, today) : null
    if (row.live_from && fromDays !== null && fromDays <= 0 && fromDays >= -LIVE_START_GRACE_DAYS && (untilDays === null || untilDays >= 0)) {
      wanted.push({ kind: 'went_live', date: row.live_from })
    }
    if (row.is_live && row.live_until && untilDays !== null) {
      if (untilDays < 0) wanted.push({ kind: 'live_ended', date: row.live_until })
      else if (untilDays <= row.due_warning_days) wanted.push({ kind: 'live_ending', date: row.live_until })
    }
    for (const signal of wanted) {
      if (noted.get(row.id, signal.kind, signal.date)) continue
      signals.push({ ticketId: row.id, boardId: row.board_id, ...signal })
    }
  }

  const write = db.prepare('INSERT INTO ticket_activity (id, ticket_id, actor_id, agent_id, channel, kind, payload, created_at) VALUES (?, ?, NULL, NULL, \'system\', ?, ?, ?)')
  db.transaction(() => {
    const now = new Date().toISOString()
    for (const signal of signals) write.run(randomUUID(), signal.ticketId, signal.kind, JSON.stringify({ date: signal.date }), now)
  })()
  return signals
}

/** What closing a round did: which one ended, how, and which started — null once the series is over. */
export interface RoundSignal {
  ticketId: string
  boardId: string
  kind: 'new_round' | 'round_missed'
  /** The day the round that closed was due. */
  date: string
  outcome: RoundOutcome
  next: string | null
}

/**
 * Ends the round of a recurring ticket that is on now and starts the next: the round is kept
 * with how far its to-do list got, the plain to-dos are unticked and the decisions opened again
 * (unless the series keeps them), the card goes back to its return lane, and the due date moves
 * on. Subtickets are tickets of their own and are left as they are.
 *
 * `outcome` is a person's: `done` or `skipped`, closed now, and the next round is the first one
 * after today (or after the current round, when that is still ahead). Without it the calendar
 * closes the round because the next one has come: it was done if the card sits in a done or live
 * lane or every to-do is ticked, and missed otherwise; the round that starts is the one due on
 * the latest day up to today, so a server that was down does not stack up rounds nobody saw.
 * Null for a ticket that does not recur, or whose round the calendar has closed already.
 */
export function closeRound(ticketId: string, outcome: Exclude<RoundOutcome, 'missed'> | null, actor: ActivityAuthor | null, pinnedToday?: string): RoundSignal | null {
  const db = getDb()
  const ticket = findTicket(ticketId)
  if (!ticket || ticket.archivedAt || !ticket.recurrence || !ticket.dueDate) return null
  const today = pinnedToday ?? boardTodayOf(ticket.boardId)
  const rule = ticket.recurrence
  const due = ticket.dueDate
  if (!outcome && db.prepare('SELECT 1 FROM ticket_rounds WHERE ticket_id = ? AND due_date = ?').get(ticketId, due)) return null
  const lane = findLane(ticket.laneId)
  const finished = Boolean(lane?.isDone || lane?.isLive) || (ticket.todos.length > 0 && ticket.todos.every(todo => todo.completed))
  const result: RoundOutcome = outcome ?? (finished ? 'done' : 'missed')
  let next: string | null
  if (outcome) {
    next = nextRoundOf(rule, due > today ? due : today)
  } else {
    const on = occurrenceOnOrBefore(rule, rule.until && rule.until < today ? rule.until : today)
    next = on && on > due ? on : null
  }

  const now = new Date().toISOString()
  db.transaction(() => {
    const snapshot: RoundSnapshot = {
      laneId: ticket.laneId,
      index: (db.prepare('SELECT id FROM tickets WHERE lane_id = ? AND archived_at IS NULL ORDER BY position, created_at').all(ticket.laneId) as Array<{ id: string }>).findIndex(row => row.id === ticketId),
      todos: db.prepare('SELECT id, completed, decision, decided_by AS decidedBy, decided_at AS decidedAt FROM ticket_todos WHERE ticket_id = ?').all(ticketId) as RoundSnapshot['todos']
    }
    db.prepare(`
      INSERT INTO ticket_rounds (id, ticket_id, due_date, outcome, todos_done, todos_total, open_todos, closed_at, closed_by, snapshot)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (ticket_id, due_date) DO UPDATE SET outcome = excluded.outcome, todos_done = excluded.todos_done,
        todos_total = excluded.todos_total, open_todos = excluded.open_todos, closed_at = excluded.closed_at, closed_by = excluded.closed_by,
        snapshot = excluded.snapshot
    `).run(
      randomUUID(), ticketId, due, result, ticket.todos.filter(todo => todo.completed).length, ticket.todos.length,
      JSON.stringify(ticket.todos.filter(todo => !todo.completed).map(todo => todo.text)), now, actor?.principalId ?? null,
      JSON.stringify(snapshot)
    )
    recordActivity(ticketId, actor, result === 'missed' ? 'round_missed' : 'new_round', { date: due, outcome: result, next })
    if (!next) return
    if (rule.resetTodos) {
      db.prepare('UPDATE ticket_todos SET completed = 0, decided_by = NULL, decided_at = NULL WHERE ticket_id = ? AND subticket_id IS NULL').run(ticketId)
      const decisions = db.prepare('SELECT id, decision FROM ticket_todos WHERE ticket_id = ? AND decision IS NOT NULL').all(ticketId) as Array<{ id: string; decision: string }>
      const reopen = db.prepare('UPDATE ticket_todos SET decision = ? WHERE id = ?')
      for (const row of decisions) {
        const decision = parseDecision(row.decision)
        if (decision) reopen.run(JSON.stringify({ ...decision, chosen: [], other: null }), row.id)
      }
    }
    db.prepare('UPDATE tickets SET due_date = ?, updated_at = ? WHERE id = ?').run(next, now, ticketId)
    const home = rule.returnLaneId ? findLane(rule.returnLaneId) : null
    if (home && home.boardId === ticket.boardId && home.id !== ticket.laneId) moveTicket(ticketId, home.id, 0, actor)
  })()
  return { ticketId, boardId: ticket.boardId, kind: result === 'missed' ? 'round_missed' : 'new_round', date: due, outcome: result, next }
}

/** How a ticket stood as its round closed: its place on the board and its to-dos. */
interface RoundSnapshot {
  laneId: string
  index: number
  todos: Array<{ id: string; completed: number; decision: string | null; decidedBy: string | null; decidedAt: string | null }>
}

/**
 * Opens the last closed round again, as if it had never closed: the due date goes back to it,
 * the to-dos and decisions to how they stood, the card to the lane and place it left. A round
 * closed before snapshots were kept gets its date back and nothing else. Null when there is no
 * round that may be opened (see `reopenableRound`).
 */
export function reopenRound(ticketId: string, actor: ActivityAuthor | null, pinnedToday?: string): { date: string; outcome: RoundOutcome } | null {
  const db = getDb()
  const ticket = findTicket(ticketId)
  if (!ticket) return null
  const today = pinnedToday ?? boardTodayOf(ticket.boardId)
  const date = reopenableRound(ticket, today)
  if (!date) return null
  const row = db.prepare('SELECT outcome, snapshot FROM ticket_rounds WHERE ticket_id = ? AND due_date = ?').get(ticketId, date) as { outcome: RoundOutcome; snapshot: string | null } | undefined
  if (!row) return null
  let snapshot: RoundSnapshot | null = null
  try {
    snapshot = row.snapshot ? JSON.parse(row.snapshot) as RoundSnapshot : null
  } catch {
    snapshot = null
  }
  db.transaction(() => {
    db.prepare('DELETE FROM ticket_rounds WHERE ticket_id = ? AND due_date = ?').run(ticketId, date)
    db.prepare('UPDATE tickets SET due_date = ?, updated_at = ? WHERE id = ?').run(date, new Date().toISOString(), ticketId)
    if (snapshot) {
      const restore = db.prepare('UPDATE ticket_todos SET completed = ?, decision = ?, decided_by = ?, decided_at = ? WHERE id = ? AND ticket_id = ? AND subticket_id IS NULL')
      for (const todo of snapshot.todos) restore.run(todo.completed, todo.decision, todo.decidedBy, todo.decidedAt, todo.id, ticketId)
      const lane = findLane(snapshot.laneId)
      if (lane && lane.boardId === ticket.boardId && lane.id !== ticket.laneId) moveTicket(ticketId, lane.id, Math.max(0, snapshot.index), actor)
    }
    recordActivity(ticketId, actor, 'round_reopened', { date, outcome: row.outcome })
  })()
  return { date, outcome: row.outcome }
}

/**
 * Closes every round whose time is up: the next round of its series has come, or, for the
 * last round of a series, the day after it. Each round closes once — the row it leaves behind
 * is what keeps a later pass from closing it again.
 */
export function sweepRounds(pinnedToday?: string): RoundSignal[] {
  const rows = getDb().prepare(`
    SELECT t.id, t.due_date, t.recurrence_frequency, t.recurrence_interval, t.recurrence_anchor, t.recurrence_until, t.recurrence_reset_todos, t.recurrence_lane_id, w.time_zone
    FROM tickets t
    JOIN boards b ON b.id = t.board_id
    JOIN workspaces w ON w.id = b.workspace_id
    WHERE t.archived_at IS NULL AND t.recurrence_frequency IS NOT NULL AND t.due_date IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM ticket_rounds r WHERE r.ticket_id = t.id AND r.due_date = t.due_date)
  `).all() as Array<Pick<TicketRow, 'id' | 'due_date' | 'recurrence_frequency' | 'recurrence_interval' | 'recurrence_anchor' | 'recurrence_until' | 'recurrence_reset_todos' | 'recurrence_lane_id'> & { time_zone: string }>
  const signals: RoundSignal[] = []
  for (const row of rows) {
    const today = todayIn(row.time_zone, pinnedToday)
    const rule = recurrenceOf(row)
    if (!rule || !row.due_date || today < roundCloses(rule, row.due_date)) continue
    const signal = closeRound(row.id, null, SYSTEM_AUTHOR, today)
    if (signal) signals.push(signal)
  }
  return signals
}

/**
 * The stored pick, less whatever has left the ticket since. A pick of which nothing is left
 * goes back to unpicked rather than to an empty card: nobody chose to see nothing.
 */
function pickedCardImages(stored: string | null, present: Array<{ id: string }>): string[] | null {
  if (stored === null) return null
  let picked: unknown
  try {
    picked = JSON.parse(stored)
  } catch {
    return null
  }
  if (!Array.isArray(picked)) return null
  if (!picked.length) return []
  const ids = new Set(present.map(item => item.id))
  const kept = picked.filter((id): id is string => typeof id === 'string' && ids.has(id))
  return kept.length ? kept : null
}

export function listTickets(boardId: string, archived = false): Ticket[] {
  const rows = getDb().prepare(`
    SELECT t.* FROM tickets t
    JOIN lanes l ON l.id = t.lane_id
    WHERE t.board_id = ? AND t.archived_at IS ${archived ? 'NOT ' : ''}NULL
    ORDER BY l.position, t.position, t.created_at
  `).all(boardId) as TicketRow[]
  return rows.map(hydrateTicket)
}

/**
 * The same tickets, one page at a time.
 *
 * Ordered by ticket number rather than by lane and position, which is what the board view
 * uses: a cursor has to be stable, and lane order is exactly the thing a caller paging
 * through a board is likely to be changing underneath itself. The number never moves.
 *
 * The cursor is the last number seen, so a page boundary is `ticket_number > cursor`.
 */
export function listTicketsPage(boardId: string, options: { archived?: boolean; limit: number; cursor?: number | null }): { tickets: Ticket[]; nextCursor: number | null } {
  const rows = getDb().prepare(`
    SELECT t.* FROM tickets t
    WHERE t.board_id = ? AND t.archived_at IS ${options.archived ? 'NOT ' : ''}NULL
      AND t.ticket_number > ?
    ORDER BY t.ticket_number
    LIMIT ?
  `).all(boardId, options.cursor ?? 0, options.limit + 1) as TicketRow[]

  // One row past the page is how the presence of a next page is known without a second count.
  const hasMore = rows.length > options.limit
  const page = hasMore ? rows.slice(0, options.limit) : rows
  return {
    tickets: page.map(hydrateTicket),
    nextCursor: hasMore ? page.at(-1)!.ticket_number : null
  }
}

export function findTicket(id: string): Ticket | null {
  const row = getDb().prepare('SELECT * FROM tickets WHERE id = ?').get(id) as TicketRow | undefined
  return row ? hydrateTicket(row) : null
}

/**
 * The id behind a ticket number.
 *
 * Numbers are unique across the instance rather than per board, so this needs nothing to
 * disambiguate it. That is the point: "ticket 42" is how a person — and an agent reading
 * after them — refers to one, and resolving it should not cost a board lookup first.
 */
export function ticketIdByNumber(ticketNumber: number): string | null {
  const row = getDb().prepare('SELECT id FROM tickets WHERE ticket_number = ?').get(ticketNumber) as { id: string } | undefined
  return row?.id ?? null
}

export function listCategories(boardId: string): CategorySummary[] {
  return getDb().prepare(`
    SELECT c.id, c.name, c.color, COUNT(t.id) AS ticketCount
    FROM categories c
    LEFT JOIN tickets t ON t.category_id = c.id
    WHERE c.board_id = ?
    GROUP BY c.id, c.name, c.color
    ORDER BY c.name COLLATE NOCASE
  `).all(boardId) as CategorySummary[]
}

export function findCategory(id: string): { id: string; boardId: string; name: string; color: CategoryColor } | null {
  const row = getDb().prepare('SELECT id, board_id, name, color FROM categories WHERE id = ?').get(id) as { id: string; board_id: string; name: string; color: CategoryColor } | undefined
  return row ? { id: row.id, boardId: row.board_id, name: row.name, color: row.color } : null
}

export class CategoryNameTakenError extends Error {
  constructor(message: string) {
    super(message)
  }
}

/** Renaming and recolouring share one call, so a rename cannot lose the colour. */
export function updateCategory(id: string, input: { name?: string; color?: CategoryColor }): Category | null {
  const db = getDb()
  const existing = findCategory(id)
  if (!existing) return null
  const name = input.name?.trim() || existing.name
  // The unique index is board-scoped, so only a sibling of the same board can clash.
  const clash = db.prepare('SELECT id FROM categories WHERE board_id = ? AND name = ? COLLATE NOCASE AND id <> ?')
    .get(existing.boardId, name, id) as { id: string } | undefined
  if (clash) throw new CategoryNameTakenError(`This board already has a category named “${name}”.`)
  db.prepare('UPDATE categories SET name = ?, color = ? WHERE id = ?').run(name, input.color ?? existing.color, id)
  const row = findCategory(id)!
  return { id: row.id, name: row.name, color: row.color }
}

export function deleteCategory(id: string) {
  return getDb().prepare('DELETE FROM categories WHERE id = ?').run(id).changes > 0
}

/**
 * A category opened on its own rather than by a ticket naming it. Same row `resolveCategoryId`
 * writes, with a colour; a name the board already has (in any case) is refused, not reused,
 * because the caller asked for a new one and should learn that it exists.
 */
export function createCategory(boardId: string, name: string, color: CategoryColor = 'neutral'): Category | null {
  const db = getDb()
  if (!findBoard(boardId)) return null
  const cleanName = name.trim()
  if (db.prepare('SELECT 1 FROM categories WHERE board_id = ? AND name = ? COLLATE NOCASE').get(boardId, cleanName)) {
    throw new CategoryNameTakenError(`This board already has a category named “${cleanName}”.`)
  }
  const id = randomUUID()
  db.prepare('INSERT INTO categories (id, board_id, name, color) VALUES (?, ?, ?, ?)').run(id, boardId, cleanName, color)
  return { id, name: cleanName, color }
}

/** A board's label by name, matched the way tickets match them: case-insensitively. */
function findLabelByName(boardId: string, name: string): { id: string; name: string } | null {
  return (getDb().prepare('SELECT id, name FROM labels WHERE board_id = ? AND name = ? COLLATE NOCASE').get(boardId, name.trim()) as { id: string; name: string } | undefined) ?? null
}

export interface LabelChange {
  /** The label that carries the tickets afterwards; null after a delete. */
  label: { id: string; name: string } | null
  /** Tickets that carried the label before. */
  ticketsTouched: number
  /** Whether the new name already belonged to another label, which now holds the tickets of both. */
  merged: boolean
}

/**
 * Renames a board's label. Onto a name another label of the board already has, the two merge:
 * every ticket ends up with that one label, once — `INSERT OR IGNORE` skips the tickets that
 * carried both — and the old row goes. A merge never raises a ticket's label count, so the
 * twelve-label cap holds without being checked. Null when the board has no such label.
 */
export function renameLabel(boardId: string, name: string, newName: string): LabelChange | null {
  const db = getDb()
  const source = findLabelByName(boardId, name)
  if (!source) return null
  const cleanName = newName.trim()
  const now = new Date().toISOString()
  return db.transaction(() => {
    const ticketIds = (db.prepare('SELECT ticket_id FROM ticket_labels WHERE label_id = ?').all(source.id) as Array<{ ticket_id: string }>).map(row => row.ticket_id)
    const target = findLabelByName(boardId, cleanName)
    let label = { id: source.id, name: cleanName }
    const merged = Boolean(target && target.id !== source.id)
    if (target && merged) {
      db.prepare('INSERT OR IGNORE INTO ticket_labels (ticket_id, label_id) SELECT ticket_id, ? FROM ticket_labels WHERE label_id = ?').run(target.id, source.id)
      db.prepare('DELETE FROM labels WHERE id = ?').run(source.id)
      label = target
    } else {
      // Also the case-only rename, "ios" to "iOS": the same row under its new spelling.
      db.prepare('UPDATE labels SET name = ? WHERE id = ?').run(cleanName, source.id)
    }
    touchTickets(ticketIds, now)
    return { label, ticketsTouched: ticketIds.length, merged }
  })()
}

/** Takes the label off every ticket of the board and drops it. Null when there is none. */
export function deleteLabel(boardId: string, name: string): LabelChange | null {
  const db = getDb()
  const source = findLabelByName(boardId, name)
  if (!source) return null
  const now = new Date().toISOString()
  return db.transaction(() => {
    const ticketIds = (db.prepare('SELECT ticket_id FROM ticket_labels WHERE label_id = ?').all(source.id) as Array<{ ticket_id: string }>).map(row => row.ticket_id)
    // `ticket_labels` cascades with the label.
    db.prepare('DELETE FROM labels WHERE id = ?').run(source.id)
    touchTickets(ticketIds, now)
    return { label: null, ticketsTouched: ticketIds.length, merged: false }
  })()
}

function touchTickets(ticketIds: string[], at: string) {
  const update = getDb().prepare('UPDATE tickets SET updated_at = ? WHERE id = ?')
  for (const ticketId of ticketIds) update.run(at, ticketId)
}

/* ── ticket types ───────────────────────────────────────────────────────── */

export function listTicketTypes(workspaceId: string): TicketTypeSummary[] {
  const rows = getDb().prepare(`
    SELECT tt.*, COUNT(t.id) AS ticket_count
    FROM ticket_types tt
    LEFT JOIN tickets t ON t.type_id = tt.id
    WHERE tt.workspace_id = ?
    GROUP BY tt.id
    ORDER BY tt.position, tt.created_at
  `).all(workspaceId) as Array<TicketTypeRow & { ticket_count: number }>
  return rows.map(row => ({ ...toTicketType(row), ticketCount: row.ticket_count }))
}

export function findTicketType(id: string): TicketType | null {
  const row = getDb().prepare('SELECT * FROM ticket_types WHERE id = ?').get(id) as TicketTypeRow | undefined
  return row ? toTicketType(row) : null
}

export class TicketTypeNameTakenError extends Error {
  constructor(message: string) {
    super(message)
  }
}

export interface TicketTypeInput {
  name: string
  color: TicketTypeColor
  icon: TicketTypeIcon
}

export function createTicketType(workspaceId: string, input: TicketTypeInput): TicketType | null {
  const db = getDb()
  if (!findWorkspace(workspaceId)) return null
  const name = input.name.trim()
  if (db.prepare('SELECT 1 FROM ticket_types WHERE workspace_id = ? AND name = ? COLLATE NOCASE').get(workspaceId, name)) {
    throw new TicketTypeNameTakenError(`This workspace already has a type named “${name}”.`)
  }
  const id = randomUUID()
  const position = (db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS position FROM ticket_types WHERE workspace_id = ?').get(workspaceId) as { position: number }).position
  const [kind, value] = iconColumns(input.icon)
  db.prepare('INSERT INTO ticket_types (id, workspace_id, name, color, icon_kind, icon_value, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, workspaceId, name, input.color, kind, value, position, new Date().toISOString())
  return findTicketType(id)
}

/** One call for name, colour and icon, so changing one cannot lose another. */
export function updateTicketType(id: string, input: Partial<TicketTypeInput>): TicketType | null {
  const db = getDb()
  const existing = findTicketType(id)
  if (!existing) return null
  const name = input.name?.trim() || existing.name
  const clash = db.prepare('SELECT id FROM ticket_types WHERE workspace_id = ? AND name = ? COLLATE NOCASE AND id <> ?')
    .get(existing.workspaceId, name, id) as { id: string } | undefined
  if (clash) throw new TicketTypeNameTakenError(`This workspace already has a type named “${name}”.`)
  const [kind, value] = iconColumns(input.icon ?? existing.icon)
  db.prepare('UPDATE ticket_types SET name = ?, color = ?, icon_kind = ?, icon_value = ? WHERE id = ?')
    .run(name, input.color ?? existing.color, kind, value, id)
  return findTicketType(id)
}

/** Tickets of the type fall back to "no type" — the column is `ON DELETE SET NULL`. */
export function deleteTicketType(id: string): boolean {
  return getDb().prepare('DELETE FROM ticket_types WHERE id = ?').run(id).changes > 0
}

/** Same contract as `reorderLanes`: every type of the workspace exactly once, or nothing. */
export function reorderTicketTypes(workspaceId: string, orderedIds: string[]): TicketTypeSummary[] | null {
  const db = getDb()
  const existing = listTicketTypes(workspaceId)
  if (!existing.length) return null
  const known = new Set(existing.map(type => type.id))
  if (orderedIds.length !== known.size || orderedIds.some(id => !known.has(id))) return null
  const update = db.prepare('UPDATE ticket_types SET position = ? WHERE id = ? AND workspace_id = ?')
  db.transaction(() => orderedIds.forEach((id, position) => update.run(position, id, workspaceId)))()
  return listTicketTypes(workspaceId)
}

/**
 * Whether a type may be put on a ticket of this board — i.e. it belongs to the board's
 * workspace. Tickets carry no workspace column, so the database cannot say this by itself.
 */
export function ticketTypeBelongsToBoard(typeId: string, boardId: string): boolean {
  return Boolean(getDb().prepare(`
    SELECT 1 FROM ticket_types tt JOIN boards b ON b.workspace_id = tt.workspace_id
    WHERE tt.id = ? AND b.id = ?
  `).get(typeId, boardId))
}

function resolveCategoryId(boardId: string, name: string | null | undefined): string | null {
  const cleanName = name?.trim()
  if (!cleanName) return null
  const db = getDb()
  const existing = db.prepare('SELECT id FROM categories WHERE board_id = ? AND name = ? COLLATE NOCASE').get(boardId, cleanName) as { id: string } | undefined
  if (existing) return existing.id
  const id = randomUUID()
  db.prepare('INSERT INTO categories (id, board_id, name) VALUES (?, ?, ?)').run(id, boardId, cleanName)
  return id
}

/** Drops the labels among `labelIds` that no ticket references any more. */
function pruneOrphanLabels(labelIds: string[]) {
  if (!labelIds.length) return
  const db = getDb()
  const placeholders = labelIds.map(() => '?').join(', ')
  db.prepare(`
    DELETE FROM labels
    WHERE id IN (${placeholders})
      AND NOT EXISTS (SELECT 1 FROM ticket_labels WHERE label_id = labels.id)
  `).run(...labelIds)
}

function setTicketLabels(ticketId: string, boardId: string, names: string[]) {
  const db = getDb()
  const previous = (db.prepare('SELECT label_id FROM ticket_labels WHERE ticket_id = ?').all(ticketId) as Array<{ label_id: string }>)
    .map(row => row.label_id)
  db.prepare('DELETE FROM ticket_labels WHERE ticket_id = ?').run(ticketId)

  // Names are matched case-insensitively, so they have to be deduplicated the same way —
  // otherwise “iOS” and “ios” resolve to one row and burn two of the twelve slots.
  const cleanNames: string[] = []
  const seen = new Set<string>()
  for (const name of names.map(value => value.trim()).filter(Boolean)) {
    const key = name.toLocaleLowerCase('en')
    if (seen.has(key)) continue
    seen.add(key)
    cleanNames.push(name)
    if (cleanNames.length === 12) break
  }

  const find = db.prepare('SELECT id FROM labels WHERE board_id = ? AND name = ? COLLATE NOCASE')
  const insertLabel = db.prepare('INSERT INTO labels (id, board_id, name) VALUES (?, ?, ?)')
  const attach = db.prepare('INSERT OR IGNORE INTO ticket_labels (ticket_id, label_id) VALUES (?, ?)')
  for (const name of cleanNames) {
    let label = find.get(boardId, name) as { id: string } | undefined
    if (!label) {
      label = { id: randomUUID() }
      insertLabel.run(label.id, boardId, name)
    }
    attach.run(ticketId, label.id)
  }

  pruneOrphanLabels(previous)
}

export function listLabels(boardId: string): LabelSummary[] {
  return getDb().prepare(`
    SELECT l.id, l.name, COUNT(tl.ticket_id) AS ticketCount
    FROM labels l
    LEFT JOIN ticket_labels tl ON tl.label_id = l.id
    WHERE l.board_id = ?
    GROUP BY l.id, l.name
    ORDER BY l.name COLLATE NOCASE
  `).all(boardId) as LabelSummary[]
}

type TodoRow = {
  id: string; text: string; completed: number; position: number; subticket_id: string | null
  decision: string | null; decided_by: string | null; decided_at: string | null
  sub_number: number | null; sub_title: string | null; sub_board_id: string | null; sub_lane_id: string | null
  sub_archived_at: string | null; sub_board_name: string | null; sub_lane_name: string | null; sub_done: number | null
}

/** A subticket row reads its title and completion from the ticket it stands for, never from its own columns. */
function toTicketTodo(todo: TodoRow): TicketTodo {
  const subticket: SubticketRef | null = todo.subticket_id && todo.sub_number !== null ? {
    id: todo.subticket_id,
    ticketNumber: todo.sub_number,
    title: todo.sub_title ?? '',
    boardId: todo.sub_board_id ?? '',
    boardName: todo.sub_board_name ?? '',
    laneId: todo.sub_lane_id ?? '',
    laneName: todo.sub_lane_name ?? '',
    done: Boolean(todo.sub_done),
    archived: Boolean(todo.sub_archived_at)
  } : null
  return {
    id: todo.id,
    text: subticket ? subticket.title : todo.text,
    completed: subticket ? subticket.done : Boolean(todo.completed),
    position: todo.position,
    subticketId: subticket?.id ?? null,
    subticket,
    decision: subticket ? null : toTicketDecision(todo)
  }
}

function parseDecision(json: string | null): TicketDecisionInput | null {
  if (!json) return null
  try {
    const value = JSON.parse(json) as Partial<TicketDecisionInput>
    return {
      multiple: Boolean(value.multiple),
      options: Array.isArray(value.options) ? value.options.map(String) : [],
      allowOther: Boolean(value.allowOther),
      chosen: Array.isArray(value.chosen) ? value.chosen.filter((index): index is number => Number.isInteger(index)) : [],
      other: typeof value.other === 'string' && value.other ? value.other : null
    }
  } catch {
    return null
  }
}

function toTicketDecision(todo: Pick<TodoRow, 'decision' | 'decided_by' | 'decided_at' | 'completed'>): TicketDecision | null {
  const decision = parseDecision(todo.decision)
  if (!decision) return null
  const decided = Boolean(todo.completed)
  return { ...decision, decidedBy: decided ? personById(todo.decided_by) : null, decidedAt: decided ? todo.decided_at : null }
}


/** At most this many tickets in one timeline; a subticket under two parents counts twice. */
const TIMELINE_LIMIT = 500

/**
 * A ticket and its open subtickets, down through theirs, for a timeline. `canRead` says
 * which boards the caller may open; a ticket elsewhere is listed but not descended into. A
 * ticket that turns up again among its own ancestors ends the branch there rather than loop.
 */
export function ticketTimeline(rootId: string, canRead: (boardId: string) => boolean, budget = { left: TIMELINE_LIMIT }): TimelineNode | null {
  const db = getDb()
  const readNode = db.prepare(`
    SELECT t.id, t.ticket_number, t.title, t.board_id, t.type_id, t.schedule, t.start_date, t.due_date, t.live_from, t.live_until, t.due_time, t.live_from_time, t.live_until_time, t.archived_at,
      t.recurrence_frequency, t.recurrence_interval, t.recurrence_anchor, t.recurrence_until, t.recurrence_reset_todos, t.recurrence_lane_id,
      b.name AS board_name, l.name AS lane_name, MAX(l.is_done, l.is_live) AS is_done, l.is_live
    FROM tickets t JOIN boards b ON b.id = t.board_id JOIN lanes l ON l.id = t.lane_id
    WHERE t.id = ?
  `)
  const readChildren = db.prepare('SELECT subticket_id FROM ticket_todos WHERE ticket_id = ? AND subticket_id IS NOT NULL ORDER BY position')
  const types = new Map<string, TicketTypeRef | null>()
  const typeOf = (id: string | null) => {
    if (!id) return null
    if (!types.has(id)) {
      const type = findTicketType(id)
      types.set(id, type ? toTicketTypeRef(type) : null)
    }
    return types.get(id)!
  }
  const readable = new Map<string, boolean>()
  const mayRead = (boardId: string) => {
    if (!readable.has(boardId)) readable.set(boardId, canRead(boardId))
    return readable.get(boardId)!
  }
  const build = (id: string, ancestors: Set<string>): TimelineNode | null => {
    const row = readNode.get(id) as {
      id: string; ticket_number: number; title: string; board_id: string; type_id: string | null; schedule: TicketSchedule
      start_date: string | null; due_date: string | null; live_from: string | null; live_until: string | null; archived_at: string | null
      due_time: string | null; live_from_time: string | null; live_until_time: string | null
      board_name: string; lane_name: string; is_done: number; is_live: number
    } & Pick<TicketRow, 'recurrence_frequency' | 'recurrence_interval' | 'recurrence_anchor' | 'recurrence_until' | 'recurrence_reset_todos' | 'recurrence_lane_id'> | undefined
    if (!row || budget.left <= 0) return null
    // Archived subtickets are out of the plan, as they are off the board. The root is shown as asked.
    if (row.archived_at && ancestors.size) return null
    budget.left -= 1
    const open = mayRead(row.board_id)
    const node: TimelineNode = {
      id: row.id,
      ticketNumber: row.ticket_number,
      title: row.title,
      boardId: row.board_id,
      boardName: row.board_name,
      laneName: row.lane_name,
      done: Boolean(row.is_done),
      type: typeOf(row.type_id),
      schedule: domainSchedule(row),
      startDate: row.start_date,
      dueDate: row.due_date,
      live: Boolean(row.is_live),
      liveFrom: row.live_from,
      liveUntil: row.live_until,
      dueTime: row.due_date ? row.due_time : null,
      liveFromTime: row.live_from ? row.live_from_time : null,
      liveUntilTime: row.live_until ? row.live_until_time : null,
      recurrence: recurrenceOf(row),
      rounds: row.recurrence_frequency ? listRounds(row.id, 60).map(round => ({ date: round.date, outcome: round.outcome })) : [],
      waitsOn: dependencyRefs('waitsOn', row.id),
      readable: open,
      children: []
    }
    if (!open) return node
    const path = new Set(ancestors).add(row.id)
    for (const { subticket_id: childId } of readChildren.all(row.id) as Array<{ subticket_id: string }>) {
      if (path.has(childId)) continue
      const child = build(childId, path)
      if (child) node.children.push(child)
    }
    return node
  }
  return build(rootId, new Set())
}

const BOARD_TIMELINE_LIMIT = 3000

/**
 * A board as a timeline: each ticket on it that is no subticket of another ticket on the same
 * board, in lane order, with its subtickets below it as `ticketTimeline` draws them. A ticket
 * that is a subticket of one on another board still leads here, since that parent is not on
 * this board to hold it. The whole board shares one budget, so a huge board ends early rather
 * than read without end.
 */
export function boardTimeline(boardId: string, canRead: (boardId: string) => boolean): TimelineNode[] {
  const rows = getDb().prepare(`
    SELECT t.id FROM tickets t JOIN lanes l ON l.id = t.lane_id
    WHERE t.board_id = ? AND t.archived_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM ticket_todos td JOIN tickets p ON p.id = td.ticket_id
        WHERE td.subticket_id = t.id AND p.board_id = t.board_id AND p.archived_at IS NULL AND p.id != t.id
      )
    ORDER BY l.position, t.position
  `).all(boardId) as Array<{ id: string }>
  const budget = { left: BOARD_TIMELINE_LIMIT }
  const roots: TimelineNode[] = []
  for (const { id } of rows) {
    const node = ticketTimeline(id, canRead, budget)
    if (node) roots.push(node)
  }
  return roots
}

type DependencyRow = {
  id: string; ticket_number: number; title: string; board_id: string; board_name: string; lane_name: string
  is_done: number; archived_at: string | null; start_date: string | null; due_date: string | null; via_number: number | null
}

/**
 * One side of a ticket's dependencies: the tickets it waits on, or the ones waiting on it.
 * Ordered by due date, undated last, so the one that holds things up longest comes last.
 */
export function dependencyRefs(side: 'waitsOn' | 'waitedOnBy', ticketId: string): DependencyRef[] {
  const [mine, theirs] = side === 'waitsOn' ? ['blocked_id', 'blocker_id'] : ['blocker_id', 'blocked_id']
  const rows = getDb().prepare(`
    SELECT t.id, t.ticket_number, t.title, t.board_id, b.name AS board_name, l.name AS lane_name,
      MAX(l.is_done, l.is_live) AS is_done, t.archived_at, t.start_date, t.due_date,
      CASE WHEN SUM(d.via_id IS NULL) > 0 THEN NULL ELSE MIN(v.ticket_number) END AS via_number
    FROM ${ALL_DEPENDENCIES} d
    JOIN tickets t ON t.id = d.${theirs} JOIN boards b ON b.id = t.board_id JOIN lanes l ON l.id = t.lane_id
    LEFT JOIN tickets v ON v.id = d.via_id
    WHERE d.${mine} = ? AND t.id != ?
    GROUP BY t.id
    ORDER BY t.due_date IS NULL, t.due_date, t.ticket_number
  `).all(ticketId, ticketId) as DependencyRow[]
  return rows.map(row => ({
    id: row.id, ticketNumber: row.ticket_number, title: row.title, boardId: row.board_id, boardName: row.board_name,
    laneName: row.lane_name, done: Boolean(row.is_done), archived: Boolean(row.archived_at), startDate: row.start_date, dueDate: row.due_date,
    strictOrderOf: row.via_number
  }))
}

/** Whether `fromId` waits on `targetId`, directly or through others: linking them the other way round would close a cycle. */
export function waitsOnTransitively(fromId: string, targetId: string): boolean {
  if (fromId === targetId) return true
  const row = getDb().prepare(`
    WITH RECURSIVE upstream(id) AS (
      SELECT blocker_id FROM ${ALL_DEPENDENCIES} WHERE blocked_id = ?
      UNION
      SELECT d.blocker_id FROM ${ALL_DEPENDENCIES} d JOIN upstream u ON d.blocked_id = u.id
    )
    SELECT 1 FROM upstream WHERE id = ? LIMIT 1
  `).get(fromId, targetId)
  return Boolean(row)
}

/** Every ticket waiting on this one, directly or through others. */
export function ticketsWaitingOn(ticketId: string): Set<string> {
  const rows = getDb().prepare(`
    WITH RECURSIVE downstream(id) AS (
      SELECT blocked_id FROM ${ALL_DEPENDENCIES} WHERE blocker_id = ?
      UNION
      SELECT d.blocked_id FROM ${ALL_DEPENDENCIES} d JOIN downstream w ON d.blocker_id = w.id
    )
    SELECT id FROM downstream
  `).all(ticketId) as Array<{ id: string }>
  return new Set(rows.map(row => row.id))
}

/** The ids of the tickets waiting directly on this one. */
export function waitingTicketIds(ticketId: string): string[] {
  return (getDb().prepare(`SELECT DISTINCT blocked_id FROM ${ALL_DEPENDENCIES} WHERE blocker_id = ?`).all(ticketId) as Array<{ blocked_id: string }>).map(row => row.blocked_id)
}

/**
 * Replaces what a ticket waits on, recording each change on its history. The caller has
 * checked every new id; a repeat and the ticket itself are dropped here.
 */
function setTicketWaitsOn(ticketId: string, ids: string[], actor: Actor | null) {
  const db = getDb()
  // What a strict list implies comes back with every read; sent back, it is not stored as well.
  const implied = new Set((db.prepare(`SELECT blocker_id FROM ${ALL_DEPENDENCIES} WHERE blocked_id = ? AND via_id IS NOT NULL`).all(ticketId) as Array<{ blocker_id: string }>).map(row => row.blocker_id))
  const before = new Set((db.prepare('SELECT blocker_id FROM ticket_dependencies WHERE blocked_id = ?').all(ticketId) as Array<{ blocker_id: string }>).map(row => row.blocker_id))
  const wanted = new Set(ids.filter(id => id !== ticketId && (before.has(id) || !implied.has(id))))
  const describe = (id: string) => db.prepare('SELECT ticket_number, title FROM tickets WHERE id = ?').get(id) as { ticket_number: number; title: string } | undefined
  const now = new Date().toISOString()
  for (const id of before) {
    if (wanted.has(id)) continue
    db.prepare('DELETE FROM ticket_dependencies WHERE blocker_id = ? AND blocked_id = ?').run(id, ticketId)
    const other = describe(id)
    if (other) recordActivity(ticketId, actor, 'waits_on', { change: 'removed', number: String(other.ticket_number), title: other.title })
  }
  for (const id of wanted) {
    if (before.has(id)) continue
    const other = describe(id)
    if (!other) continue
    db.prepare('INSERT OR IGNORE INTO ticket_dependencies (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').run(id, ticketId, now)
    recordActivity(ticketId, actor, 'waits_on', { change: 'added', number: String(other.ticket_number), title: other.title })
  }
}

/** The subtickets a ticket's to-do list holds right now, by id. */
export function subticketIdsOf(ticketId: string): Set<string> {
  const rows = getDb().prepare('SELECT subticket_id FROM ticket_todos WHERE ticket_id = ? AND subticket_id IS NOT NULL').all(ticketId) as Array<{ subticket_id: string }>
  return new Set(rows.map(row => row.subticket_id))
}

/**
 * Replaces a ticket's to-do list. A to-do naming another ticket makes that ticket a subticket
 * of this one — the caller has checked that it may (`ticket.update` and `ticket.create` do);
 * the ticket itself, a ticket that does not exist and a repeat are dropped here. Its text and
 * flag are a snapshot for whoever reads the row bare; the list always reads them live.
 */
function setTicketTodos(ticketId: string, todos: TicketTodoInput[], actor: Actor | null = null) {
  const db = getDb()
  // Decisions keep who decided them across the rewrite, matched by their question; a new or
  // changed result is the actor's, and goes into the history.
  const before = db.prepare('SELECT text, completed, decision, decided_by, decided_at FROM ticket_todos WHERE ticket_id = ? AND decision IS NOT NULL ORDER BY position')
    .all(ticketId) as Array<{ text: string; completed: number; decision: string; decided_by: string | null; decided_at: string | null }>
  const earlier = new Map<string, typeof before>()
  for (const row of before) earlier.set(row.text, [...(earlier.get(row.text) ?? []), row])
  const now = new Date().toISOString()
  const wanted = [...new Set(todos.map(todo => todo.subticketId).filter((id): id is string => Boolean(id) && id !== ticketId))]
  const subtickets = new Map(wanted.length
    ? (db.prepare(`SELECT t.id, t.title, MAX(l.is_done, l.is_live) AS is_done FROM tickets t JOIN lanes l ON l.id = t.lane_id WHERE t.id IN (${wanted.map(() => '?').join(', ')})`)
        .all(...wanted) as Array<{ id: string; title: string; is_done: number }>).map(row => [row.id, row])
    : [])
  const seen = new Set<string>()
  const kept = todos.filter(todo => !todo.subticketId || (subtickets.has(todo.subticketId) && !seen.has(todo.subticketId) && seen.add(todo.subticketId)))
  db.prepare('DELETE FROM ticket_todos WHERE ticket_id = ?').run(ticketId)
  const insert = db.prepare('INSERT INTO ticket_todos (id, ticket_id, text, completed, position, subticket_id, decision, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  kept.forEach((todo, position) => {
    const sub = todo.subticketId ? subtickets.get(todo.subticketId) : undefined
    if (sub) return void insert.run(randomUUID(), ticketId, sub.title, sub.is_done, position, sub.id, null, null, null)
    const text = todo.text.trim()
    if (!todo.decision) return void insert.run(randomUUID(), ticketId, text, todo.completed ? 1 : 0, position, null, null, null, null)
    const decision: TicketDecisionInput = {
      multiple: todo.decision.multiple,
      options: todo.decision.options.map(option => option.trim()),
      allowOther: todo.decision.allowOther,
      chosen: [...todo.decision.chosen].sort((a, b) => a - b),
      other: todo.decision.allowOther ? todo.decision.other?.trim() || null : null
    }
    const previous = earlier.get(text)?.shift()
    const was = previous ? parseDecision(previous.decision) : null
    const wasDecided = Boolean(previous?.completed)
    const sameResult = wasDecided && was !== null && decisionAnswer(was) === decisionAnswer(decision)
    let decidedBy: string | null = null
    let decidedAt: string | null = null
    if (todo.completed) {
      if (sameResult) {
        decidedBy = previous!.decided_by
        decidedAt = previous!.decided_at
      } else {
        decidedBy = actor?.principalId ?? null
        decidedAt = now
        recordActivity(ticketId, actor, 'decided', { question: text, answer: decisionAnswer(decision) })
      }
    } else if (wasDecided) {
      recordActivity(ticketId, actor, 'reopened', { question: text })
    }
    insert.run(randomUUID(), ticketId, text, todo.completed ? 1 : 0, position, null, JSON.stringify(decision), decidedBy, decidedAt)
  })
}

/**
 * Open tickets on the given boards that could become a subticket: matched by title, or by
 * number when the query is one ("42", "#42"), the exact number first and the most recently
 * changed after. Without a query, the most recently changed. `exclude` keeps out the parent
 * and what its list already holds.
 */
export function searchSubticketCandidates(boardIds: string[], query: string, exclude: Iterable<string>, limit = 20): SubticketRef[] {
  if (!boardIds.length) return []
  const excluded = [...exclude]
  const text = query.trim()
  const number = /^#?\d+$/.test(text) ? Number(text.replace('#', '')) : null
  const pattern = `%${text.replace(/[\\%_]/g, match => `\\${match}`)}%`
  const rows = getDb().prepare(`
    SELECT t.id, t.ticket_number, t.title, t.board_id, t.lane_id, b.name AS board_name, l.name AS lane_name, MAX(l.is_done, l.is_live) AS is_done
    FROM tickets t JOIN boards b ON b.id = t.board_id JOIN lanes l ON l.id = t.lane_id
    WHERE t.archived_at IS NULL
      AND t.board_id IN (${boardIds.map(() => '?').join(', ')})
      ${excluded.length ? `AND t.id NOT IN (${excluded.map(() => '?').join(', ')})` : ''}
      AND (? = '' OR t.title LIKE ? ESCAPE '\\' OR t.ticket_number = ?)
    ORDER BY (t.ticket_number = ?) DESC, t.updated_at DESC
    LIMIT ?
  `).all(...boardIds, ...excluded, text, pattern, number ?? -1, number ?? -1, limit) as Array<{
    id: string; ticket_number: number; title: string; board_id: string; lane_id: string; board_name: string; lane_name: string; is_done: number
  }>
  return rows.map(row => ({
    id: row.id, ticketNumber: row.ticket_number, title: row.title, boardId: row.board_id, boardName: row.board_name,
    laneId: row.lane_id, laneName: row.lane_name, done: Boolean(row.is_done), archived: false
  }))
}

export interface SubticketInput {
  boardId: string
  laneId?: string
  title: string
  description?: string
}

/**
 * Files a new ticket on `input.boardId` — this board or another of the workspace, which the
 * caller has checked — and puts it at the end of the parent's to-do list. Null when the lane
 * is not one of that board's.
 */
export function createSubticket(parentId: string, input: SubticketInput, author: Person | null = null, actor: Actor | null = null): { ticket: Ticket; subticket: Ticket } | null {
  const db = getDb()
  const lane = input.laneId ? findLane(input.laneId) : defaultLaneFor(input.boardId)
  if (!lane || lane.boardId !== input.boardId) return null
  let childId = ''
  db.transaction(() => {
    // Typed like a ticket filed from the board's own editor: the workspace's "Ticket", where it has one.
    const typeId = (db.prepare(`SELECT (${DEFAULT_IMPORT_TYPE_SQL}) AS id FROM boards WHERE id = ?`).get(input.boardId) as { id: string | null } | undefined)?.id ?? null
    const child = createTicket(input.boardId, { title: input.title, description: input.description || '', laneId: lane.id, typeId }, author, actor)
    if (!child) throw new Error('The subticket could not be created.')
    childId = child.id
    const position = (db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS value FROM ticket_todos WHERE ticket_id = ?').get(parentId) as { value: number }).value
    db.prepare('INSERT INTO ticket_todos (id, ticket_id, text, completed, position, subticket_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), parentId, child.title, lane.isDone || lane.isLive ? 1 : 0, position, child.id)
    db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), parentId)
    recordActivity(parentId, actor, 'subticket', { number: String(child.ticketNumber), title: child.title, board: findBoard(input.boardId)?.name ?? null })
  })()
  return { ticket: findTicket(parentId)!, subticket: findTicket(childId)! }
}

/** Notes every subticket the list holds now and did not before, the way `createSubticket` does. */
function recordLinkedSubtickets(ticketId: string, before: Set<string>, actor: Actor | null) {
  const rows = getDb().prepare(`
    SELECT t.id, t.ticket_number, t.title, b.name AS board FROM ticket_todos td JOIN tickets t ON t.id = td.subticket_id JOIN boards b ON b.id = t.board_id
    WHERE td.ticket_id = ? ORDER BY td.position
  `).all(ticketId) as Array<{ id: string; ticket_number: number; title: string; board: string }>
  for (const row of rows) {
    if (!before.has(row.id)) recordActivity(ticketId, actor, 'subticket', { number: String(row.ticket_number), title: row.title, board: row.board })
  }
}

/** The tickets whose to-do lists hold this one as a subticket. */
export function parentTicketIdsOf(subticketId: string): string[] {
  return (getDb().prepare('SELECT DISTINCT ticket_id FROM ticket_todos WHERE subticket_id = ?').all(subticketId) as Array<{ ticket_id: string }>).map(row => row.ticket_id)
}

/**
 * The tickets that hold this one as a subticket, as the editor's "Where used" lists them:
 * archived ones included and marked, ordered by number. The caller filters out boards its
 * principal cannot read.
 */
export function parentTicketRefsOf(subticketId: string): SubticketRef[] {
  const rows = getDb().prepare(`
    SELECT DISTINCT t.id, t.ticket_number, t.title, t.board_id, t.lane_id, t.archived_at, b.name AS board_name, l.name AS lane_name, MAX(l.is_done, l.is_live) AS is_done
    FROM ticket_todos todo
    JOIN tickets t ON t.id = todo.ticket_id JOIN boards b ON b.id = t.board_id JOIN lanes l ON l.id = t.lane_id
    WHERE todo.subticket_id = ?
    ORDER BY t.ticket_number
  `).all(subticketId) as Array<{
    id: string; ticket_number: number; title: string; board_id: string; lane_id: string; archived_at: string | null; board_name: string; lane_name: string; is_done: number
  }>
  return rows.map(row => ({
    id: row.id, ticketNumber: row.ticket_number, title: row.title, boardId: row.board_id, boardName: row.board_name,
    laneId: row.lane_id, laneName: row.lane_name, done: Boolean(row.is_done), archived: Boolean(row.archived_at)
  }))
}

type TicketLinkRow = {
  id: string; ticket_id: string; url: string; display: LinkDisplay; position: number
  preview_status: LinkPreview['status']; preview_title: string | null; preview_description: string | null
  preview_site: string | null; preview_image: string | null; preview_fetched_at: string | null
}

function toTicketLink(row: TicketLinkRow): TicketLink {
  return {
    id: row.id,
    url: row.url,
    display: row.display,
    position: row.position,
    preview: {
      status: row.preview_status,
      title: row.preview_title,
      description: row.preview_description,
      siteName: row.preview_site,
      // Versioned, so a refreshed preview is not answered from the browser's cache.
      imageUrl: row.preview_image ? `/api/links/${row.id}/thumbnail?v=${Date.parse(row.preview_fetched_at || '') || 0}` : null
    }
  }
}

/**
 * Replaces a ticket's links. An address the ticket already had keeps its row, and with it
 * the preview read for it, so re-sending the list — which is what every change does — does
 * not ask each page again. A repeated address counts once.
 *
 * Returns the thumbnails of the rows that went, for the caller to take off the disk.
 */
function setTicketLinks(ticketId: string, links: TicketLinkInput[]): string[] {
  const db = getDb()
  const existing = new Map((db.prepare('SELECT * FROM ticket_links WHERE ticket_id = ?').all(ticketId) as TicketLinkRow[]).map(row => [row.url, row]))
  const seen = new Set<string>()
  const kept = links.filter(link => !seen.has(link.url) && seen.add(link.url))
  const keptIds = new Set(kept.map(link => existing.get(link.url)?.id).filter(Boolean))
  const removed = [...existing.values()].filter(row => !keptIds.has(row.id))
  db.prepare('DELETE FROM ticket_links WHERE ticket_id = ?').run(ticketId)
  const insert = db.prepare(`INSERT INTO ticket_links (id, ticket_id, url, display, position, preview_status, preview_title, preview_description, preview_site, preview_image, preview_fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  kept.forEach((link, position) => {
    const row = existing.get(link.url)
    insert.run(
      row?.id ?? randomUUID(), ticketId, link.url, link.display, position, row?.preview_status ?? 'pending',
      row?.preview_title ?? null, row?.preview_description ?? null, row?.preview_site ?? null, row?.preview_image ?? null, row?.preview_fetched_at ?? null
    )
  })
  return removed.map(row => row.preview_image).filter((path): path is string => Boolean(path))
}

/**
 * What a caller that still speaks of a single `link` means by it: the first one. Set, it
 * replaces the first address and keeps the rest; null drops the first.
 */
function linksWithFirst(current: TicketLink[], link: string | null): TicketLinkInput[] {
  const rest = current.slice(1).map(item => ({ url: item.url, display: item.display }))
  if (!link) return rest
  return [{ url: link, display: current[0]?.url === link ? current[0].display : 'text' }, ...rest]
}

export function findTicketLink(id: string): (TicketLink & { ticketId: string; imagePath: string | null }) | null {
  const row = getDb().prepare('SELECT * FROM ticket_links WHERE id = ?').get(id) as TicketLinkRow | undefined
  return row ? { ...toTicketLink(row), ticketId: row.ticket_id, imagePath: row.preview_image } : null
}

/** Stores what a link's page said. False when the link was removed while its page was read. */
export function saveLinkPreview(id: string, preview: { title: string | null; description: string | null; siteName: string | null; imagePath: string | null }): boolean {
  const status = preview.title || preview.description || preview.imagePath ? 'ready' : 'none'
  return getDb().prepare(`UPDATE ticket_links SET preview_status = ?, preview_title = ?, preview_description = ?, preview_site = ?, preview_image = ?, preview_fetched_at = ? WHERE id = ?`)
    .run(status, preview.title, preview.description, preview.siteName, preview.imagePath, new Date().toISOString(), id).changes > 0
}

export interface TicketInput {
  title: string
  description?: string
  priority?: TicketPriority
  /** Settled by the caller together with the dates, so the two always agree. Omitted on create: none. */
  schedule?: TicketSchedule
  startDate?: string | null
  dueDate?: string | null
  liveFrom?: string | null
  liveUntil?: string | null
  /** HH:MM beside a milestone's or a round's due date, settled with the schedule like the dates. */
  dueTime?: string | null
  liveFromTime?: string | null
  liveUntilTime?: string | null
  /** A recurring ticket's rule, settled with the schedule; its return lane checked by the caller. */
  recurrence?: TicketRecurrence | null
  buildNumber?: string | null
  /** The first of the links, for callers that only know one; `links` wins when both are given. */
  link?: string | null
  links?: TicketLinkInput[]
  /** Pictures of the ticket's own, checked by the caller; only `updateTicket` reads them, like the one below. */
  cardImageIds?: string[] | null
  /** One of the ticket's own image attachments, checked by the caller; only `updateTicket` reads it. */
  coverAttachmentId?: string | null
  labels?: string[]
  laneId?: string
  categoryName?: string | null
  /** A type of the board's workspace; the caller has checked that. Null or omitted: untyped. */
  typeId?: string | null
  todos?: TicketTodoInput[]
  strictOrder?: boolean
  /** Tickets it waits on, checked by the caller: same workspace, no cycle. Replaces the list. */
  waitsOn?: string[]
  assigneeId?: string | null
  /** Admin-only: who a ticket is attributed to, independent of who is editing it. */
  authorId?: string | null
  /** Where in its lane the ticket lands. Bottom when omitted; only `createTicket` reads it. */
  placement?: 'top' | 'bottom'
}

function nextPosition(laneId: string): number {
  return (getDb().prepare('SELECT COALESCE(MAX(position), -1) + 1 AS position FROM tickets WHERE lane_id = ? AND archived_at IS NULL').get(laneId) as { position: number }).position
}

/**
 * Appends one entry to a ticket's history. Always called from inside the caller's
 * transaction. Person-valued payload keys hold ids, never addresses — an entry that spelled
 * out an email would keep naming somebody the moment their account is anonymized.
 */
function recordActivity(ticketId: string, actor: ActivityAuthor | null, kind: ActivityKind, payload: Record<string, string | null> = {}) {
  getDb().prepare('INSERT INTO ticket_activity (id, ticket_id, actor_id, agent_id, channel, kind, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(randomUUID(), ticketId, actor?.principalId ?? null, actor?.agentId ?? null, actor?.channel ?? 'web', kind, JSON.stringify(payload), new Date().toISOString())
}

export function createTicket(boardId: string, input: TicketInput, author: Person | null = null, actor: Actor | null = null): Ticket | null {
  const db = getDb()
  // A lane may be named by the caller — the board's own lane, or nothing.
  const requested = input.laneId ? findLane(input.laneId) : null
  const lane = requested?.boardId === boardId ? requested : defaultLaneFor(boardId)
  if (!lane) return null
  const id = randomUUID()
  const now = new Date().toISOString()
  db.transaction(() => {
    const categoryId = resolveCategoryId(boardId, input.categoryName)
    // Appended first either way; a ticket asked to the top is then shuffled with the lane.
    const position = nextPosition(lane.id)
    const recurrence = input.schedule === 'recurring' ? input.recurrence ?? null : null
    db.prepare(`INSERT INTO tickets (id, ticket_number, board_id, lane_id, title, description, position, priority, schedule, start_date, due_date, live_from, live_until, due_time, live_from_time, live_until_time, build_number, source, created_at, updated_at, author_id, assignee_id, category_id, type_id,
        recurrence_frequency, recurrence_interval, recurrence_anchor, recurrence_until, recurrence_reset_todos, recurrence_lane_id)
      VALUES (?, (SELECT COALESCE(MAX(ticket_number), 0) + 1 FROM tickets), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, boardId, lane.id, input.title, input.description || '', position, input.priority || 'medium',
      storedSchedule(input.schedule ?? (input.startDate || input.dueDate || input.liveFrom || input.liveUntil ? 'lifecycle' : 'none')),
      input.startDate || null, input.dueDate || null, input.liveFrom || null, input.liveUntil || null,
      (input.dueDate && input.dueTime) || null, (input.liveFrom && input.liveFromTime) || null, (input.liveUntil && input.liveUntilTime) || null,
      input.buildNumber || null, now, now,
      author?.id || null, input.assigneeId || null, categoryId, input.typeId || null, ...recurrenceColumns(recurrence)
    )
    if (input.placement === 'top') {
      const rest = (db.prepare('SELECT id FROM tickets WHERE lane_id = ? AND archived_at IS NULL ORDER BY position, created_at').all(lane.id) as Array<{ id: string }>)
        .map(row => row.id).filter(ticketId => ticketId !== id)
      reindexLane(lane.id, [id, ...rest])
    }
    // First in the history, so whatever the list records (a decision made at once) comes after.
    recordActivity(id, actor, 'created', { lane: lane.name })
    if (input.strictOrder) db.prepare('UPDATE tickets SET strict_order = 1 WHERE id = ?').run(id)
    setTicketLabels(id, boardId, input.labels || [])
    setTicketTodos(id, input.todos || [], actor)
    recordLinkedSubtickets(id, new Set(), actor)
    if (input.waitsOn?.length) setTicketWaitsOn(id, input.waitsOn, actor)
    setTicketLinks(id, input.links ?? linksWithFirst([], input.link ?? null))
    if (input.assigneeId) recordActivity(id, actor, 'assigned', { to: input.assigneeId })
    if (input.typeId) recordActivity(id, actor, 'type', { from: null, to: findTicketType(input.typeId)?.name ?? null })
  })()
  return findTicket(id)!
}

/** `removedThumbnails` collects the link thumbnails the change orphaned, for the caller to delete. */
export function updateTicket(id: string, input: Partial<TicketInput>, actor: Actor | null = null, removedThumbnails: string[] = []): Ticket | null {
  const existing = findTicket(id)
  if (!existing) return null
  const now = new Date().toISOString()
  const priority = input.priority ?? existing.priority
  const startDate = input.startDate === undefined ? existing.startDate : input.startDate || null
  const dueDate = input.dueDate === undefined ? existing.dueDate : input.dueDate || null
  const liveFrom = input.liveFrom === undefined ? existing.liveFrom : input.liveFrom || null
  const liveUntil = input.liveUntil === undefined ? existing.liveUntil : input.liveUntil || null
  // A time of day goes with its day: a day removed takes its time along.
  const dueTime = dueDate ? (input.dueTime === undefined ? existing.dueTime : input.dueTime || null) : null
  const liveFromTime = liveFrom ? (input.liveFromTime === undefined ? existing.liveFromTime : input.liveFromTime || null) : null
  const liveUntilTime = liveUntil ? (input.liveUntilTime === undefined ? existing.liveUntilTime : input.liveUntilTime || null) : null
  // A caller that only knows dates (an import, a sync) gives an undated ticket a lifecycle.
  const schedule = input.schedule ?? (existing.schedule === 'none' && (startDate || dueDate || liveFrom || liveUntil) ? 'lifecycle' : existing.schedule)
  // The rule lives as long as the schedule says recurring; any other schedule has none.
  const recurrence = schedule !== 'recurring' ? null : input.recurrence === undefined ? existing.recurrence : input.recurrence
  const assigneeId = input.assigneeId === undefined ? existing.assignee?.id || null : input.assigneeId || null
  const authorId = input.authorId === undefined ? existing.author?.id || null : input.authorId || null
  const typeId = input.typeId === undefined ? existing.type?.id || null : input.typeId || null
  getDb().transaction(() => {
    const categoryId = input.categoryName === undefined ? existing.category?.id || null : resolveCategoryId(existing.boardId, input.categoryName)
    getDb().prepare(`UPDATE tickets SET title = ?, description = ?, priority = ?, schedule = ?, start_date = ?, due_date = ?, live_from = ?, live_until = ?, due_time = ?, live_from_time = ?, live_until_time = ?, build_number = ?, assignee_id = ?, author_id = ?, category_id = ?, type_id = ?, updated_at = ?,
        recurrence_frequency = ?, recurrence_interval = ?, recurrence_anchor = ?, recurrence_until = ?, recurrence_reset_todos = ?, recurrence_lane_id = ? WHERE id = ?`).run(
      input.title ?? existing.title,
      input.description ?? existing.description,
      priority,
      storedSchedule(schedule),
      startDate,
      dueDate,
      liveFrom,
      liveUntil,
      dueTime,
      liveFromTime,
      liveUntilTime,
      input.buildNumber === undefined ? (existing.source === 'manual' ? existing.buildNumber : null) : input.buildNumber || null,
      assigneeId,
      authorId,
      categoryId,
      typeId,
      now,
      ...recurrenceColumns(recurrence),
      id
    )
    // The single pick of older callers is a list of one; the old column keeps the first picture.
    const cardImageIds = input.cardImageIds !== undefined ? input.cardImageIds : input.coverAttachmentId === undefined ? undefined : input.coverAttachmentId ? [input.coverAttachmentId] : null
    if (cardImageIds !== undefined) {
      const cover = cardImageIds?.find(pick => existing.attachments.some(item => item.id === pick)) ?? null
      getDb().prepare('UPDATE tickets SET card_images = ?, cover_attachment_id = ? WHERE id = ?').run(cardImageIds ? JSON.stringify([...new Set(cardImageIds)]) : null, cover, id)
    }
    if (input.labels) setTicketLabels(id, existing.boardId, input.labels)
    if (input.todos !== undefined) {
      const before = subticketIdsOf(id)
      setTicketTodos(id, input.todos, actor)
      recordLinkedSubtickets(id, before, actor)
    }
    if (input.waitsOn !== undefined) setTicketWaitsOn(id, input.waitsOn, actor)
    if (input.strictOrder !== undefined && input.strictOrder !== existing.strictOrder) {
      getDb().prepare('UPDATE tickets SET strict_order = ? WHERE id = ?').run(input.strictOrder ? 1 : 0, id)
      recordActivity(id, actor, 'strict_order', { to: input.strictOrder ? 'strict' : 'loose' })
    }
    const links = input.links ?? (input.link === undefined ? undefined : linksWithFirst(existing.links, input.link))
    if (links) removedThumbnails.push(...setTicketLinks(id, links))
    if (priority !== existing.priority) recordActivity(id, actor, 'priority', { from: existing.priority, to: priority })
    if (schedule !== existing.schedule) recordActivity(id, actor, 'schedule', { from: existing.schedule, to: schedule })
    // A rule set or changed; its end of the series by `schedule` above. The sentence is the rule's own.
    if (recurrence && JSON.stringify(recurrence) !== JSON.stringify(existing.recurrence)) {
      recordActivity(id, actor, 'recurrence', { frequency: recurrence.frequency, interval: String(recurrence.interval), anchor: recurrence.anchor, until: recurrence.until })
    }
    if (startDate !== existing.startDate) recordActivity(id, actor, 'start_date', { from: existing.startDate, to: startDate })
    // A day and its time of day read as one moment in the history: "2026-12-01 09:00".
    const moment = (day: string | null, time: string | null) => day && time ? `${day} ${time}` : day
    const changed = (kind: ActivityKind, before: [string | null, string | null], after: [string | null, string | null]) => {
      const from = moment(...before)
      const to = moment(...after)
      if (from !== to) recordActivity(id, actor, kind, { from, to })
    }
    changed('due_date', [existing.dueDate, existing.dueTime], [dueDate, dueTime])
    changed('live_from', [existing.liveFrom, existing.liveFromTime], [liveFrom, liveFromTime])
    changed('live_until', [existing.liveUntil, existing.liveUntilTime], [liveUntil, liveUntilTime])
    if (assigneeId !== (existing.assignee?.id || null)) {
      recordActivity(id, actor, assigneeId ? 'assigned' : 'unassigned', { from: existing.assignee?.id || null, to: assigneeId })
    }
    if (authorId !== (existing.author?.id || null)) {
      recordActivity(id, actor, 'author', { from: existing.author?.id || null, to: authorId })
    }
    if (typeId !== (existing.type?.id || null)) {
      // Names rather than ids: a type may be deleted later, and the history should still read.
      recordActivity(id, actor, 'type', { from: existing.type?.name ?? null, to: typeId ? findTicketType(typeId)?.name ?? null : null })
    }
  })()
  return findTicket(id)
}

function reindexLane(laneId: string, orderedIds?: string[]) {
  const db = getDb()
  const ids = orderedIds
    || (db.prepare('SELECT id FROM tickets WHERE lane_id = ? AND archived_at IS NULL ORDER BY position, created_at').all(laneId) as Array<{ id: string }>).map(row => row.id)
  const update = db.prepare('UPDATE tickets SET lane_id = ?, position = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL')
  const now = new Date().toISOString()
  ids.forEach((id, index) => update.run(laneId, index, now, id))
}

export function moveTicket(id: string, targetLaneId: string, targetIndex: number, actor: ActivityAuthor | null = null): Ticket | null {
  const current = findTicket(id)
  if (!current || current.archivedAt) return null
  const targetLane = findLane(targetLaneId)
  if (!targetLane || targetLane.boardId !== current.boardId) return null
  const db = getDb()
  db.transaction(() => {
    const sourceIds = (db.prepare('SELECT id FROM tickets WHERE lane_id = ? AND archived_at IS NULL ORDER BY position, created_at').all(current.laneId) as Array<{ id: string }>).map(row => row.id).filter(ticketId => ticketId !== id)
    const targetIds = current.laneId === targetLaneId
      ? sourceIds
      : (db.prepare('SELECT id FROM tickets WHERE lane_id = ? AND archived_at IS NULL ORDER BY position, created_at').all(targetLaneId) as Array<{ id: string }>).map(row => row.id).filter(ticketId => ticketId !== id)
    const index = Math.max(0, Math.min(targetIndex, targetIds.length))
    targetIds.splice(index, 0, id)
    if (current.laneId !== targetLaneId) {
      reindexLane(current.laneId, sourceIds)
      recordActivity(id, actor, 'moved', { from: findLane(current.laneId)?.name || null, to: targetLane.name })
    }
    reindexLane(targetLaneId, targetIds)
  })()
  return findTicket(id)
}

export interface TicketTransferResult {
  ticket: Ticket
  /** The assignee was no member of the destination board and had to be dropped. */
  assigneeCleared: boolean
}

/**
 * Moves a ticket onto another board of the same workspace. The workspace is the container
 * tickets live in, so the boundary is enforced here rather than left to the caller.
 * Labels and category are per board: they follow the ticket by name, created on the
 * destination where missing. The assignee has to be a member over there, or is dropped.
 * The ticket number is instance-wide and stays. Null when the destination is not a board
 * of this workspace, or the lane not one of its.
 */
export function transferTicket(id: string, targetBoardId: string, targetLaneId: string | null = null, actor: Actor | null = null): TicketTransferResult | null {
  const current = findTicket(id)
  if (!current || current.archivedAt || current.boardId === targetBoardId) return null
  const sourceBoard = findBoard(current.boardId)
  const targetBoard = findBoard(targetBoardId)
  if (!sourceBoard || !targetBoard || targetBoard.workspaceId !== sourceBoard.workspaceId) return null
  const targetLane = targetLaneId ? findLane(targetLaneId) : defaultLaneFor(targetBoardId)
  if (!targetLane || targetLane.boardId !== targetBoardId) return null

  const db = getDb()
  const isMember = Boolean(current.assignee && db.prepare('SELECT 1 FROM board_access WHERE board_id = ? AND user_id = ?').get(targetBoardId, current.assignee.id))
  const assigneeCleared = Boolean(current.assignee) && !isMember
  const now = new Date().toISOString()
  db.transaction(() => {
    const sourceIds = (db.prepare('SELECT id FROM tickets WHERE lane_id = ? AND archived_at IS NULL ORDER BY position, created_at').all(current.laneId) as Array<{ id: string }>)
      .map(row => row.id).filter(ticketId => ticketId !== id)
    const categoryId = resolveCategoryId(targetBoardId, current.category?.name)
    // A recurring ticket's return lane was one of the old board's; over there it stays where it lands.
    db.prepare('UPDATE tickets SET board_id = ?, lane_id = ?, position = ?, category_id = ?, assignee_id = ?, recurrence_lane_id = NULL, updated_at = ? WHERE id = ?')
      .run(targetBoardId, targetLane.id, nextPosition(targetLane.id), categoryId, assigneeCleared ? null : current.assignee?.id ?? null, now, id)
    // Re-resolves every label against the destination and prunes what the source no longer uses.
    setTicketLabels(id, targetBoardId, current.labels.map(label => label.name))
    reindexLane(current.laneId, sourceIds)
    recordActivity(id, actor, 'moved', {
      from: `${sourceBoard.name} · ${findLane(current.laneId)?.name || ''}`,
      to: `${targetBoard.name} · ${targetLane.name}`
    })
    if (assigneeCleared) recordActivity(id, actor, 'unassigned', { from: current.assignee?.id || null, to: null })
  })()
  return { ticket: findTicket(id)!, assigneeCleared }
}

export function archiveTicket(id: string, actor: Actor | null = null): Ticket | null {
  const now = new Date().toISOString()
  const result = getDb().prepare('UPDATE tickets SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL').run(now, now, id)
  if (!result.changes) return null
  recordActivity(id, actor, 'archived')
  return findTicket(id)
}

export function restoreTicket(id: string, actor: Actor | null = null): Ticket | null {
  const db = getDb()
  const ticket = findTicket(id)
  if (!ticket || !ticket.archivedAt) return null
  const lane = findLane(ticket.laneId) || defaultLaneFor(ticket.boardId)
  if (!lane) return null
  const now = new Date().toISOString()
  db.prepare('UPDATE tickets SET archived_at = NULL, lane_id = ?, position = ?, updated_at = ? WHERE id = ?')
    .run(lane.id, nextPosition(lane.id), now, id)
  recordActivity(id, actor, 'restored', { lane: lane.name })
  return findTicket(id)
}

type SyncRunRow = Record<string, string | number | null>

function toSyncRun(row: SyncRunRow): SyncRun {
  return {
    id: row.id as string,
    boardId: row.board_id as string,
    provider: (row.provider as IntegrationProvider | null) || 'testflight',
    startedAt: row.started_at as string,
    finishedAt: row.finished_at as string | null,
    status: row.status as SyncRun['status'],
    importedCount: row.imported_count as number,
    skippedCount: row.skipped_count as number,
    failedCount: row.failed_count as number,
    errorMessage: row.error_message as string | null
  }
}

export function latestSyncRun(boardId: string, provider: IntegrationProvider = 'testflight', successOnly = false): SyncRun | null {
  const row = getDb().prepare(`
    SELECT * FROM sync_runs
    WHERE board_id = ? AND provider = ? ${successOnly ? "AND status IN ('success','partial')" : ''}
    ORDER BY started_at DESC LIMIT 1
  `).get(boardId, provider) as SyncRunRow | undefined
  return row ? toSyncRun(row) : null
}

export function syncRunById(id: string): SyncRun | null {
  const row = getDb().prepare('SELECT * FROM sync_runs WHERE id = ?').get(id) as SyncRunRow | undefined
  return row ? toSyncRun(row) : null
}

export function createSyncRun(boardId: string, provider: IntegrationProvider = 'testflight'): SyncRun {
  const id = randomUUID()
  getDb().prepare("INSERT INTO sync_runs (id, board_id, provider, started_at, status) VALUES (?, ?, ?, ?, 'running')").run(id, boardId, provider, new Date().toISOString())
  return syncRunById(id)!
}

export function finishSyncRun(_boardId: string, id: string, status: SyncRun['status'], imported: number, skipped: number, failed: number, error: string | null) {
  getDb().prepare('UPDATE sync_runs SET finished_at = ?, status = ?, imported_count = ?, skipped_count = ?, failed_count = ?, error_message = ? WHERE id = ?')
    .run(new Date().toISOString(), status, imported, skipped, failed, error, id)
  return syncRunById(id)!
}

export function hasExternalTicket(boardId: string, externalId: string) {
  return Boolean(getDb().prepare('SELECT 1 FROM tickets WHERE board_id = ? AND external_id = ?').get(boardId, externalId))
}

/** A TestFlight submission on its way to becoming a ticket. */
export interface TestFlightImportInput {
  boardId: string
  laneId: string
  externalId: string
  type: 'screenshot' | 'crash'
  title: string
  comment: string | null
  testerEmail: string | null
  deviceModel: string | null
  osVersion: string | null
  locale: string | null
  buildId: string | null
  buildVersion: string | null
  buildBundleId: string | null
  sourceCreatedAt: string
  raw: unknown
  /** Whether a tester who already has an account is recorded as the ticket's author. */
  autoAuthor?: boolean
  /** The board's import type. An id that no longer exists is treated as none. */
  typeId?: string | null
}

/** A Jira issue on its way to becoming a ticket. */
export interface JiraImportInput {
  source: 'jira_issue'
  boardId: string
  laneId: string
  /** Jira's numeric issue id, which survives a move between projects; the key is metadata. */
  externalId: string
  title: string
  /** Already Markdown: the issue's text, with Jira's comments folded in below it. */
  description: string
  priority: TicketPriority
  /** Null when Jira withheld the address, as it does for most accounts. */
  reporterEmail: string | null
  reporterName: string | null
  autoAuthor?: boolean
  typeId?: string | null
  issue: Omit<JiraIssue, 'reporter' | 'reporterName'>
  raw: unknown
}

export type ImportedTicketInput = TestFlightImportInput | JiraImportInput

function isJiraImport(input: ImportedTicketInput): input is JiraImportInput {
  return 'source' in input && input.source === 'jira_issue'
}

/** "Grace Hopper" into the two columns a contact has. Nothing for an empty name. */
function splitName(name: string | null | undefined): { firstName: string; lastName: string } | undefined {
  const parts = name?.trim().split(/\s+/).filter(Boolean) || []
  return parts.length ? { firstName: parts[0]!, lastName: parts.slice(1).join(' ') } : undefined
}

export function insertImportedTicket(input: ImportedTicketInput): Ticket {
  const db = getDb()
  const id = randomUUID()
  const now = new Date().toISOString()
  const position = nextPosition(input.laneId)
  const jira = isJiraImport(input)
  // The source names a person, so they get a row whenever it also gives us an address.
  // Attributing the ticket to them is a separate question: only somebody who already has an
  // account here can be its author, and only while the board asks for it.
  const contactEmail = jira ? input.reporterEmail : input.testerEmail
  const contactId = contactEmail ? upsertContactByEmail(contactEmail, jira ? splitName(input.reporterName) : undefined) : null
  const authorId = input.autoAuthor !== false && personById(contactId)?.isAccount ? contactId : null
  // Resolved rather than trusted: a sync reads the board's settings once and may still be
  // running when somebody deletes the type. An import must never fail over a type; it
  // simply arrives untyped, exactly as the board would be configured a moment later.
  const type = input.typeId ? findTicketType(input.typeId) : null
  const source: TicketSource = jira ? 'jira_issue' : input.type === 'crash' ? 'testflight_crash' : 'testflight_screenshot'
  const priority: TicketPriority = jira ? input.priority : input.type === 'crash' ? 'high' : 'medium'
  const provider: IntegrationProvider = jira ? 'jira' : 'testflight'
  db.transaction(() => {
    db.prepare(`INSERT INTO tickets (id, ticket_number, board_id, lane_id, title, description, position, priority, source, external_id, created_at, updated_at, author_id, type_id)
      VALUES (?, (SELECT COALESCE(MAX(ticket_number), 0) + 1 FROM tickets), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, input.boardId, input.laneId, input.title, jira ? input.description : '', position, priority,
      source, input.externalId, now, now, authorId, type?.id ?? null
    )
    if (jira) {
      const issue = input.issue
      db.prepare(`INSERT INTO jira_issues (ticket_id, issue_id, issue_key, project_key, issue_type, status, status_category, jira_priority, reporter_id, reporter_name, assignee_name, url, labels_json, source_created_at, source_updated_at, raw_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, issue.issueId, issue.issueKey, issue.projectKey, issue.issueType, issue.status, issue.statusCategory, issue.jiraPriority,
        contactId, input.reporterName, issue.assigneeName, issue.url, JSON.stringify(issue.labels), issue.sourceCreatedAt, issue.sourceUpdatedAt, JSON.stringify(input.raw)
      )
      setTicketLabels(id, input.boardId, ['Jira', ...(issue.issueType ? [issue.issueType] : [])])
      // The issue itself is the reference an imported ticket carries; a person may change it later.
      setTicketLinks(id, [{ url: issue.url, display: 'text' }])
      recordActivity(id, null, 'created', { source: 'issue', provider })
    } else {
      db.prepare(`INSERT INTO apple_feedback (ticket_id, feedback_type, comment, tester_id, device_model, os_version, locale, build_id, build_version, build_bundle_id, source_created_at, raw_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, input.type, input.comment, contactId, input.deviceModel, input.osVersion, input.locale,
        input.buildId, input.buildVersion, input.buildBundleId, input.sourceCreatedAt, JSON.stringify(input.raw)
      )
      setTicketLabels(id, input.boardId, ['TestFlight', input.type === 'crash' ? 'Crash' : 'Screenshot'])
      // No actor: the ticket came from Apple, not from anyone signed in here.
      recordActivity(id, null, 'created', { source: input.type, provider })
    }
    if (type) recordActivity(id, null, 'type', { from: null, to: type.name, provider })
  })()
  return findTicket(id)!
}

type JiraIssueRow = {
  ticket_id: string; issue_id: string; issue_key: string; project_key: string | null; issue_type: string | null
  status: string | null; status_category: string | null; jira_priority: string | null; reporter_id: string | null
  reporter_name: string | null; assignee_name: string | null; url: string; labels_json: string
  source_created_at: string; source_updated_at: string | null; raw_json: string
}

function toJiraIssue(row: JiraIssueRow): JiraIssue {
  let labels: string[] = []
  try {
    const parsed = JSON.parse(row.labels_json) as unknown
    if (Array.isArray(parsed)) labels = parsed.filter((value): value is string => typeof value === 'string')
  } catch { /* a malformed list is no labels, not a broken ticket */ }
  return {
    issueId: row.issue_id,
    issueKey: row.issue_key,
    projectKey: row.project_key,
    issueType: row.issue_type,
    status: row.status,
    statusCategory: row.status_category,
    jiraPriority: row.jira_priority,
    reporter: personById(row.reporter_id),
    reporterName: row.reporter_name,
    assigneeName: row.assignee_name,
    url: row.url,
    labels,
    sourceCreatedAt: row.source_created_at,
    sourceUpdatedAt: row.source_updated_at
  }
}

export function addAttachment(ticketId: string, kind: Attachment['kind'], filename: string, mimeType: string, size: number, relativePath: string) {
  const id = randomUUID()
  getDb().prepare('INSERT INTO attachments (id, ticket_id, kind, filename, mime_type, size, relative_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, ticketId, kind, filename, mimeType, size, relativePath, new Date().toISOString())
  return id
}

export function findAttachment(id: string) {
  return getDb().prepare('SELECT * FROM attachments WHERE id = ?').get(id) as { id: string; ticket_id: string; kind: Attachment['kind']; filename: string; mime_type: string; size: number; relative_path: string } | undefined
}

export function deleteAttachment(id: string) {
  return getDb().prepare('DELETE FROM attachments WHERE id = ?').run(id).changes > 0
}

/* -------------------------------------------------------------------------- *
 * Accounts, membership, comments, activity
 *
 * Everything person-shaped is keyed by user id. Somebody who has never signed in still
 * gets a row — a `contact` — so a ticket can point at them; inviting that address later
 * claims the same row, and everything already attached to it follows along.
 * -------------------------------------------------------------------------- */

export interface UserRecord {
  id: string
  /** null once anonymized. Such an account is disabled, so nothing can sign in as it. */
  email: string | null
  firstName: string
  lastName: string
  passwordHash: string | null
  role: UserRole
  status: UserStatus
  sessionVersion: number
  inviteTokenHash: string | null
  inviteExpiresAt: string | null
  anonymizedAt: string | null
  createdAt: string
  lastLoginAt: string | null
}

type UserRow = {
  id: string; email: string | null; first_name: string; last_name: string; password_hash: string | null
  kind: UserKind; role: UserRole; status: UserStatus; session_version: number; invite_token_hash: string | null
  invite_expires_at: string | null; anonymized_at: string | null; created_at: string; last_login_at: string | null
}

function toUser(row: UserRow): UserRecord {
  return {
    id: row.id,
    email: row.email,
    firstName: row.first_name,
    lastName: row.last_name,
    passwordHash: row.password_hash,
    role: row.role,
    status: row.status,
    sessionVersion: row.session_version,
    inviteTokenHash: row.invite_token_hash,
    inviteExpiresAt: row.invite_expires_at,
    anonymizedAt: row.anonymized_at,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  }
}

export function listUsers(): UserAccount[] {
  const db = getDb()
  const accounts = db.prepare(`
    SELECT u.id, u.email, u.first_name AS firstName, u.last_name AS lastName, u.role, u.status,
           u.created_at AS createdAt, u.last_login_at AS lastLoginAt, u.invite_expires_at AS inviteExpiresAt,
           u.anonymized_at AS anonymizedAt
    FROM users u
    WHERE u.kind = 'account'
    ORDER BY u.first_name COLLATE NOCASE, u.last_name COLLATE NOCASE, u.email COLLATE NOCASE
  `).all() as Omit<UserAccount, 'boards' | 'avatarUrl' | 'icon'>[]

  // One query for every membership rather than one per account, grouped in the order the
  // boards themselves are shown so a row reads the same as the board switcher.
  const memberships = db.prepare(`
    SELECT m.user_id AS userId, b.id AS boardId, b.name AS boardName, m.role
    FROM board_members m
    JOIN boards b ON b.id = m.board_id
    ORDER BY b.position, b.created_at
  `).all() as (UserBoardMembership & { userId: string })[]

  const byUser = new Map<string, UserBoardMembership[]>()
  for (const { userId, ...membership } of memberships) {
    const list = byUser.get(userId)
    if (list) list.push(membership)
    else byUser.set(userId, [membership])
  }

  return accounts.map(account => ({ ...account, ...avatarOf(account.id), boards: byUser.get(account.id) || [] }))
}

export function countUsers(): number {
  return (getDb().prepare("SELECT COUNT(*) AS value FROM users WHERE kind = 'account'").get() as { value: number }).value
}

/**
 * An account: somebody who can sign in. Deliberately blind to service identities, so that
 * everything built on it — sessions, the invite flow, the user admin screens — cannot reach
 * a machine principal by id and treat it as a person.
 */
export function findUser(id: string): UserRecord | null {
  const row = getDb().prepare("SELECT * FROM users WHERE id = ? AND kind = 'account'").get(id) as UserRow | undefined
  return row ? toUser(row) : null
}

/**
 * Anybody who can *act*: an account or a service identity, never a contact.
 *
 * This is what a token resolves against. Keeping it separate from `findUser` is what stops a
 * service identity from being invited, given a password, or listed as a colleague.
 */
export function findPrincipal(id: string): UserRecord | null {
  const row = getDb().prepare("SELECT * FROM users WHERE id = ? AND kind IN ('account', 'service')").get(id) as UserRow | undefined
  return row ? toUser(row) : null
}

/** Sets the status of a principal `updateUser` will not touch, which is a service identity. */
export function setPrincipalStatus(id: string, status: UserStatus): UserRecord | null {
  const changed = getDb().prepare("UPDATE users SET status = ?, session_version = session_version + 1 WHERE id = ? AND kind = 'service'").run(status, id).changes
  if (!changed) return null
  invalidateUserDirectory()
  return findPrincipal(id)
}

/** Accounts only: a contact has no password, and must never be a login candidate. */
export function findUserByEmail(email: string): UserRecord | null {
  const row = getDb().prepare("SELECT * FROM users WHERE email = ? COLLATE NOCASE AND kind = 'account'").get(email.trim()) as UserRow | undefined
  return row ? toUser(row) : null
}

export function findUserByInviteToken(tokenHash: string): UserRecord | null {
  const row = getDb().prepare('SELECT * FROM users WHERE invite_token_hash = ?').get(tokenHash) as UserRow | undefined
  return row ? toUser(row) : null
}

export class EmailTakenError extends Error {
  constructor() { super('An account with this email address already exists.') }
}

export class AnonymizedAccountError extends Error {
  constructor() { super('An anonymized account cannot be changed or invited back.') }
}

export interface UserCreateInput {
  email: string
  firstName: string
  lastName: string
  role: UserRole
}

/**
 * Invites somebody. When that address is already known as a contact — an imported
 * TestFlight tester, the author of an old ticket — the invitation claims their existing
 * row rather than opening a second one, so every ticket, comment and activity entry that
 * already points at them belongs to the new account from the moment it is created.
 */
/**
 * Opens a machine account.
 *
 * No address and no password: a service identity cannot sign in and exists only to be acted
 * through by a token. It is otherwise an ordinary principal — it takes board memberships and
 * roles like anyone, appears in the history under its own name, and `status` disables it and
 * every token that names it in one move.
 *
 * `role` is fixed at `member`: an instance administrator that nobody can log in as, whose
 * whole reach is a token, is not a thing this should be able to create by accident.
 */
export function createServiceIdentity(name: string, description = ''): UserRecord {
  const id = randomUUID()
  getDb().prepare(`
    INSERT INTO users (id, email, first_name, last_name, kind, role, status, created_at, description)
    VALUES (?, NULL, ?, '', 'service', 'member', 'active', ?, ?)
  `).run(id, name.trim(), new Date().toISOString(), description.trim())
  invalidateUserDirectory()
  return findPrincipal(id)!
}

export function listServiceIdentities(): UserRecord[] {
  const rows = getDb().prepare("SELECT id FROM users WHERE kind = 'service' ORDER BY created_at DESC").all() as Array<{ id: string }>
  return rows.map(row => findPrincipal(row.id)!).filter(Boolean)
}

/**
 * Every agent with what the admin screen shows for it: what it is for, the boards it is on,
 * how many tokens still work for it and when one was last used.
 */
export function listAgents(): AgentAccount[] {
  const db = getDb()
  const rows = db.prepare(`
    SELECT u.id, u.first_name AS name, u.description, u.status, u.created_at AS createdAt, u.icon,
           (SELECT COUNT(*) FROM api_tokens t WHERE t.principal_id = u.id AND t.revoked_at IS NULL
              AND (t.expires_at IS NULL OR t.expires_at > ?)
              AND (t.oauth_client_id IS NULL OR t.refresh_expires_at > ?)) AS activeTokens,
           (SELECT MAX(t.last_used_at) FROM api_tokens t WHERE t.principal_id = u.id) AS lastUsedAt
    FROM users u
    WHERE u.kind = 'service'
    ORDER BY u.first_name COLLATE NOCASE, u.created_at
  `).all(new Date().toISOString(), new Date().toISOString()) as Omit<AgentAccount, 'boards'>[]
  const memberships = db.prepare(`
    SELECT m.user_id AS userId, b.id AS boardId, b.name AS boardName, m.role
    FROM board_members m
    JOIN boards b ON b.id = m.board_id
    JOIN users u ON u.id = m.user_id AND u.kind = 'service'
    ORDER BY b.position, b.created_at
  `).all() as (UserBoardMembership & { userId: string })[]
  const byAgent = new Map<string, UserBoardMembership[]>()
  for (const { userId, ...membership } of memberships) {
    const list = byAgent.get(userId)
    if (list) list.push(membership)
    else byAgent.set(userId, [membership])
  }
  return rows.map(row => ({ ...row, icon: isAgentIcon(row.icon) ? row.icon : null, boards: byAgent.get(row.id) || [], access: agentAccess(row.id) }))
}

/** What an agent's grants beyond single boards add up to. */
export function agentAccess(agentId: string): AgentAccess {
  const rows = getDb().prepare(`
    SELECT g.workspace_id AS workspaceId, w.name AS workspaceName, g.role
    FROM agent_grants g
    LEFT JOIN workspaces w ON w.id = g.workspace_id
    WHERE g.user_id = ?
    ORDER BY w.position, w.created_at
  `).all(agentId) as Array<{ workspaceId: string | null; workspaceName: string | null; role: AgentGrantRole }>
  const everything = rows.find(row => row.workspaceId === null)
  if (everything) return { mode: 'all', role: everything.role, workspaces: [] }
  if (rows.length) {
    return { mode: 'workspaces', role: null, workspaces: rows.map(row => ({ workspaceId: row.workspaceId!, workspaceName: row.workspaceName || '', role: row.role })) }
  }
  return { mode: 'boards', role: null, workspaces: [] }
}

export interface AgentAccessInput {
  mode: AgentAccessMode
  role?: AgentGrantRole | null
  workspaces?: Array<{ workspaceId: string; role: AgentGrantRole }>
}

/**
 * Replaces an agent's grants in one go. Its explicit board memberships are left alone: they
 * keep counting in every mode, which is what lets one board rank higher than the rest.
 */
export function setAgentAccess(agentId: string, input: AgentAccessInput): void {
  const db = getDb()
  const now = new Date().toISOString()
  const insert = db.prepare('INSERT INTO agent_grants (id, user_id, workspace_id, role, created_at) VALUES (?, ?, ?, ?, ?)')
  db.transaction(() => {
    db.prepare('DELETE FROM agent_grants WHERE user_id = ?').run(agentId)
    if (input.mode === 'all') insert.run(randomUUID(), agentId, null, input.role || 'viewer', now)
    if (input.mode === 'workspaces') {
      const seen = new Set<string>()
      for (const grant of input.workspaces || []) {
        if (seen.has(grant.workspaceId)) continue
        seen.add(grant.workspaceId)
        insert.run(randomUUID(), agentId, grant.workspaceId, grant.role, now)
      }
    }
  })()
}

export function findAgent(id: string): AgentAccount | null {
  return listAgents().find(agent => agent.id === id) || null
}

/** Renames an agent or rewrites what it is for. A person's row is never touched here. */
export function updateServiceIdentity(id: string, input: { name?: string; description?: string; icon?: AgentIcon | null }): boolean {
  const sets: string[] = []
  const values: Array<string | null> = []
  if (input.icon !== undefined) { sets.push('icon = ?'); values.push(input.icon) }
  if (input.name !== undefined) { sets.push('first_name = ?'); values.push(input.name.trim()) }
  if (input.description !== undefined) { sets.push('description = ?'); values.push(input.description.trim()) }
  if (!sets.length) return Boolean(getDb().prepare("SELECT 1 FROM users WHERE id = ? AND kind = 'service'").get(id))
  const changed = getDb().prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ? AND kind = 'service'`).run(...values, id).changes
  if (changed) invalidateUserDirectory()
  return changed > 0
}

/** The agent's description, for `whoami`. Empty for anyone who is not an agent. */
export function principalDescription(id: string): string {
  const row = getDb().prepare('SELECT description FROM users WHERE id = ?').get(id) as { description: string } | undefined
  return row?.description || ''
}

export function isServiceIdentity(account: UserRecord): boolean {
  const row = getDb().prepare('SELECT kind FROM users WHERE id = ?').get(account.id) as { kind: string } | undefined
  return row?.kind === 'service'
}

export function createUser(input: UserCreateInput): UserRecord {
  const db = getDb()
  const email = input.email.trim().toLowerCase()
  const existing = db.prepare('SELECT id, kind FROM users WHERE email = ? COLLATE NOCASE').get(email) as { id: string; kind: UserKind } | undefined
  if (existing?.kind === 'account') throw new EmailTakenError()

  const id = existing?.id || randomUUID()
  if (existing) {
    db.prepare(`
      UPDATE users SET first_name = ?, last_name = ?, kind = 'account', role = ?, status = 'invited' WHERE id = ?
    `).run(input.firstName, input.lastName, input.role, id)
  } else {
    db.prepare(`
      INSERT INTO users (id, email, first_name, last_name, kind, role, status, created_at)
      VALUES (?, ?, ?, ?, 'account', ?, 'invited', ?)
    `).run(id, email, input.firstName, input.lastName, input.role, new Date().toISOString())
  }
  invalidateUserDirectory()
  return findUser(id)!
}

export interface UserUpdateInput {
  email?: string
  firstName?: string
  lastName?: string
  role?: UserRole
  status?: UserStatus
}

/** Swaps one person for another everywhere an activity payload names them. */
function repointPayloadPerson(db: Database.Database, fromId: string, toId: string) {
  const kinds = Object.keys(personPayloadKeys)
  const rows = db.prepare(`SELECT id, kind, payload FROM ticket_activity WHERE kind IN (${kinds.map(() => '?').join(', ')})`)
    .all(...kinds) as Array<{ id: string; kind: ActivityKind; payload: string }>
  const update = db.prepare('UPDATE ticket_activity SET payload = ? WHERE id = ?')
  for (const row of rows) {
    const payload = safeJson(row.payload)
    let touched = false
    for (const key of personPayloadKeys[row.kind] || []) {
      if (payload[key] === fromId) {
        payload[key] = toId
        touched = true
      }
    }
    if (touched) update.run(JSON.stringify(payload), row.id)
  }
}

/**
 * Folds a contact into the account that is taking its address. An address only ever belongs
 * to one person, so these two rows are the same human: everything the contact is named on
 * moves across and the contact row goes away.
 *
 * This is the other direction of what `createUser` does. There the account does not exist
 * yet, so the contact row simply becomes it; here it already has an id of its own, and the
 * references have to be carried over instead. Runs inside the caller's transaction.
 */
function absorbContact(db: Database.Database, contactId: string, accountId: string) {
  db.prepare('UPDATE tickets SET author_id = ? WHERE author_id = ?').run(accountId, contactId)
  db.prepare('UPDATE tickets SET assignee_id = ? WHERE assignee_id = ?').run(accountId, contactId)
  db.prepare('UPDATE ticket_comments SET author_id = ? WHERE author_id = ?').run(accountId, contactId)
  db.prepare('UPDATE ticket_activity SET actor_id = ? WHERE actor_id = ?').run(accountId, contactId)
  db.prepare('UPDATE apple_feedback SET tester_id = ? WHERE tester_id = ?').run(accountId, contactId)
  repointPayloadPerson(db, contactId, accountId)
  db.prepare("DELETE FROM users WHERE id = ? AND kind = 'contact'").run(contactId)
}

/**
 * Changing the address is a one-row edit: everything that names this person holds their id,
 * so nothing has to be rewritten and nothing is orphaned. The one exception is an address
 * already known as a contact — the tester who turns out to be a colleague — which is folded
 * into the account rather than refused.
 */
export function updateUser(id: string, input: UserUpdateInput): UserRecord | null {
  const db = getDb()
  const existing = findUser(id)
  if (!existing) return null
  // A tombstone stays a tombstone. Letting one be renamed and re-enabled would hand the
  // erased person's history to whoever the row was pointed at next.
  if (existing.anonymizedAt) throw new AnonymizedAccountError()

  const email = input.email === undefined ? existing.email : input.email.trim().toLowerCase()
  let contactToAbsorb: string | null = null
  if (email && email !== existing.email) {
    const holder = db.prepare('SELECT id, kind FROM users WHERE email = ? COLLATE NOCASE').get(email) as { id: string; kind: UserKind } | undefined
    if (holder && holder.id !== id) {
      if (holder.kind === 'account') throw new EmailTakenError()
      contactToAbsorb = holder.id
    }
  }

  const status = input.status ?? existing.status
  // Locking an account out only helps if the sessions it already has stop working.
  const sessionVersion = status === 'disabled' && existing.status !== 'disabled' ? existing.sessionVersion + 1 : existing.sessionVersion
  db.transaction(() => {
    // Before the update: the contact still holds the address under a unique index.
    if (contactToAbsorb) absorbContact(db, contactToAbsorb, id)
    db.prepare('UPDATE users SET email = ?, first_name = ?, last_name = ?, role = ?, status = ?, session_version = ? WHERE id = ?').run(
      email,
      input.firstName ?? existing.firstName,
      input.lastName ?? existing.lastName,
      input.role ?? existing.role,
      status,
      sessionVersion,
      id
    )
  })()
  invalidateUserDirectory()
  return findUser(id)
}

/**
 * Erases the person while keeping everything they did. The row stays, so every ticket,
 * comment and activity entry that points at it stays attached and simply stops naming
 * anybody; the address is released, and the account can no longer be signed in to.
 */
export function anonymizeUser(id: string): UserRecord | null {
  const existing = findUser(id)
  if (!existing) return null
  const db = getDb()
  db.transaction(() => {
    db.prepare(`
      UPDATE users
      SET email = NULL, first_name = '', last_name = '', password_hash = NULL, status = 'disabled',
          invite_token_hash = NULL, invite_expires_at = NULL, anonymized_at = COALESCE(anonymized_at, ?),
          session_version = session_version + 1
      WHERE id = ?
    `).run(new Date().toISOString(), id)
    // Erased means gone from the boards too: nobody should still be able to pick them.
    db.prepare('DELETE FROM board_members WHERE user_id = ?').run(id)
    // A face is as identifying as a name.
    db.prepare('DELETE FROM user_avatars WHERE user_id = ?').run(id)
  })()
  invalidateUserDirectory()
  return findUser(id)
}

/**
 * Removes the row outright. Every ticket, comment and activity entry that pointed at it
 * survives with a null person — use `anonymizeUser` to keep the history readable as one
 * person's, and this only when the row itself should not exist.
 */
export function deleteUser(id: string): boolean {
  const changes = getDb().prepare('DELETE FROM users WHERE id = ?').run(id).changes
  if (changes) invalidateUserDirectory()
  return changes > 0
}

/** Stores a password, activates the account, and retires the invite and every live session. */
export function setUserPassword(id: string, passwordHash: string): UserRecord | null {
  const existing = findUser(id)
  if (!existing) return null
  getDb().prepare(`
    UPDATE users
    SET password_hash = ?, status = 'active', invite_token_hash = NULL, invite_expires_at = NULL, session_version = session_version + 1
    WHERE id = ?
  `).run(passwordHash, id)
  invalidateUserDirectory()
  return findUser(id)
}

export function setInviteToken(id: string, tokenHash: string, expiresAt: string): UserRecord | null {
  // An erased account has no way back in, and issuing a link would be exactly that.
  if (findUser(id)?.anonymizedAt) throw new AnonymizedAccountError()
  const changes = getDb().prepare('UPDATE users SET invite_token_hash = ?, invite_expires_at = ? WHERE id = ?').run(tokenHash, expiresAt, id).changes
  return changes ? findUser(id) : null
}

/** Retires an outstanding invitation without touching the account it belongs to. */
export function clearInviteToken(id: string): UserRecord | null {
  const changes = getDb().prepare('UPDATE users SET invite_token_hash = NULL, invite_expires_at = NULL WHERE id = ?').run(id).changes
  return changes ? findUser(id) : null
}

export function touchLastLogin(id: string) {
  getDb().prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(new Date().toISOString(), id)
}

/**
 * Takes any principal: a service identity holds a board role exactly as a person does.
 *
 * `mayAutomate` left undefined keeps whatever the membership already had, so a caller that
 * only means to change the role cannot revoke the permission by omission.
 */
export function setBoardMember(boardId: string, userId: string, role: BoardRole, mayAutomate?: boolean): BoardMember | null {
  if (!findBoard(boardId) || !findPrincipal(userId)) return null
  const flag = mayAutomate === undefined ? null : (mayAutomate ? 1 : 0)
  getDb().prepare(`
    INSERT INTO board_members (board_id, user_id, role, may_automate, added_at) VALUES (?, ?, ?, COALESCE(?, 0), ?)
    ON CONFLICT (board_id, user_id) DO UPDATE SET role = excluded.role, may_automate = COALESCE(?, may_automate)
  `).run(boardId, userId, role, flag, new Date().toISOString(), flag)
  return boardMembers(boardId).find(member => member.userId === userId) || null
}

export function removeBoardMember(boardId: string, userId: string): boolean {
  return getDb().prepare('DELETE FROM board_members WHERE board_id = ? AND user_id = ?').run(boardId, userId).changes > 0
}

export function countBoardAdmins(boardId: string): number {
  return (getDb().prepare("SELECT COUNT(*) AS value FROM board_members WHERE board_id = ? AND role = 'admin'").get(boardId) as { value: number }).value
}

type CommentRow = { id: string; ticket_id: string; author_id: string | null; body: string; created_at: string; updated_at: string }

function toComment(row: CommentRow): TicketComment {
  return {
    id: row.id,
    ticketId: row.ticket_id,
    author: personById(row.author_id),
    authorId: row.author_id,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function listComments(ticketId: string): TicketComment[] {
  const rows = getDb().prepare('SELECT * FROM ticket_comments WHERE ticket_id = ? ORDER BY created_at, rowid').all(ticketId) as CommentRow[]
  return rows.map(toComment)
}

export function findComment(id: string): TicketComment | null {
  const row = getDb().prepare('SELECT * FROM ticket_comments WHERE id = ?').get(id) as CommentRow | undefined
  return row ? toComment(row) : null
}

/**
 * The author is a person, not necessarily an account: a TestFlight tester who has never
 * signed in can hold a comment, so authorship stays a plain person id. The actor is who
 * performed the write and may be null when nothing did — an import, a migration.
 */
export function createComment(ticketId: string, authorId: string, body: string, actor: Actor | null = null): TicketComment | null {
  const db = getDb()
  if (!db.prepare('SELECT 1 FROM tickets WHERE id = ?').get(ticketId)) return null
  const id = randomUUID()
  const now = new Date().toISOString()
  db.transaction(() => {
    db.prepare('INSERT INTO ticket_comments (id, ticket_id, author_id, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, ticketId, authorId, body, now, now)
    recordActivity(ticketId, actor, 'commented')
  })()
  return findComment(id)
}

export function updateComment(id: string, body: string): TicketComment | null {
  const changes = getDb().prepare('UPDATE ticket_comments SET body = ?, updated_at = ? WHERE id = ?').run(body, new Date().toISOString(), id).changes
  return changes ? findComment(id) : null
}

export function deleteComment(id: string): boolean {
  return getDb().prepare('DELETE FROM ticket_comments WHERE id = ?').run(id).changes > 0
}

type ActivityRow = { id: string; ticket_id: string; actor_id: string | null; agent_id: string | null; channel: TicketActivityEntry['channel']; kind: ActivityKind; payload: string; created_at: string }

function toActivityEntry(row: ActivityRow): TicketActivityEntry {
  const payload = safeJson(row.payload)
  // Person-valued keys are ids on disk; the reader wants people, and an id whose row is
  // gone resolves to null rather than showing a stranger a raw uuid.
  const payloadPeople: Record<string, Person | null> = {}
  for (const key of personPayloadKeys[row.kind] || []) payloadPeople[key] = personById(payload[key])
  return {
    id: row.id,
    ticketId: row.ticket_id,
    actor: personById(row.actor_id),
    // Provenance, not attribution: the actor still answers for the change.
    agentId: row.agent_id,
    channel: row.channel,
    kind: row.kind,
    payload,
    payloadPeople,
    createdAt: row.created_at,
  }
}

export function listActivity(ticketId: string, limit = 100): TicketActivityEntry[] {
  const rows = getDb().prepare('SELECT * FROM ticket_activity WHERE ticket_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .all(ticketId, limit) as ActivityRow[]
  return rows.map(toActivityEntry)
}

/** A whole board's recent history in one query, newest first — what a digest is made of. */
export function listBoardActivity(boardId: string, options: { since?: string; limit?: number } = {}): Array<TicketActivityEntry & { ticketNumber: number; ticketTitle: string }> {
  const rows = getDb().prepare(`
    SELECT a.*, t.ticket_number, t.title
    FROM ticket_activity a
    JOIN tickets t ON t.id = a.ticket_id
    WHERE t.board_id = ? AND a.created_at >= ?
    ORDER BY a.created_at DESC, a.rowid DESC
    LIMIT ?
  `).all(boardId, options.since ?? '', options.limit ?? 50) as Array<ActivityRow & { ticket_number: number; title: string }>
  return rows.map(row => ({ ...toActivityEntry(row), ticketNumber: row.ticket_number, ticketTitle: row.title }))
}

function safeJson(value: string): Record<string, string | null> {
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}
