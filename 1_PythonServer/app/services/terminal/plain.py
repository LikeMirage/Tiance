"""Project VT text without turning cursor movement into a simulated screen."""
import codecs
import re

# An ESC sequence or a UTF-8 character can straddle both pipe frames and pages.
# Keep parser state, never a second copy of the transcript.
BLOCK = 16 * 1024
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")
_END_STRING = re.compile(r"[\x07\x18\x1a\x1b\x9c]")
_STRINGS = "]PX^_"


def _scan(text: str, state: str, output: list[str] | None = None) -> str:
    pos = 0
    while pos < len(text):
        if state == "text":
            match = _CONTROL.search(text, pos)
            end = match.start() if match else len(text)
            if output is not None and end > pos:
                output.append(text[pos:end])
            if not match:
                break
            pos = end
        elif state == "string":
            match = _END_STRING.search(text, pos)
            if not match:
                break
            pos = match.start()
        char = text[pos]
        pos += 1
        if char == "\x1b":
            state = "escape"
        elif char in "\x18\x1a\x9c" or (state == "string" and char == "\x07"):
            state = "text"
        elif char == "\x9b" or (state == "escape" and char == "["):
            state = "csi"
        elif char in "\x90\x98\x9d\x9e\x9f" or (state == "escape" and char in _STRINGS):
            state = "string"
        elif state == "csi" and "@" <= char <= "~":
            state = "text"
        elif state in ("escape", "intermediate"):
            if " " <= char <= "/":
                state = "intermediate"
            elif "0" <= char <= "~":
                state = "text"
    return state


class PlainIndex:
    def __init__(self):
        self._blocks = [("text", b"")]
        self._state = "text"
        self._remaining = BLOCK
        # Indexing must not break raw recording. Page decoding remains strict.
        self._decoder = codecs.getincrementaldecoder("utf-8")(errors="surrogateescape")

    def append(self, data: bytes):
        pos = 0
        while pos < len(data):
            length = min(len(data) - pos, self._remaining)
            self._state = _scan(self._decoder.decode(data[pos:pos + length]), self._state)
            pos += length
            self._remaining -= length
            if not self._remaining:
                self._blocks.append((self._state, self._decoder.getstate()[0]))
                self._remaining = BLOCK

    def render(self, offset: int, text: str, read) -> str:
        if not text:
            return ""
        block, prefix = divmod(offset, BLOCK)
        state, tail = self._blocks[block]
        if prefix:
            prior = tail + read(block * BLOCK, prefix)
            state = _scan(prior.decode("utf-8", errors="surrogateescape"), state)
        output = []
        _scan(text, state, output)
        return "".join(output)
