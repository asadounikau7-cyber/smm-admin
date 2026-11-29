import { loadIntegrationKeys } from "@/lib/integrationKeys";
import { NextResponse } from "next/server";
import { requireOwner } from "@/lib/auth";
import { beginOAuth } from "@/lib/oauthState";
import { googleAuthUrl } from "@/lib/adapters/youtube";

/** `?project=2`: connect through the second Google project (test channels). */
export async function GET(req: Request) {
  await loadIntegrationKeys();
  await requireOwner();
  const project = new URL(req.url).searchParams.get("project") === "2" ? "2" : "1";
  const { state, challenge } = await beginOAuth("youtube", { project });
  return NextResponse.redirect(googleAuthUrl(state, challenge, project === "2" ? 2 : 1));
}
