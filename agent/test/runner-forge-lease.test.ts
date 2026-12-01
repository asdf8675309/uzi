import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Executor } from "../src/executor.js";
import { resolveForgeCredential } from "../src/forge-credentials.js";
import { api, client, fakeGitlab, gitlabClaim, installHarness, runner } from "./runner-harness.js";

installHarness();
beforeEach(async () => {
  api.setRegisterProtocolFeatures(["claim_generation_fence"]);
  await client.register("forge-lease");
});

// A GitHub App claim carries an installation token and its expiry. The runner must start the credential
// lease for it, so a run that outlives the token keeps working: the refresh route is called, git and the
// forge client resolve the captured claim value to the renewed token, and the lease ends with the run.
// These fail if the lease is not wired into the run lifecycle, which is how it shipped unwired once.
const alias = "ghs_claimtimeinstallationtoken000";
const renewed = "ghs_renewedinstallationtoken0000";
const GEN = 7;

// The lease renews two minutes before expiry (REFRESH_MARGIN_MS), so an expiry just past that margin
// schedules the renewal about a second out.
const expiresSoon = () => new Date(Date.now() + 121_000 + 300).toISOString();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function claimWith(forgeExpiresAt: string | undefined) {
  return gitlabClaim(45100, {
    claim_generation: GEN,
    secrets: {
      forge_pat: alias, forge_username: "x-access-token", anthropic_oauth_token: "dummy-oauth-do-not-scan",
      ...(forgeExpiresAt === undefined ? {} : { forge_expires_at: forgeExpiresAt }),
    } as never,
  });
}

/** An executor that stays in the run long enough for a scheduled renewal to fire, then reports what the
 *  network boundary resolves the captured claim credential to at that moment. */
function lingering(seen: { resolved?: string | undefined }): Executor {
  return { run: async (ctx) => {
    await sleep(1_700);
    seen.resolved = resolveForgeCredential(alias);
    return { branch: ctx.branch };
  } };
}

describe("runner: GitHub App installation token lease", () => {
  it("renews a claim that carries forge_expires_at, resolves the alias to the new token, and releases at terminal", async (t) => {
    const calls: Array<[string, number]> = [];
    t.mock.method(client, "refreshForgeCredential", async (runId: string, generation: number) => {
      calls.push([runId, generation]);
      return { forge_pat: renewed, expires_at: new Date(Date.now() + 3_600_000).toISOString() };
    });
    const claim = claimWith(expiresSoon());
    const seen: { resolved?: string | undefined } = {};
    await runner(lingering(seen), fakeGitlab().gitlab).execute(claim);
    assert.deepEqual(calls[0], [claim.run_id, GEN], "the lease asked the API to renew for this run and claim generation");
    assert.equal(seen.resolved, renewed, "the captured claim credential resolved to the renewed token mid-run");
    assert.equal(resolveForgeCredential(alias), alias, "the lease was released when the run ended");
  });

  it("starts no lease for a claim without forge_expires_at (a PAT)", async (t) => {
    let called = 0;
    t.mock.method(client, "refreshForgeCredential", async () => {
      called++;
      return { forge_pat: renewed, expires_at: new Date(Date.now() + 3_600_000).toISOString() };
    });
    const seen: { resolved?: string | undefined } = {};
    await runner(lingering(seen), fakeGitlab().gitlab).execute(claimWith(undefined));
    assert.equal(called, 0, "a PAT claim never calls the renewal route");
    assert.equal(seen.resolved, alias, "a PAT resolves to itself");
  });
});
