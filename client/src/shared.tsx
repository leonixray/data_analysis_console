// Shared formatting helpers and small building blocks used by
// App.tsx and the cloud module (client/src/cloud/). Moved verbatim
// out of App.tsx in the 2026-11-19 cloud split; behaviour unchanged.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { api, ApiResponse } from "./api";

type Stages = ApiResponse<typeof api, "getDashboard">["stages"];

export function fmt(v: number, decimals: number): string {
  // NaN/Infinity from a bad upstream point must never reach the screen
  // as the literal text "NaN" — every numeric readout funnels through
  // fmt/signed, so the guard lives here once.
  if (!Number.isFinite(v)) return "—";
  return v.toLocaleString("zh-CN", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function signed(v: number, decimals: number): string {
  if (!Number.isFinite(v)) return "—";
  // v2.3: a value that rounds to zero at the shown precision prints
  // "0.0", never "-0.0" / "+0.0" (cloud tiles showed red -0.0% blocks).
  const r = Math.round(v * 10 ** decimals) / 10 ** decimals;
  if (r === 0) return fmt(0, decimals);
  return `${r > 0 ? "+" : ""}${fmt(r, decimals)}`;
}

/** Percentile readout: always one decimal (raw server floats rendered
 *  verbatim gave 87.654321-style noise), "—" when not finite. */
export function pctile(v: number | null | undefined): string {
  return v == null || !Number.isFinite(v) ? "—" : v.toFixed(1);
}

/** The one timestamp format for the whole terminal (Beijing time):
 *  "12-19 00:06", with the year prepended when it is not the current
 *  Beijing year so stale data can never masquerade as today's.
 *  Replaces the old mix of locale-default "2026/12/19 00:06:33",
 *  "12/19 00:06" and bare dates. Invalid input renders "—". */
export function fmtBjTime(t: string | number | null | undefined): string {
  if (t == null) return "—";
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return "—";
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(d);
  const get = (k: string) => parts.find((p) => p.type === k)?.value ?? "";
  const nowYear = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric" }).format(new Date());
  const md = `${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
  return get("year") === nowYear ? md : `${get("year")}-${md}`;
}

export function SectionHead({ title, desc }: { title: string; desc?: string }) {
  return (
    <div className="flex items-baseline gap-2 border-b border-[var(--border)] pb-1.5">
      <span aria-hidden className="h-3.5 w-[3px] shrink-0 translate-y-0.5 bg-[var(--accent)]" />
      <h2 className="text-[16px] font-semibold tracking-tight text-[var(--text)]">{title}</h2>
      {desc ? <span className="min-w-0 text-xs leading-snug text-[var(--dim)]">{desc}</span> : null}
    </div>
  );
}

/** Per-stage freshness label: when did this block's data last land?
 *  Blocks whose stage hasn't run in this session keep their stored time —
 *  that visible difference is how cached data and fresh data are told
 *  apart. D-P2-5: NO fallback to the "all"/"legacy" full-refresh rows —
 *  a block that has never had a staged refresh of its own must not
 *  borrow the full-refresh time and look freshly updated; it says
 *  尚未分块刷新 instead. */
export function stageTimeText(stages: Stages, stage: string): string {
  const s = stages.find((x) => x.stage === stage);
  if (!s) return "—";
  return fmtBjTime(s.finishedAt);
}

/** Horizontal-scroll wrapper for wide tables. When (and only when) the
 *  content is wider than the viewport AND the user hasn't scrolled yet,
 *  it shows a right-edge fade plus a 「可左右滑动」 pill so the hidden
 *  right-hand columns are discoverable on a phone. The hint disappears
 *  as soon as the user scrolls sideways, and never renders when the
 *  table fits. `fadeBg` must match the surface the table card sits on
 *  so the gradient blends into the card edge. */
export function ScrollHint({
  className,
  fadeBg = "var(--surface)",
  children,
}: {
  className?: string;
  fadeBg?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [hint, setHint] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () =>
      setHint(el.scrollWidth > el.clientWidth + 1 && el.scrollLeft <= 1);
    update();
    el.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      el.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [children]);
  return (
    <div className="relative">
      <div ref={ref} className={className}>
        {children}
      </div>
      {hint ? (
        <>
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-0 right-0 w-10"
            style={{ background: `linear-gradient(to right, transparent, ${fadeBg})` }}
          />
          <span
            aria-hidden
            className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded-md bg-[var(--chip-bg)] px-2 py-1 text-xs leading-none text-[var(--chip-text)] shadow"
          >
            左右滑动 »
          </span>
        </>
      ) : null}
    </div>
  );
}

/** One-line per-block freshness note for module pages: which refresh
 *  stage(s) this page's data comes from, and when each last landed. */
export function FreshLine({ stages, items }: { stages: Stages; items: [string, string][] }) {
  return (
    <p className="mb-2 text-right text-xs text-[var(--dim)]">
      数据更新时间（北京时间）：{items.map(([label, st]) => `${label} ${stageTimeText(stages, st)}`).join(" · ")}
    </p>
  );
}

/** Compact empty state: reason + expected recovery + last success,
 *  instead of a tall blank card with a bare 「暂无数据」. Any field
 *  the caller doesn't have is simply omitted (never invented). */
export function EmptyState({ title = "暂无数据", reason, eta, last }: {
  title?: string; reason?: string; eta?: string; last?: string;
}) {
  return (
    <div className="fade-in rounded-[var(--radius)] border border-dashed border-[var(--border)] bg-[var(--surface-2)]/60 px-3 py-3 text-center" role="status">
      <p className="text-[13px] font-medium text-[var(--dim)]">{title}</p>
      {reason ? <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">{reason}</p> : null}
      {eta || last ? (
        <p className="mt-0.5 text-xs text-[var(--dim)]">
          {eta ? `预计恢复：${eta}` : ""}{eta && last ? " · " : ""}{last ? `上次成功：${last}` : ""}
        </p>
      ) : null}
    </div>
  );
}

/** Business days (Mon–Fri) between a YYYY-MM-DD data date and today
 *  (Beijing). Exchange holidays are not modelled — a long holiday
 *  can overstate the lag by its weekday count, so the badge says
 *  交易日约 and only fires past the threshold below. */
export function staleTradingDays(dateStr: string | null | undefined): number | null {
  if (!dateStr) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr);
  if (!m) return null;
  const todayBj = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
  const start = Date.parse(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
  const end = Date.parse(`${todayBj}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return end === start ? 0 : null;
  let days = 0;
  for (let t = start + 86_400_000; t <= end; t += 86_400_000) {
    const dow = new Date(t).getUTCDay();
    if (dow !== 0 && dow !== 6) days++;
  }
  return days;
}

/** The one lag badge (v2.8): orange .stale-badge once daily data is
 *  more than 3 trading days old; silent inside that window so a
 *  normal weekend never badges. `threshold` widens it for slower
 *  series (e.g. monthly). App.tsx still carries its own calendar-day
 *  copy — new call sites use this one. */
export function StaleBadge({ date, threshold = 3 }: { date: string | null | undefined; threshold?: number }) {
  const d = staleTradingDays(date);
  if (d == null || d <= threshold) return null;
  return (
    <span className="stale-badge" title={`数据日期 ${date}，已滞后约 ${d} 个交易日`}>
      已滞后约 {d} 个交易日
    </span>
  );
}
