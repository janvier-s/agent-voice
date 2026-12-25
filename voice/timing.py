"""Real word timing: put the word boundaries an engine reports onto the words of the transcript.

No guessing from word counts: a line gets word starts only when the engine said where its words
begin (Edge word boundary events, Piper phoneme alignments). Every list returned here has one
start, in seconds from the start of its sentence's audio, per `line.split()` word. Standard
library only, because piper_synth.py imports it under Piper's own Python.
"""
import bisect
import re


def normalized(word):
    """Letters and digits only, lowercase: how engine and transcript words are compared."""
    return re.sub(r"[\W_]+", "", str(word).lower())


class Aligner:
    """Matches boundary words, in speech order, to the words of `lines`."""

    WINDOW = 160  # characters searched ahead of the last match

    def __init__(self, lines):
        self.lines = list(lines)
        self.starts = [[None] * len(line.split()) for line in self.lines]
        chars = []
        owners = []
        self._word_starts = set()
        for li, line in enumerate(self.lines):
            for wi, word in enumerate(line.split()):
                norm = normalized(word)
                if norm:
                    self._word_starts.add(len(chars))
                for c in norm:
                    chars.append(c)
                    owners.append((li, wi))
        self._text = "".join(chars)
        self._owners = owners
        self._pos = 0

    def feed(self, seconds, word):
        """Record that `word` starts at `seconds`. Returns (line, word index) or None."""
        norm = normalized(word)
        if not norm:
            return None
        end = min(len(self._text), self._pos + self.WINDOW + len(norm))
        found = [m.start() for m in re.finditer(re.escape(norm), self._text[self._pos:end])]
        if not found:
            return None
        starts = [self._pos + f for f in found]
        at = next((s for s in starts if s in self._word_starts), starts[0])
        li, wi = self._owners[at]
        if self.starts[li][wi] is None:
            self.starts[li][wi] = float(seconds)
        self._pos = at + len(norm)
        return li, wi


def fill(starts):
    """Give every word a start: a word no boundary landed on shares the next known start (or the
    previous one at the end), so a highlight never runs ahead. None if nothing is known."""
    known = [s for s in starts if s is not None]
    if not known:
        return None
    out = list(starts)
    following = None
    for i in range(len(out) - 1, -1, -1):
        if out[i] is None:
            out[i] = following
        else:
            following = out[i]
    previous = known[0]
    for i, value in enumerate(out):
        if value is None:
            out[i] = previous
        previous = out[i]
    # Boundaries arrive in order, but keep the list monotonic in any case.
    for i in range(1, len(out)):
        out[i] = max(out[i], out[i - 1])
    return out


def relative(starts, offset):
    """`starts` (absolute seconds) relative to a sentence starting at `offset`, rounded to ms."""
    if starts is None:
        return None
    return [round(max(0.0, s - offset), 3) for s in starts]


def spread(counts, engine_starts):
    """Starts for transcript words from engine word starts. `counts[i]` is how many engine words
    transcript word i is spoken as ("42" is two: forty two; "-" is none and shares the next
    word's start). When the totals disagree the engine words are spread over the transcript
    words in proportion, still anchored to real boundaries."""
    if not engine_starts or not counts:
        return None
    total = sum(counts)
    scale = len(engine_starts) / total if total else 0.0
    out = []
    k = 0
    for count in counts:
        index = min(len(engine_starts) - 1, int(round(k * scale)))
        out.append(round(float(engine_starts[index]), 3))
        k += count
    return out


# Piper phoneme ids: padding, beginning and end of sentence carry no word.
_SILENT_PHONEMES = {"_", "^", "$"}
_PUNCTUATION = set(".,;:!?\u00a1\u00bf\u2014\u2013-\u2026\"'()[]\u00ab\u00bb\u201c\u201d")


def phoneme_word_starts(alignments, sample_rate):
    """Engine word starts (seconds) from Piper phoneme alignments: [(phoneme, samples), ...] for
    all chunks of one sentence, in order. A word starts at the first sounding phoneme after a
    space or a chunk boundary (marked by phoneme None)."""
    starts = []
    samples = 0
    after_space = True
    for phoneme, count in alignments:
        if phoneme is None or phoneme == " ":
            after_space = True
        elif phoneme in _SILENT_PHONEMES or phoneme in _PUNCTUATION:
            pass
        elif after_space:
            starts.append(round(samples / sample_rate, 3))
            after_space = False
        samples += count or 0
    return starts


def timed_word_starts(phonemes):
    """Engine word starts (seconds) from phonemes that carry their own start time, as Kokoro's
    [(phoneme, start), ...] for one sentence: a word starts at its first sounding phoneme."""
    starts = []
    after_space = True
    for phoneme, start in phonemes:
        if phoneme is None or phoneme == " ":
            after_space = True
        elif phoneme in _SILENT_PHONEMES or phoneme in _PUNCTUATION:
            pass
        elif after_space:
            starts.append(round(float(start), 3))
            after_space = False
    return starts


def word_at(starts, seconds):
    """Index of the word being heard `seconds` into its sentence."""
    if not starts:
        return None
    return max(0, bisect.bisect_right(starts, seconds) - 1)
