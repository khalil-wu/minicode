// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StatusIcon } from "./icons";
import { PROJECT_ICONS } from "../lib/project-appearance";
import {
  AudioLines,
  BoltFill,
  CornerDownLeft,
  HeartPulse,
  ListEnd,
  MicOff,
  SidebarHidden,
  SidebarHiddenBadge,
  StopFill,
  Volume2,
  VolumeX,
  Zap,
} from "../lib/icons";
import { chatFileIcon } from "../lib/chat-file-icons";

describe("StatusIcon", () => {
  afterEach(() => {
    cleanup();
  });

  it("spins running status by default", () => {
    render(<StatusIcon status="running" />);

    expect(screen.getByTestId("status-icon-running").classList.contains("animate-spin")).toBe(true);
  });

  it("uses a caller-provided spinning class for running status", () => {
    render(<StatusIcon status="running" spinningClassName="custom-spin" />);

    const icon = screen.getByTestId("status-icon-running");
    expect(icon.classList.contains("custom-spin")).toBe(true);
    expect(icon.classList.contains("animate-spin")).toBe(false);
  });
});

describe("Wave 11a Codex native icons (W10ICO-06/07/08/12)", () => {
  afterEach(() => cleanup());

  it("renders all 30 project appearance icons and voice/queue/sidebar chrome icons as native Codex SVGs", () => {
    const projectIconEntries = Object.entries(PROJECT_ICONS);
    const { container } = render(
      <div>
        {projectIconEntries.map(([id, Icon]) => (
          <span key={id} data-testid={`project-icon-${id}`}>
            <Icon size={16} />
          </span>
        ))}
        <span data-testid="extra-icons">
          <HeartPulse size={16} />
          <AudioLines size={16} />
          <MicOff size={16} />
          <Volume2 size={16} />
          <VolumeX size={16} />
          <Zap size={16} />
          <BoltFill size={16} />
          <StopFill size={16} />
          <CornerDownLeft size={16} />
          <ListEnd size={16} />
          <SidebarHidden size={16} />
          <SidebarHiddenBadge size={16} />
        </span>
      </div>,
    );

    expect(projectIconEntries).toHaveLength(30);
    for (const [id] of projectIconEntries) {
      const svg = screen.getByTestId(`project-icon-${id}`).querySelector("svg");
      expect(svg?.getAttribute("data-source-icon")).toBeTruthy();
      expect(svg?.classList.contains("lucide")).toBe(false);
    }

    const extraSvgs = Array.from(screen.getByTestId("extra-icons").querySelectorAll("svg"));
    expect(extraSvgs).toHaveLength(12);
    for (const svg of extraSvgs) {
      expect(svg.getAttribute("data-source-icon")).toBeTruthy();
      expect(svg.classList.contains("lucide")).toBe(false);
    }

    // SidebarHiddenBadge preserves the native Codex multicolor accent dot fill
    const badgeSvg = container.querySelector('svg[data-source-icon="sidebar-hidden-badge-light-16"]');
    expect(badgeSvg?.innerHTML).toContain("var(--accent-icon");
  });

  it("renders monochrome Codex filled-path icons via chatFileIcon for chat chrome attachments", () => {
    const { container } = render(
      <div>
        {chatFileIcon("photo.png")}
        {chatFileIcon("deploy.sh")}
        {chatFileIcon("README.md")}
        {chatFileIcon("main.tsx")}
        {chatFileIcon("archive.bin")}
      </div>,
    );
    const icons = Array.from(container.querySelectorAll("svg")).map((svg) => svg.getAttribute("data-source-icon"));
    expect(icons).toEqual([
      "photo-on-tilted-square-light-16",
      "terminal-light-16",
      "document-text-light-16",
      "code-light-16",
      "document-light-16",
    ]);
  });
});
