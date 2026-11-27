"use client";

import { useEffect, useState } from "react";
import { deriveNetworkStatus, type NetworkStatus } from "@/lib/network";

/** Browser online/offline + socket connectivity, for the live-interview status indicator. */
export function useNetworkStatus(socketConnected: boolean): NetworkStatus {
  const [online, setOnline] = useState(true);
  const [settled, setSettled] = useState(false);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    update();
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    const t = setTimeout(() => setSettled(true), 4000);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
      clearTimeout(t);
    };
  }, []);

  return deriveNetworkStatus({ browserOnline: online, socketConnected, socketSettled: settled });
}
