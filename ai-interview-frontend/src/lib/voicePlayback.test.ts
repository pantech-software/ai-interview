import { describe, expect, it, vi } from "vitest";
import { AutoplayGuard, VoicePlayback, type AudioLike } from "./voicePlayback";

describe("AutoplayGuard (duplicate audio prevention)", () => {
  it("claims each message at most once and skips seeded history", () => {
    const g = new AutoplayGuard();
    g.seed(["old-1", "old-2"]);
    expect(g.claim("old-1")).toBe(false);
    expect(g.claim("new-1")).toBe(true);
    // The same message delivered by both the socket and the REST response is never replayed.
    expect(g.claim("new-1")).toBe(false);
    expect(g.has("new-1")).toBe(true);
  });
});

describe("onAudioCreated hook", () => {
  it("is called once per clip, and a failing hook never breaks playback", async () => {
    const created: AudioLike[] = [];
    const audios: { end: () => void }[] = [];
    const vp = new VoicePlayback({
      fetchAudio: async (id) => new Blob([id]),
      createAudio: (url) => {
        const a = new FakeAudio(url);
        audios.push(a);
        return a;
      },
      createObjectURL: () => "blob:x",
      revokeObjectURL: () => {},
      onAudioCreated: (audio) => {
        created.push(audio);
        throw new Error("analyser unavailable");
      },
    });
    const p = vp.play("m1");
    await vi.waitFor(() => expect(vp.state).toBe("playing"));
    expect(created).toHaveLength(1);
    audios[0]!.end();
    await expect(p).resolves.toEqual({ ok: true });
  });
});

class FakeAudio implements AudioLike {
  src: string;
  paused = true;
  onended: ((ev: Event) => unknown) | null = null;
  onerror: ((ev: unknown) => unknown) | null = null;
  constructor(url: string, private readonly failPlay = false) {
    this.src = url;
  }
  play() {
    if (this.failPlay) return Promise.reject(new Error("NotAllowedError"));
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  end() {
    this.paused = true;
    this.onended?.(new Event("ended"));
  }
}

function setup(opts: { failFetch?: boolean; failPlay?: boolean; fetchDelay?: number } = {}) {
  const audios: FakeAudio[] = [];
  const revoked: string[] = [];
  let n = 0;
  const fetchAudio = vi.fn(async (id: string, signal: AbortSignal) => {
    if (opts.fetchDelay) await new Promise((r) => setTimeout(r, opts.fetchDelay));
    if (signal.aborted) throw new DOMException("aborted", "AbortError");
    if (opts.failFetch) throw new Error("503 TTS unavailable");
    return new Blob([id], { type: "audio/mpeg" });
  });
  const vp = new VoicePlayback({
    fetchAudio,
    createAudio: (url) => {
      const a = new FakeAudio(url, opts.failPlay);
      audios.push(a);
      return a;
    },
    createObjectURL: () => `blob:${++n}`,
    revokeObjectURL: (u) => revoked.push(u),
  });
  return { vp, audios, revoked, fetchAudio };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("VoicePlayback", () => {
  it("plays a message and resolves ok when the audio ends", async () => {
    const { vp, audios, revoked, fetchAudio } = setup();
    const p = vp.play("m1");
    expect(vp.state).toBe("loading");
    await flush();
    expect(fetchAudio).toHaveBeenCalledWith("m1", expect.any(AbortSignal));
    expect(vp.state).toBe("playing");
    expect(audios[0].paused).toBe(false);
    audios[0].end();
    await expect(p).resolves.toEqual({ ok: true });
    expect(vp.state).toBe("idle");
    expect(revoked).toEqual(["blob:1"]);
  });

  it("interrupt (stop) pauses audio immediately and returns to idle", async () => {
    const { vp, audios } = setup();
    const p = vp.play("m1");
    await flush();
    expect(audios[0].paused).toBe(false);
    vp.stop();
    expect(audios[0].paused).toBe(true);
    expect(vp.state).toBe("idle");
    await expect(p).resolves.toEqual({ ok: false, reason: "cancelled" });
  });

  it("a newer play() cancels the previous one", async () => {
    const { vp, audios } = setup();
    const p1 = vp.play("m1");
    await flush();
    const p2 = vp.play("m2");
    await expect(p1).resolves.toEqual({ ok: false, reason: "cancelled" });
    expect(audios[0].paused).toBe(true);
    await flush();
    expect(vp.messageId).toBe("m2");
    expect(audios[1].paused).toBe(false);
    audios[1].end();
    await expect(p2).resolves.toEqual({ ok: true });
  });

  it("cancels a pending fetch when stopped before audio arrives", async () => {
    const { vp, audios } = setup({ fetchDelay: 20 });
    const p = vp.play("m1");
    vp.stop();
    await expect(p).resolves.toEqual({ ok: false, reason: "cancelled" });
    expect(audios).toHaveLength(0);
    expect(vp.state).toBe("idle");
  });

  it("falls back without throwing when TTS fetch fails", async () => {
    const { vp } = setup({ failFetch: true });
    await expect(vp.play("m1")).resolves.toMatchObject({ ok: false, reason: "fetch_failed" });
    expect(vp.state).toBe("error");
  });

  it("falls back without throwing when the browser blocks playback", async () => {
    const { vp } = setup({ failPlay: true });
    await expect(vp.play("m1")).resolves.toEqual({ ok: false, reason: "play_failed" });
    expect(vp.state).toBe("error");
  });

  it("notifies subscribers of state changes", async () => {
    const { vp, audios } = setup();
    const states: string[] = [];
    vp.subscribe((s) => states.push(s));
    const p = vp.play("m1");
    await flush();
    audios[0].end();
    await p;
    expect(states).toEqual(["loading", "playing", "idle"]);
  });
});

describe("autoplay restrictions", () => {
  it("reports autoplay_blocked (not a generic failure) when the browser refuses to start audio", async () => {
    const vp = new VoicePlayback({
      fetchAudio: async () => new Blob(["x"]),
      createAudio: (url) => {
        const a = new FakeAudio(url);
        a.play = () => Promise.reject(Object.assign(new Error("no gesture"), { name: "NotAllowedError" }));
        return a;
      },
      createObjectURL: () => "blob:x",
      revokeObjectURL: () => {},
    });
    await expect(vp.play("m1")).resolves.toEqual({ ok: false, reason: "autoplay_blocked" });
  });

  it("passes the TTS error through so the UI can explain it", async () => {
    const err = new Error("ElevenLabs rejected the API key");
    const vp = new VoicePlayback({ fetchAudio: async () => Promise.reject(err), createObjectURL: () => "u", revokeObjectURL: () => {} });
    await expect(vp.play("m1")).resolves.toEqual({ ok: false, reason: "fetch_failed", error: err });
  });
});

describe("fetch timeout and empty audio", () => {
  it("gives up on a hung audio request so the microphone can open", async () => {
    let aborted = false;
    const vp = new VoicePlayback({
      fetchTimeoutMs: 20,
      fetchAudio: (_id, signal) =>
        new Promise<Blob>((_, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
      createObjectURL: () => "u",
      revokeObjectURL: () => {},
    });
    const result = await vp.play("m1");
    expect(aborted).toBe(true);
    expect(result).toMatchObject({ ok: false, reason: "fetch_failed" });
    expect((result.error as Error).message).toMatch(/took too long/);
    expect(vp.state).toBe("error");
  });

  it("treats an empty audio body as a failure instead of playing silence", async () => {
    const vp = new VoicePlayback({ fetchAudio: async () => new Blob([]), createObjectURL: () => "u", revokeObjectURL: () => {} });
    const result = await vp.play("m1");
    expect(result).toMatchObject({ ok: false, reason: "fetch_failed" });
    expect((result.error as Error).message).toMatch(/empty/);
  });
});
