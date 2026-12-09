import { uuid } from "./util";

export const SESSION_KEY = "apilens_rum_session";
export const SESSION_IDLE_MS = 15 * 60 * 1000;
export const SESSION_MAX_MS = 4 * 60 * 60 * 1000;

export interface Session {
  id: string;
  startedAt: number;
  lastActivityAt: number;
  sampled: boolean;
  /** The sample rate the decision was made with; sent as the batch's `sample_rate`. */
  rate: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function valid(s: Session | null): s is Session {
  return (
    !!s &&
    UUID.test(s.id) &&
    isFinite(s.startedAt) &&
    isFinite(s.lastActivityAt) &&
    typeof s.sampled === "boolean" &&
    s.rate >= 0 &&
    s.rate <= 1
  );
}

/**
 * Returns `touch()`: the current session, marked active now. A session that
 * was idle for 15 minutes or is 4 hours old is replaced by a new one (a new
 * object, so callers can compare identity). `sessionStorage` is read once and
 * written at most once a second; when it throws the session lives in memory.
 */
export function createSessions(rate: number): () => Session {
  let current: Session | undefined;
  let savedAt = 0;
  return () => {
    const now = Date.now();
    if (!current) {
      try {
        const stored = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null") as Session | null;
        if (valid(stored)) current = stored;
      } catch {
        // blocked or corrupt: start in memory
      }
    }
    if (
      !current ||
      now < current.startedAt ||
      now - current.lastActivityAt > SESSION_IDLE_MS ||
      now - current.startedAt > SESSION_MAX_MS
    ) {
      current = { id: uuid(), startedAt: now, lastActivityAt: now, sampled: Math.random() < rate, rate };
      savedAt = 0;
    }
    current.lastActivityAt = now;
    if (now - savedAt >= 1000) {
      savedAt = now;
      try {
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(current));
      } catch {
        // in memory only
      }
    }
    return current;
  };
}
