/**
 * The folder picker: walk your folders inside the app (click a folder to go in, Up or a breadcrumb to
 * go back) and choose one. The Rust side lists the folders (`list_dirs`); git projects are marked.
 */
import { invoke } from "@tauri-apps/api/core";
import { h } from "./dom.ts";
import { crumbs, filterFolders } from "./view.ts";

interface Folder {
  name: string;
  path: string;
  git: boolean;
}
interface Listing {
  path: string;
  parent: string | null;
  home: string;
  folders: Folder[];
}

/** Opens the picker at `start` (home when blank). Resolves to the chosen folder, or null if cancelled. */
export function pickFolder(start: string | null): Promise<string | null> {
  const dlg = document.getElementById("folder-picker") as HTMLDialogElement;
  let listing: Listing | null = null;
  let hidden = false;
  let request = 0;

  const crumbBar = h("nav", { class: "crumbs", dataset: { e2e: "folder-crumbs" } });
  const filter = h("input", { class: "filter", placeholder: "Type to filter; Enter opens the only match", dataset: { e2e: "folder-filter" } });
  const list = h("div", { class: "folder-list", dataset: { e2e: "folder-list" }, role: "listbox" });
  const chosen = h("code", { class: "chosen", dataset: { e2e: "folder-path" } });
  const up = h("button", { type: "button", class: "small", title: "The folder above", dataset: { e2e: "folder-up" }, onclick: () => listing?.parent && void go(listing.parent) }, "↑ Up");
  const homeBtn = h("button", { type: "button", class: "small", dataset: { e2e: "folder-home" }, onclick: () => void go(listing?.home ?? null) }, "⌂ Home");
  const hiddenBox = h("input", {
    type: "checkbox",
    dataset: { e2e: "folder-hidden" },
    onchange: () => {
      hidden = hiddenBox.checked;
      void go(listing?.path ?? start);
    },
  });

  function render(): void {
    if (listing === null) return;
    const l = listing;
    crumbBar.replaceChildren(...crumbs(l.path).map((c, i, all) => h("button", { type: "button", class: `crumb ${i === all.length - 1 ? "here" : ""}`, dataset: { crumb: c.path }, onclick: () => void go(c.path) }, c.name)));
    chosen.textContent = l.path;
    up.disabled = l.parent === null;
    const shown = filterFolders(l.folders, filter.value);
    list.replaceChildren(
      ...(shown.length === 0
        ? [h("p", { class: "empty" }, l.folders.length === 0 ? "No folders in here. You can still choose this one." : "No folder matches.")]
        : shown.map((f) =>
            h(
              "button",
              { type: "button", class: "folder", role: "option", dataset: { dir: f.path }, title: f.path, onclick: () => void go(f.path) },
              h("span", { class: "icon", "aria-hidden": "true" }, "📁"),
              h("span", { class: "name" }, f.name),
              f.git ? h("span", { class: "badge git", title: "a git repository" }, "git") : null,
            ),
          )),
    );
  }

  async function go(path: string | null): Promise<void> {
    const mine = ++request;
    list.classList.add("loading");
    try {
      const next = await invoke<Listing>("list_dirs", { path, hidden });
      if (mine !== request) return;
      listing = next;
      filter.value = "";
      render();
      list.scrollTop = 0;
    } catch (err) {
      if (mine !== request) return;
      // Stay where we were and say why (a folder we may not read, say).
      list.prepend(h("p", { class: "error" }, String(err)));
    } finally {
      if (mine === request) list.classList.remove("loading");
    }
  }

  filter.addEventListener("input", render);
  filter.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const only = listing ? filterFolders(listing.folders, filter.value) : [];
    if (only.length === 1) void go(only[0]!.path);
  });

  return new Promise((resolve) => {
    let result: string | null = null;
    dlg.replaceChildren(
      h(
        "div",
        { class: "dialog picker" },
        h("h2", {}, "Choose a folder"),
        h("div", { class: "picker-bar" }, homeBtn, up, crumbBar),
        filter,
        list,
        h(
          "div",
          { class: "picker-foot" },
          h("label", { class: "check" }, hiddenBox, " Show hidden folders"),
          h("div", { class: "row end" },
            h("button", { type: "button", onclick: () => dlg.close() }, "Cancel"),
            h("button", { type: "button", class: "primary", dataset: { e2e: "folder-choose" }, onclick: () => ((result = listing?.path ?? null), dlg.close()) }, "Choose this folder"),
          ),
        ),
        h("div", { class: "muted small" }, "Choosing: ", chosen),
      ),
    );
    dlg.addEventListener("close", () => resolve(result), { once: true });
    dlg.showModal();
    filter.focus();
    void go(start !== null && start.trim() !== "" ? start : null).then(() => {
      // A typed path that does not exist: start at home instead.
      if (listing === null) void go(null);
    });
  });
}
