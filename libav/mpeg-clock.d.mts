export interface ClockMap {
  segments: { byte: number; end?: number; clock: number; time: number; last?: number }[];
  duration: number;
}
type Read = (from: number, to: number) => Promise<Uint8Array>;
export const WRAP: number;
export function packClock(b: Uint8Array): number | null;
export function clockMap(read: Read, size: number): Promise<ClockMap | null>;
export function findTime(map: ClockMap, time: number, read: Read, size: number): Promise<{ byte: number; shift: number }>;
