import { CompassHeading } from './heading';
import { CourseEstimator } from './course';
import { emptyState, type WalkerListener, type WalkerSource, type WalkerState } from './types';

/** Real phone sensors: GPS position + walking direction + compass heading. */
export class LiveWalkerSource implements WalkerSource {
  private watchId: number | null = null;
  private compass: CompassHeading | null = null;
  private state: WalkerState = emptyState();
  private course = new CourseEstimator();

  async start(listener: WalkerListener): Promise<void> {
    if (!('geolocation' in navigator)) throw new Error('This browser has no location support.');

    // Start the compass first: on iOS its permission prompt must run inside the tap.
    this.compass = new CompassHeading((heading) => {
      this.state = { ...this.state, heading, timestamp: Date.now() };
      listener(this.state);
    });
    const hasCompass = await this.compass.start();
    if (!hasCompass) console.warn('Compass unavailable: heading will fall back to walking direction.');

    await new Promise<void>((resolve, reject) => {
      let first = true;
      this.watchId = navigator.geolocation.watchPosition(
        (pos) => {
          const p = { lat: pos.coords.latitude, lng: pos.coords.longitude };
          this.course.update(p, pos.coords.accuracy, pos.timestamp);
          const gpsHeading = pos.coords.heading;
          const gpsSpeed = pos.coords.speed;
          this.state = {
            ...this.state,
            position: p,
            accuracy: pos.coords.accuracy,
            // Prefer the device's own course when it gives one while moving.
            course: gpsHeading !== null && !Number.isNaN(gpsHeading) && (gpsSpeed ?? 0) > 0.5 ? gpsHeading : this.course.course,
            speed: gpsSpeed ?? this.course.speed,
            timestamp: pos.timestamp,
          };
          listener(this.state);
          if (first) {
            first = false;
            resolve();
          }
        },
        (err) => {
          if (first) reject(new Error(`Location error: ${err.message}`));
          else console.warn('Location error', err);
        },
        { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 },
      );
    });
  }

  stop(): void {
    if (this.watchId !== null) navigator.geolocation.clearWatch(this.watchId);
    this.compass?.stop();
  }
}
