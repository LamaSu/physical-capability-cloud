import { createDatabase, type StoreDB } from "./connection.js";
import { migrateDatabase } from "./migrate.js";
import { buildRepositories, type Repositories } from "./repositories/index.js";
import { seedAll } from "./seed/index.js";
import * as schema from "./schema/index.js";
import type { IRepositories } from "./interfaces/index.js";
import { copyBeforeUpdate, removeExpiredCopies, type CopyBeforeUpdateOptions } from "./copy-before-update.js";

export interface StoreOptions {
  /** Path to SQLite file. Defaults to ":memory:" for in-memory database. */
  dbPath?: string;
  /** Whether to seed the database with mock data. Defaults to true. */
  seed?: boolean;
  /**
   * The running version. Given, a file that this version opens for the first time is copied beside itself before
   * the first change (copy-before-update.ts); without it, nothing is copied.
   */
  version?: CopyBeforeUpdateOptions;
}

/**
 * Creates an in-memory (or file-backed) SQLite store with all tables,
 * repositories, and optionally seeded mock data.
 */
export interface Store {
  /** Drizzle ORM database instance — internal use only (migration scripts, seeding) */
  db: StoreDB;
  /**
   * Pre-built repository instances for each domain.
   * Typed as IRepositories so callers depend on the interface contract,
   * not the concrete Drizzle/SQLite implementation.
   */
  repos: IRepositories;
  /** Close the underlying SQLite connection */
  close: () => void;
}

export function createStore(options: StoreOptions = {}): Store {
  const { db, sqlite } = createDatabase(options.dbPath);

  // Before the first change of a table: a copy of the file by a version that opens it for the first time.
  if (options.version) copyBeforeUpdate(sqlite, options.version);

  // Create all tables using raw SQL
  migrateDatabase(sqlite);

  const repos = buildRepositories(db);

  if (options.seed !== false) {
    seedAll(db);
  }

  return {
    db,
    repos,
    close: () => sqlite.close(),
  };
}
export type { StoreDB, Repositories };
export { schema, buildRepositories, createDatabase, migrateDatabase, seedAll };
export { copyBeforeUpdate, removeExpiredCopies };
// Re-export drizzle-orm operators for gateway routes that need direct table queries
export { eq, and, or, sql, count, desc, asc } from "drizzle-orm";
// Repository interfaces — the public contract for the data access layer
export type { IRepositories } from "./interfaces/index.js";
export type {
  IJobRepository,
  IKernelRepository,
  ICapabilityRepository,
  IEvidenceBundleRepository,
  IEscrowRepository,
  IProtocolTemplateRepository,
  IProtocolRunRepository,
  IAutomationStatusRepository,
  IOrchestratorRepository,
  ILogisticsRepository,
  ISessionRepository,
  IEncryptionRepository,
  ISensorRepository,
  IBatchRepository,
  IStoryRepository,
  ISWFRepository,
  IApiKeyRepository,
  IAuditLogRepository,
  IRegistrationRepository,
  RegistrationRow,
  RegistrationInsert,
  IA2AMessageRepository,
  IContributorRepository,
  ContributorProfileRecord,
  RateScheduleRecord,
  TrainingManifestRecord,
  CompositionManifestRecord,
  CaptureVerdictRow,
  IRatingRepository,
  RatingRow,
  RatingInsert,
  RatingAggregate,
  IRequestRepository,
  RequestRow,
  RequestInsert,
  RequestsFilter,
  IInvocationReceiptRepository,
  InvocationReceiptRow,
  InvocationReceiptInsert,
  InvocationReceiptFilter,
  ICsdUsageRepository,
  CsdUsage,
  CsdUsageRow,
  CsdUsageInsert,
  IAnalyticsRepository,
  AnalyticsEventRow,
  AnalyticsEventInsert,
  MaterializedViewRow,
  MaterializedViewInsert,
} from "./interfaces/index.js";
export type {
  IOrchestratorSessionRepository,
  SessionRow as OrchestratorSessionRow,
  SessionInsert as OrchestratorSessionInsert,
} from "./interfaces/IOrchestratorSessionRepository.js";

// Re-export repository classes for direct use
export {
  KernelRepository,
  CapabilityRepository,
  JobRepository,
  EvidenceBundleRepository,
  EscrowRepository,
  ProtocolTemplateRepository,
  ProtocolRunRepository,
  AutomationStatusRepository,
  OrchestratorRepository,
  LogisticsRepository,
  SessionRepository,
  EncryptionRepository,
  SensorRepository,
  BatchRepository,
  StoryRepository,
  SWFRepository,
  ApiKeyRepository,
  AuditLogRepository,
  RegistrationRepository,
  A2AMessageRepository,
  OrchestratorSessionRepository,
  RatingRepository,
  ContributorRepository,
  RequestRepository,
  InvocationReceiptRepository,
  CsdUsageRepository,
} from "./repositories/index.js";
export type { A2AMessageRow, A2AMessageInsert, A2AConversationRow } from "./repositories/a2a-messages.js";
