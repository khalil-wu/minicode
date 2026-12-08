import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { createSourceIconFactory } from "../lib/source-icon";
import "./SourceNavigationButton.css";

// mJEk.P → bVeK.z_d → eogi.V, original chevron-left-md-light-16 artwork.
export const SourceNavigationChevronLeft = createSourceIconFactory({
  "chevron-left-md-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M9.875 11.625c0.2 0.2125 0.2 0.5375 0 0.75-0.2125 0.2-0.5375 0.2-0.75 0l-3.7625-3.7625c-0.3375-0.3375-0.3375-0.8875 0-1.225l3.7625-3.7625c0.2125-0.2 0.5375-0.2 0.75 0 0.2 0.2125 0.2 0.5375 0 0.75l-3.6375 3.625 3.6375 3.625z" fill="currentColor"/>',
  },
})(["chevron-left-md-light-16"]);

type Props = ComponentPropsWithoutRef<"button"> & {
  selected?: boolean;
  standalone?: boolean;
};

/** BiIz.sH → r7R5.$, secondary ghost / md / icon-sm / uniform / pill.
 * The standalone flag applies the source control-group single-child geometry.
 * See NOTICE.source-navigation-button. */
export const SourceNavigationButton = forwardRef<HTMLButtonElement, Props>(function SourceNavigationButton({
  children, className = "", disabled, selected, standalone, type = "button", ...props
}, ref) {
  return <button
    ref={ref}
    type={type}
    className={`mc-source-navigation-button ${className}`}
    data-selected={selected ? "" : undefined}
    data-suppress-active-style={selected === false ? "" : undefined}
    data-standalone={standalone || undefined}
    data-disabled={disabled ? "" : undefined}
    disabled={disabled}
    aria-disabled={disabled}
    tabIndex={disabled ? -1 : undefined}
    {...props}
  ><span className="mc-source-navigation-button-inner">{children}</span></button>;
});
