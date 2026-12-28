/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-call, typescript/no-unsafe-return */
// Runs inside the visualization sandbox, not the host webview.
(() => {
  const capability = "__CODEX_INLINE_VISUALIZATION_DOWNLOAD_CAPABILITY__";
  const callTool = globalThis.openai.callTool.bind(globalThis.openai);
  const anchorClick = Reflect.get(
    globalThis.HTMLAnchorElement.prototype,
    "click",
  );
  globalThis.document.currentScript?.remove();
  let isHandlingTrustedClick = false;
  let didDownload = false;

  const handleDownload = (anchor, event, waitForPropagation) => {
    const isUserActivated =
      event.isTrusted ||
      isHandlingTrustedClick ||
      globalThis.navigator.userActivation?.isActive === true;
    const startDownload = () => {
      if (
        event.defaultPrevented ||
        !isUserActivated ||
        didDownload ||
        !anchor.hasAttribute("download")
      ) {
        return;
      }

      let url;
      try {
        url = new globalThis.URL(anchor.href, globalThis.location.href);
      } catch {
        return;
      }
      if (url.protocol !== "blob:" && url.protocol !== "data:") {
        return;
      }

      const name = anchor.download.trim() || "download";
      didDownload = true;
      void globalThis
        .fetch(url.href)
        .then((response) => response.blob())
        .then((blob) =>
          callTool("__codex_inline_visualization_download__", {
            blob,
            capability,
            name,
          }),
        )
        .catch(() => {});
    };

    if (waitForPropagation) {
      globalThis.queueMicrotask(startDownload);
    } else {
      startDownload();
    }
  };

  globalThis.addEventListener(
    "click",
    (event) => {
      if (event.isTrusted) {
        isHandlingTrustedClick = true;
        didDownload = false;
        globalThis.queueMicrotask(() => {
          isHandlingTrustedClick = false;
        });
      }

      const anchor = event
        .composedPath()
        .find((target) => target instanceof globalThis.HTMLAnchorElement);
      if (anchor != null) {
        handleDownload(anchor, event, true);
      }
    },
    { capture: true },
  );

  globalThis.HTMLAnchorElement.prototype.click = function () {
    let event;
    const observeClick = (clickEvent) => {
      event = clickEvent;
    };
    this.addEventListener("click", observeClick, { capture: true, once: true });
    try {
      return Reflect.apply(anchorClick, this, []);
    } finally {
      this.removeEventListener("click", observeClick, true);
      if (event != null) {
        handleDownload(this, event, false);
      }
    }
  };
})();
