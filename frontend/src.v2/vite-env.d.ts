/// <reference types="vite/client" />

declare module "monaco-editor/languages/definitions/*/register.js";

declare module "lodash-es/truncate.js" {
  export default function truncate(value: string, options: { length: number; omission: string }): string;
}

