export const day = 86_400_000;
export const beijing = (now: number) => new Date(now).toLocaleDateString("sv-SE", {timeZone:"Asia/Shanghai"});
export type Moment = {
  kind: "开始" | "截止" | "活动" | "原定";
  raw: string;
  at: number | null;
  end?: number;
  precision: "minute" | "day" | "unknown";
};

const datePattern = /(?:(\d{4})[年./-])?(\d{1,2})[月./-](\d{1,2})[日号]?|(\d{1,2})[日号]/g;
const clockPattern = /(凌晨|上午|下午|中午|晚上)?\s*(\d{1,2})(?:[:：](\d{1,2})|[时点](半|\d{1,2})?分?)/g;

// 同一原句里的日期、钟点按出现顺序绑定。“原定”只作为变更证据保留。
export function parseTime(raw: string, kind: Moment["kind"], publication: string): Moment[] {
  const unknown: Moment = {raw,kind,at:null,precision:"unknown"};
  const value = raw.normalize("NFKC").replace(/\s+/g,"");
  const changed = /(?:延期至|延长至|调整为|改为|推迟至|变更为)/.exec(value);
  if (changed) {
    const old = value.slice(0,changed.index);
    const next = value.slice(changed.index+changed[0].length);
    return [...(/\d[月./-]\d/.test(old) ? parseTime(old,"原定",publication) : []),
      ...parseTime(next,kind,publication)].map(t => ({...t,raw}));
  }
  const dates = Array.from(value.matchAll(datePattern));
  if (!dates.length) return [unknown];
  const [year,month] = publication.split("-").map(Number);
  let y = year;
  let m = 0;
  const points: Moment[] = [];
  for (const [i,match] of dates.entries()) {
    const [,explicit,mon,dom,short] = match;
    const nextMonth = Number(mon || m);
    const d = Number(dom || short);
    if (explicit) y = Number(explicit);
    else if (i === 0 && month - nextMonth >= 6) y++;
    else if (i && nextMonth < m) y++;
    m = nextMonth;
    const midnight = Date.UTC(y,m-1,d);
    if (new Date(midnight).getUTCMonth() !== m-1 || new Date(midnight).getUTCDate() !== d) return [unknown];
    const segment = value.slice(match.index!+match[0].length,dates[i+1]?.index);
    const clocks = Array.from(segment.matchAll(clockPattern));
    const base = midnight - 8*3600000;
    if (!clocks.length) {
      points.push({kind,raw,at:base,precision:"day"});
    }
    for (const [,period,h,mm,cn] of clocks) {
      let hour = Number(h);
      const minute = cn === "半" ? 30 : Number(mm ?? cn ?? 0);
      if (hour>23 || minute>59 || (period && hour>12)) return [unknown];
      if (period && /下午|晚上|中午/.test(period) && hour<12) hour+=12;
      if (period && /凌晨|上午/.test(period) && hour===12) hour=0;
      points.push({kind,raw,at:base+(hour*60+minute)*60000,precision:"minute"});
    }
  }
  const range = points.length===2 && /至|到|—|~|～|–|\d\s*-\s*\d/.test(value.replace(/\d{4}-\d\d?-\d\d?/g,""));
  const first = points[0], last = points.at(-1)!;
  if (range && first.at! > last.at!) return [unknown];
  if (range && kind==="活动") return [{...first,end:last.at!+(last.precision==="day"?day:0)}];
  if (range && kind==="截止") first.kind="开始";
  for (const point of points) {
    if (point.kind==="截止" && point.precision==="day") point.at! += day-1;
  }
  return points;
}

export function deadlineAt(value: string, publication: string) {
  return parseTime(value,"截止",publication).findLast(t => t.kind==="截止")?.at ?? undefined;
}

export function validUntil(value: string, today: string) {
  return !value || (/^\d{4}-\d\d-\d\d$/.test(value) && value >= today && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0,10) === value);
}
