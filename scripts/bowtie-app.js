(function () {
  const bowtie = document.getElementById("bowtie");
  const bowtieWrap = document.querySelector(".bowtie-wrap");
  const zoneLeft = document.getElementById("zone-left");
  const zoneCenter = document.getElementById("zone-center");
  const zoneRight = document.getElementById("zone-right");
  const connectorsSvg = bowtie.querySelector(".connectors-svg");

  let spacePanArmed = false;
  let isPanning = false;
  let panLast = { x: 0, y: 0 };
  let ignoreClickAfterPan = false;

  let state = null;
  // selectedBarrierIds: barriers selected with Shift+click (as in the STPA workbench), moved together with ←/→.
  const ui = { activeBarrierId: null, selectedIds: new Set(), selectionAnchorId: null, selectedBarrierIds: new Set() };
  let selectedFocusDomId = null;
  let editSession = null;
  let blurNavigation = null; // 'tab' | 'apply' | 'cancel'
  let linkModeSnapshot = null; // { barrierId, protects, everLinked, barrierCols }
  let selectionLayoutSnapshot = null; // { side, rows }
  let selectionLayoutDirty = false;

  const connectors = [];

  // ---------- Text helpers ----------

  // The viewable text of a block is capped at 100 characters; three dots show that it is capped. The full text is kept and shown while editing.
  const MAX_VISIBLE_CHARS = 100;
  // A block's text is at most MAX_TEXT_CHARS long; from WARN_TEXT_CHARS a warning recommends a reference to another document.
  const MAX_TEXT_CHARS = 300;
  const WARN_TEXT_CHARS = 240;
  // ... and at 5 lines, so that a text of many short lines cannot make a block taller than the window.
  const MAX_VISIBLE_LINES = 5;
  function truncateDescription(description) {
    let shown = description.length > MAX_VISIBLE_CHARS ? description.substring(0, MAX_VISIBLE_CHARS) : description;
    const lines = shown.split("\n");
    if (lines.length > MAX_VISIBLE_LINES) shown = lines.slice(0, MAX_VISIBLE_LINES).join("\n");
    return shown === description ? description : shown.trimEnd() + "...";
  }

  function readEditableText(el) {
    return (el.innerText ?? el.textContent ?? "").replace(/\r\n?/g, "\n");
  }

  function writeEditableText(el, text) {
    el.textContent = text;
  }

  function applyDescriptionTruncation(el, full) {
    const value = full ?? el.dataset.full ?? readEditableText(el);
    el.dataset.full = value;
    writeEditableText(el, truncateDescription(value));
  }

  function fitBarrierDescription(el, { respectFocus = true } = {}) {
    if (!el || !el.closest(".barrier")) return;
    if (respectFocus && el === document.activeElement) return;
    const capped = truncateDescription(el.dataset.full || readEditableText(el));
    writeEditableText(el, capped);
    if (el.scrollHeight <= el.clientHeight + 1) return;

    let lo = 0;
    let hi = capped.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      writeEditableText(el, capped.slice(0, mid).trimEnd() + "...");
      if (el.scrollHeight <= el.clientHeight + 1) lo = mid;
      else hi = mid - 1;
    }
    writeEditableText(el, lo > 0 ? capped.slice(0, lo).trimEnd() + "..." : "...");
  }

  function fitAllBarrierDescriptions() {
    document.querySelectorAll(".barrier .desc-text").forEach((el) => fitBarrierDescription(el));
  }

  // A barrier's width follows its text (CSS min-content), so typing can move
  // the columns without resizing a zone. Keep the connectors attached.
  const barrierResizeObserver = new ResizeObserver(() => {
    if (printing) return;
    fitAllBarrierDescriptions();
    positionAllConnectors();
  });

  // ---------- Grid placement ----------

  function applyPlacement(el, row, col, rowSpan) {
    const r = row ?? Number(el.dataset.row || 1);
    const c = col ?? Number(el.dataset.col || 1);
    const span = rowSpan ?? Number(el.dataset.rowSpan || 1);
    el.dataset.row = String(r);
    el.dataset.col = String(c);
    el.dataset.rowSpan = String(span);
    el.style.gridRow = span > 1 ? `${r} / span ${span}` : String(r);
    el.style.gridColumn = String(c);
  }

  function rebuildLeftGrid(left) {
    zoneLeft.style.gridTemplateRows = `repeat(${left.rows}, 1fr)`;
    zoneLeft.style.gridTemplateColumns =
      `minmax(200px, 1fr) ${"min-content ".repeat(left.barrierCols)}`.trim();
  }

  function rebuildRightGrid(right) {
    zoneRight.style.gridTemplateRows = `repeat(${right.rows}, 1fr)`;
    zoneRight.style.gridTemplateColumns =
      `${"min-content ".repeat(right.barrierCols)}minmax(200px, 1fr)`.trim();
  }

  // ---------- Pure layout ----------

  function computeContiguousRuns(sortedRows) {
    const runs = [];
    let start = null;
    let prev = null;
    sortedRows.forEach((row) => {
      if (start === null) {
        start = row;
      } else if (row !== prev + 1) {
        runs.push([start, prev]);
        start = row;
      }
      prev = row;
    });
    if (start !== null) runs.push([start, prev]);
    return runs;
  }

  function computeBarrierSegments(barrier, leaves) {
    if (!barrier.everLinked) {
      return barrier.authoredSegments.map((seg) => ({ ...seg }));
    }

    const rows = [
      ...new Set(
        barrier.protects
          .map((idTagId) => leaves.find((leaf) => leaf.idTagId === idTagId))
          .filter(Boolean)
          .map((leaf) => leaf.row)
      ),
    ].sort((a, b) => a - b);

    if (!rows.length) {
      return [{ row: 1, rowSpan: 1 }];
    }

    return computeContiguousRuns(rows).map(([start, end]) => ({
      row: start,
      rowSpan: end - start + 1,
    }));
  }

  function segmentsForRender(barrier, leaves) {
    if (ui.activeBarrierId === barrier.barrierId) {
      return barrier.authoredSegments.map((seg) => ({ ...seg }));
    }
    return computeBarrierSegments(barrier, leaves);
  }

  // ---------- Hydrate (inferProtectionsFromRows lives here only) ----------

  function inferProtectionsFromRows(segments, zone, kind) {
    const rows = new Set();
    segments.forEach((seg) => {
      for (let r = seg.row; r < seg.row + seg.rowSpan; r++) rows.add(r);
    });

    return Array.from(rows)
      .map((row) => zone.querySelector(`.card[data-kind="${kind}"][data-row="${row}"]`))
      .filter(Boolean)
      .map((card) => card.querySelector('[data-role="id"]'))
      .filter(Boolean)
      .map((idTag) => idTag.id);
  }

  function inferProtectionsFromLeaves(segments, leaves) {
    const rows = new Set();
    segments.forEach((seg) => {
      for (let r = seg.row; r < seg.row + seg.rowSpan; r++) rows.add(r);
    });
    return Array.from(rows)
      .map((row) => leaves.find((leaf) => leaf.row === row))
      .filter(Boolean)
      .map((leaf) => leaf.idTagId);
  }

  function parseCard(cardEl, kind) {
    const idTag = cardEl.querySelector('[data-role="id"]');
    const desc = cardEl.querySelector('[data-role="description"]');
    const id = idTag ? readEditableText(idTag) : cardEl.id.replace(/^c-/, "");
    return {
      id,
      domId: cardEl.id,
      idTagId: idTag ? idTag.id : `id-${id}`,
      description: desc ? readEditableText(desc) : "",
      row: Number(cardEl.dataset.row || 1),
      connectorTarget: idTag?.dataset.target || "id-TE",
    };
  }

  function parseBarrierGroup(segments, zone, kind) {
    segments.sort(
      (a, b) =>
        Number(a.dataset.row) - Number(b.dataset.row) ||
        Number(a.dataset.col) - Number(b.dataset.col)
    );
    const primary = segments[0];
    const idTag = primary.querySelector('[data-role="id"]');
    const desc = primary.querySelector('[data-role="description"]');
    const barrierId = primary.dataset.barrierId || primary.id.replace(/^b-/, "");
    const everLinked = segments.some((seg) => seg.dataset.protects !== undefined);

    const authoredSegments = segments.map((seg) => ({
      row: Number(seg.dataset.row),
      rowSpan: Number(seg.dataset.rowSpan || 1),
      domId: seg.id,
      idTagId: seg.querySelector('[data-role="id"]')?.id,
    }));

    let protects = everLinked
      ? (primary.dataset.protects || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : inferProtectionsFromRows(authoredSegments, zone, kind);

    return {
      barrierId,
      id: idTag ? readEditableText(idTag) : barrierId.toUpperCase(),
      description: desc ? readEditableText(desc) : "",
      col: Number(primary.dataset.col),
      strength: primary.dataset.strength || "Normal",
      status: primary.dataset.status || "Unknown",
      protects,
      everLinked,
      authoredSegments,
    };
  }

  function hydrateBarriers(zone, kind) {
    const groups = new Map();
    zone.querySelectorAll(".barrier").forEach((seg) => {
      const barrierId = seg.dataset.barrierId || seg.id.replace(/^b-/, "");
      if (!groups.has(barrierId)) groups.set(barrierId, []);
      groups.get(barrierId).push(seg);
    });
    return Array.from(groups.values()).map((segments) => parseBarrierGroup(segments, zone, kind));
  }

  function maxSeqFromIds(prefix, items) {
    let max = 0;
    items.forEach((item) => {
      const match = item.id.match(new RegExp(`^${prefix}(\\d+)$`, "i"));
      if (match) max = Math.max(max, Number(match[1]));
    });
    return max;
  }

  function hydrateFromDom() {
    const causes = Array.from(zoneLeft.querySelectorAll('.card[data-kind="cause"]')).map((el) =>
      parseCard(el, "cause")
    );
    const consequences = Array.from(zoneRight.querySelectorAll('.card[data-kind="consequence"]')).map(
      (el) => parseCard(el, "consequence")
    );
    const leftBarriers = hydrateBarriers(zoneLeft, "cause");
    const rightBarriers = hydrateBarriers(zoneRight, "consequence");

    const leftRows = causes.length ? Math.max(...causes.map((c) => c.row)) : 1;
    const rightRows = consequences.length ? Math.max(...consequences.map((c) => c.row)) : 1;
    const leftBarrierCols = leftBarriers.length
      ? Math.max(...leftBarriers.map((b) => b.col)) - 1
      : 0;
    const rightBarrierCols = rightBarriers.length
      ? Math.max(...rightBarriers.map((b) => b.col))
      : 0;

    const hazardRoot = document.querySelector(".hazard");
    const topEventRoot = document.querySelector(".top-event");
    const hazardDesc = hazardRoot?.querySelector('[data-role="description"]');
    const topEventDesc = topEventRoot?.querySelector('[data-role="description"]');
    const hazardIdEl = hazardRoot?.querySelector("[id^='id-']") || document.getElementById("id-HZ");
    const topEventIdEl = topEventRoot?.querySelector("[id^='id-']") || document.getElementById("id-TE");

    return {
      meta: {
        theme: document.body.dataset.theme || "light",
        seq: {
          cause: maxSeqFromIds("C", causes),
          preventiveBarrier: maxSeqFromIds("P", leftBarriers),
          reactiveBarrier: maxSeqFromIds("R", rightBarriers),
          consequence: maxSeqFromIds("K", consequences),
        },
      },
      hazard: {
        id: hazardIdEl?.id?.replace(/^id-/, "") || "HZ",
        label: hazardDesc ? readEditableText(hazardDesc) : "",
      },
      topEvent: {
        id: topEventIdEl?.id?.replace(/^id-/, "") || "TE",
        label: topEventDesc ? readEditableText(topEventDesc) : "",
      },
      left: {
        rows: Math.max(leftRows, 1),
        barrierCols: Math.max(leftBarrierCols, 0),
        causes,
        barriers: leftBarriers,
      },
      right: {
        rows: Math.max(rightRows, 1),
        barrierCols: Math.max(rightBarrierCols, 0),
        consequences,
        barriers: rightBarriers,
      },
    };
  }

  // ---------- Validation ----------

  // Left grid: col 1 = causes; preventive barriers use col 2 .. (1 + barrierCols).
  // Right grid: reactive barriers use col 1 .. barrierCols; consequences use barrierCols + 1.
  // Common LLM mistake: preventive barrier at col 1 (Gemini traffic-event fixture) — it lands in
  // the causes column, renders disconnected at the far left, and skips connector routing.

  function validateImportState(s) {
    const errors = [];
    const warnings = [];

    const pushError = (path, message, fix) => {
      errors.push({ path, message, fix });
    };
    const pushWarning = (path, message, fix) => {
      warnings.push({ path, message, fix });
    };

    if (!s.hazard?.id) pushError("hazard.id", "Hazard id is required.", 'Set hazard.id (e.g. "HZ").');
    if (!s.topEvent?.id) {
      pushError("topEvent.id", "Top event id is required.", 'Set topEvent.id (e.g. "TE").');
    }

    const topEventIdTag = s.topEvent?.id ? `id-${s.topEvent.id}` : null;

    // Texts over the limit are kept (nothing is cut on opening), but the user is told, as when typing.
    const longText = (path, text) => {
      if (typeof text === "string" && text.length > MAX_TEXT_CHARS) {
        pushWarning(path, `The text is ${text.length} characters; the longest text is ${MAX_TEXT_CHARS}.`, "Shorten it and refer to another document for the details.");
      }
    };
    longText("hazard.label", s.hazard?.label);
    longText("topEvent.label", s.topEvent?.label);
    [["left.causes", s.left?.causes], ["right.consequences", s.right?.consequences], ["left.barriers", s.left?.barriers], ["right.barriers", s.right?.barriers]]
      .forEach(([name, list]) => (list || []).forEach((x, i) => longText(`${name}[${i}] (${x.id || "?"}).description`, x.description)));

    s.left.causes.forEach((c, index) => {
      const path = `left.causes[${index}]`;
      if (!c.id) pushError(`${path}.id`, "Cause missing id.", "Add a unique id such as C1.");
      if (c.row < 1 || c.row > s.left.rows) {
        pushError(
          `${path} (${c.id || "?"}).row`,
          `Row ${c.row} is outside left.rows (1..${s.left.rows}).`,
          `Set row between 1 and ${s.left.rows}, or increase left.rows.`
        );
      }
      if (topEventIdTag && c.connectorTarget && c.connectorTarget !== topEventIdTag) {
        pushWarning(
          `${path} (${c.id}).connectorTarget`,
          `connectorTarget is "${c.connectorTarget}" but top event is "${topEventIdTag}".`,
          `Set connectorTarget to "${topEventIdTag}".`
        );
      }
    });

    s.right.consequences.forEach((c, index) => {
      const path = `right.consequences[${index}]`;
      if (!c.id) pushError(`${path}.id`, "Consequence missing id.", "Add a unique id such as K1.");
      if (c.row < 1 || c.row > s.right.rows) {
        pushError(
          `${path} (${c.id || "?"}).row`,
          `Row ${c.row} is outside right.rows (1..${s.right.rows}).`,
          `Set row between 1 and ${s.right.rows}, or increase right.rows.`
        );
      }
    });

    const leafIdTagIds = new Set([
      ...s.left.causes.map((c) => c.idTagId),
      ...s.right.consequences.map((c) => c.idTagId),
    ]);

    const leftMaxCol = s.left.barrierCols + 1;
    const seenLeftBarrierIds = new Map();
    s.left.barriers.forEach((b, index) => {
      const path = `left.barriers[${index}]`;
      const label = b.id || b.barrierId || "?";

      if (!b.barrierId) {
        pushError(`${path}.barrierId`, "Preventive barrier missing barrierId.", 'Add barrierId (e.g. "p1").');
      } else if (seenLeftBarrierIds.has(b.barrierId)) {
        pushError(
          `${path}.barrierId`,
          `Duplicate barrierId "${b.barrierId}" on the left side (also at index ${seenLeftBarrierIds.get(b.barrierId)}).`,
          "Use one barrier object per barrierId; merge authoredSegments instead of splitting."
        );
      } else {
        seenLeftBarrierIds.set(b.barrierId, index);
      }

      if (b.col < 2) {
        pushError(
          `${path} (${label}).col`,
          `col=${b.col} is invalid for preventive barrier ${label}: column 1 is reserved for causes.`,
          `Set ${label}.col to 2 for the innermost preventive barrier, 3 for the next column toward the top event, etc. Example: P1 col=2 with protects ["id-C1","id-C2"]; shift any barrier already at col>=2 one column right.`
        );
      } else if (b.col > leftMaxCol) {
        pushError(
          `${path} (${label}).col`,
          `col=${b.col} exceeds the left grid (max ${leftMaxCol} when left.barrierCols=${s.left.barrierCols}).`,
          `Increase left.barrierCols to at least ${b.col - 1}, or reduce ${label}.col.`
        );
      }

      if (b.everLinked && b.protects.length === 0) {
        pushError(
          `${path} (${label}).protects`,
          `${label} has everLinked=true but protects is empty — it will render with no cause links.`,
          `Add cause idTagIds to protects (e.g. ["id-C1","id-C2"]) matching linked causes.`
        );
      } else if (!b.everLinked && b.protects.length === 0) {
        pushWarning(
          `${path} (${label}).protects`,
          `${label} has no protects links and everLinked=false.`,
          "Link the barrier to at least one cause via protects, or set everLinked=true once linked."
        );
      }

      b.protects.forEach((idTagId) => {
        if (!leafIdTagIds.has(idTagId)) {
          pushError(
            `${path} (${label}).protects`,
            `Unknown idTagId "${idTagId}" in protects.`,
            `Use idTagId values from left.causes (e.g. id-C1), not domId values like c-C1.`
          );
        }
      });

      (b.authoredSegments || []).forEach((seg, segIndex) => {
        const segPath = `${path}.authoredSegments[${segIndex}]`;
        if (seg.row < 1 || seg.row > s.left.rows) {
          pushError(
            `${segPath}.row`,
            `Segment row ${seg.row} is outside left.rows (1..${s.left.rows}).`,
            `Set row between 1 and ${s.left.rows} for barrier ${label}.`
          );
        }
        if (seg.rowSpan < 1 || seg.row + seg.rowSpan - 1 > s.left.rows) {
          pushError(
            `${segPath}.rowSpan`,
            `Segment rowSpan ${seg.rowSpan} at row ${seg.row} exceeds left.rows (${s.left.rows}).`,
            `Reduce rowSpan or move the segment up so row + rowSpan - 1 <= ${s.left.rows}.`
          );
        }
      });
    });

    const seenRightBarrierIds = new Map();
    s.right.barriers.forEach((b, index) => {
      const path = `right.barriers[${index}]`;
      const label = b.id || b.barrierId || "?";

      if (!b.barrierId) {
        pushError(`${path}.barrierId`, "Reactive barrier missing barrierId.", 'Add barrierId (e.g. "r1").');
      } else if (seenRightBarrierIds.has(b.barrierId)) {
        pushError(
          `${path}.barrierId`,
          `Duplicate barrierId "${b.barrierId}" on the right side (also at index ${seenRightBarrierIds.get(b.barrierId)}).`,
          "Use one barrier object per barrierId; merge authoredSegments instead of splitting."
        );
      } else {
        seenRightBarrierIds.set(b.barrierId, index);
      }

      if (b.col < 1 || b.col > s.right.barrierCols) {
        pushError(
          `${path} (${label}).col`,
          `col=${b.col} is outside the reactive barrier range 1..${s.right.barrierCols}.`,
          `Set ${label}.col between 1 and ${s.right.barrierCols} (consequences occupy col ${s.right.barrierCols + 1}).`
        );
      }

      if (b.everLinked && b.protects.length === 0) {
        pushError(
          `${path} (${label}).protects`,
          `${label} has everLinked=true but protects is empty.`,
          `Add consequence idTagIds to protects (e.g. ["id-K1"]).`
        );
      }

      b.protects.forEach((idTagId) => {
        if (!leafIdTagIds.has(idTagId)) {
          pushError(
            `${path} (${label}).protects`,
            `Unknown idTagId "${idTagId}" in protects.`,
            `Use idTagId values from right.consequences (e.g. id-K1).`
          );
        }
      });

      (b.authoredSegments || []).forEach((seg, segIndex) => {
        const segPath = `${path}.authoredSegments[${segIndex}]`;
        if (seg.row < 1 || seg.row > s.right.rows) {
          pushError(
            `${segPath}.row`,
            `Segment row ${seg.row} is outside right.rows (1..${s.right.rows}).`,
            `Set row between 1 and ${s.right.rows} for barrier ${label}.`
          );
        }
        if (seg.rowSpan < 1 || seg.row + seg.rowSpan - 1 > s.right.rows) {
          pushError(
            `${segPath}.rowSpan`,
            `Segment rowSpan ${seg.rowSpan} at row ${seg.row} exceeds right.rows (${s.right.rows}).`,
            `Reduce rowSpan or move the segment up.`
          );
        }
      });
    });

    const leftCols = s.left.barriers.map((b) => b.col);
    leftCols.forEach((col, index) => {
      if (leftCols.indexOf(col) !== index) {
        const label = s.left.barriers[index].id || s.left.barriers[index].barrierId;
        pushWarning(
          `left.barriers[${index}] (${label}).col`,
          `Multiple preventive barriers share col=${col}.`,
          "Assign unique columns: innermost barrier col=2, next col=3, etc."
        );
      }
    });

    const rightCols = s.right.barriers.map((b) => b.col);
    rightCols.forEach((col, index) => {
      if (rightCols.indexOf(col) !== index) {
        const label = s.right.barriers[index].id || s.right.barriers[index].barrierId;
        pushWarning(
          `right.barriers[${index}] (${label}).col`,
          `Multiple reactive barriers share col=${col}.`,
          "Assign unique columns between 1 and right.barrierCols."
        );
      }
    });

    const requiredLeftBarrierCols = s.left.barriers.length
      ? Math.max(...s.left.barriers.map((b) => b.col)) - 1
      : 0;
    if (Number(s.left.barrierCols) < requiredLeftBarrierCols) {
      pushWarning(
        "left.barrierCols",
        `left.barrierCols=${s.left.barrierCols} is smaller than required ${requiredLeftBarrierCols}.`,
        `Set left.barrierCols to ${requiredLeftBarrierCols}.`
      );
    }

    const requiredRightBarrierCols = s.right.barriers.length
      ? Math.max(...s.right.barriers.map((b) => b.col))
      : 0;
    if (Number(s.right.barrierCols) < requiredRightBarrierCols) {
      pushWarning(
        "right.barrierCols",
        `right.barrierCols=${s.right.barrierCols} is smaller than required ${requiredRightBarrierCols}.`,
        `Set right.barrierCols to ${requiredRightBarrierCols}.`
      );
    }

    const seqChecks = [
      ["cause", "C", s.left.causes, s.meta?.seq?.cause],
      ["consequence", "K", s.right.consequences, s.meta?.seq?.consequence],
      ["preventiveBarrier", "P", s.left.barriers, s.meta?.seq?.preventiveBarrier],
      ["reactiveBarrier", "R", s.right.barriers, s.meta?.seq?.reactiveBarrier],
    ];
    seqChecks.forEach(([seqKey, prefix, items, seqValue]) => {
      const expected = maxSeqFromIds(prefix, items);
      if (seqValue != null && Number(seqValue) !== expected) {
        pushWarning(
          `meta.seq.${seqKey}`,
          `meta.seq.${seqKey}=${seqValue} but highest ${prefix} id is ${prefix}${expected}.`,
          `Set meta.seq.${seqKey} to ${expected}.`
        );
      }
    });

    return { errors, warnings };
  }

  function formatImportValidationMessage(errors, warnings) {
    const lines = [];
    if (errors.length) {
      lines.push(`Cannot open the file (${errors.length} error${errors.length === 1 ? "" : "s"}):`);
      errors.forEach((item, index) => {
        lines.push(`${index + 1}. [${item.path}] ${item.message}`);
        if (item.fix) lines.push(`   Fix: ${item.fix}`);
      });
    }
    if (warnings.length) {
      if (lines.length) lines.push("");
      lines.push(`${warnings.length} warning${warnings.length === 1 ? "" : "s"}:`);
      warnings.forEach((item, index) => {
        lines.push(`${index + 1}. [${item.path}] ${item.message}`);
        if (item.fix) lines.push(`   Fix: ${item.fix}`);
      });
    }
    return lines.join("\n");
  }

  function validateState(s) {
    const leafIdTagIds = new Set([
      ...s.left.causes.map((c) => c.idTagId),
      ...s.right.consequences.map((c) => c.idTagId),
    ]);
    const centerIds = new Set([`id-${s.hazard.id}`, `id-${s.topEvent.id}`]);

    s.left.causes.forEach((c) => {
      if (!document.getElementById(c.domId) && !c.domId) {
        console.warn(`Cause missing domId: ${c.id}`);
      }
      if (c.row < 1 || c.row > s.left.rows) {
        console.warn(`Cause ${c.id} row ${c.row} out of range 1..${s.left.rows}`);
      }
    });

    s.right.consequences.forEach((c) => {
      if (c.row < 1 || c.row > s.right.rows) {
        console.warn(`Consequence ${c.id} row ${c.row} out of range 1..${s.right.rows}`);
      }
    });

    [...s.left.barriers, ...s.right.barriers].forEach((b) => {
      b.protects.forEach((idTagId) => {
        if (!leafIdTagIds.has(idTagId)) {
          console.warn(`Barrier ${b.barrierId} protects unknown idTagId: ${idTagId}`);
        }
      });
      if (b.col < 1) {
        console.warn(`Barrier ${b.barrierId} has invalid col ${b.col}`);
      }
    });

    if (!centerIds.has(`id-${s.hazard.id}`)) {
      console.warn(`Hazard idTag id-${s.hazard.id} may be missing from DOM`);
    }
    if (!centerIds.has(`id-${s.topEvent.id}`)) {
      console.warn(`TopEvent idTag id-${s.topEvent.id} may be missing from DOM`);
    }
  }

  // ---------- Persist (JSON import/export) ----------

  const DIAGRAM_VERSION = 1;

  // What the project layer (bowtie-project.js) plugs in. Without it the editor handles one file at a time.
  const hooks = {};

  // ---------- Permanent ids (BOWTIE-UID) ----------

  /** A UUID version 4. crypto.randomUUID is missing on pages served over plain http. */
  function newUid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  const linkable = (s) => [...s.left.causes, ...s.left.barriers, ...s.right.consequences, ...s.right.barriers];

  /** Give the diagram and every cause, consequence and barrier a uid, if it has none. A uid is never changed here. */
  function ensureUids(s) {
    if (!s.uid) s.uid = newUid();
    linkable(s).forEach((x) => { if (!x.uid) x.uid = newUid(); });
    return s;
  }

  /* Fields are always written in the same order, so that a change gives a small diff (design principles 6.5).
     Unknown fields are kept, after the known ones; "links" is last and left out when empty. */
  const CARD_FIELDS = ["id", "uid", "domId", "idTagId", "description", "row", "connectorTarget"];
  const BARRIER_FIELDS = ["barrierId", "id", "uid", "ref", "description", "col", "strength", "status", "protects", "everLinked", "authoredSegments"];

  function inOrder(obj, fields) {
    const out = {};
    fields.forEach((k) => { if (obj[k] !== undefined) out[k] = obj[k]; });
    Object.keys(obj).forEach((k) => { if (!(k in out) && k !== "links") out[k] = obj[k]; });
    if (obj.links !== undefined && !(Array.isArray(obj.links) && !obj.links.length)) out.links = obj.links;
    return out;
  }

  function serializeState(source = state) {
    const s = JSON.parse(JSON.stringify(source));
    return {
      version: DIAGRAM_VERSION,
      uid: s.uid,
      meta: s.meta,
      hazard: s.hazard,
      topEvent: s.topEvent,
      left: { ...s.left, causes: s.left.causes.map((c) => inOrder(c, CARD_FIELDS)), barriers: s.left.barriers.map((b) => inOrder(b, BARRIER_FIELDS)) },
      right: { ...s.right, consequences: s.right.consequences.map((c) => inOrder(c, CARD_FIELDS)), barriers: s.right.barriers.map((b) => inOrder(b, BARRIER_FIELDS)) },
    };
  }

  /** The text of a saved file. The theme is a preference and is not part of the file. */
  function fileText(source = state) {
    const s = serializeState(source);
    delete s.meta.theme;
    return JSON.stringify({ $comment: FORMAT_NOTE, ...s }, null, 2) + "\n";
  }

  function normalizeImportedState(raw) {
    const s = JSON.parse(JSON.stringify(raw));
    delete s.version;

    s.meta = s.meta || {};
    s.meta.theme = s.meta.theme === "dark" ? "dark" : "light";
    s.meta.seq = s.meta.seq || {};
    s.hazard = s.hazard || { id: "HZ", label: "Hazard" };
    s.topEvent = s.topEvent || { id: "TE", label: "Top Event" };
    s.left = s.left || { rows: 1, barrierCols: 0, causes: [], barriers: [] };
    s.right = s.right || { rows: 1, barrierCols: 0, consequences: [], barriers: [] };
    s.left.causes = s.left.causes || [];
    s.left.barriers = s.left.barriers || [];
    s.right.consequences = s.right.consequences || [];
    s.right.barriers = s.right.barriers || [];

    const normalizeCard = (card) => {
      if (!card.id) throw new Error("Card missing id");
      card.domId = card.domId || `c-${card.id}`;
      card.idTagId = card.idTagId || `id-${card.id}`;
      card.description = card.description ?? "";
      card.row = Number(card.row) || 1;
      card.connectorTarget = card.connectorTarget || `id-${s.topEvent.id}`;
    };

    s.left.causes.forEach(normalizeCard);
    s.right.consequences.forEach(normalizeCard);

    s.left.rows = Math.max(Number(s.left.rows) || 1, ...s.left.causes.map((c) => c.row), 1);
    s.right.rows = Math.max(Number(s.right.rows) || 1, ...s.right.consequences.map((c) => c.row), 1);

    const normalizeBarrier = (barrier, leaves, side) => {
      if (!barrier.barrierId) throw new Error("Barrier missing barrierId");
      barrier.id = barrier.id || String(barrier.barrierId).toUpperCase();
      barrier.description = barrier.description ?? "";
      barrier.col = Number(barrier.col) || (side === "left" ? 2 : 1);
      barrier.strength = barrier.strength || "Normal";
      barrier.status = barrier.status || "Unknown";
      barrier.protects = Array.isArray(barrier.protects) ? [...barrier.protects] : [];
      barrier.everLinked = Boolean(barrier.everLinked || barrier.protects.length);
      barrier.authoredSegments = computeBarrierSegments(barrier, leaves);
    };

    s.left.barriers.forEach((b) => normalizeBarrier(b, s.left.causes, "left"));
    s.right.barriers.forEach((b) => normalizeBarrier(b, s.right.consequences, "right"));

    s.left.barrierCols = Math.max(
      Number(s.left.barrierCols) || 0,
      s.left.barriers.length ? Math.max(...s.left.barriers.map((b) => b.col)) - 1 : 0
    );
    s.right.barrierCols = Math.max(
      Number(s.right.barrierCols) || 0,
      s.right.barriers.length ? Math.max(...s.right.barriers.map((b) => b.col)) : 0
    );

    if (!s.meta.seq.cause) s.meta.seq.cause = maxSeqFromIds("C", s.left.causes);
    if (!s.meta.seq.consequence) s.meta.seq.consequence = maxSeqFromIds("K", s.right.consequences);
    if (!s.meta.seq.preventiveBarrier) {
      s.meta.seq.preventiveBarrier = maxSeqFromIds("P", s.left.barriers);
    }
    if (!s.meta.seq.reactiveBarrier) s.meta.seq.reactiveBarrier = maxSeqFromIds("R", s.right.barriers);

    return s;
  }

  function deserializeState(input) {
    const parsed = typeof input === "string" ? JSON.parse(input) : input;
    if (!parsed || typeof parsed !== "object") {
      throw new Error("Invalid diagram JSON");
    }
    if (!parsed.meta || !parsed.hazard || !parsed.topEvent || !parsed.left || !parsed.right) {
      throw new Error("Diagram JSON missing required fields");
    }
    return normalizeImportedState(parsed);
  }

  // ---------- Undo and redo (as in HTA and STPA: Ctrl/⌘+Z, Ctrl/⌘+Shift+Z, Ctrl+Y) ----------

  const HISTORY_LIMIT = 100;
  let stateHistory = [];
  let stateHistoryIndex = -1;
  let isUndoRedo = false;

  /** The diagram as text; the theme is a preference and is not part of a step. */
  function snapshotState() {
    const s = serializeState();
    delete s.meta.theme;
    return JSON.stringify(s);
  }

  function resetStateHistory() {
    stateHistory = state ? [snapshotState()] : [];
    stateHistoryIndex = stateHistory.length - 1;
  }

  /** One step per committed change. Link mode is one step: it is recorded when it is applied or cancelled. */
  function recordStateHistory() {
    if (isUndoRedo || !state || ui.activeBarrierId) return;
    const snap = snapshotState();
    if (stateHistory[stateHistoryIndex] === snap) return;
    stateHistory = stateHistory.slice(0, stateHistoryIndex + 1);
    stateHistory.push(snap);
    stateHistoryIndex = stateHistory.length - 1;
    if (stateHistory.length > HISTORY_LIMIT) {
      stateHistory.shift();
      stateHistoryIndex -= 1;
    }
  }

  function stepStateHistory(by) {
    if (ui.activeBarrierId) applyLinkMode(); // finish the links first, so that they are a step of their own
    const to = stateHistoryIndex + by;
    if (to < 0 || to >= stateHistory.length) {
      showStatus(by < 0 ? "Nothing to undo" : "Nothing to redo", "warning");
      return;
    }
    // A step is the editor's own state, so it is restored as it is (normalising it would mark it as changed).
    const next = JSON.parse(stateHistory[to]);
    next.meta.theme = state.meta.theme;
    isUndoRedo = true;
    try {
      stateHistoryIndex = to;
      applyState(next);
    } finally {
      isUndoRedo = false;
    }
    showStatus(by < 0 ? "Undo" : "Redo");
  }

  const undo = () => stepStateHistory(-1);
  const redo = () => stepStateHistory(1);

  /** Show a diagram. Opening a file starts a new history; `record` adds the change as a step instead
      (New, the AI panel), so that Ctrl/⌘+Z brings the previous diagram back. */
  function applyState(nextState, { record = false } = {}) {
    clearLinkModeUI(ui.activeBarrierId);
    editSession = null;
    clearComponentSelection();

    state = nextState;
    ensureUids(state);
    layoutBarriers(state, "left");
    layoutBarriers(state, "right");
    validateState(state);
    render(state);
    buildConnectors();
    updateTabOrder();
    fitAllBarrierDescriptions();
    if (isUndoRedo) return;
    if (record) recordStateHistory();
    else resetStateHistory();
  }

  function loadState(input) {
    applyState(deserializeState(input));
  }

  /* "$comment" at the top of a saved file (design principles 4.15): the format and its limits, for a person or an AI that
     writes the file without knowing the tool. It is ignored when the file is opened. */
  const FORMAT_NOTE = [
    "HFA Bowtie diagram, version 1. This $comment is ignored when the file is opened.",
    `Texts: hazard.label, topEvent.label and every description are at most ${MAX_TEXT_CHARS} characters; the tool warns from ${WARN_TEXT_CHARS}. Put longer explanations in another document and refer to it. On screen a text shows at most its first ${MAX_VISIBLE_CHARS} characters and ${MAX_VISIBLE_LINES} lines, followed by "..."; the whole text is kept.`,
    "Ids: causes C1, C2 …, consequences K1, K2 …, preventive barriers P1 …, reactive barriers R1 …; unique. The number in the id is what the link keys use (C12 is 12).",
    "left.causes and right.consequences: row is 1..left.rows (right.rows for consequences); domId is c-<id>, idTagId is id-<id>, connectorTarget is id-<topEvent.id>.",
    "uid: a UUID version 4 on the diagram and on every cause, consequence and barrier. It never changes; a copy gets a new one. The tool adds missing ones. A consequence may have links: [{ \"diagram\": \"<file name in the same folder>\", \"element\": \"<uid of a cause in that file>\" }].",
    "Barriers: barrierId is the id in lower case. col is the grid column: preventive barriers 2..left.barrierCols+1 (column 1 holds the causes), reactive barriers 1..right.barrierCols (the consequences come after). protects lists the idTagId of the causes or consequences the barrier protects, on its own side. everLinked and authoredSegments are layout state written by the tool; copy them as they are.",
    'Barrier strength: "Normal", "Strong" or "Weak". Status: "Implemented", "Partly Implemented", "Not Implemented", "To be implemented" or "Unknown".',
  ];

  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  /** Save: the diagram as one file, or in a project the changed files. */
  function exportStateToFile() {
    if (hooks.isProject?.()) return hooks.saveProject();
    download(new Blob([fileText()], { type: "application/json" }), "bowtie.json");
    markSaved();
  }

  // ---------- Unsaved changes and New (hfa-ds design principles 4.3, 4.4) ----------

  let savedFingerprint = null;
  const fingerprint = (source = state) => {
    const s = serializeState(source);
    delete s.meta.theme; // the theme is not part of the analysis
    return JSON.stringify(s);
  };
  /** The diagram as it was when it was last opened, saved or created counts as saved. */
  function markSaved() {
    savedFingerprint = fingerprint();
  }
  function hasUnsavedChanges() {
    if (hooks.isProject?.()) return hooks.projectChanged();
    return !!state && fingerprint() !== savedFingerprint;
  }

  /** A small modal with the given buttons; resolves to the value of the button pressed ("" on Esc). */
  function choose({ title, message, buttons, list = false }) {
    return new Promise((resolve) => {
      const dlg = document.createElement("dialog");
      dlg.className = "help-dialog confirm-dialog";
      const h = document.createElement("h2");
      h.textContent = title;
      const p = document.createElement("p");
      p.textContent = message;
      const row = document.createElement("div");
      row.className = list ? "confirm-actions is-list" : "confirm-actions";
      buttons.forEach(([value, label]) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "action-btn";
        b.value = value;
        b.textContent = label;
        b.addEventListener("click", () => dlg.close(value));
        row.appendChild(b);
      });
      dlg.append(h, p, row);
      dlg.addEventListener("keydown", (e) => e.stopPropagation());
      dlg.addEventListener("click", (e) => e.stopPropagation());
      dlg.addEventListener("close", () => {
        resolve(dlg.returnValue || "");
        dlg.remove();
      });
      document.body.appendChild(dlg);
      dlg.showModal();
      row.lastElementChild?.focus();
    });
  }

  /** Unsaved changes: Save (then go on), Don't save (go on) or Cancel. Resolves true to go on. */
  async function askAboutUnsaved(what) {
    const answer = await choose({
      title: "Unsaved changes",
      message: `The diagram has changes that are not saved. ${what}`,
      buttons: [["cancel", "Cancel"], ["discard", "Don't save"], ["save", "Save"]],
    });
    if (answer === "save" && (await exportStateToFile()) === false) return false;
    return answer === "save" || answer === "discard";
  }

  /** Open… asks first when there are unsaved changes (design principles 4.4). */
  async function openFile() {
    if (hasUnsavedChanges() && !(await askAboutUnsaved("Opening a file replaces the diagram."))) return;
    document.getElementById("import-state-file")?.click();
  }

  /** A minimal, generic bowtie that uses the whole structure: hazard, top event, two causes, two consequences,
      a preventive barrier on both paths and a recovery barrier, with strength and status. */
  function exampleDiagram() {
    const card = (id, description, row) => ({ id, domId: `c-${id}`, idTagId: `id-${id}`, description, row, connectorTarget: "id-TE" });
    const barrier = (id, description, col, protects, strength, status, rows) => ({
      barrierId: id.toLowerCase(), id, description, col, strength, status, protects, everLinked: true,
      authoredSegments: [{ row: rows[0], rowSpan: rows[1] }],
    });
    return {
      version: DIAGRAM_VERSION,
      meta: { theme: state?.meta?.theme || "light", seq: { cause: 2, preventiveBarrier: 1, reactiveBarrier: 1, consequence: 2 } },
      hazard: { id: "HZ", label: "Hazard" },
      topEvent: { id: "TE", label: "Top event: control over the hazard is lost" },
      left: {
        rows: 2, barrierCols: 1,
        causes: [card("C1", "Cause 1", 1), card("C2", "Cause 2", 2)],
        barriers: [barrier("P1", "Preventive barrier on both causes", 2, ["id-C1", "id-C2"], "Strong", "Implemented", [1, 2])],
      },
      right: {
        rows: 2, barrierCols: 1,
        consequences: [card("K1", "Consequence 1", 1), card("K2", "Consequence 2", 2)],
        barriers: [barrier("R1", "Recovery barrier", 1, ["id-K1"], "Normal", "Partly Implemented", [1, 1])],
      },
    };
  }

  /** New: replaces the diagram with the example after asking; Ctrl/⌘+Z undoes it. Clears the AI conversation. */
  async function newDiagram() {
    if (hasUnsavedChanges()) {
      if (!(await askAboutUnsaved("New replaces the diagram with a small example."))) return;
    } else {
      const answer = await choose({
        title: "New diagram",
        message: "Replace the diagram with a small example that shows the whole structure? Ctrl/⌘+Z undoes it.",
        buttons: [["cancel", "Cancel"], ["new", "New"]],
      });
      if (answer !== "new") return;
    }
    const inProject = hooks.isProject?.();
    hooks.closeProject?.();
    // Leaving a project starts a new history: the old one belongs to a file in the project.
    applyState(deserializeState(exampleDiagram()), { record: !inProject });
    markSaved();
    window.BowtieAssist?.clear?.();
    showStatus("New diagram: a small example. Ctrl/⌘+Z undoes it.");
  }

  function importStateFromFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const normalized = deserializeState(reader.result);
        const { errors, warnings } = validateImportState(normalized);
        if (errors.length) {
          window.alert(formatImportValidationMessage(errors, warnings));
          return;
        }
        if (warnings.length) {
          const proceed = window.confirm(
            `${formatImportValidationMessage([], warnings)}\n\nOpen anyway?`
          );
          if (!proceed) return;
        }
        normalized.meta.theme = state.meta.theme;
        hooks.closeProject?.();
        applyState(normalized);
        markSaved();
      } catch (err) {
        console.error(err);
        window.alert(`Could not open the file: ${err.message}`);
      }
    };
    reader.readAsText(file);
  }

  // ---------- State lookups ----------

  function findCause(domId) {
    return state.left.causes.find((c) => c.domId === domId);
  }

  function findConsequence(domId) {
    return state.right.consequences.find((c) => c.domId === domId);
  }

  function findCardByDomId(domId) {
    return findCause(domId) || findConsequence(domId);
  }

  function findBarrier(barrierId, side) {
    const list = side === "left" ? state.left.barriers : state.right.barriers;
    return list.find((b) => b.barrierId === barrierId);
  }

  function barrierSide(barrierId) {
    if (state.left.barriers.some((b) => b.barrierId === barrierId)) return "left";
    if (state.right.barriers.some((b) => b.barrierId === barrierId)) return "right";
    return null;
  }

  function getActiveBarrierState() {
    if (!ui.activeBarrierId) return null;
    const side = barrierSide(ui.activeBarrierId);
    return side ? findBarrier(ui.activeBarrierId, side) : null;
  }

  function getActiveBarrierEl() {
    if (!ui.activeBarrierId) return null;
    return document.querySelector(`.barrier[data-barrier-id="${ui.activeBarrierId}"]`);
  }

  function getBarrierSegmentEls(barrierId) {
    return Array.from(document.querySelectorAll(`.barrier[data-barrier-id="${barrierId}"]`));
  }

  function segmentDomId(barrier, seg, index) {
    if (!barrier.everLinked && seg.domId) return seg.domId;
    return index === 0 ? `b-${barrier.barrierId}` : `b-${barrier.barrierId}--${index}`;
  }

  function segmentIdTagId(barrier, seg, index) {
    if (!barrier.everLinked && seg.idTagId) return seg.idTagId;
    return `id-${barrier.id}${index === 0 ? "" : String.fromCharCode(96 + index)}`;
  }

  // ---------- DOM creation ----------

  function isEditContextSelected(el) {
    const component = el.closest(".card, .barrier, .hazard, .top-event");
    if (!component) return false;
    const domId = domIdForComponent(component);
    if (ui.selectedIds.has(domId)) return true;
    if (selectedFocusDomId === domId) return true;
    if (component.classList.contains("barrier") && ui.activeBarrierId === component.dataset.barrierId) {
      return true;
    }
    return false;
  }

  function startEditSession(el, getValue, setValue) {
    editSession = { el, originalValue: getValue(), getValue, setValue };
  }

  function applyEditSession() {
    if (!editSession) return;
    const { el, setValue } = editSession;
    const value = readEditableText(el);
    if (el.classList.contains("desc-text")) {
      el.dataset.full = value;
    }
    setValue(value);
    editSession = null;
    commit(() => {});
    if (el.classList.contains("desc-text")) {
      applyDescriptionTruncation(el, value);
      fitBarrierDescription(el, { respectFocus: false });
    }
    positionAllConnectors();
  }

  function cancelEditSession() {
    if (!editSession) return;
    const { el, originalValue, setValue } = editSession;
    setValue(originalValue);
    if (el.classList.contains("desc-text")) {
      el.dataset.full = originalValue;
      if (el === document.activeElement) {
        writeEditableText(el, originalValue);
      } else {
        applyDescriptionTruncation(el, originalValue);
        fitBarrierDescription(el, { respectFocus: false });
      }
    } else {
      writeEditableText(el, originalValue);
    }
    editSession = null;
    commit(() => {});
    positionAllConnectors();
  }

  // The reason for a blur (Enter, Esc, Tab) belongs to that one blur: it is cleared whether or not a session was open,
  // so that it cannot decide how the next, unrelated blur is treated.
  function handleEditBlur(el) {
    const reason = blurNavigation;
    blurNavigation = null;
    if (!editSession || editSession.el !== el) return;
    if (reason === "cancel" || reason === "apply") return;
    applyEditSession(); // a click elsewhere and Tab both confirm the edit; nothing is lost silently
  }

  function finishEditingAfterApply(active) {
    const component = active.closest(".card, .barrier, .hazard, .top-event");
    if (!component) return;
    if (active.dataset.role === "id" && component.querySelector('[data-role="description"]')) {
      beginFieldEdit(component, "description");
    } else {
      selectComponent(component);
    }
  }

  function getKeyboardHoverEl() {
    return document.querySelector(
      ".card.is-keyboard-hover, .barrier.is-keyboard-hover, .hazard.is-keyboard-hover, .top-event.is-keyboard-hover"
    );
  }

  function isComponentSelected() {
    return !!(ui.activeBarrierId || selectedFocusDomId || ui.selectedIds.size);
  }

  function clearKeyboardHover() {
    document.querySelectorAll(".is-keyboard-hover").forEach((el) => {
      el.classList.remove("is-keyboard-hover");
    });
  }

  function beginFieldEdit(componentEl, role = "description") {
    if (!componentEl) return;
    const field = componentEl.querySelector(`[data-role="${role}"]`);
    if (!field) return;
    clearKeyboardHover();
    componentEl.classList.remove("is-selected");
    field.focus();
  }

  function focusBarrierIdField(barrierId) {
    const seg = getBarrierSegmentEls(barrierId)[0];
    if (seg) beginFieldEdit(seg, "description");
  }

  function getSelectedComponentEl() {
    if (ui.activeBarrierId) return getBarrierSegmentEls(ui.activeBarrierId)[0] || null;
    if (selectedFocusDomId === "hazard") return document.querySelector(".hazard");
    if (selectedFocusDomId === "top-event") return document.querySelector(".top-event");
    if (selectedFocusDomId) return document.getElementById(selectedFocusDomId);
    return null;
  }

  function getCausesInRowOrder() {
    return Array.from(zoneLeft.querySelectorAll('.card[data-kind="cause"]')).sort(
      (a, b) => Number(a.dataset.row) - Number(b.dataset.row)
    );
  }

  function getConsequencesInRowOrder() {
    return Array.from(zoneRight.querySelectorAll('.card[data-kind="consequence"]')).sort(
      (a, b) => Number(a.dataset.row) - Number(b.dataset.row)
    );
  }

  function getCurrentNavComponentEl() {
    const fromFocus = document.activeElement?.closest(".card, .barrier, .hazard, .top-event");
    if (fromFocus && !document.activeElement?.isContentEditable) return fromFocus;
    const hovered = getKeyboardHoverEl();
    if (hovered) return hovered;
    return getSelectedComponentEl();
  }

  function getComponentNavKind(el) {
    if (!el) return null;
    if (el.classList.contains("hazard")) return "hazard";
    if (el.classList.contains("top-event")) return "top-event";
    if (el.classList.contains("card")) {
      return el.dataset.kind === "cause" ? "cause" : "consequence";
    }
    if (el.classList.contains("barrier")) {
      return el.closest("#zone-left") ? "preventiveBarrier" : "reactiveBarrier";
    }
    return null;
  }

  function barrierNavIndex(barriers, el) {
    const barrierId = el.dataset.barrierId;
    return barriers.findIndex((seg) => seg.dataset.barrierId === barrierId);
  }

  function cardNavIndex(cards, el) {
    return cards.findIndex((card) => card.id === el.id);
  }

  function setKeyboardNavTarget(el, { select = isComponentSelected() } = {}) {
    clearKeyboardHover();
    if (!el) return;
    if (select) {
      if (el.classList.contains("barrier")) {
        enterLinkMode(el.dataset.barrierId);
      } else {
        selectComponent(el);
      }
    }
    setIndicated(el);
  }

  /* Indication (design principle 5.3): the card, barrier, hazard or top event the mouse or the arrow keys point at gets the
     hovered shadow. The mouse and the keys take over from each other, only a real mouse movement counts, and the last
     indicated object is where the next arrow starts. A barrier is indicated with all its segments. */
  let indicationOrigin = null;
  function setIndicated(el) {
    clearKeyboardHover();
    if (!el) return;
    indicationOrigin = el.id || el.dataset.barrierId || null;
    if (el.classList.contains("barrier")) {
      document.querySelectorAll(`.barrier[data-barrier-id="${el.dataset.barrierId}"]`).forEach((seg) => seg.classList.add("is-keyboard-hover"));
    } else {
      el.classList.add("is-keyboard-hover");
    }
  }

  /* Tooltip (design principle 5.11), built as the W3C ARIA tooltip pattern: a role="tooltip" element that the object points at
     with aria-describedby while it is shown. It shows on mouse hover and on keyboard indication, and is dismissed by Esc, by
     Enter (the text editing mode) and by moving on. It is not repositioned on scroll or resize; it simply goes away.
     What it shows: the text in data-tip on any element (a generic hook for every tool), or else the full text of a block whose
     visible text is capped with "...". Its height is capped; a longer text scrolls inside it, and the pointer can rest on it. */
  const capTip = document.createElement("div");
  capTip.className = "cap-tip";
  capTip.id = "hfaTooltip";
  capTip.setAttribute("role", "tooltip");
  capTip.hidden = true;
  document.body.appendChild(capTip);
  let tipOwner = null;
  let tipDismissed = null; // the object whose tooltip Esc or Enter removed; it stays away until the pointer or indication moves on

  const TIP_SELECTOR = "[data-tip], .card, .barrier, .hazard, .top-event";

  function tipTextFor(el) {
    if (!el) return "";
    if (el.dataset.tip) return el.dataset.tip;
    const desc = el.querySelector?.('[data-role="description"]');
    const full = desc?.dataset.full || "";
    return full && desc.textContent !== full ? full : "";
  }

  // aria-describedby may already name other descriptions; only the tooltip's own id is added and removed.
  function describedBy(el, add) {
    const ids = (el.getAttribute("aria-describedby") || "").split(/\s+/).filter((t) => t && t !== capTip.id);
    if (add) ids.push(capTip.id);
    if (ids.length) el.setAttribute("aria-describedby", ids.join(" ")); else el.removeAttribute("aria-describedby");
  }

  let hideTimer = null;
  function hideTip() {
    clearTimeout(hideTimer);
    if (tipOwner) describedBy(tipOwner, false);
    tipOwner = null;
    capTip.hidden = true;
  }

  // A tooltip shown by the mouse can be hovered and scrolled. One shown by the keyboard lets the pointer through: it may appear
  // under a resting pointer, and must not make the pointer seem to leave the object it was on.
  function showTip(el, { byMouse = false } = {}) {
    if (document.activeElement?.isContentEditable) { hideTip(); return; }
    if (el === tipDismissed) return;
    const text = tipTextFor(el);
    if (!text) { hideTip(); return; }
    if (tipOwner && tipOwner !== el) describedBy(tipOwner, false);
    tipOwner = el;
    describedBy(el, true);
    capTip.textContent = text; // always the whole text; a long one scrolls inside the tooltip (its height is capped in CSS)
    capTip.scrollTop = 0;
    capTip.classList.toggle("is-passive", !byMouse);
    capTip.hidden = false;
    // Below the object, else above, else beside it; never on top of it.
    const r = el.getBoundingClientRect();
    const w = capTip.offsetWidth, h = capTip.offsetHeight, W = window.innerWidth, H = window.innerHeight, gap = 6;
    const clampX = (x) => Math.max(8, Math.min(W - w - 8, x));
    const clampY = (y) => Math.max(8, Math.min(H - h - 8, y));
    let x, y;
    if (r.bottom + gap + h <= H - 8) { x = clampX(r.left); y = r.bottom + gap; }
    else if (r.top - gap - h >= 8) { x = clampX(r.left); y = r.top - gap - h; }
    else if (r.right + gap + w <= W - 8) { x = r.right + gap; y = clampY(r.top); }
    else if (r.left - gap - w >= 8) { x = r.left - gap - w; y = clampY(r.top); }
    else { x = clampX(r.left); y = 8; }
    capTip.style.left = `${x}px`;
    capTip.style.top = `${y}px`;
  }

  // Leaving the object or the tooltip hides it after a short moment, so that the pointer can cross the gap between them.
  function hideSoon() { clearTimeout(hideTimer); hideTimer = setTimeout(hideTip, 200); }
  function keepTip() { clearTimeout(hideTimer); }

  // The mouse: independent of the indication, so it also works in link mode.
  document.addEventListener("mouseover", (evt) => {
    if (capTip.contains(evt.target)) { keepTip(); return; } // the pointer may rest on the tooltip, to read or scroll it
    const el = evt.target.closest?.(TIP_SELECTOR);
    if (el && el === tipOwner) { keepTip(); return; }
    if (el !== tipDismissed) tipDismissed = null;
    if (el) showTip(el, { byMouse: true }); else if (tipOwner) hideSoon();
  });
  document.addEventListener("mouseout", (evt) => {
    const el = evt.target.closest?.(TIP_SELECTOR);
    if (el && !el.contains(evt.relatedTarget)) {
      if (el === tipOwner && !capTip.contains(evt.relatedTarget)) hideSoon();
      if (el === tipDismissed) tipDismissed = null;
    }
  });
  capTip.addEventListener("mouseleave", (evt) => { if (!tipOwner?.contains(evt.relatedTarget)) hideSoon(); });
  // The keyboard: the indicated object (a plain arrow, or ↑/↓ among the link targets), and a focused [data-tip] element.
  new MutationObserver(() => {
    const el = getKeyboardHoverEl();
    if (el !== tipDismissed) tipDismissed = null;
    if (el) showTip(el); else if (tipOwner && !tipOwner.matches(":hover")) hideTip();
  }).observe(bowtie, { subtree: true, attributes: true, attributeFilter: ["class"] });
  document.addEventListener("focusin", (evt) => {
    if (document.activeElement?.isContentEditable) hideTip();
    else if (evt.target.matches?.("[data-tip]")) showTip(evt.target);
  });
  document.addEventListener("focusout", (evt) => { if (evt.target === tipOwner) hideTip(); });
  document.addEventListener("keydown", (evt) => {
    if ((evt.key === "Enter" || evt.key === "Escape") && tipOwner) { tipDismissed = tipOwner; hideTip(); }
  }, true);
  window.addEventListener("resize", hideTip);
  document.addEventListener("scroll", (evt) => { if (evt.target !== capTip) hideTip(); }, true);

  /** Every object an arrow can reach, with its on-screen rectangle (a barrier: all its segments together). */
  function navigableObjects() {
    const out = [];
    const barriers = new Map();
    document.querySelectorAll(".card, .barrier, .hazard, .top-event").forEach((el) => {
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) return;
      if (el.classList.contains("barrier")) {
        const key = el.dataset.barrierId;
        const prev = barriers.get(key);
        if (!prev) barriers.set(key, { el, key, r: { left: r.left, right: r.right, top: r.top, bottom: r.bottom } });
        else {
          prev.r.left = Math.min(prev.r.left, r.left); prev.r.right = Math.max(prev.r.right, r.right);
          prev.r.top = Math.min(prev.r.top, r.top); prev.r.bottom = Math.max(prev.r.bottom, r.bottom);
        }
      } else {
        out.push({ el, key: el.id || (el.classList.contains("hazard") ? "hazard" : "top-event"), r });
      }
    });
    barriers.forEach((b) => out.push(b));
    return out;
  }

  /** An arrow moves the indication to the nearest object in the arrow's direction on the screen (5.2); same row or column first. */
  function navigateComponents(key) {
    const dir = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[key];
    if (!dir) return;
    const items = navigableObjects();
    if (!items.length) return;
    const hovered = getKeyboardHoverEl();
    const keyOf = (el) => (el ? (el.classList.contains("barrier") ? el.dataset.barrierId : el.id || (el.classList.contains("hazard") ? "hazard" : "top-event")) : null);
    const startKey = keyOf(hovered) || indicationOrigin || keyOf(getSelectedComponentEl());
    const cur = items.find((it) => it.key === startKey);
    const go = (it) => { setIndicated(it.el); it.el.scrollIntoView?.({ block: "nearest", inline: "nearest" }); };
    if (!cur) { go(items.slice().sort((p, q) => p.r.top - q.r.top || p.r.left - q.r.left)[0]); return; }
    if (!hovered) { go(cur); return; } // the first arrow after the mouse left shows the remembered object
    const [dx, dy] = dir;
    const cx = (cur.r.left + cur.r.right) / 2, cy = (cur.r.top + cur.r.bottom) / 2;
    let best = null;
    for (const it of items) {
      if (it === cur) continue;
      const mx = (it.r.left + it.r.right) / 2 - cx, my = (it.r.top + it.r.bottom) / 2 - cy;
      const along = dx ? mx * dx : my * dy, across = dx ? Math.abs(my) : Math.abs(mx);
      if (along <= 1 || across > along * 1.5) continue; // only objects in the arrow's direction, not far to the side
      const overlap = dx ? Math.min(it.r.bottom, cur.r.bottom) - Math.max(it.r.top, cur.r.top) > 0
        : Math.min(it.r.right, cur.r.right) - Math.max(it.r.left, cur.r.left) > 0;
      const score = [overlap ? 0 : 1, along + 2 * across];
      if (!best || score[0] < best.score[0] || (score[0] === best.score[0] && score[1] < best.score[1])) best = { it, score };
    }
    if (best) go(best.it);
  }

  function getLinkTargetCardEls() {
    return getLeafCardsInRowOrder(ui.activeBarrierId)
      .map((card) => document.getElementById(card.domId))
      .filter(Boolean);
  }

  function navigateLinkTargets(direction) {
    const cards = getLinkTargetCardEls();
    if (!cards.length) return;

    let current = cards.find((card) => card.classList.contains("is-keyboard-hover"));
    if (!current) {
      current = cards.find(
        (card) => card.classList.contains("is-selected") && !card.classList.contains("is-unaffected")
      );
    }
    let index = current ? cards.indexOf(current) : -1;
    index = Math.max(0, Math.min(cards.length - 1, index + direction));

    cards.forEach((card) => card.classList.remove("is-keyboard-hover"));
    cards[index].classList.add("is-keyboard-hover");
  }

  function handleEnterOnComponent(evt) {
    if (evt.key !== "Enter" || evt.shiftKey) return false;

    if (ui.activeBarrierId) {
      const barrierId = ui.activeBarrierId;
      applyLinkMode();
      focusBarrierIdField(barrierId);
      evt.preventDefault();
      return true;
    }

    const el = getKeyboardHoverEl() || getSelectedComponentEl();
    if (!el) return false;

    evt.preventDefault();

    if (evt.metaKey || evt.ctrlKey) {
      if (el.classList.contains("barrier")) {
        enterLinkMode(el.dataset.barrierId);
      } else {
        selectComponent(el);
      }
      return true;
    }

    beginFieldEdit(el, "description");
    return true;
  }

  function wireDescriptionEditing(el, getFull, setFull) {
    el._getFull = getFull;
    el._setFull = setFull;

    const full = getFull();
    el.dataset.full = full;
    applyDescriptionTruncation(el, full);
    fitBarrierDescription(el);

    if (el.dataset.editingWired) return;
    el.dataset.editingWired = "1";

    el.addEventListener("focus", () => {
      startEditSession(el, el._getFull, el._setFull);
      const value = el._getFull();
      el.dataset.full = value;
      writeEditableText(el, value);
    });

    // The longest text is MAX_TEXT_CHARS. Typing or pasting past it is stopped (a paste is cut to fit), and from
    // WARN_TEXT_CHARS a warning recommends referring to another document for the details.
    el.addEventListener("beforeinput", (evt) => {
      if (!evt.inputType?.startsWith("insert")) return;
      const incoming = evt.data ?? evt.dataTransfer?.getData("text/plain") ?? "\n";
      const sel = window.getSelection();
      const selected = sel && el.contains(sel.anchorNode) ? sel.toString().length : 0;
      const room = MAX_TEXT_CHARS - (readEditableText(el).length - selected);
      if (incoming.length <= room) return;
      evt.preventDefault();
      if (room > 0 && incoming.length > 1) document.execCommand("insertText", false, incoming.slice(0, room));
      showStatus(`The longest text is ${MAX_TEXT_CHARS} characters. Refer to another document for the details.`, "warning");
    });

    el.addEventListener("input", () => {
      const value = readEditableText(el);
      el.dataset.full = value;
      if (value.length >= WARN_TEXT_CHARS && !el._warnedLong) {
        el._warnedLong = true;
        showStatus(`This text is ${value.length} of ${MAX_TEXT_CHARS} characters. Refer to another document for the details instead of writing more here.`, "warning");
      } else if (value.length < WARN_TEXT_CHARS) el._warnedLong = false;
    });

    el.addEventListener("blur", () => {
      handleEditBlur(el);
    });
  }

  function wireIdTagEditing(el, getId, setId) {
    el._getId = getId;
    el._setId = setId;

    if (el.dataset.idWired) return;
    el.dataset.idWired = "1";

    el.addEventListener("focus", () => {
      startEditSession(el, el._getId, el._setId);
    });

    el.addEventListener("input", () => {
      const value = readEditableText(el);
      const barrierEl = el.closest(".barrier");
      if (barrierEl) {
        getBarrierSegmentEls(barrierEl.dataset.barrierId).forEach((seg) => {
          const tag = seg.querySelector('[data-role="id"]');
          if (tag && tag !== el) writeEditableText(tag, value);
        });
      }
      positionAllConnectors();
    });

    el.addEventListener("blur", () => {
      handleEditBlur(el);
    });
  }

  function createCardElement(card, kind) {
    const el = document.createElement("article");
    el.className = "card";
    el.id = card.domId;
    el.dataset.kind = kind;

    const idTag = document.createElement("div");
    idTag.className = "id-tag";
    idTag.dataset.role = "id";
    idTag.id = card.idTagId;

    const desc = document.createElement("p");
    desc.className = "desc-text";
    desc.contentEditable = "true";
    desc.dataset.role = "description";

    el.append(idTag, desc);
    return el;
  }

  function createBarrierSegmentElement(barrier, seg, index) {
    const el = document.createElement("div");
    el.className = "barrier";
    el.id = segmentDomId(barrier, seg, index);
    el.dataset.barrierId = barrier.barrierId;

    const idTag = document.createElement("div");
    idTag.className = "id-tag";
    idTag.dataset.role = "id";
    idTag.id = segmentIdTagId(barrier, seg, index);

    const desc = document.createElement("p");
    desc.className = "desc-text";
    desc.contentEditable = "true";
    desc.dataset.role = "description";

    el.append(idTag, desc);
    barrierResizeObserver.observe(el);
    return el;
  }

  // ---------- Render ----------

  function syncCardElement(card, kind, col) {
    let el = document.getElementById(card.domId);
    const zone = kind === "cause" ? zoneLeft : zoneRight;
    if (!el) {
      el = createCardElement(card, kind);
      zone.appendChild(el);
    }

    applyPlacement(el, card.row, col, 1);

    const idTag = el.querySelector('[data-role="id"]');
    const desc = el.querySelector('[data-role="description"]');

    idTag.id = card.idTagId;
    idTag.dataset.target = card.connectorTarget;
    if (idTag !== document.activeElement) {
      writeEditableText(idTag, card.id);
    }

    if (desc !== document.activeElement) {
      desc.dataset.full = card.description;
      writeEditableText(desc, truncateDescription(card.description));
    }

    hooks.decorateCard?.(el, card, kind);

    wireDescriptionEditing(
      desc,
      () => card.description,
      (value) => {
        card.description = value;
      }
    );
    wireIdTagEditing(
      idTag,
      () => card.id,
      (value) => {
        card.id = value;
      }
    );

    return el;
  }

  function syncBarrierSegments(barrier, leaves, zone) {
    const segments = segmentsForRender(barrier, leaves);
    const wantedIds = new Set();

    segments.forEach((seg, index) => {
      const domId = segmentDomId(barrier, seg, index);
      wantedIds.add(domId);

      let el = document.getElementById(domId);
      if (!el) {
        el = createBarrierSegmentElement(barrier, seg, index);
        zone.appendChild(el);
      }

      el.dataset.barrierId = barrier.barrierId;
      el.dataset.strength = barrier.strength;
      el.dataset.status = barrier.status;
      if (barrier.everLinked) {
        el.dataset.protects = barrier.protects.join(",");
      } else {
        delete el.dataset.protects;
      }

      applyPlacement(el, seg.row, barrier.col, seg.rowSpan);

      const idTag = el.querySelector('[data-role="id"]');
      const desc = el.querySelector('[data-role="description"]');

      idTag.id = segmentIdTagId(barrier, seg, index);
      if (idTag !== document.activeElement) {
        writeEditableText(idTag, barrier.id);
      }

      if (desc !== document.activeElement) {
        desc.dataset.full = barrier.description;
        writeEditableText(desc, truncateDescription(barrier.description));
      }

      wireDescriptionEditing(
        desc,
        () => barrier.description,
        (value) => {
          barrier.description = value;
        }
      );
      wireIdTagEditing(
        idTag,
        () => barrier.id,
        (value) => {
          barrier.id = value;
        }
      );
    });

    zone.querySelectorAll(`.barrier[data-barrier-id="${barrier.barrierId}"]`).forEach((el) => {
      if (!wantedIds.has(el.id)) el.remove();
    });
  }

  function syncCenterAnchor(root, id) {
    if (!root) return null;
    let anchor = root.querySelector("[id^='id-']");
    if (!anchor) {
      anchor = document.createElement("span");
      anchor.hidden = true;
      anchor.tabIndex = -1;
      anchor.setAttribute("aria-hidden", "true");
      root.insertBefore(anchor, root.querySelector('[data-role="description"]'));
    }
    anchor.id = `id-${id}`;
    return anchor;
  }

  function renderCenter(s) {
    document.body.dataset.theme = s.meta.theme;
    document.querySelectorAll(".theme-toggle").forEach((b) => b.setAttribute("aria-checked", String(s.meta.theme === "dark")));
    document.querySelectorAll('[data-action="setTheme"]').forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.themeValue === s.meta.theme);
    });

    const hazardRoot = document.querySelector(".hazard");
    const topEventRoot = document.querySelector(".top-event");
    syncCenterAnchor(hazardRoot, s.hazard.id);
    syncCenterAnchor(topEventRoot, s.topEvent.id);

    const hazardDesc = hazardRoot?.querySelector('[data-role="description"]');
    if (hazardDesc && hazardDesc !== document.activeElement) {
      hazardDesc.dataset.full = s.hazard.label;
      writeEditableText(hazardDesc, truncateDescription(s.hazard.label));
    }
    if (hazardDesc) {
      wireDescriptionEditing(
        hazardDesc,
        () => s.hazard.label,
        (value) => {
          s.hazard.label = value;
        }
      );
    }

    const topEventDesc = topEventRoot?.querySelector('[data-role="description"]');
    if (topEventDesc && topEventDesc !== document.activeElement) {
      topEventDesc.dataset.full = s.topEvent.label;
      writeEditableText(topEventDesc, truncateDescription(s.topEvent.label));
    }
    if (topEventDesc) {
      wireDescriptionEditing(
        topEventDesc,
        () => s.topEvent.label,
        (value) => {
          s.topEvent.label = value;
        }
      );
    }
  }

  function applySelectionUI() {
    document.querySelectorAll(".card.is-selected, .hazard.is-selected, .top-event.is-selected").forEach((el) => {
      el.classList.remove("is-selected");
    });
    document.querySelectorAll(".barrier.is-multi-selected").forEach((el) => el.classList.remove("is-multi-selected"));
    ui.selectedBarrierIds.forEach((id) => {
      getBarrierSegmentEls(id).forEach((seg) => seg.classList.add("is-multi-selected"));
    });
    ui.selectedIds.forEach((domId) => {
      if (domId === "hazard") {
        document.querySelector(".hazard")?.classList.add("is-selected");
      } else if (domId === "top-event") {
        document.querySelector(".top-event")?.classList.add("is-selected");
      } else {
        document.getElementById(domId)?.classList.add("is-selected");
      }
    });
  }

  function applyLinkModeUI() {
    document.querySelectorAll(".card.link-target").forEach((card) => {
      card.classList.remove("link-target", "is-selected", "is-unaffected");
    });
    getBarrierSegmentEls(ui.activeBarrierId || "").forEach((seg) => {
      seg.classList.remove("is-selected");
    });

    const barrier = getActiveBarrierState();
    updateLinkBar();
    if (!barrier) {
      document.body.classList.remove("linking-mode");
      return;
    }

    document.body.classList.add("linking-mode");
    getBarrierSegmentEls(barrier.barrierId).forEach((seg) => seg.classList.add("is-selected"));

    const side = barrierSide(barrier.barrierId);
    const zone = side === "left" ? zoneLeft : zoneRight;
    const kind = side === "left" ? "cause" : "consequence";

    zone.querySelectorAll(`.card[data-kind="${kind}"]`).forEach((card) => {
      card.classList.add("link-target");
      const idTag = card.querySelector('[data-role="id"]');
      const idTagId = idTag ? idTag.id : null;
      const isProtected = !!idTagId && barrier.protects.includes(idTagId);
      card.classList.toggle("is-selected", isProtected);
      card.classList.toggle("is-unaffected", !isProtected);
    });
  }

  function render(s) {
    rebuildLeftGrid(s.left);
    rebuildRightGrid(s.right);
    renderCenter(s);

    const keptCauseIds = new Set();
    s.left.causes.forEach((card) => {
      syncCardElement(card, "cause", 1);
      keptCauseIds.add(card.domId);
    });
    zoneLeft.querySelectorAll('.card[data-kind="cause"]').forEach((el) => {
      if (!keptCauseIds.has(el.id)) el.remove();
    });

    const keptConsequenceIds = new Set();
    const consequenceCol = s.right.barrierCols + 1;
    s.right.consequences.forEach((card) => {
      syncCardElement(card, "consequence", consequenceCol);
      keptConsequenceIds.add(card.domId);
    });
    zoneRight.querySelectorAll('.card[data-kind="consequence"]').forEach((el) => {
      if (!keptConsequenceIds.has(el.id)) el.remove();
    });

    const keptLeftBarrierIds = new Set(s.left.barriers.map((b) => b.barrierId));
    s.left.barriers.forEach((barrier) => {
      syncBarrierSegments(barrier, s.left.causes, zoneLeft);
    });
    zoneLeft.querySelectorAll(".barrier").forEach((el) => {
      if (!keptLeftBarrierIds.has(el.dataset.barrierId)) el.remove();
    });

    const keptRightBarrierIds = new Set(s.right.barriers.map((b) => b.barrierId));
    s.right.barriers.forEach((barrier) => {
      syncBarrierSegments(barrier, s.right.consequences, zoneRight);
    });
    zoneRight.querySelectorAll(".barrier").forEach((el) => {
      if (!keptRightBarrierIds.has(el.dataset.barrierId)) el.remove();
    });

    applySelectionUI();
    applyLinkModeUI();
    fitAllBarrierDescriptions();
    updateTabOrder();
    hooks.rendered?.();
  }

  /** Apply a change, then lay the barriers out so none overlap (see layoutBarriers). `hint` says which barriers
      keep their column when two collide (prefer) and which give way (defer). */
  function commit(mutator, hint = {}) {
    mutator(state);
    ensureUids(state);
    layoutBarriers(state, "left", hint);
    layoutBarriers(state, "right", hint);
    validateState(state);
    render(state);
    buildConnectors();
    recordStateHistory();
    hooks.rendered?.();
  }

  /** Rows a barrier covers: from what it protects once linked, else from its authored segments. */
  function barrierRows(barrier, leaves) {
    const segs = barrier.everLinked ? computeBarrierSegments(barrier, leaves) : barrier.authoredSegments || [];
    const rows = new Set();
    segs.forEach((seg) => {
      for (let r = seg.row; r < seg.row + seg.rowSpan; r++) rows.add(r);
    });
    return rows;
  }

  /**
   * No two barriers in one column may cover the same row. Columns keep their order (it is the order along the
   * path to and from the top event); barriers that would overlap in a column get columns of their own right after
   * it, and empty columns are dropped. Within a column, `prefer`red barriers keep it first and `defer`red ones give
   * way first; otherwise the earlier barrier in the list keeps it.
   */
  function layoutBarriers(s, side, { prefer = [], defer = [] } = {}) {
    const zone = side === "left" ? s.left : s.right;
    const leaves = side === "left" ? s.left.causes : s.right.consequences;
    const barriers = zone.barriers || [];
    const first = side === "left" ? 2 : 1;
    const rank = (b) => (prefer.includes(b.barrierId) ? 0 : defer.includes(b.barrierId) ? 2 : 1);
    const order = new Map(barriers.map((b, i) => [b.barrierId, i]));
    // Group by the columns as they are now, before any barrier is given a new one.
    const groups = new Map();
    barriers.forEach((b) => groups.set(b.col, [...(groups.get(b.col) || []), b]));
    let next = first;
    [...groups.keys()].sort((a, b) => a - b).forEach((c) => {
      const group = groups.get(c)
        .sort((a, b) => rank(a) - rank(b) || order.get(a.barrierId) - order.get(b.barrierId));
      const taken = []; // taken[i]: rows used in output column next + i
      group.forEach((b) => {
        const rows = barrierRows(b, leaves);
        let i = taken.findIndex((t) => ![...rows].some((r) => t.has(r)));
        if (i < 0) { taken.push(new Set()); i = taken.length - 1; }
        rows.forEach((r) => taken[i].add(r));
        b.col = next + i;
      });
      next += taken.length;
    });
    zone.barrierCols = next - first;
  }

  // ---------- Connectors ----------

  function toBowtiePoint(el, edge) {
    const bowtieRect = bowtie.getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    let x = rect.left + rect.width / 2 - bowtieRect.left;
    let y = rect.top + rect.height / 2 - bowtieRect.top;
    if (edge === "left") x = rect.left - bowtieRect.left;
    else if (edge === "right") x = rect.right - bowtieRect.left;
    else if (edge === "top") y = rect.top - bowtieRect.top;
    else if (edge === "bottom") y = rect.bottom - bowtieRect.top;
    return { x, y };
  }

  function makeSvgLine() {
    const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line.setAttribute("stroke-width", "1");
    return line;
  }

  function connectorColor() {
    return getComputedStyle(document.body).getPropertyValue("--color-foreground").trim();
  }

  function buildConnectors() {
    clearConnectors();
    const lineColor = connectorColor();

    document.querySelectorAll("[data-target]").forEach((source) => {
      const anchorSource = source.closest(".card") || source;
      const side = anchorSource.closest("#zone-right") ? "right" : "left";
      const exitSocket = side === "left" ? "right" : "left";
      const bendEdge = side;
      const arriveSocket = side === "left" ? "left" : "right";

      source.dataset.target
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
        .forEach((targetId) => {
          const target = document.getElementById(targetId);
          if (!target) return;
          const anchorTarget = target.closest(".top-event") || target.closest(".card") || target;

          const lineA = makeSvgLine();
          const lineB = makeSvgLine();
          lineA.setAttribute("stroke", lineColor);
          lineB.setAttribute("stroke", lineColor);
          connectorsSvg.append(lineA, lineB);

          connectors.push({
            lineA,
            lineB,
            source: anchorSource,
            target: anchorTarget,
            bendEdge,
            exitSocket,
            arriveSocket,
          });
        });
    });

    const hazard = document.querySelector(".hazard");
    const topEvent = document.querySelector(".top-event");
    if (hazard && topEvent) {
      const line = makeSvgLine();
      line.setAttribute("stroke", lineColor);
      connectorsSvg.append(line);
      connectors.push({ kind: "hazard", lineA: line, lineB: null, source: hazard, target: topEvent });
    }

    positionAllConnectors();
    updateTabOrder();
  }

  function clearConnectors() {
    while (connectors.length) {
      const c = connectors.pop();
      c.lineA.remove();
      if (c.lineB) c.lineB.remove();
    }
  }

  function positionAllConnectors() {
    if (!connectors.length) return;

    const centerRect = zoneCenter.getBoundingClientRect();
    const bowtieRect = bowtie.getBoundingClientRect();
    const lineColor = connectorColor();

    connectors.forEach((c) => {
      if (c.kind === "hazard") {
        const sourcePt = toBowtiePoint(c.source, "bottom");
        const targetPt = toBowtiePoint(c.target, "top");
        c.lineA.setAttribute("x1", sourcePt.x);
        c.lineA.setAttribute("y1", sourcePt.y);
        c.lineA.setAttribute("x2", targetPt.x);
        c.lineA.setAttribute("y2", targetPt.y);
        c.lineA.setAttribute("stroke", lineColor);
        return;
      }

      const sourcePt = toBowtiePoint(c.source, c.exitSocket);
      const targetPt = toBowtiePoint(c.target, c.arriveSocket);
      const sourceRect = c.source.getBoundingClientRect();
      const bendY = sourceRect.top + sourceRect.height / 2 - bowtieRect.top;
      const bendX =
        c.bendEdge === "left" ? centerRect.left - bowtieRect.left : centerRect.right - bowtieRect.left;

      c.lineA.setAttribute("x1", sourcePt.x);
      c.lineA.setAttribute("y1", sourcePt.y);
      c.lineA.setAttribute("x2", bendX);
      c.lineA.setAttribute("y2", bendY);
      c.lineB.setAttribute("x1", bendX);
      c.lineB.setAttribute("y1", bendY);
      c.lineB.setAttribute("x2", targetPt.x);
      c.lineB.setAttribute("y2", targetPt.y);
      c.lineA.setAttribute("stroke", lineColor);
      c.lineB.setAttribute("stroke", lineColor);
    });
  }

  // ---------- Tab order ----------

  function fieldsOf(el) {
    return el ? Array.from(el.querySelectorAll(".desc-text, .link-chip")) : [];
  }

  function firstBarrierSegmentsInColumnOrder(zone) {
    const groups = new Map();
    zone.querySelectorAll(".barrier").forEach((seg) => {
      const id = seg.dataset.barrierId;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(seg);
    });
    return Array.from(groups.values())
      .map((segs) =>
        segs.sort(
          (a, b) =>
            Number(a.dataset.row) - Number(b.dataset.row) || Number(a.dataset.col) - Number(b.dataset.col)
        )[0]
      )
      .sort((a, b) => Number(a.dataset.col) - Number(b.dataset.col));
  }

  function updateTabOrder() {
    const toolbarBtns = Array.from(document.querySelectorAll(".toolbar .action-btn"));

    const causes = Array.from(zoneLeft.querySelectorAll('.card[data-kind="cause"]')).sort(
      (a, b) => Number(a.dataset.row) - Number(b.dataset.row)
    );
    const consequences = Array.from(zoneRight.querySelectorAll('.card[data-kind="consequence"]')).sort(
      (a, b) => Number(a.dataset.row) - Number(b.dataset.row)
    );
    const preventiveBarriers = firstBarrierSegmentsInColumnOrder(zoneLeft);
    const reactiveBarriers = firstBarrierSegmentsInColumnOrder(zoneRight);
    const hazard = document.querySelector(".hazard");
    const topEvent = document.querySelector(".top-event");

    const orderedFields = [
      ...causes.flatMap(fieldsOf),
      ...preventiveBarriers.flatMap(fieldsOf),
      ...fieldsOf(hazard),
      ...fieldsOf(topEvent),
      ...reactiveBarriers.flatMap(fieldsOf),
      ...consequences.flatMap(fieldsOf),
    ];

    let i = 1;
    [...toolbarBtns, ...orderedFields].forEach((el) => {
      el.tabIndex = i++;
    });

    document.querySelectorAll(".barrier .desc-text").forEach((f) => {
      if (!orderedFields.includes(f)) f.tabIndex = -1;
    });
  }

  // ---------- Selection & linking ----------

  function snapshotCardRows(side) {
    const cards = side === "left" ? state.left.causes : state.right.consequences;
    return cards.map((c) => ({ domId: c.domId, row: c.row }));
  }

  function snapshotBarrierCols(side) {
    const barriers = side === "left" ? state.left.barriers : state.right.barriers;
    return barriers.map((b) => ({ barrierId: b.barrierId, col: b.col }));
  }

  function cancelCardLayoutChanges() {
    if (!selectionLayoutSnapshot) return;
    const snap = selectionLayoutSnapshot;
    commit((s) => {
      const cards = snap.side === "left" ? s.left.causes : s.right.consequences;
      snap.rows.forEach(({ domId, row }) => {
        const card = cards.find((c) => c.domId === domId);
        if (card) card.row = row;
      });
    });
    selectionLayoutSnapshot = null;
    selectionLayoutDirty = false;
  }

  function clearComponentSelection() {
    clearKeyboardHover();
    ui.selectedIds.forEach((domId) => {
      if (domId === "hazard") document.querySelector(".hazard")?.classList.remove("is-selected");
      else if (domId === "top-event") document.querySelector(".top-event")?.classList.remove("is-selected");
      else document.getElementById(domId)?.classList.remove("is-selected");
    });
    ui.selectedIds.clear();
    ui.selectedBarrierIds.clear();
    document.querySelectorAll(".barrier.is-multi-selected").forEach((el) => el.classList.remove("is-multi-selected"));
    ui.selectionAnchorId = null;
    selectedFocusDomId = null;
    selectionLayoutSnapshot = null;
    selectionLayoutDirty = false;
  }

  function domIdForComponent(el) {
    if (el.classList.contains("hazard")) return "hazard";
    if (el.classList.contains("top-event")) return "top-event";
    return el.id;
  }

  function selectComponent(el) {
    if (!el) return;
    if (el.classList.contains("barrier")) {
      enterLinkMode(el.dataset.barrierId);
      return;
    }
    clearComponentSelection();
    const domId = domIdForComponent(el);
    selectedFocusDomId = domId;
    ui.selectionAnchorId = domId;
    ui.selectedIds.add(domId);
    el.classList.add("is-selected");
    if (el.classList.contains("card")) {
      const isLeft = !!state.left.causes.find((c) => c.domId === domId);
      const side = isLeft ? "left" : "right";
      selectionLayoutSnapshot = { side, rows: snapshotCardRows(side) };
      selectionLayoutDirty = false;
    }
  }

  function extendSelection(direction) {
    selectionLayoutSnapshot = null;
    selectionLayoutDirty = false;
    if (!selectedFocusDomId) return;
    const focusCard = findCardByDomId(selectedFocusDomId);
    if (!focusCard) return;
    if (!ui.selectionAnchorId) ui.selectionAnchorId = selectedFocusDomId;

    const anchor = findCardByDomId(ui.selectionAnchorId);
    if (!anchor) return;

    const isLeft = !!state.left.causes.find((c) => c.domId === ui.selectionAnchorId);
    const cards = isLeft ? state.left.causes : state.right.consequences;
    const siblings = [...cards].sort((a, b) => a.row - b.row);
    if (!siblings.length) return;

    const anchorRow = anchor.row;
    const focusRow = Math.max(1, Math.min(siblings.length, focusCard.row + direction));
    const lo = Math.min(anchorRow, focusRow);
    const hi = Math.max(anchorRow, focusRow);

    ui.selectedIds.clear();
    siblings.forEach((card) => {
      if (card.row < lo || card.row > hi) return;
      ui.selectedIds.add(card.domId);
      if (card.row === focusRow) selectedFocusDomId = card.domId;
    });
    applySelectionUI();
  }

  function toggleCardSelection(cardEl) {
    const domId = cardEl.id;
    if (ui.selectedIds.has(domId)) {
      ui.selectedIds.delete(domId);
      cardEl.classList.remove("is-selected");
      if (selectedFocusDomId === domId) {
        selectedFocusDomId = ui.selectedIds.values().next().value || null;
      }
      if (!ui.selectedIds.size) ui.selectionAnchorId = null;
      return;
    }

    const isLeft = !!state.left.causes.find((c) => c.domId === domId);
    const anchorIsLeft = ui.selectionAnchorId
      ? !!state.left.causes.find((c) => c.domId === ui.selectionAnchorId)
      : false;
    const sameType =
      selectedFocusDomId &&
      findCardByDomId(selectedFocusDomId) &&
      ui.selectionAnchorId &&
      anchorIsLeft === isLeft;

    if (!sameType) {
      selectComponent(cardEl);
      return;
    }

    ui.selectedIds.add(domId);
    cardEl.classList.add("is-selected");
    selectedFocusDomId = domId;
    selectionLayoutSnapshot = null;
    selectionLayoutDirty = false;
  }

  function clearLinkModeUI(prevBarrierId) {
    clearKeyboardHover();
    ui.activeBarrierId = null;
    linkModeSnapshot = null;
    document.body.classList.remove("linking-mode");
    document.querySelectorAll(".card.link-target").forEach((card) => {
      card.classList.remove("link-target", "is-selected", "is-unaffected", "is-keyboard-hover");
    });
    if (prevBarrierId) {
      getBarrierSegmentEls(prevBarrierId).forEach((seg) => seg.classList.remove("is-selected"));
    }
  }

  function enterLinkMode(barrierId) {
    if (ui.activeBarrierId === barrierId) return;
    applyLinkMode();
    clearComponentSelection();
    const side = barrierSide(barrierId);
    const barrier = side ? findBarrier(barrierId, side) : null;
    if (barrier) {
      const leaves = side === "left" ? state.left.causes : state.right.consequences;
      linkModeSnapshot = {
        barrierId,
        protects: [...barrier.protects],
        everLinked: barrier.everLinked,
        barrierCols: snapshotBarrierCols(side),
      };
      barrier.authoredSegments = computeBarrierSegments(barrier, leaves);
    }
    ui.activeBarrierId = barrierId;
    applyLinkModeUI();
    render(state);
    buildConnectors();
  }

  function cancelLinkMode() {
    if (!ui.activeBarrierId || !linkModeSnapshot) return;
    const prevBarrierId = ui.activeBarrierId;
    const side = barrierSide(prevBarrierId);
    const barrier = side ? findBarrier(prevBarrierId, side) : null;
    if (barrier && linkModeSnapshot.barrierId === prevBarrierId) {
      barrier.protects = [...linkModeSnapshot.protects];
      barrier.everLinked = linkModeSnapshot.everLinked;
      const leaves = side === "left" ? state.left.causes : state.right.consequences;
      barrier.authoredSegments = computeBarrierSegments(barrier, leaves);
    }
    if (side && linkModeSnapshot.barrierCols) {
      const barriers = side === "left" ? state.left.barriers : state.right.barriers;
      linkModeSnapshot.barrierCols.forEach(({ barrierId, col }) => {
        const b = barriers.find((x) => x.barrierId === barrierId);
        if (b) b.col = col;
      });
    }
    clearLinkModeUI(prevBarrierId);
    commit(() => {});
  }

  function applyLinkMode() {
    if (!ui.activeBarrierId) return;
    const prevBarrierId = ui.activeBarrierId;
    const side = barrierSide(prevBarrierId);
    const barrier = side ? findBarrier(prevBarrierId, side) : null;
    if (barrier) {
      const leaves = side === "left" ? state.left.causes : state.right.consequences;
      barrier.authoredSegments = computeBarrierSegments(barrier, leaves);
    }
    clearLinkModeUI(prevBarrierId);
    // A barrier whose protected paths changed gives way if it now overlaps another barrier in its column.
    commit(() => {}, { defer: [prevBarrierId] });
  }

  function exitLinkMode() {
    applyLinkMode();
  }

  function toggleProtection(cardEl) {
    const barrier = getActiveBarrierState();
    if (!barrier) return;
    const idTag = cardEl.querySelector('[data-role="id"]');
    if (!idTag) return;

    barrier.everLinked = true;
    const index = barrier.protects.indexOf(idTag.id);
    if (index >= 0) barrier.protects.splice(index, 1);
    else barrier.protects.push(idTag.id);

    applyLinkModeUI();
  }

  /** The number in a cause's or consequence's id (C12 → 12, K3 → 3), or null. */
  function idNumber(card) {
    const m = /(\d+)\s*$/.exec(String(card.id || ""));
    return m ? Number(m[1]) : null;
  }

  /** The cause or consequence a typed number points at: the one whose id ends in that number (not the row number). */
  function findLinkTargetByNumber(barrierId, n) {
    const cards = getLeafCardsInRowOrder(barrierId);
    if (cards.some((c) => idNumber(c) !== null)) return cards.find((c) => idNumber(c) === n) || null;
    return cards[n - 1] || null; // ids without numbers: fall back to the order on screen
  }

  // Alt+digits: the digits typed while Alt/Option is held; released Alt links (or unlinks) that number.
  let linkNumberChord = "";
  document.addEventListener("keyup", (evt) => {
    if (evt.key !== "Alt" || !linkNumberChord) return;
    evt.preventDefault(); // a lone Alt release would focus the browser's menu bar on Windows and Linux (Firefox, Edge)
    const n = Number(linkNumberChord);
    linkNumberChord = "";
    if (ui.activeBarrierId) {
      const cardState = findLinkTargetByNumber(ui.activeBarrierId, n);
      const cardEl = cardState && document.getElementById(cardState.domId);
      if (cardEl) toggleProtection(cardEl);
      else showStatus(`No cause or consequence with number ${n}`, "warning");
    }
    updateLinkBar();
  });
  window.addEventListener("blur", () => { if (linkNumberChord) { linkNumberChord = ""; updateLinkBar(); } });

  /** The bar next to the Add buttons: the ids of what the selected barrier protects (ids, not row numbers). */
  function updateLinkBar() {
    const bar = document.getElementById("linkBar");
    if (!bar) return;
    const barrier = getActiveBarrierState();
    if (!barrier) { linkNumberChord = ""; bar.textContent = ""; bar.style.visibility = "hidden"; return; }
    const cards = getLeafCardsInRowOrder(barrier.barrierId);
    const ids = cards.filter((c) => barrier.protects.includes(c.idTagId)).map((c) => c.id);
    const side = barrierSide(barrier.barrierId);
    const what = side === "left" ? "causes" : "consequences";
    const hint = side === "left" ? "Alt+digits link a cause by number" : "Alt+digits link a consequence by number";
    bar.textContent = `${barrier.id} protects ${what}: ${ids.length ? ids.join(", ") : "none"}` +
      (linkNumberChord ? `  ·  Alt+${linkNumberChord.split("").join("+")} → ${Number(linkNumberChord)}` : `  ·  ${hint}`);
    bar.style.visibility = "visible";
  }

  function getLeafCardsInRowOrder(barrierId) {
    const side = barrierSide(barrierId);
    const cards = side === "left" ? state.left.causes : state.right.consequences;
    return [...cards].sort((a, b) => a.row - b.row);
  }

  // ---------- Mutations ----------

  function applyLegendRow(barrierId, row) {
    commit((s) => {
      const side = barrierSide(barrierId);
      const barrier = findBarrier(barrierId, side);
      if (!barrier) return;
      if (row.dataset.status) barrier.status = row.dataset.status;
      if (row.dataset.strength) barrier.strength = row.dataset.strength;
    });
  }

  let statusTimer = null;
  /** A short message at the bottom right; a warning stays a little longer. */
  function showStatus(message, type = "info") {
    const el = document.getElementById("statusMessage");
    if (!el) return;
    el.textContent = message;
    el.className = `status-message show ${type}`;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { el.className = "status-message"; }, type === "warning" ? 6000 : 2500);
  }

  /** Move barriers one column left (-1) or right (+1), together. On each side the moved barriers keep their
      order and their target column; the barriers there that they would overlap take their place. Nothing moves
      if one of them is already at the edge. */
  function moveBarriers(barrierIds, direction) {
    const ids = [...new Set(barrierIds)];
    // Barriers belong together only on one side of the top event (design principles 5.4): warn, don't move.
    const sides = new Set(ids.map((id) => barrierSide(id)).filter(Boolean));
    if (sides.size > 1) {
      showStatus("Preventive and recovery barriers cannot be moved together. Shift+click to keep only the barriers on one side of the top event.", "warning");
      return false;
    }
    commit((s) => {
      ["left", "right"].forEach((side) => {
        const zone = side === "left" ? s.left : s.right;
        const leaves = side === "left" ? s.left.causes : s.right.consequences;
        const moving = zone.barriers.filter((b) => ids.includes(b.barrierId));
        if (!moving.length) return;
        const minCol = side === "left" ? 2 : 1;
        const maxCol = side === "left" ? 1 + zone.barrierCols : zone.barrierCols;
        if (moving.some((b) => b.col + direction < minCol || b.col + direction > maxCol)) return;
        // Furthest in the direction of travel first, so a block of barriers moves as a block.
        moving.sort((a, b) => (b.col - a.col) * direction);
        moving.forEach((b) => {
          const from = b.col;
          const to = from + direction;
          const rows = barrierRows(b, leaves);
          zone.barriers
            .filter((o) => !ids.includes(o.barrierId) && o.col === to && [...barrierRows(o, leaves)].some((r) => rows.has(r)))
            .forEach((o) => { o.col = from; });
          b.col = to;
        });
      });
    }, { prefer: ids });
  }

  function moveBarrierColumn(barrierId, direction) {
    moveBarriers([barrierId], direction);
  }

  /** Shift+click: add a barrier to the selection or take it out (as in the STPA workbench). */
  function toggleBarrierSelection(barrierId) {
    if (ui.activeBarrierId) {
      const active = ui.activeBarrierId;
      applyLinkMode();
      if (active !== barrierId) ui.selectedBarrierIds.add(active);
    }
    if (ui.selectedIds.size) {
      const keep = new Set(ui.selectedBarrierIds);
      clearComponentSelection();
      keep.forEach((id) => ui.selectedBarrierIds.add(id));
    }
    if (ui.selectedBarrierIds.has(barrierId)) ui.selectedBarrierIds.delete(barrierId);
    else ui.selectedBarrierIds.add(barrierId);
    applySelectionUI();
  }

  function moveCardRow(domId, direction) {
    commit((s) => {
      const cause = s.left.causes.find((c) => c.domId === domId);
      const isLeft = !!cause;
      const cards = isLeft ? s.left.causes : s.right.consequences;
      const card = cause || s.right.consequences.find((c) => c.domId === domId);
      if (!card) return;

      const maxRow = isLeft ? s.left.rows : s.right.rows;
      const currentRow = card.row;
      const targetRow = currentRow + direction;
      if (targetRow < 1 || targetRow > maxRow) return;

      const other = cards.find((c) => c.row === targetRow);
      card.row = targetRow;
      if (other) other.row = currentRow;

      const movedIds = [card.idTagId];
      if (other) movedIds.push(other.idTagId);
      const barriers = isLeft ? s.left.barriers : s.right.barriers;
      barriers.forEach((b) => {
        if (b.everLinked && b.protects.some((id) => movedIds.includes(id))) {
          // segments recomputed on render
        }
      });
    });
    selectionLayoutDirty = true;
  }

  function deleteCard(domId) {
    commit((s) => {
      const causeIndex = s.left.causes.findIndex((c) => c.domId === domId);
      const isLeft = causeIndex >= 0;
      const cards = isLeft ? s.left.causes : s.right.consequences;
      const index = isLeft ? causeIndex : s.right.consequences.findIndex((c) => c.domId === domId);
      if (index < 0) return;

      const removed = cards.splice(index, 1)[0];
      cards.sort((a, b) => a.row - b.row).forEach((c, i) => {
        c.row = i + 1;
      });

      if (isLeft) s.left.rows = Math.max(cards.length, 1);
      else s.right.rows = Math.max(cards.length, 1);

      const barriers = isLeft ? s.left.barriers : s.right.barriers;
      barriers.forEach((b) => {
        const idx = b.protects.indexOf(removed.idTagId);
        if (idx >= 0) b.protects.splice(idx, 1);
      });

      clearComponentSelection();
    });
  }

  function deleteBarrierGroup(barrierId) {
    commit((s) => {
      const side = barrierSide(barrierId);
      const barriers = side === "left" ? s.left.barriers : s.right.barriers;
      const index = barriers.findIndex((b) => b.barrierId === barrierId);
      if (index < 0) return;

      const removed = barriers.splice(index, 1)[0];
      clearLinkModeUI(barrierId);

      barriers.forEach((b) => {
        if (b.col > removed.col) b.col -= 1;
      });

      if (side === "left") {
        s.left.barrierCols = Math.max(s.left.barrierCols - 1, 0);
      } else {
        s.right.barrierCols = Math.max(s.right.barrierCols - 1, 0);
      }
    });
  }

  function addCause() {
    commit((s) => {
      s.meta.seq.cause += 1;
      s.left.rows += 1;
      const id = `C${s.meta.seq.cause}`;
      s.left.causes.push({
        id,
        domId: `c-${id}`,
        idTagId: `id-${id}`,
        description: "New cause description",
        row: s.left.rows,
        connectorTarget: `id-${s.topEvent.id}`,
      });
    });
  }

  function addConsequence() {
    commit((s) => {
      s.meta.seq.consequence += 1;
      s.right.rows += 1;
      const id = `K${s.meta.seq.consequence}`;
      s.right.consequences.push({
        id,
        domId: `c-${id}`,
        idTagId: `id-${id}`,
        description: "New consequence description",
        row: s.right.rows,
        connectorTarget: `id-${s.topEvent.id}`,
      });
    });
  }

  function addPreventiveBarrier() {
    commit((s) => {
      s.meta.seq.preventiveBarrier += 1;
      s.left.barrierCols += 1;
      const id = `P${s.meta.seq.preventiveBarrier}`;
      const barrierId = id.toLowerCase();
      const authoredSegments = [{ row: 1, rowSpan: s.left.rows }];
      const protects = inferProtectionsFromLeaves(authoredSegments, s.left.causes);
      s.left.barriers.push({
        barrierId,
        id,
        description: "New preventive barrier",
        col: 1 + s.left.barrierCols,
        strength: "Normal",
        status: "Unknown",
        protects,
        everLinked: false,
        authoredSegments,
      });
    });
  }

  function addReactiveBarrier() {
    commit((s) => {
      s.meta.seq.reactiveBarrier += 1;
      s.right.barrierCols += 1;
      const id = `R${s.meta.seq.reactiveBarrier}`;
      const barrierId = id.toLowerCase();
      const authoredSegments = [{ row: 1, rowSpan: s.right.rows }];
      const protects = inferProtectionsFromLeaves(authoredSegments, s.right.consequences);
      s.right.barriers.push({
        barrierId,
        id,
        description: "New reactive barrier",
        col: s.right.barrierCols,
        strength: "Normal",
        status: "Unknown",
        protects,
        everLinked: false,
        authoredSegments,
      });
    });
  }

  const THEME_KEY = "hfa-bowtie:theme";
  function setTheme(theme) {
    try { localStorage.setItem(THEME_KEY, theme); } catch (_) { /* private window */ }
    commit((s) => {
      s.meta.theme = theme;
    });
  }

  // ---------- Toolbar ----------

  const actions = {
    addCause,
    addPreventiveBarrier,
    addReactiveBarrier,
    addConsequence,
    setTheme: (btn) => setTheme(btn.dataset.themeValue),
    toggleTheme: () => setTheme(document.body.dataset.theme === "dark" ? "light" : "dark"),
    exportState: exportStateToFile,
    importState: () => openFile(),
    newDiagram: () => newDiagram(),
    undo,
    linkConsequence: () => hooks.editLinks?.(),
    toggleHelp: () => {
      const dlg = document.getElementById("help-dialog");
      if (!dlg) return;
      if (dlg.open) dlg.close();
      else dlg.showModal();
    },
    closeHelp: () => document.getElementById("help-dialog")?.close(),
  };

  // Modal help: keep keys from reaching the diagram's global shortcuts; Esc closes natively.
  document.getElementById("help-dialog")?.addEventListener("keydown", (evt) => {
    evt.stopPropagation();
    if (evt.key === "?") {
      evt.preventDefault();
      actions.closeHelp();
    }
  });

  /* The legend folds with ▾ on its header row; the choice is remembered (design principle 4.12). */
  (function legendFold() {
    const legend = document.getElementById("legend"), head = document.getElementById("legendToggle");
    if (!legend || !head) return;
    const KEY = "hfa-bowtie:legend-collapsed";
    const apply = (collapsed) => { legend.classList.toggle("collapsed", collapsed); head.setAttribute("aria-expanded", String(!collapsed)); };
    try { apply(localStorage.getItem(KEY) === "1"); } catch (_) { apply(false); }
    head.addEventListener("click", () => {
      const collapsed = !legend.classList.contains("collapsed");
      apply(collapsed);
      try { localStorage.setItem(KEY, collapsed ? "1" : "0"); } catch (_) { /* private window */ }
    });
  })();

  function flashButton(btn) {
    btn.classList.add("is-flashed");
    setTimeout(() => btn.classList.remove("is-flashed"), 150);
  }

  function runAction(btn) {
    const action = btn.dataset.action;
    if (action === "setTheme") actions.setTheme(btn);
    else if (actions[action]) actions[action]();
    flashButton(btn);
  }

  // ---------- Event handlers ----------

  function isModClick(evt) {
    return evt.metaKey || evt.ctrlKey;
  }

  document.querySelectorAll(".legend-row[data-status], .legend-row[data-strength]").forEach((row) => {
    row.addEventListener("click", () => {
      if (!ui.activeBarrierId) return;
      applyLegendRow(ui.activeBarrierId, row);
    });
  });

  // Undo / redo (Cmd/Ctrl+Z, Cmd/Ctrl+Shift+Z, Cmd/Ctrl+Y). A text field keeps the browser's own undo.
  document.addEventListener("keydown", (evt) => {
    if (!(evt.metaKey || evt.ctrlKey) || evt.altKey) return;
    const key = evt.key.toLowerCase();
    if (key !== "z" && key !== "y") return;
    const active = document.activeElement;
    if (active && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))) return;
    if (document.querySelector("dialog[open]")) return;
    evt.preventDefault();
    evt.stopImmediatePropagation();
    if (key === "y" || evt.shiftKey) redo();
    else undo();
  });

  // Selected barriers (Shift+click): Alt/Option+←/→ move them together (5.6), Esc clears the selection.
  document.addEventListener("keydown", (evt) => {
    if (ui.activeBarrierId || !ui.selectedBarrierIds.size) return;
    if (document.activeElement && document.activeElement.isContentEditable) return;
    if (evt.metaKey || evt.ctrlKey) return;
    if (!evt.shiftKey && (evt.key === "ArrowLeft" || evt.key === "ArrowRight")) {
      evt.preventDefault();
      evt.stopImmediatePropagation();
      moveBarriers([...ui.selectedBarrierIds], evt.key === "ArrowLeft" ? -1 : 1);
      return;
    }
    if (evt.altKey) return;
    if (evt.key === "Escape") {
      evt.preventDefault();
      evt.stopImmediatePropagation();
      clearComponentSelection();
    }
  });

  document.addEventListener("keydown", (evt) => {
    if (!ui.activeBarrierId) return;
    if (document.activeElement && document.activeElement.isContentEditable) return;

    if (evt.key === "Enter" && !evt.shiftKey) {
      if (document.activeElement?.matches?.(".link-chip, .crumb")) return;
      evt.preventDefault();
      evt.stopImmediatePropagation();
      const barrierId = ui.activeBarrierId;
      applyLinkMode();
      focusBarrierIdField(barrierId);
      return;
    }

    // Alt/Option held while digits are typed builds a number (Alt+1+2, release Alt, links number 12); see the keyup below.
    const digit = evt.altKey && !evt.metaKey && !evt.ctrlKey && !evt.shiftKey ? /^(?:Digit|Numpad)(\d)$/.exec(evt.code) : null;
    if (digit) {
      evt.preventDefault();
      evt.stopImmediatePropagation();
      linkNumberChord += digit[1];
      updateLinkBar();
      return;
    }

    // A selected barrier moves along the only direction it can: left or right (Alt/Option+arrow does the same).
    if (!evt.metaKey && !evt.ctrlKey && !evt.shiftKey && (evt.key === "ArrowLeft" || evt.key === "ArrowRight")) {
      evt.preventDefault();
      evt.stopImmediatePropagation();
      moveBarrierColumn(ui.activeBarrierId, evt.key === "ArrowLeft" ? -1 : 1);
      return;
    }

    if (evt.metaKey || evt.ctrlKey || evt.altKey) return;

    if (/^[1-9]$/.test(evt.key)) {
      const cardState = findLinkTargetByNumber(ui.activeBarrierId, Number(evt.key));
      if (cardState) {
        evt.preventDefault();
        evt.stopImmediatePropagation();
        const cardEl = document.getElementById(cardState.domId);
        if (cardEl) toggleProtection(cardEl);
      }
      return;
    }

    if (evt.key === "ArrowUp" || evt.key === "ArrowDown") {
      evt.preventDefault();
      evt.stopImmediatePropagation();
      navigateLinkTargets(evt.key === "ArrowUp" ? -1 : 1);
      return;
    }

    const legendRow = document.querySelector(`.legend-row[data-shortcut="${evt.key.toLowerCase()}"]`);
    if (legendRow) {
      evt.preventDefault();
      evt.stopImmediatePropagation();
      applyLegendRow(ui.activeBarrierId, legendRow);
    }
  });

  document.addEventListener("keydown", (evt) => {
    if (document.activeElement && document.activeElement.isContentEditable) return;
    if (ui.activeBarrierId) return;

    const arrowKeys = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"];
    if (!arrowKeys.includes(evt.key)) return;

    // A selected cause or consequence moves up and down (with or without Alt/Option); it cannot move sideways.
    if (
      !evt.metaKey &&
      !evt.ctrlKey &&
      !evt.shiftKey &&
      (evt.key === "ArrowUp" || evt.key === "ArrowDown") &&
      selectedFocusDomId &&
      findCardByDomId(selectedFocusDomId) &&
      ui.selectedIds.size <= 1
    ) {
      evt.preventDefault();
      evt.stopImmediatePropagation();
      moveCardRow(selectedFocusDomId, evt.key === "ArrowUp" ? -1 : 1);
      return;
    }

    if (
      evt.shiftKey &&
      !evt.altKey &&
      !evt.metaKey &&
      !evt.ctrlKey &&
      (evt.key === "ArrowUp" || evt.key === "ArrowDown") &&
      selectedFocusDomId &&
      findCardByDomId(selectedFocusDomId)
    ) {
      evt.preventDefault();
      evt.stopImmediatePropagation();
      extendSelection(evt.key === "ArrowUp" ? -1 : 1);
      return;
    }

    if (
      !evt.metaKey && !evt.ctrlKey && !evt.shiftKey &&
      (evt.key === "ArrowLeft" || evt.key === "ArrowRight") &&
      (evt.altKey || (selectedFocusDomId && findCardByDomId(selectedFocusDomId) && ui.selectedIds.size <= 1))
    ) {
      evt.preventDefault(); // the browser's Alt+←/→ history is stopped in the diagram; a selected card cannot move sideways
      evt.stopImmediatePropagation();
      return;
    }

    if (evt.metaKey || evt.ctrlKey || evt.altKey || evt.shiftKey) return; // Ctrl/⌘+arrow is not used (5.4)

    evt.preventDefault();
    evt.stopImmediatePropagation();
    navigateComponents(evt.key);
  });

  document.addEventListener("mousedown", (evt) => {
    if (evt.shiftKey && evt.target.closest(".barrier")) evt.preventDefault(); // no text selection on Shift+click
    const cardEl = evt.target.closest(".card");
    if (cardEl && cardEl.classList.contains("link-target")) evt.preventDefault();
    // A click on a block selects the block, not its text (as in STPA): the mouse does not put a caret in a text that is not
    // being edited; Enter does that. While a text is edited, a click inside it moves the caret as usual.
    const field = evt.target.closest(".id-tag, .desc-text");
    if (field && field !== document.activeElement) {
      evt.preventDefault();
      // Focus leaves whatever had it (an edited text is confirmed, a draft in the AI panel stays but loses the keys), so that
      // Enter after the click means "edit this block" and not "send the AI question".
      const had = document.activeElement;
      if (had && had !== document.body && had.blur) had.blur();
    }
  });

  // The mouse sets the indication on the object under it (a real movement only: a scroll under a still pointer does not).
  let lastPointer = [NaN, NaN];
  document.addEventListener("mousemove", (evt) => {
    if (evt.clientX === lastPointer[0] && evt.clientY === lastPointer[1]) return;
    lastPointer = [evt.clientX, evt.clientY];
    if (ui.activeBarrierId || isPanning) return;
    if (!bowtie.contains(evt.target)) return;
    const el = evt.target.closest(".card, .barrier, .hazard, .top-event");
    if (el === getKeyboardHoverEl() || (el?.classList.contains("barrier") && el.classList.contains("is-keyboard-hover"))) return;
    setIndicated(el);
  });
  bowtie.addEventListener("mouseleave", (evt) => {
    if (evt.relatedTarget?.closest?.(".cap-tip")) return; // onto the tooltip: the pointer is still with the object
    if (!ui.activeBarrierId) clearKeyboardHover();
  });

  document.addEventListener("click", (evt) => {
    if (evt.target.closest(".link-chip, .project-controls, .crumbs, #linkConsequence")) return; // handled by bowtie-project.js
    const clickedField = evt.target.closest(".id-tag, .desc-text");
    if (clickedField && clickedField === document.activeElement) return; // a click in the text being edited
    const editing = document.activeElement;
    if (editing && editing.isContentEditable && !editing.contains(evt.target)) editing.blur(); // a click elsewhere applies the edit
    const mod = isModClick(evt);
    const barrierEl = evt.target.closest(".barrier");
    if (evt.shiftKey && barrierEl) {
      evt.preventDefault();
      toggleBarrierSelection(barrierEl.dataset.barrierId);
      return;
    }
    const cardEl = evt.target.closest(".card");
    const hazardEl = evt.target.closest(".hazard");
    const topEventEl = evt.target.closest(".top-event");

    if (cardEl && cardEl.classList.contains("link-target") && !mod) {
      evt.preventDefault();
      toggleProtection(cardEl);
      return;
    }

    if (mod) {
      if (barrierEl) {
        enterLinkMode(barrierEl.dataset.barrierId);
        return;
      }
      if (cardEl && !ui.activeBarrierId) {
        toggleCardSelection(cardEl);
        return;
      }
      if (topEventEl && !ui.activeBarrierId) {
        selectComponent(topEventEl);
        return;
      }
      if (hazardEl && !ui.activeBarrierId) {
        selectComponent(hazardEl);
        return;
      }
    }

    if (barrierEl) {
      enterLinkMode(barrierEl.dataset.barrierId);
      return;
    }

    if (cardEl && !ui.activeBarrierId) {
      selectComponent(cardEl);
      return;
    }

    if (topEventEl && !ui.activeBarrierId) {
      selectComponent(topEventEl);
      return;
    }

    if (hazardEl && !ui.activeBarrierId) {
      selectComponent(hazardEl);
      return;
    }

    if (ui.activeBarrierId) exitLinkMode();
    else clearComponentSelection();

    if (!barrierEl && !cardEl && !hazardEl && !topEventEl) {
      // True empty-canvas click: nothing under the pointer was a component.
      // Chromium's contenteditable caret hit-testing can still snap focus into
      // a nearby desc-text/id-tag field in sparse grid gaps (e.g. the split
      // barrier gap) even though elementFromPoint confirms no node was hit —
      // blur it so the click reads as a plain deselect, not a text-edit open.
      const active = document.activeElement;
      if (active && active !== document.body && active.isContentEditable) {
        active.blur();
      }
    }
  });

  document.addEventListener(
    "keydown",
    (evt) => {
      if (evt.key === "Tab") blurNavigation = "tab";
    },
    true
  );

  document.addEventListener("keydown", (evt) => {
    const active = document.activeElement;
    // Enter on a focused link icon or breadcrumb step presses it.
    if (evt.key === "Enter" && active?.matches?.(".link-chip, .crumb")) return;

    if (active?.isContentEditable) {
      if (evt.key === "Escape") {
        evt.preventDefault();
        blurNavigation = "cancel";
        cancelEditSession();
        const component = active.closest(".card, .barrier, .hazard, .top-event");
        active.blur();
        blurNavigation = null;
        if (component) {
          clearComponentSelection();
          setKeyboardNavTarget(component, { select: false });
        }
        return;
      }

      if (evt.key === "Enter") {
        const isDesc = active.classList.contains("desc-text");
        if (isDesc && evt.shiftKey && !(evt.metaKey || evt.ctrlKey)) return;
        evt.preventDefault();
        blurNavigation = "apply";
        applyEditSession();
        active.blur();
        blurNavigation = null;
        const component = active.closest(".card, .barrier, .hazard, .top-event");
        if (evt.metaKey || evt.ctrlKey) {
          if (component?.classList.contains("barrier")) {
            enterLinkMode(component.dataset.barrierId);
          } else if (component) {
            selectComponent(component);
          }
        } else {
          finishEditingAfterApply(active);
        }
      }
      return;
    }

    if ((evt.key === "Enter" && !evt.shiftKey) || (evt.key === "F2" && !evt.ctrlKey && !evt.metaKey && !evt.altKey)) {
      if (handleEnterOnComponent(evt.key === "F2" ? { key: "Enter", shiftKey: false, preventDefault: () => evt.preventDefault() } : evt)) return;
    }

    if (evt.key === "Escape") {
      if (ui.activeBarrierId) cancelLinkMode();
      else if (selectionLayoutDirty) cancelCardLayoutChanges();
      else clearComponentSelection();
    }
  });

  document.addEventListener("keydown", (evt) => {
    if (evt.key !== "Backspace") return;
    if (document.activeElement && document.activeElement.isContentEditable) return;

    if (ui.activeBarrierId) {
      evt.preventDefault();
      deleteBarrierGroup(ui.activeBarrierId);
      return;
    }

    if (
      selectedFocusDomId &&
      selectedFocusDomId !== "hazard" &&
      selectedFocusDomId !== "top-event" &&
      findCardByDomId(selectedFocusDomId)
    ) {
      evt.preventDefault();
      const toDelete =
        ui.selectedIds.size > 1
          ? Array.from(ui.selectedIds).filter((id) => findCardByDomId(id))
          : [selectedFocusDomId];
      clearComponentSelection();
      toDelete.forEach((domId) => deleteCard(domId));
    }
  });

  document.querySelectorAll(".action-btn, .theme-toggle").forEach((btn) => {
    btn.addEventListener("click", () => runAction(btn));
  });

  document.addEventListener("keydown", (evt) => {
    if (document.activeElement && document.activeElement.isContentEditable) return;
    if (evt.metaKey || evt.ctrlKey || evt.altKey) return;
    const key = evt.key.toLowerCase();
    const btn = document.querySelector(`.action-btn[data-shortcut="${key}"]`);
    if (!btn) return;
    evt.preventDefault();
    runAction(btn);
  });

  // ---------- Pan ----------

  function setSpacePanArmed(armed) {
    spacePanArmed = armed;
    bowtieWrap?.classList.toggle("is-space-pan", armed);
    if (!armed && isPanning) endPan();
  }

  function beginPan(clientX, clientY) {
    if (!bowtieWrap) return;
    isPanning = true;
    panLast = { x: clientX, y: clientY };
    bowtieWrap.classList.add("is-panning");
  }

  function movePan(clientX, clientY) {
    if (!isPanning || !bowtieWrap) return;
    const dx = clientX - panLast.x;
    const dy = clientY - panLast.y;
    panLast = { x: clientX, y: clientY };
    bowtieWrap.scrollLeft -= dx;
    bowtieWrap.scrollTop -= dy;
  }

  function endPan() {
    if (!isPanning) return;
    isPanning = false;
    bowtieWrap?.classList.remove("is-panning");
    ignoreClickAfterPan = true;
  }

  bowtieWrap?.addEventListener(
    "click",
    (evt) => {
      if (!ignoreClickAfterPan) return;
      ignoreClickAfterPan = false;
      evt.preventDefault();
      evt.stopPropagation();
    },
    true
  );

  bowtieWrap?.addEventListener("mousedown", (evt) => {
    if (!spacePanArmed || evt.button !== 0) return;
    evt.preventDefault();
    beginPan(evt.clientX, evt.clientY);
  });

  window.addEventListener("mousemove", (evt) => {
    if (isPanning) {
      evt.preventDefault();
      movePan(evt.clientX, evt.clientY);
    }
  });

  window.addEventListener("mouseup", () => {
    endPan();
  });

  document.addEventListener("keydown", (evt) => {
    if (evt.code !== "Space" && evt.key !== " ") return;
    if (document.activeElement && document.activeElement.isContentEditable) return;
    if (document.activeElement && document.activeElement.closest("button, a, input, textarea, select")) return; // Space activates a focused button
    evt.preventDefault();
    if (!evt.repeat) setSpacePanArmed(true);
  });

  document.addEventListener("keyup", (evt) => {
    if (evt.code === "Space" || evt.key === " ") setSpacePanArmed(false);
  });

  window.addEventListener("blur", () => {
    setSpacePanArmed(false);
  });

  // ---------- Init ----------

  state = ensureUids(hydrateFromDom());
  try { if (localStorage.getItem(THEME_KEY) === "dark") state.meta.theme = "dark"; } catch (_) { /* private window */ }
  render(state);
  buildConnectors();
  markSaved();
  resetStateHistory();

  /** Replace the diagram (used by the AI panel); keeps the current theme, throws on validation errors.
      Ctrl/⌘+Z undoes it. */
  function replaceState(raw) {
    const next = normalizeImportedState(raw);
    next.meta.theme = state.meta.theme;
    const { errors } = validateImportState(next);
    if (errors.length) throw new Error(formatImportValidationMessage(errors, []));
    applyState(next, { record: true });
  }

  window.BowtieCore = {
    hooks,
    newUid,
    ensureUids,
    state: () => state,
    deserialize: deserializeState,
    validate: validateImportState,
    fileText,
    fingerprint,
    download,
    choose,
    showStatus,
    commit,
    askAboutUnsaved,
    /** Lay the barriers out as when the diagram is shown, so that showing it does not count as a change. */
    prepare: (s) => { ensureUids(s); layoutBarriers(s, "left"); layoutBarriers(s, "right"); return s; },
    /** Finish an edit and link mode, so that the current diagram can be left or saved. */
    settle: () => {
      if (document.activeElement?.isContentEditable) document.activeElement.blur();
      applyLinkMode();
    },
    /** The current diagram with its undo history, to come back to. */
    stash: () => ({ state, history: stateHistory, historyIndex: stateHistoryIndex, saved: savedFingerprint }),
    /** Show a stashed diagram; the theme stays as it is now. */
    restore: (doc) => {
      clearLinkModeUI(ui.activeBarrierId);
      editSession = null;
      clearComponentSelection();
      indicationOrigin = null;
      doc.state.meta.theme = state.meta.theme;
      state = doc.state;
      stateHistory = doc.history || [snapshotState()];
      stateHistoryIndex = doc.history ? doc.historyIndex : 0;
      savedFingerprint = doc.saved;
      render(state);
      buildConnectors();
    },
    markSaved: (value) => { savedFingerprint = value; },
    select: (el) => { if (ui.activeBarrierId) applyLinkMode(); if (el) selectComponent(el); else clearComponentSelection(); },
    currentCard: () => {
      const el = getKeyboardHoverEl() || getSelectedComponentEl();
      return el?.classList.contains("card") ? el : null;
    },
  };

  window.BowtieEditor = {
    getState: () => serializeState(),
    formatNote: FORMAT_NOTE, // the "$comment" written at the top of a saved file
    replaceState,
    undo,
    redo,
    // Selected cards / hazard / top event (dom ids) and the barrier in link mode.
    getSelection: () => ({ ids: [...ui.selectedIds], barrierId: ui.activeBarrierId, barrierIds: [...ui.selectedBarrierIds] }),
    hasUnsavedChanges,
  };

  const importStateInput = document.getElementById("import-state-file");
  if (importStateInput) {
    importStateInput.addEventListener("change", () => {
      const file = importStateInput.files?.[0];
      if (file) importStateFromFile(file);
      importStateInput.value = "";
    });
  }

  window.addEventListener("resize", () => {
    if (printing) return;
    fitAllBarrierDescriptions();
    positionAllConnectors();
  });

  // Print: freeze the on-screen layout size, scale it to fit one A4-landscape page
  // (10 mm margins, ~96 dpi) and keep connectors from being recomputed while scaled.
  let printing = false;
  const PRINT_MAX_W = 1040;
  const PRINT_MAX_H = 650;

  window.addEventListener("beforeprint", () => {
    fitAllBarrierDescriptions();
    positionAllConnectors();
    const rect = bowtie.getBoundingClientRect();
    const scale = Math.min(1, PRINT_MAX_W / rect.width, PRINT_MAX_H / rect.height);
    const root = document.documentElement.style;
    root.setProperty("--print-w", rect.width + "px");
    root.setProperty("--print-h", rect.height + "px");
    root.setProperty("--print-scale", String(scale));
    printing = true;
  });

  window.addEventListener("afterprint", () => {
    printing = false;
    const root = document.documentElement.style;
    ["--print-w", "--print-h", "--print-scale"].forEach((v) => root.removeProperty(v));
    fitAllBarrierDescriptions();
    positionAllConnectors();
  });

  const ro = new ResizeObserver(() => {
    if (printing) return;
    fitAllBarrierDescriptions();
    positionAllConnectors();
  });
  [zoneLeft, zoneCenter, zoneRight, bowtie].forEach((n) => ro.observe(n));
})();
