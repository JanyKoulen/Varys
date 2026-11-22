/** "a", "a and b", "a, b and c"; with `last` "or", "a, b or c". */
export function listed(names: readonly string[], last: "and" | "or" = "and"): string {
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} ${last} ${names.at(-1)}`;
}

/**
 * A device's name inside a sentence: "this computer" for "This computer", while a name of its
 * own, such as "Kitchen speaker" or "Sam's iPhone", stays as it is.
 */
export function deviceInSentence(name: string): string {
  return name.replace(/^This /, "this ");
}
