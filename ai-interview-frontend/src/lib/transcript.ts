import type { Message, Session, SessionDetail } from "./types";

/**
 * Normalises server messages for display: de-duplicates by id (last write wins)
 * and sorts by server-assigned seq. Content is never altered.
 */
export function normalizeMessages(messages: readonly Message[]): Message[] {
  const byId = new Map<string, Message>();
  for (const m of messages) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

export function mergeMessages(
  existing: readonly Message[],
  incoming: readonly Message[],
): Message[] {
  return normalizeMessages([...existing, ...incoming]);
}

/** The current question is exactly the message the backend marks as pending. */
export function selectCurrentQuestion(
  session: Pick<Session, "pendingQuestionMessageId"> | null | undefined,
  messages: readonly Message[],
): Message | null {
  const id = session?.pendingQuestionMessageId;
  if (!id) return null;
  return messages.find((m) => m.id === id && m.role === "interviewer") ?? null;
}

/**
 * A candidate answer to the pending question that the interviewer has not replied to yet.
 * This happens when an AI provider failed after the answer was saved: the backend keeps the
 * answer and the client must retry processing (POST /sessions/:id/retry) instead of
 * submitting a new answer.
 */
export function selectPendingAnswer(
  session: Pick<Session, "pendingQuestionMessageId" | "status"> | null | undefined,
  messages: readonly Message[],
): Message | null {
  if (!session || session.status !== "in_progress") return null;
  const question = selectCurrentQuestion(session, messages);
  if (!question) return null;
  return messages.find((m) => m.role === "candidate" && m.seq > question.seq) ?? null;
}

export function isSessionFinished(session: Pick<Session, "status">): boolean {
  return session.status === "completed" || session.status === "ended_early";
}

/** Merges a partial update into a cached SessionDetail (used for socket + REST responses). */
export function mergeSessionDetail(
  prev: SessionDetail | undefined,
  update: { session?: Session; messages?: Message[] },
): SessionDetail | undefined {
  if (!prev && !update.session) return prev;
  const base: SessionDetail = prev ?? { session: update.session!, messages: [] };
  let session = base.session;
  if (update.session) {
    // Ignore stale session snapshots (out-of-order socket vs REST delivery).
    const incoming = update.session;
    const isStale =
      base.session &&
      Date.parse(incoming.updatedAt) < Date.parse(base.session.updatedAt);
    if (!isStale) session = incoming;
  }
  return {
    session,
    messages: update.messages ? mergeMessages(base.messages, update.messages) : base.messages,
  };
}
