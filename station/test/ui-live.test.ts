// agent-desktop, as a Windows station's release and the Mac's Helper carry it, on a real app: an editor started, its
// tree read, its text field found by its ref, a line set into it by ref and read back from the tree. Each call is what
// the agents' computer tool gives it (`tree_command` and `ComputerTreeJob` of pion/station-host/host_sessions/src/computer_tree.pion,
// whose own test, computer_tree_parity_test.pion, drives nothing real). Only where a desktop can be driven and
// agent-desktop is given: STILLFAIL_UI_LIVE=1 and STILLFAIL_AGENT_DESKTOP (pipeline.yml's ui-windows, on GitHub's
// Windows; on a Mac whose terminal has Accessibility, by hand). The editor: Notepad on Windows, TextEdit on macOS.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as later } from "node:timers/promises";

const binary = process.env.STILLFAIL_AGENT_DESKTOP;
const live = process.env.STILLFAIL_UI_LIVE === "1" && !!binary;
const editor = process.platform === "win32" ? { launch: "notepad", app: /notepad(\.exe)?/i, close: "notepad.exe" } : { launch: "TextEdit", app: /TextEdit/, close: "TextEdit" };

type Element = { ref_id?: string; role?: string; name?: string; value?: unknown; children?: Element[] };
type Envelope = { ok: boolean; data?: any; error?: { code: string; message: string; details?: unknown } };

/// The one JSON envelope a command prints.
async function ui(...args: string[]): Promise<Envelope> {
  const child = spawn(binary!, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 60_000 });
  const [out, [status]] = await Promise.all([text(child.stdout), once(child, "close")]);
  try {
    return JSON.parse(out);
  } catch {
    throw new Error(`${args.join(" ")}: printed no answer (exit status ${status}): ${out}`);
  }
}
async function done(...args: string[]): Promise<any> {
  const answer = await ui(...args);
  assert.ok(answer.ok, `${args.join(" ")}: ${JSON.stringify(answer.error)}`);
  return answer.data;
}

/// The elements of a tree, each before what is in it.
const elements = (of: Element): Element[] => [of, ...(of.children ?? []).flatMap(elements)];

test("a real editor: its tree, a line set into its text by ref, read back from the tree", { skip: !live && "STILLFAIL_UI_LIVE=1 and STILLFAIL_AGENT_DESKTOP are not set" }, async () => { // opt-in: a real desktop editor
  await done("launch", editor.launch, "--timeout", "30000");
  try {
    // Its name as the apps running say it (Windows': its executable's, notepad.exe).
    const { apps } = await done("list-apps");
    const app = apps.find((one: { name?: string; presentation?: string }) => one.presentation !== "background" && editor.app.test(one.name ?? ""))?.name;
    assert.ok(app, JSON.stringify(apps));
    let window: string[] = [];
    /// The editor's window, one with several (documents it reopened) refused with them to choose from: the first is taken.
    const read = async (): Promise<{ snapshot_id: string; tree: Element }> => {
      const answer = await ui("snapshot", "--compact", "--app", app, ...window);
      const first = answer.error?.code === "AMBIGUOUS_TARGET" && window.length === 0 ? /"id":"([^"]+)"/.exec(JSON.stringify(answer.error.details))?.[1] : undefined;
      if (first !== undefined) {
        window = ["--window-id", first];
        return read();
      }
      assert.ok(answer.ok, `snapshot of ${app}: ${JSON.stringify(answer.error)}`);
      return answer.data;
    };
    /// The first element that `is` so, by its ref in the tree it is in. Read again until it is there: on Windows Server
    /// 2025 Notepad's window comes before what is in it, its first tree the window alone.
    const shown = async (what: string, is: (one: Element) => boolean): Promise<string> => {
      for (const end = performance.now() + 30_000; ; await later(250)) {
        const { snapshot_id, tree } = await read();
        const one = elements(tree).find(is);
        if (one) return `@${snapshot_id}:${one.ref_id?.slice(one.ref_id.lastIndexOf(":") + 1)}`;
        assert.ok(performance.now() < end, `no ${what} in ${JSON.stringify(tree)}`);
      }
    };
    const field = await shown("text field", (one) => !!one.ref_id && /^(?:textfield|textarea|document|edit)$/.test(one.role ?? ""));
    const line = `still.fail tree ${Date.now()}`;
    await done("set-value", field, line);
    await shown("line set", ({ name, value }) => [name, value].some((said) => String(said ?? "").includes(line)));
  } finally {
    await ui("close-app", editor.close, "--force");
  }
});
