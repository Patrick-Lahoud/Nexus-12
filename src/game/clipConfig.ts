/**
 * Clip mode URL flags (vertical phone-video capture mode).
 *
 *   ?clip=1              turn on clip mode (vertical 9:16, no UI, autopilot)
 *   &seed=12             seeded run; same seed replays the same run
 *   &room=9              starting room (default 9: two fights, then the room-10 boss)
 *   &record=1            start at once and record a clip to a downloadable video
 *   &seconds=20          recording length in seconds (default 20)
 *
 * `?record=1` implies clip mode. Nothing changes when no flag is present.
 */
export interface ClipConfig {
  enabled: boolean;
  seed: number;
  startRoom: number;
  record: boolean;
  seconds: number;
  autoStart: boolean;
}

function flagValue(params: URLSearchParams, name: string): string | null {
  return params.get(name);
}

function isOn(value: string | null): boolean {
  if (value === null) return false;
  const v = value.trim().toLowerCase();
  return v === '' || v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

export function readClipConfig(search: string = typeof window !== 'undefined' ? window.location.search : ''): ClipConfig {
  const params = new URLSearchParams(search);
  const clipFlag = isOn(flagValue(params, 'clip'));
  const record = isOn(flagValue(params, 'record'));
  const enabled = clipFlag || record;

  const seedRaw = Number(flagValue(params, 'seed'));
  const seed = Number.isFinite(seedRaw) && seedRaw > 0 ? Math.floor(seedRaw) : 12;

  const roomRaw = Number(flagValue(params, 'room'));
  // Default 9: room 9 fight -> upgrade pick -> room 10 boss, all inside a 20s clip.
  const startRoom = Number.isFinite(roomRaw) && roomRaw >= 1 ? Math.floor(roomRaw) : 9;

  const secRaw = Number(flagValue(params, 'seconds'));
  const seconds = Number.isFinite(secRaw) && secRaw >= 2 ? Math.min(120, secRaw) : 20;

  const autoStart = record || isOn(flagValue(params, 'play')) || isOn(flagValue(params, 'autostart'));

  return { enabled, seed, startRoom, record, seconds, autoStart };
}
