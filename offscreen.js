import {
  ALL_FORMATS,
  BlobSource,
  BufferSource,
  CustomPathedSource,
  HLS_FORMATS,
  Conversion,
  EncodedPacketSink,
  Input,
  LogLevel,
  Logging,
  Mp4OutputFormat,
  Output,
  StreamTarget,
} from "./vendor/mediabunny/mediabunny.min.mjs";

Logging.level = LogLevel.Silent;

let busy = false;
let activeJobId = "";
let activeAbortController = null;
const bilibiliTrackReads = new Map();

const BILIBILI_ZIP_CHUNK_LIMIT = 4_000_000_000;
const BILIBILI_SINGLE_PART_LIMIT = 700 * 1024 * 1024;
const BILIBILI_ARCHIVE_CLEANUP_DELAY = 6 * 60 * 60 * 1000;
const MEDIA_IO_CHUNK_SIZE = 4 * 1024 * 1024;

async function fetchWithTimeout(url, options = {}, timeoutMs = 30000, signal) {
  const controller = new AbortController();
  const abortFromJob = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", abortFromJob, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw new Error("后台任务已取消。");
    if (error?.name === "AbortError") {
      throw new Error(`网络请求超过 ${Math.round(timeoutMs / 1000)} 秒，已跳过。`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abortFromJob);
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function updateCrc32(crc, bytes) {
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return crc;
}

function yieldToBrowser() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function crc32Async(bytes, signal) {
  let crc = 0xffffffff;
  for (let offset = 0; offset < bytes.length; offset += MEDIA_IO_CHUNK_SIZE) {
    if (signal?.aborted) throw new Error("后台任务已取消。");
    crc = updateCrc32(crc, bytes.subarray(offset, offset + MEDIA_IO_CHUNK_SIZE));
    await yieldToBrowser();
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time:
      (date.getHours() << 11) |
      (date.getMinutes() << 5) |
      Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function localZipHeader(nameLength, size, checksum, time, date, streamed = false) {
  const buffer = new ArrayBuffer(30);
  const view = new DataView(buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 0x0800 | (streamed ? 0x0008 : 0), true);
  view.setUint16(8, 0, true);
  view.setUint16(10, time, true);
  view.setUint16(12, date, true);
  view.setUint32(14, streamed ? 0 : checksum, true);
  view.setUint32(18, streamed ? 0 : size, true);
  view.setUint32(22, streamed ? 0 : size, true);
  view.setUint16(26, nameLength, true);
  return new Uint8Array(buffer);
}

function centralZipHeader(nameLength, size, checksum, time, date, offset, streamed = false) {
  const buffer = new ArrayBuffer(46);
  const view = new DataView(buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, 0x0800 | (streamed ? 0x0008 : 0), true);
  view.setUint16(10, 0, true);
  view.setUint16(12, time, true);
  view.setUint16(14, date, true);
  view.setUint32(16, checksum, true);
  view.setUint32(20, size, true);
  view.setUint32(24, size, true);
  view.setUint16(28, nameLength, true);
  view.setUint32(42, offset, true);
  return new Uint8Array(buffer);
}

function zipDataDescriptor(size, checksum) {
  const buffer = new ArrayBuffer(16);
  const view = new DataView(buffer);
  view.setUint32(0, 0x08074b50, true);
  view.setUint32(4, checksum, true);
  view.setUint32(8, size, true);
  view.setUint32(12, size, true);
  return new Uint8Array(buffer);
}

function endZipHeader(count, centralSize, centralOffset) {
  const buffer = new ArrayBuffer(22);
  const view = new DataView(buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, count, true);
  view.setUint16(10, count, true);
  view.setUint32(12, centralSize, true);
  view.setUint32(16, centralOffset, true);
  return new Uint8Array(buffer);
}

async function buildZip(files, signal) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  const { time, date } = zipDateTime();
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const checksum = await crc32Async(file.bytes, signal);
    const localHeader = localZipHeader(
      nameBytes.length,
      file.bytes.length,
      checksum,
      time,
      date,
    );
    localParts.push(localHeader, nameBytes, file.bytes);
    centralParts.push(
      centralZipHeader(
        nameBytes.length,
        file.bytes.length,
        checksum,
        time,
        date,
        offset,
      ),
      nameBytes,
    );
    offset += localHeader.length + nameBytes.length + file.bytes.length;
  }

  const centralOffset = offset;
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  return new Blob(
    [...localParts, ...centralParts, endZipHeader(files.length, centralSize, centralOffset)],
    { type: "application/zip" },
  );
}

function sourceByteLength(source) {
  if (source instanceof Blob) return source.size;
  if (source instanceof ArrayBuffer) return source.byteLength;
  if (ArrayBuffer.isView(source)) return source.byteLength;
  throw new TypeError("不支持的媒体数据类型。");
}

async function streamSourceToWritable(source, writable, signal) {
  let crc = 0xffffffff;
  let bytesSinceYield = 0;
  const writeChunk = async (chunk) => {
    if (signal?.aborted) throw new Error("后台任务已取消。");
    crc = updateCrc32(crc, chunk);
    await writable.write(chunk);
    bytesSinceYield += chunk.byteLength;
    if (bytesSinceYield >= MEDIA_IO_CHUNK_SIZE) {
      bytesSinceYield = 0;
      await yieldToBrowser();
    }
  };

  if (source instanceof Blob) {
    const reader = source.stream().getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writeChunk(value);
      }
    } catch (error) {
      await reader.cancel(error).catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
  } else {
    const bytes = source instanceof Uint8Array
      ? source
      : new Uint8Array(source.buffer || source, source.byteOffset || 0, source.byteLength);
    for (let offset = 0; offset < bytes.length; offset += MEDIA_IO_CHUNK_SIZE) {
      await writeChunk(bytes.subarray(offset, offset + MEDIA_IO_CHUNK_SIZE));
    }
  }

  return (crc ^ 0xffffffff) >>> 0;
}

async function createDiskZipWriter(jobId, archiveIndex) {
  if (!navigator.storage?.getDirectory) {
    throw new Error("当前 Chrome 不支持磁盘流式 ZIP，请升级浏览器后重试。");
  }
  const root = await navigator.storage.getDirectory();
  const safeJobId = String(jobId || "job").replace(/[^a-zA-Z0-9_-]/g, "");
  const tempName = `.stillframe-zip-${safeJobId}-${archiveIndex}-${Date.now()}.tmp`;
  const handle = await root.getFileHandle(tempName, { create: true });
  const writable = await handle.createWritable();
  const encoder = new TextEncoder();
  const entries = [];
  const { time, date } = zipDateTime();
  let offset = 0;
  let centralSize = 0;
  let closed = false;

  const removeTempFile = async () => {
    try {
      await root.removeEntry(tempName);
    } catch {
      // The temporary archive may already have been removed.
    }
  };

  return {
    get entryCount() {
      return entries.length;
    },
    projectedSize(name, size) {
      const nameLength = encoder.encode(name).length;
      return (
        offset +
        30 +
        nameLength +
        size +
        centralSize +
        46 +
        nameLength +
        16 +
        22
      );
    },
    async add(name, source, signal) {
      if (closed) throw new Error("ZIP 写入器已关闭。");
      const nameBytes = encoder.encode(name);
      const size = sourceByteLength(source);
      const localOffset = offset;
      const header = localZipHeader(
        nameBytes.length,
        size,
        0,
        time,
        date,
        true,
      );
      await writable.write(header);
      await writable.write(nameBytes);
      const checksum = await streamSourceToWritable(source, writable, signal);
      const descriptor = zipDataDescriptor(size, checksum);
      await writable.write(descriptor);
      offset += header.length + nameBytes.length + size + descriptor.length;
      centralSize += 46 + nameBytes.length;
      entries.push({
        nameBytes,
        size,
        checksum,
        offset: localOffset,
      });
    },
    async finalize() {
      if (closed) throw new Error("ZIP 写入器已关闭。");
      const centralOffset = offset;
      for (const entry of entries) {
        const header = centralZipHeader(
          entry.nameBytes.length,
          entry.size,
          entry.checksum,
          time,
          date,
          entry.offset,
          true,
        );
        await writable.write(header);
        await writable.write(entry.nameBytes);
        offset += header.length + entry.nameBytes.length;
      }
      await writable.write(endZipHeader(entries.length, centralSize, centralOffset));
      await writable.close();
      closed = true;
      const storedFile = await handle.getFile();
      const file = storedFile.slice(0, storedFile.size, "application/zip");
      return { file, removeTempFile };
    },
    async discard() {
      if (!closed) {
        try {
          await writable.abort();
        } catch {
          // Ignore an already closed writer.
        }
        closed = true;
      }
      await removeTempFile();
    },
  };
}

function sendProgress(jobId, percent, text) {
  chrome.runtime
    .sendMessage({
      type: "DINGGE_ZIP_PROGRESS",
      target: "background",
      jobId,
      percent,
      text,
    })
    .catch(() => {});
}

function isHlsUrl(rawUrl) {
  try {
    return /\.m3u8$/i.test(new URL(rawUrl).pathname);
  } catch {
    return false;
  }
}

function parseHlsAttributes(line) {
  const attributes = {};
  const body = line.slice(line.indexOf(":") + 1);
  for (const match of body.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi)) {
    attributes[match[1].toUpperCase()] = match[2].replace(/^"|"$/g, "");
  }
  return attributes;
}

function inspectHlsProtection(lines = []) {
  const protectedKeys = lines
    .filter(
      (line) => /^#EXT-X-(?:SESSION-)?KEY:/i.test(line) &&
        !/(?:^|[:,])\s*METHOD=NONE\s*(?:,|$)/i.test(line),
    )
    .map(parseHlsAttributes);
  if (!protectedKeys.length) return { encrypted: false, methods: [], systems: [] };
  const methods = [...new Set(protectedKeys.map((key) => key.METHOD).filter(Boolean))];
  const systems = [
    ...new Set(
      protectedKeys
        .map((key) => String(key.KEYFORMAT || "").toLowerCase())
        .map((format) => {
          if (!format || format === "identity") return "AES key URI";
          if (format.includes("edef8ba9") || format.includes("widevine")) return "Widevine";
          if (format.includes("9a04f079") || format.includes("playready")) return "PlayReady";
          if (format.includes("streamingkeydelivery") || format.includes("fairplay")) return "FairPlay";
          return format;
        })
        .filter(Boolean),
    ),
  ];
  return { encrypted: true, methods, systems };
}

function resolveHlsResourceUrl(rawUrl, baseUrl) {
  const base = new URL(baseUrl);
  const resolved = new URL(String(rawUrl || "").trim(), base);
  if (resolved.origin === base.origin && base.search) {
    for (const [key, value] of base.searchParams) {
      if (!resolved.searchParams.has(key)) resolved.searchParams.append(key, value);
    }
  }
  return resolved.href;
}

function hlsResourceUrlCandidates(rawUrl, baseUrl) {
  const standardUrl = new URL(String(rawUrl || "").trim(), baseUrl).href;
  const inheritedUrl = resolveHlsResourceUrl(rawUrl, baseUrl);
  return [...new Set([standardUrl, inheritedUrl])];
}

async function fetchHlsText(url, signal) {
  const response = await fetchWithTimeout(url, {
    credentials: "include",
    cache: "no-store",
  }, 30000, signal);
  if (!response.ok) throw new Error(`HLS 播放列表读取失败（${response.status}）`);
  const text = await response.text();
  if (text.length > 2_000_000 || !text.trimStart().startsWith("#EXTM3U")) {
    throw new Error("资源不是有效的 m3u8 播放列表。");
  }
  return { text, url: response.url || url };
}

function assertClearHls(lines) {
  const protection = inspectHlsProtection(lines);
  if (!protection.encrypted) return;
  const details = [...protection.methods, ...protection.systems].join(" / ");
  throw new Error("检测到 HLS 加密（" + (details || "EXT-X-KEY") + "），已停止处理。");
}

function selectHlsAudio(lines, groupId) {
  if (!groupId) return null;
  const matches = lines.filter(line => line.startsWith("#EXT-X-MEDIA:"))
    .map(parseHlsAttributes)
    .filter(track => track.TYPE === "AUDIO" && track["GROUP-ID"] === groupId);
  if (!matches.length) throw new Error("HLS 清单缺少视频指定的音频组。");
  // A rendition without URI is carried by the video segments themselves.
  return matches.find(track => track.DEFAULT === "YES") ||
    matches.find(track => track.AUTOSELECT === "YES") || matches[0];
}

async function resolveHlsMediaPlaylist(url, depth, signal, tabId, prefetchedPlaylist) {
  if (depth > 4) throw new Error("HLS 主播放列表嵌套过深。");
  let fetched = prefetchedPlaylist?.text?.trimStart().startsWith("#EXTM3U")
    ? prefetchedPlaylist : null;
  let lastError;
  if (!fetched) {
    const candidates = Array.isArray(url) ? url : [url];
    for (const candidate of candidates) {
      try {
        fetched = await fetchHlsText(candidate, signal);
        break;
      } catch (error) {
        lastError = error;
        if (signal?.aborted) throw error;
      }
    }
    if (!fetched && tabId) {
      for (const candidate of candidates) {
        fetched = await fetchHlsPlaylistViaTab(tabId, candidate, signal);
        if (fetched) break;
      }
    }
  }
  if (!fetched) throw lastError || new Error("HLS 播放列表读取失败。");
  const { text } = fetched;
  const playlistUrl = fetched.url || (Array.isArray(url) ? url[0] : url);
  const lines = text.split(/\r?\n/).map(line => line.trim());
  assertClearHls(lines);
  const variants = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].startsWith("#EXT-X-STREAM-INF:")) continue;
    const attributes = parseHlsAttributes(lines[index]);
    const nextLine = lines.slice(index + 1).find(line => line && !line.startsWith("#"));
    if (!nextLine) continue;
    variants.push({
      urls: hlsResourceUrlCandidates(nextLine, playlistUrl),
      bandwidth: Number(attributes.BANDWIDTH) || 0,
      audioGroup: attributes.AUDIO,
      declaresAudio: /(?:^|,)\s*(?:mp4a|aac|opus|ac-3|ec-3|flac|alac|mp3)\b/i.test(attributes.CODECS || ""),
    });
  }
  if (!variants.length) return { url: playlistUrl, lines };
  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  for (const variant of variants) {
    let video;
    try {
      video = await resolveHlsMediaPlaylist(variant.urls, depth + 1, signal, tabId);
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
      continue;
    }
    const audio = selectHlsAudio(lines, variant.audioGroup);
    video.bandwidth = variant.bandwidth;
    video.requiresAudio ||= Boolean(audio || variant.declaresAudio);
    if (audio?.URI) {
      const urls = hlsResourceUrlCandidates(audio.URI, playlistUrl);
      try {
        video.audio = await resolveHlsMediaPlaylist(urls, depth + 1, signal, tabId);
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new Error("无法读取 HLS 独立音轨：" + error.message);
      }
    }
    return video;
  }
  throw lastError;
}

async function fetchHlsResourceViaTab(tabId, urls, range, signal) {
  if (!tabId || signal?.aborted) return null;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "DINGGE_FETCH_HLS_RESOURCE_FROM_TAB",
      target: "background",
      tabId,
      urls,
      range,
    });
    if (!response?.ok || !response.base64 || signal?.aborted) return null;
    const binary = atob(response.base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function fetchHlsPlaylistViaTab(tabId, url, signal) {
  if (!tabId || signal?.aborted) return null;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "DINGGE_FETCH_HLS_PLAYLIST_FROM_TAB",
      target: "background",
      tabId,
      url,
    });
    return response?.ok && response.playlist?.text && !signal?.aborted
      ? response.playlist
      : null;
  } catch {
    return null;
  }
}

function concatenateBytes(chunks, totalLength) {
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  chunks.forEach((chunk) => {
    merged.set(chunk, offset);
    offset += chunk.length;
  });
  return merged;
}

async function stageHlsTrack(playlist, onProgress, signal, sourceTabId, jobId, byteLimit = Infinity) {
  const resources = [];
  let hasInitSegment = false;
  const hasFullSegments = playlist.lines.some(line => line && !line.startsWith("#"));
  let mediaCount = 0;
  let pendingByteRange = null;
  let previousRangeEnd = 0;
  for (let index = 0; index < playlist.lines.length; index += 1) {
    const line = playlist.lines[index];
    const partial = !hasFullSegments && line.startsWith("#EXT-X-PART:");
    if (line.startsWith("#EXT-X-MAP:") || partial) {
      const attributes = parseHlsAttributes(line);
      if (attributes.URI) {
        const [lengthText, offsetText] = String(attributes.BYTERANGE || "").split("@");
        const length = Number(lengthText) || 0;
        const start = partial && offsetText === undefined ? previousRangeEnd : Number(offsetText) || 0;
        resources.push({
          line: index, init: !partial,
          urls: hlsResourceUrlCandidates(attributes.URI, playlist.url),
          range: length ? { start, length } : null,
        });
        previousRangeEnd = start + length;
        if (partial) mediaCount += 1;
        else hasInitSegment = true;
      }
      continue;
    }
    if (line.startsWith("#EXT-X-BYTERANGE:")) {
      const [lengthText, offsetText] = line.slice(line.indexOf(":") + 1).split("@");
      const length = Number(lengthText) || 0;
      pendingByteRange = length
        ? {
            start: offsetText === undefined ? previousRangeEnd : Number(offsetText) || 0,
            length,
          }
        : null;
      continue;
    }
    if (!line || line.startsWith("#")) continue;
    mediaCount += 1;
    resources.push({
      line: index,
      urls: hlsResourceUrlCandidates(line, playlist.url),
      range: pendingByteRange,
    });
    if (pendingByteRange) {
      previousRangeEnd = pendingByteRange.start + pendingByteRange.length;
      pendingByteRange = null;
    }
  }

  if (!mediaCount) throw new Error("m3u8 播放列表中没有可下载的分片。");
  if (resources.length > 3000) throw new Error("HLS 分片超过 3000 个，已停止处理。");

  const firstMediaPath = new URL(
    resources[hasInitSegment ? 1 : 0]?.urls?.[0] || resources[0].urls[0],
  ).pathname;
  const extension =
    hasInitSegment || /\.(?:m4s|mp4)$/i.test(firstMediaPath) ? "mp4" : "ts";
  const diskTarget = jobId && navigator.storage?.getDirectory
    ? await createTemporaryMediaTarget(`${jobId}-hls`)
    : null;
  const chunks = diskTarget ? null : new Array(resources.length);
  let totalLength = 0;
  let diskClosed = false;
  const fetchResource = async (resource, index) => {
    let lastStatus = 0;
    const range = resource.range;
    const looksLikeError = bytes => /^(?:<!doctype|<html|<\?xml|#EXTM3U|\{\s*"|\[\s*\{)/i.test(
      String.fromCharCode(...bytes.subarray(0, 40)).trimStart());
    const valid = bytes => bytes?.length && (!range || bytes.length === range.length) && !looksLikeError(bytes);
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const resourceUrl of resource.urls) {
        if (signal?.aborted) throw new Error("后台任务已取消。");
        try {
          const response = await fetchWithTimeout(resourceUrl, {
            credentials: "include",
            cache: "no-store",
            headers: range ? { Range: "bytes=" + range.start + "-" + (range.start + range.length - 1) } : undefined,
          }, 30000, signal);
          lastStatus = response.status;
          if (!response.ok || /html|json|xml|mpegurl/i.test(response.headers.get("content-type") || "")) {
            await response.body?.cancel().catch(() => {});
            continue;
          }
          let bytes = new Uint8Array(await response.arrayBuffer());
          if (looksLikeError(bytes)) continue;
          if (range && response.status === 200 && bytes.length > range.length) {
            bytes = bytes.slice(range.start, range.start + range.length);
          }
          const returnedRange = response.headers.get("content-range")?.match(/^bytes (\d+)-(\d+)\/(\d+)/i);
          if (returnedRange && (Number(returnedRange[1]) !== (range?.start || 0) ||
              bytes.length !== (range?.length || Number(returnedRange[3])))) continue;
          if (valid(bytes)) return bytes;
        } catch (error) {
          if (signal?.aborted) throw error;
          lastStatus = 0;
        }
      }
      if (attempt === 0) {
        const pageBytes = await fetchHlsResourceViaTab(sourceTabId, resource.urls, range, signal);
        if (valid(pageBytes)) return pageBytes;
        if ([401, 403, 404, 412].includes(lastStatus)) break;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
    }
    throw new Error("HLS 分片 " + (index + 1) + " 读取失败（" +
      (lastStatus === 200 || lastStatus === 206 ? "响应无效或不完整" : lastStatus || "网络异常") + "）");
  };
  try {
    const parallelism = 4;
    for (let start = 0; start < resources.length; start += parallelism) {
      const batch = await Promise.all(
        resources
          .slice(start, start + parallelism)
          .map((resource, offset) => fetchResource(resource, start + offset)),
      );
      for (let offset = 0; offset < batch.length; offset += 1) {
        const bytes = batch[offset];
        const resource = resources[start + offset];
        resource.offset = totalLength;
        resource.size = bytes.length;
        totalLength += bytes.length;
        if (diskTarget) await diskTarget.writable.write(bytes);
        else chunks[start + offset] = bytes;
      }
      if (totalLength > byteLimit) throw new Error("所选媒体总大小超过 500 MB，请减少选择后重试。");
      const sizeLimit = diskTarget ? 4 * 1024 * 1024 * 1024 : 500 * 1024 * 1024;
      if (totalLength > sizeLimit) {
        throw new Error(
          diskTarget
            ? "单个 HLS 视频超过 4 GB，已停止处理。"
            : "单个 HLS 视频超过 500 MB，当前浏览器不支持磁盘流式处理。",
        );
      }
      onProgress(
        Math.max(0, Math.min(resources.length, start + batch.length) - 1),
        resources.length,
      );
    }
    if (diskTarget) {
      await diskTarget.writable.close();
      diskClosed = true;
      const storedFile = await diskTarget.handle.getFile();
      return {
        file: storedFile.slice(
          0,
          storedFile.size,
          extension === "mp4" ? "video/mp4" : "video/mp2t",
        ),
        extension, resources, lines: playlist.lines, bandwidth: playlist.bandwidth,
        removeTempFile: diskTarget.removeTempFile,
      };
    }
    return {
      bytes: concatenateBytes(chunks, totalLength),
      extension, resources, lines: playlist.lines,
    };
  } catch (error) {
    if (diskTarget && !diskClosed) {
      await diskTarget.writable.abort().catch(() => {});
    }
    await diskTarget?.removeTempFile();
    throw error;
  }
}

// Each validated byte range is now a standalone slice. Give Mediabunny only
// these slices and local playlists, never the original network URLs or keys.
function stagedHlsInput(video, audio) {
  const sources = new Map();
  const addText = (name, text) => {
    const bytes = new TextEncoder().encode(text);
    sources.set(name, () => new BufferSource(bytes));
  };
  const addTrack = (name, track) => {
    const blob = track.file || new Blob([track.bytes]);
    const lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-PLAYLIST-TYPE:VOD"];
    let index = 0;
    for (const [lineNumber, line] of track.lines.entries()) {
      const part = track.resources[index];
      if (part?.line === lineNumber) {
        const path = name + "-" + index;
        const slice = blob.slice(part.offset, part.offset + part.size);
        sources.set(path, () => new BlobSource(slice));
        if (part.init) {
          lines.push('#EXT-X-MAP:URI="' + path + '"');
        } else {
          if (line.startsWith("#EXT-X-PART:")) {
            lines.push("#EXTINF:" + parseHlsAttributes(line).DURATION + ",");
          }
          lines.push(path);
        }
        index++;
      } else if (/^#(?:EXTINF:|EXT-X-(?:TARGETDURATION:|MEDIA-SEQUENCE:|PROGRAM-DATE-TIME:|DISCONTINUITY(?:-SEQUENCE:|$)))/.test(line)) {
        lines.push(line);
      }
    }
    lines.push("#EXT-X-ENDLIST");
    addText(name + ".m3u8", lines.join("\n"));
  };

  // Some lists split a single ordinary MP4 into byte chunks with no init segment.
  if (!audio && video.extension === "mp4" && !video.resources.some(part => part.init)) {
    return new Input({ source: new BlobSource(video.file || new Blob([video.bytes])), formats: ALL_FORMATS });
  }
  addTrack("video", video);
  if (audio) {
    addTrack("audio", audio);
    addText("master.m3u8", [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="main",NAME="Default",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
      `#EXT-X-STREAM-INF:BANDWIDTH=${video.bandwidth || 1},AUDIO="main"`,
      "video.m3u8",
    ].join("\n"));
  }
  const source = new CustomPathedSource(audio ? "master.m3u8" : "video.m3u8", ({ path }) => {
    const open = sources.get(path);
    if (!open) throw new Error("HLS 分片索引无效。");
    return open();
  });
  return new Input({ source, formats: HLS_FORMATS });
}

async function muxStagedHls(video, audio, requiresAudio, jobId, signal, progress) {
  const input = stagedHlsInput(video, audio);
  let temp;
  let output;
  let conversion;
  const cancel = () => {
    conversion?.cancel().catch(() => {});
    input.dispose();
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    const videoTrack = await input.getPrimaryVideoTrack();
    const audioTrack = await input.getPrimaryAudioTrack();
    if (!videoTrack) throw new Error("未识别到 HLS 视频轨。");
    if (requiresAudio && !audioTrack) throw new Error("HLS 声明了音轨，但未读取到音频。");
    // Some audio starts just before the first video frame. Keep the common
    // timeline, including negative timestamps, instead of trimming to zero.
    const start = await input.getFirstTimestamp([videoTrack, audioTrack].filter(Boolean));
    temp = await createTemporaryMediaTarget(jobId + "-mux");
    output = new Output({
      format: new Mp4OutputFormat(),
      target: new StreamTarget(temp.writable, { chunked: true, chunkSize: MEDIA_IO_CHUNK_SIZE }),
    });
    conversion = await Conversion.init({
      input, output, tracks: "primary", copy: { mode: "forced" }, trim: { start }, showWarnings: false,
    });
    if (!conversion.isValid || !conversion.utilizedTracks.some(track => track.type === "video")) {
      throw new Error("HLS 视频无法无损封装为 MP4。");
    }
    if (audioTrack && !conversion.utilizedTracks.some(track => track.type === "audio")) {
      throw new Error("HLS 音轨无法无损封装，已停止保存。");
    }
    conversion.onProgress = progress;
    signal.throwIfAborted();
    await conversion.execute();
    signal.throwIfAborted();
    const stored = await temp.handle.getFile();
    const file = stored.slice(0, stored.size, "video/mp4");
    const hasAudio = await checkPackagedTracks(file, Boolean(audioTrack));
    if (audioTrack && !hasAudio) throw new Error("合并后的 MP4 缺少有效音频，已停止保存。");
    signal.throwIfAborted();
    return { file, extension: "mp4", removeTempFile: temp.removeTempFile };
  } catch (error) {
    if (output && output.state !== "finalized") await output.cancel().catch(() => {});
    await temp?.writable.abort().catch(() => {});
    await temp?.removeTempFile();
    if (signal.aborted) throw new Error("后台任务已取消。");
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    input.dispose();
  }
}

async function fetchHlsVideo(url, progress, signal, prefetchedPlaylist, tabId, jobId, byteLimit = Infinity) {
  const playlist = await resolveHlsMediaPlaylist(url, 0, signal, tabId, prefetchedPlaylist);
  const videoShare = playlist.audio ? 60 : 80;
  const report = (start, weight) => (index, total) =>
    progress(start + Math.round(weight * (index + 1) / total));
  const video = await stageHlsTrack(playlist, report(0, videoShare), signal, tabId, jobId, byteLimit);
  let audio;
  try {
    if (playlist.audio) {
      try {
        audio = await stageHlsTrack(playlist.audio, report(videoShare, 80 - videoShare),
          signal, tabId, jobId + "-audio", byteLimit - sourceByteLength(video.file || video.bytes));
      } catch (error) {
        throw new Error("HLS 独立音轨读取失败：" + error.message);
      }
    }
    signal.throwIfAborted();
    return await muxStagedHls(video, audio, playlist.requiresAudio, jobId, signal,
      value => progress(80 + Math.round(20 * value)));
  } finally {
    await audio?.removeTempFile?.();
    await video.removeTempFile?.();
  }
}

function replaceExtension(filename, extension) {
  return filename.replace(/\.[a-zA-Z0-9]{2,5}$/i, "") + `.${extension}`;
}

async function convertWebpBytesToPng(bytes) {
  const sourceBlob = new Blob([bytes], { type: "image/webp" });
  const bitmap = await createImageBitmap(sourceBlob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法创建图片转换画布。");
    context.drawImage(bitmap, 0, 0);
    const pngBlob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("WebP 转 PNG 失败。"))),
        "image/png",
      );
    });
    return new Uint8Array(await pngBlob.arrayBuffer());
  } finally {
    bitmap.close();
  }
}

async function convertWebpUrlToObjectUrl(url) {
  const response = await fetchWithTimeout(
    url,
    { credentials: "include", cache: "force-cache" },
    30000,
  );
  if (!response.ok) throw new Error(`WebP 图片读取失败（${response.status}）`);
  const pngBytes = await convertWebpBytesToPng(
    new Uint8Array(await response.arrayBuffer()),
  );
  const objectUrl = URL.createObjectURL(
    new Blob([pngBytes], { type: "image/png" }),
  );
  setTimeout(() => URL.revokeObjectURL(objectUrl), 120000);
  return objectUrl;
}

async function runZipJob(message) {
  if (busy) {
    throw new Error("已有一个打包任务正在运行，请等待它完成。");
  }
  busy = true;
  activeJobId = message.jobId;
  activeAbortController = new AbortController();
  const files = [];
  let totalBytes = 0;
  let lastHlsError;

  try {
    for (let position = 0; position < message.images.length; position += 1) {
      const image = message.images[position];
      sendProgress(
        message.jobId,
        Math.round((position / message.images.length) * 78),
        `后台读取第 ${position + 1} / ${message.images.length} 项媒体…`,
      );
      try {
        const candidates = [...new Set([image.url, image.fallbackUrl].filter(Boolean))];
        let bytes;
        let extension = "";
        let shouldConvertWebp = false;
        for (const candidate of candidates) {
          try {
            if (
              isHlsUrl(candidate) ||
              (image.streamType === "hls" && candidate === image.url)
            ) {
              const hls = await readHlsCandidates(
                {
                  url: candidate, tabId: image.tabId || message.tabId,
                  byteLimit: 500 * 1024 * 1024 - totalBytes,
                }, message.jobId, activeAbortController.signal,
                percent => sendProgress(
                  message.jobId,
                  Math.round(((position + percent / 100) / message.images.length) * 78),
                  `正在合并第 ${position + 1} 个 HLS 视频… ${percent}%`,
                ),
              );
              try {
                if (totalBytes + hls.file.size > 500 * 1024 * 1024) {
                  throw new Error("所选媒体总大小超过 500 MB，请减少选择后重试。");
                }
                bytes = new Uint8Array(await hls.file.arrayBuffer());
                extension = hls.extension;
              } finally {
                await hls.removeTempFile();
              }
              break;
            }
            const response = await fetchWithTimeout(candidate, {
              credentials: "include",
              cache: "force-cache",
            }, 30000, activeAbortController.signal);
            if (!response.ok) continue;
            const contentType = response.headers.get("content-type") || "";
            const isSupportedMedia =
              !contentType ||
              contentType.startsWith("image/") ||
              contentType.startsWith("video/") ||
              contentType.startsWith("application/octet-stream");
            if (!isSupportedMedia) continue;
            bytes = new Uint8Array(await response.arrayBuffer());
            shouldConvertWebp =
              /^image\/webp(?:;|$)/i.test(contentType) ||
              /^data:image\/webp/i.test(candidate) ||
              /\.webp(?:$|[?#@])/i.test(candidate);
            break;
          } catch (error) {
            if (isHlsUrl(candidate) || image.streamType === "hls") {
              lastHlsError = error;
              throw error;
            }
            // Try the next available image size.
          }
        }
        if (!bytes) throw new Error("Image request failed");
        if (shouldConvertWebp && image.kind !== "video") {
          try {
            bytes = await convertWebpBytesToPng(bytes);
            extension = "png";
          } catch {
            // Keep the original WebP when the browser cannot decode it.
          }
        }
        totalBytes += bytes.length;
        if (totalBytes > 500 * 1024 * 1024) {
          throw new Error("所选媒体总大小超过 500 MB，请减少选择后重试。");
        }
        files.push({
          name: extension ? replaceExtension(image.name, extension) : image.name,
          bytes,
        });
      } catch (error) {
        if (activeAbortController.signal.aborted) throw new Error("后台任务已取消。");
        if (error?.message?.includes("500 MB")) throw error;
      }
    }

    if (!files.length) {
      if (lastHlsError) throw lastHlsError;
      throw new Error("媒体受到原网站保护，暂时无法打包。可尝试使用“逐项下载”。");
    }

    sendProgress(message.jobId, 86, "后台正在生成 ZIP…");
    const zipBlob = await buildZip(files, activeAbortController.signal);
    const objectUrl = URL.createObjectURL(zipBlob);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 120000);

    await chrome.runtime.sendMessage({
      type: "DINGGE_ZIP_READY",
      target: "background",
      jobId: message.jobId,
      objectUrl,
      archiveName: message.archiveName,
      successCount: files.length,
      failedCount: message.images.length - files.length,
      failureSummary: lastHlsError?.message,
    });
  } finally {
    busy = false;
    activeJobId = "";
    activeAbortController = null;
  }
}

async function fetchFirstMediaBlob(urls, label, signal) {
  let lastError;
  for (const url of [...new Set((urls || []).filter((value) => /^https?:\/\//i.test(value)))]) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) throw new Error("后台任务已取消。");
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 60000);
    try {
      const response = await fetch(url, {
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));
      const contentType = response.headers.get("content-type") || "";
      const range = response.headers.get("content-range")?.match(/^bytes 0-(\d+)\/(\d+)$/i);
      const partial = response.status === 206 && (!range || Number(range[1]) + 1 !== Number(range[2]));
      if (!response.ok || partial || /text\/|html|json|xml/i.test(contentType)) {
        await response.body?.cancel().catch(() => {});
        throw new Error(partial ? "CDN 只返回了部分媒体" : `CDN 返回了错误响应（HTTP ${response.status}）`);
      }
      const blob = await response.blob();
      const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
      const box = readIsoBmffFourCc(bytes, 4);
      const signature = String.fromCharCode(...bytes);
      const isMedia = /^(?:ftyp|styp|moov|moof|sidx|free|wide|mdat)$/.test(box) ||
        /^(?:FLV|fLaC|OggS|ID3)/.test(signature) ||
        (bytes[0] === 0xff && (bytes[1] & 0xf0) === 0xf0);
      if (!isMedia) {
        throw new Error("CDN 返回的数据没有有效的音视频文件头");
      }
      return blob;
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw new Error("后台任务已取消。");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }
  throw new Error(`${label}读取失败：${lastError?.message || "没有可用 CDN"}`);
}

async function readBilibiliTrackForDownload({ urls, label, jobId }) {
  const controller = new AbortController();
  if (jobId) bilibiliTrackReads.set(jobId, controller);
  try {
    const blob = await fetchFirstMediaBlob(urls, label, controller.signal);
    if (controller.signal.aborted) throw new Error("后台任务已取消。");
    const objectUrl = URL.createObjectURL(blob);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 120000);
    return { objectUrl };
  } finally {
    if (bilibiliTrackReads.get(jobId) === controller) bilibiliTrackReads.delete(jobId);
  }
}

const ISO_BMFF_PROTECTION_SYSTEMS = {
  edef8ba979d64acea3c827dcd51d21ed: "Widevine",
  "9a04f07998404286ab92e65be0885f95": "PlayReady",
  "94ce86fb07ff4f43adb893d2fa968ca2": "FairPlay",
  "1077efecc0b24d02ace33c1e52e2fb4b": "Common PSSH / ClearKey",
  f239e769efa348509c16a903c6932efb: "Adobe Primetime",
};

function readIsoBmffFourCc(bytes, offset) {
  if (offset < 0 || offset + 4 > bytes.length) return "";
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

function findIsoBmffBoxes(bytes, type) {
  const matches = [];
  for (let offset = 4; offset + 4 <= bytes.length; offset += 1) {
    if (readIsoBmffFourCc(bytes, offset) !== type) continue;
    const boxStart = offset - 4;
    const size = new DataView(bytes.buffer, bytes.byteOffset + boxStart, 4).getUint32(0);
    if (size !== 0 && size !== 1 && (size < 8 || boxStart + size > bytes.length)) continue;
    matches.push({ boxStart, typeOffset: offset, size });
  }
  return matches;
}

function inspectIsoBmffProtectionBytes(bytes) {
  const schemes = [];
  for (const box of findIsoBmffBoxes(bytes, "schm")) {
    const scheme = readIsoBmffFourCc(bytes, box.typeOffset + 8).toLowerCase();
    if (["cenc", "cens", "cbc1", "cbcs"].includes(scheme) && !schemes.includes(scheme)) {
      schemes.push(scheme);
    }
  }
  const systems = [];
  for (const box of findIsoBmffBoxes(bytes, "pssh")) {
    const start = box.typeOffset + 8;
    if (start + 16 > bytes.length) continue;
    const systemId = [...bytes.slice(start, start + 16)]
      .map((value) => value.toString(16).padStart(2, "0"))
      .join("");
    const label = ISO_BMFF_PROTECTION_SYSTEMS[systemId] || `PSSH ${systemId}`;
    if (!systems.includes(label)) systems.push(label);
  }
  const boxes = ["encv", "enca", "sinf", "tenc", "senc"].filter(
    (type) => findIsoBmffBoxes(bytes, type).length > 0,
  );
  return {
    encrypted: Boolean(schemes.length || systems.length || boxes.length),
    schemes,
    systems,
    boxes,
  };
}

async function inspectIsoBmffProtection(source) {
  const blob = source instanceof Blob ? source : new Blob([source]);
  const header = new Uint8Array(
    await blob.slice(0, Math.min(blob.size, 4 * 1024 * 1024)).arrayBuffer(),
  );
  return inspectIsoBmffProtectionBytes(header);
}

async function createTemporaryMediaTarget(jobId) {
  if (!navigator.storage?.getDirectory) {
    throw new Error("当前 Chrome 不支持磁盘流式视频合并，请升级浏览器后重试。");
  }
  const root = await navigator.storage.getDirectory();
  const safeJobId = String(jobId || "job").replace(/[^a-zA-Z0-9_-]/g, "");
  const tempName = `.stillframe-media-${safeJobId}-${Date.now()}.mp4.tmp`;
  const handle = await root.getFileHandle(tempName, { create: true });
  const writable = await handle.createWritable();
  const removeTempFile = async () => {
    try {
      await root.removeEntry(tempName);
    } catch {
      // The temporary media file may already have been removed.
    }
  };
  return { handle, writable, removeTempFile };
}

async function muxDashMedia(
  videoSource,
  audioSource,
  jobId,
  signal,
  onProgress = null,
) {
  const hasAudio = Boolean(audioSource && sourceByteLength(audioSource));
  if (sourceByteLength(videoSource) + (hasAudio ? sourceByteLength(audioSource) : 0) > 1024 * 1024 * 1024) {
    throw new Error("视频和音频总大小超过 1 GB，浏览器内存不足以安全合并。");
  }
  const videoBlob = videoSource instanceof Blob
    ? videoSource
    : new Blob([videoSource], { type: "video/mp4" });
  const audioBlob = hasAudio
    ? audioSource instanceof Blob
      ? audioSource
      : new Blob([audioSource], { type: "audio/mp4" })
    : null;
  const [videoProtection, audioProtection] = await Promise.all([
    inspectIsoBmffProtection(videoBlob),
    audioBlob
      ? inspectIsoBmffProtection(audioBlob)
      : Promise.resolve({ encrypted: false, schemes: [], systems: [], boxes: [] }),
  ]);
  const protectedTracks = [
    ["视频", videoProtection],
    ["音频", audioProtection],
  ].filter(([, protection]) => protection.encrypted);
  if (protectedTracks.length) {
    const details = protectedTracks
      .map(([label, protection]) =>
        `${label}：${[
          ...protection.schemes.map((scheme) => scheme.toUpperCase()),
          ...protection.systems,
          ...protection.boxes,
        ].join(" / ")}`,
      )
      .join("；");
    throw new Error(
      `检测到受保护的 DASH/MP4 轨道（${details}）。当前版本仅识别加密方式，不提取许可证或解密媒体。`,
    );
  }
  const videoInput = new Input({
    source: new BlobSource(videoBlob),
    formats: ALL_FORMATS,
  });
  const temporaryTarget = await createTemporaryMediaTarget(jobId);
  const target = new StreamTarget(temporaryTarget.writable, {
    chunked: true,
    chunkSize: MEDIA_IO_CHUNK_SIZE,
  });
  const output = new Output({
    format: new Mp4OutputFormat(),
    target,
  });
  let videoConversion;
  let audioConversion;
  try {
    videoConversion = await Conversion.init({
      input: videoInput,
      output,
      composable: true,
      video: { forceTranscode: false },
      audio: { discard: true },
      showWarnings: false,
    });
    audioConversion = hasAudio
      ? await Conversion.init({
          input: new Input({
            source: new BlobSource(audioBlob),
            formats: ALL_FORMATS,
          }),
          output,
          composable: true,
          video: { discard: true },
          audio: { forceTranscode: false },
          showWarnings: false,
        })
      : null;
    if (!videoConversion.utilizedTracks.length) {
      throw new Error("视频 m4s 中没有可封装的视频轨。");
    }
    if (audioConversion && !audioConversion.utilizedTracks.length) {
      throw new Error("音频 m4s 中没有可封装的音频轨。");
    }
    let videoProgress = 0;
    let audioProgress = hasAudio ? 0 : 1;
    const reportProgress = () => {
      const combinedProgress = hasAudio
        ? (videoProgress + audioProgress) / 2
        : videoProgress;
      if (typeof onProgress === "function") {
        onProgress(combinedProgress);
        return;
      }
      const percent = 52 + Math.round(combinedProgress * 42);
      chrome.runtime
        .sendMessage({
          type: "DINGGE_DASH_MUX_PROGRESS",
          target: "background",
          jobId,
          percent,
          text: `正在无损合并视频与音频… ${Math.round(
            combinedProgress * 100,
          )}%`,
        })
        .catch(() => {});
    };
    videoConversion.onProgress = (progress) => {
      videoProgress = progress;
      reportProgress();
    };
    if (audioConversion) {
      audioConversion.onProgress = (progress) => {
        audioProgress = progress;
        reportProgress();
      };
    }
    const cancelConversions = () => {
      videoConversion.cancel().catch(() => {});
      audioConversion?.cancel().catch(() => {});
    };
    signal?.addEventListener("abort", cancelConversions, { once: true });
    await output.start();
    try {
      await Promise.all(
        [videoConversion, audioConversion]
          .filter(Boolean)
          .map((conversion) => conversion.execute()),
      );
      await output.finalize();
    } finally {
      signal?.removeEventListener("abort", cancelConversions);
    }
    const storedFile = await temporaryTarget.handle.getFile();
    if (!storedFile.size) throw new Error("无损合并没有生成有效的 MP4 文件。");
    const file = storedFile.slice(0, storedFile.size, "video/mp4");
    return { file, removeTempFile: temporaryTarget.removeTempFile };
  } catch (error) {
    videoConversion?.cancel().catch(() => {});
    audioConversion?.cancel().catch(() => {});
    await output.cancel().catch(() => {});
    await temporaryTarget.removeTempFile();
    throw error;
  }
}

async function runDashMuxJob(message) {
  if (busy) throw new Error("已有一个后台媒体任务正在运行，请等待它完成。");
  busy = true;
  activeJobId = message.jobId;
  activeAbortController = new AbortController();
  let muxedMedia = null;
  try {
    chrome.runtime
      .sendMessage({
        type: "DINGGE_DASH_MUX_PROGRESS",
        target: "background",
        jobId: message.jobId,
        percent: 24,
        text: "正在读取高画质视频流…",
      })
      .catch(() => {});
    const videoBlob = await fetchFirstMediaBlob(
      message.videoUrls,
      "视频流",
      activeAbortController.signal,
    );
    chrome.runtime
      .sendMessage({
        type: "DINGGE_DASH_MUX_PROGRESS",
        target: "background",
        jobId: message.jobId,
        percent: 42,
        text: "视频流读取完成，正在读取音频流…",
      })
      .catch(() => {});
    const audioBlob = await fetchFirstMediaBlob(
      message.audioUrls,
      "音频流",
      activeAbortController.signal,
    );
    muxedMedia = await muxDashMedia(
      videoBlob,
      audioBlob,
      message.jobId,
      activeAbortController.signal,
    );
    const objectUrl = URL.createObjectURL(muxedMedia.file);
    let downloadStarted = false;
    try {
      const response = await chrome.runtime.sendMessage({
        type: "DINGGE_DASH_MUX_READY",
        target: "background",
        jobId: message.jobId,
        objectUrl,
        filename: message.filename,
      });
      if (!response?.downloaded) {
        throw new Error(response?.error || "Chrome 无法创建合并后的视频下载。");
      }
      downloadStarted = true;
    } finally {
      if (downloadStarted) {
        const completedMedia = muxedMedia;
        setTimeout(() => {
          URL.revokeObjectURL(objectUrl);
          completedMedia.removeTempFile().catch(() => {});
        }, BILIBILI_ARCHIVE_CLEANUP_DELAY);
        muxedMedia = null;
      } else {
        URL.revokeObjectURL(objectUrl);
      }
    }
  } finally {
    await muxedMedia?.removeTempFile();
    busy = false;
    activeJobId = "";
    activeAbortController = null;
  }
}

async function checkPackagedTracks(source, checkAudio) {
  const blob = source instanceof Blob ? source : new Blob([source]);
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  try {
    const hasData = async track => track && (await new EncodedPacketSink(track).getFirstPacket())?.data?.length > 0;
    if (!await hasData(await input.getPrimaryVideoTrack())) {
      throw new Error("未读取到有效视频帧");
    }
    if (checkAudio) {
      try {
        return Boolean(await hasData(await input.getPrimaryAudioTrack()));
      } catch {
        return false;
      }
    }
    return false;
  } finally {
    input.dispose();
  }
}

async function readBilibiliAttachment(attachment, signal) {
  if (attachment.error) throw new Error(attachment.error);
  if (attachment.text?.trim() && attachment.count > 0) {
    return { name: attachment.name, source: new TextEncoder().encode(attachment.text),
      detail: attachment.count + " 条台词" };
  }
  const url = String(attachment.url || "").replace(/^\/\//, "https://");
  if (!/^https?:\/\//i.test(url)) throw new Error("无可用地址");
  const response = await fetchWithTimeout(url, { credentials: "include", cache: "no-store" }, 30000, signal);
  if (!response.ok) throw new Error("HTTP " + response.status);
  const blob = await response.blob();
  if (!blob.size || blob.size > BILIBILI_SINGLE_PART_LIMIT) throw new Error("附件为空或超出大小限制");
  if (attachment.label === "封面") {
    const image = await createImageBitmap(blob).catch(() => null);
    if (!image) throw new Error("无法解码封面图片");
    const detail = image.width + "×" + image.height;
    image.close();
    const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    const ext = bytes[0] === 0x89 ? "png" : bytes[0] === 0x47 ? "gif" :
      bytes[0] === 0x52 ? "webp" : bytes[0] === 0xff ? "jpg" : "avif";
    return { name: replaceExtension(attachment.name, ext), source: blob, detail };
  }
  const xml = new DOMParser().parseFromString(await blob.text(), "application/xml");
  const count = [...xml.querySelectorAll("i > d[p]")].filter(node => node.textContent.trim()).length;
  if (xml.documentElement.localName !== "i" || xml.querySelector("parsererror") || !count) {
    throw new Error("未返回有效 XML 弹幕");
  }
  return { name: attachment.name, source: blob, detail: count + " 条弹幕" };
}

async function runBilibiliPartsZipJob(message) {
  if (busy) throw new Error("已有一个后台媒体任务正在运行，请等待它完成。");
  busy = true;
  activeJobId = message.jobId;
  activeAbortController = new AbortController();
  let zipWriter = null;
  let successCount = 0;
  let archiveCount = 0;
  const failures = Array.isArray(message.resolutionFailures)
    ? message.resolutionFailures.map(String)
    : [];
  const items = (Array.isArray(message.items) ? message.items : []).slice(0, 50);
  const selectedCount = Math.max(items.length, Number(message.selectedCount) || 0);
  const report = [];
  const missing = [];
  const pendingAttachments = [];

  const archiveFilename = (index, isOnlyArchive = false) => {
    const original = String(message.archiveName || "STILLFRAME-001.zip");
    if (isOnlyArchive) return original;
    return `${original.replace(/\.zip$/i, "")}-part-${String(index).padStart(2, "0")}.zip`;
  };

  const downloadArchive = async (isFinal = false) => {
    if (!zipWriter?.entryCount) return;
    const completedWriter = zipWriter;
    zipWriter = null;
    archiveCount += 1;
    let completedArchive;
    try {
      completedArchive = await completedWriter.finalize();
    } catch (error) {
      await completedWriter.discard();
      throw error;
    }
    const objectUrl = URL.createObjectURL(completedArchive.file);
    const filename = archiveFilename(archiveCount, isFinal && archiveCount === 1);
    let downloadStarted = false;
    try {
      const response = await chrome.runtime.sendMessage({
        type: "DINGGE_BILIBILI_PARTS_ZIP_READY",
        target: "background",
        jobId: message.jobId,
        objectUrl,
        archiveName: filename,
        archiveIndex: archiveCount,
        isFinal,
        successCount,
        failedCount: selectedCount - successCount,
        failureSummary: failures.slice(0, 3).join("；"),
        missingCount: missing.length,
        missingLabels: [...new Set(missing)].join("、"),
      });
      if (!response?.downloaded) {
        throw new Error(response?.error || `Chrome 无法创建第 ${archiveCount} 个分P ZIP 下载。`);
      }
      downloadStarted = true;
    } finally {
      if (downloadStarted) {
        setTimeout(() => {
          URL.revokeObjectURL(objectUrl);
          completedArchive.removeTempFile().catch(() => {});
        }, BILIBILI_ARCHIVE_CLEANUP_DELAY);
      } else {
        URL.revokeObjectURL(objectUrl);
        await completedArchive.removeTempFile();
      }
    }
    if (!isFinal) {
      zipWriter = await createDiskZipWriter(message.jobId, archiveCount + 1);
    }
  };

  try {
    zipWriter = await createDiskZipWriter(message.jobId, 1);
    for (const [index, item] of items.entries()) {
      if (activeAbortController.signal.aborted) {
        throw new Error("后台任务已取消。");
      }
      const startPercent = 36 + Math.round((index / items.length) * 50);
      chrome.runtime
        .sendMessage({
          type: "DINGGE_BILIBILI_PARTS_ZIP_PROGRESS",
          target: "background",
          jobId: message.jobId,
          percent: startPercent,
          text: `正在处理分P ${index + 1}/${items.length}：${item.title || item.name}`,
        })
        .catch(() => {});
      let temporaryMedia = null;
      let writing = false;
      try {
        let source;
        let videoBlob;
        if (item.videoUrls?.length) {
          videoBlob = await fetchFirstMediaBlob(
            item.videoUrls,
            `分P ${index + 1} 视频流`,
            activeAbortController.signal,
          ).catch(error => {
            if (!item.hlsUrls?.length || activeAbortController.signal.aborted) throw error;
            return null;
          });
        }
        if (videoBlob) {
          if (item.needsMux) {
            const audioBlob = item.audioUrls?.length
              ? await fetchFirstMediaBlob(
                  item.audioUrls,
                  `分P ${index + 1} 音频流`,
                  activeAbortController.signal,
                ).catch(error => {
                  if (activeAbortController.signal.aborted) throw error;
                  // Keep the video and report the missing track after inspecting the final MP4.
                  return null;
                })
              : null;
            temporaryMedia = await muxDashMedia(
              videoBlob,
              audioBlob,
              message.jobId,
              activeAbortController.signal,
              (progress) => {
                chrome.runtime
                  .sendMessage({
                    type: "DINGGE_BILIBILI_PARTS_ZIP_PROGRESS",
                    target: "background",
                    jobId: message.jobId,
                    percent:
                      startPercent +
                      Math.round((50 / items.length) * progress),
                    text: `正在无损合并分P ${index + 1}/${items.length}… ${Math.round(progress * 100)}%`,
                  })
                  .catch(() => {});
              },
            );
            source = temporaryMedia.file;
          } else {
            source = videoBlob;
          }
        } else if (item.hlsUrls?.length) {
          temporaryMedia = await readHlsCandidates(
            { ...item, urls: item.hlsUrls }, message.jobId, activeAbortController.signal,
            percent => chrome.runtime.sendMessage({
              type: "DINGGE_BILIBILI_PARTS_ZIP_PROGRESS", target: "background", jobId: message.jobId,
              percent: startPercent + Math.round(50 * percent / 100 / items.length),
              text: "正在合并 HLS 视频 " + (index + 1) + "… " + percent + "%",
            }).catch(() => {}),
          );
          source = temporaryMedia.file || temporaryMedia.bytes;
        }
        const sourceSize = source ? sourceByteLength(source) : 0;
        if (!sourceSize) throw new Error("该分P没有返回可打包的视频数据。");
        if (sourceSize > BILIBILI_SINGLE_PART_LIMIT) {
          throw new Error("单个分P超过 700 MB，浏览器内存不足以安全生成 ZIP。");
        }
        const outputName = replaceExtension(item.name, temporaryMedia?.extension || "mp4");
        const hasAudio = await checkPackagedTracks(source, item.checkAudio);
        writing = true;
        if (
          zipWriter.entryCount &&
          zipWriter.projectedSize(outputName, sourceSize) > BILIBILI_ZIP_CHUNK_LIMIT
        ) {
          chrome.runtime
            .sendMessage({
              type: "DINGGE_BILIBILI_PARTS_ZIP_PROGRESS",
              target: "background",
              jobId: message.jobId,
              percent: startPercent,
              text: `当前 ZIP 已达到安全容量，正在下载第 ${archiveCount + 1} 包…`,
            })
            .catch(() => {});
          await downloadArchive(false);
        }
        if (zipWriter.projectedSize(outputName, sourceSize) > BILIBILI_ZIP_CHUNK_LIMIT) {
          throw new Error("单个分P无法放入 4 GB ZIP。");
        }
        await zipWriter.add(outputName, source, activeAbortController.signal);
        successCount += 1;
        report.push("已写入视频 " + outputName + "（" + sourceSize + " 字节）");
        if (item.checkAudio) {
          report.push(hasAudio ? "已验证音频轨及音频数据" : "未获取音频或无法验证音频数据");
          if (!hasAudio) missing.push("音频");
        }
        pendingAttachments.push({ outputName, attachments: item.attachments || [] });
      } catch (error) {
        if (writing || activeAbortController.signal.aborted) throw error;
        failures.push(
          `${item.title || item.name || `分P ${index + 1}`}：${error?.message || "读取或合并失败"}`,
        );
      } finally {
        await temporaryMedia?.removeTempFile();
      }
    }

    if (!successCount) {
      throw new Error(
        `所选分P均无法读取或合并。${failures.length ? ` ${failures.slice(0, 3).join("；")}` : ""}`,
      );
    }
    const writeExtra = async (name, source) => {
      if (zipWriter.projectedSize(name, sourceByteLength(source)) > BILIBILI_ZIP_CHUNK_LIMIT) {
        await downloadArchive(false);
      }
      await zipWriter.add(name, source, activeAbortController.signal);
    };
    for (const { outputName, attachments } of pendingAttachments) {
      if (attachments.length) report.push("", outputName + " 的附件");
      for (const attachment of attachments) {
        let file;
        try {
          file = await readBilibiliAttachment(attachment, activeAbortController.signal);
        } catch (error) {
          if (activeAbortController.signal.aborted) throw error;
          missing.push(attachment.label);
          report.push("未获取 " + attachment.label + " · " + (error?.message || "读取失败"));
          continue;
        }
        await writeExtra(file.name, file.source);
        report.push("已写入 " + file.name + "（" + file.detail + "）");
      }
    }
    if (failures.length) report.push("", "未打包视频", ...failures);
    if (items.some(item => item.checkAudio || item.attachments?.length) || failures.length) {
      await writeExtra("获取结果.txt", new TextEncoder().encode("\uFEFF" + report.join("\r\n")));
    }
    chrome.runtime
      .sendMessage({
        type: "DINGGE_BILIBILI_PARTS_ZIP_PROGRESS",
        target: "background",
        jobId: message.jobId,
        percent: 92,
        text: "正在生成分P视频 ZIP…",
      })
      .catch(() => {});
    await downloadArchive(true);
  } finally {
    await zipWriter?.discard();
    busy = false;
    activeJobId = "";
    activeAbortController = null;
  }
}

async function readHlsCandidates(item, jobId, signal, onProgress) {
  let hls;
  let candidateError;
  const candidates = [...new Set([...(item.urls || []), item.url].filter(Boolean))];
  for (const candidate of candidates) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const refreshedPlaylist =
          attempt > 0
            ? await fetchHlsPlaylistViaTab(
                Number(item.tabId || 0),
                candidate,
                signal,
              )
            : null;
        hls = await fetchHlsVideo(
          candidate,
          onProgress,
          signal,
          refreshedPlaylist ||
            (attempt === 0 && item.prefetchedPlaylist?.sourceUrl === candidate
              ? item.prefetchedPlaylist
              : null),
          Number(item.tabId || 0),
          jobId,
          item.byteLimit,
        );
        break;
      } catch (error) {
        candidateError = error;
        if (signal.aborted) throw error;
        const retryable = /HLS 分片 \d+ 读取失败（(?:404|412)）/.test(
          String(error?.message || ""),
        );
        if ((!retryable && !/HLS 分片 \d+ 读取失败（(?:401|403)）/.test(error?.message)) || attempt >= 2) break;
        chrome.runtime.sendMessage({
          type: "DINGGE_HLS_PROGRESS",
          target: "background",
          jobId,
          percent: Math.max(3, attempt * 2 + 3),
          text: `分片地址已失效，正在刷新播放列表并重试 ${attempt + 1}/2…`,
        }).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
      }
    }
    if (hls) break;
  }
  if (!hls) throw candidateError || new Error("HLS 播放列表均无法读取。");
  return hls;
}

async function runHlsDownloadJob(message) {
  if (busy) throw new Error("已有一个后台媒体任务正在运行，请等待它完成。");
  busy = true;
  activeJobId = message.jobId;
  activeAbortController = new AbortController();
  let successCount = 0;
  let lastError;
  try {
    for (let position = 0; position < message.items.length; position += 1) {
      const item = message.items[position];
      try {
        const hls = await readHlsCandidates(item, message.jobId, activeAbortController.signal,
          percent => {
            chrome.runtime
              .sendMessage({
                type: "DINGGE_HLS_PROGRESS",
                target: "background",
                jobId: message.jobId,
                percent: Math.round(
                  ((position + percent / 100) / message.items.length) * 95,
                ),
                text: `正在合并第 ${position + 1}/${message.items.length} 个视频… ${percent}%`,
              })
              .catch(() => {});
          },
        );
        const blob = hls.file || new Blob([hls.bytes], {
          type: hls.extension === "mp4" ? "video/mp4" : "video/mp2t",
        });
        const objectUrl = URL.createObjectURL(blob);
        let downloadStarted = false;
        try {
          const downloadResponse = await chrome.runtime.sendMessage({
            type: "DINGGE_HLS_MEDIA_READY",
            target: "background",
            jobId: message.jobId,
            objectUrl,
            filename: replaceExtension(item.name, hls.extension),
          });
          if (!downloadResponse?.downloaded) {
            throw new Error(
              downloadResponse?.error || "Chrome 无法创建合并后的视频下载。",
            );
          }
          downloadStarted = true;
        } finally {
          if (hls.removeTempFile && downloadStarted) {
            setTimeout(() => {
              URL.revokeObjectURL(objectUrl);
              hls.removeTempFile().catch(() => {});
            }, BILIBILI_ARCHIVE_CLEANUP_DELAY);
          } else if (downloadStarted) {
            setTimeout(() => URL.revokeObjectURL(objectUrl), 120000);
          } else {
            URL.revokeObjectURL(objectUrl);
            await hls.removeTempFile?.();
          }
        }
        successCount += 1;
      } catch (error) {
        if (activeAbortController.signal.aborted) throw new Error("后台任务已取消。");
        lastError = error;
        // Continue with the remaining HLS videos.
      }
    }
    if (!successCount) {
      throw lastError || new Error("没有可下载的 HLS 视频。");
    }
    await chrome.runtime.sendMessage({
      type: "DINGGE_HLS_COMPLETE",
      target: "background",
      jobId: message.jobId,
      successCount,
      failedCount: message.items.length - successCount,
      failureSummary: lastError?.message,
    });
  } finally {
    busy = false;
    activeJobId = "";
    activeAbortController = null;
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== "offscreen") return;
  if (message.type === "DINGGE_CONVERT_WEBP_TO_PNG") {
    convertWebpUrlToObjectUrl(String(message.url || ""))
      .then((objectUrl) => sendResponse({ converted: true, objectUrl }))
      .catch((error) =>
        sendResponse({
          converted: false,
          error: error?.message || "WebP 转 PNG 失败。",
        }),
      );
    return true;
  }
  if (message.type === "DINGGE_CANCEL_OFFSCREEN_JOB") {
    const trackRead = bilibiliTrackReads.get(message.jobId);
    if (trackRead) {
      trackRead.abort();
      sendResponse({ canceled: true });
      return;
    }
    if (busy && (!message.jobId || message.jobId === activeJobId)) {
      activeAbortController?.abort();
      sendResponse({ canceled: true });
    } else {
      sendResponse({ canceled: false });
    }
    return;
  }
  if (message.type === "DINGGE_READ_BILIBILI_TRACK") {
    readBilibiliTrackForDownload(message)
      .then(sendResponse)
      .catch((error) => sendResponse({ error: error?.message || "B站媒体读取失败。" }));
    return true;
  }
  if (
    ![
      "DINGGE_RUN_ZIP",
      "DINGGE_RUN_HLS_DOWNLOAD",
      "DINGGE_RUN_DASH_MUX",
      "DINGGE_RUN_BILIBILI_PARTS_ZIP",
    ].includes(message.type)
  ) return;
  if (busy) {
    sendResponse({
      accepted: false,
      error: "已有一个打包任务正在运行，请等待它完成。",
    });
    return;
  }
  sendResponse({ accepted: true });
  const task =
    message.type === "DINGGE_RUN_ZIP"
      ? runZipJob(message)
      : message.type === "DINGGE_RUN_DASH_MUX"
        ? runDashMuxJob(message)
        : message.type === "DINGGE_RUN_BILIBILI_PARTS_ZIP"
          ? runBilibiliPartsZipJob(message)
        : runHlsDownloadJob(message);
  task.catch((error) => {
    const failure = {
      type:
        message.type === "DINGGE_RUN_ZIP"
          ? "DINGGE_ZIP_FAILED"
          : message.type === "DINGGE_RUN_DASH_MUX"
            ? "DINGGE_DASH_MUX_FAILED"
            : message.type === "DINGGE_RUN_BILIBILI_PARTS_ZIP"
              ? "DINGGE_BILIBILI_PARTS_ZIP_FAILED"
          : "DINGGE_HLS_FAILED",
      target: "background",
      jobId: message.jobId,
      error: error?.message || "后台打包失败。",
    };
    chrome.runtime.sendMessage(failure).catch(() => {});
    chrome.runtime
      .sendMessage({
        ...failure,
        type:
          message.type === "DINGGE_RUN_ZIP"
            ? "DINGGE_ZIP_ERROR"
            : message.type === "DINGGE_RUN_DASH_MUX"
              ? "DINGGE_DASH_MUX_ERROR"
              : message.type === "DINGGE_RUN_BILIBILI_PARTS_ZIP"
                ? "DINGGE_BILIBILI_PARTS_ZIP_ERROR"
            : "DINGGE_HLS_DOWNLOAD_ERROR",
        target: "popup",
      })
      .catch(() => {});
  });
});
