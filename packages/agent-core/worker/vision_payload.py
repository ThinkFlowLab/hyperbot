"""Bound only the provider copy. The checkpoint still references the original digest."""

from base64 import b64decode, b64encode
from io import BytesIO
from math import ceil, sqrt

from PIL import Image, ImageOps

EDGE = 4096
PIXELS = 8_000_000
RATIO = 8
MAX_BYTES = 8 * 1024 * 1024


def image_data_url(data):
    raw = b64decode(data, validate=True)
    try:
        with Image.open(BytesIO(raw), formats=("PNG", "JPEG", "WEBP")) as image:
            w, h = image.size
            if w * h > 40_000_000:
                raise ValueError("Image exceeds decode budget")
            if (max(w, h) <= EDGE and w * h <= PIXELS and max(w, h) <= RATIO * min(w, h)
                    and len(raw) <= MAX_BYTES):
                return f"data:{Image.MIME[image.format]};base64,{data}"
            scale = min(1, EDGE / max(w, h), sqrt(PIXELS / (w * h)))
            image.thumbnail((max(1, int(w * scale)), max(1, int(h * scale))), Image.Resampling.LANCZOS)
            frame = ImageOps.exif_transpose(image).convert("RGBA")
            side = ceil(max(frame.size) / RATIO)
            canvas = Image.new("RGB", (max(frame.width, side), max(frame.height, side)), "white")
            canvas.paste(frame, ((canvas.width - frame.width) // 2, (canvas.height - frame.height) // 2), frame)
            for quality in (93, 80, 65):
                buf = BytesIO()
                canvas.save(buf, format="JPEG", quality=quality)
                if buf.tell() <= MAX_BYTES:
                    return "data:image/jpeg;base64," + b64encode(buf.getvalue()).decode("ascii")
    except (OSError, Image.DecompressionBombError, SyntaxError) as error:
        raise ValueError("Unreadable image") from error
    raise ValueError("Image exceeds preview budget")
