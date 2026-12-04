import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ProctorState, ProctoringController } from "@/lib/proctoring/controller";
import { ProctoringAlertBanner, ProctoringGate } from "./ProctoringUI";

const baseState: ProctorState = {
  camera: "idle",
  cameraError: null,
  microphone: "unknown",
  models: "idle",
  modelsError: null,
  monitoring: false,
  recording: { active: false, segmentIndex: null, startedAt: null, error: null },
  live: null,
  alerts: [],
  upload: { pending: 0, failingSince: null, lastError: null, dropped: 0 },
  stream: null,
};

describe("ProctoringAlertBanner", () => {
  it("shows a RED alert with category, time, confidence and occurrences", () => {
    render(
      <ProctoringAlertBanner
        alerts={[
          { type: "looking_away", severity: "warning", label: "x", count: 1, lastAt: Date.now() - 1000, confidence: null, active: false },
          { type: "phone_detected", severity: "red", label: "x", count: 3, lastAt: Date.now() - 500, confidence: 0.87, active: true },
        ]}
      />,
    );
    const banner = screen.getByTestId("proctoring-alert-banner");
    expect(banner).toHaveAttribute("data-severity", "red");
    expect(banner).toHaveTextContent(/red alert/i);
    expect(banner).toHaveTextContent("Mobile phone detected");
    expect(banner).toHaveTextContent("confidence 87%");
    expect(banner).toHaveTextContent("occurrences 3");
    expect(banner).toHaveTextContent("+1 more");
  });

  it("shows nothing when there are no current alerts", () => {
    const { container } = render(
      <ProctoringAlertBanner alerts={[{ type: "phone_detected", severity: "red", label: "x", count: 1, lastAt: Date.now() - 60_000, confidence: 0.9, active: false }]} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe("ProctoringGate (consent)", () => {
  const ctrl = { prepare: vi.fn(async () => true) } as unknown as ProctoringController;
  const disclosures = ["Your webcam video and microphone audio are recorded.", "Alerts are reviewed by a person."];

  it("requires the camera to be on and explicit consent before starting", async () => {
    const onAccept = vi.fn();
    const { rerender } = render(
      <ProctoringGate ctrl={ctrl} state={baseState} disclosures={disclosures} retentionDays={90} resume={false} busy={false} error={null} onAccept={onAccept} />,
    );
    expect(screen.getByTestId("proctoring-disclosures")).toHaveTextContent("microphone audio are recorded");
    const start = screen.getByRole("button", { name: /i agree, start/i });
    expect(start).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: /turn on camera/i }));
    expect(ctrl.prepare).toHaveBeenCalled();

    const live: ProctorState = { ...baseState, camera: "live", models: "ready", microphone: "granted", live: { faces: 1, topFaceScore: 0.93, objects: [], yaw: 0, pitch: 0, at: 1 } };
    rerender(<ProctoringGate ctrl={ctrl} state={live} disclosures={disclosures} retentionDays={90} resume={false} busy={false} error={null} onAccept={onAccept} />);
    expect(screen.getByText(/face detected \(confidence 93%\)/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /i agree, start/i })).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: /i agree, start/i }));
    expect(onAccept).toHaveBeenCalledTimes(1);
  });

  it("reports what the models see during the camera check", () => {
    const state: ProctorState = { ...baseState, camera: "live", models: "ready", live: { faces: 2, topFaceScore: 0.9, objects: [{ label: "cell phone", score: 0.71 }], yaw: null, pitch: null, at: 1 } };
    render(<ProctoringGate ctrl={ctrl} state={state} disclosures={disclosures} retentionDays={null} resume={false} busy={false} error={null} onAccept={() => undefined} />);
    expect(screen.getByText(/2 faces detected/i)).toBeInTheDocument();
    expect(screen.getByText(/cell phone \(71%\)/i)).toBeInTheDocument();
  });
});
