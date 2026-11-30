import { defaultVariant, parseHls } from "./media";
import { linkedMaster } from "./download-plan";
import { parseDash, type DashManifest } from "./dash";
import type { MediaCandidate } from "./types";

export type ManifestText = { text: string; url: string };
export type HlsMetadata = Partial<Pick<MediaCandidate, "width" | "height" | "duration" | "live">>;

export function dashMetadata(manifest: DashManifest): HlsMetadata {
  const video = manifest.tracks.filter(track => track.kind === "video").sort((a, b) => b.bandwidth - a.bandwidth)[0];
  return { ...(manifest.duration > 0 ? { duration: manifest.duration } : {}), ...(video?.width > 0 && video?.height > 0 ? { width: video.width, height: video.height } : {}) };
}

/** Reads only playlist text: the best variant's resolution from a master playlist and the total duration from its media playlist. */
export async function probeHlsMetadata(candidate: MediaCandidate, load: (url: string) => Promise<ManifestText>): Promise<HlsMetadata> {
  const root = candidate.inlineManifest ? { text: candidate.inlineManifest.text, url: candidate.inlineManifest.baseUrl || candidate.url } : await load(candidate.url);
  let manifest = parseHls(root.text, root.url);
  const result: HlsMetadata = {};
  if (manifest.kind === "master") {
    const variant = defaultVariant(manifest.variants);
    if (!variant) return result;
    if (variant.width && variant.height) { result.width = variant.width; result.height = variant.height; }
    try {
      const media = await load(variant.uri);
      manifest = parseHls(media.text, media.url);
    } catch (error) {
      if (result.width && result.height) return result;
      throw error;
    }
  } else if (!(candidate.width && candidate.height) && candidate.parents?.length) {
    const linked = await linkedMaster(candidate, load);
    if (linked?.variant.width && linked.variant.height) { result.width = linked.variant.width; result.height = linked.variant.height; }
  }
  if (manifest.live) result.live = true;
  else if (manifest.duration > 0) result.duration = Math.round(manifest.duration * 1000) / 1000;
  return result;
}

/** Reads bounded HLS/DASH manifests; never fetches media segments. */
export function createHlsMetadataQueue(options: { load: (candidate: MediaCandidate, url: string) => Promise<ManifestText>; apply: (candidate: MediaCandidate, metadata: HlsMetadata) => Promise<void>; concurrency?: number; limit?: number }) {
  let attempted = new Set<string>();
  let deferred = new Set<string>();
  let running = 0, page = "", latest: MediaCandidate[] = [];
  let enabled = true;
  const concurrency = options.concurrency ?? 2, limit = options.limit ?? 40;
  const missing = (item: MediaCandidate) => ["hls", "dash"].includes(item.type) && !item.live && !(item.width && item.height && item.duration);
  function schedule(pageKey: string, candidates: MediaCandidate[], active = true) {
    if (pageKey !== page) { page = pageKey; attempted = new Set(); }
    latest = candidates;
    enabled = active;
    deferred = new Set();
    drain();
  }
  function drain() {
    if (!enabled) return;
    for (const item of latest) {
      if (running >= concurrency || attempted.size >= limit) return;
      if (!missing(item) || attempted.has(item.id) || deferred.has(item.id)) continue;
      attempted.add(item.id); running++;
      const owner = attempted, scheduled = deferred;
      let interrupted = false;
      const load = async (url: string) => {
        try {
          if (owner !== attempted || !enabled) throw new Error("media_context_stale");
          return await options.load(item, url);
        } catch (error) {
          if (error instanceof Error && error.message === "media_context_stale") interrupted = true;
          throw error;
        }
      };
      const probe = async () => {
        if (item.type === "hls") return probeHlsMetadata(item, load);
        const root = item.inlineManifest ? { text: item.inlineManifest.text, url: item.inlineManifest.baseUrl || item.url } : await load(item.url);
        return dashMetadata(parseDash(root.text, root.url));
      };
      void probe()
        .then(metadata => {
          if (owner !== attempted || !enabled || interrupted) return;
          const patch: HlsMetadata = {};
          if (metadata.width && metadata.height && !(item.width && item.height)) { patch.width = metadata.width; patch.height = metadata.height; }
          if (metadata.duration && !item.duration) patch.duration = metadata.duration;
          if (metadata.live && !item.live) patch.live = true;
          return Object.keys(patch).length ? options.apply(item, patch) : undefined;
        })
        .catch(error => { if (owner === attempted && !interrupted) console.debug("StreamFirefly manifest metadata unavailable", error instanceof Error ? error.name : "Error"); })
        .finally(() => {
          if (owner === attempted && interrupted) {
            attempted.delete(item.id);
            // Retry on a fresh schedule, even if it arrived while the load was settling.
            scheduled.add(item.id);
          }
          running--;
          drain();
        });
    }
  }
  return { schedule, stop() { page = ""; latest = []; enabled = false; attempted = new Set(); } };
}
