/** What Varys does once running, by sense, for the lines `varys start` prints. */
export interface Senses {
  hears: string[];
  sees: string[];
  speaks: string[];
  answers: string[];
}

export function noSenses(): Senses {
  return { hears: [], sees: [], speaks: [], answers: [] };
}

export interface BannerParts {
  senses: Senses;
  consoleUrl: string;
  phoneUrls: readonly string[];
  /** What macOS doesn't let Varys's chats do, and how to allow it; undefined when all is well. */
  mac?: string;
  folder: string;
  projects: number;
  trace: string;
  /** Whether the user can talk to Varys now. */
  talks: boolean;
  /** Which commit runs and how far behind the newest it is; undefined outside a git checkout. */
  version?: string;
  /** How many `!` lines were printed above, each something that is off. */
  problems: number;
}

const labelWidth = 10;

function row(label: string, values: readonly string[]): string[] {
  const head = `  ${`${label}:`.padEnd(labelWidth)}`;
  const pad = " ".repeat(head.length);
  return values.map((value, index) => `${index === 0 ? head : pad}${value}`);
}

/**
 * What `varys start` prints once Varys runs: what it hears, sees and says, and who answers,
 * one thing per line, then where things are, then what to do next, last, where it is seen.
 */
export function startBanner(parts: BannerParts): string[] {
  const { senses } = parts;
  const or = (values: readonly string[]) => (values.length === 0 ? ["off"] : values);
  const lines = [
    "Varys is running.",
    ...(parts.version === undefined ? [] : row("Version", [parts.version])),
    ...row("Hears", or(senses.hears)),
    ...row("Sees", or(senses.sees)),
    ...row("Speaks", or(senses.speaks)),
    ...row("Answers", or(senses.answers)),
    ...row("Console", [`${parts.consoleUrl}  (open it on this computer)`]),
    ...parts.phoneUrls.flatMap((url) => row("Phones", [`${url}  (pair a phone from the console)`])),
    ...(parts.mac === undefined ? [] : row("Mac", [parts.mac])),
    ...row("Folder", [`${parts.folder}  (routines, profile, general sessions)`]),
    ...row("Projects", [
      `${parts.projects}, listed in projects.md there; requests about one run in its folder`,
    ]),
    ...row("Trace", [`${parts.trace}  (\`varys trace\` prints the last conversation)`]),
    "",
  ];
  if (parts.problems > 0) {
    lines.push(
      `${parts.problems === 1 ? "One thing is" : `${parts.problems} things are`} off: see the ! lines above, or run \`varys doctor\`.`,
    );
  }
  lines.push(
    parts.talks
      ? "Say “Hey Varys” to talk to it. To watch what it does, run `varys` in another terminal."
      : "To watch what it does, run `varys` in another terminal.",
    "Ctrl+C stops Varys.",
  );
  return lines;
}
