import { createSignal } from "solid-js";

export const DEFAULT_MAX_HISTORY = 64;
export const DEFAULT_COALESCE_MS = 650;

export interface HistoryEntry<T> {
  readonly label: string;
  readonly snapshot: T;
}

/**
 * Bounded Undo/Redo history stack with drag/slider coalescing so continuous adjustments
 * collapse into one history step while keeping memory & unreachable audio assets bounded.
 */
export class HistoryManager<T> {
  private readonly maxEntries: number;
  private readonly coalesceMs: number;
  private readonly undoStack: HistoryEntry<T>[] = [];
  private readonly redoStack: HistoryEntry<T>[] = [];
  private lastMergeKey: string | null = null;
  private lastPushMs = 0;
  private pointerActive = false;

  readonly canUndo: () => boolean;
  private readonly setCanUndo: (v: boolean) => void;
  readonly canRedo: () => boolean;
  private readonly setCanRedo: (v: boolean) => void;
  readonly undoLabel: () => string | null;
  private readonly setUndoLabel: (v: string | null) => void;
  readonly redoLabel: () => string | null;
  private readonly setRedoLabel: (v: string | null) => void;
  readonly undoCount: () => number;
  private readonly setUndoCount: (v: number) => void;
  readonly redoCount: () => number;
  private readonly setRedoCount: (v: number) => void;

  constructor(maxEntries = DEFAULT_MAX_HISTORY, coalesceMs = DEFAULT_COALESCE_MS) {
    this.maxEntries = Math.max(1, maxEntries);
    this.coalesceMs = Math.max(0, coalesceMs);

    const [canUndo, setCanUndo] = createSignal(false);
    const [canRedo, setCanRedo] = createSignal(false);
    const [undoLabel, setUndoLabel] = createSignal<string | null>(null);
    const [redoLabel, setRedoLabel] = createSignal<string | null>(null);
    const [undoCount, setUndoCount] = createSignal(0);
    const [redoCount, setRedoCount] = createSignal(0);

    this.canUndo = canUndo;
    this.setCanUndo = setCanUndo;
    this.canRedo = canRedo;
    this.setCanRedo = setCanRedo;
    this.undoLabel = undoLabel;
    this.setUndoLabel = setUndoLabel;
    this.redoLabel = redoLabel;
    this.setRedoLabel = setRedoLabel;
    this.undoCount = undoCount;
    this.setUndoCount = setUndoCount;
    this.redoCount = redoCount;
    this.setRedoCount = setRedoCount;
  }

  private syncSignals(): void {
    const uTop = this.undoStack.length > 0 ? this.undoStack[this.undoStack.length - 1]! : null;
    const rTop = this.redoStack.length > 0 ? this.redoStack[this.redoStack.length - 1]! : null;
    this.setCanUndo(uTop !== null);
    this.setCanRedo(rTop !== null);
    this.setUndoLabel(uTop ? uTop.label : null);
    this.setRedoLabel(rTop ? rTop.label : null);
    this.setUndoCount(this.undoStack.length);
    this.setRedoCount(this.redoStack.length);
  }

  setPointerActive(active: boolean): void {
    this.pointerActive = active;
    if (!active) {
      this.breakCoalesce();
    }
  }

  breakCoalesce(): void {
    this.lastMergeKey = null;
  }

  /**
   * Record `beforeSnapshot` prior to a state mutation.
   * Returns `true` if any old undo/redo entries were discarded (e.g. for asset GC).
   */
  push(label: string, beforeSnapshot: T, mergeKey?: string): boolean {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (
      mergeKey !== undefined &&
      this.lastMergeKey === mergeKey &&
      this.undoStack.length > 0 &&
      (this.pointerActive || now - this.lastPushMs <= this.coalesceMs)
    ) {
      this.lastPushMs = now;
      return false;
    }

    let discarded = this.redoStack.length > 0;
    this.redoStack.length = 0;
    this.undoStack.push({ label, snapshot: beforeSnapshot });
    while (this.undoStack.length > this.maxEntries) {
      this.undoStack.shift();
      discarded = true;
    }
    this.lastMergeKey = mergeKey ?? null;
    this.lastPushMs = now;
    this.syncSignals();
    return discarded;
  }

  undo(currentSnapshot: T): HistoryEntry<T> | null {
    const entry = this.undoStack.pop();
    if (!entry) return null;
    this.redoStack.push({ label: entry.label, snapshot: currentSnapshot });
    this.lastMergeKey = null;
    this.syncSignals();
    return entry;
  }

  redo(currentSnapshot: T): HistoryEntry<T> | null {
    const entry = this.redoStack.pop();
    if (!entry) return null;
    this.undoStack.push({ label: entry.label, snapshot: currentSnapshot });
    this.lastMergeKey = null;
    this.syncSignals();
    return entry;
  }

  forEachSnapshot(fn: (snapshot: T) => void): void {
    for (const entry of this.undoStack) fn(entry.snapshot);
    for (const entry of this.redoStack) fn(entry.snapshot);
  }

  clear(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.lastMergeKey = null;
    this.syncSignals();
  }
}
