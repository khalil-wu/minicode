/* @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { mcpSourceAudioBlob } from "./mcp-source-audio";

// Real mono PCM produced with Python's wave writer, rather than mocked detection.
const wave = "UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YRAAAAAAAOgDGPz0AQz++gAG/wAA";

describe("native MCP audio admission", () => {
  it("detects genuine WAV bytes and normalizes supported aliases", async () => {
    for (const mime of ["audio/wav", "audio/wave", "audio/vnd.wave", "audio/x-wav", "AUDIO/WAV; codecs=pcm"]) {
      const blob = await mcpSourceAudioBlob(wave, mime);
      expect(blob.type).toBe("audio/wav");
      expect(blob.size).toBe(60);
    }
    expect((await mcpSourceAudioBlob(wave.replaceAll("+", "%2B"), "audio/wav")).size).toBe(60);
  });

  it("rejects mismatched bytes, unsupported MIME, and invalid base64", async () => {
    await expect(mcpSourceAudioBlob(wave, "audio/mpeg")).rejects.toThrow("Media data does not match its declared type");
    await expect(mcpSourceAudioBlob(wave, "video/mp4")).rejects.toThrow("Unsupported media type");
    await expect(mcpSourceAudioBlob(wave, "audio/wav; charset=utf-8")).rejects.toThrow("Unsupported media type");
    await expect(mcpSourceAudioBlob("invalid base64!", "audio/wav")).rejects.toBeTruthy();
    await expect(mcpSourceAudioBlob(btoa("Actual text, not an audio file"), "audio/wav")).rejects.toThrow("Media data does not match its declared type");
  });

  it("W7FE2-08: tolerates stray percent characters without throwing URIError", async () => {
    await expect(mcpSourceAudioBlob("%ZZnot-valid-base64", "audio/wav")).rejects.not.toThrow(URIError);
    expect((await mcpSourceAudioBlob(wave.replaceAll("+", "%2B"), "audio/wav")).size).toBe(60);
  });
});
