<script lang="ts">
  import { flip } from "svelte/animate";
  import { Ellipsis } from "@lucide/svelte";
  import Dropdown from "./Dropdown.svelte";
  import type { Lane } from "../../../src/db";
  import { board } from "./board.svelte";
  import { agents } from "./agents.svelte";
  import { drag, FLIP_DURATION_MS } from "./drag.svelte";
  import { laneDrag } from "./laneDrag.svelte";
  import CardView from "./Card.svelte";
  import Composer from "./Composer.svelte";
  import { laneDwellLabel } from "./statsview";
  import { laneColor } from "./util";

  let { lane, index }: { lane: Lane; index: number } = $props();

  /** empty-lane copy; null = say nothing (history lanes) */
  const EMPTY_HINT: Record<string, string | null> = {
    waiting: "nothing is waiting on you",
    backlog: "add one below, or: kanban add \"title\"",
    done: null,
    archive: null,
  };

  let composing = $state(false);
  let renaming = $state(false);
  let renameValue = $state("");
  let editingLimit = $state(false);
  let limitValue = $state("");
  let menuOpen = $state(false);

  function startRename() {
    renameValue = lane.name;
    renaming = true;
  }

  function startLimit() {
    limitValue = lane.wipLimit === null ? "" : String(lane.wipLimit);
    editingLimit = true;
  }

  // palette hand-off: "rename X" / "set WIP limit for X" land here
  $effect(() => {
    const req = board.laneEdit;
    if (!req || req.laneId !== lane.id) return;
    board.laneEdit = null;
    if (req.field === "name") startRename();
    else startLimit();
  });

  function focusSelect(node: HTMLInputElement) {
    node.focus();
    node.select();
  }

  let count = $derived(
    board.projectFilter !== "" ? board.visibleTasks(lane.id).length : board.laneCount(lane.id),
  );
  let isArchive = $derived(lane.id === "archive");
  let collapsed = $derived(board.collapsedLanes.has(lane.id) && !board.laneSearchHit(lane.id));

  function commitRename() {
    renaming = false;
    const name = renameValue.trim();
    if (name && name !== lane.name) board.renameLane(lane.id, name);
  }

  function commitLimit() {
    editingLimit = false;
    const v = limitValue.trim();
    if (v === "") {
      if (lane.wipLimit !== null) board.setLaneLimit(lane.id, null);
    } else if (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 999) {
      if (Number(v) !== lane.wipLimit) board.setLaneLimit(lane.id, Number(v));
    }
    // anything else cancels
  }

  const dragOpts = {
    get lanes() {
      return board.lanes;
    },
    axis: "x" as const,
    elementOf: (id: string) => document.querySelector(`section.lane[data-lane="${CSS.escape(id)}"]`) as HTMLElement | null,
    scrollElement: () => document.querySelector("main.board") as HTMLElement | null,
    onCommit: (id: string, anchor: string | null) => void board.moveLaneBefore(id, anchor),
  };
</script>

{#if collapsed}
  <section
    class="lane collapsed"
    data-lane={lane.id}
    style="--accent: {laneColor(index)}"
    role="group"
    aria-label="{lane.name} (collapsed)"
  >
    <button
      class="collapsed-head"
      title="expand {lane.name}"
      onclick={() => board.setLaneCollapsed(lane.id, false)}
      onpointerdown={(e) => laneDrag.press(e, lane.id, dragOpts)}
    >
      <span class="lane-dot"></span>
      <span class="collapsed-name">{lane.name}</span>
      <span class="count" class:over={lane.wipLimit !== null && count > lane.wipLimit}>
        {lane.wipLimit === null ? count : `${count}/${lane.wipLimit}`}
      </span>
    </button>
  </section>
{:else}
  <section
    class="lane"
    class:archive-lane={isArchive}
    class:lane-dragged={laneDrag.draggingLaneId === lane.id}
    data-lane={lane.id}
    style="--accent: {laneColor(index)}"
    role="group"
    aria-label={lane.name}
  >
    {#if laneDrag.dropBefore === lane.id}
      <div class="lane-drop-line"></div>
    {/if}
    <header class="lane-head" role="presentation" onpointerdown={(e) => laneDrag.press(e, lane.id, dragOpts)}>
      <span class="lane-dot"></span>
      {#if renaming}
        <input
          class="rename"
          aria-label="rename {lane.name}"
          use:focusSelect
          bind:value={renameValue}
          onblur={commitRename}
          onkeydown={(e) => {
            if (e.key === "Enter") commitRename();
            if (e.key === "Escape") renaming = false;
          }}
        />
      {:else}
        <h2 title="{lane.description} (double-click or ⋯ menu to rename)" ondblclick={startRename}>
          {lane.name}
        </h2>
      {/if}
      {#if editingLimit}
        <input
          class="rename limit-input"
          bind:value={limitValue}
          title="WIP limit — Enter sets, empty clears, Escape cancels"
          onblur={commitLimit}
          onkeydown={(e) => {
            if (e.key === "Enter") commitLimit();
            if (e.key === "Escape") editingLimit = false;
          }}
        />
      {:else}
        <span
          class="count"
          class:over={lane.wipLimit !== null && count > lane.wipLimit}
          title="{lane.wipLimit === null ? 'no WIP limit' : `WIP limit ${lane.wipLimit}`} — double-click or ⋯ menu to change"
          role="presentation"
          ondblclick={startLimit}
        >
          {lane.wipLimit === null ? count : `${count}/${lane.wipLimit}`}
        </span>
      {/if}
      {#if laneDwellLabel(board.stats, lane.id)}
        <span class="lane-dwell" title="average time per card in this lane">{laneDwellLabel(board.stats, lane.id)}</span>
      {/if}
      <span class="lane-tools">
        {#if lane.id !== "waiting" && lane.id !== "done" && lane.id !== "archive"}
          <button title="lane workflow settings" aria-label="configure {lane.name}" onclick={() => agents.openLane(lane.id)}>⚙</button>
        {/if}
        <button title="collapse lane" aria-label="collapse {lane.name}" onclick={() => board.setLaneCollapsed(lane.id, true)}>«</button>
        <span class="picker-wrap lane-menu">
          <button
            type="button"
            title="more lane actions"
            aria-label="more actions for {lane.name}"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onclick={() => (menuOpen = !menuOpen)}
          >
            <Ellipsis size={14} strokeWidth={1.75} />
          </button>
          <Dropdown open={menuOpen} onclose={() => (menuOpen = false)}>
            <div class="picker-list">
              <button type="button" class="picker-row" role="menuitem" onclick={() => { menuOpen = false; startRename(); }}>rename</button>
              <button type="button" class="picker-row" role="menuitem" onclick={() => { menuOpen = false; startLimit(); }}>
                {lane.wipLimit === null ? "set WIP limit" : "change WIP limit"}
              </button>
              {#if !lane.fixed && index > 0}
                <button type="button" class="picker-row" role="menuitem" onclick={() => { menuOpen = false; board.moveLane(lane.id, index - 1); }}>move left</button>
              {/if}
              {#if !lane.fixed && index < board.lanes.length - 1}
                <button type="button" class="picker-row" role="menuitem" onclick={() => { menuOpen = false; board.moveLane(lane.id, index + 1); }}>move right</button>
              {/if}
              {#if !lane.fixed}
                <button type="button" class="picker-row danger" role="menuitem" onclick={() => { menuOpen = false; board.removeLane(lane.id); }}>delete lane</button>
              {/if}
            </div>
          </Dropdown>
        </span>
      </span>
    </header>

    <div class="cards">
      {#each drag.displayTasks(lane.id) as task (task.id)}
        <div animate:flip={{ duration: FLIP_DURATION_MS }}>
          <CardView {task} />
        </div>
      {/each}
      {#if count === 0 && !drag.displayTasks(lane.id).length && EMPTY_HINT[lane.id] !== null}
        <p class="lane-empty">{EMPTY_HINT[lane.id] ?? "drop a card here"}</p>
      {/if}
    </div>

    {#if composing}
      <Composer {lane} onclose={() => (composing = false)} />
    {:else}
      <button class="add-card" onclick={() => (composing = true)}>+ add a card</button>
    {/if}
  </section>
{/if}
