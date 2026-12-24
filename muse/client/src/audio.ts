// Procedural original xianxia music & sound effects (WebAudio, no files,
// no borrowed melodies — every phrase below is composed for this game).
//
// Instruments are synthesised in character: guqin plucks, xiao and dizi
// breath flutes, erhu bowed strings, pipa tremolo, bianzhong bells,
// solemn string pads and skin drums, layered over scene ambience
// (stream water, wind, birdsong, market murmur, distant thunder).
// Each scene loops a long 64-step form with chord movement and rests so
// it does not become an earworm; scene changes crossfade between buses
// and ambience swells in/out at the seams. Music and SFX have separate
// toggles and volumes, default well below full, start on first gesture,
// pause in the background and resume on return.

export type BgmScene =
  | "menu" | "cultivate" | "sect" | "market" | "explore" | "battle" | "tribulation";
export type SfxName =
  | "click" | "cultivate" | "breakthrough" | "item" | "hit" | "flee"
  | "reward" | "ceremony" | "shield" | "thunder" | "rumble" | "fail";

export interface AudioSettings {
  musicOn: boolean;
  musicVolume: number; // 0..1
  sfxOn: boolean;
  sfxVolume: number; // 0..1
}

const STORAGE_KEY = "xiuxian-audio-settings";
const DEFAULTS: AudioSettings = {
  musicOn: true,
  musicVolume: 0.6,
  sfxOn: true,
  sfxVolume: 0.6,
};

let settings: AudioSettings = loadSettings();
let ctx: AudioContext | null = null;
let musicGain: GainNode | null = null;
let sceneGain: GainNode | null = null;
let sfxGain: GainNode | null = null;
let scene: BgmScene = "menu";
let scheduler: ReturnType<typeof setInterval> | null = null;
let nextNoteAt = 0;
let step = 0;
let started = false;
let lastClickAt = 0;
let clickPitch = 0;
let lastThunderAt = 0;
const listeners = new Set<(s: AudioSettings) => void>();

function loadSettings(): AudioSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const stored = JSON.parse(raw) as Partial<AudioSettings> & { v?: number };
      const merged = { ...DEFAULTS, ...stored };
      // v1 shipped music far too quiet (28% default under a heavy master
      // cut). One-time bump so existing players actually hear the raise;
      // anyone who later drags the slider down keeps their choice (v2).
      if (stored.v !== 2) {
        merged.musicVolume = Math.max(merged.musicVolume, DEFAULTS.musicVolume);
        merged.sfxVolume = Math.max(merged.sfxVolume, DEFAULTS.sfxVolume);
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...merged, v: 2 }));
        } catch {
          /* ignore */
        }
      }
      return merged;
    }
  } catch {
    /* storage unavailable */
  }
  return { ...DEFAULTS };
}

export function getAudioSettings(): AudioSettings {
  return { ...settings };
}

export function subscribeAudioSettings(fn: (s: AudioSettings) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function setAudioSettings(next: Partial<AudioSettings>): void {
  settings = { ...settings, ...next };
  settings.musicVolume = Math.min(1, Math.max(0, settings.musicVolume));
  settings.sfxVolume = Math.min(1, Math.max(0, settings.sfxVolume));
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...settings, v: 2 }));
  } catch {
    /* ignore */
  }
  applyVolumes();
  if (settings.musicOn) ensureStarted();
  else stopScheduler();
  for (const fn of listeners) fn(getAudioSettings());
}

function applyVolumes(): void {
  if (!ctx) return;
  const t = ctx.currentTime;
  // Master scaling: the compressor downstream tames peaks, so the slider
  // can run near full scale — 60% default is clearly audible, 100% full.
  musicGain?.gain.setTargetAtTime(settings.musicOn ? settings.musicVolume * 0.9 : 0, t, 0.25);
  sfxGain?.gain.setTargetAtTime(settings.sfxOn ? settings.sfxVolume * 0.8 : 0, t, 0.05);
}

function ensureContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (!ctx) {
    const AC = window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -20;
    compressor.ratio.value = 6;
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 5600;
    musicGain = ctx.createGain();
    sfxGain = ctx.createGain();
    sceneGain = ctx.createGain();
    sceneGain.gain.value = SCENE_GAIN[scene];
    sceneGain.connect(musicGain);
    musicGain.connect(filter);
    sfxGain.connect(filter);
    filter.connect(compressor);
    compressor.connect(ctx.destination);
    applyVolumes();
    document.addEventListener("visibilitychange", () => {
      if (!ctx) return;
      if (document.hidden) {
        void ctx.suspend();
      } else if (started) {
        void ctx.resume();
        nextNoteAt = ctx.currentTime + 0.1;
      }
    });
  }
  if (ctx.state === "suspended" && !document.hidden) void ctx.resume();
  return ctx;
}

/** Call from the first user gesture; safe to call repeatedly. */
export function ensureStarted(): void {
  const ac = ensureContext();
  if (!ac) return;
  started = true;
  if (settings.musicOn && !scheduler) startScheduler();
}

// Per-scene loudness trim: sparse guqin scenes get a lift, drum-heavy
// battle/tribulation sit back, so switching scenes never jumps volume
// and the melody stays clear on a phone speaker without covering SFX.
const SCENE_GAIN: Record<BgmScene, number> = {
  menu: 1.18, cultivate: 1.18, sect: 1.0, market: 1.12,
  explore: 1.0, battle: 0.78, tribulation: 0.92,
};

export function setBgmScene(next: BgmScene): void {
  if (scene === next) return;
  scene = next;
  if (!ctx || !musicGain || !sceneGain) return;
  // Crossfade: notes already scheduled on the old bus fade out while
  // the new scene's bus fades in — no hard cut, no volume jump.
  const now = ctx.currentTime;
  const old = sceneGain;
  old.gain.cancelScheduledValues(now);
  old.gain.setValueAtTime(old.gain.value, now);
  old.gain.linearRampToValueAtTime(0, now + 1.4);
  window.setTimeout(() => old.disconnect(), 1800);
  sceneGain = ctx.createGain();
  sceneGain.gain.setValueAtTime(0, now);
  sceneGain.gain.linearRampToValueAtTime(SCENE_GAIN[next], now + 1.4);
  sceneGain.connect(musicGain);
  nextNoteAt = Math.min(nextNoteAt, now + 0.2);
}

// ---- Instruments -------------------------------------------------------

function bus(): GainNode | null {
  return sceneGain;
}

function envelope(at: number, attack: number, dur: number, vol: number): GainNode | null {
  if (!ctx) return null;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(vol, at + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  return gain;
}

/** Guqin: soft pluck with a slight downward pitch settle. */
function guqin(freq: number, at: number, dur = 2.6, vol = 0.15): void {
  const dest = bus();
  if (!ctx || !dest) return;
  const osc = ctx.createOscillator();
  osc.type = "triangle";
  osc.frequency.setValueAtTime(freq * 1.012, at);
  osc.frequency.exponentialRampToValueAtTime(freq, at + 0.09);
  const harm = ctx.createOscillator();
  harm.type = "sine";
  harm.frequency.value = freq * 2;
  const harmGain = ctx.createGain();
  harmGain.gain.value = 0.22;
  const gain = envelope(at, 0.012, dur, vol);
  if (!gain) return;
  osc.connect(gain);
  harm.connect(harmGain);
  harmGain.connect(gain);
  gain.connect(dest);
  osc.start(at); harm.start(at);
  osc.stop(at + dur + 0.05); harm.stop(at + dur + 0.05);
}

/** Pipa: bright short pluck, often in quick tremolo pairs. */
function pipa(freq: number, at: number, vol = 0.09): void {
  const dest = bus();
  if (!ctx || !dest) return;
  for (const offset of [0, 0.09]) {
    const osc = ctx.createOscillator();
    osc.type = "triangle";
    osc.frequency.value = freq * 2;
    const gain = envelope(at + offset, 0.006, 0.5, vol);
    if (!gain) continue;
    osc.connect(gain);
    gain.connect(dest);
    osc.start(at + offset);
    osc.stop(at + offset + 0.55);
  }
}

/** Xiao/dizi: breathy flute with vibrato; dizi brighter and higher. */
function flute(freq: number, at: number, dur: number, vol: number, bright = false): void {
  const dest = bus();
  if (!ctx || !dest) return;
  const osc = ctx.createOscillator();
  osc.type = "sine";
  osc.frequency.value = bright ? freq * 2 : freq;
  const vib = ctx.createOscillator();
  vib.frequency.value = bright ? 5.8 : 4.6;
  const vibGain = ctx.createGain();
  vibGain.gain.setValueAtTime(0, at);
  vibGain.gain.linearRampToValueAtTime(freq * 0.008, at + dur * 0.4);
  vib.connect(vibGain);
  vibGain.connect(osc.frequency);
  const harm = ctx.createOscillator();
  harm.type = "sine";
  harm.frequency.value = (bright ? freq * 2 : freq) * 2;
  const harmGain = ctx.createGain();
  harmGain.gain.value = bright ? 0.16 : 0.08;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(vol, at + dur * 0.22);
  gain.gain.setValueAtTime(vol, at + dur * 0.68);
  gain.gain.linearRampToValueAtTime(0, at + dur);
  osc.connect(gain);
  harm.connect(harmGain);
  harmGain.connect(gain);
  gain.connect(dest);
  osc.start(at); harm.start(at); vib.start(at);
  osc.stop(at + dur + 0.05); harm.stop(at + dur + 0.05); vib.stop(at + dur + 0.05);
}

/** Erhu: bowed string — filtered sawtooth, slow attack, wide vibrato. */
function erhu(freq: number, at: number, dur: number, vol = 0.055): void {
  const dest = bus();
  if (!ctx || !dest) return;
  const osc = ctx.createOscillator();
  osc.type = "sawtooth";
  osc.frequency.value = freq;
  const vib = ctx.createOscillator();
  vib.frequency.value = 5.4;
  const vibGain = ctx.createGain();
  vibGain.gain.setValueAtTime(0, at);
  vibGain.gain.linearRampToValueAtTime(freq * 0.012, at + dur * 0.45);
  vib.connect(vibGain);
  vibGain.connect(osc.frequency);
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.value = 950;
  filter.Q.value = 1.1;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(vol, at + dur * 0.3);
  gain.gain.setValueAtTime(vol, at + dur * 0.7);
  gain.gain.linearRampToValueAtTime(0, at + dur);
  osc.connect(filter);
  filter.connect(gain);
  gain.connect(dest);
  osc.start(at); vib.start(at);
  osc.stop(at + dur + 0.05); vib.stop(at + dur + 0.05);
}

/** Bianzhong bell: inharmonic partials, long decay, very quiet. */
function bell(freq: number, at: number, vol = 0.07, dest: GainNode | null = bus()): void {
  if (!ctx || !dest) return;
  for (const [mul, amp] of [[1, 1], [2.02, 0.5], [2.94, 0.28], [4.2, 0.12]] as const) {
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.value = freq * mul;
    const gain = envelope(at, 0.008, 3.4, vol * amp);
    if (!gain) continue;
    osc.connect(gain);
    gain.connect(dest);
    osc.start(at);
    osc.stop(at + 3.5);
  }
}

function pad(freqs: number[], at: number, dur: number, vol: number, dest: GainNode | null = bus()): void {
  if (!ctx || !dest) return;
  for (const freq of freqs) {
    const osc = ctx.createOscillator();
    osc.type = "triangle";
    osc.frequency.value = freq;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(vol, at + dur * 0.3);
    gain.gain.linearRampToValueAtTime(0, at + dur);
    osc.connect(gain);
    gain.connect(dest);
    osc.start(at);
    osc.stop(at + dur + 0.05);
  }
}

function drum(at: number, vol: number, deep = true, dest: GainNode | null = bus()): void {
  if (!ctx || !dest) return;
  const osc = ctx.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(deep ? 108 : 176, at);
  osc.frequency.exponentialRampToValueAtTime(deep ? 46 : 88, at + 0.18);
  const gain = envelope(at, 0.006, 0.3, vol);
  if (!gain) return;
  osc.connect(gain);
  gain.connect(dest);
  osc.start(at);
  osc.stop(at + 0.35);
}

function woodblock(at: number, vol = 0.05): void {
  const dest = bus();
  if (!ctx || !dest) return;
  const osc = ctx.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(840, at);
  osc.frequency.exponentialRampToValueAtTime(520, at + 0.05);
  const gain = envelope(at, 0.004, 0.09, vol);
  if (!gain) return;
  osc.connect(gain);
  gain.connect(dest);
  osc.start(at);
  osc.stop(at + 0.12);
}

// ---- Ambience ----------------------------------------------------------

function noiseBuffer(dur: number, brown: boolean): AudioBuffer | null {
  if (!ctx) return null;
  const len = Math.floor(ctx.sampleRate * dur);
  const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  let last = 0;
  for (let i = 0; i < len; i++) {
    const white = Math.random() * 2 - 1;
    last = last * 0.94 + white * 0.06;
    data[i] = brown ? last * 3.2 : white * 0.5;
  }
  return buffer;
}

function ambience(at: number, dur: number, kind: "water" | "wind" | "market" | "thunder"): void {
  const dest = bus();
  if (!ctx || !dest) return;
  const buffer = noiseBuffer(dur, kind !== "market");
  if (!buffer) return;
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const filter = ctx.createBiquadFilter();
  filter.type = kind === "water" ? "bandpass" : "lowpass";
  filter.frequency.value = kind === "water" ? 880 : kind === "wind" ? 420 : kind === "market" ? 1100 : 120;
  filter.Q.value = 0.45;
  const vol = kind === "water" ? 0.014 : kind === "wind" ? 0.02 : kind === "market" ? 0.016 : 0.05;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(vol, at + dur * 0.25);
  gain.gain.setValueAtTime(vol, at + dur * 0.75);
  gain.gain.linearRampToValueAtTime(0, at + dur);
  src.connect(filter);
  filter.connect(gain);
  gain.connect(dest);
  src.start(at);
}

function birdsong(at: number): void {
  const dest = bus();
  if (!ctx || !dest) return;
  const chirps = 2 + Math.floor(Math.random() * 3);
  for (let i = 0; i < chirps; i++) {
    const t = at + i * 0.22 + Math.random() * 0.06;
    const osc = ctx.createOscillator();
    osc.type = "sine";
    const base = 2400 + Math.random() * 900;
    osc.frequency.setValueAtTime(base, t);
    osc.frequency.exponentialRampToValueAtTime(base * 1.35, t + 0.07);
    osc.frequency.exponentialRampToValueAtTime(base * 0.92, t + 0.14);
    const gain = envelope(t, 0.02, 0.16, 0.016);
    if (!gain) continue;
    osc.connect(gain);
    gain.connect(dest);
    osc.start(t);
    osc.stop(t + 0.2);
  }
}

// ---- Composition -------------------------------------------------------
// D pentatonic （宮商角徵羽） across two octaves; original 64-step phrases
// with rests, varied by bar so the loop breathes instead of nagging.
const SCALE = [146.83, 164.81, 185.0, 220.0, 246.94, 293.66, 329.63, 369.99, 440.0, 493.88, 587.33, 659.25];
const CHORDS: number[][] = [
  [146.83, 220.0, 293.66],
  [130.81, 196.0, 261.63],
  [174.61, 261.63, 349.23],
  [196.0, 293.66, 392.0],
  [146.83, 185.0, 293.66],
  [164.81, 246.94, 329.63],
];
const PHRASE_A = [5, -1, 7, 5, 4, -1, 5, 2, 4, -1, 5, 7, 8, -1, 7, 5];
const PHRASE_B = [7, -1, 8, 7, 5, 4, -1, 4, 2, -1, 4, 5, 4, -1, -1, -1];
const PHRASE_C = [4, 5, -1, 7, 8, -1, 7, 5, 4, 2, -1, 2, 4, -1, 5, -1];
const PHRASE_D = [5, -1, -1, 4, 2, -1, 4, 5, 7, -1, 5, 4, 2, -1, -1, -1];
const PHRASES = [PHRASE_A, PHRASE_B, PHRASE_C, PHRASE_D];
const BATTLE_NOTES = [0, 0, 3, 0, 5, 3, 2, 3, 0, 0, 3, 5, 7, 5, 3, 2];

function scheduleStep(at: number, s: number): void {
  const bar = Math.floor(s / 16) % 4;
  const phrase = PHRASES[bar] ?? PHRASE_A;
  const note = phrase[s % 16] ?? -1;
  const freq = note >= 0 ? SCALE[note] : undefined;

  if (scene === "menu" || scene === "cultivate") {
    if (s % 16 === 0) {
      pad(CHORDS[Math.floor(s / 16) % CHORDS.length]!, at, 11, 0.03);
      ambience(at, 11, "water");
      ambience(at, 11, "wind");
    }
    if (s % 32 === 20) birdsong(at);
    if (freq) guqin(freq, at, 2.8, 0.14);
    if (s % 16 === 8) flute(SCALE[7]!, at, 3.4, 0.045);
    if (s % 16 === 12) flute(SCALE[5]!, at, 2.8, 0.04);
    if (scene === "cultivate" && bar === 2 && s % 16 === 0) erhu(SCALE[5]!, at, 5.5, 0.04);
    if (bar === 3 && s % 16 === 0) bell(SCALE[5]! * 2, at, 0.035);
  } else if (scene === "sect") {
    if (s % 16 === 0) {
      pad(CHORDS[Math.floor(s / 16) % CHORDS.length]!, at, 9, 0.05);
      bell(SCALE[0]! * 2, at, 0.06);
      ambience(at, 9, "wind");
    }
    if (s % 8 === 4) bell(SCALE[5]! * 2, at, 0.04);
    if (s % 4 === 0) guqin(SCALE[0]! / 2, at, 3.2, 0.12);
    if (freq && s % 2 === 0) guqin(freq, at, 2.2, 0.09);
    if (bar % 2 === 1 && s % 16 === 0) erhu(SCALE[4]!, at, 6, 0.045);
    if (s % 32 === 0) drum(at, 0.08);
  } else if (scene === "market") {
    if (s % 16 === 0) {
      pad(CHORDS[(Math.floor(s / 16) + 2) % CHORDS.length]!, at, 8, 0.028);
      ambience(at, 8, "market");
    }
    if (freq) pipa(freq, at, 0.075);
    if (s % 8 === 6) woodblock(at, 0.04);
    if (s % 16 === 8) flute(SCALE[8]!, at, 2.2, 0.035, true);
    if (s % 4 === 2) drum(at, 0.045, false);
  } else if (scene === "explore") {
    if (s % 16 === 0) {
      pad(CHORDS[Math.floor(s / 16) % CHORDS.length]!, at, 8, 0.03);
      ambience(at, 8, "wind");
    }
    if (s % 32 === 12) birdsong(at);
    if (s % 4 === 0) drum(at, 0.11);
    if (s % 4 === 2) drum(at, 0.055, false);
    if (freq) guqin(freq, at, 1.8, 0.11);
    if (s % 16 === 4) flute(SCALE[7]!, at, 2.6, 0.04, true);
  } else if (scene === "tribulation") {
    // Dedicated tribulation score: heartbeat drums under tense bowed
    // strings, a low bianzhong toll each bar, distant thunder and wind.
    // Tension rises across the 64-step form, then releases — pacing
    // that sits under the bolt warnings without masking shield cues.
    if (s % 16 === 0) {
      pad([146.83, 174.61, 220.0], at, 6, 0.055);
      bell(146.83, at, 0.05);
      ambience(at, 6, "thunder");
      ambience(at, 6, "wind");
    }
    // Heartbeat: lub-dub every two steps, stronger in later bars.
    if (s % 2 === 0) {
      drum(at, 0.09 + bar * 0.015);
      drum(at + 0.16, 0.055 + bar * 0.01);
    }
    if (s % 2 === 0) erhu(SCALE[s % 8 === 0 ? 3 : 0]!, at, 0.55, 0.032 + bar * 0.006);
    if (bar >= 2 && s % 4 === 2) erhu(SCALE[7]!, at, 0.4, 0.028);
    if (s % 16 === 10 && freq) guqin(freq, at, 1.6, 0.08);
    if (s % 32 === 24) flute(SCALE[5]!, at, 2.4, 0.03);
  } else {
    // Battle: faster drums and bowed strings, still acoustic in spirit.
    if (s % 2 === 0) drum(at, 0.15);
    if (s % 8 === 4) drum(at, 0.09, false);
    const bn = BATTLE_NOTES[s % BATTLE_NOTES.length] ?? 0;
    erhu(SCALE[bn]! * 2, at, 0.34, 0.045);
    if (s % 4 === 0) pipa(SCALE[bn]! * 2, at, 0.06);
    if (s % 16 === 0) pad([146.83, 174.61, 220.0], at, 4.5, 0.04);
  }
}

function stepDuration(): number {
  switch (scene) {
    case "battle": return 0.3;
    case "tribulation": return 0.42;
    case "explore": return 0.44;
    case "market": return 0.46;
    case "sect": return 0.62;
    default: return 0.85;
  }
}

function startScheduler(): void {
  if (!ctx || scheduler) return;
  nextNoteAt = ctx.currentTime + 0.1;
  scheduler = setInterval(() => {
    if (!ctx || document.hidden || !settings.musicOn) return;
    while (nextNoteAt < ctx.currentTime + 1.2) {
      scheduleStep(nextNoteAt, step);
      step += 1;
      nextNoteAt += stepDuration();
    }
  }, 250);
}

function stopScheduler(): void {
  if (scheduler) clearInterval(scheduler);
  scheduler = null;
}

// ---- Sound effects -----------------------------------------------------

function tone(
  freq: number,
  at: number,
  dur: number,
  vol: number,
  type: OscillatorType = "sine",
  slideTo?: number,
): void {
  if (!ctx || !sfxGain) return;
  const osc = ctx.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, at);
  if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, at + dur);
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(vol, at + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  osc.connect(gain);
  gain.connect(sfxGain);
  osc.start(at);
  osc.stop(at + dur + 0.05);
}

function thunderSfx(at: number, vol = 0.16): void {
  if (!ctx || !sfxGain) return;
  const buffer = noiseBuffer(0.9, true);
  if (!buffer) return;
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.setValueAtTime(900, at);
  filter.frequency.exponentialRampToValueAtTime(90, at + 0.8);
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(vol, at + 0.03);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.9);
  src.connect(filter);
  filter.connect(gain);
  gain.connect(sfxGain);
  src.start(at);
  tone(72, at, 0.7, vol * 0.7, "sine", 38);
}

export function playSfx(name: SfxName): void {
  if (!settings.sfxOn) return;
  const ac = ensureContext();
  if (!ac) return;
  const now = ac.currentTime;
  switch (name) {
    case "click": {
      if (now - lastClickAt < 0.07) return;
      clickPitch = now - lastClickAt < 0.35 ? Math.min(clickPitch + 1, 6) : 0;
      lastClickAt = now;
      tone(660 * Math.pow(1.06, clickPitch), now, 0.09, 0.1, "triangle");
      break;
    }
    case "cultivate":
      tone(523.25, now, 0.35, 0.12);
      tone(783.99, now + 0.07, 0.4, 0.09);
      break;
    case "shield":
      tone(392, now, 0.32, 0.1, "triangle", 587.33);
      tone(1174.66, now + 0.03, 0.22, 0.045);
      break;
    case "rumble":
      // Distant warning rumble before a bolt falls — audible, not startling.
      thunderSfx(now, 0.045);
      break;
    case "thunder":
      if (now - lastThunderAt < 0.35) return;
      lastThunderAt = now;
      thunderSfx(now, 0.15);
      break;
    case "breakthrough":
    case "ceremony": {
      // Ritual sting: drum, rising pentatonic run, bianzhong bell and a
      // soft choir-like pad resolving the phrase.
      drum(now, 0.18, true, sfxGain);
      [293.66, 369.99, 440.0, 587.33, 739.99].forEach((f, i) => {
        tone(f, now + i * 0.13, 0.9, 0.14, "triangle");
      });
      bell(1174.66, now + 0.62, 0.09, sfxGain);
      pad([293.66, 440.0, 587.33], now + 0.55, 2.4, 0.035, sfxGain);
      break;
    }
    case "fail":
      drum(now, 0.14, true, sfxGain);
      tone(220, now, 0.9, 0.1, "triangle", 146.83);
      tone(174.61, now + 0.18, 1.0, 0.07, "sine", 130.81);
      break;
    case "item":
      tone(987.77, now, 0.22, 0.11, "triangle");
      tone(1318.51, now + 0.09, 0.3, 0.09, "triangle");
      break;
    case "hit":
      tone(180, now, 0.16, 0.18, "sawtooth", 70);
      tone(1200, now, 0.06, 0.05, "square");
      break;
    case "flee":
      tone(440, now, 0.35, 0.11, "sine", 880);
      tone(660, now + 0.12, 0.35, 0.09, "sine", 1320);
      break;
    case "reward":
      [659.25, 783.99, 1046.5].forEach((f, i) => tone(f, now + i * 0.1, 0.45, 0.12, "triangle"));
      break;
  }
}
