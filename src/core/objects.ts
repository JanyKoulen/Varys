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

/** "a cat", "an apple", "a cell phone", or with a count, "2 cups". */
export function objectWords(name: string, count = 1): string {
  const words = spoken[name] ?? name.replaceAll("_", " ");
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
