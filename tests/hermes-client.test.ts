import { describe, expect, it } from "vitest";
import { HermesTurnError } from "../src/errors.js";
import { hermesAcpArgs, hermesRequestError, startHermesAcp } from "../src/hermes/client.js";
import { JsonRpcError } from "../src/jsonrpc-process.js";
import { versionAtLeast } from "../src/semver.js";
import { fakeHermes } from "./helpers/fake-hermes.js";

const rpcError = (details: string, message = "Internal error") =>
  new JsonRpcError(message, { code: -32603, data: { details } });

describe("startHermesAcp", () => {
  it("initializes Hermes, declaring form questions and no client fs or terminal", async () => {
    const hermes = fakeHermes();
    const started = await startHermesAcp({ cwd: "/tmp", env: {}, spawnFn: hermes.spawnFn });
    expect(started.agent.version).toBe("0.23.6");
    expect(hermes.method("initialize")[0]?.params).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      },
    });
    started.client.close();
  });

  it("rejects a Hermes older than 0.23.5, or one with no version stamp", async () => {
    for (const version of ["0.18.0", "0.0.0"]) {
      const error = await startHermesAcp({ cwd: "/tmp", env: {}, spawnFn: fakeHermes({ version }).spawnFn }).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(HermesTurnError);
      expect(error).toMatchObject({ code: "unsupported_version", kind: "unsupported" });
      expect((error as Error).message).toContain("hermes update");
    }
  });

  it("rejects a Hermes that chose another ACP protocol version", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "initialize") return false;
        fake.respond(message.id, {
          protocolVersion: 2,
          agentInfo: { name: "hermes-agent", version: "0.23.6" },
          agentCapabilities: {},
        });
        return true;
      },
    });
    await expect(startHermesAcp({ cwd: "/tmp", env: {}, spawnFn: hermes.spawnFn })).rejects.toMatchObject({
      code: "unsupported_protocol",
    });
  });

  it("rejects an ACP agent that is not Hermes", async () => {
    const error = await startHermesAcp({ cwd: "/tmp", env: {}, spawnFn: fakeHermes({ name: "other" }).spawnFn }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: "unsupported_agent" });
  });

  it("puts the profile and --yolo before acp, refusing a bad profile name", () => {
    expect(hermesAcpArgs({})).toEqual(["acp"]);
    expect(hermesAcpArgs({ profile: "writer", yolo: true })).toEqual(["-p", "writer", "--yolo", "acp"]);
    expect(() => hermesAcpArgs({ profile: "../x" })).toThrow(HermesTurnError);
  });

  it("compares versions by number", () => {
    expect(versionAtLeast("0.23.6", "0.23.5")).toBe(true);
    expect(versionAtLeast("0.23.5", "0.23.5")).toBe(true);
    expect(versionAtLeast("0.23.10", "0.23.5")).toBe(true);
    expect(versionAtLeast("0.22.9", "0.23.5")).toBe(false);
    expect(versionAtLeast("1.0.0", "0.23.5")).toBe(true);
  });
});

describe("hermesRequestError", () => {
  it("names a missing session", () => {
    expect(hermesRequestError(rpcError("not_found"), "x", { phase: "open", sessionId: "local-1" })).toMatchObject({
      code: "session_not_found",
      kind: "invalid_request",
      sessionId: "local-1",
    });
  });

  it("names a declined model switch", () => {
    expect(hermesRequestError(rpcError("model_switch_cancelled"), "x", { phase: "open" })).toMatchObject({
      code: "model_refused",
    });
  });

  it("classifies a failed turn from the text Hermes sent before failing it", () => {
    const auth = hermesRequestError(rpcError("admitted_turn_failed"), "x", {
      phase: "prompt",
      text: "⚠️ Codex token refresh failed: Could not validate your refresh token. Please try signing in again.",
    });
    expect(auth).toMatchObject({ kind: "auth_required", code: "admitted_turn_failed", retryable: false });
    const quota = hermesRequestError(rpcError("admitted_turn_failed"), "x", {
      phase: "prompt",
      text: "Billing or credits exhausted: top up",
    });
    expect(quota).toMatchObject({ kind: "usage_limit", retryable: true });
    const other = hermesRequestError(rpcError("admitted_turn_failed"), "x", {
      phase: "prompt",
      text: "Context length exceeded",
    });
    expect(other).toMatchObject({ kind: "provider_error", text: "Context length exceeded" });
  });

  it("retries a gateway that failed to start only before a prompt was sent", () => {
    const start = hermesRequestError(new JsonRpcError("Gateway could not start: timeout"), "x", { phase: "open" });
    expect(start).toMatchObject({ code: "gateway_unavailable", retryable: true });
    const lost = hermesRequestError(
      new JsonRpcError("Gateway disconnected; turn outcome is unknown. Resume the session"),
      "x",
      { phase: "prompt", sessionId: "local-1" },
    );
    expect(lost).toMatchObject({ code: "turn_outcome_unknown", retryable: false, sessionId: "local-1" });
  });

  it("maps method-not-found and invalid params", () => {
    expect(hermesRequestError(new JsonRpcError("no", { code: -32601 }), "x", { phase: "open" })).toMatchObject({
      kind: "unsupported",
    });
    expect(hermesRequestError(new JsonRpcError("bad", { code: -32602 }), "x", { phase: "open" })).toMatchObject({
      kind: "invalid_request",
    });
  });
});
