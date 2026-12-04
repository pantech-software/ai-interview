"use client";

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { ProctoringController, type ProctorState } from "@/lib/proctoring/controller";

/**
 * One controller per proctored session page. Creating it has no side effects; it starts when
 * retained by the mounted page and is disposed (camera released, recording stopped) on unmount.
 */
export function useProctoringController(sessionId: string, enabled: boolean): ProctoringController | null {
  const ctrl = useMemo(() => (enabled && sessionId ? new ProctoringController(sessionId) : null), [sessionId, enabled]);
  useEffect(() => {
    if (!ctrl) return;
    ctrl.retain();
    return () => ctrl.release();
  }, [ctrl]);
  return ctrl;
}

const noopSubscribe = () => () => undefined;

export function useProctorState(ctrl: ProctoringController | null): ProctorState | null {
  return useSyncExternalStore(
    ctrl ? ctrl.subscribe : noopSubscribe,
    () => (ctrl ? ctrl.getState() : null),
    () => null,
  );
}
