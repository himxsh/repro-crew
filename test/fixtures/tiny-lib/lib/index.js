export function add(a, b) {
  return a + b;
}

export function double(list) {
  return list.map((n) => n * 2);
}

// BUG: indexOf returns 0 for the first element, and 0 > 0 is false.
export function hasTag(tags, tag) {
  return tags.indexOf(tag) > 0;
}

export function requireTag(tags, tag) {
  if (!hasTag(tags, tag)) {
    throw new TypeError(`hasTag returned false for tag ${tag}`);
  }
}

// The library's own name, in a string: a line a patch does not add must not be blamed.
export const NAME = "tiny-lib";
