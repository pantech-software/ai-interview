import { describe, expect, it, vi } from "vitest";
import { clearStartKey, getStartKey, type KeyStorage } from "./startKey";

function memStorage(): KeyStorage {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

describe("start idempotency key", () => {
  it("is stable per session across calls (remounts / StrictMode)", () => {
    const storage = memStorage();
    const make = vi.fn().mockReturnValueOnce("key-1").mockReturnValueOnce("key-2");
    expect(getStartKey("s1", make, storage)).toBe("key-1");
    expect(getStartKey("s1", make, storage)).toBe("key-1");
    expect(make).toHaveBeenCalledTimes(1);
  });

  it("differs between sessions and is regenerated after clearing", () => {
    const storage = memStorage();
    let n = 0;
    const make = () => `k${++n}`;
    expect(getStartKey("a", make, storage)).toBe("k1");
    expect(getStartKey("b", make, storage)).toBe("k2");
    clearStartKey("a", storage);
    expect(getStartKey("a", make, storage)).toBe("k3");
  });

  it("falls back to memory when storage throws", () => {
    const broken: KeyStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {},
    };
    let n = 0;
    const make = () => `m${++n}`;
    expect(getStartKey("x", make, broken)).toBe("m1");
    expect(getStartKey("x", make, broken)).toBe("m1");
  });
});
