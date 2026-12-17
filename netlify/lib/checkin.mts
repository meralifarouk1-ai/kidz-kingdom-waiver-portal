import { randomBytes } from "node:crypto";
import { getStore } from "@netlify/blobs";
import { MT_TZ, loadIndex, getJSONWithRetry, asBranch, BRANCH_CODES, type Branch } from "./waiver.mts";

// One blob per check-in, keyed "<YYYY-MM-DD>/<time>-<random>" in Mountain
// Time, so a day's check-ins are listed by prefix and devices checking people
// in at the same moment never overwrite each other.

export type CheckIn = {
  id: string; // the blob key
  waiverId: string;
  date: string; // YYYY-MM-DD, Mountain Time
  checkedInAt: string; // ISO timestamp
  parentName: string;
  phone: string;
  email: string;
  children: string[]; // children who came in
  kids: number;
  newWaiverToday: boolean; // the family signed their waiver the same day
  branch?: Branch; // SG / LD / SA; check-ins from before branches were added were all Southgate
};

// Everything before branches were added happened at Southgate.
export const BRANCHES_START = "2026-11-12";
export const checkInBranch = (c: CheckIn): Branch | "" => asBranch(c.branch) || "SG";
// Branch for a waiver that hasn't been checked in: its QR link's branch, or
// Southgate for waivers signed before branches were added.
const waiverBranch = (w: any): Branch | "" =>
  asBranch(w.branch) || (waiverDate(w) < BRANCHES_START ? "SG" : "");

const store = () => getStore({ name: "checkins", consistency: "strong" });
// One combined blob per day, so a day's check-ins are one read instead of one
// read each. Only a cache: "checkins" stays the source of truth and is listed
// on every load, so new and undone check-ins always show correctly.
const cacheStore = () => getStore({ name: "checkins-cache", consistency: "strong" });

// Built once: creating a date formatter for every waiver is very slow.
const MT_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: MT_TZ, year: "numeric", month: "2-digit", day: "2-digit" });
export function mtDate(d: Date = new Date()): string {
  return Number.isNaN(d.getTime()) ? "Invalid Date" : MT_DATE.format(d);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const isDate = (s: string) => DATE_RE.test(s) && !Number.isNaN(Date.parse(s + "T12:00:00Z"));
const ID_RE = /^\d{4}-\d{2}-\d{2}\/\d{13}-[a-f0-9]{8}$/;

async function mapLimit<T>(items: T[], limit: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

const newestFirst = (a: CheckIn, b: CheckIn) => (a.checkedInAt < b.checkedInAt ? 1 : -1);

// Stops waiting at `deadline`. The storage library pauses for seconds at a
// time when it is throttled, which would otherwise run past Netlify's limit.
function before<T>(p: Promise<T>, deadline: number): Promise<T> {
  let t: any;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => { t = setTimeout(() => reject(new Error("out of time")), Math.max(0, deadline - Date.now())); }),
  ]).finally(() => clearTimeout(t));
}

export type CheckInLoad = { checkIns: CheckIn[]; pending: number };

// Check-ins for a set of days, newest first. `pending` counts check-ins that
// exist but couldn't be read in time; what was read is kept, so asking again
// carries on from there.
export async function loadCheckIns(dates: string[], budgetMs = 12000): Promise<CheckInLoad> {
  const deadline = Date.now() + budgetMs;
  const s = store(), cache = cacheStore();

  // 1. Which check-ins exist (a whole month at a time for longer ranges).
  const prefixes = dates.length === 1 ? [`${dates[0]}/`] : [...new Set(dates.map((d) => d.slice(0, 8)))];
  const keysByDay = new Map<string, string[]>(dates.map((d) => [d, []]));
  await mapLimit(prefixes, 4, async (prefix) => {
    const { blobs } = await s.list({ prefix });
    for (const b of blobs) keysByDay.get(b.key.slice(0, 10))?.push(b.key);
  });

  // 2. The combined copy of each day that has any.
  const found = new Map<string, CheckIn>();
  const changed = new Set<string>();
  await mapLimit([...keysByDay.keys()].filter((d) => keysByDay.get(d)!.length), 10, async (d) => {
    const saved: any = await before(cache.get(d, { type: "json" }), deadline).catch(() => null);
    const keys = new Set(keysByDay.get(d));
    for (const c of Array.isArray(saved) ? saved : []) {
      if (c && keys.has(c.id)) found.set(c.id, c);
      else changed.add(d); // undone since the copy was saved
    }
  });

  // 3. Only the check-ins missing from those copies, most recent day first.
  const missing = [...keysByDay.values()].flat().filter((k) => !found.has(k)).sort().reverse();
  let pending = 0;
  await mapLimit(missing, 15, async (key) => {
    if (Date.now() >= deadline) return void pending++;
    try {
      const c = (await before(getJSONWithRetry(s, key, 3, deadline), deadline)) as CheckIn | null;
      if (!c) return; // undone a moment ago
      found.set(key, { ...c, id: key });
      changed.add(key.slice(0, 10));
    } catch {
      pending++;
    }
  });

  // 4. Save the updated copies. Skipping one only means re-reading it later.
  const byDay = new Map<string, CheckIn[]>();
  for (const [key, c] of found) {
    const d = key.slice(0, 10);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d)!.push(c);
  }
  const saveBy = Date.now() + 4000;
  await mapLimit([...changed], 10, async (d) => {
    await before(cache.setJSON(d, byDay.get(d) || []), saveBy).catch(() => {});
  });

  return { checkIns: [...found.values()].sort(newestFirst), pending };
}

export async function checkInsForDate(date: string): Promise<CheckIn[]> {
  return (await loadCheckIns([date])).checkIns;
}

function waiverDate(w: any) {
  return mtDate(new Date(w.submittedAt));
}

function childNames(w: any): string[] {
  const details = Array.isArray(w.childDetails) ? w.childDetails : [];
  if (details.length) return details.map((c: any) => `${c.firstName} ${c.lastName}`.trim());
  return Array.isArray(w.children) ? w.children : [];
}

export async function createCheckIn(waiverId: string, children: string[] | null, branchIn: unknown) {
  const branch = asBranch(branchIn);
  if (!branch) throw new Error("Pick the branch (SG, LD or SA) before checking in.");
  const { entries } = await loadIndex();
  const w = entries.find((e: any) => e.id === waiverId);
  if (!w) throw new Error("That waiver wasn't found. Refresh and try again.");

  const now = new Date();
  const date = mtDate(now);
  const all = childNames(w);
  // Only names that are on the waiver; default to every child on it.
  const chosen = children === null ? all : all.filter((n) => children.includes(n));
  if (!chosen.length && all.length) throw new Error("Pick at least one child who is coming in.");

  // A double tap (or two devices at once) within 2 minutes returns the existing check-in.
  const today = await checkInsForDate(date);
  const recent = today.find((c) => c.waiverId === waiverId && checkInBranch(c) === branch && now.getTime() - Date.parse(c.checkedInAt) < 120000);
  if (recent) return { checkIn: recent, duplicate: true };

  const id = `${date}/${now.getTime()}-${randomBytes(4).toString("hex")}`;
  const c: CheckIn = {
    id,
    waiverId,
    date,
    checkedInAt: now.toISOString(),
    parentName: w.parentName || "",
    phone: w.phone || "",
    email: w.email || "",
    children: chosen,
    kids: chosen.length,
    newWaiverToday: waiverDate(w) === date,
    branch,
  };
  await store().setJSON(id, c);
  return { checkIn: c, duplicate: false };
}

export async function deleteCheckIn(id: string) {
  if (!ID_RE.test(id)) throw new Error("Invalid check-in");
  await store().delete(id);
}

// The numbers for one day.
// Total entries = new waivers signed that day + check-ins of families who
// signed on an earlier day. A family that signs a new waiver and is also
// checked in on the same day counts once (using the children checked in).
export async function daySummary(date: string) {
  const [{ checkIns, pending }, { entries, failed }] = await Promise.all([loadCheckIns([date]), loadIndex()]);
  return { ...summarize(date, checkIns, entries), failedReads: failed + pending };
}

// Returning / new / total for one set of check-ins and new waivers.
function counts(checkIns: CheckIn[], newWaivers: any[]) {
  // Latest check-in per family (a family checked in twice is one entry).
  const byWaiver = new Map<string, CheckIn>();
  for (const c of checkIns) if (!byWaiver.has(c.waiverId)) byWaiver.set(c.waiverId, c);
  const newIds = new Set(newWaivers.map((w: any) => w.id));

  let returningFamilies = 0, returningKids = 0;
  for (const c of byWaiver.values()) {
    if (!newIds.has(c.waiverId)) { returningFamilies++; returningKids += c.kids; }
  }
  let newKids = 0, newAlsoCheckedIn = 0;
  for (const w of newWaivers) {
    const c = byWaiver.get(w.id);
    if (c) newAlsoCheckedIn++;
    newKids += c ? c.kids : childNames(w).length;
  }
  const checkedInKids = [...byWaiver.values()].reduce((s, c) => s + c.kids, 0);
  return {
    byWaiver,
    checkedIn: { families: byWaiver.size, kids: checkedInKids, scans: checkIns.length },
    newWaivers: {
      families: newWaivers.length,
      kids: newWaivers.reduce((s: number, w: any) => s + childNames(w).length, 0),
      kidsEntered: newKids, // kids actually counted as entries (check-in count if they checked in)
      alsoCheckedIn: newAlsoCheckedIn,
    },
    // Families who checked in on an older waiver. Returning + new = total entries.
    returning: { families: returningFamilies, kids: returningKids },
    totalEntries: { families: newWaivers.length + returningFamilies, kids: newKids + returningKids },
  };
}

export function summarize(date: string, checkIns: CheckIn[], entries: any[]) {
  const newWaivers = entries.filter((w: any) => waiverDate(w) === date);
  const all = counts(checkIns, newWaivers);

  // Per branch. A new family counts at the branch where they were checked in
  // today; if they weren't checked in, at their QR link's branch. New waivers
  // with neither are shown as "branch not set".
  const branchOfNew = (w: any): Branch | "" => {
    const c = all.byWaiver.get(w.id);
    return c ? checkInBranch(c) : waiverBranch(w);
  };
  const branches: Record<string, ReturnType<typeof counts>> = {};
  for (const b of BRANCH_CODES) {
    const { byWaiver, ...rest } = counts(
      checkIns.filter((c) => checkInBranch(c) === b),
      newWaivers.filter((w: any) => branchOfNew(w) === b),
    );
    branches[b] = rest as any;
  }
  const unassigned = newWaivers.filter((w: any) => !branchOfNew(w));
  const { byWaiver, ...overall } = all;

  return {
    date,
    ...overall,
    branches,
    unassigned: { families: unassigned.length, kids: unassigned.reduce((s: number, w: any) => s + childNames(w).length, 0) },
    checkIns: checkIns.map((c) => ({ ...c, branch: checkInBranch(c) })),
    newWaiverList: newWaivers.map((w: any) => ({
      waiverId: w.id,
      submittedAt: w.submittedAt,
      parentName: w.parentName,
      phone: w.phone,
      children: childNames(w),
      checkedIn: byWaiver.has(w.id),
      branch: branchOfNew(w),
    })),
  };
}

// History for a date range: every check-in plus each day's totals.
export async function historyBetween(from: string, to: string) {
  const dates = datesBetween(from, to);
  const [{ checkIns, pending }, { entries, failed }] = await Promise.all([loadCheckIns(dates), loadIndex()]);
  // Sort the waivers into days once, rather than going through all of them per day.
  const waiversByDay = new Map<string, any[]>(dates.map((d) => [d, []]));
  for (const w of entries) waiversByDay.get(waiverDate(w))?.push(w);
  const byDay = new Map<string, CheckIn[]>();
  for (const c of checkIns) {
    if (!byDay.has(c.date)) byDay.set(c.date, []);
    byDay.get(c.date)!.push(c);
  }
  const days = [...dates].reverse().map((d) => {
    const s = summarize(d, byDay.get(d) || [], waiversByDay.get(d) || []);
    return { date: d, checkedIn: s.checkedIn, newWaivers: s.newWaivers, returning: s.returning, totalEntries: s.totalEntries, branches: s.branches, unassigned: s.unassigned };
  });
  return { from, to, checkIns: checkIns.map((c) => ({ ...c, branch: checkInBranch(c) })), days, failedReads: failed, pending };
}

export function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let d = new Date(from + "T12:00:00Z");
  const end = new Date(to + "T12:00:00Z");
  while (d <= end && out.length < 93) {
    out.push(d.toISOString().slice(0, 10));
    d = new Date(d.getTime() + 86400000);
  }
  return out;
}
