#!/usr/bin/env bash
# Check the five MP4 exports from dv-export?set=sticker in Documents/dv-sticker.
# Place the generated white.mp4 there before running the five cases (buttons or
# ?set=sticker&run=sticker_pos, etc.). Pull modes copy the MP4s and logs, then check.
# iOS: DV_IOS_DEVICE defaults to booted. Android: adb honors ANDROID_SERIAL.
# DV_APP_ID overrides the iOS bundle ID or Android package.
# F-0 checks white.mp4 in DV_FIXTURE_DIR (default: <dir>), or skips if absent.
# DV_REQUIRE_F0=1 makes an absent fixture fail. Exit: 0 pass, 1 fail, 2 setup/usage.
set -u

command -v python3 >/dev/null 2>&1 || { echo "missing tool: python3" >&2; exit 2; }
exec python3 -I - "$0" "$@" <<'PYTHON'
import json
import os
from functools import lru_cache
from pathlib import Path
import re
import shutil
import subprocess
import sys

W, H, FPS = 1280, 720, 30
CENTER = (138, 120)
CASES = {
    "ST-DV-01": "sticker_pos",
    "ST-DV-02": "sticker_scale_rot",
    "ST-DV-03": "sticker_window",
    "ST-DV-04": "sticker_order",
    "ST-DV-05": "sticker_emoji",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(tool, *args):
    proc = subprocess.run([tool, *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    require(proc.returncode == 0, f"{tool}: {proc.stderr.decode(errors='replace').strip()}")
    return proc.stdout


def load_vectors(path):
    # Like the look and transition checks, accept a case manifest as the optional second argument.
    # Sticker probes are fixed by the app fixtures. The manifest can remap their file names.
    cases = json.loads(path.read_text(encoding="utf-8"))["cases"]
    names = {entry["id"]: entry["name"] for entry in cases}
    require(len(cases) == len(CASES) and names.keys() == CASES.keys(), "expected ST-DV-01 through ST-DV-05")
    require(len(set(names.values())) == len(CASES)
            and all(re.fullmatch(r"[a-zA-Z0-9_]+", name) for name in names.values()), "invalid case names")
    return names


def generate(directory):
    directory.mkdir(parents=True, exist_ok=True)
    file = directory / "white.mp4"
    require(not file.exists(), f"fixture already exists: {file}")
    run("ffmpeg", "-nostdin", "-v", "error", "-n", "-f", "lavfi",
        "-i", f"color=white:s={W}x{H}:r={FPS}:d=3", "-an", "-c:v", "libx264",
        "-pix_fmt", "yuv420p", "-g", str(FPS), "-bf", "0", "-color_range", "tv",
        "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
        "-movflags", "+faststart+write_colr", str(file))
    print(file)


def pull(mode, directory, names):
    app = os.environ.get("DV_APP_ID", "space.manus.video.editor.app.t20260214001357")
    require(re.fullmatch(r"[a-zA-Z0-9_.]+", app), "invalid DV_APP_ID")
    if mode == "--ios":
        device = os.environ.get("DV_IOS_DEVICE", "booted")
        container = run("xcrun", "simctl", "get_app_container", device, app, "data")
        source = Path(os.fsdecode(container).strip()) / "Documents" / "dv-sticker"
    else:
        run("adb", "shell", "run-as", app, "true")
    failures = {}
    for gate, name in names.items():
        for filename in (f"out_{name}.mp4", f"log_{name}.json"):
            try:
                if mode == "--ios":
                    data = (source / filename).read_bytes()
                else:
                    data = run("adb", "exec-out", "run-as", app, "cat", f"files/dv-sticker/{filename}")
                require(data, "empty device file")
                (directory / filename).write_bytes(data)
            except (OSError, ValueError) as error:
                failures[gate] = f"could not pull {filename}: {error}"
    return failures


@lru_cache(maxsize=None)
def timestamps(file):
    info = json.loads(run("ffprobe", "-v", "error", "-select_streams", "v:0",
                          "-show_frames", "-show_entries", "stream=width,height:frame=pts_time",
                          "-of", "json", str(file)))
    stream = info["streams"][0]
    require((stream["width"], stream["height"]) == (W, H), f"{file.name}: expected {W}x{H}")
    return [float(frame["pts_time"]) for frame in info["frames"]]


@lru_cache(maxsize=8)
def frame(file, time):
    pts = timestamps(file)
    require(pts, f"{file.name}: no frames")
    index = min(range(len(pts)), key=lambda i: abs(pts[i] - time))
    # Tight enough to reject an adjacent frame at the exact window boundaries.
    require(abs(pts[index] - time) <= 0.001,
            f"{file.name}: no frame at {time}s (nearest PTS {pts[index]}s)")
    rgb = run("ffmpeg", "-nostdin", "-v", "error", "-i", str(file), "-map", "0:v:0",
              "-vf", f"select=eq(n\\,{index}),scale=in_color_matrix=bt709:in_range=tv,format=rgb24",
              "-frames:v", "1", "-threads", "1", "-f", "rawvideo", "-")
    require(len(rgb) == W * H * 3, f"{file.name} at {time}s: incomplete RGB frame")
    return rgb


def pixel(image, x, y):
    offset = 3 * (y * W + x)
    return image[offset:offset + 3]


def black(rgb):
    return max(rgb) <= 55


def white(rgb):
    return min(rgb) >= 220


def orange(rgb):
    r, g, b = rgb
    return r >= 130 and r - g >= 18 and r - b >= 45


def patch(image, point, predicate, label):
    x, y = point
    samples = [pixel(image, col, row) for row in range(y - 2, y + 2) for col in range(x - 2, x + 2)]
    mean = tuple(sum(channel) / len(samples) for channel in zip(*samples))
    require(predicate(mean), f"{label} at ({x},{y}): got RGB {mean}")


def pixels(image, region, predicate):
    x0, y0, x1, y1 = region
    return {(x, y) for y in range(y0, y1) for x in range(x0, x1) if predicate(pixel(image, x, y))}


def bounds(points, label):
    require(points, f"{label}: no matching pixels")
    xs, ys = zip(*points)
    return min(xs), min(ys), max(xs), max(ys)


def geometry(box):
    x0, y0, x1, y1 = box
    return (x1 - x0 + 1, y1 - y0 + 1), ((x0 + x1) / 2, (y0 + y1) / 2)


def near(actual, expected, tolerance, label):
    require(all(abs(a - b) <= tolerance for a, b in zip(actual, expected)),
            f"{label}: got {actual}, expected {expected} ±{tolerance}")


def position(file):
    image = frame(file, 0.5)
    patch(image, CENTER, black, "expected black sticker center")
    for point in [(96, 120), (200, 120), (138, 68), (138, 180), (640, 360)]:
        patch(image, point, white, "expected white outside sticker")
    box = bounds(pixels(image, (0, 0, 250, 220), black), "position")
    near(box[:2], (112, 84), 14, "black bounds origin")


def scale_rotation(file):
    single = (0, 0, 260, 230)
    tall = (0, 230, 260, 520)
    initial, enlarged, rotated = (frame(file, t) for t in (0.5, 1.5, 2.5))
    base_size, base_center = geometry(bounds(pixels(initial, single, black), "scale 1"))
    big_size, big_center = geometry(bounds(pixels(enlarged, single, black), "scale 2"))
    near(big_size, tuple(2 * side for side in base_size), 6, "scale 2 dimensions")
    # Ink bounds approximate the layout center. Allow font padding and edge antialiasing.
    near(big_center, base_center, 6, "scale 2 center")
    tall_size, tall_center = geometry(bounds(pixels(initial, tall, black), "unrotated"))
    turn_size, turn_center = geometry(bounds(pixels(rotated, tall, black), "rotated"))
    require(tall_size[0] < tall_size[1] and turn_size[0] > turn_size[1],
            f"expected tall then wide; got {tall_size} then {turn_size}")
    near(turn_size, tall_size[::-1], 6, "90-degree dimensions")
    near(turn_center, tall_center, 6, "90-degree center")


def window(file):
    for time, present in [(0.5, False), (1.0, True), (1.5, True), (2.0, False)]:
        image = frame(file, time)
        patch(image, CENTER, black if present else white, f"expected sticker {'on' if present else 'off'} at {time}s")
        if not present:
            count = sum(1 for rgb in zip(image[::3], image[1::3], image[2::3]) if black(rgb))
            require(count == 0, f"expected no black pixels at {time}s, got {count}")


def order(file):
    reference, layered = (frame(file, t) for t in (0.5, 1.5))
    patch(reference, (106, 120), lambda rgb: all(70 <= v <= 150 for v in rgb), "expected gray text backing")
    patch(reference, CENTER, white, "expected uncovered white text")
    patch(layered, CENTER, black, "expected black sticker above white text")

    # The pair and the chunk-boundary pair have identical geometry, 180 px apart.
    # Compare only pixels where both unobscured controls prove there is ink.
    flames = pixels(reference, (300, 96, 410, 206), orange)
    overlap = [(x, y) for x, y in flames if black(pixel(reference, x + 180, y))]
    require(len(overlap) >= 100, f"expected substantial black/fire overlap, got {len(overlap)} pixels")
    for offset, predicate, label in [(0, black, "later black sticker"), (180, orange, "later flame across chunk boundary")]:
        matches = sum(predicate(pixel(layered, x + offset, y)) for x, y in overlap)
        require(matches >= 0.9 * len(overlap), f"{label}: only {matches}/{len(overlap)} overlap pixels on top")
    for x in (80, 152, 224, 296):
        patch(layered, (x + 20, 346), black, "expected filler sticker")


def emoji(file):
    boxes = []
    for time, label in [(0.5, "sticker"), (1.5, "text")]:
        colors = pixels(frame(file, time), (0, 0, W, H), orange)
        require(len(colors) >= 100, f"{label}: expected a color flame, got {len(colors)} orange pixels")
        boxes.append(bounds(colors, label))
    sticker_size, sticker_center = geometry(boxes[0])
    text_size, text_center = geometry(boxes[1])
    near(sticker_size, text_size, 2, "flame size")
    near(sticker_center, text_center, 2, "flame position")


def fixture_check(file):
    image = frame(file, 2.5)
    for point in [(80, 120), (640, 360), (1200, 600)]:
        patch(image, point, white, "expected white fixture")


def check(directory, fixture_dir, names, pull_errors):
    failed = False

    def gate(id, action):
        nonlocal failed
        try:
            action()
            print(f"{id:<9} PASS", flush=True)
        except (ValueError, OSError, TypeError, KeyError, IndexError) as error:
            failed = True
            print(f"{id:<9} FAIL", flush=True)
            print(f"  {id}: {error}", file=sys.stderr)

    print(f"{'Gate':<9} Result", flush=True)
    fixture = fixture_dir / "white.mp4"
    if fixture.exists() or os.environ.get("DV_REQUIRE_F0") == "1":
        gate("F-0", lambda: fixture_check(fixture))
    else:
        print(f"{'F-0':<9} SKIP ({fixture} absent)", flush=True)

    def export_check(id, probe):
        require(id not in pull_errors, pull_errors.get(id))
        name = names[id]
        log = json.loads((directory / f"log_{name}.json").read_text(encoding="utf-8"))
        require(isinstance(log, dict), f"log_{name}.json must contain an object")
        require(not log.get("error"), f"{name}: native export error {log.get('error')}")
        result = log.get("result")
        require(isinstance(result, dict) and isinstance(result.get("uri"), str) and result["uri"],
                f"{name}: missing native result URI")
        probe(directory / f"out_{name}.mp4")

    for number, probe in enumerate((position, scale_rotation, window, order, emoji), 1):
        id = f"ST-DV-{number:02d}"
        gate(id, lambda: export_check(id, probe))
    return 1 if failed else 0


def main(args):
    mode = args.pop(0) if args and args[0] in ("--generate-fixture", "--ios", "--android") else None
    if len(args) not in ((1,) if mode == "--generate-fixture" else (1, 2)) or args[0].startswith("-"):
        raise ValueError(f"usage: {sys.argv[1]} [--ios | --android] <dir> [vectors.json]\n"
                         f"       {sys.argv[1]} --generate-fixture <dir>")
    tools = {
        None: ("ffmpeg", "ffprobe"),
        "--ios": ("ffmpeg", "ffprobe", "xcrun"),
        "--android": ("ffmpeg", "ffprobe", "adb"),
        "--generate-fixture": ("ffmpeg",),
    }
    for tool in tools[mode]:
        require(shutil.which(tool), f"missing tool: {tool}")
    directory = Path(args[0]).resolve()
    if mode == "--generate-fixture":
        generate(directory)
        return 0
    names = load_vectors(Path(args[1])) if len(args) == 2 else CASES
    if mode:
        directory.mkdir(parents=True, exist_ok=True)
    require(directory.is_dir(), f"not a directory: {directory}")
    fixture_dir = Path(os.environ.get("DV_FIXTURE_DIR") or directory).resolve()
    require(fixture_dir.is_dir(), f"DV_FIXTURE_DIR is not a directory: {fixture_dir}")
    errors = pull(mode, directory, names) if mode else {}
    return check(directory, fixture_dir, names, errors)


try:
    sys.exit(main(sys.argv[2:]))
except (ValueError, OSError, TypeError, KeyError) as error:
    print(error, file=sys.stderr)
    sys.exit(2)
PYTHON
