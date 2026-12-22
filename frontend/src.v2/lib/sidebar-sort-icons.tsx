/** Sidebar options/sort glyphs rendered from the bundled SVG assets. */
export const SidebarSortSourceIcon = ({ kind }: { kind: "options" | "sort" | "sort-check" | "dropdown-check" | "dropdown-chevron" | "organize" | "project" | "connection" | "list" | "updated" | "manual" | "show" | "new-section" }) => {
  // ChatGPT 26.1212.21740, JJIm.SubTrigger (349101) and KUYn.J (377819).
  // These use 24-unit paths inside 16px slots, distinct from context-menu glyphs.
  if (kind === "dropdown-chevron") return <svg aria-hidden="true" data-sidebar-source-icon={kind} width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
    <path d="M9.29289 18.7071C8.90237 18.3166 8.90237 17.6834 9.29289 17.2929L14.5858 12L9.29289 6.70711C8.90237 6.31658 8.90237 5.68342 9.29289 5.29289C9.68342 4.90237 10.3166 4.90237 10.7071 5.29289L16.7071 11.2929C16.8946 11.4804 17 11.7348 17 12C17 12.2652 16.8946 12.5196 16.7071 12.7071L10.7071 18.7071C10.3166 19.0976 9.68342 19.0976 9.29289 18.7071Z" fill="currentColor" />
  </svg>;
  if (kind === "dropdown-check") return <svg aria-hidden="true" data-sidebar-source-icon={kind} width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
    <path fillRule="evenodd" d="M18.063 5.674a1 1 0 0 1 .263 1.39l-7.5 11a1 1 0 0 1-1.533.143l-4.5-4.5a1 1 0 1 1 1.414-1.414l3.647 3.647 6.82-10.003a1 1 0 0 1 1.39-.263Z" clipRule="evenodd" />
  </svg>;
  const size = kind === "sort-check" ? "var(--mc-menu-check-size, 17px)" : 16;
  const url = `url('${import.meta.env.BASE_URL}apps/sidebar-${kind}.svg')`;
  return <span aria-hidden="true" data-sidebar-source-icon={kind} style={{ display: "inline-block", width: size, height: size, flexShrink: 0,
    background: "currentColor", maskImage: url, WebkitMaskImage: url, maskPosition: "center", maskRepeat: "no-repeat", maskSize: "contain" }} />;
};
