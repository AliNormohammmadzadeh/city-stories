import { CompassHeading } from '../geo/heading';
import type { MotionSample, SensorCapabilities, SensorSink, SensorSource } from './types';

type PermissionCtor = { requestPermission?: () => Promise<string> };

/**
 * Browser sensors: Geolocation (high accuracy), compass via DeviceOrientation,
 * gyro + accelerometer via DeviceMotion. Used when not running inside the
 * native app. The browser gives no control over the GNSS chip and pauses when
 * the screen locks, so the native app is preferred for field tests.
 */
export class WebSensors implements SensorSource {
  private watchId: number | null = null;
  private compass: CompassHeading | null = null;
  private motionHandler: ((e: DeviceMotionEvent) => void) | null = null;
  private batch: MotionSample[] = [];
  private flushTimer: number | null = null;

  async start(sink: SensorSink): Promise<SensorCapabilities> {
    if (!('geolocation' in navigator)) throw new Error('This browser has no location support.');

    // iOS: motion permission must be requested inside the tap, before anything awaits.
    const DME = (window as unknown as { DeviceMotionEvent?: PermissionCtor }).DeviceMotionEvent;
    const motionPermission = DME?.requestPermission ? DME.requestPermission().catch(() => 'denied') : Promise.resolve('granted');

    this.compass = new CompassHeading((heading) => sink.heading({ heading, accuracy: 15, t: performance.now() }), 1);
    const hasCompass = await this.compass.start();

    let gyro = false;
    if ((await motionPermission) === 'granted' && 'DeviceMotionEvent' in window) {
      this.motionHandler = (e) => {
        const g = e.accelerationIncludingGravity;
        const a = e.acceleration;
        const w = e.rotationRate;
        if (!g || g.x === null || g.y === null || g.z === null) return;
        // Gravity ("up") direction in device coordinates.
        const gx = g.x - (a?.x ?? 0);
        const gy = g.y - (a?.y ?? 0);
        const gz = g.z - (a?.z ?? 0);
        const n = Math.hypot(gx, gy, gz) || 1;
        const ux = gx / n;
        const uy = gy / n;
        const uz = gz / n;
        let yawRate = 0;
        if (w && w.alpha !== null && w.beta !== null && w.gamma !== null) {
          gyro = true;
          // Turning counter-clockwise around "up" is positive in the device frame; compass is clockwise.
          yawRate = -(w.beta * ux + w.gamma * uy + w.alpha * uz);
        }
        const accV = a && a.x !== null ? (a.x ?? 0) * ux + (a.y ?? 0) * uy + (a.z ?? 0) * uz : 0;
        this.batch.push({ t: performance.now(), yawRate, accV });
      };
      window.addEventListener('devicemotion', this.motionHandler);
      this.flushTimer = window.setInterval(() => {
        if (this.batch.length) sink.motion(this.batch.splice(0));
      }, 100);
    }

    await new Promise<void>((resolve, reject) => {
      let first = true;
      this.watchId = navigator.geolocation.watchPosition(
        (pos) => {
          const c = pos.coords;
          sink.fix({
            lat: c.latitude,
            lng: c.longitude,
            accuracy: c.accuracy,
            speed: c.speed,
            speedAccuracy: null,
            course: c.heading !== null && !Number.isNaN(c.heading) ? c.heading : null,
            courseAccuracy: null,
            t: performance.now(),
            source: 'web',
          });
          if (first) {
            first = false;
            resolve();
          }
        },
        (err) => (first ? reject(new Error(`Location error: ${err.message}`)) : console.warn(err)),
        { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 },
      );
    });

    return { platform: 'web', fusedProvider: 'browser geolocation', gyroscope: gyro, compass: hasCompass, stepEvents: false, dualFrequencyCapable: null };
  }

  stop(): void {
    if (this.watchId !== null) navigator.geolocation.clearWatch(this.watchId);
    this.compass?.stop();
    if (this.motionHandler) window.removeEventListener('devicemotion', this.motionHandler);
    if (this.flushTimer !== null) clearInterval(this.flushTimer);
  }
}
