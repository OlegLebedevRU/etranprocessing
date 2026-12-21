// A dedicated local document. Never navigate an existing portal tab or export cookies.
import { stripTypeScriptTypes } from "node:module";
import { readFile } from "node:fs/promises";
const html = `<!doctype html><html lang="ru"><meta charset="utf-8"><title>Tank · Экраны 1:1</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#0a111c;color:#e5edf7;font:15px system-ui}
main{height:100vh;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-template-rows:repeat(2,minmax(0,1fr));padding:14px;gap:14px}
section,article{overflow:hidden;background:#131f30;border:1px solid #293852;border-radius:12px;display:flex;flex-direction:column}
header{display:flex;justify-content:space-between;padding:11px 16px}
video{flex:1;min-height:0;width:100%;background:#06090e;object-fit:contain}
article{justify-content:center;padding:5%;gap:16px}b,output{color:#61e5b7}h1,p{margin:0}p{color:#b4c3db}time{font-size:clamp(28px,5vw,70px);font-variant-numeric:tabular-nums}
</style><main><article><b>TANK &nbsp; / &nbsp; WEBRTC</b><h1>Проверка экранов 1:1</h1><time>Подключение</time><p></p><output></output></article></main></html>`;

export async function showScreens(context, origin, targets, total, seconds) {
  const client = await readFile(
    new URL("../MenuBuilder/frontend/src/api/janusClient.ts", import.meta.url),
    "utf8",
  );
  const script =
    "data:text/javascript;base64," +
    Buffer.from(stripTypeScriptTypes(client)).toString("base64");
  const tab = await context.newPage();
  const url = origin + "/__tank_preview_" + crypto.randomUUID();
  await tab.route(url, (route) =>
    route.fulfill({ contentType: "text/html; charset=utf-8", body: html }),
  );
  await tab.goto(url);
  await tab.bringToFront();
  try {
    await tab.evaluate(
      async ({ script, targets, total, seconds }) => {
        const { JanusStreamingClient } = await import(script);
        const main = document.querySelector("main");
        document.querySelector("p").textContent =
          total +
          " трансляций   ·   " +
          targets.length +
          " в Chrome   ·   " +
          (total - targets.length) +
          " на Tank";
        const clock = document.querySelector("time"),
          status = document.querySelector("output");
        const screens = targets.map(({ device }) => {
          const box = document.createElement("section");
          box.innerHTML =
            "<header><strong></strong><output>Подключение</output></header><video muted playsinline autoplay></video>";
          main.insertBefore(box, main.lastElementChild);
          box.querySelector("strong").textContent = "Экран " + device;
          const video = box.querySelector("video"),
            label = box.querySelector("output");
          video.muted = true;
          const client = new JanusStreamingClient({
            onRemoteTrack(stream) {
              video.srcObject = stream;
              video.play().catch(() => {
                label.textContent = "Пауза";
              });
            },
            onError() {
              label.textContent = "Ошибка WebRTC";
            },
          });
          return { client, video, label, device };
        });
        let start, timer;
        const inspect = async () =>
          Promise.all(
            screens.map(async (s) => {
              const x = await s.client.getVideoReceiveStats();
              if (!x) return null;
              const {
                timestamp,
                framesDecoded,
                framesDropped,
                packetsReceived,
                packetsLost,
                bytesReceived,
                freezeCount,
                totalFreezesDuration,
                nackCount,
                pliCount,
                totalDecodeTime,
                decoderImplementation,
              } = x;
              const fps =
                s.prev && timestamp > s.prev.timestamp
                  ? (
                      ((framesDecoded - s.prev.framesDecoded) * 1000) /
                      (timestamp - s.prev.timestamp)
                    ).toFixed(1)
                  : "—";
              s.prev = x;
              const { videoWidth: width, videoHeight: height } = s.video;
              s.label.textContent =
                width +
                "×" +
                height +
                "   ·   " +
                fps +
                " кадр/с   ·   пропуски " +
                (framesDropped || 0);
              return {
                device: s.device,
                width,
                height,
                timestamp,
                framesDecoded,
                framesDropped,
                packetsReceived,
                packetsLost,
                bytesReceived,
                freezeCount,
                totalFreezesDuration,
                nackCount,
                pliCount,
                totalDecodeTime,
                decoderImplementation,
              };
            }),
          );
        const fmt = (sec) =>
          String(Math.floor(sec / 60)).padStart(2, "0") +
          ":" +
          String(sec % 60).padStart(2, "0");
        window.tankSample = async (event, renewals) => {
          if (event === "ready") start = performance.now();
          status.textContent = "Продления аренд   ·   " + renewals;
          return inspect();
        };
        window.tankStop = async () => {
          clearInterval(timer);
          clock.textContent = "Завершено";
          await Promise.all(
            screens.map(async (s) => {
              await s.client.stop();
              s.video.srcObject = null;
            }),
          );
        };
        timer = setInterval(() => {
          if (start)
            clock.textContent =
              fmt(Math.floor((performance.now() - start) / 1000)) +
              " / " +
              fmt(seconds);
          inspect().catch(() => {
            status.textContent = "Нет данных WebRTC";
          });
        }, 2000);
        await Promise.all(
          screens.map(({ client }, i) =>
            client.start({
              wsUrl: "wss://" + location.host + "/janus-ws",
              mountpointId: targets[i].mount,
              pin: targets[i].pin,
            }),
          ),
        );
      },
      { script, targets, total, seconds },
    );
    await tab.waitForFunction(
      () =>
        [...document.querySelectorAll("video")].every(
          (v) => v.videoWidth > 0 && v.currentTime > 0 && !v.paused,
        ),
      null,
      { timeout: 20000 },
    );
    return tab;
  } catch (e) {
    await tab.evaluate(() => window.tankStop?.()).catch(() => {});
    throw e;
  }
}
