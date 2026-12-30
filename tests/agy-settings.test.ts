import { expect, it } from "vitest";
import { configOptions, fakeAgy, SESSION } from "./helpers/fake-agy.js";
import { open } from "./helpers/agy-session.js";

it("goes back to the session's mode when agy answers a turn's with another", async () => {
  let mode = "default";
  const agy = fakeAgy({
    onRequest(message, fake) {
      if (message.method === "session/new") {
        fake.respond(message.id, { sessionId: SESSION, configOptions: configOptions({ mode }) });
        return true;
      }
      if (message.method !== "session/set_config_option") return false;
      mode = message.params?.value === "plan" ? "auto" : String(message.params?.value);
      fake.respond(message.id, { configOptions: configOptions({ mode }) });
      return true;
    },
  });
  const session = await open(agy);
  await expect(session.runTurn({ prompt: "one", mode: "plan" })).rejects.toThrow("auto");
  expect(mode).toBe("default");
  expect(agy.prompts()).toHaveLength(0);
  await session.close();
});

it.each(["auto", "default"])("refuses a turn when agy reports the mode %s as the turn's is set", async (reported) => {
  const agy = fakeAgy({
    onRequest(message, fake) {
      // An agy that has its modes in a list of their own.
      if (message.method === "session/new") {
        fake.respond(message.id, {
          sessionId: SESSION,
          modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "auto" }, { id: "plan" }] },
          configOptions: [],
        });
        return true;
      }
      if (message.method !== "session/set_mode" || message.params?.modeId !== "plan") return false;
      fake.update({ sessionUpdate: "current_mode_update", currentModeId: reported });
      fake.respond(message.id, {});
      return true;
    },
  });
  const session = await open(agy);
  await expect(session.runTurn({ prompt: "one", mode: "plan" })).rejects.toThrow(reported);
  expect(agy.method("session/set_mode").map(({ params }) => params?.modeId)).toEqual(
    reported === "auto" ? ["plan", "default"] : ["plan"],
  );
  expect(agy.prompts()).toHaveLength(0);
  await session.close();
});
