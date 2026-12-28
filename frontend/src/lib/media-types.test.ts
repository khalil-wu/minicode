import { describe, expect, it } from "vitest";
import {
  isImagePath,
  isPdfPath,
  isPreviewableMediaPath,
  isTextMediaType,
  mediaTypeForPath,
} from "./media-types";
import { normalizeSlashCommands } from "./catalog-normalizers";

describe("workspace media classification", () => {
  it.each(["png", "pdf", "json", "yaml"])("keeps an extensionless filename %s outside media preview", (filename) => {
    expect(mediaTypeForPath(`C:\\workspace\\${filename}`)).toBe("application/octet-stream");
    expect(isPreviewableMediaPath(filename)).toBe(false);
  });
  it("classifies Windows, query-string, and encoded image paths consistently", () => {
    expect(isImagePath("C:\\workspace\\assets\\PHOTO.PNG")).toBe(true);
    expect(isImagePath("assets%2Fphoto.png?download=1")).toBe(true);
    expect(mediaTypeForPath("assets%2Fphoto.png?download=1")).toBe("image/png");
    expect(isPreviewableMediaPath("assets/photo.webp#preview")).toBe(true);
  });

  it("keeps PDFs in the same previewable-media boundary", () => {
    expect(isPdfPath("docs/report.PDF")).toBe(true);
    expect(isPreviewableMediaPath("docs/report.PDF?inline=1")).toBe(true);
  });

  it("preserves # and percent characters in literal workspace filenames", () => {
    expect(isImagePath("assets/plot#1.png")).toBe(true);
    expect(isPdfPath("C:\\workspace\\report#final.pdf")).toBe(true);
    expect(isImagePath("assets/plot%23version#2.webp")).toBe(true);
    expect(mediaTypeForPath("https://example.test/image.png#report.pdf")).toBe("image/png");
  });

  it("classifies local audio MIME without widening the image/PDF preview helpers", () => {
    expect(mediaTypeForPath("/workspace/sample.WAV")).toBe("audio/wave");
    expect(mediaTypeForPath("C:\\workspace\\sample#take2.mp3")).toBe("audio/mpeg");
    expect(mediaTypeForPath("/workspace/audio%20take.m4a")).toBe("audio/mp4");
    expect(isImagePath("/workspace/sample.wav")).toBe(false);
    expect(isPreviewableMediaPath("/workspace/sample.wav")).toBe(false);
  });

  it("W6FE2-18: excludes image/svg+xml from isTextMediaType, preserves extensions under # dirs, and strips leading slash in slash commands", () => {
    expect(isTextMediaType("image/svg+xml")).toBe(false);
    expect(isTextMediaType("image/svg+xml", "diagram.svg")).toBe(false);
    expect(isTextMediaType("application/xml")).toBe(true);
    expect(mediaTypeForPath("dir#1/styles.css")).toBe("text/css");
    expect(mediaTypeForPath("dir#1/app.py")).toBe("application/octet-stream");
    const commands = normalizeSlashCommands([{ command: "/deploy", description: "Deploy app" }]);
    expect(commands).toHaveLength(1);
    expect(commands[0].command).toBe("deploy");
    expect(commands[0].label).toBe("/deploy");
  });
});
