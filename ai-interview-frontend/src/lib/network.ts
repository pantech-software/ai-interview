/**
 * Network status for the live interview: combines the browser's online flag with the
 * Socket.IO connection state. REST stays authoritative, so a missing socket only degrades
 * live updates; being offline blocks answering.
 */
export type NetworkLevel = "online" | "degraded" | "offline";

export interface NetworkStatus {
  level: NetworkLevel;
  label: string;
  detail: string;
}

export function deriveNetworkStatus(input: {
  browserOnline: boolean;
  socketConnected: boolean;
  /** False until the socket has had a chance to connect (avoids a flash of "degraded"). */
  socketSettled: boolean;
}): NetworkStatus {
  if (!input.browserOnline) {
    return {
      level: "offline",
      label: "Offline",
      detail: "You are offline. Your draft is kept; reconnect to send your answer.",
    };
  }
  if (!input.socketConnected && input.socketSettled) {
    return {
      level: "degraded",
      label: "Reconnecting",
      detail: "Live updates are reconnecting. Answers still work.",
    };
  }
  return { level: "online", label: "Connected", detail: "Connected to the interview server." };
}
