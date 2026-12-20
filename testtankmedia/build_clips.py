"""Generate three loopable Annex B sources on the workstation."""

import subprocess
from pathlib import Path

SEGMENTS = [
    (0, 0, 96, 12),
    (84, 0, 12, 96),
    (84, 96, 12, 96),
    (0, 180, 96, 12),
    (0, 96, 12, 96),
    (0, 0, 12, 96),
    (0, 90, 96, 12),
]


def build(index: int, digits: str) -> None:
    filters = [f"hue=h={120 * (index - 1)}", "drawbox=40:40:160:256:black:t=fill"]
    for s in digits:
        x, y, w, h = SEGMENTS[int(s)]
        filters.append(f"drawbox={72 + x}:{72 + y}:{w}:{h}:white:t=fill")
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
            "testsrc2=size=1920x1080:rate=20",
            "-vf",
            ",".join(filters),
            "-frames:v",
            "300",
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
            "20",
            "-b:v",
            "2300k",
            "-maxrate",
            "2800k",
            "-bufsize",
            "2800k",
            "-x264-params",
            "scenecut=0:repeat-headers=1:aud=1",
            "-f",
            "h264",
            str(Path(__file__).with_name(f"cam{index}.h264")),
        ],
        check=True,
    )


if __name__ == "__main__":
    for number, segments in enumerate(("12", "01643", "01623"), 1):
        build(number, segments)
