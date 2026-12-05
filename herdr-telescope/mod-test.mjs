import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EDITORS } from "../mods/telescope/editors.js";

const keys = JSON.parse(readFileSync(new URL("../keys.json", import.meta.url), "utf8"));
for (const editor of EDITORS) {
  assert.equal(keys["mod:telescope"]?.[editor.key], `telescope.open-${editor.id}`,
    `${editor.key} must override app bindings while Telescope has focus`);
}

function element(type) {
  const node = { type, properties: {}, childNodes: [] };
  const proxy = new Proxy(node, {
    get(target, name) {
      if (name === "child") return (child) => { node.childNodes.push(child); return proxy; };
      if (name === "children") return (children) => { node.childNodes.push(...children); return proxy; };
      if (name === "when") return (condition, callback) => condition ? callback(proxy) : proxy;
      if (name in target) return target[name];
      return (...args) => { node.properties[name] = args; return proxy; };
    },
  });
  return proxy;
}

const input = { on: (name, callback) => { input[name] = callback; }, focus() {} };
let deliverCommand;
globalThis.telescopeTest = {
  element,
  input,
  exec: async () => ({ code: 0, stdout: EDITORS.map((editor) => editor.id).join("\n"), stderr: "" }),
  run() {},
  nextCommand: () => new Promise((resolve) => { deliverCommand = resolve; }),
  exists: async () => false,
  home: () => "/test-user",
  layout: () => null,
  setShared() {},
  notify() {},
  closeOverlay() {},
};

const ui = `
  const { element, input } = globalThis.telescopeTest;
  export class View {}
  export const div = () => element("div");
  export const image = () => element("image");
  export const svg = () => element("svg");
  export const h_flex = () => element("h_flex");
  export const v_flex = () => element("v_flex");
  export const Radio = { new: (id) => element("Radio").id(id) };
  export const RadioGroup = { new: (id) => element("RadioGroup").id(id) };
  export const InputState = { new: () => input };
  export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {} }) };
  export const Input = {}, Editor = {}, EditorState = {}, TextView = {};
  export const Scrollbar = { vertical: (id) => element("Scrollbar").id(id) };
  export const v_virtual_list = (id, count, size, getKey, draw) => element("v_virtual_list").id(id).count(count).size(size).getKey(getKey).draw(draw);
`;
const herdr = `
  export const nextCommand = () => globalThis.telescopeTest.nextCommand();
  export const appHome = () => "/test-home";
  export const closeOverlay = (...args) => globalThis.telescopeTest.closeOverlay(...args);
  export const exec = (...args) => globalThis.telescopeTest.exec(...args);
  export const focused = () => {}, hc = () => {};
  export const home = () => globalThis.telescopeTest.home();
  export const layout = () => globalThis.telescopeTest.layout();
  export const notify = (...args) => globalThis.telescopeTest.notify(...args);
  export const panes = () => [], props = () => ({ overlay: "dialog" }), readTextFile = () => {};
  export const run = (...args) => globalThis.telescopeTest.run(...args);
  export const setShared = (...args) => globalThis.telescopeTest.setShared(...args);
  export const settings = () => ({}), spaces = () => [], theme = () => ({});
`;
// Herdr's fs module has exists(), which node's does not.
const files = "export const exists = (...args) => globalThis.telescopeTest.exists(...args);";
registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = specifier === "herdr" ? herdr : specifier === "fs/promises" ? files
      : ["gpui-kit", "gpui-base"].includes(specifier) ? ui : null;
    return source === null ? nextResolve(specifier, context)
      : { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  },
});

const { default: Telescope } = await import("../mods/telescope/main.js");
const tasks = [];
let slept = 0;
const cx = {
  focus_handle: () => ({}), timer: { after() {} }, spawn: (task) => tasks.push(task), notify() {},
  sleep: async (ms) => { slept += ms; },
};
// Herdr does not allow a cx to be kept past its callback: a task uses its own.
const kept = { ...cx, sleep() { throw new Error("a cx was kept past its callback"); } };
const view = new Telescope();
view.start = async () => { await view.checkEditors(cx); };
view.search = () => {};
view.init({}, kept);
const descendants = (node) => typeof node !== "object" || node === null ? []
  : [node, ...node.childNodes.flatMap(descendants)];
const radios = () => descendants(view.footer({})).filter((node) => node.type === "Radio");
const selected = () => radios().filter((node) => node.properties.checked[0]);
assert.equal(radios().length, 0, "no editor is offered before it is checked");
const opened = [];
view.open = (editor) => opened.push(editor);
const saved = [];
view.saveState = () => saved.push(view.editor);
const startup = tasks[0](cx);
for (const task of tasks.slice(1)) task(cx);
await startup;

// The app dispatches scoped keys as commands, without a raw key event.
for (const editor of EDITORS) {
  assert.equal(typeof deliverCommand, "function", "Telescope must listen for app key commands");
  deliverCommand(keys["mod:telescope"][editor.key].slice("telescope.".length));
  await Promise.resolve();
  assert.equal(opened.at(-1), editor.id);
}
opened.length = 0;

assert.equal(selected().length, 1);

// Choosing an editor keeps the dialog open; submitting uses that choice.
for (const editor of EDITORS) {
  const radio = radios().find((node) => node.properties.id[0] === `telescope-editor-${editor.id}`);
  assert.ok(radio, `${editor.name} must have a radio control`);
  radio.properties.on_change[0](true, cx);
  assert.deepEqual(opened, []);
  assert.equal(saved.at(-1), editor.id);
  assert.equal(selected().length, 1);
  assert.equal(selected()[0].properties.id[0], `telescope-editor-${editor.id}`);
  input.submit({}, cx);
  assert.deepEqual(opened.splice(0), [editor.id]);
}

// Terminal editors come from the file's machine, GUI editors from this one.
view.machine = "server.example.com";
globalThis.telescopeTest.exec = async (_command, _args, options) => ({
  code: 0, stdout: options.on === "server.example.com" ? "nvim\nShell setup: hx is unavailable\nzed\n" : "code\nhx\n", stderr: "",
});
view.editor = "code";
await view.checkEditors(cx);
assert.equal(selected()[0].properties.id[0], "telescope-editor-code");
view.editor = "hx";
await view.checkEditors(cx);
assert.deepEqual(radios().map((node) => node.properties.id[0]), ["telescope-editor-nvim", "telescope-editor-code"]);
assert.equal(selected()[0].properties.id[0], "telescope-editor-nvim");
deliverCommand("open-hx");
await Promise.resolve();
assert.deepEqual(opened, [], "an unavailable editor's shortcut does nothing");

const runs = [];
globalThis.telescopeTest.run = (...args) => runs.push(args);
view.results = [{ path: "notes.txt", line: 0, column: 0 }];
view.absolute = () => "/repo/notes.txt";
view.open = Telescope.prototype.open.bind(view);
view.open("hx", cx);
view.selectEditor("hx", cx);
assert.deepEqual(runs, []);
assert.equal(view.editor, "nvim");

// The mod recognises herdr-core's refusal by these words, so they must stay what
// herdr-core says.
const REFUSAL = "`herdr.exec`: 16 execs are running already";
const refusedFirst = (times, answer) => async (...args) => {
  if (times-- > 0) throw new Error(REFUSAL);
  return answer(...args);
};

// The dialog can do nothing without its root, so a refused lookup must not end it.
let lookups = 0, statusWhileWaiting = null;
globalThis.telescopeTest.exec = async (_command, args) => {
  if (args[1]?.startsWith("git rev-parse") && ++lookups <= 2) {
    statusWhileWaiting = view.status();
    throw new Error(REFUSAL);
  }
  return { code: 0, stdout: "/repo\n", stderr: "" };
};
await Telescope.prototype.start.call(view, cx);
assert.equal(view.root, "/repo");
assert.ok(!view.error, `a refused lookup must wait, not fail: ${view.error}`);
assert.doesNotMatch(statusWhileWaiting, /result/, "no count of results before the search has run");

globalThis.telescopeTest.exec = refusedFirst(2, async () => ({ code: 0, stdout: "nvim\ncode\n", stderr: "" }));
await view.checkEditors(cx);
assert.deepEqual(view.editors.map((editor) => editor.id), ["nvim", "code"]);
assert.ok(!view.editorError, `a refused check must wait, not fail: ${view.editorError}`);

globalThis.telescopeTest.exec = refusedFirst(1, async () => ({
  code: 0, stdout: JSON.stringify({ kind: "markdown", text: "# Notes", first_line: 1 }), stderr: "",
}));
view.loadPreview(kept);
await tasks.at(-1)(cx);
assert.equal(view.preview?.kind, "markdown", "a refused preview must wait, not fail");

input.value = () => "notes";
globalThis.telescopeTest.exec = refusedFirst(1, async () => ({ code: 0, stdout: "notes.txt\n", stderr: "" }));
Telescope.prototype.search.call(view, kept);
await tasks.at(-1)(cx);
assert.ok(!view.error, `a refused search must wait, not fail: ${view.error}`);
assert.deepEqual(view.results.map((result) => result.path), ["notes.txt"]);

// The keys of exact and regex matching reach the command one at a time, and a regex
// with a capital letter matches its case, as its marks do.
const sent = [];
globalThis.telescopeTest.exec = async (_command, args) => { sent.push(args); return { code: 0, stdout: "notes.txt\n", stderr: "" }; };
const matchFlags = async (keystroke, query) => {
  input.value = () => query;
  if (keystroke) view.onKey({ keystroke }, { ...cx, stop_propagation() {} });
  Telescope.prototype.search.call(view, kept);
  await tasks.at(-1)(cx);
  return sent.at(-1).filter((arg) => ["--exact", "--regex", "--case-sensitive"].includes(arg));
};
assert.deepEqual(await matchFlags("ctrl-e", "notes"), ["--exact"]);
assert.deepEqual(await matchFlags("ctrl-w", "notes"), ["--regex"]);
assert.deepEqual(await matchFlags(null, "Notes"), ["--case-sensitive", "--regex"]);
assert.deepEqual(await matchFlags("ctrl-w", "Notes"), [], "fzf applies its own smart case");

// exec ends a command within 30 seconds, so a wait that long sees a slot free up,
// and a longer one would only hide a failure.
slept = 0;
globalThis.telescopeTest.exec = async () => { throw new Error(REFUSAL); };
await view.checkCommand(cx);
assert.ok(slept >= 30000 && slept < 31000, `waited ${slept} ms for a free slot`);
await view.checkEditors(cx);
assert.match(view.editorError, /execs are running already/, "a refusal that lasts is shown");

globalThis.telescopeTest.exec = async () => ({ code: 0, stdout: "", stderr: "" });
await view.checkEditors(cx);
assert.deepEqual(radios(), []);
assert.equal(view.editor, null);
input.submit({}, cx);
assert.deepEqual(runs, []);

slept = 0;
globalThis.telescopeTest.exec = async () => { throw new Error("machine is unreachable"); };
await view.checkEditors(cx);
assert.deepEqual(radios(), []);
assert.match(view.editorError, /machine is unreachable/);
assert.equal(slept, 0, "only a refusal is worth waiting for");

view.closed = true;
deliverCommand("open-nvim");
await Promise.resolve();
assert.deepEqual(opened, []);

// The probe finds executables through PATH without starting an editor.
const { availableEditors } = await import("../mods/telescope/editors.js");
const work = mkdtempSync(join(tmpdir(), "telescope-editors-"));
try {
  const shell = execFileSync("sh", ["-c", "command -v sh"], { encoding: "utf8" }).trim();
  const local = join(work, "local"), remote = join(work, "remote"), empty = join(work, "empty");
  for (const folder of [local, remote, empty]) {
    mkdirSync(folder);
    symlinkSync(shell, join(folder, "sh"));
  }
  for (const [folder, programs] of [[local, ["code", "hx"]], [remote, ["nvim", "zed"]]]) {
    for (const program of programs) writeFileSync(join(folder, program), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  }
  const probe = (program, args, options) => Promise.resolve({
    code: 0, stderr: "", stdout: execFileSync(program, args, {
      encoding: "utf8", env: { ...process.env, SHELL: "/no/such/fish", PATH: options.on ? remote : local },
    }),
  });
  assert.deepEqual((await availableEditors(probe, "server.example.com")).map((editor) => editor.id), ["nvim", "code"]);
  assert.deepEqual((await availableEditors(probe, null)).map((editor) => editor.id), ["code", "hx"]);
  for (const program of ["vim", "micro"]) {
    writeFileSync(join(remote, program), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  }
  assert.deepEqual((await availableEditors(probe, "server.example.com")).map((editor) => editor.id), ["nvim", "code", "vim", "micro"]);
  assert.deepEqual((await availableEditors(probe, null)).map((editor) => editor.id), ["code", "hx"]);
  const missing = (program, args) => Promise.resolve({
    code: 0, stderr: "", stdout: execFileSync(program, args, {
      encoding: "utf8", env: { ...process.env, SHELL: "/no/such/fish", PATH: empty },
    }),
  });
  assert.deepEqual(await availableEditors(missing, "server.example.com"), []);
  await assert.rejects(availableEditors(async () => ({ code: 1, stdout: "", stderr: "probe failed" }), null), /probe failed/);
} finally {
  rmSync(work, { recursive: true, force: true });
}

// Revealing a file in filetree.
const block = (id, mod) => ({ id, content: { mod } });
const sidePanel = (blocks, { hidden = false, active = "files" } = {}) => ({
  id: "root",
  children: [{ id: "panel", hidden, children: [{ id: "panel-body", active, children: [...blocks, { id: "changes" }] }] }],
});
const ownPanel = (options) => sidePanel([block("files", "preview-plus"), block("filetree", "filetree")], { active: "filetree", ...options });
const log = [];
Object.assign(globalThis.telescopeTest, {
  run: (name, args) => log.push(["run", name, args]),
  setShared: (key, value) => log.push(["shared", key, value]),
  notify: (notice) => log.push(["notify", notice]),
  closeOverlay: (id) => log.push(["close", id]),
  exec: async (program, args, options) => { log.push(["exec", program, args, options]); return { code: 0, stdout: "", stderr: "" }; },
  layout: () => ownPanel(),
});
const keyCx = { ...cx, stop_propagation() {} };
const finder = () => {
  const reveal = new Telescope();
  Object.assign(reveal, {
    root: "/repo", folder: "/repo", machine: null, filetree: true, selected: 0, editors: [], results: [{ path: "src/notes.txt" }],
  });
  return reveal;
};
const pressReveal = async (reveal) => {
  log.length = 0;
  slept = 0;
  const before = tasks.length;
  reveal.onKey({ keystroke: "ctrl-r" }, keyCx);
  await Promise.all(tasks.slice(before).map((task) => task(cx)));
  return log.map(([kind, name]) => kind === "run" ? name : kind);
};
const footerText = (reveal) => {
  const text = (node) => typeof node === "string" ? [node] : node?.childNodes?.flatMap(text) ?? [];
  return text(reveal.footer({})).join(" ");
};

// A machine without filetree must behave as if the key did not exist.
globalThis.telescopeTest.exists = async () => false;
const missing = finder();
await missing.checkFiletree();
assert.equal(missing.filetree, false);
assert.deepEqual(await pressReveal(missing), [], "without filetree the key does nothing");
assert.doesNotMatch(footerText(missing), /ctrl-r/);

globalThis.telescopeTest.exists = async () => { throw new Error("no such folder"); };
const unreadable = finder();
unreadable.filetree = false;
await unreadable.checkFiletree();
assert.equal(unreadable.filetree, false, "a check that fails counts as not installed");

globalThis.telescopeTest.exists = async (path) => path === "/test-home/mods/filetree/main.js";
const installed = finder();
installed.filetree = false;
await installed.checkFiletree();
assert.equal(installed.filetree, true);
assert.match(footerText(installed), /ctrl-r/);

// Installed is not enough: the shown layout decides whether a panel can answer.
for (const shown of [sidePanel([block("files", "preview-plus")]), sidePanel([block("files", "files")]), { id: "root", children: [] }, null]) {
  globalThis.telescopeTest.layout = () => shown;
  const other = finder();
  assert.deepEqual(await pressReveal(other), [], "another Files panel must not be asked to reveal");
  assert.doesNotMatch(footerText(other), /ctrl-r/);
}

// The panel must exist before the line is written, or filetree never hears of it.
globalThis.telescopeTest.layout = () => ownPanel({ hidden: true });
assert.deepEqual(await pressReveal(finder()), ["layout.select", "layout.show", "shared", "exec", "close"]);
assert.deepEqual(log.slice(0, 2).map((entry) => entry.slice(1)), [
  ["layout.select", { stack: "panel-body", child: "filetree" }],
  ["layout.show", { id: "panel" }],
]);
assert.equal(log[2][1], "filetree.view");
assert.equal(log[2][2].view, "tree");
assert.equal(log.at(-1)[1], "dialog");
assert.ok(slept > 0, "a hidden panel may have to start before it can hear the line");

globalThis.telescopeTest.layout = () => ownPanel({ active: "files" });
await pressReveal(finder());
assert.ok(slept > 0, "filetree may not have started behind another panel");

globalThis.telescopeTest.layout = () => ownPanel();
await pressReveal(finder());
assert.equal(slept, 0, "a panel on screen is listening already");

// A layout can also put filetree in the Files block itself, as its README shows.
globalThis.telescopeTest.layout = () => sidePanel([block("files", "filetree")]);
await pressReveal(finder());
assert.deepEqual(log[0].slice(1), ["layout.select", { stack: "panel-body", child: "files" }]);
assert.equal(slept, 0);
globalThis.telescopeTest.layout = () => ownPanel();

// filetree reads its activity file on this computer, also for a remote space.
const remote = finder();
remote.machine = "server.example.com";
await pressReveal(remote);
assert.equal(log.find(([kind]) => kind === "exec")[3], undefined);

// filetree roots at the terminal's folder, and the search starts at the git root.
const subfolder = finder();
subfolder.folder = "/repo/other";
assert.deepEqual(await pressReveal(subfolder), ["notify"]);
assert.equal(log[0][1].level, "warning");
const lookalike = finder();
lookalike.folder = "/rep";
assert.deepEqual(await pressReveal(lookalike), ["notify"], "a folder is not a prefix of a longer name");
const noFolder = finder();
noFolder.folder = null;
assert.deepEqual(await pressReveal(noFolder), ["notify"]);
const rootFolder = finder();
rootFolder.folder = "/";
assert.deepEqual(await pressReveal(rootFolder), ["layout.select", "layout.show", "shared", "exec", "close"]);

const empty = finder();
empty.results = [];
assert.deepEqual(await pressReveal(empty), [], "with nothing selected there is nothing to reveal");

// A failed write is reported, and the dialog still closes.
for (const failure of [async () => ({ code: 1, stdout: "", stderr: "disk full" }), async () => { throw new Error("disk full"); }]) {
  const exec = globalThis.telescopeTest.exec;
  globalThis.telescopeTest.exec = failure;
  assert.deepEqual(await pressReveal(finder()), ["layout.select", "layout.show", "shared", "notify", "close"]);
  const notice = log.find(([kind]) => kind === "notify")[1];
  assert.equal(notice.level, "error");
  assert.match(notice.body, /disk full/);
  globalThis.telescopeTest.exec = exec;
}

// The button does what the key does, and shows only when the key would work.
const revealButton = (reveal) => descendants(reveal.footer({})).find((node) => node.properties.id?.[0] === "telescope-reveal");
assert.ok(revealButton(finder()));
const notInstalled = finder();
notInstalled.filetree = false;
assert.equal(revealButton(notInstalled), undefined, "without filetree there is no button");
globalThis.telescopeTest.layout = () => sidePanel([block("files", "preview-plus")]);
assert.equal(revealButton(finder()), undefined, "a layout without filetree has no button");
globalThis.telescopeTest.layout = () => ownPanel();
log.length = 0;
const beforeClick = tasks.length;
revealButton(finder()).properties.on_click[0]({}, keyCx);
await Promise.all(tasks.slice(beforeClick).map((task) => task(cx)));
assert.deepEqual(log.map(([kind, name]) => kind === "run" ? name : kind), ["layout.select", "layout.show", "shared", "exec", "close"]);

// Opening a file reveals it too. The dialog closes at once, and a task's cx with it.
const spawned = [];
const openCx = { ...keyCx, spawn: (task, options) => spawned.push({ task, options }) };
const closedCx = new Proxy({}, { get() { throw new Error("a task's cx ends with the dialog"); } });
const opener = (options) => Object.assign(finder(), { editors: EDITORS, recent: {}, saveState() {} }, options);
const pressOpen = async (reveal, editor) => {
  log.length = 0;
  spawned.length = 0;
  reveal.open(editor, openCx);
  assert.ok(spawned.every(({ options }) => options?.owner === null), "a task must outlive the dialog");
  await Promise.all(spawned.map(({ task }) => task(closedCx)));
  return log.map(([kind, name]) => ["run", "exec"].includes(kind) ? name : kind);
};
const lineScript = () => log.find(([kind, name]) => kind === "exec" && name === "sh")[2][1];
const WAITS = /^sleep [\d.]+ && /;

assert.deepEqual(await pressOpen(opener(), "nvim"), ["terminal.open", "layout.select", "layout.show", "shared", "close", "sh"]);
assert.match(lineScript(), WAITS, "a terminal editor's pane moves the tree to its folder first");
assert.deepEqual(await pressOpen(opener(), "zed"), ["layout.select", "layout.show", "shared", "close", "zed", "sh"]);
assert.doesNotMatch(lineScript(), WAITS, "a panel on screen is listening already");
globalThis.telescopeTest.layout = () => ownPanel({ hidden: true });
await pressOpen(opener(), "zed");
assert.match(lineScript(), WAITS, "a hidden panel may have to start before it can hear the line");
globalThis.telescopeTest.layout = () => ownPanel({ active: "files" });
await pressOpen(opener(), "zed");
assert.match(lineScript(), WAITS, "filetree may not have started behind another panel");
globalThis.telescopeTest.layout = () => ownPanel();

// Opening must work as before wherever a reveal cannot, and without a warning each time.
for (const options of [{ filetree: false }, { folder: "/repo/other" }, { folder: null }]) {
  assert.deepEqual(await pressOpen(opener(options), "nvim"), ["terminal.open", "close"]);
}
globalThis.telescopeTest.layout = () => sidePanel([block("files", "preview-plus")]);
assert.deepEqual(await pressOpen(opener(), "nvim"), ["terminal.open", "close"]);
globalThis.telescopeTest.layout = () => ownPanel();

// The editor is open by the time a write fails, so only the reveal is reported.
for (const failure of [async () => ({ code: 1, stdout: "", stderr: "disk full" }), async () => { throw new Error("disk full"); }]) {
  const exec = globalThis.telescopeTest.exec;
  globalThis.telescopeTest.exec = failure;
  assert.deepEqual(await pressOpen(opener(), "nvim"), ["terminal.open", "layout.select", "layout.show", "shared", "close", "notify"]);
  const notice = log.find(([kind]) => kind === "notify")[1];
  assert.equal(notice.level, "error");
  assert.match(notice.body, /disk full/);
  globalThis.telescopeTest.exec = exec;
}

// The line is filetree's wire format: its readActivity takes `at`, `kind` and `paths`
// from each JSON line, so these names must stay what it reads.
const activityHome = mkdtempSync(join(tmpdir(), "telescope-reveal-"));
try {
  globalThis.telescopeTest.home = () => activityHome;
  globalThis.telescopeTest.exec = async (program, args, options) => ({
    code: 0, stderr: "", stdout: execFileSync(program, args, { encoding: "utf8", ...options }),
  });
  const awkward = `it's a "file" $(touch ${activityHome}/ran) \\ and a space.txt`;
  const first = finder();
  first.results = [{ path: awkward }];
  const startedAt = Date.now();
  await pressReveal(first);
  await pressReveal(finder());
  const lines = readFileSync(join(activityHome, ".local/state/herdr-filetree/activity.jsonl"), "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 2, "each reveal adds a line and keeps the ones before");
  const [mention, next] = lines.map((line) => JSON.parse(line));
  assert.equal(mention.kind, "mention");
  assert.deepEqual(mention.paths, [`/repo/${awkward}`]);
  assert.equal(mention.cwd, "/repo");
  assert.ok(mention.at >= startedAt, "filetree skips a line older than the last it saw");
  assert.deepEqual(next.paths, ["/repo/src/notes.txt"]);
  assert.throws(() => readFileSync(join(activityHome, "ran")), "a path must reach the shell as data");

  // The wait runs in the shell, so that command must still write the same line.
  const waited = opener();
  waited.results = [{ path: awkward }];
  await pressOpen(waited, "nvim");
  const written = readFileSync(join(activityHome, ".local/state/herdr-filetree/activity.jsonl"), "utf8").trimEnd().split("\n");
  assert.equal(written.length, 3);
  const opened = JSON.parse(written.at(-1));
  assert.equal(opened.kind, "mention");
  assert.deepEqual(opened.paths, [`/repo/${awkward}`]);
  assert.throws(() => readFileSync(join(activityHome, "ran")), "a path must reach the shell as data");
} finally {
  rmSync(activityHome, { recursive: true, force: true });
}

// Double clicking a result opens it like pressing Enter, in both Files and Content modes.
{
  const realNow = Date.now;
  let now = 10000;
  Date.now = () => now;
  try {
    let previewCancelled = 0;
    const clickCx = {
      ...openCx,
      timer: { after: () => ({ cancel: () => { previewCancelled++; } }) },
    };
    const makeClickable = (options) => Object.assign(opener({
      mode: "files",
      editor: "nvim",
      lastClick: null,
      scroll: { scroll_to_item() {} },
      input: { value: () => "", focus() {} },
      search() {},
      results: [
        { key: "src/a.rs", path: "src/a.rs", line: 0, column: 0, text: "" },
        { key: "src/b.rs", path: "src/b.rs", line: 0, column: 0, text: "" },
      ],
    }), options);
    const listOf = (v) => descendants(v.resultsPane({})).find((node) => node.type === "v_virtual_list");
    const click = (v, key) => listOf(v).properties.on_item_click[0](key, clickCx);

    // Rows draw cleanly with a pointer cursor in both modes.
    for (const [mode, row] of [["files", { key: "src/a.rs", path: "src/a.rs", line: 0, column: 0, text: "" }],
      ["grep", { key: "src/b.rs:12:5", path: "src/b.rs", line: 12, column: 5, text: "let x = 1;" }]]) {
      const sample = makeClickable({ mode, results: [row], listWidth: 400 });
      const drawn = listOf(sample).properties.draw[0]({ start: 0, end: 1 });
      assert.equal(drawn.length, 1);
      assert.ok("cursor_pointer" in drawn[0].properties);
    }

    // Single click on already-selected row 0 does not open; a slow second click does not either.
    const slow = makeClickable();
    log.length = 0;
    click(slow, "src/a.rs");
    assert.deepEqual(log, []);
    assert.equal(slow.selected, 0);
    now += 501;
    click(slow, "src/a.rs");
    assert.deepEqual(log, [], "clicks past the double-click window must not open");

    // Double click within 500 ms opens the file, cancels the pending preview, remembers it, and closes.
    previewCancelled = 0;
    now += 200;
    click(slow, "src/a.rs");
    assert.equal(previewCancelled, 1, "opening cancels the pending preview timer");
    assert.equal(log[0][0], "run");
    assert.equal(log[0][1], "terminal.open");
    assert.deepEqual(log[0][2].argv.slice(-2), ["nvim", "/repo/src/a.rs"]);
    assert.ok(log.some(([kind]) => kind === "close"), "double click closes the dialog");
    assert.deepEqual(slow.recentPaths(), ["src/a.rs"]);

    // Double click in Content mode opens the file at its matched line and column.
    const grepView = makeClickable({
      mode: "grep",
      results: [
        { key: "src/a.rs:3:1", path: "src/a.rs", line: 3, column: 1, text: "alpha" },
        { key: "src/b.rs:12:5", path: "src/b.rs", line: 12, column: 5, text: "beta" },
      ],
    });
    log.length = 0;
    now += 1000;
    click(grepView, "src/b.rs:12:5");
    assert.equal(grepView.selected, 1);
    assert.deepEqual(log, []);
    now += 200;
    click(grepView, "src/b.rs:12:5");
    assert.equal(log[0][1], "terminal.open");
    assert.deepEqual(log[0][2].argv.slice(-3), ["nvim", "+call cursor(12,5)", "/repo/src/b.rs"]);

    // Rapid clicks on two different rows do not open either; a second click on the second row opens it.
    const twoRows = makeClickable();
    log.length = 0;
    now += 1000;
    click(twoRows, "src/a.rs");
    now += 150;
    click(twoRows, "src/b.rs");
    assert.equal(twoRows.selected, 1);
    assert.deepEqual(log, [], "clicking a different row must not open");
    now += 150;
    click(twoRows, "src/b.rs");
    assert.deepEqual(log[0][2].argv.slice(-2), ["nvim", "/repo/src/b.rs"]);

    // Intervening actions reset lastClick so the next click on the same row does not open.
    for (const intervene of [
      (v) => v.move(1, clickCx),
      (v) => v.show(v.results, null, clickCx),
      (v) => v.selectEditor("zed", clickCx),
      (v) => v.queueSearch(clickCx),
      (v) => v.flip("matchCase", clickCx),
      (v) => v.setMatching("exact", clickCx),
    ]) {
      const v = makeClickable();
      log.length = 0;
      now += 1000;
      click(v, "src/a.rs");
      now += 100;
      intervene(v);
      now += 100;
      click(v, "src/a.rs");
      assert.deepEqual(log, [], "intervening action must clear the pending click");
    }

    // Switching mode clears lastClick.
    const modeView = makeClickable();
    now += 1000;
    click(modeView, "src/a.rs");
    assert.ok(modeView.lastClick);
    modeView.setMode("grep", clickCx);
    assert.equal(modeView.lastClick, null);

    // Without an editor, double click is a safe no-op and keeps the pending preview timer alive.
    const noEditor = makeClickable({ editors: [], editor: null });
    log.length = 0;
    previewCancelled = 0;
    now += 1000;
    click(noEditor, "src/a.rs");
    now += 150;
    click(noEditor, "src/a.rs");
    assert.deepEqual(log, []);
    assert.equal(previewCancelled, 0, "no-op double click must not cancel the preview");

    // Clicking a stale key no longer in results is ignored.
    const stale = makeClickable();
    log.length = 0;
    now += 1000;
    click(stale, "gone.rs");
    assert.deepEqual(log, []);
    assert.equal(stale.selected, 0);
  } finally {
    Date.now = realNow;
  }
}
