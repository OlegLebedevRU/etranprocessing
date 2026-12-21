"""Build a synthetic Full HD desktop workload, without capturing a real screen."""

import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory


def build():
    with TemporaryDirectory() as work:
        rows = [
            f"{i:05}    NODE-{i % 173:03}     {i * 137 % 997:4} ms      {i * 41 % 99:2}%     "
            f"{i * 17 % 1000:3} KiB      {'READY' if i % 7 else 'RETRY'}"
            for i in range(120)
        ]
        Path(work, "rows.txt").write_text("\n".join(rows), encoding="ascii")
        filters = (
            "[0:v]drawbox=x=0:y=0:w=1920:h=88:color=0x304966:t=fill,"
            "drawtext=font=monospace:text='WORKSTATION    /    SESSION MONITOR':"
            "fontsize=34:fontcolor=white:x=44:y=24,"
            "drawbox=x=32:y=112:w=1856:h=928:color=0xeaf0f6:t=fill,"
            "drawtext=font=monospace:textfile=rows.txt:expansion=none:fontsize=30:line_spacing=16:"
            "fontcolor=0x193450:x=62:y='136-80*min(28,max(0,t-2))'[desk];"
            "[1:v]drawbox=x=0:y=0:w=iw:h=44:color=0x183048:t=fill,"
            "drawtext=font=monospace:text='Preview':x=16:y=10:fontsize=22:fontcolor=white[preview];"
            "[desk][preview]overlay=x='690+210*cos(t*0.8)':y='240+160*sin(t*0.6)':"
            "enable='between(t,3,14)+between(t,17,28)',"
            "drawtext=font=monospace:text='+':fontcolor=black:fontsize=38:borderw=2:"
            "bordercolor=white:x='900+810*cos(t*1.1)':y='510+390*sin(t*1.3)'"
        )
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
                "color=c=0x172b46:size=1920x1080:rate=15",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=960x540:rate=15",
                "-filter_complex",
                filters,
                "-frames:v",
                "450",
                "-c:v",
                "libx264",
                "-threads",
                "3",
                "-preset",
                "veryfast",
                "-pix_fmt",
                "yuv420p",
                "-profile:v",
                "high",
                "-level:v",
                "5.1",
                "-bf",
                "0",
                "-g",
                "15",
                "-b:v",
                "2100k",
                "-maxrate",
                "2800k",
                "-bufsize",
                "2800k",
                "-x264-params",
                "scenecut=0:repeat-headers=1:aud=1",
                "-f",
                "h264",
                str(Path(__file__).resolve().with_name("screen-motion.h264")),
            ],
            cwd=work,
            check=True,
        )


if __name__ == "__main__":
    build()
