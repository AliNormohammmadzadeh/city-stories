import { bearingDegrees, distanceMeters, type LatLng } from './math';

/**
 * Works out walking direction from successive GPS fixes. Phones often report
 * no heading at walking speed, so we compute it ourselves and only update once
 * the walker has moved far enough that GPS noise does not dominate.
 */
export class CourseEstimator {
  private anchor: LatLng | null = null;
  private lastTime = 0;
  course: number | null = null;
  speed: number | null = null;

  constructor(private minMoveMeters = 6) {}

  update(p: LatLng, accuracy: number, time: number): void {
    if (!this.anchor) {
      this.anchor = p;
      this.lastTime = time;
      return;
    }
    const d = distanceMeters(this.anchor, p);
    // Require movement bigger than both the threshold and the GPS error.
    if (d < Math.max(this.minMoveMeters, accuracy * 0.5)) return;
    const dt = (time - this.lastTime) / 1000;
    this.course = bearingDegrees(this.anchor, p);
    this.speed = dt > 0 ? d / dt : this.speed;
    this.anchor = p;
    this.lastTime = time;
  }
}
