import { T } from "@/lib/server/tables";
import { store } from "@/lib/server/store";
import { isRes, staffGuard } from "@/lib/server/guard";
import { body, fail, json, str } from "@/lib/server/util";
import { ONLINE_MS, freeSlot, queueDelete } from "@/lib/server/door";

export const dynamic = "force-dynamic";
const ADMIN = ["owner", "frontdesk"] as const;
const OPEN = (j: any) => j.status === "pending" || j.status === "working";
/** Fingers one member may have enrolled (a main finger and a backup). */
const MAX_PER_MEMBER = 2;
const FINGERS = ["Right index", "Left index", "Right thumb", "Left thumb", "Right middle", "Left middle"];

/** GET → door device status, every enrolled fingerprint (with member names) and the latest jobs. */
export async function GET() {
  const g = await staffGuard([...ADMIN]); if (isRes(g)) return g.res;
  const [devices, prints, jobs, members] = await Promise.all([T.list("door_devices"), T.list("fingerprints", { order: ["created_at", false] }), T.list("door_jobs", { order: ["created_at", false], limit: 30 }), store().allMembers()]);
  const byId = new Map(members.map((m) => [m.id, m]));
  const removing = new Set(jobs.filter((j) => j.kind === "delete" && OPEN(j)).map((j) => j.slot));
  return json({
    devices: devices.map((d) => ({
      id: d.id, lastSeen: d.last_seen, online: !!d.last_seen && Date.now() - +new Date(d.last_seen) < ONLINE_MS, capacity: d.info?.capacity ?? null, templates: d.info?.templates ?? null, fw: d.info?.fw ?? null,
      // Latest finger scans, newest first, with the member's name filled in (for Test a finger).
      scans: ((d.info?.scans ?? []) as any[]).map((s) => ({ ...s, name: s.memberId ? byId.get(s.memberId)?.name ?? "Deleted member" : null, memberCode: s.memberId ? byId.get(s.memberId)?.memberCode ?? "" : null })),
    })),
    fingerprints: prints.map((p) => ({ id: p.id, slot: p.slot, label: p.label, memberId: p.member_id, name: byId.get(p.member_id)?.name ?? "Unknown", memberCode: byId.get(p.member_id)?.memberCode ?? "", createdAt: p.created_at, removing: removing.has(p.slot) })),
    jobs: jobs.map((j) => ({ id: j.id, kind: j.kind, slot: j.slot, status: j.status, step: j.step, error: j.error, label: j.label, name: j.kind === "enroll" ? byId.get(j.member_id)?.name ?? "Unknown" : j.label ?? "", createdAt: j.created_at, updatedAt: j.updated_at })),
    fingers: FINGERS,
  });
}

/** POST { memberId, label } → queue a fingerprint enrollment; the door device picks it up and asks for the finger. */
export async function POST(req: Request) {
  const g = await staffGuard([...ADMIN]); if (isRes(g)) return g.res;
  const b = await body(req);
  const m = (await store().allMembers()).find((x) => x.id === b.memberId);
  if (!m) return fail("Member not found", 404);
  const label = FINGERS.includes(b.label) ? b.label : str(b.label, 30) || null;
  const [prints, jobs] = await Promise.all([T.list("fingerprints", { eq: { member_id: m.id } }), T.list("door_jobs", { eq: { kind: "enroll" } })]);
  const open = jobs.filter(OPEN);
  if (open.some((j) => j.member_id === m.id)) return fail(`Already waiting for ${m.name}'s finger at the door.`, 409);
  if (open.length) return fail("Another enrollment is in progress. Finish or cancel it first.", 409);
  if (prints.length >= MAX_PER_MEMBER) return fail(`${m.name} already has ${MAX_PER_MEMBER} fingers enrolled. Remove one first.`, 409);
  if (label && prints.some((p) => p.label === label)) return fail(`${m.name}'s ${label.toLowerCase()} is already enrolled.`, 409);
  const slot = await freeSlot();
  if (slot === null) return fail("The fingerprint sensor is full. Remove fingerprints of members who have left.", 409);
  const job = await T.insert("door_jobs", { kind: "enroll", member_id: m.id, slot, label, status: "pending", created_by: g.staff.id, updated_at: new Date().toISOString() });
  return json({ job: { id: job.id, slot, status: job.status } }, 201);
}

/**
 * DELETE ?fingerprint=id → remove that finger from the sensor (the record goes once the device confirms).
 * DELETE ?job=id        → cancel a waiting or running enrollment.
 */
export async function DELETE(req: Request) {
  const g = await staffGuard([...ADMIN]); if (isRes(g)) return g.res;
  const u = new URL(req.url), fpId = u.searchParams.get("fingerprint"), jobId = u.searchParams.get("job");
  if (jobId) {
    const j = await T.get("door_jobs", { id: jobId });
    if (!j) return fail("Not found", 404);
    if (!OPEN(j)) return fail("That job has already finished.", 409);
    await T.update("door_jobs", { id: j.id }, { status: "cancelled", updated_at: new Date().toISOString() });
    return json({ ok: true });
  }
  if (fpId) {
    const fp = await T.get("fingerprints", { id: fpId });
    if (!fp) return fail("Not found", 404);
    const already = (await T.list("door_jobs", { eq: { kind: "delete", slot: fp.slot } })).some(OPEN);
    if (!already) {
      const m = (await store().allMembers()).find((x) => x.id === fp.member_id);
      await queueDelete(fp.slot, m?.name ?? null, g.staff.id);
    }
    return json({ ok: true });
  }
  return fail("Missing fingerprint or job");
}
