import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api/with-auth";
import { requestOrigin } from "@/lib/mobile-auth";
import {
  authorizationResponseUrl,
  pickAuthorizationParams,
  validateAuthorizationRequest,
} from "@/lib/oauth/protocol";
import { createCode, findClient } from "@/lib/oauth/store";

/** Records the user's choice on the approval page and says where to send them next. */
export const POST = withAuth(async (request, user) => {
  const origin = requestOrigin(request);
  if (request.headers.get("origin") !== origin) {
    return NextResponse.json({ error: "Approve this from Sift's own page." }, { status: 403 });
  }

  const body = await request.json().catch(() => null);
  if (typeof body?.approved !== "boolean") {
    return NextResponse.json({ error: "approved must be true or false" }, { status: 400 });
  }
  const authorization = await validateAuthorizationRequest(
    pickAuthorizationParams(body.params),
    origin,
    findClient
  );
  if ("problem" in authorization) {
    return NextResponse.json({ error: authorization.problem }, { status: 400 });
  }

  const result = body.approved
    ? { code: await createCode(user.id, authorization) }
    : { error: "access_denied" };
  return NextResponse.json(
    { redirectTo: authorizationResponseUrl(authorization, origin, result) },
    { headers: { "Cache-Control": "no-store" } }
  );
});
