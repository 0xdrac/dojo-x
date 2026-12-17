import { timingSafeEqual } from "node:crypto";
import { T } from "./tables";
import { fail } from "./util";

/**
 * Door device (ESP32 + AS608 fingerprint sensor).
 * The device signs every request with the shared key in DOOR_DEVICE_KEY (header x-device-key)
 * and names itself with x-device-id (default 'front-door').
 */

/** Slots used when the device hasn't reported its sensor's capacity yet (AS608 = 300 templates, IDs 0-299; we use 1-299). */
const DEFAULT_CAPACITY = 300;
/** A job the device took but never reported back on (it rebooted, lost Wi-Fi) is failed after this long. */
const STALE_MS = 2 * 60e3;
/** How often last_seen is written; the device polls every few seconds and we don't need a write each time. */
const TOUCH_MS = 20e3;
/** A device is shown as online if it checked in within this window. */
export const ONLINE_MS = 45e3;

export type DeviceInfo = { capacity?: number; templates?: number; fw?: string };

/** Resolves the calling device id, or a ready-made 401/503 response. */
export function deviceGuard(req: Request): { deviceId: string } | { res: Response } {
  const want = process.env.DOOR_DEVICE_KEY || "";
  if (want.length < 16) return { res: fail("Door device key is not set on the server (DOOR_DEVICE_KEY).", 503) };
  const got = req.headers.get("x-device-key") || "";
  const a = Buffer.from(got), b = Buffer.from(want);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { res: fail("Unknown device", 401) };
  const deviceId = (req.headers.get("x-device-id") || "front-door").replace(/[^a-z0-9-]/gi, "").slice(0, 40) || "front-door";
  return { deviceId };
}

const lastTouch = new Map<string, number>();
/** Record that the device checked in (throttled), with whatever it reported about the sensor. */
export async function touchDevice(id: string, info: DeviceInfo) {
  const now = Date.now();
  if (now - (lastTouch.get(id) ?? 0) < TOUCH_MS) return;
  lastTouch.set(id, now);
  const prev = await T.get("door_devices", { id });
  await T.upsert("door_devices", { id }, { last_seen: new Date(now).toISOString(), info: { ...(prev?.info ?? {}), ...info } });
}

/** One finger placed on the sensor: matched a member, matched a slot nobody owns, no match, or couldn't be read. */
export type Scan = { at: string; result: "match" | "unlinked" | "unknown" | "unclear"; slot: number | null; confidence: number | null; memberId: string | null; label: string | null };
const MAX_SCANS = 10;

/** Keep the device's latest scans (newest first) so Admin can show them live. */
export async function recordScan(id: string, scan: Omit<Scan, "at">) {
  const prev = await T.get("door_devices", { id });
  const scans: Scan[] = [{ at: new Date().toISOString(), ...scan }, ...((prev?.info?.scans as Scan[]) ?? [])].slice(0, MAX_SCANS);
  await T.upsert("door_devices", { id }, { last_seen: new Date().toISOString(), info: { ...(prev?.info ?? {}), scans } });
}

/** Read the sensor facts the device sends on its poll (?cap=300&count=12&fw=1.0). */
export function infoFrom(url: URL): DeviceInfo {
  const n = (k: string) => { const v = Number(url.searchParams.get(k)); return Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined; };
  const info: DeviceInfo = {};
  const cap = n("cap"), count = n("count"), fw = url.searchParams.get("fw");
  if (cap) info.capacity = Math.min(cap, 1500);
  if (count !== undefined) info.templates = count;
  if (fw) info.fw = fw.slice(0, 20);
  return info;
}

/** Jobs that still hold their slot (waiting or being worked on). */
const OPEN = ["pending", "working"];

/** Lowest sensor slot that no fingerprint and no open job is using, or null when the sensor is full. */
export async function freeSlot(): Promise<number | null> {
  const [prints, jobs, devices] = await Promise.all([T.list("fingerprints"), T.list("door_jobs", { in: ["status", OPEN] }), T.list("door_devices")]);
  // Every door has to hold every finger, so the smallest sensor sets the limit.
  const caps = devices.map((d) => Number(d.info?.capacity)).filter((c) => c > 1);
  const max = Math.min(caps.length ? Math.min(...caps) : DEFAULT_CAPACITY, 1500) - 1;
  const used = new Set<number>([...prints.map((p) => p.slot), ...jobs.map((j) => j.slot)]);
  for (let s = 1; s <= max; s++) if (!used.has(s)) return s;
  return null;
}

/** Fail jobs the device started but never finished, so their slot and the queue don't stay stuck. */
export async function failStaleJobs() {
  const cutoff = Date.now() - STALE_MS;
  for (const j of await T.list("door_jobs", { eq: { status: "working" } }))
    if (+new Date(j.updated_at ?? j.created_at) < cutoff) await T.update("door_jobs", { id: j.id }, { status: "failed", error: "The door device stopped responding.", updated_at: new Date().toISOString() });
}

/** Queue removal of a finger from the sensor. */
export const queueDelete = (slot: number, label: string | null, createdBy: string | null = null) =>
  T.insert("door_jobs", { kind: "delete", member_id: null, slot, label, status: "pending", created_by: createdBy, updated_at: new Date().toISOString() });
