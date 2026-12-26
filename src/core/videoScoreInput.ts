// 评审输入装配：沿用 dev smallJudge 的媒体顺序及三模型直连格式。
// 参考素材原序 → 生成视频 → 题面文本；豆包音频下载内联 base64。
//
// 源：batch-runner/src/jobs/judging/videoScoreInput.ts 逐字照抄；其依赖
// batch-runner/src/vendor/audioInput.ts（探测/构造音频 wire 件）一并照抄并入本文件——
// 开源核心不允许第二份 wire shape，音频装配与媒体装配必须同文件同源。

/** 评分题输入可见的参考素材角色（case_material.role；"unused" 与未知角色不进模型输入）。 */
export const MEDIA_TYPE_BY_ROLE: Record<string, "image" | "video" | "audio"> = {
  reference_image: "image",
  reference_video: "video",
  reference_audio: "audio",
};

export type VideoScoreReference = { role: string; url: string };

/** 分模型视频件契约：Gemini file / 方舟 video_url.fps / 千问视频项 fps；三者均采样 5 fps。 */
function videoPartFor(model: string, url: string): Record<string, unknown> {
  if (model === "gemini-3.8-flash") {
    let name = "video.mp4";
    try { name = new URL(url).pathname.split("/").at(-1) || name; } catch { /* 保底文件名 */ }
    return { type: "file", file: { file_url: url, filename: name }, extra_content: { google: { fps: 5 } } };
  }
  if (ARK_ENDPOINT_MODEL.test(model)) return { type: "video_url", video_url: { url, fps: 5 } };
  if (model === "qwen3.8-omni-flash") return { type: "video_url", video_url: { url }, fps: 5 };
  return { type: "video_url", video_url: { url } };
}

/** 参考素材按原序装配，最后附上该 case 的生成视频（videoUrl 为空 = 纯参考装配，不附视频——编辑筛选只看任务与素材）。 */
export async function buildJudgeMediaParts(model: string, references: readonly VideoScoreReference[], videoUrl: string | undefined, signal?: AbortSignal): Promise<Record<string, unknown>[]> {
  const parts: Record<string, unknown>[] = [];
  for (const reference of references) {
    const mediaType = MEDIA_TYPE_BY_ROLE[reference.role];
    if (mediaType === "video") parts.push(videoPartFor(model, reference.url));
    else if (mediaType === "image") parts.push({ type: "image_url", image_url: { url: reference.url } });
    else if (mediaType === "audio" && model === "gemini-3.8-flash") {
      let filename = "audio.mp3";
      try { filename = new URL(reference.url).pathname.split("/").at(-1) || filename; } catch { /* 保底文件名 */ }
      parts.push({ type: "file", file: { file_url: reference.url, filename } });
    } else if (mediaType === "audio" && ARK_ENDPOINT_MODEL.test(model)) {
      const part = (await buildAudioPart(model, reference.url, signal)) as { input_audio: { format: string } };
      const response = await fetch(reference.url, { signal: signal ?? null });
      if (!response.ok) throw new Error(`参考音频下载失败 HTTP ${response.status}`);
      parts.push({ type: "input_audio", input_audio: { data: Buffer.from(await response.arrayBuffer()).toString("base64"), format: part.input_audio.format } });
    } else if (mediaType === "audio") parts.push(await buildAudioPart(model, reference.url, signal));
  }
  if (videoUrl) parts.push(videoPartFor(model, videoUrl));
  return parts;
}

// ---- 参考音频装配（源：batch-runner/src/vendor/audioInput.ts 逐字照抄并入） ----

const AUDIO_FORMATS = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg"]);
const GEMINI_MODEL = "gemini-3.8-flash";
const QWEN_MODEL = "qwen3.8-omni-flash";
/** 方舟接入点（ep-YYYYMMDDHHMMSS-xxxxx）按形状识别；不硬编码具体接入点号。 */
const ARK_ENDPOINT_MODEL = /^ep-\d{14}-[a-z0-9]{5}$/;
const WAND_MODEL = "wand-vega-vl-1.0-flash";

/** 按内容魔数认音频容器；认不出返回 null。资产平台 URL 普遍无扩展名、Content-Type 又是 octet-stream，只能看字节。 */
export function detectAudioFormat(bytes: Uint8Array): string | null {
  const ascii = (start: number, length: number): string =>
    String.fromCharCode(...bytes.subarray(start, start + length));
  if (bytes.length >= 3 && ascii(0, 3) === "ID3") return "mp3";
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) {
    return (bytes[1]! & 0x06) === 0x00 ? "aac" : "mp3"; // ADTS 的 layer 位为 00，MPEG 音频帧不是
  }
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE") return "wav";
  if (bytes.length >= 4 && ascii(0, 4) === "fLaC") return "flac";
  if (bytes.length >= 4 && ascii(0, 4) === "OggS") return "ogg";
  if (bytes.length >= 8 && ascii(4, 4) === "ftyp") return "m4a";
  return null;
}

/** 扩展名认不出时只取前 16 字节探测真实格式，不下载整文件；探测请求失败按可重试错误抛，不冒充格式不支持。 */
async function probeAudioFormat(url: string, signal?: AbortSignal): Promise<string | null> {
  const response = await fetch(url, { headers: { Range: "bytes=0-15" }, signal: signal ?? null });
  if (!response.ok && response.status !== 206) {
    throw new Error(`参考音频格式探测失败 HTTP ${response.status}`);
  }
  return detectAudioFormat(new Uint8Array(await response.arrayBuffer()));
}

async function audioFormatForUrl(url: string, signal?: AbortSignal): Promise<string> {
  const parsed = new URL(url);
  const extension = parsed.pathname.split(".").at(-1)?.toLowerCase();
  if (extension && AUDIO_FORMATS.has(extension)) return extension;
  const probed = await probeAudioFormat(url, signal);
  if (probed === null) throw new Error("Unsupported reference audio format");
  return probed;
}

/** Build the provider-specific URL-only audio request part; no local download. */
export async function buildAudioPart(model: string, url: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  if (model !== GEMINI_MODEL && model !== QWEN_MODEL && !ARK_ENDPOINT_MODEL.test(model) && model !== WAND_MODEL) {
    throw new Error(`No reference audio contract for judge model ${model}`);
  }

  const format = await audioFormatForUrl(url, signal);
  if (model === GEMINI_MODEL) return { type: "audio_url", audio_url: { url } };
  // ep/qwen/wand 同契约：input_audio.data(URL)（7f765f9 实测 URL 直传可消费且更快；wand 规格 5.3 input_audio 二选一同形）
  return { type: "input_audio", input_audio: { data: url, format } };
}
