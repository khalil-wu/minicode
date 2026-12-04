"use strict";

const path = require("node:path");

function isUsableNativeImage(image) {
  if (!image) return false;
  if (typeof image.isEmpty === "function" && image.isEmpty()) return false;
  return true;
}

function cropDockIconEdge(image) {
  if (!isUsableNativeImage(image)) return null;
  if (typeof image.getSize !== "function" || typeof image.crop !== "function") {
    return image;
  }
  try {
    const size = image.getSize();
    const width = Number(size?.width);
    const height = Number(size?.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 128 || height < 128) {
      return image;
    }
    const insetX = Math.max(1, Math.floor(width / 128));
    const insetY = Math.max(1, Math.floor(height / 128));
    const cropWidth = width - insetX * 2;
    const cropHeight = height - insetY * 2;
    if (cropWidth <= 0 || cropHeight <= 0) return image;
    const cropped = image.crop({ x: insetX, y: insetY, width: cropWidth, height: cropHeight });
    return isUsableNativeImage(cropped) ? cropped : image;
  } catch {
    return image;
  }
}

function createDockIcon({ app, nativeTheme, nativeImage, getPreferences, platform = process.platform }) {
  const paths = {
    appDefault: path.join(__dirname, "build", "icon.png"),
    minicodeLight: path.join(__dirname, "build", "dock-icon-light.png"),
    minicodeDark: path.join(__dirname, "build", "dock-icon-dark.png"),
  };
  let images;
  const loadIcon = (key, file) => {
    try {
      const loaded = nativeImage?.createFromPath?.(file);
      if (!isUsableNativeImage(loaded)) return null;
      return key === "appDefault" ? loaded : cropDockIconEdge(loaded);
    } catch {
      return null;
    }
  };
  const getImages = () => images ??= Object.fromEntries(Object.entries(paths)
    .map(([key, file]) => [key, loadIcon(key, file)]));
  const sync = () => {
    if (platform !== "darwin") return;
    if (!app?.dock || typeof app.dock.setIcon !== "function") return;
    if (getPreferences().dockIconPreference === "app-default") {
      if (app.isPackaged) {
        app.dock.setIcon(null);
        return;
      }
      const fallbackIcon = getImages().appDefault;
      if (isUsableNativeImage(fallbackIcon)) {
        app.dock.setIcon(fallbackIcon);
      }
      return;
    }
    const icons = getImages();
    const targetIcon = nativeTheme?.shouldUseDarkColorsForSystemIntegratedUI ? icons.minicodeDark : icons.minicodeLight;
    if (isUsableNativeImage(targetIcon)) {
      app.dock.setIcon(targetIcon);
    }
  };
  return {
    sync,
    initialize() {
      if (platform !== "darwin") return;
      sync();
      nativeTheme?.on?.("updated", sync);
    },
    getPreviews() {
      if (platform !== "darwin") return null;
      const result = {};
      for (const [key, image] of Object.entries(getImages())) {
        if (!isUsableNativeImage(image) || typeof image.toDataURL !== "function") continue;
        try {
          const dataUrl = image.toDataURL();
          if (typeof dataUrl === "string" && dataUrl.startsWith("data:image/") && dataUrl.length > "data:image/png;base64,".length) {
            result[key] = dataUrl;
          }
        } catch {
          // Skip broken/unreadable preview images
        }
      }
      return result;
    },
    dispose() {
      if (platform === "darwin") nativeTheme?.off?.("updated", sync);
    },
  };
}

module.exports = { createDockIcon };
