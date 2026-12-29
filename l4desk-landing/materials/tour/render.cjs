const { createCanvas, loadImage } = require("@napi-rs/canvas");
const fs = require("fs"),
  { spawn } = require("child_process"),
  { once } = require("events");
const dir = __dirname + "/../../site/images/studio/";
const out = __dirname + "/../../.preview/";
fs.mkdirSync(out, { recursive: true });
const W = 1600,
  H = 900,
  F = 24,
  T = 77;
const c = createCanvas(W, H),
  g = c.getContext("2d"),
  imgs = {};
const white = "#ffffff",
  ink = "#11223d",
  mint = "#77ebce",
  ice = "#94c3ff";
function rect(x, y, w, h, r, color, stroke) {
  g.beginPath();
  g.roundRect(x, y, w, h, r);
  if (color) {
    g.fillStyle = color;
    g.fill();
  }
  if (stroke) {
    g.strokeStyle = stroke;
    g.lineWidth = 2;
    g.stroke();
  }
}
function txt(str, x, y, size, color = white, bold = 700, align = "left") {
  g.font = bold + " " + size + 'px "Segoe UI"';
  g.fillStyle = color;
  g.textAlign = align;
  g.fillText(str, x, y);
}
function lines(arr, x, y, size, color, weight = 700, step = 1.18) {
  arr.forEach((s, i) =>
    txt(s, x, y + i * size * step, size, Array.isArray(color) ? color[i] || white : color, weight),
  );
}
const clamp = (v) => Math.min(1, Math.max(0, v)),
  ease = (v) => ((v = clamp(v)), v * v * (3 - 2 * v));
function alpha(a, fn) {
  g.save();
  g.globalAlpha *= clamp(a);
  fn();
  g.restore();
}
function pic(id, x, y, w, r = 18) {
  const im = imgs[id],
    h = (w * im.height) / im.width;
  g.save();
  rect(x, y, w, h, r);
  g.clip();
  g.drawImage(im, x, y, w, h);
  g.restore();
  rect(x, y, w, h, r, null, "#accdff4d");
}
function brand(t) {
  rect(78, 55, 54, 54, 14, "#316aff");
  rect(89, 69, 21, 15, 2, null, white);
  rect(100, 77, 21, 15, 2, "#316aff", white);
  txt("L4Desk", 148, 96, 39);
  txt("l4desk.ru", 1522, 94, 29, "#c7ddff", 600, "right");
  for (const [i, s] of [0, 11.55, 16.9, 32.65, 54.48, 69.05].entries()) {
    let d = [11.55, 16.9, 32.65, 54.48, 69.05, T][i] - s;
    rect((s / T) * W, 890, (d / T) * W - 5, 10, 0, "#274372");
    if (t > s) rect((s / T) * W, 890, ((d / T) * W - 5) * clamp((t - s) / d), 10, 0, "#6faeff");
  }
}
function bullet(x, y, n, label, now, delay) {
  let k = ease((now - delay) / 0.28);
  alpha(0.38 + 0.62 * k, () => {
    rect(x, y, 46, 46, 23, k > 0.7 ? "#79f1d5" : "#92b4ef");
    txt(n, x + 23, y + 32, 25, ink, 700, "center");
    txt(label, x + 63, y + 33, 30);
  });
}
function screen(id, title, sub, now, crop, highlight) {
  txt(title, 78, 185, 52);
  txt(sub, 1520, 183, 25, ice, 600, "right");
  let x = 256,
    y = 223,
    w = 1088,
    h = 612;
  rect(x - 7, y - 7, w + 14, h + 14, 21, "#96c2ff25", "#bcd9ff45");
  const im = imgs[id],
    f = im.width / 800;
  g.save();
  rect(x, y, w, h, 16);
  g.clip();
  let z = crop ? ease((now - crop[0]) / 0.9) : 0,
    b = crop ? crop[3] : 1;
  let width = 800 * (1 - z + z / b),
    sx = z * (crop?.[1] || 0),
    sy = z * (crop?.[2] || 0),
    m = w / width;
  g.drawImage(im, sx * f, sy * f, width * f, ((width * 9) / 16) * f, x, y, w, h);
  if (id === "console" && now < 1.6) {
    const xx = x + (128 - sx) * m,
      yy = y + (159 - sy) * m;
    rect(xx, yy, 147 * m, 15 * m, 0, "#0c1622");
    rect(x + (44 - sx) * m, yy + 16 * m, 749 * m, 217 * m, 0, "#0c1622");
    const typed = "sc query Spooler".slice(0, Math.floor(clamp((now - 0.22) / 1.14) * 16));
    g.fillStyle = "#ffe195";
    g.font = "600 " + m * 10 + "px Consolas";
    g.textAlign = "left";
    g.fillText(typed + "▌", xx, yy + 11 * m);
  }
  if (highlight) {
    let [delay, u, v, a, b] = highlight;
    let k = ease((now - delay) / 0.32);
    let px = x + (u - sx) * m,
      py = y + (v - sy) * m;
    alpha(k, () => {
      rect(px, py, a * m, b * m, 9, "#41d5a430", "#14bf9a");
      let xx = px + a * m - 8 + 100 * (1 - k),
        yy = py + b * m - 6 + 40 * (1 - k);
      g.save();
      g.translate(xx, yy);
      g.beginPath();
      g.moveTo(0, 0);
      g.lineTo(9, 43);
      g.lineTo(18, 30);
      g.lineTo(31, 50);
      g.lineTo(40, 44);
      g.lineTo(26, 24);
      g.lineTo(42, 20);
      g.closePath();
      g.fillStyle = "#153360";
      g.fill();
      g.lineWidth = 3;
      g.strokeStyle = "white";
      g.stroke();
      g.restore();
    });
  }
  g.restore();
}
const scenes = [
  [
    0,
    (t) => {
      txt("ЗАЯВКА В ПОДДЕРЖКУ", 80, 259, 25, mint);
      lines(["Не печатаются", "накладные"], 76, 361, 72, [white, ice]);
      lines(["Удалённая помощь", "прямо из браузера"], 80, 555, 39, "#d7e7ff", 500, 1.3);
      pic("desk", 678, 221, 849);
      alpha(ease((t - 0.75) / 0.48), () => {
        rect(879, 627 - 12 * ease(t - 1), 536, 104, 22, white);
        rect(906, 655 - 12 * ease(t - 1), 48, 48, 13, "#dcf8f2");
        txt("✓", 930, 690 - 12 * ease(t - 1), 32, "#007561", 700, "center");
        txt("ПК 241   ·   Диспетчерская", 978, 688 - 12 * ease(t - 1), 30, ink);
      });
    },
  ],
  [
    4.57,
    (t) =>
      screen(
        "desk",
        "Рабочий стол клиента",
        "01     /     В браузере",
        t,
        [2, 105, 6, 1.15],
        [3.25, 600, 39, 106, 30],
      ),
  ],
  [
    11.55,
    (t) =>
      screen(
        "console",
        "Работает ли служба печати?",
        "02     /     Консоль",
        t,
        [0.26, 30, 95, 1.85],
        [2, 94, 220, 212, 27],
      ),
  ],
  [
    16.9,
    (t) => {
      txt("ДИАГНОСТИКА WINDOWS", 80, 266, 25, mint);
      lines(["Компьютер", "тормозит?"], 76, 370, 74, [white, ice]);
      lines(["Проверим диски", "и оперативную память"], 80, 557, 36, "#d7e7ff", 500, 1.4);
      pic("windows", 674, 221, 850);
    },
  ],
  [
    21.64,
    (t) =>
      screen(
        "windows",
        "Диагностика в чате устройства",
        "03     /     Пример с учебными данными",
        t,
        [0.95, 6, 64, 1.63],
        [2.5, 35, 187, 313, 49],
      ),
  ],
  [
    27.66,
    (t) =>
      screen(
        "windows",
        "Вы решаете, что передать ассистенту",
        "Данные для вопроса",
        t,
        [0.08, 6, 170, 1.65],
        [0.9, 36, 241, 234, 37],
      ),
  ],
  [
    32.65,
    (t) => {
      txt("ПРИМЕР ДЛЯ 1С-ФРАНЧАЙЗИ", 80, 240, 26, mint);
      lines(["«Из филиала", "не пришли", "документы»"], 78, 356, 72, [white, white, ice]);
      rect(780, 231, 736, 467, 28, "#132f60", "#426097");
      txt("Как проверить обмен в 1С", 832, 318, 42);
      txt("Расширение под заказ", 832, 370, 30, ice, 500);
      bullet(833, 421, "1", "Сверить время обмена", t, 3.2);
      bullet(833, 504, "2", "Найти ошибку в журнале", t, 5.1);
      bullet(833, 587, "3", "Собрать сводку для заявки", t, 7.3);
    },
  ],
  [
    41,
    (t) => {
      txt("РАЗРАБОТКА ПОД ЗАКАЗ", 80, 222, 25, mint);
      lines(["Ваш опыт —", "в инструментах", "ИИ-ассистента"], 76, 316, 61, [white, white, ice]);
      bullet(80, 533, "1", "Разбираем регламент", t, 0);
      bullet(80, 608, "2", "Создаём расширение", t, 3.9);
      bullet(80, 683, "3", "Передаём команде", t, 8.5);
      pic("expertise", 672, 194, 856, 32);
    },
  ],
  [
    49.75,
    (t) => {
      txt("ПЕРВАЯ ЛИНИЯ   /   ПРИМЕР ДЛЯ 1С", 80, 223, 25, mint);
      lines(["Результат", "для инженера"], 76, 340, 65, [white, ice]);
      lines(["Проверку можно повторить", "на другом рабочем месте."], 80, 530, 36, "#d7e7ff", 500, 1.4);
      rect(753, 225, 760, 447, 32, "#f3f8ff");
      txt("Обмен с филиалом", 805, 315, 44, ink);
      txt("Пример сводки расширения под заказ", 805, 370, 29, "#536783", 500);
      for (const [i, s] of [
        "09:00    Последний успешный обмен",
        "10:00    Нет связи с сервером",
        "10:05    Повторная попытка не удалась",
      ].entries()) {
        alpha(ease((t - 0.25 - i * 0.72) / 0.33), () => {
          rect(806, 427 + i * 73, 15, 15, 8, i ? "#eea02b" : "#17b995");
          txt(s, 845, 445 + i * 73, 28, ink, 600);
        });
      }
    },
  ],
  [54.48, (t) => screen("screens", "Четыре рабочих места в одной вкладке", "04     /     Видеостена", t)],
  [59.24, (t) => screen("cameras", "Трансляции с IP-камер", "Склад   ·   Пример видеостены", t)],
  [
    62.43,
    (t) => {
      txt("СЦЕНАРИЙ ПОД ЗАКАЗ", 80, 229, 25, mint);
      lines(["Снимки в момент", "разгрузки"], 78, 333, 63, [white, ice]);
      lines(
        ["В перспективе выбранные", "кадры смогут дополнить", "вопрос к ИИ."],
        80,
        520,
        36,
        "#daebff",
        500,
        1.35,
      );
      pic("camera-series", 724, 203, 796, 30);
    },
  ],
  [
    69.05,
    (t) => {
      txt("БЕСПЛАТНЫЙ ПИЛОТ   /   ДО 10 ПК", 80, 248, 25, mint);
      lines(["Начните с одного", "компьютера"], 76, 351, 65, [white, ice]);
      rect(80, 521, 327, 94, 17, "#2965ff");
      txt("l4desk.ru  ↗", 115, 582, 43);
      txt("Или обсудим вашего ИИ-ассистента", 80, 701, 30, "#d9eaff", 500);
      pic("desk", 710, 221, 814);
      pic("windows", 899, 446, 570);
    },
  ],
];
function frame(t) {
  g.fillStyle = "#061631";
  g.fillRect(0, 0, W, H);
  const bg = g.createRadialGradient(1170, 375, 0, 1170, 375, 1140);
  bg.addColorStop(0, "#1c478e");
  bg.addColorStop(1, "#071630");
  g.fillStyle = bg;
  g.fillRect(0, 0, W, H);
  for (let x = 827; x < W; x += 60) rect(x, 0, 1, H, 0, "#accaff09");
  for (let y = 0; y < H; y += 60) rect(827, y, W - 827, 1, 0, "#accaff09");
  brand(t);
  let i = scenes.findLastIndex(([s]) => s <= t);
  const [s, draw] = scenes[i],
    e = scenes[i + 1]?.[0] || T + 1;
  let a = i ? ease((t - s) / 0.24) : 1;
  g.save();
  g.translate(0, (1 - a) * 18);
  alpha(a * ease((e - t) / 0.17), () => draw(t - s));
  g.restore();
}
(async () => {
  for (const id of [
    "desk",
    "console",
    "screens",
    "cameras",
    "assistant",
    "expertise",
    "camera-series",
    "windows",
  ])
    imgs[id] = await loadImage(id === "windows" ? __dirname + "/windows-demo.png" : dir + id + ".webp");
  if (process.argv[2] === "test") {
    for (const [i, [s]] of scenes.entries()) {
      frame((scenes[i + 1]?.[0] || T) - 0.55);
      fs.writeFileSync(out + "frame" + i + ".jpg", c.toBuffer("image/jpeg", 87));
    }
    return;
  }
  const ff = spawn(
    process.argv[2] || "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgba",
      "-s",
      "1600x900",
      "-r",
      String(F),
      "-i",
      "pipe:0",
      "-i",
      process.argv[3] || dir + "support-tour.mp4",
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-threads",
      "5",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "17",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "112k",
      "-movflags",
      "+faststart",
      out + "support-tour.mp4",
    ],
    { stdio: ["pipe", "inherit", "inherit"] },
  );
  ff.on("error", (error) => {
    throw error;
  });
  for (let i = 0; i < T * F; i++) {
    frame(i / F);
    if (i === 90) fs.writeFileSync(out + "support-tour.jpg", c.toBuffer("image/jpeg", 87));
    if (!ff.stdin.write(c.data())) await once(ff.stdin, "drain");
  }
  ff.stdin.end();
  const [code] = await once(ff, "close");
  process.exitCode = code;
})();
