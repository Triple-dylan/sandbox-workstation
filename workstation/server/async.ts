// Small helpers for lists whose test or step waits on the database. They run one item at a time,
// in order, so a long list never opens many queries at once.

/** The items that pass the test, in their order. */
export async function keep<T>(
  items: Iterable<T>,
  test: (item: T) => Promise<unknown> | unknown,
): Promise<T[]> {
  const kept: T[] = [];
  for (const item of items) if (await test(item)) kept.push(item);
  return kept;
}

/** Whether any item passes the test; stops at the first that does. */
export async function some<T>(
  items: Iterable<T>,
  test: (item: T) => Promise<unknown> | unknown,
): Promise<boolean> {
  for (const item of items) if (await test(item)) return true;
  return false;
}

/** Each item's result, in order. */
export async function each<T, U>(
  items: Iterable<T>,
  step: (item: T) => Promise<U> | U,
): Promise<U[]> {
  const out: U[] = [];
  for (const item of items) out.push(await step(item));
  return out;
}
