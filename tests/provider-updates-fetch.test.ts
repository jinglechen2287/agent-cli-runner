import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderUpdateService } from "../src/provider-updates.js";
import { makeDeps, result } from "./helpers/provider-updates.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A Codex check whose lookups go through `fetch`, stubbed with `answer`. */
function checkWith(kind: "npm" | "standalone", answer: (url: string, init: RequestInit) => Promise<Response>) {
  const fetchStub = vi.fn(answer);
  vi.stubGlobal("fetch", fetchStub);
  const { fetchText: _own, ...deps } = makeDeps({ "codex --version": result("codex-cli 0.179.0") });
  const service = createProviderUpdateService({}, { ...deps, resolveCodexInstall: async () => ({ kind }) });
  return { fetchStub, check: () => service.check("codex") };
}

/** Never answers, until its signal aborts it. */
const hanging = (_url: string, { signal }: RequestInit) =>
  new Promise<Response>((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));

describe("looking a version up over the network", () => {
  it("asks for JSON or text, and reads what comes back", async () => {
    const { fetchStub, check } = checkWith("npm", async () => new Response(JSON.stringify({ version: "0.180.0" })));
    await expect(check()).resolves.toMatchObject({ state: "update_available", latestVersion: "0.180.0" });
    const [url, init] = fetchStub.mock.calls[0]!;
    expect(url).toBe("https://registry.npmjs.org/@openai/codex/latest");
    const accepted = new Headers(init.headers)
      .get("accept")!
      .split(",")
      .map((type) => type.split(";")[0]!.trim());
    expect(accepted).toEqual(expect.arrayContaining(["application/json", "text/plain"]));
  });

  it("believes no version from an answer that isn't a success", async () => {
    const { check } = checkWith(
      "npm",
      async () => new Response(JSON.stringify({ version: "0.180.0" }), { status: 406 }),
    );
    await expect(check()).resolves.toMatchObject({ state: "unknown", reason: "version_unavailable" });
  });

  it("reads a redirect's Location without following it", async () => {
    const { fetchStub, check } = checkWith(
      "standalone",
      async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://github.com/openai/codex/releases/tag/rust-v0.180.0" },
        }),
    );
    await expect(check()).resolves.toMatchObject({ state: "update_available", latestVersion: "0.180.0" });
    expect(fetchStub).toHaveBeenCalledWith(
      "https://github.com/openai/codex/releases/latest",
      expect.objectContaining({ method: "HEAD", redirect: "manual" }),
    );
  });

  it.each(["npm", "standalone"] as const)("gives up on a %s lookup at its deadline", async (kind) => {
    vi.useFakeTimers();
    const { check } = checkWith(kind, hanging);
    let answered: unknown;
    void check().then((status) => {
      answered = status;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(answered).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answered).toMatchObject({ state: "unknown", reason: "version_unavailable" });
  });

  it("lets the process end while it waits for its deadline", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    const { fetchStub, check } = checkWith("npm", async () => {
      expect(timers.mock.results.map(({ value }) => (value as NodeJS.Timeout).hasRef())).toEqual([false]);
      return new Response(JSON.stringify({ version: "0.180.0" }));
    });
    await expect(check()).resolves.toMatchObject({ latestVersion: "0.180.0" });
    expect(fetchStub).toHaveBeenCalledOnce();
  });
});
