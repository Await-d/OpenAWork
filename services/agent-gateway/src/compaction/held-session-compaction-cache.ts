import { HeldSummaryCache } from './held-summary-cache.js';
import type { PreparedSessionCompaction } from '../session/session-compaction.js';

/** Process-local held summaries; this cache has no persistence or session-busy dependency. */
export const heldSessionCompactionCache = new HeldSummaryCache<PreparedSessionCompaction>();
