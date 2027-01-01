/**
 * Clip mode: vertical 9:16, no UI, self-playing showcase for phone videos.
 * Turned on with ?clip=1 / ?record=1 (see clipConfig.ts). Normal game is untouched.
 *
 * This component drives the normal GameCanvas without changing it:
 *  - it replaces engine.update with a fixed-step, seeded, sim-clock driver;
 *  - it overrides the canvas size to 9:16 with injected CSS and applies a
 *    follow camera as a CSS transform;
 *  - it records a 1080x1920 video from the canvas crop.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GameEngine } from '../game/engine.ts';
import GameCanvas from './GameCanvas.tsx';
import type { ClipConfig } from '../game/clipConfig.ts';
import {
  ClipAutopilot,
  CLIP_WORLD,
  applyClipStarterKit,
  mulberry32,
} from '../game/clipAutopilot.ts';
import { gameAudio } from '../game/audio.ts';

const STEP = 1 / 60;
const SIM_START_MS = 1_700_000_000_000;

type CameraState = { x: number; y: number; zoom: number };

interface RecordResult {
  url: string;
  fileName: string;
  mime: string;
  bytes: number;
  seconds: number;
}

const MIME_CANDIDATES = [
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
  'video/mp4',
];

function pickMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const m of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch {
      // ignore
    }
  }
  return '';
}

const CLIP_CSS = `
.clip-stage #game-canvas {
  width: min(100vw, calc(100vh * 9 / 16)) !important;
  height: min(100vh, calc(100vw * 16 / 9)) !important;
  max-width: none !important;
  max-height: none !important;
  aspect-ratio: auto !important;
  object-fit: fill !important;
  pointer-events: none !important;
  transform-origin: center center !important;
  will-change: transform;
  box-shadow: none !important;
}
`;

export default function ClipMode({ config }: { config: ClipConfig }) {
  const engine = useMemo(() => {
    const e = new GameEngine(CLIP_WORLD.width, CLIP_WORLD.height);
    e.gameMode = 'SURVIVAL';
    return e;
  }, []);

  const [started, setStarted] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordSecondsLeft, setRecordSecondsLeft] = useState(0);
  const [result, setResult] = useState<RecordResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const cameraRef = useRef<CameraState>({ x: CLIP_WORLD.width / 2, y: CLIP_WORLD.height / 2, zoom: 1.42 });
  const startedRef = useRef(false);
  const simRef = useRef({ acc: 0, timeMs: SIM_START_MS });
  const rngRef = useRef<() => number>(mulberry32(config.seed));
  const autopilotRef = useRef<ClipAutopilot | null>(null);
  const pendingClearRef = useRef(false);
  const deadAtRef = useRef<number | null>(null);
  const camInitRef = useRef(false);
  const originalUpdateRef = useRef<((dt: number) => void) | null>(null);
  const driverRef = useRef<(realDt: number) => void>(() => {});
  const recorderRef = useRef<{ mediaRecorder: MediaRecorder; stream: MediaStream; raf: number; timer: number; stopDraw: () => void } | null>(null);
  // Engine setTimeout calls (delayed ability pulses, death blasts) run on the sim clock while stepping.
  const timersRef = useRef<{ id: number; due: number; fn: () => void }[]>([]);
  const timerSeqRef = useRef(0);

  // Keep the clip silent without changing the saved audio setting.
  useEffect(() => {
    try {
      (gameAudio as unknown as { isMuted: boolean }).isMuted = true;
    } catch {
      // ignore
    }
  }, []);

  /** Run fn with the seeded RNG, the simulated clock and sim timers installed. */
  const withSimScope = useCallback((fn: () => void) => {
    const sim = simRef.current;
    const realRandom = Math.random;
    const realNow = Date.now;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    Math.random = rngRef.current;
    Date.now = () => sim.timeMs;
    globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      const id = ++timerSeqRef.current;
      if (typeof handler === 'function') {
        timersRef.current.push({ id, due: sim.timeMs + (Number(delay) || 0), fn: () => handler(...args) });
      }
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: number) => {
      timersRef.current = timersRef.current.filter((t) => t.id !== id);
    }) as typeof clearTimeout;
    try {
      fn();
    } finally {
      Math.random = realRandom;
      Date.now = realNow;
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  }, []);

  const armCallbacks = useCallback(() => {
    engine.onRoomClear = () => {
      pendingClearRef.current = true;
    };
    engine.onGameOver = () => {
      deadAtRef.current = simRef.current.timeMs;
    };
  }, [engine]);

  const stepOnce = useCallback(
    (dt: number) => {
      const sim = simRef.current;
      const originalUpdate = originalUpdateRef.current;
      if (!originalUpdate) return;
      withSimScope(() => {
        const autopilot = autopilotRef.current;
        if (!autopilot) return;

        // Fire due sim timers (delayed engine effects) inside the same seeded scope.
        if (timersRef.current.length > 0) {
          const due = timersRef.current.filter((t) => t.due <= sim.timeMs);
          if (due.length > 0) {
            timersRef.current = timersRef.current.filter((t) => t.due > sim.timeMs);
            for (const t of due) {
              try {
                t.fn();
              } catch {
                // ignore a timer whose target died
              }
            }
          }
        }

        autopilot.onStep(dt, sim.timeMs);
        originalUpdate(dt);

        if (pendingClearRef.current) {
          pendingClearRef.current = false;
          const clearedRoom = engine.currentRoom;
          autopilot.handleRoomClear(clearedRoom);
          armCallbacks();
        }

        // If the ball died, keep the frame alive so the driver can respawn it.
        if (engine.player.isDead && deadAtRef.current !== null) {
          engine.player.isDead = false;
        }
      });
      sim.timeMs += dt * 1000;
    },
    [engine, withSimScope, armCallbacks],
  );

  const updateCamera = useCallback((realDt: number) => {
    const cam = cameraRef.current;
    const p = engine.player;
    if (!p) return;
    const W = CLIP_WORLD.width;
    const H = CLIP_WORLD.height;

    let ex = p.pos.x;
    let ey = p.pos.y;
    let weight = 0;
    let boss = false;
    for (const e of engine.enemies) {
      if (e.isDead) continue;
      const d = Math.hypot(e.pos.x - p.pos.x, e.pos.y - p.pos.y);
      if (d < 760) {
        const w = e.isBoss ? 3 : 1;
        ex += e.pos.x * w;
        ey += e.pos.y * w;
        weight += w;
      }
      if (e.isBoss) boss = true;
    }
    let fx = p.pos.x;
    let fy = p.pos.y;
    if (weight > 0) {
      const ecx = ex / (1 + weight);
      const ecy = ey / (1 + weight);
      fx = p.pos.x * 0.62 + ecx * 0.38;
      fy = p.pos.y * 0.62 + ecy * 0.38;
    }
    const targetZoom = boss ? 1.52 : 1.42;

    if (!camInitRef.current) {
      camInitRef.current = true;
      cam.x = fx;
      cam.y = fy;
      cam.zoom = targetZoom;
    } else {
      const k = 1 - Math.exp(-Math.min(0.1, realDt) * 4.2);
      cam.x += (fx - cam.x) * k;
      cam.y += (fy - cam.y) * k;
      cam.zoom += (targetZoom - cam.zoom) * (1 - Math.exp(-Math.min(0.1, realDt) * 2));
    }
    const halfW = W / (2 * cam.zoom);
    const halfH = H / (2 * cam.zoom);
    cam.x = Math.max(halfW, Math.min(W - halfW, cam.x));
    cam.y = Math.max(halfH, Math.min(H - halfH, cam.y));
  }, [engine]);

  const applyCanvasCamera = useCallback(() => {
    const canvas = document.getElementById('game-canvas') as HTMLCanvasElement | null;
    if (!canvas) return;
    const cw = canvas.clientWidth || 1;
    const ch = canvas.clientHeight || 1;
    const cam = cameraRef.current;
    const kx = cw / CLIP_WORLD.width;
    const ky = ch / CLIP_WORLD.height;
    const dx = -(cam.x - CLIP_WORLD.width / 2) * kx * cam.zoom;
    const dy = -(cam.y - CLIP_WORLD.height / 2) * ky * cam.zoom;
    canvas.style.transform = `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px) scale(${cam.zoom.toFixed(4)})`;
  }, []);

  /** Called by the patched engine.update each rAF while clip mode is running. */
  const drive = useCallback(
    (realDt: number) => {
      if (!startedRef.current) return;
      const sim = simRef.current;

      // Death pause, then auto-respawn so a clip never stalls.
      if (deadAtRef.current !== null) {
        sim.timeMs += Math.min(0.05, realDt) * 1000;
        if (sim.timeMs - deadAtRef.current > 900) {
          deadAtRef.current = null;
          withSimScope(() => {
            engine.player = engine.createPlayer();
            applyClipStarterKit(engine, true);
            engine.isTetherActive = false;
            autopilotRef.current?.startRoom(engine.currentRoom || config.startRoom);
            armCallbacks();
          });
        }
        return;
      }

      sim.acc = Math.min(0.1, sim.acc + realDt);
      let guard = 0;
      while (sim.acc >= STEP && guard < 8) {
        stepOnce(STEP);
        sim.acc -= STEP;
        guard++;
      }
      updateCamera(realDt);
      applyCanvasCamera();
    },
    [engine, withSimScope, stepOnce, updateCamera, applyCanvasCamera, armCallbacks, config.startRoom],
  );
  driverRef.current = drive;

  // Patch the engine update + shake once the canvas is mounted.
  useEffect(() => {
    const originalUpdate = engine.update.bind(engine);
    originalUpdateRef.current = originalUpdate;
    engine.update = (dt: number) => {
      if (!startedRef.current) {
        originalUpdate(dt);
        return;
      }
      driverRef.current(dt);
    };
    // Clip mode amplifies shake so hits read on a phone screen.
    engine.onShake = (intensity: number) => {
      const clamped = Math.min(14, intensity * 0.45);
      if (clamped >= engine.shake) {
        engine.shake = Math.min(14, clamped);
      } else {
        engine.shake = Math.min(14, engine.shake + clamped * 0.08);
      }
    };
    return () => {
      engine.update = originalUpdate;
    };
  }, [engine]);

  const stopRecordingRef = useRef<() => void>(() => {});

  const startRecording = useCallback(() => {
    if (recorderRef.current) return;
    const gameCanvas = document.getElementById('game-canvas') as HTMLCanvasElement | null;
    if (!gameCanvas) {
      setError('Game canvas not found.');
      return;
    }
    if (typeof MediaRecorder === 'undefined' || typeof gameCanvas.captureStream !== 'function') {
      setError('This browser cannot record canvas video. Use Chrome, Edge or Firefox.');
      return;
    }

    const out = document.createElement('canvas');
    out.width = 1080;
    out.height = 1920;
    const octx = out.getContext('2d');
    let stopped = false;
    let raf = 0;
    const drawFrame = () => {
      if (stopped) return;
      if (octx) {
        octx.fillStyle = '#020205';
        octx.fillRect(0, 0, out.width, out.height);
        try {
          // Record the same camera crop the CSS transform shows on screen.
          const cam = cameraRef.current;
          const viewW = gameCanvas.width / cam.zoom;
          const viewH = gameCanvas.height / cam.zoom;
          const sx = Math.max(0, Math.min(gameCanvas.width - viewW, cam.x - viewW / 2));
          const sy = Math.max(0, Math.min(gameCanvas.height - viewH, cam.y - viewH / 2));
          octx.drawImage(gameCanvas, sx, sy, viewW, viewH, 0, 0, out.width, out.height);
        } catch {
          // ignore a frame that is mid-resize
        }
      }
      raf = requestAnimationFrame(drawFrame);
    };
    drawFrame();

    const stream = out.captureStream(30);
    const mime = pickMime();
    let mediaRecorder: MediaRecorder;
    try {
      mediaRecorder = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 8_000_000 } : undefined);
    } catch (err) {
      stopped = true;
      cancelAnimationFrame(raf);
      setError('Recording could not start: ' + String(err));
      return;
    }

    const chunks: BlobPart[] = [];
    mediaRecorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };
    mediaRecorder.onstop = () => {
      stopped = true;
      cancelAnimationFrame(raf);
      stream.getTracks().forEach((t) => t.stop());
      recorderRef.current = null;
      setRecording(false);
      const type = mediaRecorder.mimeType || mime || 'video/webm';
      const blob = new Blob(chunks, { type });
      const url = URL.createObjectURL(blob);
      const ext = type.includes('mp4') ? 'mp4' : 'webm';
      const fileName = `nexus12-clip-seed${config.seed}-room${config.startRoom}-${config.seconds}s.${ext}`;
      const res: RecordResult = { url, fileName, mime: type, bytes: blob.size, seconds: config.seconds };
      setResult(res);
      (window as unknown as { __clipResult?: RecordResult }).__clipResult = res;
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
    };

    mediaRecorder.start(250);
    recorderRef.current = {
      mediaRecorder,
      stream,
      raf,
      timer: 0,
      stopDraw: () => {
        stopped = true;
      },
    };
    setRecording(true);
    setError(null);
    setRecordSecondsLeft(config.seconds);

    const stopAt = performance.now() + config.seconds * 1000;
    const tick = () => {
      const rec = recorderRef.current;
      if (!rec || rec.mediaRecorder !== mediaRecorder) return;
      const left = Math.max(0, (stopAt - performance.now()) / 1000);
      setRecordSecondsLeft(Math.ceil(left));
      if (left <= 0) {
        try {
          if (mediaRecorder.state !== 'inactive') mediaRecorder.stop();
        } catch {
          // ignore
        }
        return;
      }
      rec.timer = window.setTimeout(tick, 200);
    };
    tick();
  }, [config.seed, config.startRoom, config.seconds]);

  stopRecordingRef.current = () => {
    const rec = recorderRef.current;
    if (!rec) return;
    rec.stopDraw();
    try {
      if (rec.mediaRecorder.state !== 'inactive') rec.mediaRecorder.stop();
    } catch {
      // ignore
    }
  };

  const begin = useCallback(
    (withRecording: boolean) => {
      if (startedRef.current) return;
      setResult(null);
      setError(null);

      rngRef.current = mulberry32(config.seed);
      simRef.current = { acc: 0, timeMs: SIM_START_MS };
      pendingClearRef.current = false;
      deadAtRef.current = null;
      camInitRef.current = false;
      timersRef.current = [];
      timerSeqRef.current = 0;
      autopilotRef.current = new ClipAutopilot(engine, rngRef.current);

      withSimScope(() => {
        // Fresh run state, same fields App.handleStart resets.
        engine.enemies = [];
        engine.spawnQueue = [];
        engine.waveQueue = [];
        engine.projectiles = [];
        engine.particles = [];
        engine.bombs = [];
        engine.pendingBombs = [];
        engine.clones = [];
        engine.warpZones = [];
        engine.ionZones = [];
        engine.floatingTexts = [];
        engine.activeControlFields = [];
        engine.turrets = [];
        engine.mines = [];
        engine.enemiesKilled = 0;
        engine.isTetherActive = false;
        engine.shake = 0;
        engine.player = engine.createPlayer();
        applyClipStarterKit(engine);
        const autopilot = autopilotRef.current!;
        autopilot.startRoom(config.startRoom);
        armCallbacks();
      });

      startedRef.current = true;
      setStarted(true);
      (window as unknown as { __clip?: unknown }).__clip = {
        engine,
        config,
        getAutopilot: () => autopilotRef.current,
        getSimTime: () => simRef.current.timeMs - SIM_START_MS,
        getCamera: () => cameraRef.current,
      };

      if (withRecording) {
        window.setTimeout(() => startRecording(), 350);
      }
    },
    [engine, config, withSimScope, armCallbacks, startRecording],
  );

  const autoStartedRef = useRef(false);
  useEffect(() => {
    if (!config.autoStart || autoStartedRef.current) return;
    autoStartedRef.current = true;
    const t = window.setTimeout(() => begin(config.record), 250);
    return () => window.clearTimeout(t);
  }, [config.autoStart, config.record, begin]);

  useEffect(() => {
    return () => {
      stopRecordingRef.current();
    };
  }, []);

  // Recording countdown lives in the tab title, never over the clean frame.
  useEffect(() => {
    document.title = recording ? `REC ${recordSecondsLeft}s · Nexus 12 clip` : started ? 'Nexus 12 · Clip' : 'Nexus 12';
  }, [recording, recordSecondsLeft, started]);

  // Debug state for tests / tooling (no visible UI).
  useEffect(() => {
    const w = window as unknown as { __clipDebug?: () => unknown };
    w.__clipDebug = () => {
      const ap = autopilotRef.current;
      const cam = cameraRef.current;
      return {
        started: startedRef.current,
        room: engine.currentRoom,
        hp: engine.player?.hp,
        maxHp: engine.player?.maxHp,
        aliveEnemies: engine.enemies.filter((e) => !e.isDead).length,
        weapons: engine.player?.weapons.map((x) => `${x.type}@${x.level}`),
        abilities: engine.player?.abilities.map((x) => x.type),
        tetherActive: engine.isTetherActive,
        tetherMs: ap?.stats.tetherMs ?? 0,
        roomsCleared: ap?.stats.roomsCleared ?? 0,
        bossKills: ap?.stats.bossKills ?? 0,
        abilityCasts: ap?.stats.abilityCasts ?? 0,
        picks: ap?.stats.picks ?? [],
        camera: { ...cam },
        simSeconds: (simRef.current.timeMs - SIM_START_MS) / 1000,
        recording: Boolean(recorderRef.current),
        recordSecondsLeft,
      };
    };
  }, [engine, recordSecondsLeft]);

  return (
    <div className="fixed inset-0 w-screen h-screen bg-black overflow-hidden select-none">
      <style>{CLIP_CSS}</style>
      <div className="clip-stage absolute inset-0 w-full h-full flex items-center justify-center overflow-hidden">
        <GameCanvas engine={engine} isPaused={!started} room={config.startRoom} fixedWorld />
      </div>

      {!started && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
          <div className="w-full max-w-xs bg-zinc-950 border border-cyan-500/40 rounded-2xl p-5 text-white shadow-[0_0_40px_rgba(34,211,238,0.18)] flex flex-col gap-4">
            <div>
              <div className="text-[10px] font-mono uppercase tracking-[0.25em] text-cyan-400">Nexus 12 · Clip mode</div>
              <h1 className="text-2xl font-black italic uppercase leading-none mt-1">Vertical Arena</h1>
              <p className="text-[11px] text-zinc-400 mt-2 leading-relaxed">
                9:16 portrait · no UI · autopilot. Seed <span className="text-white font-mono">{config.seed}</span>, start room{' '}
                <span className="text-white font-mono">{config.startRoom}</span>.
              </p>
            </div>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => begin(false)}
                className="w-full py-3 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-black font-black uppercase text-sm tracking-wider cursor-pointer"
              >
                Play clip
              </button>
              <button
                type="button"
                onClick={() => begin(true)}
                className="w-full py-3 rounded-xl bg-zinc-900 hover:bg-red-600 border border-red-500/50 text-red-300 hover:text-white font-black uppercase text-sm tracking-wider cursor-pointer"
              >
                Record {config.seconds}s clip
              </button>
            </div>
            <p className="text-[10px] text-zinc-500 leading-relaxed">
              Recording saves a 1080×1920 video file to your downloads when it finishes. The canvas itself stays clean.
            </p>
          </div>
        </div>
      )}

      {error && (
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-30 w-[min(92vw,420px)] rounded-xl bg-red-950/90 border border-red-500/50 px-4 py-3 text-xs text-red-100 font-mono">
          {error}
        </div>
      )}

      {result && (
        <div className="fixed bottom-3 left-1/2 -translate-x-1/2 z-40 flex items-center gap-3 rounded-xl bg-zinc-950/95 border border-cyan-500/40 px-4 py-2.5 text-xs text-white shadow-xl">
          <span className="font-mono text-cyan-300">
            Clip saved · {result.fileName} · {(result.bytes / 1024 / 1024).toFixed(2)} MB
          </span>
          <a
            href={result.url}
            download={result.fileName}
            className="rounded-lg bg-cyan-500 hover:bg-cyan-400 text-black font-bold px-3 py-1.5"
          >
            Save again
          </a>
          <button
            type="button"
            onClick={() => setResult(null)}
            className="rounded-lg border border-zinc-700 hover:border-zinc-500 px-3 py-1.5 text-zinc-300"
          >
            Hide
          </button>
        </div>
      )}
    </div>
  );
}
