/*---------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See vendor/vscode/License.txt for license information.
 *--------------------------------------------------------------------------------------------*/
"use strict";

// Original WebviewProtocolProvider, mainImpl scheme privileges and app.ts request
// admission. Only the file service and managed-window/session lookup are adapted
// to MiniCode's verified source runtime and owned WebContentsView.
const fs = require("node:fs/promises");
const path = require("node:path");

const VSCODE_WEBVIEW_SCHEME = Object.freeze({
  scheme: "vscode-webview",
  privileges: Object.freeze({ standard: true, secure: true, supportFetchAPI: true,
    corsEnabled: true, allowServiceWorkers: true, codeCache: true }),
});
const validWebviewFilePaths = new Map([
  ["/index.html", { mime: "text/html" }],
  ["/fake.html", { mime: "text/html" }],
  ["/service-worker.js", { mime: "application/javascript" }],
]);
const resourceRoot = "out/vs/workbench/contrib/webview/browser/pre";
const WEBVIEW_CONSUMERS = Object.freeze([...validWebviewFilePaths.keys()].map(name => resourceRoot + name));
const coiHeaders = new Map([
  ["1", { "Cross-Origin-Opener-Policy": "same-origin" }],
  ["2", { "Cross-Origin-Embedder-Policy": "require-corp" }],
  ["3", { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }],
]);
const sessions = new WeakMap();

function registerVSCodeWebviewProtocol(contents, sourceRoot, inheritedRequestHandler) {
  const session = contents.session;
  let registration = sessions.get(session);
  if (registration && registration.sourceRoot !== sourceRoot) {
    throw new Error("The Code webview session source runtime changed.");
  }
  if (!registration) {
    const owners = new Set();
    registration = { sourceRoot, owners, inheritedRequestHandler };
    // Original native admission: index.html must originate in the renderer
    // process of a managed editor, never in an extension's existing webview.
    // Electron has one listener per event. Keep the existing managed-network
    // consumer in this same listener and restore it when the last owner closes.
    session.webRequest.onBeforeRequest((details, callback) => {
      const uri = new URL(details.url);
      if (uri.protocol === "vscode-webview:" && uri.pathname === "/index.html") {
        const frame = details.frame;
        const admitted = frame && !frame.isDestroyed() && [...owners].some(owner =>
          !owner.isDestroyed() && frame.processId === owner.mainFrame.processId);
        if (!admitted) return callback({ cancel: true });
      }
      if (inheritedRequestHandler) return inheritedRequestHandler(details, callback);
      callback({ cancel: false });
    });
    session.protocol.handle(VSCODE_WEBVIEW_SCHEME.scheme, async request => {
      try {
        const uri = new URL(request.url);
        const entry = validWebviewFilePaths.get(uri.pathname);
        if (entry) {
          const content = await fs.readFile(path.join(sourceRoot, resourceRoot, uri.pathname));
          return new Response(content, { headers: {
            "Content-Type": entry.mime,
            ...coiHeaders.get(uri.searchParams.get("vscode-coi")),
            "Cross-Origin-Resource-Policy": "cross-origin",
          } });
        }
        return new Response(null, { status: 403 });
      } catch { /* Original provider returns a failed resource response. */ }
      return new Response(null, { status: 500 });
    });
    sessions.set(session, registration);
  }
  registration.owners.add(contents);
  contents.once("destroyed", () => {
    registration.owners.delete(contents);
    if (!registration.owners.size) {
      session.protocol.unhandle(VSCODE_WEBVIEW_SCHEME.scheme);
      session.webRequest.onBeforeRequest(registration.inheritedRequestHandler ?? null);
      sessions.delete(session);
    }
  });
}

module.exports = { VSCODE_WEBVIEW_SCHEME, WEBVIEW_CONSUMERS, registerVSCodeWebviewProtocol };
