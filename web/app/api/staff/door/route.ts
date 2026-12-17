import { T } from "@/lib/server/tables";
import { store } from "@/lib/server/store";
import { isRes, staffGuard } from "@/lib/server/guard";
import { body, fail, json, str } from "@/lib/server/util";
import { ONLINE_MS, freeSlot, queueDelete } from "@/lib/server/door";
import { DISCIPLINES } from "@/lib/data";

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
    fingerprints: prints.map((p) => ({ id: p.id, slot: p.slot, label: p.label, memberId: p.member_id, name: byId.get(p.member_id)?.name ?? "Unknown", memberCode: byId.get(p.member_id)?.memberCode ?? "", activities: byId.get(p.member_id)?.activities ?? [], createdAt: p.created_at, removing: removing.has(p.slot) })),
    jobs: jobs.map((j) => ({ id: j.id, kind: j.kind, slot: j.slot, status: j.status, step: j.step, error: j.error, label: j.label, name: j.kind === "enroll" ? byId.get(j.member_id)?.name ?? "Unknown" : j.label ?? "", createdAt: j.created_at, updatedAt: j.updated_at })),
    fingers: FINGERS,
  });
}

/**
 * POST { memberId, label }                              → queue a fingerprint enrollment for an existing member.
 * POST { newMember: { name, phone, email, activities }, label } → add someone who isn't on the site yet as a member, then queue their enrollment.
 * The door device picks the job up and asks for the finger.
 */
export async function POST(req: Request) {
  const g = await staffGuard([...ADMIN]); if (isRes(g)) return g.res;
  const b = await body(req);
  const label = FINGERS.includes(b.label) ? b.label : str(b.label, 30) || null;

  // Checks that don't depend on who it is come first, so nobody gets added when enrollment can't start anyway.
  const jobs = await T.list("door_jobs", { eq: { kind: "enroll" } });
  const open = jobs.filter(OPEN);
  const slot = await freeSlot();
  if (slot === null) return fail("The fingerprint sensor is full. Remove fingerprints of members who have left.", 409);

  let m: any;
  if (b.newMember) {
    if (open.length) return fail("Another enrollment is in progress. Finish or cancel it first.", 409);
    const r = await addPerson(b.newMember); if ("res" in r) return r.res;
    m = r.member;
  } else {
    m = (await store().allMembers()).find((x) => x.id === b.memberId);
    if (!m) return fail("Member not found", 404);
    const prints = await T.list("fingerprints", { eq: { member_id: m.id } });
    if (open.some((j) => j.member_id === m.id)) return fail(`Already waiting for ${m.name}'s finger at the door.`, 409);
    if (open.length) return fail("Another enrollment is in progress. Finish or cancel it first.", 409);
    if (prints.length >= MAX_PER_MEMBER) return fail(`${m.name} already has ${MAX_PER_MEMBER} fingers enrolled. Remove one first.`, 409);
    if (label && prints.some((p) => p.label === label)) return fail(`${m.name}'s ${label.toLowerCase()} is already enrolled.`, 409);
  }
  const job = await T.insert("door_jobs", { kind: "enroll", member_id: m.id, slot, label, status: "pending", created_by: g.staff.id, updated_at: new Date().toISOString() });
  return json({ job: { id: job.id, slot, status: job.status }, member: { id: m.id, name: m.name, memberCode: m.memberCode } }, 201);
}

const ACTIVITIES: string[] = DISCIPLINES.map((d) => d.slug);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Creates an account (by email) and a member for someone who walked in and isn't on the site yet. */
async function addPerson(p: any): Promise<{ member: any } | { res: Response }> {
  const name = str(p?.name, 80).replace(/\s+/g, " ");
  const email = str(p?.email, 120).toLowerCase();
  // 10-digit Indian mobile, digits only (accepts +91 / 0 prefixes and spaces).
  let phone = str(p?.phone, 20).replace(/\D/g, "");
  if (phone.length === 12 && phone.startsWith("91")) phone = phone.slice(2);
  if (phone.length === 11 && phone.startsWith("0")) phone = phone.slice(1);
  const activities = [...new Set((Array.isArray(p?.activities) ? p.activities : []).filter((a: any) => ACTIVITIES.includes(a)))] as string[];
  if (name.length < 2) return { res: fail("Enter their full name.") };
  if (!EMAIL.test(email)) return { res: fail("Enter a valid email address.") };
  if (!/^[6-9]\d{9}$/.test(phone)) return { res: fail("Enter a valid 10-digit mobile number.") };
  if (!activities.length) return { res: fail("Pick at least one activity.") };
  const s = store();
  const existing = await s.accountByEmail(email);
  if (existing) {
    const family = await s.members(existing.id);
    if (family.length) return { res: fail(`${email} is already used by ${family.map((x) => x.name).join(", ")}. Search for them above instead.`, 409) };
  }
  const byPhone = await s.accountByPhone(phone);
  if (byPhone && byPhone.id !== existing?.id) {
    const family = await s.members(byPhone.id);
    return { res: fail(`+91 ${phone} is already used${family.length ? ` by ${family.map((x) => x.name).join(", ")}` : " by another account"}. Search for them above instead.`, 409) };
  }
  try {
    let account = existing ?? (await s.createAccount(phone, email));
    if (existing && existing.phone !== phone) account = (await s.setAccountPhone(existing.id, phone)) ?? existing;
    return { member: await s.addMember({ accountId: account.id, rel: "You", name, email, activities }) };
  } catch (e: any) {
    console.error("[staff/door] add person", e);
    return { res: fail(/activities/i.test(String(e?.message)) ? "The database needs one update first: run the activities line at the bottom of supabase/schema.sql in Supabase, then try again." : "Couldn't add them. Please try again.", 500) };
  }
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
