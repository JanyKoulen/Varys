/**
 * Where a hand-edited JSON file goes wrong, and how, in words a person fixes it by: the line and
 * column, what is there, and what JSON wants instead. `JSON.parse` only says "Unexpected token",
 * often without saying where. Files such as config.json are edited by hand, where a comma after
 * the last item, a comment or single quotes are the usual slips.
 */
export interface JsonMistake {
  /** From 1. */
  line: number;
  /** From 1, in characters. */
  column: number;
  /** What is wrong there, e.g. 'a comma before "]"; JSON has no comma after the last item'. */
  problem: string;
}

class Mistake extends Error {
  readonly at: number;
  readonly problem: string;
  constructor(at: number, problem: string) {
    super(problem);
    this.at = at;
    this.problem = problem;
  }
}

const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const word = /[A-Za-z_$][\w$]*/y;

/** The first mistake in `text`, or undefined when it is valid JSON. */
export function findJsonMistake(text: string): JsonMistake | undefined {
  let i = 0;
  const fail = (problem: string, at = i): never => {
    throw new Mistake(at, problem);
  };
  const shown = (at: number) => {
    const char = text[at];
    if (char === undefined) return "the end of the file";
    word.lastIndex = at;
    const found = word.exec(text)?.[0];
    return found === undefined ? JSON.stringify(char) : found;
  };

  const space = () => {
    while (i < text.length) {
      const char = text[i];
      if (char === " " || char === "\t" || char === "\n" || char === "\r") i += 1;
      else if (char === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
        fail("a comment; JSON has no comments, so take it out");
      } else return;
    }
  };

  const string = () => {
    const start = i;
    i += 1;
    while (i < text.length) {
      const char = text[i];
      if (char === '"') {
        i += 1;
        return;
      }
      if (char === "\n" || char === "\r")
        fail("a line break inside quotes; close the quotes first");
      if (char === "\\") {
        const next = text[i + 1];
        if (next === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) i += 6;
        else if (next !== undefined && '"\\/bfnrt'.includes(next)) i += 2;
        else fail("a backslash JSON doesn't know; write \\\\ for one backslash");
      } else i += 1;
    }
    fail("quotes that never close", start);
  };

  const value = (): void => {
    space();
    const char = text[i];
    if (char === "{") {
      object();
      return;
    }
    if (char === "[") {
      array();
      return;
    }
    if (char === '"') {
      string();
      return;
    }
    if (char === "'") fail("single quotes; JSON needs double quotes");
    number.lastIndex = i;
    const digits = number.exec(text)?.[0];
    if (digits !== undefined) {
      i += digits.length;
      return;
    }
    for (const literal of ["true", "false", "null"]) {
      if (text.startsWith(literal, i)) {
        i += literal.length;
        return;
      }
    }
    if (char === undefined) fail("the file ends too early; a closing } or ] is missing");
    word.lastIndex = i;
    if (word.exec(text) !== null) fail(`${shown(i)} without quotes; text goes in double quotes`);
    fail(`${shown(i)} where a value should be`);
  };

  /** After an item: a comma and another, or the end. Says so when the comma is the last thing. */
  const next = (close: "}" | "]", what: string): boolean => {
    space();
    const char = text[i];
    if (char === close) {
      i += 1;
      return false;
    }
    if (char === ",") {
      const comma = i;
      i += 1;
      space();
      if (text[i] === close) {
        fail(
          `a comma before "${close}"; JSON has no comma after the last item, so take it out`,
          comma,
        );
      }
      return true;
    }
    if (char === undefined) fail(`the file ends too early; a closing ${close} is missing`);
    fail(
      `${shown(i)} where a comma or "${close}" should be; is a comma missing between two ${what}?`,
    );
    return false;
  };

  const object = () => {
    i += 1;
    space();
    if (text[i] === "}") {
      i += 1;
      return;
    }
    do {
      space();
      const char = text[i];
      if (char === "'") fail("single quotes; JSON needs double quotes");
      if (char !== '"') {
        word.lastIndex = i;
        if (word.exec(text) !== null) {
          fail(`the name ${shown(i)} without quotes; names go in double quotes`);
        }
        fail(`${shown(i)} where a name in double quotes should be`);
      }
      string();
      space();
      if (text[i] !== ":") fail(`${shown(i)} where a ":" should be, after the name`);
      i += 1;
      value();
    } while (next("}", "settings"));
  };

  const array = () => {
    i += 1;
    space();
    if (text[i] === "]") {
      i += 1;
      return;
    }
    do value();
    while (next("]", "items"));
  };

  try {
    value();
    space();
    if (i < text.length) fail(`${shown(i)} after the end; everything goes inside the outer { }`);
    return undefined;
  } catch (error) {
    if (!(error instanceof Mistake)) throw error;
    const before = text.slice(0, error.at);
    const line = before.split("\n").length;
    const column = error.at - (before.lastIndexOf("\n") + 1) + 1;
    return { line, column, problem: error.problem };
  }
}

/**
 * Why `name` isn't valid JSON, for a person: where, what, and the line itself with a mark under
 * the spot. Falls back to `JSON.parse`'s own reason when no mistake is found.
 */
export function jsonMistakeWords(name: string, text: string, parseError: string): string {
  const mistake = findJsonMistake(text);
  if (mistake === undefined) return `${name} is not valid JSON: ${parseError}`;
  const shown = (text.split("\n")[mistake.line - 1] ?? "").replace(/\r$/, "");
  // Long lines are cut to the part around the mistake.
  const from = Math.max(0, mistake.column - 60);
  const piece = shown.slice(from, from + 100);
  const mark = piece.slice(0, mistake.column - 1 - from).replace(/[^\t]/g, " ");
  return [
    `${name} is not valid JSON, on line ${mistake.line}, column ${mistake.column}: ${mistake.problem}.`,
    `  ${piece}`,
    `  ${mark}^`,
  ].join("\n");
}
