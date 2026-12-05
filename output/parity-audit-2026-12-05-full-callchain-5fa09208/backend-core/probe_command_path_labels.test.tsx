import React from "/Volumes/D/MiniCode/frontend/node_modules/react/index.js";
import { writeFileSync } from "node:fs";
import { afterAll, afterEach, expect, it, vi } from "/Volumes/D/MiniCode/frontend/node_modules/vitest/dist/index.js";
import { cleanup, fireEvent, render } from "/Volumes/D/MiniCode/frontend/node_modules/@testing-library/react/dist/index.js";
import captured from "./probe_command_path_labels.json";
import { normalizeInboundServerEvent } from "/Volumes/D/MiniCode/frontend/src.v2/protocol/server-event-validation";
import { reduceToolCallStart } from "/Volumes/D/MiniCode/frontend/src.v2/lib/tool-call-reducer";
import { projectMessagesToTurns } from "/Volumes/D/MiniCode/frontend/src.v2/chat/chatSurfaceState";
import { ExecCell } from "/Volumes/D/MiniCode/frontend/src.v2/chat/cells/ExecCell";
import { useAppStore } from "/Volumes/D/MiniCode/frontend/src.v2/stores";

const evidence: object[] = [];
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
afterAll(() => writeFileSync("/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/probe_command_path_labels.consumer.json", JSON.stringify({
  boundary: "Real inbound normalizer, reducer, turn projection and ExecCell rendered under JSDOM. Python captured production parser events; no shell, network, provider, or desktop window.",
  evidence,
}, null, 2) + "\n"));

it.each(captured.cases)("captures actual command path label: $case", testCase => {
  useAppStore.setState({ reducedMotion: true });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("prefers-reduced-motion"), addEventListener() {}, removeEventListener() {} }));
  const event = normalizeInboundServerEvent(testCase.wire)!;
  expect(event?.type).toBe("tool_call");
  if (event.type !== "tool_call") throw Error("Missing start event");
  const records = reduceToolCallStart(new Map(), event);
  const cell = projectMessagesToTurns([{ id: "answer", role: "assistant", content: "", artifacts: [], timestamp: 1000,
    blocks: [...records.values()].map(record => ({ type: "tool_call" as const, record })) }], true)[0].committedCells[0];
  expect(cell.kind).toBe("exec");
  if (cell.kind !== "exec") throw Error("Missing execution cell");
  const view = render(<ExecCell cell={cell} />);
  const label = view.container.querySelector(".exec-cell-command-preview")?.textContent;
  expect(label).toBe(testCase.actual_target);
  fireEvent.click(view.container.querySelector(".exec-cell-header-button")!);
  const disclosed = view.container.querySelector(".exec-cell-output-command")?.textContent;
  expect(disclosed).toBe(`$ ${testCase.command}`);
  evidence.push({ case: testCase.case, command: testCase.command, expectedReferenceTarget: testCase.reference_target, actualLabel: label,
    diverges: label !== testCase.reference_target, originalDisclosedCommand: disclosed });
});
