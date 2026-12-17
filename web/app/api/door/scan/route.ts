import { T } from "@/lib/server/tables";
import { store } from "@/lib/server/store";
import { planSummary } from "@/lib/server/billing";
import { body, fail, json } from "@/lib/server/util";
import { deviceGuard, recordScan, touchDevice } from "@/lib/server/door";

export const dynamic = "force-dynamic";
const isRes = (g: any): g is { res: Response } => "res" in g;

/**
 * POST { slot, confidence? } → who owns the finger the sensor just matched: { known, name, memberCode, plan }.
 * POST { slot: -1 }                → the sensor found no match (or { slot: -1, unclear: true }: couldn't read the finger).
 * Every scan is kept (last 10) so staff can watch results live in Admin → Door → Test a finger.
 * Nothing is recorded as attendance yet; punch-in / punch-out and the lock come later.
 */
export async function POST(req: Request) {
  const g = deviceGuard(req); if (isRes(g)) return g.res;
  await touchDevice(g.deviceId, {});
  const b = await body(req);
  const slot = Number(b.slot), confidence = Number.isFinite(Number(b.confidence)) ? Number(b.confidence) : null;
  if (!Number.isInteger(slot) || slot < -1) return fail("Bad slot");

  if (slot === -1) {
    await recordScan(g.deviceId, { result: b.unclear ? "unclear" : "unknown", slot: null, confidence: null, memberId: null, label: null });
    return json({ known: false });
  }
  const fp = await T.get("fingerprints", { slot });
  const m = fp ? (await store().allMembers()).find((x) => x.id === fp.member_id) : null;
  if (!fp || !m) {
    await recordScan(g.deviceId, { result: "unlinked", slot, confidence, memberId: null, label: null });
    return json({ known: false });
  }
  const plan = planSummary(await T.list("memberships", { eq: { member_id: m.id } }));
  await recordScan(g.deviceId, { result: "match", slot, confidence, memberId: m.id, label: fp.label ?? null });
  return json({ known: true, name: m.name, memberCode: m.memberCode, plan: { status: plan.status, daysLeft: plan.daysLeft } });
}
