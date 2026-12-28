import artwork from "./website-source-artwork.json";
import { createSourceIconFactory } from "./source-icon";

const sourceIcon = createSourceIconFactory(artwork);
export const OpenLink = sourceIcon(["open-link-light-16"]);
