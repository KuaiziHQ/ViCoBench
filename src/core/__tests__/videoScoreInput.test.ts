// 媒体装配（C.8）：参考素材按原序，最后附该 case 的生成视频；各模型 wire shape 与生产一致。
//
// 源：batch-runner/src/jobs/judging/__tests__/videoScoreInput.test.ts 搬运，只改 import 新路径。
// 生产规则锁点（batch-runner/src/jobs/judging/videoScoreInput.ts:27-45 buildJudgeMediaParts）：
// - 素材原序（循环 push），生成视频在最后（:44）；
// - Ark 视频件 = video_url + fps 5、图片件 = image_url、音频内联 base64（:40-44）；
// - Qwen 视频/音频 = video_url + input_audio.data(URL)（:34,45）；Gemini = file 件 + fps 5（:29-30,36-37）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildJudgeMediaParts } from "../videoScoreInput.ts";

const image = "https://media.test/reference.png";
const video = "https://media.test/reference.mp4";
const audio = "https://media.test/voice.mp3";
const generated = "https://media.test/generated.mp4";
const refs = [
  { role: "reference_image", url: image },
  { role: "reference_video", url: video },
  { role: "reference_audio", url: audio },
  { role: "unused", url: "https://media.test/unused.png" },
];

afterEach(() => vi.unstubAllGlobals());

describe("direct judge media contract", () => {
  it("embeds fetched audio bytes for Ark after ordered reference image and video", async () => {
    const fetchMock = vi.fn(async (_url: string) => new Response(Buffer.from("mp3-bytes"), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const parts = await buildJudgeMediaParts("ep-20260101000000-abcde", refs, generated);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(audio);
    expect(parts).toEqual([
      { type: "image_url", image_url: { url: image } },
      { type: "video_url", video_url: { url: video, fps: 5 } },
      { type: "input_audio", input_audio: { data: Buffer.from("mp3-bytes").toString("base64"), format: "mp3" } },
      { type: "video_url", video_url: { url: generated, fps: 5 } },
    ]);
  });

  it("passes Qwen audio URL in input_audio and Gemini audio as a file", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const qwen = await buildJudgeMediaParts("qwen3.8-omni-flash", refs, generated);
    const gemini = await buildJudgeMediaParts("gemini-3.8-flash", refs, generated);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(qwen).toEqual([
      { type: "image_url", image_url: { url: image } },
      { type: "video_url", video_url: { url: video }, fps: 5 },
      { type: "input_audio", input_audio: { data: audio, format: "mp3" } },
      { type: "video_url", video_url: { url: generated }, fps: 5 },
    ]);
    expect(gemini).toEqual([
      { type: "image_url", image_url: { url: image } },
      { type: "file", file: { file_url: video, filename: "reference.mp4" }, extra_content: { google: { fps: 5 } } },
      { type: "file", file: { file_url: audio, filename: "voice.mp3" } },
      { type: "file", file: { file_url: generated, filename: "generated.mp4" }, extra_content: { google: { fps: 5 } } },
    ]);
  });
});
