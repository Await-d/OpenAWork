export type { SupportedPlatform, PlatformAdapter } from './platform-adapter.js';
export { createPlatformAdapter } from './platform-adapter.js';
export type { AgentSkillsPathsConfig } from './agentskills-paths.js';
export { resolveSkillsPaths } from './agentskills-paths.js';
export type {
  JournalDecision,
  JournalDecisionReason,
  SqliteJournalMode,
  StatfsTypeReader,
} from './sqlite-journal.js';
export {
  NETWORK_FS_MAGICS,
  describeJournalDecision,
  effectiveDbPath,
  isNetworkFileSystem,
  isNetworkFsMagic,
  journalModeAssignment,
  journalModePragma,
  resolveJournalMode,
  sanitizeHostDiscriminator,
} from './sqlite-journal.js';
