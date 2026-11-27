import { io, type Socket } from "socket.io-client";
import { SOCKET_URL } from "./config";
import { useAuthStore } from "@/stores/auth";

let socket: Socket | null = null;
let socketToken: string | null = null;

/** Returns a shared Socket.IO connection authenticated with the current access token. */
export function getSocket(): Socket | null {
  if (typeof window === "undefined") return null;
  const token = useAuthStore.getState().accessToken;
  if (!token) return null;
  if (socket && socketToken === token) return socket;
  if (socket) {
    // Token rotated: update auth for the next (re)connect.
    socket.auth = { token };
    socketToken = token;
    if (!socket.connected) socket.connect();
    return socket;
  }
  socketToken = token;
  socket = io(SOCKET_URL, {
    auth: { token },
    transports: ["websocket", "polling"],
    autoConnect: true,
    reconnection: true,
  });
  return socket;
}

export function disconnectSocket() {
  socket?.disconnect();
  socket = null;
  socketToken = null;
}
