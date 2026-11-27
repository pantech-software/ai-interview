"use client";

import { useEffect, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError } from "@/lib/apiClient";
import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/auth";

let browserQueryClient: QueryClient | undefined;

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        retry: (count, err) =>
          err instanceof ApiError && err.status >= 400 && err.status < 500 ? false : count < 2,
        refetchOnWindowFocus: false,
      },
    },
  });
}

function getQueryClient() {
  if (typeof window === "undefined") return makeClient();
  browserQueryClient ??= makeClient();
  return browserQueryClient;
}

/** Attempts a silent refresh using the httpOnly refresh cookie on first load. */
function AuthBootstrap() {
  useEffect(() => {
    if (useAuthStore.getState().status !== "unknown") return;
    void api.refresh().then((res) => {
      if (!res) useAuthStore.getState().clear();
    });
  }, []);
  return null;
}

export function Providers({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={getQueryClient()}>
      <AuthBootstrap />
      {children}
    </QueryClientProvider>
  );
}
