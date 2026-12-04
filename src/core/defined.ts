// Optional values are passed on as they are. Where a property must be left out rather than set
// to `undefined` (an object spread over defaults, a process's environment), `defined` leaves out
// the ones that are undefined, in place of one `...(value === undefined ? {} : { value })` each.

/** `T` with each property that may be undefined made optional instead, and the rest as is. */
export type Defined<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

/**
 * The properties of `object` that aren't undefined, in the same order, e.g.
 * `{ name, ...defined({ folder, note }) }`.
 */
export function defined<T extends object>(object: T): Defined<T> {
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(object)) {
    if (value !== undefined) kept[key] = value;
  }
  return kept as Defined<T>;
}
