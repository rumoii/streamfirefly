import { flushPromises, mount } from "@vue/test-utils";
import ResourceTools from "./ResourceTools.vue";
import { openCapture } from "./client";
import type { UiContext } from "../../types";

const send = vi.fn();
vi.mock("../../api", () => ({ sendMessage: (message: unknown) => send(message) }));
const context = { sourceTabId: 1, sourceContextId: "page", supported: true } as UiContext;
const options = { props: { context }, global: { stubs: { DeepSearchPanel: true } } };

describe("resource tool navigation", () => {
  afterEach(() => send.mockReset());

  it("opens the source capture control without starting capture", async () => {
    send.mockResolvedValue({ ok: true });
    const wrapper = mount(ResourceTools, options);
    await wrapper.get("button").trigger("click"); await flushPromises();
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: "capture.control.open", payload: { tabId: 1 } });
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("shows failed navigation instead of silently succeeding", async () => {
    send.mockResolvedValue({ ok: false, error: "捕捉控制页打开失败" });
    const wrapper = mount(ResourceTools, options);
    await wrapper.get("button").trigger("click"); await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe("捕捉控制页打开失败");
    expect(wrapper.get("button").attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });

  it("sends the current screen from both the toolbar and a blob candidate", async () => {
    vi.stubGlobal("screen", { availLeft: -1800, availTop: 0, availWidth: 1800, availHeight: 1040 });
    const wrapper = mount(ResourceTools, options);
    try {
      send.mockResolvedValue({ ok: true });
      await wrapper.get("button").trigger("click"); await flushPromises();
      await openCapture(1, "page", "blob:https://media.test/clip");
      const screen = { left: -1800, top: 0, width: 1800, height: 1040 };
      expect(send.mock.calls.map(([message]) => message.payload)).toEqual([
        { tabId: 1, screen }, { tabId: 1, sourceContextId: "page", objectUrl: "blob:https://media.test/clip", screen }
      ]);
    } finally { wrapper.unmount(); vi.unstubAllGlobals(); }
  });

  it("ignores the previous source navigation result", async () => {
    let resolve!: (value: unknown) => void;
    send.mockReturnValue(new Promise(done => { resolve = done; }));
    const wrapper = mount(ResourceTools, options);
    await wrapper.get("button").trigger("click");
    expect(wrapper.get("button").attributes("aria-label")).toBe("正在打开缓存捕捉…");
    await wrapper.setProps({ context: { ...context, sourceContextId: "next" } });
    resolve({ ok: false, error: "旧页面已关闭" }); await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.get("button").attributes("aria-label")).toBe("缓存捕捉");
    wrapper.unmount();
  });
});
