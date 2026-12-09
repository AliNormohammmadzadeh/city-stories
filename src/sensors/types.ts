/** Raw sensor readings, the same shape whether they come from the native plugin or the browser. */

export interface Fix {
  lat: number;
  lng: number;
  /** Horizontal accuracy, metres (≈1σ radius). */
  accuracy: number;
  speed: number | null;
  speedAccuracy: number | null;
  /** Course over ground, degrees from north. */
  course: number | null;
  courseAccuracy: number | null;
  t: number;
  source: 'ios-corelocation' | 'android-fused' | 'android-gps' | 'web';
}

export interface HeadingReading {
  /** Degrees from true north, clockwise. */
  heading: number;
  /** 1σ accuracy in degrees (estimated when the OS gives none). */
  accuracy: number;
  t: number;
}

/** One inertial sample, already turned into the earth frame on the native side. */
export interface MotionSample {
  t: number;
  /** Turn rate around the vertical axis, °/s, clockwise positive. */
  yawRate: number;
  /** Vertical acceleration with gravity removed, m/s², up positive. */
  accV: number;
}

export interface GnssStatus {
  satellitesVisible: number;
  satellitesUsed: number;
  /** Some satellites used are on L5/E5a (dual-frequency): better in narrow streets. */
  dualFrequency: boolean | null;
  constellations: string[];
}

export interface SensorCapabilities {
  platform: 'ios' | 'android' | 'web';
  fusedProvider: string;
  gyroscope: boolean;
  compass: boolean;
  stepEvents: boolean;
  /** Whether the phone's GNSS chip can use dual-frequency (L1+L5). null = can't tell. */
  dualFrequencyCapable: boolean | null;
}

export interface SensorSink {
  fix(f: Fix): void;
  heading(h: HeadingReading): void;
  motion(batch: MotionSample[]): void;
  step(t: number): void;
  gnss(g: GnssStatus): void;
}

/** A source of raw sensor data: native plugin on phones, browser APIs otherwise. */
export interface SensorSource {
  start(sink: SensorSink): Promise<SensorCapabilities>;
  stop(): void;
}
