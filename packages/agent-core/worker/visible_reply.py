"""Filter provider protocol delimiters across arbitrary reply chunk boundaries."""
import re

_BOUNDARY = re.compile(r"[<>]")
_MARKER = re.compile(r"<(/?)(?:[|｜]?DSML(?:[|｜]|\s)|tool_calls?(?=[\s>]))", re.I)


class VisibleReply:
    def __init__(self):
        self.tail = ""
        self.depth = 0

    def feed(self, chunk, *, final=False):
        text = self.tail + chunk
        self.tail = ""
        result = []
        start = 0
        while start < len(text):
            left = text.find("<", start)
            if not self.depth:
                result.append(text[start:left if left >= 0 else None])
            if left < 0:
                break
            boundary = _BOUNDARY.search(text, left + 1)
            end = boundary.start() if boundary else -1
            if end >= 0 and text[end] == "<":
                if not self.depth:
                    result.append(text[left:end])
                start = end
                continue
            if end < 0:
                fragment = text[left:]
                if not final and len(fragment) <= 512 and not re.match(r"<[ =0-9]", fragment):
                    self.tail = text[left:]
                elif _MARKER.match(text, left):
                    self.depth += 1
                elif not self.depth and not re.match(r"</?[|｜]?(?:DS(?:M(?:L)?)?|tool(?:_call)?)$", fragment, re.I):
                    result.append(text[left:])
                break
            tag = text[left:end + 1]
            marker = _MARKER.match(tag)
            if marker:
                if marker[1]:
                    self.depth = max(0, self.depth - 1)
                elif not tag.endswith("/>"):
                    self.depth += 1
            elif not self.depth:
                result.append(tag)
            start = end + 1
        return "".join(result)


def visible_text(text):
    return VisibleReply().feed(text, final=True)
