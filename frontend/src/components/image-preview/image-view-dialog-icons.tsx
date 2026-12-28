import { createSourceIconFactory } from "../../lib/source-icon";
import artwork from "./image-view-dialog-artwork.json";

const sourceIcon = createSourceIconFactory(artwork);

export const ImageViewDownloadIcon = sourceIcon(["download16"]);
export const ImageViewMinusIcon = sourceIcon(["minus16"]);
export const ImageViewPlusIcon = sourceIcon(["plus16"]);
export const ImageViewCloseIcon = sourceIcon(["close21"]);
export const ImageViewPreviousIcon = sourceIcon(["previous20"]);
