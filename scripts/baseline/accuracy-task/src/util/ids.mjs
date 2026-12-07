let next = 1;

/** A new id like "ord-7"; ids only grow within one process. */
export function newId(prefix) {
  return `${prefix}-${next++}`;
}

export function resetIds() {
  next = 1;
}
