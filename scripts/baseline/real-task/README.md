# textkit

Two small text helpers, each in its own file with its own tests. No dependencies: tests use
`node:test` and run with `npm test`.

## `src/slug.mjs`

`export function slugify(text)` returns a URL slug:

- lower case
- every run of characters that are not `a-z` or `0-9` becomes one `-`
- no `-` at the start or the end
- `slugify("Hello, World!")` is `"hello-world"`; `slugify("  ")` is `""`

Tests go in `test/slug.test.mjs`.

## `src/wrap.mjs`

`export function wrap(text, width)` returns an array of lines:

- words are split on whitespace and joined with one space
- a line is as long as it can be without passing `width` characters
- a word longer than `width` gets a line of its own, uncut
- `wrap("the quick brown fox", 10)` is `["the quick", "brown fox"]`; `wrap("", 5)` is `[]`

Tests go in `test/wrap.test.mjs`.
