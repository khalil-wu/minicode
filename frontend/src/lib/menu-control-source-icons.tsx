import { replyActionIcons } from "./reply-action-icons";

/** Menu control glyphs shared by eager menus and lazy settings. */
export const menuControlGlyphs = {
  // MrQ5.RadioItem and fwVb.ed (26.1209.32027). The 17px check is also used by Copy.
  radioCheck: {
    viewBox: replyActionIcons.copied.viewBox,
    paths: <path d={replyActionIcons.copied.path} fill="currentColor" />,
  },
  toolbarChevron: {
    viewBox: "0 0 12 12",
    paths: <path d="M8.71875 4.715625c0.15-0.159375 0.4125-0.159375 0.5625 0 0.159375 0.159375 0.159375 0.4125 0 0.571875l-2.821875 2.821875c-0.253125 0.253125-0.665625 0.253125-0.91875 0l-2.821875-2.821875c-0.159375-0.159375-0.159375-0.4125 0-0.571875 0.15-0.159375 0.4125-0.159375 0.5625 0l2.71875 2.71875 2.71875-2.71875z" fill="currentColor" />,
  },
  chevronDownSmall: { // chevron-down-md-light-12
    viewBox: "0 0 12 12",
    paths: <path d="M8.71677 4.71677C8.87298 4.56056 9.12696 4.56056 9.28317 4.71677C9.43938 4.87298 9.43938 5.12696 9.28317 5.28317L6.45993 8.10642C6.20609 8.36023 5.79384 8.36023 5.54001 8.10642L2.71677 5.28317C2.56056 5.12696 2.56056 4.87298 2.71677 4.71677C2.87298 4.56056 3.12696 4.56056 3.28317 4.71677L5.99997 7.43356L8.71677 4.71677Z" fill="currentColor" />,
  },
  chevronDown: {
    viewBox: "0 0 20 21",
    paths: <>
      <path d="M15.2793 7.71101C15.539 7.45131 15.961 7.45131 16.2207 7.71101C16.4804 7.97071 16.4804 8.39272 16.2207 8.65242L10.4707 14.4024C10.211 14.6621 9.78902 14.6621 9.52932 14.4024L3.77932 8.65242L3.69436 8.54792C3.52385 8.28979 3.55205 7.93828 3.77932 7.71101C4.00659 7.48374 4.3581 7.45554 4.61623 7.62605L4.72073 7.71101L10 12.9903L15.2793 7.71101Z" fill="currentColor" stroke="currentColor" strokeWidth={0.6} />
    </>,
  },
  chevronRight: { // chevron-right-md-light-16
    viewBox: "0 0 16 16",
    paths: <path d="M5.96236 11.6289C5.75734 11.8339 5.75734 12.166 5.96236 12.3711C6.16739 12.5761 6.49953 12.5761 6.70455 12.3711L10.4692 8.60641C10.8039 8.27129 10.8039 7.72863 10.4692 7.39351L6.70455 3.62887C6.49952 3.42384 6.16739 3.42384 5.96236 3.62887C5.75734 3.83389 5.75734 4.16603 5.96236 4.37105L9.59127 7.99996L5.96236 11.6289Z" fill="currentColor" />,
  },
  // 49173 zeOu.VJ → uufj.g, checkmark-md-light-16 (G6yb.Item.RightIcon).
  menuCheckMedium: {
    viewBox: "0 0 16 16",
    paths: <path d="M11.5625 4.0375c0.1625-0.2375 0.4875-0.3125 0.725-0.1375 0.25 0.1625 0.3 0.4875 0.1375 0.725l-4.8875 7.1875c-0.2375 0.35-0.7375 0.4-1.0375 0.1l-2.875-2.875c-0.2-0.2125-0.2-0.5375 0-0.75 0.2125-0.2 0.5375-0.2 0.75 0l2.55 2.5625 4.6375-6.8125z" fill="currentColor" />,
  },
  // Codex desktop 26.1209, TDVu.G used by law0 → MrQ5.Item.rightIconAsset.
  menuCheck: {
    viewBox: "0 0 16 16",
    paths: <path d="M12.725 3c0.1625-0.2375 0.4875-0.3 0.725-0.1375 0.2375 0.1625 0.3 0.4875 0.1375 0.725l-6.3875 9.2625c-0.225 0.3125-0.675 0.3625-0.95 0.0875l-3.7875-3.7625c-0.2125-0.2-0.2125-0.525 0-0.7375 0.2-0.2 0.5375-0.2 0.7375 0l3.425 3.4 6.1-8.8375z" fill="currentColor" />,
  },
  check: { // checkmark-lg-light-16
    viewBox: "0 0 16 16",
    paths: <>
      <path d="M12.7216 2.99666C12.8863 2.75824 13.2125 2.69837 13.4511 2.86287C13.6895 3.0274 13.75 3.35377 13.5858 3.59236L7.20011 12.8472C6.97922 13.1685 6.52057 13.2111 6.24405 12.9361L2.45987 9.18123C2.25451 8.97704 2.25305 8.64475 2.45694 8.43904C2.66115 8.23343 2.99433 8.23205 3.20011 8.43611L6.62296 11.8326L12.7216 2.99666Z" fill="currentColor" />
    </>,
  },
} as const;

export function MenuControlSourceIcon({ icon, size = 16 }: { icon: keyof typeof menuControlGlyphs; size?: number }) {
  const glyph = menuControlGlyphs[icon];
  return <svg width={size} height={size} viewBox={glyph.viewBox} fill="none" aria-hidden="true">{glyph.paths}</svg>;
}
