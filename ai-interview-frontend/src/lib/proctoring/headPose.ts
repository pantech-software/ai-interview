/**
 * Head orientation from MediaPipe FaceLandmarker's facial transformation matrix (4x4, column-major).
 * The matrix maps the canonical face model (X right, Y up, Z toward the camera) to the observed
 * pose. With R = Rz(roll) · Ry(yaw) · Rx(pitch):
 *   yaw   = asin(-R[2][0])      (turning left/right)
 *   pitch = atan2(R[2][1], R[2][2])  (looking up/down)
 *   roll  = atan2(R[1][0], R[0][0])  (tilting)
 * This measures geometry only. It says nothing about attention, intent or honesty.
 */
export interface HeadPose {
  yaw: number;
  pitch: number;
  roll: number;
}

const DEG = 180 / Math.PI;

export function headPoseFromMatrix(data: ArrayLike<number>): HeadPose | null {
  if (!data || data.length < 16) return null;
  const R = (row: number, col: number) => data[col * 4 + row]!;
  const s = Math.max(-1, Math.min(1, -R(2, 0)));
  const yaw = Math.asin(s) * DEG;
  const pitch = Math.atan2(R(2, 1), R(2, 2)) * DEG;
  const roll = Math.atan2(R(1, 0), R(0, 0)) * DEG;
  if (![yaw, pitch, roll].every(Number.isFinite)) return null;
  return { yaw, pitch, roll };
}

/** Builds a column-major 4x4 rotation matrix (for tests). */
export function rotationMatrix({ yaw = 0, pitch = 0, roll = 0 }: Partial<HeadPose>): number[] {
  const [y, p, r] = [yaw / DEG, pitch / DEG, roll / DEG];
  const Rx = [
    [1, 0, 0],
    [0, Math.cos(p), -Math.sin(p)],
    [0, Math.sin(p), Math.cos(p)],
  ];
  const Ry = [
    [Math.cos(y), 0, Math.sin(y)],
    [0, 1, 0],
    [-Math.sin(y), 0, Math.cos(y)],
  ];
  const Rz = [
    [Math.cos(r), -Math.sin(r), 0],
    [Math.sin(r), Math.cos(r), 0],
    [0, 0, 1],
  ];
  const mul = (a: number[][], b: number[][]) =>
    a.map((row, i) => row.map((_, j) => a[i]!.reduce((s, _v, k) => s + a[i]![k]! * b[k]![j]!, 0)));
  const R = mul(mul(Rz, Ry), Rx);
  const out = new Array(16).fill(0);
  for (let row = 0; row < 3; row++) for (let col = 0; col < 3; col++) out[col * 4 + row] = R[row]![col]!;
  out[15] = 1;
  return out;
}
