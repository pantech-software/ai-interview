import type { Message, Session } from "@/lib/types";

export function msg(partial: Partial<Message> & Pick<Message, "id" | "seq">): Message {
  return {
    sessionId: "s1",
    role: "interviewer",
    kind: "question",
    content: `content ${partial.id}`,
    questionNumber: null,
    topicId: null,
    inputMode: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...partial,
  };
}

export function session(partial: Partial<Session> = {}): Session {
  return {
    id: "s1",
    status: "in_progress",
    evaluationStatus: "none",
    endReason: null,
    config: {
      title: null,
      interviewType: "technical",
      subject: "Node.js",
      targetOrganization: null,
      role: null,
      difficulty: "intermediate",
      language: "en",
      mode: "text",
      durationMinutes: 15,
      maxQuestions: 8,
      background: "",
    },
    questionCount: 1,
    maxQuestions: 8,
    durationMinutes: 15,
    currentTopicId: null,
    messageCount: 0,
    startedAt: "2026-01-01T00:00:00.000Z",
    endsAt: "2026-01-01T00:20:00.000Z",
    completedAt: null,
    pendingQuestionMessageId: null,
    processing: false,
    coverage: [],
    overallScore: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...partial,
  };
}
