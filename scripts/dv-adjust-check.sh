#!/usr/bin/env bash
# Run every case at dv-export?set=adjust (or add &run=adjust_01, etc.).
# Check local outputs, or pull them from Documents/dv-adjust on an iOS simulator
# (DV_IOS_DEVICE defaults to booted) or Android debug build (adb honors ANDROID_SERIAL).
# DV_APP_ID overrides the app ID. Exit: 0 pass, 1 gate failure, 2 setup/usage.
set -u

command -v python3 >/dev/null 2>&1 || { echo "missing tool: python3" >&2; exit 2; }
exec python3 -I - "$0" "$@" <<'PYTHON'
from array import array
from functools import lru_cache
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

FPS = 30
DURATION = 8
W, H = 320, 180  # Probes use quarter-resolution RGB from the 1280x720 exports.
FRAME_BYTES = W * H * 3
COLOR_TOL = 9
GRAY_PATCH = (38, 80)
COLOR_PATCH = (200, 65)
SUFFIXES = ("base", "01", "02_base", "02", "03", "04_base", "04", "05_base", "05", "06")
CHECK_ERRORS = (ValueError, OSError, TypeError, KeyError, IndexError)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(tool, *args):
    result = subprocess.run([tool, *args], capture_output=True)
    require(result.returncode == 0, f"{tool}: {result.stderr.decode(errors='replace').strip()}")
    return result.stdout


def pull(mode, directory):
    app = os.environ.get("DV_APP_ID", "space.manus.video.editor.app.t20260214001357")
    require(re.fullmatch(r"[a-zA-Z0-9_.]+", app), "invalid DV_APP_ID")
    if mode == "--ios":
        device = os.environ.get("DV_IOS_DEVICE", "booted")
        container = run("xcrun", "simctl", "get_app_container", device, app, "data")
        source = Path(os.fsdecode(container).strip()) / "Documents" / "dv-adjust"
    else:
        run("adb", "shell", "run-as", app, "true")

    failures = {}
    for suffix in SUFFIXES:
        for filename in (f"log_adjust_{suffix}.json", f"out_adjust_{suffix}.mp4"):
            try:
                if mode == "--ios":
                    data = (source / filename).read_bytes()
                else:
                    data = run("adb", "exec-out", "run-as", app, "cat", f"files/dv-adjust/{filename}")
                require(data, "empty device file")
                (directory / filename).write_bytes(data)
            except (ValueError, OSError) as error:
                failures[filename] = f"could not pull {filename}: {error}"
    return failures


def probe(file, *args):
    return json.loads(run("ffprobe", "-v", "error", *args, "-of", "json", str(file)))


@lru_cache(maxsize=1)
def media_info(file):
    return probe(file, "-show_entries", "stream=codec_type,width,height,duration:format=duration")


def stream_duration(file, kind):
    for stream in media_info(file)["streams"]:
        if stream["codec_type"] == kind:
            duration = float(stream["duration"])
            require(math.isfinite(duration) and duration > 0, f"{file.name}: invalid {kind} duration")
            return duration
    raise ValueError(f"{file.name}: missing {kind} stream")


class Video:
    def __init__(self, file):
        self.file = file
        stream = next((s for s in media_info(file)["streams"] if s["codec_type"] == "video"), {})
        require((stream.get("width"), stream.get("height")) == (4 * W, 4 * H),
                f"{file.name}: expected 1280x720")
        info = probe(file, "-select_streams", "v:0", "-show_frames", "-show_entries", "frame=pts_time")
        self.times = tuple(float(frame["pts_time"]) for frame in info.get("frames", []))
        require(len(self.times) == FPS * DURATION,
                f"{file.name}: expected {FPS * DURATION} frames, got {len(self.times)}")
        for index, time in enumerate(self.times):
            require(abs(time - index / FPS) <= 0.006,
                    f"{file.name}: frame {index} at {time:.6f}s (expected {index / FPS:.6f}s)")
        self.duration = stream_duration(file, "video")
        self.container_duration = float(media_info(file)["format"]["duration"])
        for duration in (self.duration, self.container_duration):
            require(abs(duration - DURATION) <= 1 / FPS + 0.001,
                    f"{file.name}: expected {DURATION}s, got {duration:.6f}s")
        raw = run("ffmpeg", "-nostdin", "-v", "error", "-xerror", "-i", str(file), "-map", "0:v:0",
                  "-vf", f"scale={W}:{H}:flags=area:in_color_matrix=bt709,format=rgb24",
                  "-fps_mode", "passthrough", "-threads:v", "1", "-f", "rawvideo", "-")
        require(len(raw) == len(self.times) * FRAME_BYTES, f"{file.name}: incomplete RGB decode")
        self.data = memoryview(raw)

    def frame(self, index):
        offset = index * FRAME_BYTES
        return self.data[offset:offset + FRAME_BYTES]

    def patch(self, index, point):
        frame = self.frame(index)
        x, y = point
        samples = [pixel(frame, col, row) for row in range(y - 2, y + 3) for col in range(x - 2, x + 3)]
        return tuple(sum(channel) / len(samples) for channel in zip(*samples))

    def number(self, index):
        number = 0
        for bit in range(8):
            rgb = self.patch(index, (26 + 16 * bit, 30))
            value = luma(rgb)
            require(value <= 80 or value >= 170,
                    f"{self.file.name}: frame {index} has ambiguous counter bit {bit}: {value:.1f}")
            number |= (value >= 170) << bit
        return number


@lru_cache(maxsize=2)
def video(file):
    return Video(file)


def pixel(frame, x, y):
    offset = (y * W + x) * 3
    return frame[offset:offset + 3]


def luma(rgb):
    r, g, b = rgb
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def warm(rgb):
    # The warm preset mixes 20% [255, 180, 50] into encoded RGB.
    return tuple(0.8 * channel + 0.2 * tint for channel, tint in zip(rgb, (255, 180, 50)))


def near_rgb(actual, expected, label):
    require(max(abs(a - b) for a, b in zip(actual, expected)) <= COLOR_TOL,
            f"{label}: got {tuple(map(round, actual))}, expected {tuple(map(round, expected))} ±{COLOR_TOL}")


def look(actual, base, index, graded, points):
    for point in points:
        rgb = base.patch(index, point)
        near_rgb(actual.patch(index, point), warm(rgb) if graded else rgb,
                 f"{actual.file.name}: {index / FPS:.3f}s {'warm' if graded else 'ungraded'} patch {point}")


def match_timing(actual, control):
    require(len(actual.times) == len(control.times), f"{actual.file.name}: frame count differs from control")
    require(max(abs(a - b) for a, b in zip(actual.times, control.times)) <= 0.006,
            f"{actual.file.name}: frame timestamps differ from control")
    for measured, baseline in ((actual.duration, control.duration),
                               (actual.container_duration, control.container_duration)):
        require(abs(measured - baseline) <= 1 / FPS + 0.001,
                f"{actual.file.name}: duration {measured:.6f}s differs from control {baseline:.6f}s")


def counter_check(actual, control, start, end, slow=False):
    match_timing(actual, control)
    previous = 0
    for index in range(len(control.times)):
        expected = control.number(index)
        if slow:
            # The control determines each platform's 30fps repeat cadence. It must
            # still show source frames 0..59 in order, without skipping any.
            require(expected - previous in (0, 1) and abs(expected - index // 4) <= 1,
                    f"{control.file.name}: unexpected slow counter {expected} at frame {index}")
            previous = expected
        else:
            require(expected == index, f"{control.file.name}: frame {index} contains counter {expected}")
        observed = actual.number(index)
        require(observed == expected,
                f"{actual.file.name}: frame {index} contains counter {observed}, expected {expected}")
        look(actual, control, index, start <= index / FPS < end, (COLOR_PATCH,))
    if slow:
        require(control.number(0) == 0 and previous == 59, f"{control.file.name}: expected counter range 0–59")


SAMPLE_RATE = 48000
CHANNELS = 2


def audio_samples(file):
    raw = run("ffmpeg", "-nostdin", "-v", "error", "-xerror", "-i", str(file), "-map", "0:a:0",
              "-ac", str(CHANNELS), "-ar", str(SAMPLE_RATE), "-f", "s16le", "-")
    pcm = array("h", raw)
    if sys.byteorder != "little":
        pcm.byteswap()
    return pcm


def rms_db(samples):
    require(samples, "empty audio measurement")
    power = sum(sample * sample for sample in samples) / len(samples)
    require(power > 0, "silent audio measurement")
    return 10 * math.log10(power / 32768 ** 2)


def audio_check(actual, control):
    durations = [stream_duration(v.file, "audio") for v in (actual, control)]
    require(all(abs(d - DURATION) <= 1 / FPS + 0.001 for d in durations)
            and abs(durations[0] - durations[1]) <= 1 / FPS + 0.001,
            f"{actual.file.name}: audio duration {durations[0]:.6f}s, control {durations[1]:.6f}s")
    samples, baseline = (audio_samples(v.file) for v in (actual, control))

    def check_volume(measured, reference, label):
        db, expected = rms_db(measured), rms_db(reference)
        require(expected > -35 and abs(db - expected) <= 1,
                f"{actual.file.name}: {label} RMS {db:.2f} dBFS, control {expected:.2f} dBFS (±1 dB)")

    check_volume(samples, baseline, "overall")
    # A local dropout near a split can disappear into an eight-second average.
    step = SAMPLE_RATE * CHANNELS // 4
    for index in range(DURATION * 4):
        block = slice(index * step, (index + 1) * step)
        check_volume(samples[block], baseline[block], f"{index / 4:.2f}s")

    return samples


def check_tone(samples, start, frequency, label):
    first = start * SAMPLE_RATE * CHANNELS
    channel = samples[first:first + SAMPLE_RATE * CHANNELS:CHANNELS]
    crossings = sum(a <= 0 < b for a, b in zip(channel, channel[1:]))
    require(abs(crossings - frequency) <= 8, f"{label}: expected {frequency} Hz at {start}s, got {crossings} Hz")


def check_freeze(actual, control):
    match_timing(actual, control)
    held, seam = 3 * FPS, 6 * FPS
    expected = control.number(held)
    require(expected == held, f"{control.file.name}: missing source frame {held}")
    for index in range(held, len(actual.times)):
        observed = actual.number(index)
        require(observed == expected, f"{actual.file.name}: freeze at frame {index} shows counter {observed}, expected {expected}")
    for index, graded in ((seam - 2, True), (seam - 1, True), (seam, False), (seam + 1, False)):
        picture = actual.frame(index)
        reference = control.frame(held)
        # Compare luma across the decimal counter region after accounting for the
        # known warm tint. The binary counter separately proves source frame identity.
        errors = []
        for y in range(46, 77):
            for x in range(15, 80):
                rgb = pixel(reference, x, y)
                expected_luma = luma(warm(rgb) if graded else rgb)
                errors.append(abs(luma(pixel(picture, x, y)) - expected_luma))
        require(sum(errors) / len(errors) <= 6 and sum(e > 14 for e in errors) <= 0.05 * len(errors),
                f"{actual.file.name}: frozen luma/structure differs at {index / FPS:.3f}s")
        rgb = control.patch(held, COLOR_PATCH)
        near_rgb(actual.patch(index, COLOR_PATCH), warm(rgb) if graded else rgb,
                 f"{actual.file.name}: frozen color at {index / FPS:.3f}s")


def check_fade(actual, control):
    match_timing(actual, control)
    for second, graded in ((1, False), (3, True), (5.5, True), (7, False)):
        look(actual, control, round(second * FPS), graded, (GRAY_PATCH, COLOR_PATCH))

    prior, current = (control.patch(round(t * FPS), COLOR_PATCH) for t in (3.5, 5.5))
    warm_prior, warm_current = (warm(rgb) for rgb in (prior, current))
    require(current[0] - prior[0] >= 110, f"{control.file.name}: insufficient fade endpoint contrast")
    previous = 0
    for offset in range(FPS + 1):
        index = 4 * FPS + offset
        baseline = control.patch(index, COLOR_PATCH)
        adjusted = actual.patch(index, COLOR_PATCH)
        baseline_progress = (baseline[0] - prior[0]) / (current[0] - prior[0])
        progress = (adjusted[0] - warm_prior[0]) / (warm_current[0] - warm_prior[0])
        expected = offset / FPS
        require(abs(progress - expected) <= 0.085 and abs(progress - baseline_progress) <= 0.085
                and -0.035 <= progress - previous <= 0.10,
                f"{actual.file.name}: fade at {index / FPS:.3f}s = {progress:.3f}, "
                f"control {baseline_progress:.3f}, expected {expected:.3f}")
        near_rgb(adjusted, warm(baseline), f"{actual.file.name}: fade blend at {index / FPS:.3f}s")
        previous = progress

    samples = audio_check(actual, control)
    check_tone(samples, 1, 440, actual.file.name)
    check_tone(samples, 6, 880, actual.file.name)


def check(directory, pull_errors):
    def path(filename):
        require(filename not in pull_errors, pull_errors.get(filename))
        return directory / filename

    def result_file(suffix):
        log = json.loads(path(f"log_adjust_{suffix}.json").read_text(encoding="utf-8"))
        require(isinstance(log, dict), f"adjust_{suffix}: expected a log object")
        require(not log.get("error"), f"adjust_{suffix}: native export error {log.get('error')}")
        result = log.get("result")
        require(isinstance(result, dict) and isinstance(result.get("uri"), str) and result["uri"],
                f"adjust_{suffix}: missing native result URI")
        return path(f"out_adjust_{suffix}.mp4")

    def open_video(suffix):
        return video(result_file(suffix))

    def audio_and_look():
        actual, control = (open_video(suffix) for suffix in ("02", "02_base"))
        match_timing(actual, control)
        for second, graded in ((1, False), (4, True), (7, False)):
            look(actual, control, second * FPS, graded, (GRAY_PATCH, COLOR_PATCH))
        samples = audio_check(actual, control)
        check_tone(samples, 3, 440, actual.file.name)

    gates = (
        lambda: counter_check(open_video("01"), open_video("base"), 2, 6),
        audio_and_look,
        lambda: check_freeze(open_video("03"), open_video("base")),
        lambda: check_fade(open_video("04"), open_video("04_base")),
        lambda: counter_check(open_video("05"), open_video("05_base"), 2, 2.0625, slow=True),
    )
    print(f"{'Gate':<9} Result", flush=True)
    failed = False
    for number, gate in enumerate(gates, 1):
        gate_id = f"DV-AE-{number:02d}"
        try:
            gate()
            print(f"{gate_id:<9} PASS", flush=True)
        except CHECK_ERRORS as error:
            failed = True
            print(f"{gate_id:<9} FAIL", flush=True)
            print(f"  {gate_id}: {error}", file=sys.stderr)

    try:
        short = result_file("06")
        video_sec = stream_duration(short, "video")
        audio_sec = stream_duration(short, "audio")
        container_sec = float(media_info(short)["format"]["duration"])
        print(f"DV-AE-06  PASS (RR-2: export succeeded; video {video_sec:.3f}s, "
              f"audio {audio_sec:.3f}s, container {container_sec:.3f}s)")
    except CHECK_ERRORS as error:
        print(f"DV-AE-06  INFO (RR-2: {error})")
    return int(failed)


def main(args):
    mode = args.pop(0) if args and args[0] in ("--ios", "--android") else None
    if len(args) != 1 or not args[0] or args[0].startswith("-"):
        raise ValueError(f"usage: {sys.argv[1]} [--ios | --android] <dir>")
    device_tool = {"--ios": "xcrun", "--android": "adb"}
    for tool in ("ffprobe", "ffmpeg", *((device_tool[mode],) if mode else ())):
        require(shutil.which(tool), f"missing tool: {tool}")
    directory = Path(args[0]).resolve()
    if mode:
        directory.mkdir(parents=True, exist_ok=True)
    require(directory.is_dir(), f"not a directory: {directory}")
    return check(directory, pull(mode, directory) if mode else {})


try:
    sys.exit(main(sys.argv[2:]))
except CHECK_ERRORS as error:
    print(error, file=sys.stderr)
    sys.exit(2)
PYTHON
