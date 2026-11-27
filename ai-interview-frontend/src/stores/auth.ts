import { create } from "zustand";
import type { AuthResponse, User } from "@/lib/types";

export type AuthStatus = "unknown" | "authenticated" | "anonymous";

interface AuthState {
  accessToken: string | null;
  user: User | null;
  status: AuthStatus;
  setAuth: (auth: AuthResponse) => void;
  setUser: (user: User) => void;
  clear: () => void;
}

/** Access token lives in memory only; the refresh token is an httpOnly cookie. */
export const useAuthStore = create<AuthState>((set) => ({
  accessToken: null,
  user: null,
  status: "unknown",
  setAuth: ({ user, accessToken }) =>
    set({ user, accessToken, status: "authenticated" }),
  setUser: (user) => set({ user }),
  clear: () => set({ user: null, accessToken: null, status: "anonymous" }),
}));
