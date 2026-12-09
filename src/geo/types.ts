import type { LatLng } from './math';

/** Everything the app knows about the walker at one moment. */
export interface WalkerState {
  position: LatLng | null;
  /** GPS accuracy radius in meters. */
  accuracy: number | null;
  /** Meters per second. */
  speed: number | null;
  /** Direction of travel (where they are walking), degrees from north. Null until they have moved a few meters. */
  course: number | null;
  /** Direction the phone points (where they are looking), degrees from north. Null if no compass. */
  heading: number | null;
  timestamp: number;
}

export type WalkerListener = (s: WalkerState) => void;

/** Something that produces walker updates: real sensors, or the desktop simulator. */
export interface WalkerSource {
  start(listener: WalkerListener): Promise<void>;
  stop(): void;
}

export const emptyState = (): WalkerState => ({
  position: null,
  accuracy: null,
  speed: null,
  course: null,
  heading: null,
  timestamp: Date.now(),
});
