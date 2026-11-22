// Varys type-checks with `exactOptionalPropertyTypes`: an optional property may be left out, but
// not set to `undefined`. Passing on values that may be missing would mean one
// `...(value === undefined ? {} : { value })` per property; `defined` says it once.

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
