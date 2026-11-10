import { api } from "../api";
import type { Attachment, BoardStatsPayload, CardWorkspace, GhLink, GhStatus, Lane, LaneContext, LanePatch, Task, TaskPatch, WaitingState } from "../../../src/db";
import type { AgentSessionInfo, QueuedJobInfo } from "../../../src/autoreview";
import { MAX_RESULTS, searchBoard } from "../../../src/search";
import { nextPriority } from "./util";
import { initialProject, parseProjectHash, projectHash } from "./viewhash";

type EdenError = { value?: unknown };

function readHash(): string {
  try {
    return (typeof window !== "undefined" ? window.location?.hash : "") ?? "";
  } catch {
    return "";
  }
}

function writeHash(hash: string): void {
  try {
    const loc = typeof window !== "undefined" ? window.location : undefined;
    const path = loc?.pathname ?? "";
    const search = loc?.search ?? "";
    const url = `${path}${search}${hash}`;
    const h = (globalThis as any).history ?? (typeof history !== "undefined" ? history : undefined);
    h?.replaceState?.(null, "", url);
  } catch {
    /* history unavailable */
  }
}

function loadProjectFilter(): string {
  let stored = "";
  try {
    stored = localStorage.getItem("kanban-project") ?? "";
  } catch {
    /* storage unavailable */
  }
  return initialProject(stored, readHash());
}

function loadTagFilter(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem("kanban-tags") ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function loadPrioFilter(): "high" | "" {
  try {
    return localStorage.getItem("kanban-prio") === "high" ? "high" : "";
  } catch {
    return "";
  }
}

function loadBlockedOnly(): boolean {
  try {
    return localStorage.getItem("kanban-blocked-only") === "true";
  } catch {
    return false;
  }
}

function loadWaitingOnly(): boolean {
  try {
    return localStorage.getItem("kanban-waiting-only") === "true";
  } catch {
    return false;
  }
}

function loadShowEmptyLanes(): boolean {
  try {
    return localStorage.getItem("kanban-show-empty-lanes") === "true";
  } catch {
    return false;
  }
}

function loadView(): "board" | "list" | "velocity" {
  try {
    const v = localStorage.getItem("kanban-view");
    return v === "list" || v === "velocity" ? v : "board";
  } catch {
    return "board";
  }
}

function loadCollapsedLanes(): Set<string> {
  try {
    const raw = localStorage.getItem("kanban-collapsed-lanes");
    if (raw === null) return new Set(["archive"]);
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((x): x is string => typeof x === "string"))
      : new Set(["archive"]);
  } catch {
    return new Set(["archive"]);
  }
}

/**
 * Expanded parents in the board view (missing = collapsed — the board's default
 * is closed, unlike the list's). Exported because the store is an import-time
 * singleton: this is the read path's module API.
 */
export function loadExpandedParents(): Set<string> {
  try {
    const raw = localStorage.getItem("kanban-expanded-parents");
    if (raw === null) return new Set();
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((x): x is string => typeof x === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

class BoardStore {
  lanes = $state<Lane[]>([]);
  tasks = $state<Task[]>([]);
  /** Latest plan per card, keyed by task id (board payload). */
  plans = $state<Record<string, Attachment>>({});
  /** Cards waiting on the human (plan lane or dead session on any lane), keyed by task id (board payload, sparse). */
  waiting = $state<Record<string, WaitingState>>({});
  /** Sparse card-id → direct blocker ids (board payload). */
  blockedBy = $state<Record<string, string[]>>({});
  /** Sparse card-id → linked card ids, both directions (board payload). */
  links = $state<Record<string, string[]>>({});
  /** GitHub pr/issue links per card id (board payload, sparse). */
  ghLinks = $state<Record<string, GhLink[]>>({});
  /** Cached live GitHub state per url (from /gh/statuses; pending when absent). */
  ghStatuses = $state<Record<string, GhStatus>>({});
  /** Live implementation location of a card, keyed by task id (sparse). */
  workspaces = $state<Record<string, CardWorkspace>>({});
  /** Workflow context per lane that hosts one (board payload, sparse) — the lane ⚙ settings read this. */
  laneContexts = $state<Record<string, LaneContext>>({});
  stats = $state<BoardStatsPayload | null>(null);
  loading = $state(true);
  error = $state("");
  search = $state("");

  // the last refresh failed — its recovery is the only thing that may clear `error`
  #syncFailed = false;

  #projectFilter = $state(loadProjectFilter());

  /** Active project chip; persists to localStorage (kanban-project, same idea as kanban-theme) so a reload keeps the focus. */
  get projectFilter(): string {
    return this.#projectFilter;
  }

  set projectFilter(v: string) {
    this.#projectFilter = v;
    try {
      if (v === "") localStorage.removeItem("kanban-project");
      else localStorage.setItem("kanban-project", v);
    } catch {
      /* storage unavailable — the filter still works for this session */
    }
    writeHash(projectHash(v));
  }

  #tagFilter = $state<string[]>(loadTagFilter());

  /** Active tag chips (AND); persists as a JSON array under kanban-tags. */
  get tagFilter(): string[] {
    return this.#tagFilter;
  }

  set tagFilter(v: string[]) {
    const next = [...new Set(v)].sort();
    this.#tagFilter = next;
    try {
      if (next.length === 0) localStorage.removeItem("kanban-tags");
      else localStorage.setItem("kanban-tags", JSON.stringify(next));
    } catch {
      /* storage unavailable — the filter still works for this session */
    }
  }

  applyProjectHash(): void {
    const project = parseProjectHash(readHash());
    if (project !== this.#projectFilter) {
      this.projectFilter = project;
    }
  }

  #prioFilter = $state<"high" | "">(loadPrioFilter());

  get prioFilter(): "high" | "" {
    return this.#prioFilter;
  }

  set prioFilter(v: "high" | "") {
    this.#prioFilter = v;
    try {
      if (v === "") localStorage.removeItem("kanban-prio");
      else localStorage.setItem("kanban-prio", v);
    } catch {
      /* storage unavailable */
    }
  }

  #blockedOnly = $state<boolean>(loadBlockedOnly());

  get blockedOnly(): boolean {
    return this.#blockedOnly;
  }

  set blockedOnly(v: boolean) {
    this.#blockedOnly = v;
    try {
      if (!v) localStorage.removeItem("kanban-blocked-only");
      else localStorage.setItem("kanban-blocked-only", "true");
    } catch {
      /* storage unavailable */
    }
  }

  #waitingOnly = $state<boolean>(loadWaitingOnly());

  get waitingOnly(): boolean {
    return this.#waitingOnly;
  }

  set waitingOnly(v: boolean) {
    this.#waitingOnly = v;
    try {
      if (!v) localStorage.removeItem("kanban-waiting-only");
      else localStorage.setItem("kanban-waiting-only", "true");
    } catch {
      /* storage unavailable */
    }
  }

  #showEmptyLanes = $state<boolean>(loadShowEmptyLanes());

  /** Reveal zero-card lanes even under a project/tag filter (header eye chip); persists as kanban-show-empty-lanes. */
  get showEmptyLanes(): boolean {
    return this.#showEmptyLanes;
  }

  set showEmptyLanes(v: boolean) {
    this.#showEmptyLanes = v;
    try {
      if (!v) localStorage.removeItem("kanban-show-empty-lanes");
      else localStorage.setItem("kanban-show-empty-lanes", "true");
    } catch {
      /* storage unavailable */
    }
  }

  #view = $state<"board" | "list" | "velocity">(loadView());

  /** Active lens over the same data: lanes (board), hierarchy (list), or velocity metrics. Persists as kanban-view. */
  get view(): "board" | "list" | "velocity" {
    return this.#view;
  }

  set view(v: "board" | "list" | "velocity") {
    this.#view = v;
    try {
      localStorage.setItem("kanban-view", v);
    } catch {
      /* storage unavailable — the toggle still works for this session */
    }
  }

  /** Collapsed parents in the list view (missing = expanded — the list's default is open, unlike the board). */
  listCollapsed = $state<Set<string>>(new Set());

  toggleListCollapsed(id: string): void {
    const next = new Set(this.listCollapsed);
    if (!next.delete(id)) next.add(id);
    this.listCollapsed = next;
  }

  /** One-shot request from the palette / lane menu: the lane opens its rename or WIP-limit input. */
  laneEdit = $state<{ laneId: string; field: "name" | "limit" } | null>(null);

  collapsedLanes = $state<Set<string>>(loadCollapsedLanes());

  #persistCollapsed(): void {
    try {
      localStorage.setItem("kanban-collapsed-lanes", JSON.stringify([...this.collapsedLanes]));
    } catch {
      /* storage unavailable */
    }
  }

  toggleLaneCollapsed(id: string): void {
    const next = new Set(this.collapsedLanes);
    if (!next.delete(id)) next.add(id);
    this.collapsedLanes = next;
    this.#persistCollapsed();
  }

  setLaneCollapsed(id: string, collapsed: boolean): void {
    const next = new Set(this.collapsedLanes);
    if (collapsed) next.add(id);
    else next.delete(id);
    this.collapsedLanes = next;
    this.#persistCollapsed();
  }

  #persistExpanded(): void {
    try {
      localStorage.setItem("kanban-expanded-parents", JSON.stringify([...this.expanded]));
    } catch {
      /* storage unavailable */
    }
  }

  laneSearchHit(laneId: string): boolean {
    return this.search.trim() !== "" && this.visibleTasks(laneId).length > 0;
  }

  editing = $state<Task | null>(null);
  editMode = $state(false);
  expanded = $state<Set<string>>(loadExpandedParents());
  /** Card to scroll to and flash once the detail modal closes (search jumps). */
  flashId = $state<string | null>(null);
  /** In-flight pi agent sessions, keyed by task id (poll-driven: sessions emit no DB writes). */
  activity = $state<Record<string, AgentSessionInfo>>({});
  /** Queued agent jobs, no session yet, keyed by task id. */
  queued = $state<Record<string, QueuedJobInfo>>({});

  /** Server-known project names from the board payload (stored routes ∪ card tags) — refreshed over SSE. */
  projectNames = $state<string[]>([]);

  /** Every project the picker may switch to: card tags plus registered, possibly card-less routes. */
  readonly projects = $derived(
    [...new Set([...this.tasks.map((t) => t.project).filter((p) => p !== ""), ...this.projectNames])].sort(),
  );

  /** Every tag on any card, incl. archive — derived live, no tag table. */
  readonly tags = $derived([...new Set(this.tasks.flatMap((t) => t.tags))].sort());

  readonly visibleLanes = $derived(
    this.lanes
      .map((lane, index) => ({ lane, index }))
      .filter(
        ({ lane }) =>
          (this.#projectFilter === "" && this.#tagFilter.length === 0) ||
          this.showEmptyLanes ||
          this.visibleTasks(lane.id).length > 0,
      ),
  );

  readonly activeCount = $derived(
    this.tasks.filter(
      (t) =>
        t.laneId !== "archive" &&
        (this.#projectFilter === "" || t.project === this.#projectFilter) &&
        (this.#tagFilter.length === 0 || this.#tagFilter.every((tag) => t.tags.includes(tag))),
    ).length,
  );
  readonly waitingCount = $derived(this.tasks.filter((t) => t.laneId === "waiting").length);

  readonly searchResults = $derived(searchBoard(this.tasks, this.search, this.plans).slice(0, MAX_RESULTS));

  openCard(task: Task): void {
    this.editing = task;
    this.editMode = false;
  }

  openEditor(task: Task): void {
    this.editing = task;
    this.editMode = true;
  }

  closeCard(): void {
    this.editing = null;
    this.editMode = false;
  }

  visibleTasks(laneId: string): Task[] {
    return this.tasks
      .filter((t) => t.laneId === laneId)
      .filter((t) => this.matches(t))
      .filter((t) => !this.nestsUnder(t))
      .sort((a, b) => a.position - b.position);
  }

  laneCount(laneId: string): number {
    return this.tasks.filter((t) => t.laneId === laneId).length;
  }

  // ---------- hierarchy ----------

  taskById(id: string): Task | undefined {
    return this.tasks.find((t) => t.id === id);
  }

  /** Ancestor chain of a task, root first (epic → story). */
  ancestorsOf(id: string): Task[] {
    const chain: Task[] = [];
    let cur = this.taskById(id);
    while (cur?.parentId) {
      const parent = this.taskById(cur.parentId);
      if (!parent) break;
      chain.unshift(parent);
      cur = parent;
    }
    return chain;
  }

  /** True when the task passes the current search/project/tag filter. */
  matches(t: Task): boolean {
    if (this.projectFilter && t.project !== this.projectFilter) return false;
    if (this.#tagFilter.length > 0 && !this.#tagFilter.every((tag) => t.tags.includes(tag))) return false;
    if (this.prioFilter && t.priority !== this.prioFilter) return false;
    if (this.blockedOnly && !this.isBlocked(t.id)) return false;
    if (this.waitingOnly && t.laneId !== "waiting") return false;
    const q = this.search.trim().toLowerCase();
    return q ? `${t.title} ${t.note} ${t.id} ${t.project} ${t.tags.join(" ")}`.toLowerCase().includes(q) : true;
  }

  /** A card is blocked if any direct blocker is outside done or archive (soft blocking). */
  isBlocked(id: string): boolean {
    const blockers = this.blockedBy[id];
    if (!blockers || blockers.length === 0) return false;
    return blockers.some((bid) => {
      const bTask = this.taskById(bid);
      return !bTask || (bTask.laneId !== "done" && bTask.laneId !== "archive");
    });
  }

  /** True when the task renders nested under its parent (same lane, parent visible). */
  nestsUnder(task: Task): boolean {
    if (!task.parentId) return false;
    const parent = this.taskById(task.parentId);
    return !!parent && parent.laneId === task.laneId && this.matches(parent);
  }

  /** Direct children in position order, any lane. */
  childrenOf(id: string): Task[] {
    return this.tasks
      .filter((t) => t.parentId === id)
      .sort((a, b) => a.position - b.position || a.createdAt - b.createdAt);
  }

  /** All descendants of a task, breadth-first. */
  descendantsOf(id: string): Task[] {
    const out: Task[] = [];
    const walk = (tid: string): void => {
      for (const child of this.childrenOf(tid)) {
        out.push(child);
        walk(child.id);
      }
    };
    walk(id);
    return out;
  }

  /** Same-lane children that pass the current filter — the ones nested on the board. */
  nestedChildren(task: Task): Task[] {
    return this.childrenOf(task.id).filter((t) => t.laneId === task.laneId && this.matches(t));
  }

  /** Done/total over all descendants, any lane. */
  progressOf(task: Task): { done: number; total: number } {
    const all = this.descendantsOf(task.id);
    return { done: all.filter((t) => t.laneId === "done").length, total: all.length };
  }

  toggleExpanded(id: string): void {
    const next = new Set(this.expanded);
    if (!next.delete(id)) next.add(id);
    this.expanded = next;
    this.#persistExpanded();
  }

  /** Jump from a search result: reveal the task on the board, then open it. */
  jumpTo(task: Task): void {
    const next = new Set(this.expanded);
    for (const ancestor of this.ancestorsOf(task.id)) next.add(ancestor.id);
    this.expanded = next;
    this.#persistExpanded();
    this.setLaneCollapsed(task.laneId, false);
    this.flashId = task.id;
    this.search = "";
    this.openCard(task);
  }

  private fail(error: EdenError): void {
    const value = error.value as { error?: string } | undefined;
    this.error = value?.error ?? "request failed";
  }

  /** The sync after a landed user action: any stale error from an earlier
   *  failed action is obsolete, so clear it. Background syncs (plain
   *  refresh()) never get this power — see the refresh() note. */
  async #actionSync(): Promise<void> {
    this.error = "";
    await this.refresh();
  }

  async refresh(): Promise<void> {
    // the stats payload follows the project chip, so the velocity view never
    // reports another project's work under a filter
    const statsQuery = { project: this.projectFilter || undefined };
    const [boardRes, statsRes, ghRes] = await Promise.all([
      api.board.get(),
      api.stats.get({ query: statsQuery }),
      api.gh.statuses.get(),
    ]);
    if (boardRes.error) {
      this.fail(boardRes.error);
      this.#syncFailed = true;
      return;
    }
    if (!statsRes.error && statsRes.data) {
      this.stats = statsRes.data as BoardStatsPayload;
    }
    if (!ghRes.error && ghRes.data) {
      const statuses: Record<string, GhStatus> = {};
      for (const s of ghRes.data.statuses) statuses[s.url] = s;
      this.ghStatuses = statuses;
    }
    // SSE bursts resolve mid-flight around action failures — an unrelated
    // background refresh says nothing about a failed action and must not
    // erase it (the error-bar would never paint). The bar clears when the
    // failing sync recovers, when a user action lands (#actionSync), or by
    // an explicit dismiss — never on a mere background refresh.
    if (this.#syncFailed) {
      this.#syncFailed = false;
      this.error = "";
    }
    this.lanes = boardRes.data.lanes;
    this.tasks = boardRes.data.tasks;
    this.plans = boardRes.data.plans;
    this.waiting = boardRes.data.waiting ?? {}; // guards the dev-restart window against a pre-change API payload
    this.blockedBy = boardRes.data.blockedBy ?? {};
    this.links = boardRes.data.links ?? {};
    this.ghLinks = boardRes.data.ghLinks ?? {};
    this.workspaces = boardRes.data.workspaces ?? {};
    this.laneContexts = boardRes.data.laneContexts ?? {}; // guards the dev-restart window like the other optional fields
    this.projectNames = boardRes.data.projectNames ?? [];
    this.loading = false;
    const laneIds = new Set(this.lanes.map((l) => l.id));
    const liveCollapsed = new Set([...this.collapsedLanes].filter((id) => laneIds.has(id)));
    if (liveCollapsed.size !== this.collapsedLanes.size) {
      this.collapsedLanes = liveCollapsed;
      this.#persistCollapsed();
    }
    // expanded ids are pruned by card existence in the payload, never by filter visibility
    const taskIds = new Set(this.tasks.map((t) => t.id));
    const liveExpanded = new Set([...this.expanded].filter((id) => taskIds.has(id)));
    if (liveExpanded.size !== this.expanded.size) {
      this.expanded = liveExpanded;
      this.#persistExpanded();
    }
    // a stored project whose tag no longer exists (renamed, or its last card dropped the tag)
    // resets to "all" — an active filter with no visible chip would be a silent empty board
    if (this.projectFilter !== "" && !this.projects.includes(this.projectFilter)) {
      this.projectFilter = "";
    }
    // a multi-tag filter prunes dead tags individually and keeps the live ones
    const live = this.#tagFilter.filter((tag) => this.tags.includes(tag));
    if (live.length !== this.#tagFilter.length) this.tagFilter = live;
  }

  async pollActivity(): Promise<void> {
    const { data, error } = await api.activity.get();
    if (error) return;
    const next: Record<string, AgentSessionInfo> = {};
    for (const session of data.sessions) next[session.taskId] = session;
    this.activity = next;
    const nextQ: Record<string, QueuedJobInfo> = {};
    for (const job of data.queued ?? []) nextQ[job.taskId] = job;
    this.queued = nextQ;
  }

  async addTask(laneId: string, title: string, project = this.projectFilter, parentId?: string, elaborate = false): Promise<Task | null> {
    const { data, error } = await api.tasks.post({ title, lane: laneId, project: project || undefined, parent: parentId, elaborate: elaborate || undefined });
    if (error) {
      this.fail(error);
      return null;
    }
    await this.#actionSync();
    return (data as Task) ?? null;
  }

  async updateTask(id: string, patch: TaskPatch): Promise<void> {
    const { error } = await api.tasks({ id }).patch(patch);
    if (error) return this.fail(error);
    await this.#actionSync();
  }

  /** The priority chip's click: cycle high → normal → low, optimistic with
   * revert-on-failure (hquwn) — the chip flips immediately, the PATCH follows. */
  async cyclePriority(id: string): Promise<void> {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return;
    const prev = task.priority;
    const next = nextPriority(prev);
    task.priority = next;
    const { error } = await api.tasks({ id }).patch({ priority: next });
    if (error) {
      task.priority = prev;
      return this.fail(error);
    }
    await this.refresh();
  }

  async addLink(id: string, target: string): Promise<boolean> {
    const { error } = await api.tasks({ id }).links.post({ target });
    if (error) {
      this.fail(error);
      return false;
    }
    await this.#actionSync();
    return true;
  }

  async removeLink(id: string, targetId: string): Promise<void> {
    const { error } = await api.tasks({ id }).links({ targetId }).delete();
    if (error) return this.fail(error);
    await this.#actionSync();
  }

  /** Attach a GitHub pr/issue ref to a card; false carries the toast. */
  async addGhLink(id: string, ref: string): Promise<boolean> {
    const { error } = await api.tasks({ id }).gh.post({ ref });
    if (error) {
      this.fail(error);
      return false;
    }
    await this.#actionSync();
    return true;
  }

  async removeGhLink(id: string, linkId: string): Promise<void> {
    const { error } = await api.tasks({ id }).gh({ linkId }).delete();
    if (error) return this.fail(error);
    await this.#actionSync();
  }

  /** Append one blocker (full-set replace PATCH). Returns null on success, the
   *  API error message (409 cycle/self, 404 unknown ref) on failure — inline
   *  surfacing, not board.error. No-op returning null when already a blocker. */
  async addBlocker(id: string, blockerId: string): Promise<string | null> {
    const current = this.blockedBy[id] ?? [];
    if (current.includes(blockerId)) return null;
    const { error } = await api.tasks({ id }).patch({ blockedBy: [...current, blockerId] });
    if (error) {
      const value = error.value as { error?: string } | undefined;
      return value?.error ?? "request failed";
    }
    await this.#actionSync();
    return null;
  }

  /** Remove one blocker edge (full-set replace PATCH, remaining ids). Returns
   *  null on success, the error message on failure. No-op returning null when
   *  absent. */
  async removeBlocker(id: string, blockerId: string): Promise<string | null> {
    const current = this.blockedBy[id] ?? [];
    if (!current.includes(blockerId)) return null;
    const { error } = await api.tasks({ id }).patch({ blockedBy: current.filter((b) => b !== blockerId) });
    if (error) {
      const value = error.value as { error?: string } | undefined;
      return value?.error ?? "request failed";
    }
    await this.#actionSync();
    return null;
  }

  /** Move a card to a lane. `before` anchors it directly ahead of another card
   * in that lane (exact placement); without an anchor the card appends. Never
   * send a numeric index from the board — the server resolves it against the
   * lane's full flat order, where hidden nested children shift every index. */
  async moveTask(id: string, laneId: string, placement?: { before?: string }): Promise<void> {
    await this.updateTask(id, placement?.before ? { lane: laneId, before: placement.before } : { lane: laneId });
  }

  async deleteTask(id: string, force = false): Promise<void> {
    const { error } = await api.tasks({ id }).delete(null, { query: force ? { force: "true" } : undefined });
    if (error) return this.fail(error);
    this.closeCard();
    await this.#actionSync();
  }

  async resumeSession(id: string): Promise<void> {
    const { error } = await api.tasks({ id }).resume.post({});
    if (error) return this.fail(error);
    await this.pollActivity();
    await this.#actionSync();
  }

  /** Kill one live agent session (the per-session stop); the death comment and resume offer land via the normal loop path. */
  async stopSession(id: string): Promise<void> {
    const { error } = await api.sessions({ taskId: id }).delete();
    if (error) return this.fail(error);
    await this.pollActivity();
    await this.refresh();
  }

  async elaborate(id: string): Promise<void> {
    const { error } = await api.tasks({ id }).elaborate.post({});
    if (error) return this.fail(error);
    await this.pollActivity();
    await this.#actionSync();
  }

  async addLane(name: string): Promise<boolean> {
    const { error } = await api.lanes.post({ name });
    if (error) {
      this.fail(error);
      return false;
    }
    await this.#actionSync();
    return true;
  }

  async updateLane(id: string, patch: LanePatch): Promise<void> {
    const { error } = await api.lanes({ id }).patch(patch);
    if (error) return this.fail(error);
    await this.#actionSync();
  }

  async renameLane(id: string, name: string): Promise<void> {
    await this.updateLane(id, { name });
  }

  async setLaneLimit(id: string, wipLimit: number | null): Promise<void> {
    await this.updateLane(id, { wipLimit });
  }

  async moveLane(id: string, index: number): Promise<void> {
    await this.updateLane(id, { index });
  }

  /** Anchor-based reorder (the drag surfaces and `kanban lane mv` parity); null appends literal last. */
  async moveLaneBefore(id: string, before: string | null): Promise<void> {
    const { error } = await api.lanes({ id }).patch({ before });
    if (error) return this.fail(error);
    await this.#actionSync();
  }

  async removeLane(id: string): Promise<void> {
    const { error } = await api.lanes({ id }).delete();
    if (error) return this.fail(error);
    await this.#actionSync();
  }
}

export const board = new BoardStore();
