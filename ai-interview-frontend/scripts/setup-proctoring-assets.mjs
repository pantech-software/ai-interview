/**
 * Self-hosts the proctoring computer-vision runtime so candidates' browsers never load code or
 * models from a third-party CDN during an interview:
 *   public/mediapipe/wasm/    ← @mediapipe/tasks-vision WASM runtime (copied from node_modules)
 *   public/mediapipe/models/  ← official MediaPipe model files (downloaded once, size-checked)
 *
 * Idempotent; runs before `npm run dev` and `npm run build`. Set SKIP_PROCTORING_ASSETS=1 to skip
 * (e.g. when the files are provisioned another way or served from NEXT_PUBLIC_PROCTORING_ASSET_BASE).
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.SKIP_PROCTORING_ASSETS === "1") {
  console.log("[proctoring-assets] skipped (SKIP_PROCTORING_ASSETS=1)");
  process.exit(0);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const wasmSrc = join(root, "node_modules", "@mediapipe", "tasks-vision", "wasm");
const outBase = join(root, "public", "mediapipe");
const wasmOut = join(outBase, "wasm");
const modelOut = join(outBase, "models");

const MODELS = [
  {
    file: "blaze_face_short_range.tflite",
    url: "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite",
    minBytes: 50_000,
  },
  {
    file: "blaze_face_full_range.tflite",
    url: "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_full_range/float16/1/blaze_face_full_range.tflite",
    minBytes: 200_000,
  },
  {
    file: "face_landmarker.task",
    url: "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
  },
  {
    file: "efficientdet_lite0.tflite",
    url: "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite",
  },
  {
    file: "efficientdet_lite2.tflite",
    url: "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite2/float16/1/efficientdet_lite2.tflite",
  },
];

mkdirSync(wasmOut, { recursive: true });
mkdirSync(modelOut, { recursive: true });

if (!existsSync(wasmSrc)) {
  console.error("[proctoring-assets] @mediapipe/tasks-vision is not installed. Run npm install.");
  process.exit(1);
}
for (const f of readdirSync(wasmSrc)) {
  const src = join(wasmSrc, f);
  const dst = join(wasmOut, f);
  if (!existsSync(dst) || statSync(dst).size !== statSync(src).size) copyFileSync(src, dst);
}

let failed = false;
for (const m of MODELS) {
  const dst = join(modelOut, m.file);
  if (existsSync(dst) && statSync(dst).size > 0) continue;
  try {
    console.log(`[proctoring-assets] downloading ${m.file} …`);
    const res = await fetch(m.url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const expected = Number(res.headers.get("content-length") ?? buf.length);
    if (buf.length !== expected || buf.length < (m.minBytes ?? 100_000)) throw new Error(`size mismatch (${buf.length} / ${expected})`);
    writeFileSync(`${dst}.tmp`, buf);
    renameSync(`${dst}.tmp`, dst);
  } catch (err) {
    failed = true;
    console.error(`[proctoring-assets] could not download ${m.file}: ${err.message}. Proctored interviews will report the monitoring models as unavailable until it is present.`);
  }
}
console.log(`[proctoring-assets] ready in public/mediapipe${failed ? " (with missing models)" : ""}`);
