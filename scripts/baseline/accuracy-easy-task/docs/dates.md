# Dates

- A day is a string `YYYY-MM-DD` and always means that day in UTC.
- `eachDay(start, end)` lists every day from `start` to `end`, **both included**. `eachDay(d, d)` is `[d]`.
  When `end` is before `start` it is `[]`.
- `dayOf(timestamp)` gives the day a millisecond timestamp falls on.
