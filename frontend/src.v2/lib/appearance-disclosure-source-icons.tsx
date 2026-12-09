import { createSourceIconFactory } from "./source-icon";

// Original registered hQaj / Int8 artwork. See NOTICE.source-appearance-disclosure.
const artwork = {
  "appearance-disclosure-right-16": {
    "viewBox": "0 0 16 16",
    "body": "<path d=\"M5.9625 11.625c-0.2 0.2125-0.2 0.5375 0 0.75 0.2 0.2 0.5375 0.2 0.7375 0l3.775-3.7625c0.325-0.3375 0.325-0.8875 0-1.225l-3.775-3.7625c-0.2-0.2-0.5375-0.2-0.7375 0-0.2 0.2125-0.2 0.5375 0 0.75l3.625 3.625-3.625 3.625z\" fill=\"currentColor\"/>"
  },
  "appearance-disclosure-down-16": {
    "viewBox": "0 0 16 16",
    "body": "<path d=\"M11.625 6.3c0.2125-0.2125 0.5375-0.2125 0.75 0 0.2 0.2 0.2 0.5375 0 0.7375l-3.7625 3.7625c-0.3375 0.3375-0.8875 0.3375-1.225 0l-3.7625-3.7625c-0.2-0.2-0.2-0.5375 0-0.7375 0.2125-0.2125 0.5375-0.2125 0.75 0l3.625 3.625 3.625-3.625z\" fill=\"currentColor\"/>"
  }
} as const;

const sourceIcon = createSourceIconFactory(artwork);
export const AppearanceDisclosureRight = sourceIcon(["appearance-disclosure-right-16"]);
export const AppearanceDisclosureDown = sourceIcon(["appearance-disclosure-down-16"]);
