import { describe, expect, it, vi } from "vitest";
import { createCloseNotice } from "../src/close-notice.js";

describe("createCloseNotice", () => {
  it("tells listeners once, with the first reason given over the error the process ends with", () => {
    const notice = createCloseNotice();
    const heard = vi.fn();
    notice.onClose(heard);
    const reason = new Error("timed out");
    notice.because(reason);
    notice.because(new Error("closed"));
    expect(notice.told).toBeUndefined();
    notice.tell(new Error("exited"));
    notice.tell(new Error("exited again"));
    expect(heard.mock.calls).toEqual([[reason]]);
    expect(notice.told).toBe(reason);
  });

  it("tells a listener that comes after the close at once", () => {
    const notice = createCloseNotice();
    const exit = new Error("exited");
    notice.tell(exit);
    const heard = vi.fn();
    notice.onClose(heard);
    expect(heard.mock.calls).toEqual([[exit]]);
  });

  it("tells the others when one listener left and another throws", () => {
    const notice = createCloseNotice();
    const left = vi.fn();
    const heard = vi.fn();
    notice.onClose(left)();
    notice.onClose(() => {
      throw new Error("host bug");
    });
    notice.onClose(heard);
    notice.tell(new Error("exited"));
    expect(left).not.toHaveBeenCalled();
    expect(heard).toHaveBeenCalledOnce();
  });
});
