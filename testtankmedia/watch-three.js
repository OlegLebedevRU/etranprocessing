// Playwright CLI run-code. Use an existing authenticated testtankmedia tab.
// All three players must advance in the same 10-second interval.
async (page) => {
  const who = await page.evaluate(async () => {
    if (location.protocol !== "https:") return null;
    const r = await fetch("/api/auth/me");
    if (!r.ok) return null;
    const u = await r.json();
    return u.username === "testtankmedia" && Number(u.org_id) === 1 && u.role_id === 3
      ? location.origin : null;
  });
  if (!who) throw new Error("Log in as testtankmedia in Platerra before running");
  const ids = [1000014, 1000015, 1000016];
  const available = async (beforeStart = false) => page.evaluate(async ({ids, beforeStart}) => {
    const devices = await Promise.all(ids.map(async id => {
      const r = await fetch("/api/cameras/" + id);
      if (!r.ok) return false;
      const d = await r.json();
      if (d.device_id !== id || d.terminal_online !== true || d.lease_active !== false) return false;
      if (!beforeStart) return true;
      // Presence can arrive before gauge 84. Tank only emits periodic snapshots
      // and cannot answer the portal's on-demand refresh RPC.
      const snapshot = d.snapshot;
      const age = Date.now() - Date.parse(snapshot?.received_at);
      return age >= 0 && age < 15000 && snapshot.media_observations?.some(
        track => track.source_id === "cam:ip000001" && track.actual_track
      );
    }));
    return devices.every(Boolean);
  }, {ids, beforeStart});
  const tabs = [];
  const all = async action => {
    const results = await Promise.allSettled(tabs.map(action));
    const failed = results.find(item => item.status === "rejected");
    if (failed) throw failed.reason;
    return results.map(item => item.value);
  };
  const measure = t => t.evaluate(() => {
    const v = document.querySelector("video");
    if (!v || !v.srcObject || v.paused || v.videoWidth === 0) throw new Error("No playback");
    const q = v.getVideoPlaybackQuality();
    return { frames: q.totalVideoFrames, dropped: q.droppedVideoFrames,
      width: v.videoWidth, height: v.videoHeight, ms: performance.now() };
  });
  const result = [];
  try {
    for (const id of ids) tabs.push(await page.context().newPage());
    await all(async (t, i) => {
      await t.goto(who + "/cameras", {waitUntil:"domcontentloaded", timeout:15000});
      const card = t.getByRole("button").filter({hasText:"testtankmedia-0" + (i+1)})
        .filter({hasText:String(ids[i])});
      await card.waitFor({timeout:15000});
      if (await t.evaluate(() => location.origin) !== who) throw new Error("Unexpected origin");
    });
    // Check immediately before selecting the cards, after the three pages load.
    for (let i=0; !await available(true); i++) {
      if (i===8) throw new Error("Check camera presence, leases and fresh gauge 84");
      await page.waitForTimeout(2000);
    }
    await all(async (t,i) => {
      await t.getByRole("button").filter({hasText:"testtankmedia-0" + (i+1)})
        .filter({hasText:String(ids[i])}).click({timeout:5000});
      await t.waitForFunction(id => {
        const v = document.querySelector("video");
        return document.body.innerText.includes("№ " + id + " · testtankmedia-") &&
          v?.srcObject && v.videoWidth > 0 && !v.paused;
      }, ids[i], {timeout:45000, polling:250});
    });
    const first = await all(measure);
    await page.waitForTimeout(10000);
    const last = await all(measure);
    for (let i=0; i<ids.length; i++) {
      const x=first[i], y=last[i], frames=y.frames-x.frames, dropped=y.dropped-x.dropped;
      if (frames<=dropped || dropped<0) throw new Error("Stalled camera " + ids[i]);
      result.push({device_id:ids[i], width:y.width, height:y.height, frames, dropped,
        fps:Math.round(100000*(frames-dropped)/(y.ms-x.ms))/100});
    }
  } finally {
    await Promise.allSettled(tabs.map(async t => {
      try {
        const stop = t.locator('button[aria-label="Остановить просмотр"],button[aria-label="Отменить запуск"]');
        if (await stop.count() === 1) {
          await stop.click({timeout:5000});
          await stop.waitFor({state:"hidden", timeout:8000});
        }
      } finally {
        await t.close();
      }
    }));
    for (let i=0; i<10; i++) {
      if (await available()) break;
      if (i===9) throw new Error("Check test camera leases and connectivity");
      await page.waitForTimeout(1000);
    }
  }
  return result;
}
