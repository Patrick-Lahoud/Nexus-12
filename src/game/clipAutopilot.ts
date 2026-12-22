/**
 * Clip mode autopilot + seeded RNG.
 *
 * Drives the real GameEngine with no human input: it moves, dodges bullets,
 * slings with the gravity tether, fires abilities and picks upgrades. Movement
 * and upgrade choices use only the seeded RNG and a fixed timestep, so the
 * same seed repeats the same run.
 */
import type { GameEngine } from './engine.ts';
import { WeaponType, AbilityType } from './types.ts';
import { getRandomUpgrades, type Upgrade } from './upgrades.ts';
import { applyCampaignUpgrade } from '../../tools/playtest/campaignUpgrade.ts';

/** Portrait world: 9:16, rendered at 720x1280 and scaled to any 9:16 screen. */
export const CLIP_WORLD = { width: 720, height: 1280 };

/** Deterministic 32-bit PRNG (mulberry32). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface ClipPickRecord {
  room: number;
  name: string;
  id: string;
  type: string;
  bossReward: boolean;
}

/** Showcase loadout: tether sling, plasma razor, spinning blade, arc sword, big numbers. */
export function applyClipStarterKit(engine: GameEngine, preserveBuild = false): void {
  const p = engine.player;
  p.isDead = false;
  if (!preserveBuild) {
    p.weapons = [
      { type: WeaponType.PLASMA_RAZOR, level: 2, damage: 82, cooldown: 0, lastUsed: 0, angle: 0, length: 0 },
      { type: WeaponType.SPINNING_BLADE, level: 2, damage: 108, cooldown: 0, lastUsed: 0, angle: 0, length: 98 },
      { type: WeaponType.CHAIN_ARC_SWORD, level: 1, damage: 78, cooldown: 0, lastUsed: 0, angle: 0, length: 92 },
    ];
    p.abilities = [
      { type: AbilityType.SHOCKWAVE, name: 'Shockwave Blast', cooldown: 7000, duration: 300, lastUsed: 0, isActive: false, level: 1, key: 'Space' },
      { type: AbilityType.CHAIN_LIGHTNING, name: 'Volt Cascade', cooldown: 8000, duration: 500, lastUsed: 0, isActive: false, level: 1, key: 'KeyQ' },
      { type: AbilityType.DASH, name: 'Overdrive Dash', cooldown: 3500, duration: 200, lastUsed: 0, isActive: false, level: 1, key: 'KeyE' },
    ];
    p.maxHp = 900;
    p.hp = 900;
    p.stats.regen = 8;
    p.stats.damageMult = 4.6;
    p.stats.critChance = 0.42;
    p.stats.speed = 1.35;
    p.stats.weaponSize = 1.25;
    p.stats.meleeSpeed = 1.2;
    p.stats.lifesteal = 0.03;
    p.stats.accuracy = 0.6;
    p.stats.weaponSynergy = 0.35;
    p.stats.ownedControls = [
      { id: 'gravity_tether', level: 1 },
      { id: 'redirection_pull', level: 1 },
    ];
    p.stats.controlCooldowns = {};
  }
  p.stats.isControlUnlocked = true;
  if (!p.stats.ownedControls || p.stats.ownedControls.length === 0) {
    p.stats.ownedControls = [
      { id: 'gravity_tether', level: 1 },
      { id: 'redirection_pull', level: 1 },
    ];
  }
  p.stats.leftClickSlot = 'gravity_tether';
  p.stats.rightClickSlot = 'redirection_pull';
  p.hp = p.maxHp;
  p.vel = { x: 0, y: 0 };
  p.hurtTimer = 0;
  engine.isTetherActive = false;
  engine.tetherDisableTimer = 0;
  engine.gameMode = 'SURVIVAL';
}

const OFFENSIVE_ABILITIES: AbilityType[] = [
  AbilityType.SHOCKWAVE,
  AbilityType.SEISMIC_CRUSHER,
  AbilityType.CHAIN_LIGHTNING,
  AbilityType.THUNDERBOLT_STORM,
  AbilityType.PLASMA_NOVA,
  AbilityType.SHIELD_BURST,
  AbilityType.METEOR_STRIKE,
  AbilityType.SUPERNOVA_RAIN,
  AbilityType.FROST_NOVA,
  AbilityType.ABSOLUTE_ZERO_RIPPLE,
  AbilityType.BLIZZARD,
  AbilityType.FROSTBITE_TEMPEST,
  AbilityType.INFERNO,
  AbilityType.HELLFIRE_STORM,
  AbilityType.OVERDRIVE,
  AbilityType.APEX_OVERDRIVE,
  AbilityType.TOXIC_CLOUD,
  AbilityType.CORROSIVE_DECAY,
  AbilityType.TIME_WARP,
  AbilityType.TEMPORAL_COLLAPSE,
  AbilityType.DASH,
  AbilityType.DIMENSIONAL_DASH,
];

/** Weapons that look best on a vertical clip. */
const SHOWCASE_WEAPONS: WeaponType[] = [
  WeaponType.PLASMA_RAZOR,
  WeaponType.NEUTRINO_SHREDDER,
  WeaponType.GOD_SLAYER_WHEEL,
  WeaponType.SPINNING_BLADE,
  WeaponType.VORTEX_SCYTHE,
  WeaponType.CHRONO_REAPER,
  WeaponType.CHAIN_ARC_SWORD,
  WeaponType.ARC_WHIP,
  WeaponType.THUNDER_GOD,
];

export class ClipAutopilot {
  engine: GameEngine;
  rng: () => number;
  stats = {
    picks: [] as ClipPickRecord[],
    roomsCleared: 0,
    bossKills: 0,
    abilityCasts: 0,
    tetherMs: 0,
  };
  statPickCounts: Record<string, number> = {};

  private thinkTimer = 0;
  private moveTarget = { x: CLIP_WORLD.width / 2, y: CLIP_WORLD.height / 2 };
  private tetherTarget = { x: CLIP_WORLD.width / 2, y: CLIP_WORLD.height / 2 };

  constructor(engine: GameEngine, rng: () => number) {
    this.engine = engine;
    this.rng = rng;
  }

  /** Same room plan as App.startRoom (non-sandbox). */
  startRoom(room: number): void {
    const e = this.engine;
    e.enemies = [];
    e.spawnQueue = [];
    e.waveQueue = [];
    e.bombs = [];
    e.pendingBombs = [];
    e.clones = [];
    e.warpZones = [];
    e.ionZones = [];
    e.floatingTexts = [];
    e.activeControlFields = [];
    e.projectiles = [];
    e.particles = [];
    e.enemiesKilled = 0;
    e.currentRoom = room;
    if (e.player) {
      e.player.hp = e.player.maxHp;
      e.player.spawnShieldTimer = 1.0;
    }

    if (room > 0 && room % 10 === 0) {
      e.spawnBoss(room, room % 100 === 0);
      // Clip-only showcase trim: boss fights land inside a 20s vertical clip.
      for (const en of e.enemies) {
        if (en.isBoss) {
          const hp = Math.max(70, Math.round(en.maxHp * 0.08));
          en.maxHp = hp;
          en.hp = hp;
          if (en.shieldHp) {
            en.shieldHp *= 0.08;
            en.maxShieldHp = en.shieldHp;
          }
        }
      }
      return;
    }

    let enemyCount = 2 + Math.floor(room / 1.5) + Math.floor(Math.pow(room / 10, 1.8) * 3);
    if (room > 20 && room <= 40) {
      enemyCount = Math.floor((enemyCount * (1 + (room - 20) * 0.06) + Math.pow(room - 20, 1.2)) * 0.85);
    } else if (room > 40) {
      enemyCount = Math.min(25, Math.max(12, 14 + Math.floor((room - 40) * 0.25)));
    }
    if (room >= 1 && room <= 10) {
      enemyCount = Math.max(2, Math.floor(enemyCount * 0.55));
    } else if (room >= 11 && room <= 20) {
      enemyCount = Math.max(4, Math.floor(enemyCount * 0.65));
    }
    const wavesCount = room < 20 ? 1 : room <= 40 ? Math.floor(room / 8) + 1 : Math.min(3, Math.floor((room - 40) / 15) + 2);
    // A few extra targets in early rooms makes the clip busier.
    e.startRoom(room, enemyCount + (room < 10 ? 3 : 0), wavesCount);
  }

  /** Called once per fixed sim step, inside the seeded clock/RNG scope. */
  onStep(dt: number, nowMs: number): void {
    const e = this.engine;
    const p = e.player;
    if (p.isDead) return;

    this.thinkTimer -= dt;
    if (this.thinkTimer <= 0) {
      this.thinkTimer = 0.1;
      this.decideMovement();
    }

    // Travel + dodge with the analog stick.
    const dx = this.moveTarget.x - p.pos.x;
    const dy = this.moveTarget.y - p.pos.y;
    const d = Math.hypot(dx, dy);
    if (d > 4) {
      e.joystickX = dx / d;
      e.joystickY = dy / d;
    } else {
      e.joystickX = 0;
      e.joystickY = 0;
    }

    // Gravity tether sling: pull the ball toward the tether anchor near the fight.
    e.isTetherActive = true;
    e.updatePointerPos(this.tetherTarget.x, this.tetherTarget.y);
    this.stats.tetherMs += dt * 1000;

    // Fire any ready ability while there is something to hit.
    if (this.thinkTimer === 0.1 || true) {
      const hasTargets = e.enemies.some((en) => !en.isDead);
      if (hasTargets) {
        for (let i = 0; i < p.abilities.length; i++) {
          const ab = p.abilities[i];
          const ready = !ab.isActive && nowMs - ab.lastUsed >= ab.cooldown && ab.cooldown > 0;
          const bossAlive = e.enemies.some((en) => en.isBoss && !en.isDead);
          // Skip knockback skills on bosses: they push the boss out of blade range.
          const pushSkill = ab.type === AbilityType.SHOCKWAVE || ab.type === AbilityType.SEISMIC_CRUSHER || ab.type === AbilityType.SHIELD_BURST;
          const nearDistNow = Math.hypot(e.enemies[0].pos.x - p.pos.x, e.enemies[0].pos.y - p.pos.y);
          if (ready && !(pushSkill && bossAlive) && !(ab.type === AbilityType.DASH && nearDistNow < 420)) {
            e.triggerAbility(i);
            this.stats.abilityCasts++;
            break;
          }
        }
      }
    }
  }

  private decideMovement(): void {
    const e = this.engine;
    const p = e.player;
    const W = CLIP_WORLD.width;
    const H = CLIP_WORLD.height;
    const alive = e.enemies.filter((en) => !en.isDead);

    // 1. Dodge incoming hostile bullets (strongest weight).
    let fx = 0;
    let fy = 0;
    for (const proj of e.projectiles) {
      if (proj.ownerId === 'player') continue;
      const rx = p.pos.x - proj.pos.x;
      const ry = p.pos.y - proj.pos.y;
      const dist = Math.hypot(rx, ry);
      if (dist > 300 || dist < 1) continue;
      const closing = (rx / dist) * proj.vel.x + (ry / dist) * proj.vel.y;
      if (closing <= 0) continue;
      const weight = (1 - dist / 300) * 2.2;
      const px = -proj.vel.y;
      const py = proj.vel.x;
      const plen = Math.hypot(px, py) || 1;
      const sign = (px / plen) * rx + (py / plen) * ry >= 0 ? 1 : -1;
      fx += (px / plen) * sign * weight;
      fy += (py / plen) * sign * weight;
    }

    if (alive.length === 0) {
      // Idle orbit while the next wave is still spawning.
      const a = this.stats.tetherMs * 0.002;
      this.moveTarget = { x: W / 2 + Math.cos(a) * 150, y: H / 2 + Math.sin(a) * 150 };
      this.tetherTarget = { x: W / 2 + Math.cos(a + 1.3) * 240, y: H / 2 + Math.sin(a + 1.3) * 240 };
      return;
    }

    // 2. Go toward the fight: sling into the nearest enemy and orbit just inside blade range.
    let cx = 0;
    let cy = 0;
    let n = 0;
    let near = alive[0];
    let nearDist = Infinity;
    for (const en of alive) {
      const dist = Math.hypot(en.pos.x - p.pos.x, en.pos.y - p.pos.y);
      if (dist < 620) {
        cx += en.pos.x;
        cy += en.pos.y;
        n++;
      }
      if (dist < nearDist) {
        nearDist = dist;
        near = en;
      }
    }
    const focusX = n > 0 ? cx / n : near.pos.x;
    const focusY = n > 0 ? cy / n : near.pos.y;

    // Radial direction from the target to the ball: hug the target so the
    // spinning blade, arc sword and tethered razor keep hitting it.
    const hugDist = Math.max(38, near.radius + (near.isBoss ? 44 : 36));
    const rdx = p.pos.x - near.pos.x;
    const rdy = p.pos.y - near.pos.y;
    const rd = Math.hypot(rdx, rdy) || 1;
    const nx0 = rdx / rd;
    const ny0 = rdy / rd;
    // Slight tangential drift turns a straight approach into a close orbit.
    const tangential = nearDist <= hugDist + 14 ? 0.85 : 0.18;
    const ox = nx0 * Math.cos(tangential) - ny0 * Math.sin(tangential);
    const oy = nx0 * Math.sin(tangential) + ny0 * Math.cos(tangential);
    let tx = near.pos.x + ox * hugDist;
    let ty = near.pos.y + oy * hugDist;

    // Enemy contact repulsion (bosses hit hard).
    for (const en of alive) {
      const rx = p.pos.x - en.pos.x;
      const ry = p.pos.y - en.pos.y;
      const dist = Math.hypot(rx, ry) || 1;
      const danger = en.isBoss ? en.radius + 62 : 95;
      if (dist < danger) {
        const w = ((danger - dist) / danger) * (en.isBoss ? 2.2 : 1.6);
        fx += (rx / dist) * w;
        fy += (ry / dist) * w;
      }
    }

    // Wall margin so the ball stays in frame.
    const margin = 85;
    tx = Math.max(margin, Math.min(W - margin, tx));
    ty = Math.max(margin, Math.min(H - margin, ty));

    tx += fx * 260;
    ty += fy * 260;
    this.moveTarget = {
      x: Math.max(margin, Math.min(W - margin, tx)),
      y: Math.max(margin, Math.min(H - margin, ty)),
    };

    // Tether anchor: the target itself (slingshot straight in), nudged for dodges
    // and pulled back a little when the ball is already touching so it keeps orbiting.
    const dirX = focusX - p.pos.x;
    const dirY = focusY - p.pos.y;
    const dl = Math.hypot(dirX, dirY) || 1;
    const anchorX = near.pos.x - nx0 * hugDist * 0.35 - fy * 110;
    const anchorY = near.pos.y - ny0 * hugDist * 0.35 + fx * 110;
    this.tetherTarget = {
      x: Math.max(40, Math.min(W - 40, anchorX)),
      y: Math.max(40, Math.min(H - 40, anchorY)),
    };
  }

  /** Roll the upgrade pool and auto-pick. Runs inside the seeded sim scope. */
  handleRoomClear(clearedRoom: number): Upgrade | null {
    const e = this.engine;
    const isBossRoom = clearedRoom % 10 === 0;
    this.stats.roomsCleared = Math.max(this.stats.roomsCleared, clearedRoom);
    if (isBossRoom) this.stats.bossKills++;

    let chosen: Upgrade | null = null;
    const pool = getRandomUpgrades(
      3,
      e.player.weapons,
      e.player.abilities,
      e.player.stats,
      false,
      this.statPickCounts,
      false,
      false,
      isBossRoom,
      clearedRoom,
    );
    if (pool.length > 0) {
      chosen = this.pick(pool);
      applyCampaignUpgrade(e, chosen);
      if (chosen.statKey) {
        this.statPickCounts[chosen.statKey] = (this.statPickCounts[chosen.statKey] || 0) + 1;
      }
      this.stats.picks.push({ room: clearedRoom, name: chosen.name, id: chosen.id, type: chosen.type, bossReward: isBossRoom });

      // In-world pop text (game effect, no UI): makes the pick readable on video.
      e.floatingTexts.push({
        id: 'clip-pick-' + clearedRoom,
        pos: { x: e.player.pos.x, y: e.player.pos.y - 46 },
        vel: { x: 0, y: -38 },
        text: (isBossRoom ? 'BOSS DOWN  //  ' : 'UPGRADE  //  ') + chosen.name.toUpperCase(),
        color: '#fbbf24',
        life: 1.7,
        maxLife: 1.7,
        isCrit: true,
      });
    }

    const nextRoom = clearedRoom + 1;
    this.startRoom(nextRoom);
    return chosen;
  }

  /** Score offers for a clip: evolutions > owned showcase weapons > big-number stats. */
  pick(pool: Upgrade[]): Upgrade {
    const e = this.engine;
    const ownedWeapons = new Map(e.player.weapons.map((w) => [w.type, w.level]));
    const ownedAbilities = new Set(e.player.abilities.map((a) => a.type as unknown as string));

    let best = pool[0];
    let bestScore = -Infinity;
    for (const u of pool) {
      let score = 0;
      if (u.type === 'WEAPON') {
        if (u.evolutionOf && ownedWeapons.has(u.evolutionOf)) score += 70;
        if (u.weaponType && ownedWeapons.has(u.weaponType)) {
          const idx = SHOWCASE_WEAPONS.indexOf(u.weaponType);
          score += idx >= 0 ? 46 - idx : 26;
          score -= (ownedWeapons.get(u.weaponType) || 1) * 0.8;
        } else if (u.weaponType) {
          const idx = SHOWCASE_WEAPONS.indexOf(u.weaponType);
          score += idx >= 0 ? 20 - idx * 0.4 : 8;
        }
      } else if (u.type === 'ABILITY') {
        const key = u.abilityType as unknown as string;
        if (u.evolutionOf && ownedAbilities.has(u.evolutionOf as unknown as string)) score += 56;
        if (u.abilityType && OFFENSIVE_ABILITIES.includes(u.abilityType)) {
          score += ownedAbilities.has(key) ? 30 : 18;
        } else {
          score += ownedAbilities.has(key) ? 10 : 5;
        }
      } else if (u.type === 'STAT') {
        switch (u.statKey) {
          case 'critChance': score += 30; break;
          case 'weaponSize': score += 24; break;
          case 'meleeSpeed': score += 23; break;
          case 'cooldownMult': score += 22; break;
          case 'weaponSynergy': score += 16; break;
          case 'lifesteal': score += 10; break;
          case 'pierce': score += 10; break;
          case 'defense': score += 7; break;
          case 'maxHp': score += 5; break;
          default: score += 3;
        }
      }
      score += this.rng() * 1.5;
      if (score > bestScore) {
        bestScore = score;
        best = u;
      }
    }
    return best;
  }
}
