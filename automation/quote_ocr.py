"""Read the CPU column of Zenha's quote sheet and reject ambiguous cells."""
import base64
import json
from pathlib import Path
from PIL import Image

WIDTH, HEIGHT = 528, 2560
PRICE_X = 377
DIGIT_STEP = 8.65
HERE = Path(__file__).resolve().parent


def load_rows(path):
    with Image.open(path) as photo:
        if photo.height < 950 or photo.width * HEIGHT / photo.height < 1300:
            raise ValueError("Quote image does not have the expected sheet dimensions")
        width = round(WIDTH * photo.height / HEIGHT)
        column = photo.convert("RGB").crop((0, 0, width, photo.height)).resize((WIDTH, HEIGHT))
    pixels = []
    for red, green, blue in column.get_flattened_data():
        orange = red >= 145 and green >= 93 and red > green * 1.12 and green > blue * 1.13
        pixels.append(255 if not orange and .213 * red + .715 * green + .072 * blue < 174 else 0)
    bounds = []
    for y in range(HEIGHT):
        if sum(pixels[y * WIDTH + 3 : (y + 1) * WIDTH - 4]) > 380 * 255:
            pixels[y * WIDTH : (y + 1) * WIDTH] = [0] * WIDTH
            if not bounds or y - bounds[-1] > 3:
                bounds.append(y)
    if len(bounds) < 110:
        raise ValueError("CPU table grid was not recognized")
    column = Image.frombytes("L", (WIDTH, HEIGHT), bytes(pixels))
    return [
        (round((start + end) / 2), column.crop((0, start + 1, WIDTH, end)))
        for start, end in zip(bounds, bounds[1:])
        if 14 <= end - start <= 23
    ]


def signature(image, size, tight=True):
    bounds = image.getbbox()
    if not bounds:
        return ""
    if tight:
        image = image.crop(bounds)
    resized = image.resize(size, Image.Resampling.BILINEAR).point(lambda pixel: 255 if pixel >= 82 else 0)
    return base64.b64encode(resized.convert("1", dither=Image.Dither.NONE).tobytes()).decode("ascii")


def feature(encoded):
    return int.from_bytes(base64.b64decode(encoded), "big")


def distance(first, second):
    union = (first | second).bit_count()
    return (first ^ second).bit_count() / union if union else 0


def model_signature(row):
    return signature(row.crop((27, 0, 210, row.height)), (144, 16), tight=False)


def digits_start(index):
    return round(PRICE_X + DIGIT_STEP * index)


def digit_signature(row, index):
    start, end = digits_start(index), digits_start(index + 1)
    return signature(row.crop((start, 2, end, row.height - 1)), (8, 12))


def suffix_signature(row, length):
    start = digits_start(length)
    suffix = row.crop((start, 0, 518, row.height))
    bounds = suffix.getbbox()
    if not bounds:
        return ""
    if bounds[2] - bounds[0] < 7 or suffix.histogram()[255] < 19:
        return ""
    return signature(suffix, (40, 16))


def best_labels(encoded, samples):
    first = feature(encoded)
    scores = {}
    for label, pattern in samples:
        score = distance(first, pattern)
        scores[label] = min(scores.get(label, 1), score)
    return sorted((score, label) for label, score in scores.items())


def read_price(row, digits, suffixes):
    leading = []
    for index in range(4):
        glyph = digit_signature(row, index)
        if not glyph:
            break
        known = best_labels(glyph, digits[index])
        if known[0][0] > .36 or (known[0][0] > .04 and known[1][0] - known[0][0] < .025):
            break
        leading.append(known[0])
    choices = []
    for length in range(2, len(leading) + 1):
        price = int("".join(digit for _, digit in leading[:length]))
        if price < 10:
            continue
        mark = suffix_signature(row, length)
        suffix_cost, condition = 0, ""
        if mark:
            marks = best_labels(mark, suffixes)
            if marks[0][0] > .37 or (marks[0][0] > .08 and marks[1][0] - marks[0][0] < .025):
                continue
            suffix_cost, condition = marks[0]
        confidence = sum(score for score, _ in leading[:length]) / length + suffix_cost
        choices.append((confidence, price, condition))
    choices.sort()
    if not choices or (len(choices) > 1 and choices[1][0] - choices[0][0] < .075):
        return None
    return choices[0][1:]


def parse(path):
    with (HERE / "quote-font.json").open(encoding="utf-8") as file:
        patterns = json.load(file)
    digits = [[(digit, feature(signature)) for digit, signature in bucket] for bucket in patterns["digits"]]
    model_digits = {}
    for key, samples in patterns.get("model_digit_samples", {}).items():
        model_digits[tuple(key.split("|"))] = [
            default + [(digit, feature(pattern)) for digit, pattern in additions]
            for default, additions in zip(digits, samples, strict=True)
        ]
    suffixes = [(label, feature(signature)) for label, signature in patterns["suffixes"]]
    catalog = [(y, tuple(name), feature(signature)) for y, name, signature in patterns["models"]]
    entries = {}
    for y, row in load_rows(path):
        signature_text = model_signature(row)
        if not signature_text:
            continue
        near = [(name, pattern) for anchor, name, pattern in catalog if abs(y - anchor) <= 10]
        if not near:
            continue
        possible = best_labels(signature_text, near)
        if possible[0][0] > .34 or (len(possible) > 1 and possible[1][0] - possible[0][0] < .055):
            continue
        identity = possible[0][1]
        result = read_price(row, model_digits.get(identity, digits), suffixes)
        if result is None:
            continue
        price, condition = result
        brand, model, packaging = identity
        variant = packaging + {"拆机": " · 拆机", "全新": " · 全新"}.get(condition, "")
        key = (brand, model, variant)
        entries[key] = None if key in entries else dict(brand=brand, model=model, variant=variant, price=price)
    quotes = [row for row in entries.values() if row is not None]
    if len(quotes) < 45 or sum(row["brand"] == "AMD" for row in quotes) < 12:
        raise ValueError("Too few CPU quote cells passed recognition")
    return quotes


if __name__ == "__main__":
    import sys
    try:
        print(json.dumps(parse(sys.argv[1]), ensure_ascii=True))
    except (ValueError, OSError) as issue:
        sys.exit(str(issue))

