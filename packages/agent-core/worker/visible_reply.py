"""Filter provider protocol delimiters across arbitrary reply chunk boundaries."""


def _protocol(body):
    # Providers emit either one or two ASCII or full-width bars around DSML.
    name = body.lstrip("|｜")
    if name.startswith("dsml") and len(name) > 4 and (name[4] in "|｜>" or name[4].isspace()):
        return True
    for token in ("tool_call", "tool_calls", "function_calls"):
        if body.startswith(token) and len(body) > len(token):
            boundary = body[len(token)]
            if boundary == ">" or boundary.isspace() or body.startswith("/>", len(token)):
                return True
    return False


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
            end = left + 1
            while end < len(text) and text[end] not in "<>":
                end += 1
            if end < len(text) and text[end] == "<":
                if not self.depth:
                    result.append(text[left:end])
                start = end
                continue
            tag = text[left:end + 1]
            body = tag[1:].removeprefix("/").lower()
            if end == len(text):
                ordinary = len(tag) > 1 and tag[1] in " =0123456789"
                if not final and len(tag) <= 512 and not ordinary:
                    self.tail = tag
                elif _protocol(body):
                    self.depth += 1
                elif not self.depth and body.lstrip("|｜") not in ("ds", "dsm", "dsml", "tool", "tool_call"):
                    result.append(tag)
                break
            if _protocol(body):
                if tag.startswith("</"):
                    self.depth = max(0, self.depth - 1)
                elif not tag.endswith("/>"):
                    self.depth += 1
            elif not self.depth:
                result.append(tag)
            start = end + 1
        return "".join(result)


def visible_text(text):
    return VisibleReply().feed(text, final=True)
