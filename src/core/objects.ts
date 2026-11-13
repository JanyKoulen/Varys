import { customEventNamePattern } from "./events.js";

/**
 * The everyday things a camera can notice besides people, e.g. `cat`, `car` or `cell_phone`:
 * the other 79 of the 80 kinds in the COCO dataset the camera model was trained on, in COCO's
 * order. People have their own events, `person_entered` and `person_left`.
 */
export const objectNames: readonly string[] = [
  "bicycle",
  "car",
  "motorcycle",
  "airplane",
  "bus",
  "train",
  "truck",
  "boat",
  "traffic_light",
  "fire_hydrant",
  "stop_sign",
  "parking_meter",
  "bench",
  "bird",
  "cat",
  "dog",
  "horse",
  "sheep",
  "cow",
  "elephant",
  "bear",
  "zebra",
  "giraffe",
  "backpack",
  "umbrella",
  "handbag",
  "tie",
  "suitcase",
  "frisbee",
  "skis",
  "snowboard",
  "sports_ball",
  "kite",
  "baseball_bat",
  "baseball_glove",
  "skateboard",
  "surfboard",
  "tennis_racket",
  "bottle",
  "wine_glass",
  "cup",
  "fork",
  "knife",
  "spoon",
  "bowl",
  "banana",
  "apple",
  "sandwich",
  "orange",
  "broccoli",
  "carrot",
  "hot_dog",
  "pizza",
  "donut",
  "cake",
  "chair",
  "couch",
  "potted_plant",
  "bed",
  "dining_table",
  "toilet",
  "tv",
  "laptop",
  "mouse",
  "remote",
  "keyboard",
  "cell_phone",
  "microwave",
  "oven",
  "toaster",
  "sink",
  "refrigerator",
  "book",
  "clock",
  "vase",
  "scissors",
  "teddy_bear",
  "hair_drier",
  "toothbrush",
];

/** Names said differently from how COCO writes them, e.g. its `mouse` is a computer mouse. */
const spoken: Record<string, string> = {
  mouse: "computer mouse",
  remote: "remote control",
  tv: "TV",
  hair_drier: "hair dryer",
  sports_ball: "ball",
};

/** Plurals that don't just add -s or -es. */
const irregular: Record<string, string> = {
  sheep: "sheep",
  skis: "skis",
  scissors: "scissors",
  knife: "knives",
  mouse: "mice",
};

/** "cat", "cell phone", "computer mouse". */
export function objectNoun(name: string): string {
  return spoken[name] ?? name.replaceAll("_", " ");
}

/** "a cat", "an apple", "a cell phone", or with a count, "2 cups". */
export function objectWords(name: string, count = 1): string {
  const words = objectNoun(name);
  if (count === 1) return `${/^[aeiou]/.test(words) ? "an" : "a"} ${words}`;
  return `${count} ${plural(words)}`;
}

function plural(words: string): string {
  const last = words.split(" ").at(-1) ?? words;
  const head = words.slice(0, words.length - last.length);
  const known = irregular[last];
  if (known !== undefined) return `${head}${known}`;
  return /(s|sh|ch|x)$/.test(words) ? `${words}es` : `${words}s`;
}

/** Something coming into view, or the last of it leaving. */
export type ObjectChange = "appeared" | "gone";

/** The event for a change, e.g. `cat_appeared` or `car_gone`. */
export function objectEventName(name: string, change: ObjectChange): string {
  return `${name}_${change}`;
}

/** The thing and change an event name stands for, e.g. `cat` and `appeared` for `cat_appeared`. */
export function objectEvent(event: string): { name: string; change: ObjectChange } | undefined {
  const match = /^([a-z_]+)_(appeared|gone)$/.exec(event);
  const name = match?.[1];
  if (name === undefined || !objectNames.includes(name)) return undefined;
  return { name, change: match?.[2] as ObjectChange };
}

/** What waiting for an event looks out for, e.g. "a cat coming into view". */
export function objectEventWords(event: string): string | undefined {
  const known = objectEvent(event);
  if (known === undefined) return undefined;
  return known.change === "appeared"
    ? `${objectWords(known.name)} coming into view`
    : `the last ${objectNoun(known.name)} leaving the view`;
}

/** The data of an object event the camera sent, e.g. "2 in view, 81% sure". */
export function objectSighting(count: number, score: number): string {
  return `${count} in view, ${Math.round(score * 100)}% sure`;
}

/**
 * How many are in view and how sure the camera was, from an object event's data; undefined for
 * any other text, which may come from anyone.
 */
export function readObjectSighting(
  data: string | undefined,
): { count: number; sure: string } | undefined {
  const match = /^(\d{1,3}) in view, (\d{1,3}% sure)$/.exec(data ?? "");
  if (match === null) return undefined;
  return { count: Number(match[1]), sure: match[2] as string };
}

/**
 * What a camera's object event says happened, e.g. "saw a cat come into view" with the detail
 * "2 in view, 81% sure"; undefined for an event that isn't one.
 */
export function objectEventText(
  name: string,
  data: string | undefined,
): { text: string; detail?: string } | undefined {
  const known = objectEvent(name);
  if (known === undefined) return undefined;
  if (known.change === "gone")
    return { text: `saw the last ${objectNoun(known.name)} leave the view` };
  const sighting = readObjectSighting(data);
  return {
    text: `saw ${objectWords(known.name)} come into view`,
    ...(sighting === undefined ? {} : { detail: `${sighting.count} in view, ${sighting.sure}` }),
  };
}

/**
 * Object events that share a word with `event`, for a name that isn't one: `phone_appeared`
 * is near `cell_phone_appeared`, and `table_gone` near `dining_table_gone`.
 */
export function nearObjectEvents(event: string, count = 3): string[] {
  if (!customEventNamePattern.test(event) || objectEvent(event) !== undefined) return [];
  const change: ObjectChange = /_(gone|left|leaves|leaving)$/.test(event) ? "gone" : "appeared";
  const words = new Set(
    event
      .replace(/_(appeared|appears|arrived|arrives|seen|gone|left|leaves|leaving)$/, "")
      .split(/[_-]/)
      .filter((word) => word.length > 1)
      // "cats" is a cat.
      .flatMap((word) => (word.endsWith("s") ? [word, word.slice(0, -1)] : [word])),
  );
  return objectNames
    .map((name) => ({ name, shared: name.split("_").filter((word) => words.has(word)).length }))
    .filter((entry) => entry.shared > 0)
    .sort((left, right) => right.shared - left.shared || left.name.length - right.name.length)
    .slice(0, count)
    .map((entry) => objectEventName(entry.name, change));
}
