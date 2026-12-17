import { NextResponse } from "next/server";
import { headers } from "next/headers";
import { currentUser } from "./auth";
import { db } from "./db";
import { isCloudAuth } from "./cloudToken";

/** The signed-in user, or the owner when the request carries the cloud token (daily report from the cloud). */
export async function apiUser(owner = false) {
  const cloud = await isCloudAuth((await headers()).get("authorization"));
  const u = cloud ? await db.user.findFirst({ where: { role: "OWNER" }, orderBy: { createdAt: "asc" } }) : await currentUser();
  if (!u) return { error: NextResponse.json({ error: "unauthorized" }, { status: 401 }) };
  if (owner && u.role !== "OWNER") return { error: NextResponse.json({ error: "forbidden" }, { status: 403 }) };
  return { user: u };
}

/** BigInt-safe JSON. */
export function json(data: unknown, status = 200) {
  return new NextResponse(JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? Number(v) : v)), {
    status,
    headers: { "content-type": "application/json" },
  });
}
