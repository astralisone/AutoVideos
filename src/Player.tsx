import { useEffect, useRef } from "react";
import Hls from "hls.js";

export const isHls = (src: string) => /\.m3u8(\?|#|$)/i.test(src);

interface Props {
  src: string;
  onEnded: () => void;
  onMeta: (duration: number) => void;
  /** Called once when the webview cannot play the source; the caller decides what to do next. */
  onFail: (message: string) => void;
  /** Enough data to start/resume playing. */
  onReady: () => void;
  /** Playback stalled waiting for data. */
  onBuffering: () => void;
}

/** <video> that plays progressive files natively and HLS through hls.js. */
export function Player({ src, onEnded, onMeta, onFail, onReady, onBuffering }: Props) {
  const ref = useRef<HTMLVideoElement>(null);
  const failed = useRef(false);

  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    failed.current = false;
    const fail = (m: string) => {
      if (failed.current) return;
      failed.current = true;
      onFail(m);
    };
    let hls: Hls | undefined;
    if (isHls(src) && !v.canPlayType("application/vnd.apple.mpegurl")) {
      if (!Hls.isSupported()) {
        fail("HLS is not supported by this webview");
        return;
      }
      hls = new Hls();
      hls.on(Hls.Events.ERROR, (_e, d) => {
        if (d.fatal) fail(`HLS ${d.type}: ${d.details}${d.response?.code ? ` (HTTP ${d.response.code})` : ""}`);
      });
      hls.loadSource(src);
      hls.attachMedia(v);
    } else {
      v.src = src;
    }
    v.play().catch((e) => {
      // Autoplay rejections are not decode failures; real failures arrive via the error event.
      if (e?.name !== "NotAllowedError" && e?.name !== "AbortError") fail(`${e?.name}: ${e?.message}`);
    });
    return () => {
      hls?.destroy();
      v.removeAttribute("src");
      v.load();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  return (
    <video
      ref={ref}
      controls
      controlsList="nofullscreen"
      disablePictureInPicture
      onEnded={onEnded}
      onCanPlay={onReady}
      onPlaying={onReady}
      onWaiting={onBuffering}
      onLoadedMetadata={(e) => onMeta(e.currentTarget.duration)}
      onError={(e) => {
        const err = e.currentTarget.error;
        if (!failed.current) {
          failed.current = true;
          onFail(`Playback failed (${err?.code}): ${err?.message || "unsupported or unreachable media"}`);
        }
      }}
    />
  );
}
