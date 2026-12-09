import { angleDiff, normalize } from '../geo/math';

/**
 * 2D constant-velocity Kalman filter for walking.
 * State [x, y, vx, vy] in metres and m/s (x = east, y = north).
 * Predicts every tick (50 ms); corrected by GPS position, GPS velocity,
 * step-based velocity (pedestrian dead reckoning) and "standing still" updates.
 */
export class PositionFilter {
  x = new Float64Array(4);
  /** Covariance, row-major 4×4. */
  P = new Float64Array(16);
  initialized = false;

  /** Random acceleration of a walker, m/s². Higher = trusts motion model less. */
  constructor(private accelNoise = 0.6) {}

  init(px: number, py: number, posVar: number): void {
    this.x.set([px, py, 0, 0]);
    this.P.fill(0);
    this.P[0] = this.P[5] = posVar;
    this.P[10] = this.P[15] = 1.5 ** 2;
    this.initialized = true;
  }

  predict(dt: number): void {
    if (!this.initialized || dt <= 0) return;
    const x = this.x;
    x[0] += x[2] * dt;
    x[1] += x[3] * dt;
    // P = F P Fᵀ + Q, with F = [[1,0,dt,0],[0,1,0,dt],[0,0,1,0],[0,0,0,1]]
    const P = this.P;
    const p = (r: number, c: number) => P[r * 4 + c];
    const n = new Float64Array(16);
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        // (F P)[r][c]
        const fp = (rr: number, cc: number) => p(rr, cc) + (rr < 2 ? dt * p(rr + 2, cc) : 0);
        // (F P Fᵀ)[r][c] = fp[r][c] + (c<2 ? dt*fp[r][c+2] : 0)
        n[r * 4 + c] = fp(r, c) + (c < 2 ? dt * fp(r, c + 2) : 0);
      }
    }
    const q = this.accelNoise ** 2;
    const dt2 = dt * dt;
    const dt3 = (dt2 * dt) / 2;
    const dt4 = (dt2 * dt2) / 4;
    n[0] += dt4 * q;
    n[5] += dt4 * q;
    n[2] += dt3 * q;
    n[8] += dt3 * q;
    n[7] += dt3 * q;
    n[13] += dt3 * q;
    n[10] += dt2 * q;
    n[15] += dt2 * q;
    this.P = n;
  }

  /** Measure position (indices 0,1) or velocity (2,3) with variance r each. Returns the Mahalanobis distance² (for outlier checks). */
  update2(i: 0 | 2, zx: number, zy: number, r: number, gate = Infinity): number {
    const P = this.P;
    const a = i;
    const b = i + 1;
    // Innovation covariance S = H P Hᵀ + R (2×2)
    const s00 = P[a * 4 + a] + r;
    const s01 = P[a * 4 + b];
    const s11 = P[b * 4 + b] + r;
    const det = s00 * s11 - s01 * s01;
    if (det <= 1e-12) return 0;
    const i00 = s11 / det;
    const i01 = -s01 / det;
    const i11 = s00 / det;
    const yx = zx - this.x[a];
    const yy = zy - this.x[b];
    const d2 = yx * (i00 * yx + i01 * yy) + yy * (i01 * yx + i11 * yy);
    if (d2 > gate) return d2;
    // K = P Hᵀ S⁻¹ (4×2)
    const K = new Float64Array(8);
    for (let r = 0; r < 4; r++) {
      const pa = P[r * 4 + a];
      const pb = P[r * 4 + b];
      K[r * 2] = pa * i00 + pb * i01;
      K[r * 2 + 1] = pa * i01 + pb * i11;
    }
    for (let r = 0; r < 4; r++) this.x[r] += K[r * 2] * yx + K[r * 2 + 1] * yy;
    // P = (I - K H) P
    const n = new Float64Array(16);
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        n[r * 4 + c] = P[r * 4 + c] - K[r * 2] * P[a * 4 + c] - K[r * 2 + 1] * P[b * 4 + c];
      }
    }
    this.P = n;
    return d2;
  }

  get positionStd(): number {
    return Math.sqrt(Math.max(0, (this.P[0] + this.P[5]) / 2));
  }
  get speed(): number {
    return Math.hypot(this.x[2], this.x[3]);
  }
  /** Direction of travel, degrees from north. */
  get course(): number {
    return normalize((Math.atan2(this.x[2], this.x[3]) * 180) / Math.PI);
  }
}

/**
 * Heading filter: state [heading°, gyro bias °/s].
 * The gyroscope turn rate drives it between readings (smooth, instant reaction
 * to turns); the compass pulls it back to true north and lets the filter learn
 * the gyro's bias. Compass readings that disagree a lot with the gyro (steel,
 * cars, tram lines) are trusted less.
 */
export class HeadingFilter {
  heading = 0;
  bias = 0;
  private P = [400, 0, 0, 1]; // [pθθ, pθb, pbθ, pbb]
  initialized = false;
  /** Count of recent compass readings rejected as magnetic disturbance. */
  disturbed = 0;

  constructor(
    private gyroNoise = 1.0, // °/s
    private biasDrift = 0.02, // °/s per √s
  ) {}

  init(h: number, varDeg2 = 100): void {
    this.heading = normalize(h);
    this.bias = 0;
    this.P = [varDeg2, 0, 0, 1];
    this.initialized = true;
  }

  /** yawRate in °/s, clockwise positive (same sense as compass). */
  predict(yawRate: number, dt: number): void {
    if (!this.initialized || dt <= 0) return;
    this.heading = normalize(this.heading + (yawRate - this.bias) * dt);
    const [a, b, , d] = this.P;
    // F = [[1, -dt],[0, 1]]
    const na = a - 2 * dt * b + dt * dt * d + (this.gyroNoise * dt) ** 2;
    const nb = b - dt * d;
    const nd = d + this.biasDrift ** 2 * dt;
    this.P = [na, nb, nb, nd];
  }

  /** Compass reading (true north), with its accuracy in degrees (1σ). */
  updateCompass(h: number, accuracyDeg: number): void {
    if (!this.initialized) return this.init(h, accuracyDeg ** 2);
    const y = angleDiff(this.heading, h);
    let r = Math.max(4, accuracyDeg) ** 2;
    const s = this.P[0] + r;
    // Big disagreement with what the gyro says: probably magnetic disturbance. Trust much less.
    if ((y * y) / s > 9) {
      this.disturbed = Math.min(50, this.disturbed + 1);
      r *= 25;
    } else {
      this.disturbed = Math.max(0, this.disturbed - 1);
    }
    const [a, b, , d] = this.P;
    const S = a + r;
    const k0 = a / S;
    const k1 = b / S;
    this.heading = normalize(this.heading + k0 * y);
    this.bias += k1 * y;
    this.P = [(1 - k0) * a, (1 - k0) * b, (1 - k0) * b, d - k1 * b];
  }

  get std(): number {
    return Math.sqrt(Math.max(0, this.P[0]));
  }
}
