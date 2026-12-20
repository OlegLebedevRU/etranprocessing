// Install with Playwright addInitScript in the three isolated camera tabs only.
// No SDP, addresses, tokens, or media content are retained.
(() => {
  const peers = new Set();
  const created = new WeakMap();
  const firstFrame = new WeakMap();
  let start;
  const Native = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends Native {
    constructor(...args) {
      super(...args);
      created.set(this, performance.now());
      peers.add(this);
    }
    close() {
      peers.delete(this);
      super.close();
    }
  };
  document.addEventListener("playing", e => {
    const v = e.target;
    if (v instanceof HTMLVideoElement && v.srcObject && !firstFrame.has(v.srcObject)) {
      const stream = v.srcObject;
      v.requestVideoFrameCallback(now => {
        if (!firstFrame.has(stream)) firstFrame.set(stream, now);
      });
    }
  }, true);
  window.testtankmedia = {
    begin() { start = performance.now(); },
    async sample() {
      const rows = [];
      for (const pc of peers) {
        const stats = await pc.getStats();
        for (const s of stats.values()) {
          if (s.type !== "inbound-rtp" || s.kind !== "video") continue;
          const v = [...document.querySelectorAll("video")].find(el =>
            el.srcObject?.getVideoTracks?.().some(t => t.id === s.trackIdentifier));
          const frameTime = v && firstFrame.get(v.srcObject);
          rows.push({
            time: s.timestamp, state: pc.connectionState,
            firstFrameMs: frameTime && start != null ? frameTime - start : null,
            setupMs: start != null ? created.get(pc) - start : null,
            codec: stats.get(s.codecId)?.mimeType,
            width: s.frameWidth, height: s.frameHeight,
            decoded: s.framesDecoded, dropped: s.framesDropped, fps: s.framesPerSecond,
            received: s.packetsReceived, lost: s.packetsLost, bytes: s.bytesReceived,
            jitterMs: s.jitter == null ? null : s.jitter * 1000,
            frozenSeconds: s.totalFreezesDuration, freezes: s.freezeCount,
            bufferSeconds: s.jitterBufferDelay, bufferSamples: s.jitterBufferEmittedCount
          });
        }
      }
      return rows;
    }
  };
})();
