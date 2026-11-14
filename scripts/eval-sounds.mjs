// Measures how well Varys hears everyday sounds, with real recordings and the real model.
//
//   npm run build
//   node scripts/eval-sounds.mjs CLIPS [--models DIR] [--limit N] [--rooms-only | --sounds-only]
//     [--wait-for NAME,...] [--under ROOM,...]
//
// CLIPS holds two folders of recordings in any format ffmpeg reads:
//   sounds/<event>/   a sound that should fire <event>, e.g. sounds/knock/*.wav
//   rooms/<name>/     everyday noise that should fire nothing, e.g. rooms/vacuum_cleaner/*.wav
// Each room is played for three minutes, or all of it when longer, and every event it fires is
// a false alarm. Each sound is played once in a quiet room and once over a room's noise, after
// a minute of that noise; `--under music` plays them all over that room, e.g. to see how many
// real knocks are still heard while a song plays. A sound outside Varys's own list, e.g.
// sounds/vacuum_cleaner, is waited for by name.
// Public clips work well, such as ESC-50 (github.com/karolpiczak/ESC-50); keep them out of the
// repo. Needs ffmpeg and the sound model (`varys setup` downloads it).
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { evaluateRoom, evaluateSound, summarize } from "../dist/voice/sound-eval.js";
import { loadSoundTagger } from "../dist/voice/sounds.js";

const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const folder = args.find((arg, i) => !arg.startsWith("--") && !args[i - 1]?.startsWith("--"));
if (folder === undefined) {
  console.error("usage: node scripts/eval-sounds.mjs CLIPS [--models DIR] [--limit N]");
  process.exit(1);
}
const home = process.env.VARYS_HOME || join(homedir(), ".varys");
const models = option("--models") ?? join(home, "models");
const limit = Number(option("--limit") ?? Number.POSITIVE_INFINITY);

/** Any audio file as 16 kHz, one channel, 16 bit. */
function decode(file) {
  const raw = execFileSync(
    "ffmpeg",
    ["-loglevel", "error", "-i", file, "-f", "s16le", "-ac", "1", "-ar", "16000", "-"],
    { maxBuffer: 1 << 30 },
  );
  return new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
}

function groups(dir) {
  let names;
  try {
    names = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return names
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const files = readdirSync(join(dir, entry.name))
        .filter((file) => !file.startsWith("."))
        .sort()
        .slice(0, limit);
      const clips = files.map((file) => ({
        name: file,
        samples: decode(join(dir, entry.name, file)),
      }));
      return { name: entry.name, clips };
    })
    .filter((group) => group.clips.length > 0)
    .sort((left, right) => left.name.localeCompare(right.name));
}

const tagger = await loadSoundTagger(models);
const settings = {};
const rooms = groups(join(folder, "rooms"));
const sounds = groups(join(folder, "sounds"));
const under = (option("--under") ?? "").split(",").filter(Boolean);
for (const name of under) {
  if (!rooms.some((room) => room.name === name)) {
    console.error(`no room called ${name} in ${join(folder, "rooms")}`);
    process.exit(1);
  }
}
/** Seconds of 16 kHz audio in a room's clips. */
const length = (room) => room.clips.reduce((sum, clip) => sum + clip.samples.length, 0) / 16_000;
const started = Date.now();

// --wait-for microwave_oven,music: rooms are also played while those are waited for, as
// with `varys when`, except in a room of that very sound.
const waitFor = (option("--wait-for") ?? "").split(",").filter(Boolean);
const roomResults = args.includes("--sounds-only")
  ? []
  : rooms.map((room) =>
      evaluateRoom(
        room.name,
        room.clips,
        tagger,
        { ...settings, wanted: () => waitFor.filter((name) => name !== room.name) },
        Math.max(180, length(room)),
      ),
    );
const soundResults = [];
if (!args.includes("--rooms-only")) {
  let turn = 0;
  for (const sound of sounds) {
    // Never the sound's own noise under it, e.g. a vacuum cleaner under a vacuum cleaner.
    const beds = rooms.filter(
      (room) => room.name !== sound.name && (under.length === 0 || under.includes(room.name)),
    );
    for (const clip of sound.clips) {
      // A sound outside Varys's own list is listened for while something waits for it.
      const waiting = { ...settings, wanted: () => [sound.name] };
      soundResults.push(evaluateSound(sound.name, clip, tagger, waiting));
      const room = beds[turn % Math.max(1, beds.length)];
      if (room !== undefined) {
        // Each time a different part of the room's noise, about a minute further on.
        const from = (Math.floor(turn / beds.length) * 61) % Math.max(1, length(room));
        soundResults.push(evaluateSound(sound.name, clip, tagger, waiting, { ...room, from }));
      }
      turn += 1;
    }
  }
}

console.log(summarize(roomResults, soundResults));
console.log(`\n(${Math.round((Date.now() - started) / 1000)} s)`);
