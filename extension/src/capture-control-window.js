function popupBounds(source, screen) {
  const width = Math.min(560, Math.floor(source.width / 2));
  const height = Math.min(source.height, 900, Math.max(360, source.height - 80));
  const left = source.left + Math.max(0, source.width - width - 16);
  const top = source.top + Math.min(40, source.height - height);
  if (screen && [screen.left, screen.top, screen.width, screen.height].every(Number.isSafeInteger)
      && screen.width > 0 && screen.width <= 32768 && screen.height > 0 && screen.height <= 32768 && height <= screen.height) {
    for (const x of [source.left + source.width, source.left - width]) {
      if (x >= screen.left && x + width <= screen.left + screen.width) {
        return { width, height, left: x, top: Math.max(screen.top, Math.min(top, screen.top + screen.height - height)) };
      }
    }
  }
  return { width, height, left, top };
}

export function createCaptureControlWindow(api, hasOngoingCapture) {
  const pending = new Map();
  const page = api.runtime.getURL("dist/app.html");

  async function find(tabId) {
    // A popup can still have a pendingUrl when another open request arrives.
    for (const tab of await api.tabs.query({})) {
      const url = tab.pendingUrl || tab.url;
      if (!url?.startsWith(page + "?")) continue;
      const params = new URL(url).searchParams;
      if (params.get("captureTab") === String(tabId)) return { tab, blob: params.get("captureBlob") };
    }
  }

  async function openOrFocus(tabId, objectUrl, screen) {
    if (objectUrl && (!String(objectUrl).startsWith("blob:") || String(objectUrl).length > 16384)) throw new Error("capture_object_url_invalid");
    const params = new URLSearchParams({ surface: "options", captureTab: String(tabId) });
    if (objectUrl) params.set("captureBlob", String(objectUrl));
    const url = `${page}?${params}`;
    const existing = await find(tabId);
    // Observe any save that finished while the old control was closed before creating its replacement.
    const recording = await hasOngoingCapture(tabId);
    if (existing) {
      const navigate = objectUrl && existing.blob !== objectUrl && !recording;
      await api.tabs.update(existing.tab.id, { active: true, ...(navigate ? { url } : {}) });
      return api.windows.update(existing.tab.windowId, { focused: true });
    }
    try {
      const tab = await api.tabs.get(tabId);
      const source = await api.windows.get(tab.windowId);
      if ([source.left, source.top, source.width, source.height].every(Number.isInteger) && source.width >= 2 && source.height > 0) {
        const popup = { url, type: "popup", ...popupBounds(source, screen) };
        try { return await api.windows.create({ ...popup, focused: true }); }
        catch { return await api.windows.create(popup); }
      }
    } catch {
      // Fall back to a tab when window lookup or popup creation is unavailable.
    }
    return api.tabs.create({ url });
  }

  async function open(tabId, objectUrl = "", screen) {
    const previous = pending.get(tabId);
    const request = (previous || Promise.resolve()).catch(() => {}).then(() => openOrFocus(tabId, objectUrl, screen));
    pending.set(tabId, request);
    try { return await request; }
    finally { if (pending.get(tabId) === request) pending.delete(tabId); }
  }
  async function drawAttention(tabId) {
    try {
      const existing = await find(tabId);
      if (!existing) return;
      const window = await api.windows.get(existing.tab.windowId);
      if (window.type === "popup") await api.windows.update(window.id, { drawAttention: true });
    } catch { /* The control may already be closed. */ }
  }
  return { open, drawAttention };
}
