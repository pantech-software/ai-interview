/**
 * Browser-side computer vision with MediaPipe Tasks (all processing stays on the device):
 *   - FaceDetector ×2 (BlazeFace short-range + full-range), merged by box overlap: face count +
 *     per-face confidence. Measured on real photos, each model alone misses visible faces the other
 *     finds (framing, distance, lighting, skin tone); the union is markedly more reliable.
 *   - FaceLandmarker (1 face): facial transformation matrix → head yaw/pitch. Geometry only; no
 *     identity, recognition, emotion or blendshape analysis (blendshapes are not even requested).
 *   - ObjectDetector (EfficientDet-Lite, COCO): restricted to "cell phone", "laptop", "tv", "person".
 *
 * Runtime + models are self-hosted under /mediapipe (scripts/setup-proctoring-assets.mjs).
 */
import type { Detection, FaceDetector, FaceLandmarker, ObjectDetector } from "@mediapipe/tasks-vision";
import { headPoseFromMatrix } from "./headPose";
import { OBJECT_LABELS, THRESHOLDS, type Box, type FaceObs, type ObjectLabel, type Observation } from "./rules";

const ASSET_BASE = (process.env.NEXT_PUBLIC_PROCTORING_ASSET_BASE ?? "/mediapipe").replace(/\/$/, "");
/**
 * EfficientDet-Lite2 is the default: on real photos it detected phones Lite0 missed (phones are
 * small objects and the RED-alert case). Set NEXT_PUBLIC_PROCTORING_OBJECT_MODEL=efficientdet_lite0
 * for low-end devices (faster, less accurate).
 */
const OBJECT_MODEL = process.env.NEXT_PUBLIC_PROCTORING_OBJECT_MODEL === "efficientdet_lite0" ? "efficientdet_lite0" : "efficientdet_lite2";

export const MODEL_INFO = {
  face: "MediaPipe BlazeFace short-range + full-range (merged) + FaceLandmarker (head pose)",
  object: `MediaPipe ObjectDetector ${OBJECT_MODEL} (COCO: cell phone, laptop, tv, person)`,
};

export interface Detectors {
  face: FaceDetector;
  faceFull: FaceDetector | null;
  landmarks: FaceLandmarker | null;
  objects: ObjectDetector | null;
  delegate: "GPU" | "CPU";
  close(): void;
}

let loading: Promise<Detectors> | null = null;

async function create(delegate: "GPU" | "CPU"): Promise<Detectors> {
  const vision = await import("@mediapipe/tasks-vision");
  const fileset = await vision.FilesetResolver.forVisionTasks(`${ASSET_BASE}/wasm`);
  const face = await vision.FaceDetector.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: `${ASSET_BASE}/models/blaze_face_short_range.tflite`, delegate },
    runningMode: "VIDEO",
    // Low floor so weak second faces are still reported; the rule engine applies the real thresholds.
    minDetectionConfidence: 0.4,
  });
  // Optional models: monitoring of the others continues if one fails to load.
  const faceFull = await vision.FaceDetector.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: `${ASSET_BASE}/models/blaze_face_full_range.tflite`, delegate },
    runningMode: "VIDEO",
    minDetectionConfidence: 0.4,
  }).catch(() => null);
  const landmarks = await vision.FaceLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: `${ASSET_BASE}/models/face_landmarker.task`, delegate },
    runningMode: "VIDEO",
    numFaces: 1,
    // Default 0.5 missed clearly visible faces in testing; pose is only used when one face is present.
    minFaceDetectionConfidence: 0.45,
    minFacePresenceConfidence: 0.45,
    minTrackingConfidence: 0.45,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: true,
  }).catch(() => null);
  const objects = await vision.ObjectDetector.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: `${ASSET_BASE}/models/${OBJECT_MODEL}.tflite`, delegate },
    runningMode: "VIDEO",
    scoreThreshold: 0.35,
    maxResults: 10,
    categoryAllowlist: [...OBJECT_LABELS],
  }).catch(() => null);
  return {
    face,
    faceFull,
    landmarks,
    objects,
    delegate,
    close() {
      face.close();
      faceFull?.close();
      landmarks?.close();
      objects?.close();
    },
  };
}

/** Loads (once) the detectors, GPU first with a CPU fallback. */
export function loadDetectors(): Promise<Detectors> {
  if (!loading) {
    loading = create("GPU")
      .catch(() => create("CPU"))
      .catch((err) => {
        loading = null;
        throw err;
      });
  }
  return loading;
}

function toBox(d: Detection, vw: number, vh: number): Box | undefined {
  const b = d.boundingBox;
  if (!b || !vw || !vh) return undefined;
  return { x: b.originX / vw, y: b.originY / vh, w: b.width / vw, h: b.height / vh };
}

function iou(a: Box, b: Box) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/** Union of two face models' detections; overlapping boxes (same face) keep the higher score. */
export function mergeFaces(a: FaceObs[], b: FaceObs[]): FaceObs[] {
  const out = [...a];
  for (const f of b) {
    const i = out.findIndex((g) => f.box && g.box && iou(f.box, g.box) > 0.3);
    if (i < 0) out.push(f);
    else if (f.score > out[i]!.score) out[i] = { ...f };
  }
  return out.sort((x, y) => y.score - x.score);
}

/**
 * Runs the models on the current video frame. `withObjects` lets the caller run the heavier
 * object model at a lower rate. Timestamps must increase per task, so callers pass performance.now().
 */
export function analyseFrame(det: Detectors, video: HTMLVideoElement, t: number, withObjects: boolean): Observation {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const toFaces = (r: { detections: Detection[] }) => r.detections.map((d) => ({ score: d.categories[0]?.score ?? 0, box: toBox(d, vw, vh) }));
  const faces = mergeFaces(toFaces(det.face.detectForVideo(video, t)), det.faceFull ? toFaces(det.faceFull.detectForVideo(video, t)) : []);

  let pose: Observation["pose"] = null;
  if (det.landmarks && faces.filter((f) => f.score >= THRESHOLDS.faceScore).length === 1) {
    const lm = det.landmarks.detectForVideo(video, t);
    const m = lm.facialTransformationMatrixes?.[0];
    const p = m ? headPoseFromMatrix(m.data) : null;
    if (p) pose = { yaw: p.yaw, pitch: p.pitch };
  }

  let objects: Observation["objects"] = null;
  if (withObjects && det.objects) {
    const res = det.objects.detectForVideo(video, t);
    objects = res.detections
      .map((d) => {
        const c = d.categories[0];
        return c && (OBJECT_LABELS as readonly string[]).includes(c.categoryName)
          ? { label: c.categoryName as ObjectLabel, score: c.score, box: toBox(d, vw, vh) }
          : null;
      })
      .filter((x): x is NonNullable<typeof x> => !!x);
  }
  return { t, faces, objects, pose };
}
