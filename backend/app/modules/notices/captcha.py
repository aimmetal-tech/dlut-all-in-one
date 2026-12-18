import gzip
import hashlib
import operator
import struct
from array import array
from functools import lru_cache
from io import BytesIO
from pathlib import Path

from PIL import Image

WIDTH, HEIGHT, CHANNELS = 60, 20, 3
PIXELS = WIDTH * HEIGHT
DIMENSIONS, POSITIONS, DIGITS = PIXELS * CHANNELS, 4, 10
CLASSES = POSITIONS * DIGITS
HEADER = struct.Struct("<8sII")
MODEL_SHA256 = "4fa716eba5a4a77769ced6f6144341c1a29ccf50e86303a4548cab66cb9f0b4a"


@lru_cache(maxsize=1)
def _model():
    compressed = Path(__file__).with_name("captcha_model.bin.gz").read_bytes()
    if hashlib.sha256(compressed).hexdigest() != MODEL_SHA256:
        raise ValueError("验证码模型校验失败")
    raw = gzip.decompress(compressed)
    if HEADER.unpack_from(raw) != (b"DLUTOCR1", DIMENSIONS, CLASSES) or len(
        raw
    ) != HEADER.size + CLASSES * (8 + DIMENSIONS):
        raise ValueError("验证码模型格式无效")
    scales = struct.unpack_from(f"<{CLASSES}f", raw, HEADER.size)
    biases = struct.unpack_from(f"<{CLASSES}f", raw, HEADER.size + CLASSES * 4)
    quantized = memoryview(raw)[HEADER.size + CLASSES * 8 :].cast("b")
    weights = [
        array("f", (value * scale for value in quantized[i * DIMENSIONS : (i + 1) * DIMENSIONS]))
        for i, scale in enumerate(scales)
    ]
    return weights, biases


def recognize_captcha(image: bytes) -> str:
    with Image.open(BytesIO(image), formats=["JPEG", "PNG"]) as source:
        if source.size != (WIDTH, HEIGHT):
            raise ValueError("验证码图片尺寸不符")
        pixels = source.convert("RGB").tobytes()
    features = array(
        "f",
        (
            max(0.0, min(1.5, (0.86 - value / 255) * 3))
            for channel in range(CHANNELS)
            for value in pixels[channel::CHANNELS]
        ),
    )
    weights, biases = _model()
    scores = [
        bias + sum(map(operator.mul, features, row)) for row, bias in zip(weights, biases, strict=True)
    ]
    return "".join(
        str(max(range(DIGITS), key=scores[start : start + DIGITS].__getitem__))
        for start in range(0, CLASSES, DIGITS)
    )
