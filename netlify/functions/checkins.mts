import type { Context, Config } from "@netlify/functions";
import { MT_TZ } from "../lib/waiver.mts";
import { roleFor } from "../lib/auth.mts";
import { daySummary, historyBetween, isDate, mtDate } from "../lib/checkin.mts";
import { BRANCHES, BRANCH_CODES } from "../lib/waiver.mts";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function csvCell(v: unknown) {
  const s = (v ?? "").toString();
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// GET /api/admin/checkins?date=YYYY-MM-DD           -> one day's counters and lists
// GET /api/admin/checkins?from=YYYY-MM-DD&to=...    -> history (max 3 months)
// add &format=csv to the history request to download it
export default async (req: Request, context: Context) => {
  if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
  const role = await roleFor(req);
  if (!role) return json({ error: "Unauthorized" }, 401);
  const q = new URL(req.url).searchParams;
  if (role !== "admin" && (q.get("from") || q.get("to") || (q.get("date") && q.get("date") !== mtDate()))) {
    return json({ error: "Only the Super Admin can see check-in history." }, 403);
  }

  try {
    if (q.get("from") || q.get("to")) {
      const from = q.get("from") || mtDate();
      const to = q.get("to") || mtDate();
      if (!isDate(from) || !isDate(to) || from > to) return json({ error: "Please pick a valid date range." }, 400);
      const h = await historyBetween(from, to);
      if (q.get("format") === "csv") {
        // Never hand out a spreadsheet with check-ins missing.
        if (h.pending || h.failedReads) return json({ error: "Still gathering these dates. Please try the export again in a moment." }, 503);
        const rows = [["Date", "Time (Mountain)", "Branch", "Parent / Guardian", "Phone", "Email", "Children", "Kids", "New waiver that day"]];
        for (const c of h.checkIns) {
          rows.push([
            c.date,
            new Date(c.checkedInAt).toLocaleTimeString("en-US", { timeZone: MT_TZ, hour: "numeric", minute: "2-digit" }),
            BRANCHES[c.branch as keyof typeof BRANCHES] || "", c.parentName, c.phone, c.email, c.children.join("; "), String(c.kids), c.newWaiverToday ? "Yes" : "No",
          ]);
        }
        rows.push([]);
        rows.push(["Date", "Returning families", "Returning kids", "New families", "New kids", "Total entries (families)", "Total entries (kids)", "All check-ins (families)", "All check-ins (kids)",
          ...BRANCH_CODES.flatMap((b) => [`${b} returning families`, `${b} returning kids`, `${b} new families`, `${b} new kids`, `${b} total families`, `${b} total kids`]),
          "New waivers, branch not set (families)"]);
        for (const d of h.days) {
          rows.push([d.date, String(d.returning.families), String(d.returning.kids), String(d.newWaivers.families), String(d.newWaivers.kidsEntered), String(d.totalEntries.families), String(d.totalEntries.kids), String(d.checkedIn.families), String(d.checkedIn.kids),
            ...BRANCH_CODES.flatMap((b) => { const x = d.branches[b]; return [x.returning.families, x.returning.kids, x.newWaivers.families, x.newWaivers.kidsEntered, x.totalEntries.families, x.totalEntries.kids].map(String); }),
            String(d.unassigned.families)]);
        }
        const csv = "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
        return new Response(csv, {
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename="kidz-kingdom-checkins-${from}-to-${to}.csv"`,
          },
        });
      }
      return json(h);
    }

    const date = q.get("date") || mtDate();
    if (!isDate(date)) return json({ error: "Invalid date" }, 400);
    return json({ ...(await daySummary(date)), today: mtDate() });
  } catch (err) {
    console.error("checkins failed", err);
    return json({ error: "Could not load check-ins. Please try again." }, 503);
  }
};

export const config: Config = { path: "/api/admin/checkins" };
