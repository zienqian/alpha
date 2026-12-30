import { NativeImagePool, RGBA, resolveImageRenderProtocol, type ImageRenderable, type ImageRenderProtocol } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useMotion } from "../motion";
import { colors } from "../theme";
import { brailleMorph, morphingInfinity, rasterMorph } from "../morphing-infinity";

function MorphingImage({ elapsed, color, protocol, onError }: { elapsed: number; color: string; protocol: ImageRenderProtocol; onError: () => void }) {
  const renderer = useRenderer();
  const node = useRef<ImageRenderable>(null);
  const pool = useRef<NativeImagePool | null>(null);
  useLayoutEffect(() => {
    const images = new NativeImagePool({ width: morphingInfinity.width, height: morphingInfinity.height, capacity: 3, owner: renderer.nativeScene.resourceContext });
    pool.current = images;
    return () => { pool.current = null; images.dispose(); };
  }, [renderer]);
  useLayoutEffect(() => {
    const coverage = rasterMorph(elapsed), rgba = RGBA.fromHex(color).toInts();
    if (!node.current || !pool.current) return;
    try {
      const pixels = new Uint8Array(coverage.length * 4);
      coverage.forEach((alpha, index) => pixels.set([rgba[0], rgba[1], rgba[2], alpha], index * 4));
      const frame = pool.current.publishRgba(pixels);
      if (frame) {
        // ImageRenderable retains its own frame synchronously, then releases the previous one after loading.
        try { node.current.source = frame; } finally { frame.dispose(); }
      }
    } catch { onError(); }
  }, [elapsed, color, onError, renderer]);
  return <image id="activity-spinner-image" ref={node} width={morphingInfinity.columns} height={1}
    fit="fit" protocol={protocol} onError={onError} />;
}

export function Spinner(props: { active: boolean; color?: string }) {
  const renderer = useRenderer();
  const moving = useMotion(props.active);
  const [imageFailed, setImageFailed] = useState(false);
  const onImageError = useCallback(() => setImageFailed(true), []);
  // Pixel-resolution replies can arrive after capabilities; the next frame observes them.
  const protocolStore = useMemo(() => {
    const read = (): Exclude<ImageRenderProtocol, "auto"> => (
      process.env.NO_COLOR !== undefined
        ? "blocks"
        : resolveImageRenderProtocol("auto", renderer.capabilities, Boolean(renderer.resolution?.width && renderer.resolution.height))
    );
    return {
      getSnapshot: read,
      subscribe(notify: () => void) {
        renderer.on("frame", notify);
        renderer.on("capabilities", notify);
        return () => {
          renderer.off("frame", notify);
          renderer.off("capabilities", notify);
        };
      },
    };
  }, [renderer]);
  const protocol = useSyncExternalStore(protocolStore.subscribe, protocolStore.getSnapshot);
  const elapsedStore = useMemo(() => {
    let elapsed = 0;
    return {
      getSnapshot: () => elapsed,
      subscribe(notify: () => void) {
        elapsed = 0;
        if (!moving) return () => undefined;
        const started = performance.now();
        const timer = setInterval(() => {
          elapsed = performance.now() - started;
          notify();
        }, morphingInfinity.frameMs);
        return () => {
          clearInterval(timer);
          elapsed = 0;
        };
      },
    };
  }, [moving]);
  const elapsed = useSyncExternalStore(elapsedStore.subscribe, elapsedStore.getSnapshot);
  return <box id="activity-spinner" width={morphingInfinity.columns} height={1} flexShrink={0}>
    {protocol !== "blocks" && !imageFailed ? (
      <MorphingImage elapsed={elapsed} color={props.color ?? colors.muted} protocol={protocol} onError={onImageError} />
    ) : (
      <text id="activity-spinner-dots" width={morphingInfinity.columns} height={1} fg={props.color ?? colors.muted}>{brailleMorph(elapsed)}</text>
    )}
  </box>;
}
