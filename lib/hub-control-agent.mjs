import { getVercelOidcToken } from "@vercel/oidc";
import { waitUntil } from "@vercel/functions";
import { jwtVerify, decodeJwt, createRemoteJWKSet } from "jose";
const hub = "https://carpatik-integration-hub.vercel.app";
const keys = new Map(
  ["https://oidc.vercel.com", "https://oidc.vercel.com/carpatik"].map(
    (issuer) => [
      issuer,
      createRemoteJWKSet(new URL(issuer + "/.well-known/jwks"), {
        timeoutDuration: 8000,
      }),
    ],
  ),
);
export async function verifyHubCaller(request) {
  const authorization = request.headers.get("authorization") || "";
  if (!authorization.startsWith("Bearer ") || authorization.length > 12000)
    throw new Error("CONTROL_UNAUTHORIZED");
  const token = authorization.slice(7),
    key = keys.get(String(decodeJwt(token).iss));
  if (!key) throw new Error("CONTROL_UNAUTHORIZED");
  const { payload } = await jwtVerify(token, key, {
    issuer: [...keys.keys()],
    audience: "https://vercel.com/carpatik",
    algorithms: ["RS256"],
  });
  if (
    payload.owner_id !== "team_Kfay5E4VqB0lvB8cYz3SDb5z" ||
    payload.project_id !== "prj_39zvpNJPwvze8jBKwtIRX4g9gvgP" ||
    payload.environment !== "production"
  )
    throw new Error("CONTROL_UNAUTHORIZED");
}
async function callHub(id, phase, token, body) {
  const response = await fetch(hub + "/api/control/" + id + "/" + phase, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: "Bearer " + token,
      "x-vercel-trusted-oidc-idp-token": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("CONTROL_HUB_" + response.status);
  return response.json();
}
export async function acceptHubAction(request, adapters) {
  if (request.method !== "POST")
    return Response.json({ error: "METHOD_NOT_ALLOWED" }, { status: 405 });
  if (process.env.VERCEL_ENV !== "production")
    return Response.json({ error: "CONTROL_PRODUCTION_ONLY" }, { status: 503 });
  try {
    await verifyHubCaller(request);
  } catch {
    return Response.json({ error: "CONTROL_UNAUTHORIZED" }, { status: 401 });
  }
  let id;
  try {
    const text = await request.text();
    if (text.length > 1024) throw new Error();
    id = JSON.parse(text).id;
    if (
      typeof id !== "string" ||
      !/[a-f0-9-]{36}/i.test(id) ||
      id.length !== 36
    )
      throw new Error();
  } catch {
    return Response.json({ error: "INVALID_CONTROL_REQUEST" }, { status: 400 });
  }
  let job, token;
  try {
    token = await getVercelOidcToken();
    job = await callHub(id, "claim", token);
  } catch {
    return Response.json({ error: "CONTROL_NOT_CLAIMABLE" }, { status: 409 });
  }
  const task = (async () => {
    let result;
    try {
      const adapter = adapters[job.integrationId];
      if (!adapter) throw new Error("CONTROL_OPERATION_UNSUPPORTED");
      result = await adapter(job);
    } catch (error) {
      const code =
        error instanceof Error && /^[A-Z_0-9]{1,80}$/.test(error.message)
          ? error.message
          : "CONTROL_EXECUTION_FAILED";
      result = { outcome: "failed", confirmedFailure: true, errorCode: code };
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await callHub(id, "finish", token, result);
        return;
      } catch {
        if (attempt < 2)
          await new Promise((resolve) =>
            setTimeout(resolve, 1000 * 2 ** attempt),
          );
      }
    }
    console.error("HUB_CONTROL_CALLBACK_FAILED", { id });
  })();
  waitUntil(task);
  return Response.json(
    { id, accepted: true },
    { status: 202, headers: { "Cache-Control": "no-store" } },
  );
}
