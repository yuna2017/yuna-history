import type { Env } from "../../_shared/types";
import { parseAccessCodes, readSession, toPublicUser } from "../../_shared/auth";
import { getGitHubConfig } from "../../_shared/github";
import { issuingAvailable } from "../../_shared/access-codes";
import { handleApiError, json } from "../../_shared/http";

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  try {
    const user = await readSession(env, request);
    const gh = getGitHubConfig(env);
    let codesConfigured = false;
    try {
      codesConfigured = parseAccessCodes(env).length > 0;
    } catch {
      codesConfigured = false;
    }

    return json({
      ok: true,
      authenticated: Boolean(user),
      user: toPublicUser(user),
      authConfigured: codesConfigured,
      codeIssuing: issuingAvailable(env),
      githubConfigured: Boolean(gh),
      githubRepo: gh ? `${gh.owner}/${gh.repo}` : "",
      githubBranch: gh ? gh.branch : "",
      mode: env.DEV_MOCK_GITHUB === "1" ? "local-archive" : gh ? "github" : "static-fallback",
    });
  } catch (err) {
    return handleApiError(err);
  }
};
