# AgentCraft

A launcher for the AgentCraft Minecraft studio, floating over your Herdr window. It finds the AgentCraft checkout on this computer, remembers it, and opens a tab that runs the launcher with the Herdr backend, so the studio shows the agents already running in Herdr. It never hard-codes a checkout path: pick the folder once, or let it find one from the focused terminal.

![AgentCraft](preview.png)

## What you see

A frameless floating bar, 400 by 38, centred at the top of the window, 100 below the top edge. The same view can be a 38px top block in a layout. Left to right: an 18px grass-block icon; `AgentCraft` in 12px semibold; a 6px status dot; the status in 11px dim; then, on the right, a 26px **Change** button with a folder icon when a checkout is known, and a 28px primary button with a play icon and **Open world** (or a folder icon and **Choose folder** before one is found). Buttons use Herdr's theme (`raised`, `hover`, `border`, `foreground`, `accent`); the bar has no background or frame. The status is `Looking for AgentCraft…` while it searches, `Ready` when it has a checkout, `AgentCraft checkout not found` when it doesn't, and `Opening…` / `Choosing…` while a button is busy. The command palette entry is **AgentCraft**, with words `minecraft mundo abrir open world studio agents herdr`.

## How it behaves

- **Finding the checkout.** In order: the path saved in Herdr's `localStorage` (`agentcraft.checkout`); the focused terminal's folder and up to seven parents; the folders of every pane in a local tab; the folders of local spaces; then common folders under home (`~/AgentCraft`, `~/agentcraft`, `~/OneDrive/Desktop/AgentCraft/agentcraft`, and a few more). A folder counts only if `tools/launch.ps1` contains both `AgentCraft` and `Foreman`. The first match wins.
- **Choosing one.** **Choose folder** (or **Change**) opens Herdr's native folder picker. It accepts the checkout itself or a parent: it checks `agentcraft`, `AgentCraft` and `agentcraft-main` below the pick, then up to three parents. A valid pick is saved; an invalid one shows a notification with the path and the reason, and nothing launches.
- **Opening the world.** **Open world** first checks that the checkout's `tools/launch.ps1` mentions `herdr`. If it does not, it shows a notification with the path and opens nothing. Otherwise it opens a tab named `AgentCraft` in the current space (or a new space on this computer when the focused space lives on another Herdr machine), with the checkout as its folder. Windows runs `powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File <checkout>\tools\launch.ps1 -Backend herdr -TimeoutSec 1800`; macOS and Linux run `node <checkout>/tools/unix.mjs launch --backend herdr --no-wait`. The popup closes, and a notification says the studio is starting. A busy guard stops a second click until the launch call returns.
- **The bar is read-only.** It reads `tools/launch.ps1` and writes only the saved path to `localStorage`. It does not touch agents, tasks, repos, layouts or settings. It makes no network requests.
- **No progress in the bar.** The launcher's output and the first-run install (npm, Gradle, Minecraft/Fabric) are in the `AgentCraft` tab; the bar only reports that it opened it.

## Built from

- One mod, `mods/agentcraft-world/`, no layout. `mod.json`: `{ "place": "top", "size": 38, "title": "AgentCraft" }`, with a `popup` overlay at `top`, offset `100`, `400` by `38`, `frame: "none"`, and the palette entry above.
- `main.js`: the view (`gpui-kit` `View`, `div`, `image`, `svg`; `gpui-base` `h_flex`) and the launcher. Herdr functions: `checking`, `window`, `focused`, `spaces`, `panes`, `home`, `props`, `readTextFile`, `pickFolder`, `localStorage`, `run`, `notify`, `closeOverlay`, `theme`. Commands: `terminal.open`, `space.new`.
- **Art**: `icon.svg` (grass block), `folder.svg`, `play.svg`.
- **Programs**: the mod starts `powershell.exe` with the checkout's `tools/launch.ps1` on Windows, or `node` with `tools/unix.mjs` on macOS and Linux. It runs nothing else.
- **Shared key**: `agentcraft.checkout` in Herdr's `localStorage`. There is no generated file and no path baked into the mod.
- **Platforms**: Windows, macOS and Linux. The checkout must be on the computer running Herdr; a remote space gets a new local space.

## Watch out

- **The checkout must have the Herdr backend.** The mod launches `--backend herdr` and refuses checkouts whose `tools/launch.ps1` does not mention `herdr`. Upstream `main` does not include the backend yet, so clone or check out the `herdr-backend` branch: `git clone -b herdr-backend https://github.com/Davidarpires25/agentcraft.git`, or pull that branch into your checkout. Once the backend is merged upstream, any current checkout works.
- **The first launch is slow.** The launcher installs Node dependencies (`npm ci`), then downloads Gradle, Minecraft and Fabric on first use. Node 22+, Java 25, git and Minecraft Java Edition are needed. The tab must stay open to see the output.
- **macOS/Linux uses `--no-wait`.** `tools/unix.mjs` has a hard 10-minute wait for the dev port; a first Gradle build can exceed it. The mod does not wait, so the tab keeps the launcher's output.
- **The bar is frameless.** It floats over the window; terminal text under it can show through. It closes when you click outside or press Esc; reopen it from the palette. In a layout it is a 38px top block, not a popup.
- **Remote spaces.** The checkout is local, so the mod opens a new local space instead of running on the focused remote machine.
- **No status of the game.** The bar says the launcher tab opened, not that Minecraft finished loading. Watch the tab.
- **The Herdr bridge needs `hc`.** The `herdr` backend observes Herdr Core; `hc` must be on `PATH` or `AGENTCRAFT_HERDR_PATH` must point to it. The mod does not check this.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/agentcraft-world` passes.
- Opening **AgentCraft** from the palette shows the bar; with a checkout at a known path it says `Ready` and shows **Change** and **Open world**.
- With no saved path and no checkout under the searched folders, it says `AgentCraft checkout not found` and **Choose folder** opens the picker.
- Picking a parent such as `...\AgentCraft` resolves `...\AgentCraft\agentcraft`; picking an unrelated folder shows the notification and leaves the bar as it was.
- **Open world** opens a tab named `AgentCraft` at the checkout; on Windows it runs the PowerShell launcher with `-Backend herdr`, and on macOS/Linux the Node launcher with `--backend herdr --no-wait`.
- With a checkout whose `tools/launch.ps1` has no `herdr`, **Open world** shows the notification and opens no tab.
- The saved path survives a Herdr restart; **Change** selects another checkout.
- `herdr-app check` does not read files or write settings; `status` shows no errors.
