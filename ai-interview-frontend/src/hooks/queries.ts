"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/auth";
import type { SessionStatus } from "@/lib/types";

export const qk = {
  me: ["me"] as const,
  stats: ["stats"] as const,
  options: ["interview-options"] as const,
  voiceStatus: ["voice-status"] as const,
  imageStatus: ["image-status"] as const,
  usage: ["usage"] as const,
  quota: ["interview-quota"] as const,
  avatar: (userId: string) => ["avatar", userId] as const,
  sessions: (page: number, limit: number, status?: SessionStatus) =>
    ["sessions", { page, limit, status }] as const,
  session: (id: string) => ["session", id] as const,
  report: (id: string) => ["report", id] as const,
};

function useAuthed() {
  return useAuthStore((s) => s.status === "authenticated");
}

export function useStats() {
  const enabled = useAuthed();
  return useQuery({ queryKey: qk.stats, queryFn: () => api.stats().then((r) => r.stats), enabled });
}

export function useInterviewOptions() {
  const enabled = useAuthed();
  return useQuery({
    queryKey: qk.options,
    queryFn: () => api.interviewOptions().then((r) => r.options),
    staleTime: 10 * 60_000,
    enabled,
  });
}

export function useVoiceStatus() {
  const enabled = useAuthed();
  return useQuery({ queryKey: qk.voiceStatus, queryFn: api.voiceStatus, staleTime: 5 * 60_000, enabled });
}

/** Today's interview allowance. Refetched on focus so the count stays accurate across tabs. */
export function useInterviewQuota() {
  const enabled = useAuthed();
  return useQuery({
    queryKey: qk.quota,
    queryFn: () => api.quota().then((r) => r.quota),
    enabled,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });
}

export function useImageStatus() {
  const enabled = useAuthed();
  return useQuery({ queryKey: qk.imageStatus, queryFn: api.imageStatus, staleTime: 5 * 60_000, enabled });
}

export function useUsage() {
  const enabled = useAuthed();
  return useQuery({ queryKey: qk.usage, queryFn: () => api.usage().then((r) => r.usage), enabled });
}

export function useSessions(page: number, limit: number, status?: SessionStatus) {
  const enabled = useAuthed();
  return useQuery({
    queryKey: qk.sessions(page, limit, status),
    queryFn: () => api.listSessions({ page, limit, status }),
    enabled,
    placeholderData: (prev) => prev,
  });
}

export function useSessionDetail(id: string) {
  const enabled = useAuthed();
  return useQuery({
    queryKey: qk.session(id),
    queryFn: () => api.getSession(id),
    enabled: enabled && !!id,
  });
}

/**
 * Object URL for the user's generated interviewer avatar, or null when there is none.
 * The blob is fetched with the bearer token (an <img src> cannot send it).
 */
export function useAvatarUrl(): string | null {
  const user = useAuthStore((s) => s.user);
  const q = useQuery({
    queryKey: qk.avatar(user?.id ?? ""),
    queryFn: ({ signal }) => api.avatar(signal),
    enabled: !!user?.hasAvatar,
    staleTime: Infinity,
    retry: false,
  });
  const [url, setUrl] = useState<string | null>(null);
  const data = user?.hasAvatar ? q.data : undefined;
  useEffect(() => {
    if (!data) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setUrl(null);
      return;
    }
    const u = URL.createObjectURL(data);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [data]);
  return url;
}
