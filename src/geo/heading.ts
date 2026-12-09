import { normalize, angleDiff } from './math';

type Listener = (heading: number) => void;

interface IOSOrientationEvent extends DeviceOrientationEvent {
  webkitCompassHeading?: number;
}

/**
 * Compass heading: which way the top of the phone points, degrees from north.
 * iOS needs requestPermission() called from a tap; Android uses
 * deviceorientationabsolute. The value is lightly smoothed to stop jitter.
 */
export class CompassHeading {
  private smoothed: number | null = null;
  private handler = (e: Event) => this.onEvent(e as IOSOrientationEvent);
  private eventName: 'deviceorientationabsolute' | 'deviceorientation' = 'deviceorientation';

  constructor(private listener: Listener, private smoothing = 0.25) {}

  /** Call from a user gesture (button tap). Resolves false if the compass is unavailable or denied. */
  async start(): Promise<boolean> {
    const DOE = (window as unknown as { DeviceOrientationEvent?: { requestPermission?: () => Promise<string> } })
      .DeviceOrientationEvent;
    if (!DOE) return false;
    if (typeof DOE.requestPermission === 'function') {
      try {
        if ((await DOE.requestPermission()) !== 'granted') return false;
      } catch {
        return false;
      }
    }
    this.eventName = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
    window.addEventListener(this.eventName, this.handler, true);
    return true;
  }

  stop(): void {
    window.removeEventListener(this.eventName, this.handler, true);
  }

  private onEvent(e: IOSOrientationEvent): void {
    let h: number | null = null;
    if (typeof e.webkitCompassHeading === 'number') {
      h = e.webkitCompassHeading; // iOS: already compass heading
    } else if (e.absolute && typeof e.alpha === 'number') {
      h = 360 - e.alpha; // Android absolute: alpha is counter-clockwise from north
    }
    if (h === null) return;
    // Correct for landscape screen rotation.
    const screenAngle = screen.orientation?.angle ?? 0;
    h = normalize(h + screenAngle);
    this.smoothed = this.smoothed === null ? h : normalize(this.smoothed + angleDiff(this.smoothed, h) * this.smoothing);
    this.listener(this.smoothed);
  }
}
