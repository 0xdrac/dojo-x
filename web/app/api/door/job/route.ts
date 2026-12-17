import { T } from "@/lib/server/tables";
import { store } from "@/lib/server/store";
import { body, fail, json, str } from "@/lib/server/util";
import { deviceGuard, failStaleJobs, infoFrom, queueDelete, touchDevice } from "@/lib/server/door";

export const dynamic = "force-dynamic";
const isRes = (g: any): g is { res: Response } => "res" in g;
const STEPS = ["place", "lift", "again", "saving"];
const now = () => new Date().toISOString();

/**
 * GET ?cap=&count=&fw= → the next thing for the door device to do: { job: { id, kind, slot, name } | null }.
 * The device polls this every few seconds; it doubles as its heartbeat.
 */
export async function GET(req: Request) {
  const g = deviceGuard(req); if (isRes(g)) return g.res;
  await touchDevice(g.deviceId, infoFrom(new URL(req.url)));
  await failStaleJobs();
  // A job already in progress comes back first (the device may have restarted part-way through).
  let job = (await T.list("door_jobs", { eq: { status: "working" }, order: ["created_at"], limit: 1 }))[0];
  if (!job) {
    job = (await T.list("door_jobs", { eq: { status: "pending" }, order: ["created_at"], limit: 1 }))[0];
    if (job) job = (await T.update("door_jobs", { id: job.id }, { status: "working", step: null, updated_at: now() })) ?? job;
  }
  if (!job) return json({ job: null });
  const name = job.kind === "enroll" ? (await store().allMembers()).find((m) => m.id === job.member_id)?.name ?? "" : job.label ?? "";
  return json({ job: { id: job.id, kind: job.kind, slot: job.slot, name } });
}

/**
 * POST from the device, either a progress step or the result:
 *   { id, step: 'place' | 'lift' | 'again' | 'saving' }         → { ok, cancel }  (cancel = staff stopped it, abort)
 *   { id, ok: true }                                            → enroll: fingerprint saved; delete: fingerprint removed
 *   { id, ok: false, error, dupSlot? }                          → failed; dupSlot = this finger already sits in that slot
 */
export async function POST(req: Request) {
  const g = deviceGuard(req); if (isRes(g)) return g.res;
  const b = await body(req);
  const job = b.id ? await T.get("door_jobs", { id: String(b.id) }) : null;
  if (!job) return fail("Job not found", 404);

  if ("step" in b) {
    if (job.status === "cancelled") return json({ ok: true, cancel: true });
    if (!STEPS.includes(b.step)) return fail("Bad step");
    await T.update("door_jobs", { id: job.id }, { step: b.step, updated_at: now() });
    return json({ ok: true, cancel: false });
  }

  if (b.ok === true) {
    if (job.kind === "enroll") {
      // Staff cancelled while the finger was being saved: don't keep a finger nobody asked for.
      if (job.status === "cancelled" || !job.member_id) { await queueDelete(job.slot, "Cancelled enrollment"); return json({ ok: true }); }
      await T.upsert("fingerprints", { slot: job.slot }, { member_id: job.member_id, label: job.label ?? null });
    } else {
      await T.delete("fingerprints", { slot: job.slot });
    }
    await T.update("door_jobs", { id: job.id }, { status: job.status === "cancelled" ? "cancelled" : "done", step: null, error: null, updated_at: now() });
    return json({ ok: true });
  }

  // Failed.
  let error = str(b.error, 200) || "The door device couldn't finish.";
  const dup = Number(b.dupSlot);
  if (job.kind === "enroll" && Number.isInteger(dup) && dup >= 0) {
    const owner = await T.get("fingerprints", { slot: dup });
    const m = owner ? (await store().allMembers()).find((x) => x.id === owner.member_id) : null;
    if (owner && m) error = `This finger is already enrolled for ${m.name}.`;
    else {
      // Left over on the sensor from an earlier attempt with no record here: clear it so the finger can be enrolled.
      const open = (await T.list("door_jobs", { eq: { kind: "delete", slot: dup } })).some((j) => j.status === "pending" || j.status === "working");
      if (!open) await queueDelete(dup, "Old copy on sensor");
      error = "An old copy of this finger was on the sensor. It's being cleared now. Start the enrollment again in a few seconds.";
    }
  }
  if (job.status !== "cancelled") await T.update("door_jobs", { id: job.id }, { status: "failed", step: null, error, updated_at: now() });
  return json({ ok: true });
}
