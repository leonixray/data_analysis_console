// Cloud map （云图） copy & configuration: every user-facing string and
// option table of the cloud page lives here, so wording changes never
// touch the components or the actions. Extracted verbatim from the
// previous inline copies in App.tsx (2026-11-19 cloud split).
import type { CloudMarketId, CloudPeriodKey } from "./types";

// 时段切换：id 与服务端快照的周期字段同名，cap 是该时段的颜色饱和上限（%）。
export const CLOUD_PERIODS: { id: CloudPeriodKey; label: string; cap: number }[] = [
  { id: "d1", label: "1天", cap: 5 },
  { id: "w1", label: "1周", cap: 10 },
  { id: "m1", label: "1月", cap: 18 },
  { id: "m3", label: "3月", cap: 32 },
  { id: "m6", label: "6月", cap: 50 },
  { id: "ytd", label: "年初", cap: 65 },
  { id: "y1", label: "1年", cap: 90 },
];

// 指数菜单：只列本台有成分数据的 4 个指数，默认标普 500。
export const CLOUD_INDEX_MENU: { id: CloudMarketId; label: string }[] = [
  { id: "us", label: "标普 500" },
  { id: "ndx", label: "纳斯达克 100" },
  { id: "dow", label: "道指" },
  { id: "cn", label: "沪深 300" },
];

export const CLOUD_TITLE = "云图";

/** 标题下的时间行：云图数据更新于 <分块时间>（<快照口径>）· 行情截至 <日期>。 */
export function cloudUpdatedLine(stageText: string, _isRut: boolean, _indexName: string, asOf: string): string {
  return `数据更新于 ${stageText} · 行情截至 ${asOf || "—"}`;
}

export const CLOUD_LOADING_TEXT = "加载中…";

// 加载阶段文案（骨架占位上显示，按实际阶段切换，不假报进度）。
export const CLOUD_STAGE_FETCHING = "正在加载成分股…";
export const CLOUD_STAGE_FETCHING_SLOW = "仍在加载成分股，网络或服务器较慢…";
export const CLOUD_STAGE_LAYOUT = "正在计算布局…";
export const CLOUD_TIMEOUT_TEXT = "加载超时，服务器没有响应。";
export const CLOUD_ERROR_TEXT = "云图数据加载失败。";
export const CLOUD_RETRY_TEXT = "重试";

export const CLOUD_RUT_EMPTY_TEXT = "暂无数据";

/** 成分未入库时的空状态文案（罗素 2000 以外）。 */
export function cloudEmptyText(_indexName: string): string {
  return "暂无数据";
}
