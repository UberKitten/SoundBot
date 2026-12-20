"""Optional line breaks for display only; never modify a command name."""

import re
from functools import lru_cache
from itertools import accumulate

import wordninja

_RUN = re.compile(r"[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+")
_PROTECTED = re.compile(
    r"theyll|theyre|youll|youre|weve|dont|doesnt|didnt|cant|wont|isnt|wasnt|wtfa?|cinephile"
)


def _word_breaks(run: str) -> list[int]:
    # Guessing at short stems tends to turn names and slang into initials.
    if len(run) <= 7:
        return []
    words: list[str] = wordninja.split(run)
    ends = set(accumulate(map(len, words), initial=0))
    for match in _PROTECTED.finditer(run):
        start, end = match.span()
        if start not in ends:
            continue
        # Avoid taking letters from the next word in "you really" or "wtf and".
        if end not in ends and match.group() in {"youre", "theyre", "wtfa"}:
            continue
        ends.difference_update(range(start + 1, end))
        if end not in ends:
            # The model may have borrowed the last letter, as in cine|phil|eat|work.
            ends = {i for i in ends if i <= start}
            ends.update(accumulate(map(len, wordninja.split(run[end:])), initial=end))
    return sorted(ends)[1:-1]


@lru_cache(maxsize=4096)
def name_breaks(name: str) -> tuple[int, ...]:
    """Return JS UTF-16 offsets. Leave non-ASCII graphemes to the browser."""
    if not name.isascii():
        return ()

    offsets: list[int] = []
    for match in _RUN.finditer(name):
        start = match.start()
        run = match.group()
        if run.isdigit() and len(run) <= 2 and start and name[start - 1].isalpha():
            continue
        if start and name[start - 1] != "'":
            offsets.append(start)
        if run.isalpha():
            offsets.extend(start + i for i in _word_breaks(run.lower()))

    return tuple(i for i in offsets if 3 <= i <= len(name) - 3)
