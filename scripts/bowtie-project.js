/*
  Projects and chain links (hfa-ds docs/design-bowtie.md: BOWTIE-PROJ, BOWTIE-UID, BOWTIE-CHAIN, BOWTIE-CRUMB).
  A project is a folder with one diagram per JSON file. All diagrams are held in memory and one is shown at a time;
  each keeps its own undo history. A consequence can link to a cause in another diagram: only the outgoing link is
  saved, incoming links are worked out from the open diagrams. Uses window.BowtieCore from bowtie-app.js.
*/
(function () {
  "use strict";
  const core = window.BowtieCore;
  if (!core) return;

  const $ = (id) => document.getElementById(id);
  const openButton = $("openFolder"), list = $("diagramList"), zipButton = $("downloadZip"), folderInput = $("open-folder-input");
  const crumbs = $("crumbs"), wrap = document.querySelector(".bowtie-wrap");

  let project = null; // { session, dir, docs: Map(file name → doc), current, extras, entries, at }

  const byName = (a, b) => a.localeCompare(b, "sv", { numeric: true });
  const names = () => [...project.docs.keys()].sort(byName);
  const title = (file) => file.replace(/\.json$/i, "");
  const stateOf = (file) => (file === project.current ? core.state() : project.docs.get(file).state);
  const isChanged = (file) => {
    const saved = file === project.current ? core.stash().saved : project.docs.get(file).saved;
    return core.fingerprint(stateOf(file)) !== saved;
  };
  const changedNames = () => names().filter(isChanged);

  // ---------- Links ----------

  const causeIn = (file, uid) => (project.docs.has(file) ? stateOf(file).left.causes.find((c) => c.uid === uid) : null);
  const linksOf = (card) => (Array.isArray(card.links) ? card.links.filter((l) => l && typeof l === "object") : []);

  /** Outgoing link → { file, cause }, or null when the target is missing. */
  function resolve(link) {
    const cause = project && causeIn(link.diagram, link.element);
    return cause ? { file: link.diagram, cause } : null;
  }

  /** The consequences in other diagrams that link to this cause. */
  function incoming(cause) {
    if (!project) return [];
    return names().filter((file) => file !== project.current).flatMap((file) =>
      stateOf(file).right.consequences
        .filter((k) => linksOf(k).some((l) => l.diagram === project.current && l.element === cause.uid))
        .map((k) => ({ file, card: k })));
  }

  /** What the link icon on a card leads to: [{ label, file, uid, broken, missing }]. */
  function targetsOf(card, kind) {
    if (kind === "cause") {
      return incoming(card).map(({ file, card: k }) => ({ file, uid: k.uid, label: `${title(file)} ${k.id}` }));
    }
    return linksOf(card).map((link) => {
      const hit = resolve(link);
      return hit
        ? { file: hit.file, uid: hit.cause.uid, label: `${title(hit.file)} ${hit.cause.id}` }
        : { broken: true, missing: link.diagram, label: `Missing target in ${title(String(link.diagram || "?"))}` };
    });
  }

  const svg = (paths) => `<svg viewBox="0 0 20 14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  const ICON = svg('<path d="M8 2.5H6a4.5 4.5 0 0 0 0 9h2M12 2.5h2a4.5 4.5 0 0 1 0 9h-2M6.5 7h7"/>');
  const BROKEN_ICON = svg('<path d="M8 2.5H6a4.5 4.5 0 0 0 0 9h2M12 2.5h2a4.5 4.5 0 0 1 0 9h-2M9 1l1.5 3M9.5 10l1.5 3"/>');

  function decorateCard(el, card, kind) {
    const targets = targetsOf(card, kind);
    let chip = el.querySelector(".link-chip");
    if (!targets.length) { chip?.remove(); return; }
    if (!chip) {
      chip = document.createElement("button");
      chip.type = "button";
      chip.className = "link-chip";
      el.appendChild(chip);
    }
    const broken = targets.every((t) => t.broken);
    const count = targets.length > 1 ? `<span>${targets.length}</span>` : "";
    const html = (broken ? BROKEN_ICON : ICON) + count;
    if (chip.dataset.html !== html) { chip.innerHTML = html; chip.dataset.html = html; }
    const what = targets.length > 1 ? `${targets.length} links: ${targets.map((t) => t.label).join(", ")}`
      : broken ? `Broken link: ${targets[0].label}` : `${kind === "cause" ? "Linked from" : "Linked to"} ${targets[0].label}`;
    chip.dataset.state = broken ? "broken" : "linked";
    chip.setAttribute("aria-label", what);
    chip.title = what;
    chip.onclick = () => activate(el, kind);
  }

  /** Follow the link of a card; with several links, choose from a list first. */
  async function activate(el, kind) {
    const s = core.state();
    const card = (kind === "cause" ? s.left.causes : s.right.consequences).find((c) => c.domId === el.id);
    const targets = card ? targetsOf(card, kind) : [];
    if (!targets.length) return;
    let target = targets[0];
    if (targets.length > 1) {
      const picked = await core.choose({
        title: `Links of ${card.id}`,
        message: "Choose where to go.",
        buttons: [...targets.map((t, i) => [String(i), t.label]), ["cancel", "Cancel"]],
        list: true,
      });
      target = targets[Number(picked)];
      if (!target || picked === "") return;
    }
    if (target.broken) {
      core.showStatus(project
        ? `The target is missing: ${target.missing} has no such cause. The link is kept.`
        : "The target is not open. Use Open folder… to follow links between diagrams.", "warning");
      return;
    }
    follow(el.id, target);
  }

  // ---------- Create and remove links ----------

  function selectedConsequence() {
    const el = core.currentCard();
    return el ? core.state().right.consequences.find((c) => c.domId === el.id) : null;
  }

  /** A dialog with the causes of the other diagrams; the ticked ones are the consequence's links (one undo step). */
  function editLinks() {
    if (!project) return;
    core.settle();
    const card = selectedConsequence();
    if (!card) { core.showStatus("Select a consequence first, then Link…", "warning"); return; }
    const uid = card.uid, existing = linksOf(card);
    const key = (l) => `${l.diagram}\n${l.element}`;
    const has = new Set(existing.map(key));

    const dlg = document.createElement("dialog");
    dlg.className = "help-dialog confirm-dialog link-dialog";
    const h = document.createElement("h2");
    h.textContent = `Link ${card.id} to causes in other diagrams`;
    dlg.appendChild(h);
    const boxes = [];
    const group = (legend, rows) => {
      if (!rows.length) return;
      const set = document.createElement("fieldset");
      const lg = document.createElement("legend");
      lg.textContent = legend;
      set.appendChild(lg);
      rows.forEach(([link, text]) => {
        const label = document.createElement("label");
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = has.has(key(link));
        const span = document.createElement("span");
        span.textContent = text;
        label.append(box, span);
        set.appendChild(label);
        boxes.push({ box, link });
      });
      dlg.appendChild(set);
    };
    names().filter((f) => f !== project.current).forEach((file) => {
      group(title(file), [...stateOf(file).left.causes].sort((a, b) => a.row - b.row)
        .map((c) => [{ diagram: file, element: c.uid }, `${c.id}  ${c.description}`]));
    });
    group("Broken links", existing.filter((l) => !resolve(l)).map((l) => [l, `Missing target in ${l.diagram}`]));
    if (!boxes.length) { core.showStatus("The project has no other diagram with causes.", "warning"); return; }

    const row = document.createElement("div");
    row.className = "confirm-actions";
    [["cancel", "Cancel"], ["ok", "OK"]].forEach(([value, label]) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "action-btn";
      b.textContent = label;
      b.addEventListener("click", () => dlg.close(value));
      row.appendChild(b);
    });
    dlg.appendChild(row);
    dlg.addEventListener("keydown", (e) => e.stopPropagation());
    dlg.addEventListener("click", (e) => e.stopPropagation());
    dlg.addEventListener("close", () => {
      dlg.remove();
      if (dlg.returnValue !== "ok") return;
      const wanted = boxes.filter((x) => x.box.checked).map((x) => x.link);
      const keys = new Set(wanted.map(key));
      // Links that stay keep their place; new ones are added at the end.
      const next = [...existing.filter((l) => keys.has(key(l))), ...wanted.filter((l) => !has.has(key(l)))];
      core.commit((s) => {
        const target = s.right.consequences.find((c) => c.uid === uid);
        if (!target) return;
        if (next.length) target.links = next;
        else delete target.links;
      });
      core.select($(card.domId));
    });
    document.body.appendChild(dlg);
    dlg.showModal();
    dlg.querySelector("input")?.focus();
  }

  /** The Link… command is in the panel head only while a project is open. */
  const linkButton = document.createElement("button");
  linkButton.type = "button";
  linkButton.className = "action-btn";
  linkButton.id = "linkConsequence";
  linkButton.dataset.action = "linkConsequence";
  linkButton.dataset.shortcut = "k";
  linkButton.setAttribute("aria-keyshortcuts", "K");
  linkButton.setAttribute("aria-label", "Link consequence");
  linkButton.title = "Link the selected consequence to a cause in another diagram";
  linkButton.innerHTML = '<span class="btn-label">Lin<span class="ul">k</span>…</span>';
  linkButton.addEventListener("click", () => editLinks());

  // ---------- Showing diagrams, breadcrumb and browser history (BOWTIE-CRUMB) ----------

  /** Keep the current diagram (with its undo history) and show another one of the project. */
  function show(file) {
    if (file === project.current || !project.docs.has(file)) return;
    Object.assign(project.docs.get(project.current), core.stash());
    project.current = file;
    core.restore(project.docs.get(file));
  }

  const entry = () => project.entries[project.at];
  const last = (trail) => trail[trail.length - 1];

  /** Remember selection and scroll position of the diagram being left. */
  function remember(selected) {
    const trail = entry().trail.slice();
    const card = selected || core.currentCard()?.id || null;
    trail[trail.length - 1] = { ...last(trail), view: { card, left: wrap.scrollLeft, top: wrap.scrollTop } };
    entry().trail = trail;
  }

  /** Show the last step of the current entry, as it was left (or with the link target selected). */
  function showEntry() {
    const step = last(entry().trail);
    show(step.file);
    const s = core.state();
    // As it was left; the first time, the target of the link that led here.
    const card = step.view
      ? step.view.card
      : [...s.left.causes, ...s.right.consequences].find((c) => c.uid === step.uid)?.domId;
    const el = card ? $(card) : null;
    core.select(el);
    if (step.view) { wrap.scrollLeft = step.view.left; wrap.scrollTop = step.view.top; }
    else el?.scrollIntoView({ block: "center", inline: "center" });
    refresh();
  }

  function goTo(trail) {
    project.entries = project.entries.slice(0, project.at + 1);
    project.entries.push({ trail });
    project.at += 1;
    try { history.pushState({ bowtie: project.session, at: project.at }, ""); } catch (_) { /* the breadcrumb still works */ }
    showEntry();
  }

  function follow(sourceCard, target) {
    core.settle();
    core.select($(sourceCard));
    remember(sourceCard);
    goTo([...entry().trail, { file: target.file, uid: target.uid }]);
  }

  /** A diagram picked in the list starts a new path. */
  function open(file) {
    if (file === project.current) return;
    core.settle();
    remember();
    goTo([{ file }]);
  }

  /** A breadcrumb step goes back as far as the browser's Back button would. */
  function back(steps) {
    const to = project.at - steps;
    if (to < 0) return;
    if (history.state?.bowtie === project.session) history.go(-steps);
    else move(to);
  }

  function move(at) {
    core.settle();
    remember();
    project.at = at;
    showEntry();
  }

  window.addEventListener("popstate", (evt) => {
    if (!project || evt.state?.bowtie !== project.session || !project.entries[evt.state.at]) return;
    document.querySelectorAll("dialog[open]").forEach((d) => d.close());
    move(evt.state.at);
  });

  // ---------- Title bar and panel head ----------

  function renderCrumbs() {
    crumbs.hidden = !project;
    crumbs.replaceChildren();
    if (!project) return;
    const trail = entry().trail;
    trail.forEach((step, i) => {
      if (i) {
        const sep = document.createElement("span");
        sep.className = "sep";
        sep.setAttribute("aria-hidden", "true");
        sep.textContent = "›";
        crumbs.appendChild(sep);
      }
      const current = i === trail.length - 1;
      const el = document.createElement(current ? "span" : "button");
      el.textContent = title(step.file);
      if (current) el.setAttribute("aria-current", "page");
      else {
        el.type = "button";
        el.className = "crumb";
        el.addEventListener("click", () => back(trail.length - 1 - i));
      }
      crumbs.appendChild(el);
    });
  }

  function renderList() {
    list.hidden = !project;
    zipButton.hidden = !project || !!project.dir;
    if (!project) linkButton.remove();
    else if (!linkButton.isConnected) $("linkBar").before(linkButton);
    if (!project) { list.replaceChildren(); return; }
    const options = names().map((file) => {
      const o = document.createElement("option");
      o.value = file;
      o.textContent = isChanged(file) ? `${title(file)} •` : title(file);
      return o;
    });
    list.replaceChildren(...options);
    list.value = project.current;
  }

  function refresh() {
    renderList();
    renderCrumbs();
  }

  // ---------- Opening a folder ----------

  async function readFolder(dir) {
    const files = [];
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === "file" && /\.json$/i.test(name)) files.push({ name, handle, text: await (await handle.getFile()).text() });
    }
    return files;
  }

  async function mayReplace() {
    core.settle();
    return !window.BowtieEditor.hasUnsavedChanges() || core.askAboutUnsaved("Opening a folder replaces what is open.");
  }

  async function openFolder() {
    if (!(await mayReplace())) return;
    if (window.showDirectoryPicker) {
      try {
        const dir = await window.showDirectoryPicker({ mode: "readwrite" });
        load(await readFolder(dir), dir);
        return;
      } catch (err) {
        if (err.name === "AbortError") return; // cancelled
        console.warn("Folder access was refused; reading the folder instead.", err);
      }
    }
    folderInput.click(); // reads the folder; changes are saved as downloads
  }

  folderInput.addEventListener("change", async () => {
    // Only the files directly in the folder.
    const chosen = [...folderInput.files].filter((f) => /\.json$/i.test(f.name) && (f.webkitRelativePath || f.name).split("/").length <= 2);
    const files = await Promise.all(chosen.map(async (f) => ({ name: f.name, text: await f.text() })));
    folderInput.value = "";
    load(files, null);
  });

  /** The diagrams in the files. Other JSON is left alone; a file that cannot be read is named, and the rest open. */
  function parse(files) {
    const docs = new Map(), extras = [], failed = [];
    files.forEach((f) => {
      let raw;
      try { raw = JSON.parse(f.text); } catch (_) { failed.push(f.name); extras.push(f); return; }
      if (!raw || typeof raw !== "object" || !raw.topEvent || !raw.left || !raw.right) { extras.push(f); return; }
      try {
        const state = core.deserialize(raw);
        if (core.validate(state).errors.length) throw new Error("invalid diagram");
        const complete = !!raw.uid && [...state.left.causes, ...state.left.barriers, ...state.right.consequences, ...state.right.barriers].every((x) => x.uid);
        core.prepare(state);
        // A file without ids gets them now; it counts as changed, so that the next Save writes them.
        docs.set(f.name, { state, history: null, historyIndex: 0, saved: complete ? core.fingerprint(state) : "", handle: f.handle, disk: f.text });
      } catch (err) {
        console.warn(`${f.name}: ${err.message}`);
        failed.push(f.name);
        extras.push(f);
      }
    });
    return { docs, extras, failed };
  }

  /** Copied files have the same uid as the original. The copy gets new ids only if the user agrees. */
  async function separateCopies() {
    const seen = new Map(), copies = [];
    // The shortest name is taken as the original ("a.json" before "a copy.json").
    names().sort((a, b) => a.length - b.length || byName(a, b)).forEach((file) => {
      const uid = stateOf(file).uid;
      if (seen.has(uid)) copies.push([file, seen.get(uid)]);
      else seen.set(uid, file);
    });
    if (!copies.length) return;
    const answer = await core.choose({
      title: "Copied diagrams",
      message: `${copies.map(([copy, original]) => `${copy} has the same ids as ${original}.`).join("\n")}\nGive the copies new ids? Links keep pointing to the originals.`,
      buttons: [["keep", "Keep as they are"], ["new", "Give new ids"]],
    });
    if (answer !== "new") return;
    copies.forEach(([file]) => {
      const s = stateOf(file);
      delete s.uid;
      [...s.left.causes, ...s.left.barriers, ...s.right.consequences, ...s.right.barriers].forEach((x) => { delete x.uid; });
      core.ensureUids(s);
    });
    core.restore(project.docs.get(project.current));
  }

  /** A link to a file that is gone (renamed) is repaired if another diagram has the cause. */
  function repairLinks() {
    names().forEach((file) => {
      stateOf(file).right.consequences.forEach((k) => linksOf(k).forEach((link) => {
        if (project.docs.has(link.diagram)) return;
        const hit = names().find((f) => causeIn(f, link.element));
        if (hit) link.diagram = hit;
      }));
    });
  }

  async function load(files, dir) {
    files.sort((a, b) => byName(a.name, b.name));
    const { docs, extras, failed } = parse(files);
    if (!docs.size) {
      core.showStatus(failed.length ? `No diagram could be read. Not readable: ${failed.join(", ")}` : "The folder has no bowtie diagrams.", "warning");
      return;
    }
    const current = [...docs.keys()].sort(byName)[0];
    project = { session: core.newUid(), dir, docs, current, extras, entries: [{ trail: [{ file: current }] }], at: 0 };
    core.restore(docs.get(current));
    window.BowtieAssist?.clear?.();
    await separateCopies();
    repairLinks();
    core.restore(docs.get(project.current));
    try { history.replaceState({ bowtie: project.session, at: 0 }, ""); } catch (_) { /* file pages in some browsers */ }
    refresh();
    core.showStatus(failed.length
      ? `Opened ${docs.size} diagrams. Not readable: ${failed.join(", ")}`
      : `Opened ${docs.size} diagram${docs.size === 1 ? "" : "s"}.`, failed.length ? "warning" : "info");
  }

  function close() {
    if (!project) return;
    project = null;
    refresh();
  }

  // ---------- Saving ----------

  function setSaved(file, text) {
    const value = core.fingerprint(stateOf(file));
    project.docs.get(file).saved = value;
    project.docs.get(file).disk = text;
    if (file === project.current) core.markSaved(value);
  }

  /** Write the changed files only. Returns false if something that should have been saved was not. */
  async function save() {
    core.settle();
    const changed = changedNames();
    if (!changed.length) { core.showStatus("Nothing to save: no file has changed."); return true; }
    const written = [], failed = [];
    for (const file of changed) {
      const doc = project.docs.get(file);
      const text = core.fileText(stateOf(file));
      try {
        if (!project.dir) core.download(new Blob([text], { type: "application/json" }), file);
        else {
          doc.handle ||= await project.dir.getFileHandle(file, { create: true });
          // Another program (git, an editor) may have changed the file since it was read.
          const onDisk = await (await doc.handle.getFile()).text();
          if (onDisk !== doc.disk) {
            const answer = await core.choose({
              title: "Changed outside Bowtie",
              message: `${file} has changed on disk since it was opened. Overwrite it?`,
              buttons: [["overwrite", "Overwrite"], ["skip", "Skip"]],
            });
            if (answer !== "overwrite") { failed.push(file); continue; }
          }
          const out = await doc.handle.createWritable();
          await out.write(text);
          await out.close();
        }
        setSaved(file, text);
        written.push(file);
      } catch (err) {
        console.warn(`${file}: ${err.message}`);
        failed.push(file);
      }
    }
    renderList();
    const verb = project.dir ? "Saved" : "Downloaded";
    core.showStatus([written.length ? `${verb} ${written.join(", ")}` : "", failed.length ? `Not saved: ${failed.join(", ")}` : ""].filter(Boolean).join(". "),
      failed.length ? "warning" : "info");
    return !failed.length;
  }

  // ---------- Zip (stored, without compression; for browsers without folder access) ----------

  const CRC = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (bytes) => (bytes.reduce((c, b) => CRC[(c ^ b) & 255] ^ (c >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;

  function zip(files) {
    const enc = new TextEncoder(), parts = [], directory = [];
    const le = (...pairs) => {
      const out = new Uint8Array(pairs.reduce((n, [, size]) => n + size, 0));
      const view = new DataView(out.buffer);
      let at = 0;
      pairs.forEach(([value, size]) => { if (size === 2) view.setUint16(at, value, true); else view.setUint32(at, value, true); at += size; });
      return out;
    };
    let offset = 0;
    files.forEach(([name, text]) => {
      const n = enc.encode(name), data = enc.encode(text), crc = crc32(data);
      // 0x0800: the name is UTF-8. 0x21: 1980-01-01, so that no time stamp is stored.
      const common = [[20, 2], [0x0800, 2], [0, 2], [0, 2], [0x21, 2], [crc, 4], [data.length, 4], [data.length, 4], [n.length, 2], [0, 2]];
      const local = le([0x04034b50, 4], ...common);
      parts.push(local, n, data);
      directory.push(le([0x02014b50, 4], [20, 2], ...common, [0, 2], [0, 2], [0, 2], [0, 4], [offset, 4]), n);
      offset += local.length + n.length + data.length;
    });
    const size = directory.reduce((s, p) => s + p.length, 0);
    const end = le([0x06054b50, 4], [0, 2], [0, 2], [files.length, 2], [files.length, 2], [size, 4], [offset, 4], [0, 2]);
    return new Blob([...parts, ...directory, end], { type: "application/zip" });
  }

  function downloadZip() {
    core.settle();
    const diagrams = names().map((file) => [file, core.fileText(stateOf(file))]);
    core.download(zip([...diagrams, ...project.extras.map((f) => [f.name, f.text])]), "bowtie-project.zip");
    diagrams.forEach(([file, text]) => setSaved(file, text));
    renderList();
  }

  // ---------- Wiring ----------

  openButton.addEventListener("click", openFolder);
  zipButton.addEventListener("click", downloadZip);
  list.addEventListener("change", () => open(list.value));
  list.addEventListener("keydown", (evt) => evt.stopPropagation()); // arrows and letters belong to the list, not the diagram

  document.addEventListener("keydown", (evt) => {
    if (evt.key.toLowerCase() !== "o" || evt.metaKey || evt.ctrlKey || evt.altKey || evt.shiftKey) return;
    if (document.activeElement?.isContentEditable || document.querySelector("dialog[open]")) return;
    const el = core.currentCard();
    if (!el?.querySelector(".link-chip")) return;
    evt.preventDefault();
    activate(el, el.dataset.kind);
  });

  window.addEventListener("beforeunload", (evt) => {
    if (!project || !changedNames().length) return;
    evt.preventDefault();
    evt.returnValue = "";
  });

  Object.assign(core.hooks, {
    decorateCard,
    rendered: () => { if (project) renderList(); },
    editLinks,
    isProject: () => !!project,
    projectChanged: () => changedNames().length > 0,
    saveProject: save,
    closeProject: close,
  });

  window.BowtieProject = {
    isOpen: () => !!project,
    current: () => project?.current || null,
    diagrams: () => (project ? names() : []),
    changed: () => (project ? changedNames() : []),
  };
})();
