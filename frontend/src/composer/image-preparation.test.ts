/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_IMAGE_SOURCE_BYTES,
  MAX_NATIVE_IMAGE_BYTES,
  prepareNativeImageFile,
} from "./image-preparation";

describe("prepareNativeImageFile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps a small image unchanged when native decoding is unavailable", async () => {
    vi.stubGlobal("createImageBitmap", undefined);
    const file = new File(["small"], "small.png", { type: "image/png" });

    await expect(prepareNativeImageFile(file)).resolves.toBe(file);
  });

  it("resizes an oversized image into the provider envelope", async () => {
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 4000, height: 3000, close })));
    const drawImage = vi.fn();
    const clearRect = vi.fn();
    const canvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage, clearRect })),
      toBlob: (callback: BlobCallback, type?: string) => callback(new Blob(["compressed"], { type })),
    } as unknown as HTMLCanvasElement;
    vi.spyOn(document, "createElement").mockReturnValue(canvas);
    const file = new File([new Uint8Array(MAX_NATIVE_IMAGE_BYTES + 1)], "large.png", { type: "image/png" });

    const prepared = await prepareNativeImageFile(file);

    expect(prepared.size).toBeLessThanOrEqual(MAX_NATIVE_IMAGE_BYTES);
    expect(prepared.type).toBe("image/png");
    expect(canvas.width).toBe(2000);
    expect(canvas.height).toBe(1500);
    expect(drawImage).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("rejects source images above Claude Code's 20 MiB processing ceiling", async () => {
    const file = new File([new Uint8Array(MAX_IMAGE_SOURCE_BYTES + 1)], "huge.png", { type: "image/png" });

    await expect(prepareNativeImageFile(file)).rejects.toThrow("超过 20 MB");
  });

  it("closes the native bitmap when compression cannot acquire a canvas", async () => {
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 4000, height: 3000, close })));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    await expect(prepareNativeImageFile(new File(["small"], "wide.png", { type: "image/png" }))).rejects.toThrow("无法创建图片压缩画布");
    expect(close).toHaveBeenCalledOnce();
  });

  it("closes the native bitmap when an already fitting image is retained", async () => {
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 1200, height: 800, close })));
    const file = new File(["small"], "small.png", { type: "image/png" });
    await expect(prepareNativeImageFile(file)).resolves.toBe(file);
    expect(close).toHaveBeenCalledOnce();
  });

  it("W7FE1-07: always transcodes small AVIF images to PNG", async () => {
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 640, height: 480, close })));
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ clearRect: vi.fn(), drawImage } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => cb(new Blob(["png-bytes"], { type: "image/png" })));
    const avif = new File(["tiny-avif"], "photo.avif", { type: "image/avif" });
    const result = await prepareNativeImageFile(avif);
    expect(result).not.toBe(avif);
    expect(result.type).toBe("image/png");
    expect(result.name).toBe("photo.png");
    expect(drawImage).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});
