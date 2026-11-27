import { describe, expect, it } from "vitest";
import { deriveNetworkStatus } from "./network";

describe("deriveNetworkStatus", () => {
  it("reports offline whenever the browser is offline", () => {
    expect(deriveNetworkStatus({ browserOnline: false, socketConnected: true, socketSettled: true }).level).toBe("offline");
  });
  it("reports degraded when the socket is down after settling", () => {
    expect(deriveNetworkStatus({ browserOnline: true, socketConnected: false, socketSettled: true }).level).toBe("degraded");
  });
  it("does not flash degraded before the socket had a chance to connect", () => {
    expect(deriveNetworkStatus({ browserOnline: true, socketConnected: false, socketSettled: false }).level).toBe("online");
  });
  it("reports online when everything is connected", () => {
    const s = deriveNetworkStatus({ browserOnline: true, socketConnected: true, socketSettled: true });
    expect(s).toMatchObject({ level: "online", label: "Connected" });
  });
});
