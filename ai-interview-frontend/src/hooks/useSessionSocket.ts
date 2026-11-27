"use client";

import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getSocket } from "@/lib/socket";
import { mergeSessionDetail } from "@/lib/transcript";
import { useAuthStore } from "@/stores/auth";
import type { Message, ProcessingStage, Session, SessionDetail } from "@/lib/types";
import { qk } from "./queries";

/**
 * Joins the session room and merges server pushes into the TanStack Query cache.
 * The socket is a notification channel only — REST responses remain authoritative.
 */
export function useSessionSocket(
  sessionId: string,
  handlers: { onReportReady?: () => void; onReportFailed?: (msg: string) => void } = {},
) {
  const qc = useQueryClient();
  const token = useAuthStore((s) => s.accessToken);
  const [stage, setStage] = useState<ProcessingStage>("idle");
  const [connected, setConnected] = useState(false);
  const { onReportReady, onReportFailed } = handlers;

  useEffect(() => {
    if (!token || !sessionId) return;
    const socket = getSocket();
    if (!socket) return;

    let joinedBefore = false;
    const join = () => {
      setConnected(true);
      socket.emit("session:join", { sessionId }, () => {});
      // Events sent while disconnected (e.g. the "idle" stage after a reply) are lost:
      // resynchronise from REST, which is authoritative, and drop any stale stage.
      if (joinedBefore) {
        setStage("idle");
        void qc.invalidateQueries({ queryKey: qk.session(sessionId) });
      }
      joinedBefore = true;
    };
    const onDisconnect = () => setConnected(false);
    const onProcessing = (p: { sessionId: string; stage: ProcessingStage }) => {
      if (p.sessionId === sessionId) setStage(p.stage);
    };
    const onMessage = (p: { sessionId: string; message: Message }) => {
      if (p.sessionId !== sessionId) return;
      qc.setQueryData<SessionDetail | undefined>(qk.session(sessionId), (prev) =>
        mergeSessionDetail(prev, { messages: [p.message] }),
      );
    };
    const onUpdated = (p: { session: Session }) => {
      if (p.session?.id !== sessionId) return;
      qc.setQueryData<SessionDetail | undefined>(qk.session(sessionId), (prev) =>
        mergeSessionDetail(prev, { session: p.session }),
      );
    };
    const onReady = (p: { sessionId: string }) => {
      if (p.sessionId !== sessionId) return;
      setStage("idle");
      void qc.invalidateQueries({ queryKey: qk.report(sessionId) });
      void qc.invalidateQueries({ queryKey: qk.session(sessionId) });
      onReportReady?.();
    };
    const onFailed = (p: { sessionId: string; message: string }) => {
      if (p.sessionId !== sessionId) return;
      setStage("idle");
      void qc.invalidateQueries({ queryKey: qk.session(sessionId) });
      onReportFailed?.(p.message);
    };

    if (socket.connected) join();
    socket.on("connect", join);
    socket.on("disconnect", onDisconnect);
    socket.on("session:processing", onProcessing);
    socket.on("session:message", onMessage);
    socket.on("session:updated", onUpdated);
    socket.on("report:ready", onReady);
    socket.on("report:failed", onFailed);

    return () => {
      socket.emit("session:leave", { sessionId });
      socket.off("connect", join);
      socket.off("disconnect", onDisconnect);
      socket.off("session:processing", onProcessing);
      socket.off("session:message", onMessage);
      socket.off("session:updated", onUpdated);
      socket.off("report:ready", onReady);
      socket.off("report:failed", onFailed);
    };
  }, [sessionId, token, qc, onReportReady, onReportFailed]);

  return { stage, connected };
}
