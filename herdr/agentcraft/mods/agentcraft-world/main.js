import { View, div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import {
  checking, closeOverlay, focused, home, notify, panes, pickFolder, props,
  readTextFile, run, spaces, theme, window,
} from "herdr";

const SAVED_CHECKOUT = "agentcraft.checkout";
const ICON = "mods/agentcraft-world/icon.svg";
const FOLDER_ICON = "mods/agentcraft-world/folder.svg";
const PLAY_ICON = "mods/agentcraft-world/play.svg";
const PICK_PROMPT = "Choose the AgentCraft checkout (the folder with tools/ and foreman/)";
const DEFAULT_FOLDERS = [
  "AgentCraft",
  "agentcraft",
  "AgentCraft/agentcraft",
  "agentcraft/agentcraft",
  "src/agentcraft",
  "code/agentcraft",
  "dev/agentcraft",
  "repos/agentcraft",
  "Projects/agentcraft",
  "Developer/agentcraft",
  "Documents/agentcraft",
  "Desktop/agentcraft",
  "Desktop/AgentCraft/agentcraft",
  "OneDrive/Desktop/agentcraft",
  "OneDrive/Desktop/AgentCraft/agentcraft",
];
const MAX_ANCESTORS = 7;

function joinPath(platform, dir, ...parts) {
  const sep = platform === "windows" ? "\\" : "/";
  let out = String(dir).replace(/[\\/]+$/, "");
  if (!out) out = sep;
  for (const part of parts) out += sep + String(part).replace(/^[\\/]+/, "");
  return out;
}

function parentOf(path) {
  const trimmed = String(path).replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  if (cut <= 0) return null;
  const parent = trimmed.slice(0, cut);
  return /^[A-Za-z]:$/.test(parent) ? parent + "\\" : parent;
}

function ancestors(path, limit = MAX_ANCESTORS) {
  const out = [];
  let cur = String(path ?? "").replace(/[\\/]+$/, "");
  for (let i = 0; i < limit && cur; i++) {
    out.push(cur);
    const parent = parentOf(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return out;
}

function unique(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item) continue;
    const key = String(item).replace(/[\\/]+$/, "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

export default class AgentCraftLauncher extends View {
  init(_props, cx) {
    this.platform = window()?.platform ?? "windows";
    this.checkout = null;
    this.searched = false;
    this.busy = false;
    this.activity = null;
    this.epoch = 0;
    if (!checking() && window()) this.detect(cx);
  }

  detect(cx) {
    const epoch = ++this.epoch;
    cx.spawn(async (cx) => {
      const found = await this.findCheckout();
      if (epoch !== this.epoch) return;
      this.checkout = found;
      this.searched = true;
      cx.notify();
    });
  }

  async isCheckout(dir) {
    if (!dir) return false;
    try {
      const text = await readTextFile(joinPath(this.platform, dir, "tools", "launch.ps1"));
      return Boolean(text && text.includes("AgentCraft") && text.includes("Foreman"));
    } catch {
      return false;
    }
  }

  async supportsHerdr(dir) {
    try {
      const text = await readTextFile(joinPath(this.platform, dir, "tools", "launch.ps1"));
      return Boolean(text && /\bherdr\b/i.test(text));
    } catch {
      return false;
    }
  }

  async findCheckout() {
    const candidates = [];
    try {
      const saved = localStorage.getItem(SAVED_CHECKOUT);
      if (saved) candidates.push(saved);
    } catch {}
    try {
      const list = spaces();
      const localSpaces = list.filter((space) => !space.machine);
      const localTabs = new Set();
      for (const space of localSpaces) for (const tab of space.tabs) localTabs.add(tab.id);
      const here = focused();
      const hereSpace = list.find((space) => space.id === here?.space);
      if (here?.cwd && !hereSpace?.machine) candidates.push(...ancestors(here.cwd));
      for (const pane of panes()) {
        if (pane.cwd && localTabs.has(pane.tab)) candidates.push(...ancestors(pane.cwd));
      }
      for (const space of localSpaces) {
        if (space.folder) candidates.push(...ancestors(space.folder));
      }
    } catch {}
    const root = home();
    for (const rel of DEFAULT_FOLDERS) {
      candidates.push(...ancestors(joinPath(this.platform, root, ...rel.split("/")), 3));
    }
    for (const candidate of unique(candidates)) {
      if (await this.isCheckout(candidate)) return candidate;
    }
    return null;
  }

  async normalizeChoice(picked) {
    const candidates = [];
    for (const name of ["agentcraft", "AgentCraft", "agentcraft-main"]) {
      candidates.push(joinPath(this.platform, picked, name));
    }
    candidates.push(...ancestors(picked, 3));
    candidates.push(picked);
    for (const candidate of unique(candidates)) {
      if (await this.isCheckout(candidate)) return candidate;
    }
    return null;
  }

  remember(dir) {
    this.checkout = dir;
    this.searched = true;
    try {
      localStorage.setItem(SAVED_CHECKOUT, dir);
    } catch {}
  }

  async askForCheckout() {
    let picked;
    try {
      picked = await pickFolder({ prompt: PICK_PROMPT });
    } catch (error) {
      notify({ title: "AgentCraft", body: String(error?.message ?? error).slice(0, 500), level: "error" });
      return null;
    }
    if (!picked) return null;
    const found = await this.normalizeChoice(picked);
    if (!found) {
      notify({
        title: "AgentCraft",
        body: `No AgentCraft checkout in ${picked}. Pick the folder that contains tools/launch.ps1 and foreman/.`,
        level: "error",
        timeout: 8000,
      });
      return null;
    }
    this.remember(found);
    return found;
  }

  launch(cx) {
    if (this.busy) return;
    this.busy = true;
    this.activity = "opening";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        let dir = null;
        if (this.checkout && await this.isCheckout(this.checkout)) dir = this.checkout;
        else dir = await this.findCheckout();
        if (!dir) dir = await this.askForCheckout();
        if (!dir) return;
        this.remember(dir);
        if (!(await this.supportsHerdr(dir))) {
          notify({
            title: "AgentCraft",
            body: `This checkout does not have the Herdr backend yet: ${dir}. Use the herdr-backend branch of Davidarpires25/agentcraft, then try again.`,
            level: "error",
            timeout: 10000,
          });
          return;
        }
        this.openLauncher(dir);
        const overlay = props()?.overlay;
        if (overlay) closeOverlay(overlay);
      } catch (error) {
        notify({ title: "AgentCraft", body: String(error?.message ?? error).slice(0, 700), level: "error" });
      } finally {
        this.busy = false;
        this.activity = null;
        cx.notify();
      }
    });
  }

  choose(cx) {
    if (this.busy) return;
    this.busy = true;
    this.activity = "choosing";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.askForCheckout();
      } catch (error) {
        notify({ title: "AgentCraft", body: String(error?.message ?? error).slice(0, 700), level: "error" });
      } finally {
        this.busy = false;
        this.activity = null;
        cx.notify();
      }
    });
  }

  openLauncher(dir) {
    const platform = this.platform;
    let argv;
    if (platform === "windows") {
      argv = [
        "powershell.exe", "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass",
        "-File", joinPath(platform, dir, "tools", "launch.ps1"),
        "-Backend", "herdr", "-TimeoutSec", "1800",
      ];
    } else {
      argv = [
        "node", joinPath(platform, dir, "tools", "unix.mjs"),
        "launch", "--backend", "herdr", "--no-wait",
      ];
    }
    const here = focused();
    const hereSpace = spaces().find((space) => space.id === here?.space);
    if (hereSpace?.machine) {
      run("space.new", { name: "AgentCraft", folder: dir, argv, focus: true, machine: "" });
    } else {
      run("terminal.open", { argv, folder: dir, place: "tab", name: "AgentCraft" });
    }
    notify({
      title: "AgentCraft",
      body: "Starting the studio in the AgentCraft tab. The first run installs dependencies and downloads Minecraft.",
      level: "info",
    });
  }

  statusText() {
    if (this.busy) {
      if (this.activity === "choosing") return "Choosing a folder…";
      return "Starting the launcher…";
    }
    if (this.checkout) return "Ready";
    if (!this.searched) return "Looking for AgentCraft…";
    return "AgentCraft checkout not found";
  }

  render() {
    const t = theme();
    const busy = this.busy;
    const ready = Boolean(this.checkout);
    const dot = busy ? t.working : ready ? t.done : t.dim;
    const label = busy ? (this.activity === "choosing" ? "Choosing…" : "Opening…") : ready ? "Open world" : "Choose folder";
    const status = this.statusText();

    const left = h_flex().flex_1().min_w(0).gap(8).items_center()
      .child(image(ICON).size(18).flex_none())
      .child(div().flex_none().text_size(12).font_semibold().text_color(t.foreground).child("AgentCraft"))
      .child(h_flex().flex_1().min_w(0).gap(6).items_center()
        .child(div().size(6).flex_none().rounded(3).bg(dot))
        .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).truncate().child(status)));

    const right = h_flex().flex_none().gap(6).items_center();
    if (ready) {
      let folder = h_flex().id("agentcraft-choose").h(26).px(8).gap(5).flex_none().items_center()
        .rounded(7).text_color(t.muted)
        .child(svg(FOLDER_ICON).size(13))
        .child(div().text_size(11).child("Change"));
      if (!busy) {
        folder = folder.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_event, cx) => this.choose(cx));
      }
      right.child(folder);
    }

    let primary = h_flex().id("agentcraft-open").h(28).px(10).gap(6).flex_none().items_center()
      .rounded(8).border(1).border_color(t.border).bg(busy ? t.selected : t.raised)
      .child(svg(ready ? PLAY_ICON : FOLDER_ICON).size(ready ? 10 : 13)
        .text_color(busy ? t.working : t.accent))
      .child(div().text_size(12).text_color(busy ? t.working : t.foreground).child(label));
    if (!busy) {
      primary = primary.cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_event, cx) => this.launch(cx));
    }
    right.child(primary);

    return h_flex().id("agentcraft-launcher").size_full().items_center().justify_between().gap(10).px(8)
      .child(left)
      .child(right);
  }
}
