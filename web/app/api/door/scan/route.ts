import { T } from "@/lib/server/tables";
import { store } from "@/lib/server/store";
import { planSummary } from "@/lib/server/billing";
import { body, fail, json } from "@/lib/server/util";
import { deviceGuard, touchDevice } from "@/lib/server/door";

export const dynamic = "force-dynamic";
const isRes = (g: any): g is { res: Response } => "res" in g;

/**
 * POST { slot } → who owns the finger the sensor just matched: { known, name, memberCode, plan }.
 * For now this only identifies the member (for testing enrolled fingers). Punch-in / punch-out and the lock come later.
 */
export async function POST(req: Request) {
  const g = deviceGuard(req); if (isRes(g)) return g.res;
  await touchDevice(g.deviceId, {});
  const slot = Number((await body(req)).slot);
  if (!Number.isInteger(slot) || slot < 0) return fail("Bad slot");
  const fp = await T.get("fingerprints", { slot });
  const m = fp ? (await store().allMembers()).find((x) => x.id === fp.member_id) : null;
  if (!m) return json({ known: false });
  const plan = planSummary(await T.list("memberships", { eq: { member_id: m.id } }));
  return json({ known: true, name: m.name, memberCode: m.memberCode, plan: { status: plan.status, daysLeft: plan.daysLeft } });
}
