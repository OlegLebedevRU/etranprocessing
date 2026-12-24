import React, { useCallback, useEffect, useRef, useState } from "react";
import { ControlAgentStatus } from "../api/video";

export interface RemoteControlOverlayProps {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  active: boolean;
  presence: ControlAgentStatus | null;
  sendMove: (x: number, y: number) => void;
  sendClick: (x: number, y: number, button?: "left" | "right") => Promise<any>;
  sendDrag: (x: number, y: number, toX: number, toY: number) => boolean;
  sendWheel: (x: number, y: number, delta: number) => boolean;
  sendKey?: (kind: "down" | "up" | "press", vk: number, text?: string) => boolean | Promise<any>;
  isCameraMode?: boolean;
  streamMode?: string;
  pointerPaused: boolean;
  onPointerPaused: React.Dispatch<React.SetStateAction<boolean>>;
  onGeometryKnown: (known: boolean) => void;
  fullSourceFrame?: boolean;
}

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export default function RemoteControlOverlay({
  videoRef,
  active,
  presence,
  sendMove,
  sendClick,
  sendDrag,
  sendWheel,
  sendKey,
  isCameraMode = false,
  streamMode: propStreamMode,
  pointerPaused, onPointerPaused: setPointerPaused, onGeometryKnown,
  fullSourceFrame = false,
}: RemoteControlOverlayProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [desktopRect, setDesktopRect] = useState<Rect | null>(null);
  const [geometryKnown, setGeometryKnown] = useState<boolean>(true);
  useEffect(() => onGeometryKnown(!active || geometryKnown), [active, geometryKnown, onGeometryKnown]);
  const dragStartRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    if (!active) setPointerPaused(false);
  }, [active, setPointerPaused]);

  const streamMode = propStreamMode ?? presence?.stream?.mode;

  // Recalculate contentRect and desktopRect based on video dimensions and container dimensions
  const updateRects = useCallback(() => {
    const container = containerRef.current;
    const video = videoRef.current;
    if (!container || !video) {
      setDesktopRect(null);
      return;
    }

    const cWidth = container.clientWidth;
    const cHeight = container.clientHeight;
    const vWidth = video.videoWidth || 1920;
    const vHeight = video.videoHeight || 1080;

    if (cWidth <= 0 || cHeight <= 0 || vWidth <= 0 || vHeight <= 0) {
      setDesktopRect(null);
      return;
    }

    // 1. contentRect from object-fit: contain
    const videoAspect = vWidth / vHeight;
    const containerAspect = cWidth / cHeight;

    let contentLeft = 0;
    let contentTop = 0;
    let contentWidth = cWidth;
    let contentHeight = cHeight;

    if (videoAspect > containerAspect) {
      // Letterbox (black bars top & bottom)
      contentWidth = cWidth;
      contentHeight = cWidth / videoAspect;
      contentLeft = 0;
      contentTop = (cHeight - contentHeight) / 2;
    } else {
      // Pillarbox (black bars left & right)
      contentHeight = cHeight;
      contentWidth = cHeight * videoAspect;
      contentTop = 0;
      contentLeft = (cWidth - contentWidth) / 2;
    }

    // 2. ffmpeg frame internal padding calculation
    const screen = presence?.screen;
    if (screen && screen.virtual_width > 0 && screen.virtual_height > 0) {
      setGeometryKnown(true);
      if (fullSourceFrame) {
        // Modern desktop capture fills the coded frame with the selected
        // source. A lower coded raster does not introduce virtual-screen bars.
        setDesktopRect({ left: Math.round(contentLeft), top: Math.round(contentTop),
          width: Math.round(contentWidth), height: Math.round(contentHeight) });
        return;
      }
      const desktopAspect = screen.virtual_width / screen.virtual_height;

      let dLeft = contentLeft;
      let dTop = contentTop;
      let dWidth = contentWidth;
      let dHeight = contentHeight;

      if (desktopAspect > videoAspect) {
        dWidth = contentWidth;
        dHeight = contentWidth / desktopAspect;
        dLeft = contentLeft;
        dTop = contentTop + (contentHeight - dHeight) / 2;
      } else {
        dHeight = contentHeight;
        dWidth = contentHeight * desktopAspect;
        dTop = contentTop;
        dLeft = contentLeft + (contentWidth - dWidth) / 2;
      }

      setDesktopRect({
        left: Math.round(dLeft),
        top: Math.round(dTop),
        width: Math.round(dWidth),
        height: Math.round(dHeight),
      });
    } else {
      // Screen geometry not yet reported by agent
      setGeometryKnown(false);
      setDesktopRect({
        left: Math.round(contentLeft),
        top: Math.round(contentTop),
        width: Math.round(contentWidth),
        height: Math.round(contentHeight),
      });
    }
  }, [presence?.screen, videoRef, fullSourceFrame]);

  // Recalculate on resize, presence change, or video load
  useEffect(() => {
    updateRects();

    const container = containerRef.current;
    if (!container) return;

    const resizeObserver = new ResizeObserver(() => {
      updateRects();
    });
    resizeObserver.observe(container);

    const video = videoRef.current;
    const onVideoResize = () => {
      const drag = dragStartRef.current;
      dragStartRef.current = null;
      if (drag) {
        suppressClickRef.current = true;
        if (container.hasPointerCapture(drag.pointerId)) container.releasePointerCapture(drag.pointerId);
      }
      updateRects();
    };
    if (video) {
      video.addEventListener("loadedmetadata", updateRects);
      video.addEventListener("resize", onVideoResize);
    }

    return () => {
      resizeObserver.disconnect();
      if (video) {
        video.removeEventListener("loadedmetadata", updateRects);
        video.removeEventListener("resize", onVideoResize);
      }
    };
  }, [updateRects, videoRef, active]);

  // Native non-passive listener keeps the browser page still while scrolling the terminal.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !active || isCameraMode || streamMode !== "desktop") return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (pointerPaused || !geometryKnown || !desktopRect) return;
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left - desktopRect.left;
      const py = e.clientY - rect.top - desktopRect.top;
      if (px < 0 || py < 0 || px > desktopRect.width || py > desktopRect.height || e.deltaY === 0) return;
      const x = Math.max(0, Math.min(65535, Math.round(px / desktopRect.width * 65535)));
      const y = Math.max(0, Math.min(65535, Math.round(py / desktopRect.height * 65535)));
      const units = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 40
        : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? e.deltaY * 600 : e.deltaY;
      const ticks = Math.max(1, Math.min(10, Math.round(Math.abs(units) / 100)));
      sendWheel(x, y, -Math.sign(units) * ticks * 120);
    };
    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", handleWheel);
    };
  }, [active, isCameraMode, streamMode, pointerPaused, geometryKnown, desktopRect, sendWheel]);

  const getNormalizedCoordinates = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!desktopRect || !containerRef.current) return null;
    const rect = containerRef.current.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;

    if (
      px < desktopRect.left ||
      px > desktopRect.left + desktopRect.width ||
      py < desktopRect.top ||
      py > desktopRect.top + desktopRect.height
    ) {
      return null;
    }

    const normX = Math.round(
      ((px - desktopRect.left) / desktopRect.width) * 65535
    );
    const normY = Math.round(
      ((py - desktopRect.top) / desktopRect.height) * 65535
    );

    const clampedX = Math.max(0, Math.min(65535, normX));
    const clampedY = Math.max(0, Math.min(65535, normY));
    return { x: clampedX, y: clampedY };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!active || pointerPaused || isCameraMode || streamMode !== "desktop" || !geometryKnown) return;
    if (dragStartRef.current) return;
    const coords = getNormalizedCoordinates(e);
    if (!coords) return;
    sendMove(coords.x, coords.y);
  };

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (!active || pointerPaused || isCameraMode || streamMode !== "desktop" || !geometryKnown) return;
    // Left-click only, no modifiers
    if (e.button !== 0 || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) {
      return;
    }

    const coords = getNormalizedCoordinates(
      e as unknown as React.PointerEvent<HTMLDivElement>
    );
    if (!coords) return;

    void sendClick(coords.x, coords.y, "left");
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!active || pointerPaused || isCameraMode || streamMode !== "desktop" || !geometryKnown ||
        e.button !== 0 || e.target !== e.currentTarget) return;
    const start = getNormalizedCoordinates(e);
    if (!start) return;
    suppressClickRef.current = false;
    dragStartRef.current = { pointerId: e.pointerId, ...start };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start || start.pointerId !== e.pointerId) return;
    dragStartRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    const end = getNormalizedCoordinates(e);
    if (end && Math.hypot(end.x - start.x, end.y - start.y) > 500) {
      suppressClickRef.current = true;
      sendDrag(start.x, start.y, end.x, end.y);
    }
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!active || pointerPaused || isCameraMode || streamMode !== "desktop" || !geometryKnown) return;
    const coords = getNormalizedCoordinates(
      e as unknown as React.PointerEvent<HTMLDivElement>
    );
    if (!coords) {
      // Do not suppress or send if click is on video bars / outside active desktop
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    void sendClick(coords.x, coords.y, "right");
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!active || isCameraMode || streamMode !== "desktop") return;
    if (e.key === "F8") {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) setPointerPaused((paused) => !paused);
      return;
    }
    if (pointerPaused || !sendKey) return;
    if (e.key === "F5" || e.key === "F12" || (e.ctrlKey && e.key === "r")) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    sendKey("down", e.keyCode, e.key.length === 1 ? e.key : undefined);
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!active || pointerPaused || isCameraMode || streamMode !== "desktop" || !sendKey || e.key === "F8") return;
    if (e.key === "F5" || e.key === "F12" || (e.ctrlKey && e.key === "r")) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    // The key-up event releases the virtual key; sending text again inserts
    // the same printable character a second time on the terminal.
    sendKey("up", e.keyCode);
  };

  if (!active || isCameraMode || streamMode !== "desktop") return null;

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onPointerMove={handlePointerMove}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => { dragStartRef.current = null; }}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault();
      }}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        height: "100%",
        zIndex: 10,
        cursor: pointerPaused ? "default" : "crosshair",
        userSelect: "none",
        touchAction: "none",
        outline: "none",
      }}
    />
  );
}
