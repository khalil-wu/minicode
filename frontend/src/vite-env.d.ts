/// <reference types="vite/client" />

declare module "monaco-editor/languages/definitions/*/register.js";

declare module "lodash-es/throttle.js" {
  export default function throttle<T extends (...args: never[]) => unknown>(callback: T, wait: number): T & { cancel(): void };
}

declare module "lodash-es/truncate.js" {
  export default function truncate(value: string, options: { length: number; omission: string }): string;
}

