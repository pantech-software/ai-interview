"use client";

import { useEffect, useRef } from "react";
import { syntheticBars, type AudioMeter } from "@/lib/audioMeter";
import { cn } from "../ui";

/**
 * Voice waveform. Bar heights come from the AudioMeter (real Web Audio levels of the
 * interviewer's voice or the candidate's microphone) and fall back to a synthetic animation
 * when no analyser is attached. Updated via requestAnimationFrame + direct style writes, so
 * the surrounding React tree does not re-render per frame.
 */
export function Waveform({
  meter,
  active,
  tone = "accent",
  bars = 28,
  className,
  label,
}: {
  meter: AudioMeter | null;
  active: boolean;
  tone?: "accent" | "danger";
  bars?: number;
  className?: string;
  label: string;
}) {
  const refs = useRef<(HTMLSpanElement | null)[]>([]);

  useEffect(() => {
    let raf = 0;
    const reduced =
      typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const draw = (t: number) => {
      const real = active ? meter?.bars(bars) : null;
      const values = real ?? syntheticBars(bars, reduced ? 0 : t, active);
      for (let i = 0; i < bars; i++) {
        const el = refs.current[i];
        if (el) el.style.transform = `scaleY(${Math.max(0.08, values[i] ?? 0)})`;
      }
      if (active && !reduced) raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [meter, active, bars]);

  return (
    <div
      role="img"
      aria-label={label}
      className={cn("flex h-12 items-center justify-center gap-[3px]", className)}
    >
      {Array.from({ length: bars }, (_, i) => (
        <span
          key={i}
          ref={(el) => {
            refs.current[i] = el;
          }}
          className={cn(
            "h-full w-1 origin-center rounded-full transition-transform duration-75",
            tone === "danger" ? "bg-danger" : "bg-accent",
            active ? "opacity-90" : "opacity-30",
          )}
          style={{ transform: "scaleY(0.08)" }}
        />
      ))}
    </div>
  );
}
