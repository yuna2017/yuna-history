import type { Env } from "../../_shared/types";
import { clearSessionCookie } from "../../_shared/auth";
import { errorJson, json, verifySameOriginCsrf } from "../../_shared/http";

export const onRequestPost: PagesFunction<Env> = async ({ request }) => {
  const csrfErr = verifySameOriginCsrf(request);
  if (csrfErr) return errorJson(csrfErr, 403);

  return json(
    { ok: true },
    {
      status: 200,
      headers: {
        "Set-Cookie": clearSessionCookie(request),
      },
    },
  );
};
