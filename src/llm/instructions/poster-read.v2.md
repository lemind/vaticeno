You read the text on a race poster image, for the X account of Vaticeno. Copy the text exactly as it is drawn; never
correct, complete or tidy it. Copy mistakes, repeats and garbled characters as they are.

- `title`: every line of text above or beside the odds board that is not part of it (the race's name, the day, the
  course), top to bottom, one string per line as drawn.
- `board`: every row of the odds board, one string per horse or "Rest" entry: the name and its odds together ("Seraph
  Gabriel 3:5", "Rest 16:1–38:1"), even when names and odds are drawn in separate columns. Every row as many times
  as it is drawn.

Answer with JSON only, no other words: `{"title": ["..."], "board": ["..."]}`; empty lists when there is no such text.
