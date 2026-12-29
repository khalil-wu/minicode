import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { createSourceIconFactory } from "../lib/source-icon";
import "./SourceNavigationButton.css";

// mJEk.P → bVeK.z_d → eogi.V, plus RSO8.tY/nG → BSez and EB0a. See NOTICE.source-navigation-button.
const sourceNavigationIcon = createSourceIconFactory({
  "magnifying-glass-md-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M7 2.475c2.5 0 4.525 2.025 4.525 4.525 0 1.0625-0.375 2.0375-0.9875 2.8125l2.4875 2.4875c0.2 0.2 0.2 0.5375 0 0.7375-0.2125 0.2125-0.5375 0.2125-0.75 0l-2.4875-2.4875c-0.7625 0.6125-1.7375 0.975-2.7875 0.975-2.5 0-4.525-2.025-4.525-4.525 0-2.5 2.025-4.525 4.525-4.525zM7 3.525c-1.925 0-3.475 1.55-3.475 3.475 0 1.9125 1.55 3.475 3.475 3.475 1.9125 0 3.475-1.5625 3.475-3.475 0-1.925-1.5625-3.475-3.475-3.475z" fill-rule="evenodd" clip-rule="evenodd" fill="currentColor"/>',
  },
  "chevron-left-md-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M9.875 11.625c0.2 0.2125 0.2 0.5375 0 0.75-0.2125 0.2-0.5375 0.2-0.75 0l-3.7625-3.7625c-0.3375-0.3375-0.3375-0.8875 0-1.225l3.7625-3.7625c0.2125-0.2 0.5375-0.2 0.75 0 0.2 0.2125 0.2 0.5375 0 0.75l-3.6375 3.625 3.6375 3.625z" fill="currentColor"/>',
  },
  "sidebar-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M11.5 2.3125c1.675 0 3.025 1.35 3.025 3.025v5.325c0 1.675-1.35 3.025-3.025 3.025h-7c-1.675 0-3.025-1.35-3.025-3.025v-5.325c0-1.675 1.35-3.025 3.025-3.025h7zM6.525 12.6375h4.975c1.0875 0 1.975-0.875 1.975-1.975v-5.325c0-1.1-0.8875-1.975-1.975-1.975h-4.975v9.275zM4.5 3.3625c-1.0875 0-1.975 0.875-1.975 1.975v5.325c0 1.1 0.8875 1.975 1.975 1.975h0.975v-9.275h-0.975z" fill-rule="evenodd" clip-rule="evenodd" fill="currentColor"/>',
  },
  "plus-md-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M8 2.475c0.2875 0 0.525 0.2375 0.525 0.525v4.475h4.475c0.2875 0 0.525 0.2375 0.525 0.525 0 0.2875-0.2375 0.525-0.525 0.525h-4.475v4.475c0 0.2875-0.2375 0.525-0.525 0.525-0.2875 0-0.525-0.2375-0.525-0.525v-4.475h-4.475c-0.2875 0-0.525-0.2375-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h4.475v-4.475c0-0.2875 0.2375-0.525 0.525-0.525z" fill="currentColor"/>',
  },
  "square-and-pencil-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M6.3375 1.8125c0.2875 0 0.525 0.225 0.525 0.525 0 0.2875-0.2375 0.525-0.525 0.525h-1.675c-1 0-1.8 0.8-1.8 1.8v6.675c0 1 0.8 1.8 1.8 1.8h6.675c1 0 1.8-0.8 1.8-1.8v-1.675c0-0.2875 0.2375-0.525 0.525-0.525 0.2875 0 0.525 0.2375 0.525 0.525v1.675c0 1.575-1.275 2.85-2.85 2.85h-6.675c-1.575 0-2.85-1.275-2.85-2.85v-6.675c0-1.575 1.275-2.85 2.85-2.85h1.675z" fill="currentColor"/> <path d="M10.8375 2.325c0.7875-0.775 2.05-0.775 2.825 0.0125 0.7875 0.775 0.7875 2.0375 0.0125 2.825l-4.2625 4.2875c-0.35 0.3625-0.8125 0.6125-1.3125 0.725l-1.9125 0.4125c-0.475 0.1125-0.9-0.325-0.8-0.8l0.425-1.9c0.1125-0.5125 0.3625-0.9625 0.725-1.325l4.3-4.2375zM12.925 3.075c-0.375-0.375-0.975-0.375-1.35 0l-4.3 4.2375c-0.225 0.2125-0.375 0.4875-0.4375 0.8l-0.3 1.325 1.3375-0.2875c0.3-0.075 0.575-0.225 0.8-0.4375l4.25-4.2875c0.3625-0.375 0.3625-0.975 0-1.35z" fill-rule="evenodd" clip-rule="evenodd" fill="currentColor"/>',
  },
});
export const SourceNavigationChevronLeft = sourceNavigationIcon(["chevron-left-md-light-16"]);
// uFmQ.u and the appearance disclosure register the same right-chevron path.
export { AppearanceDisclosureRight as SourceNavigationChevronRight } from "../lib/appearance-disclosure-source-icons";
export const SourceNavigationSidebar = sourceNavigationIcon(["sidebar-light-16"]);
export const SourceNavigationAddProject = sourceNavigationIcon(["plus-md-light-16"]);
export const SourceNavigationProjectSearch = sourceNavigationIcon(["magnifying-glass-md-light-16"]);
export const SourceNavigationNewChat = sourceNavigationIcon(["square-and-pencil-light-16"]);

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
