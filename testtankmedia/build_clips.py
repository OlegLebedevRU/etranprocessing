"""Generate three loopable Annex B sources on the workstation."""

import subprocess
from pathlib import Path

from desktop import DISPLAY_PROFILES
from media import FPS, SCREEN_FPS

SEGMENTS = [
    (0, 0, 96, 12),
    (84, 0, 12, 96),
    (84, 96, 12, 96),
    (0, 180, 96, 12),
    (0, 96, 12, 96),
    (0, 0, 12, 96),
    (0, 90, 96, 12),
]


def build(index: int, digits: str, profile: str | None = None, *, low_camera: bool = False) -> None:
    screen = profile is not None
    prefix = "screen" if screen else "cam"
    fps = SCREEN_FPS if screen else FPS
    filters = [f"hue=h={120 * (index - 1)}", "drawbox=40:40:160:256:black:t=fill"]
    if screen:
        filters += [
            "drawbox=230:40:1600:960:0x142B44:t=fill",
            "drawbox=230:40:1600:64:0x3B77B1:t=fill",
            "drawbox=262:136:260:832:0x29496B:t=fill",
            "drawbox=550:136:1248:832:0xDFEAF4:t=fill",
            "drawbox=580:176:510:32:0x192F45:t=fill",
            "drawbox=580:258:1120:2:0x7794AC:t=fill",
            *[
                f"drawbox=580:{300 + 44 * n}:{360 + (n * 113) % 600}:16:0x60819B:t=fill"
                for n in range(12)
            ],
            "drawbox=580:880:1160:36:0xB0C7DC:t=fill",
            *[
                f"drawbox={580 + n * 58}:880:54:36:0x008B72:t=fill:enable='gte(mod(t,5),{n / 4})'"
                for n in range(20)
            ],
        ]
    for s in digits:
        x, y, w, h = SEGMENTS[int(s)]
        filters.append(f"drawbox={72 + x}:{72 + y}:{w}:{h}:white:t=fill")
    if low_camera:
        prefix = "cam-low"
        filters.append("scale=960:540")
    if profile == "low":
        prefix = "screen-low"
        track = DISPLAY_PROFILES[profile]
        filters.append(f"scale={track['width']}:{track['height']}")
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-y",
            "-f",
            "lavfi",
            "-i",
            f"testsrc2=size=1920x1080:rate={fps}",
            "-vf",
            ",".join(filters),
            "-frames:v",
            str(fps * 15),
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-threads",
            "3",
            "-pix_fmt",
            "yuv420p",
            "-profile:v",
            "high",
            "-level:v",
            "5.1",
            "-bf",
            "0",
            "-g",
            str(fps),
            "-b:v",
            "750k" if low_camera else "2300k",
            "-maxrate",
            "2800k",
            "-bufsize",
            "2800k",
            "-x264-params",
            "scenecut=0:repeat-headers=1:aud=1",
            "-f",
            "h264",
            str(Path(__file__).with_name(f"{prefix}{index}.h264")),
        ],
        check=True,
    )


if __name__ == "__main__":
    for number, segments in enumerate(("12", "01643", "01623"), 1):
        build(number, segments)
        build(number, segments, low_camera=True)
        for profile in DISPLAY_PROFILES:
            build(number, segments, profile)
