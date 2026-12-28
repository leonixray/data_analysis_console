// Treemap-style skeleton for the cloud map while constituents load /
// layout computes, plus the error & timeout states with a retry
// button. Replaces the old plain 「加载中…」 line that left the page
// blank-looking for the whole fetch (2026-12-19 NAS report: >15s of
// bare text). Blocks are a fixed deterministic mosaic (no random on
// re-render) in muted tile tones on the map's own dark ground, so the
// wall's shape is already there when the real tiles land.
import { CLOUD_RETRY_TEXT } from "./copy";

// [colSpan, rowSpan, tone] on a 12×12 grid; spans sum to a full wall.
const BLOCKS: [number, number, string][] = [
  [4, 5, "rgb(46 160 90 / 0.35)"],
  [3, 3, "rgb(200 60 60 / 0.32)"],
  [2, 4, "rgb(46 160 90 / 0.22)"],
  [3, 2, "rgb(120 135 150 / 0.28)"],
  [2, 2, "rgb(200 60 60 / 0.22)"],
  [1, 4, "rgb(46 160 90 / 0.28)"],
  [3, 4, "rgb(46 160 90 / 0.18)"],
  [2, 3, "rgb(200 60 60 / 0.28)"],
  [2, 2, "rgb(120 135 150 / 0.22)"],
  [4, 3, "rgb(200 60 60 / 0.18)"],
  [2, 4, "rgb(46 160 90 / 0.25)"],
  [3, 2, "rgb(46 160 90 / 0.32)"],
  [1, 3, "rgb(120 135 150 / 0.3)"],
  [2, 3, "rgb(200 60 60 / 0.25)"],
  [4, 2, "rgb(46 160 90 / 0.2)"],
  [2, 2, "rgb(200 60 60 / 0.3)"],
  [3, 3, "rgb(120 135 150 / 0.2)"],
  [2, 2, "rgb(46 160 90 / 0.3)"],
  [3, 2, "rgb(200 60 60 / 0.2)"],
  [2, 3, "rgb(46 160 90 / 0.24)"],
  [4, 3, "rgb(120 135 150 / 0.24)"],
  [3, 2, "rgb(46 160 90 / 0.27)"],
  [2, 2, "rgb(200 60 60 / 0.24)"],
  [3, 3, "rgb(46 160 90 / 0.21)"],
];

export function CloudSkeleton({
  stageText,
  seconds,
  errorText,
  onRetry,
}: {
  /** Current loading stage line, e.g. 正在加载成分股… */
  stageText: string;
  /** Whole seconds spent in this loading spell (0 hides the counter). */
  seconds: number;
  /** Set on failure/timeout: replaces the stage line, shows retry. */
  errorText?: string | null;
  onRetry?: () => void;
}) {
  const failed = errorText != null && errorText !== "";
  return (
    <div className="mt-3">
      <div
        className="relative grid h-[min(68vh,620px)] w-full grid-cols-12 grid-rows-12 gap-[3px] overflow-hidden rounded-b-[var(--radius)] p-[3px]"
        style={{ background: "#11161d" }}
        role="status"
        aria-label={failed ? errorText : stageText}
        aria-busy={!failed}
      >
        {BLOCKS.map(([col, row, tone], i) => (
          <div
            key={i}
            className={failed ? undefined : "animate-pulse"}
            style={{
              gridColumn: `span ${col}`,
              gridRow: `span ${row}`,
              background: tone,
              animationDelay: `${(i % 6) * 140}ms`,
              animationDuration: "1.6s",
            }}
            aria-hidden
          />
        ))}
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="rounded bg-[rgb(10_14_20/0.72)] px-3 py-1.5 text-sm font-medium text-white/90">
            {failed ? errorText : stageText}
            {!failed && seconds >= 3 ? <span className="text-white/60">（已等待 {seconds} 秒）</span> : null}
          </p>
          {failed && onRetry ? (
            <button
              type="button"
              onClick={onRetry}
              className="min-h-11 rounded-[var(--radius)] bg-[var(--accent)] px-6 text-sm font-semibold text-white"
            >
              {CLOUD_RETRY_TEXT}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
