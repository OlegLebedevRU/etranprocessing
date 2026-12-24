import {
  acquireControlLease, getJanusWsUrl, releaseControlLease, startDeviceStream,
  type CodecPolicy, type VideoSessionResponse,
} from "../api/video";
import { browserVideoCodecs } from "./browserVideoCodecs";
import { renewalSchedule } from "./sessionLifecycle";

export function janusTarget(media: Pick<VideoSessionResponse, "janus_ws" | "mountpoint_id" | "pin">) {
  return { wsUrl: getJanusWsUrl(media.janus_ws), mountpointId: media.mountpoint_id, pin: media.pin };
}

export async function acquirePublisher(deviceId: number, source: string, cameraOnly = false) {
  const mode = cameraOnly ? "camera" : source.startsWith("usb-camera:") ? "usb-camera" : "desktop";
  const channel = mode === "usb-camera" ? undefined : mode;
  const longLease = cameraOnly || source.startsWith("desktop:disp:l4rt2-");
  const source_id = cameraOnly ? "cam:ip000001" : (source.includes(":") && source.slice(source.indexOf(":") + 1)) || "0";
  const lease = await acquireControlLease(deviceId, "stream", longLease ? 60 : undefined, undefined, channel);
  return {
    id: lease.lease_id, mode, source_id,
    async start(profile: string, codec_policy: CodecPolicy, ticket?: string) {
      const qualityWriterKey = channel ? crypto.randomUUID() : undefined;
      const response = await startDeviceStream(deviceId, {
        mode, source_id, profile, lease_id: lease.lease_id, codec_policy,
        browser_codecs: browserVideoCodecs(),
        ...(cameraOnly ? { camera_admission_ticket: ticket } : {}),
      }, qualityWriterKey);
      if (!response.media) throw new Error("Media route unavailable");
      return {
        response, target: janusTarget(response.media),
        session: {
          pcSession: mode === "desktop",
          deviceId, leaseId: lease.lease_id, streamInstanceId: response.stream_instance_id,
          qualityWriterKey, ...renewalSchedule(lease.keepalive_sec, longLease ? channel : undefined, deviceId),
        },
      };
    },
  };
}

export async function releasePublisher(deviceId: number, leaseId: string, publisherOwned = true) {
  if (!publisherOwned) return;
  // The BFF stops the exact publisher before releasing its lease, including on pagehide.
  await releaseControlLease(deviceId, leaseId).catch(() => console.warn("Video lease release failed"));
}

export async function releaseOnPageHide(deviceId: number, leaseId: string) {
  await fetch(`/api/v1/video/devices/${deviceId}/control/lease/${leaseId}`, {
    method: "DELETE", keepalive: true, headers: { "X-Requested-With": "XMLHttpRequest" },
  }).catch(() => {});
}
