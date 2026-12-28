/*---------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See NOTICE.source-code-status for provenance.
 *--------------------------------------------------------------------------------------------*/
import { withNativeCodeQuickInput } from "./NativeCodeQuickInput";

interface EolModel {
  getEOL?: () => string;
  pushEOL?: (eol: 0 | 1) => void;
  pushStackElement?: () => void;
  isDisposed?: () => boolean;
}
interface EolEditor { getModel: () => EolModel | null; focus: () => void }

/** Installed ChangeEOLAction: active choice, cancellation and two undo stops.
 * The existing Code QuickInput host supplies IQuickInputService. The editor
 * owner check prevents a retained picker from editing a replaced model. */
export async function nativeCodeChangeEol(
  codeEditor: EolEditor | undefined,
  isEn: boolean,
  signal: AbortSignal,
  isCurrent: () => boolean = () => true,
) {
  const model = codeEditor?.getModel();
  if (!codeEditor || !model?.getEOL || !model.pushEOL || !model.pushStackElement || model.isDisposed?.() || !isCurrent()) return;
  const picks: { label: string; eol: 0 | 1 }[] = [{ label: "LF", eol: 0 }, { label: "CRLF", eol: 1 }];
  const activeItem = picks[model.getEOL() === "\n" ? 0 : 1];
  const pick = await withNativeCodeQuickInput(signal, (service, token) =>
    service.pick(picks, {
      placeHolder: isEn ? "Select End of Line Sequence" : "选择行尾序列",
      activeItem,
    }, token));
  if (pick && !signal.aborted && isCurrent() && !model.isDisposed?.() && codeEditor.getModel() === model) {
    model.pushStackElement();
    model.pushEOL(pick.eol);
    model.pushStackElement();
  }
  if (!signal.aborted && isCurrent()) codeEditor.focus();
}
