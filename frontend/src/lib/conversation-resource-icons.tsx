import { createSourceIconFactory } from "./source-icon";
import artwork from "./conversation-resource-artwork.json";

const sourceIcon = createSourceIconFactory(artwork);
export const ResourceImageIcon = sourceIcon(["image"]);
export const ResourceToolIcon = sourceIcon(["mcp-tools"]);
export const ResourceWebSearchIcon = sourceIcon(["web-search"]);
export const ResourceProvidedLinkIcon = sourceIcon(["provided-link"]);
export const ResourceSectionChevron = sourceIcon(["section-chevron-down"]);
export const ResourceRawOutputIcon = sourceIcon(["source-raw-output"]);
export const ResourceRawCloseIcon = sourceIcon(["source-raw-close"]);
export const ResourceCopyIcon = sourceIcon(["source-copy"]);
export const ResourceCopiedIcon = sourceIcon(["source-copied"]);
export const ResourceCodeIcon = sourceIcon(["source-code"]);
export const ResourceCreateDocumentIcon = sourceIcon(["create-document"]);
export const ResourceCreatePresentationIcon = sourceIcon(["create-presentation"]);
export const ResourceCreateSpreadsheetIcon = sourceIcon(["create-spreadsheet"]);
export const ResourceCreateSiteIcon = sourceIcon(["create-site"]);
