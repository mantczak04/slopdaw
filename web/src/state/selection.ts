import { createSignal } from "solid-js";

export interface Selectable {
  readonly kind: string;
  readonly key: string;
  readonly label: string;
  readonly remove?: () => boolean;
}

function blurEditableFocus(): void {
  const active = typeof document !== "undefined" ? document.activeElement : null;
  if (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    active instanceof HTMLSelectElement
  ) {
    active.blur();
  }
}

export class SelectionManager<T extends Selectable = Selectable> {
  readonly current: () => T | null;
  private readonly setCurrent: (v: T | null) => void;
  private readonly onSelectCb?: (item: T) => void;
  private readonly onClearCb?: () => void;

  constructor(callbacks?: { onSelect?: (item: T) => void; onClear?: () => void }) {
    const [current, setCurrent] = createSignal<T | null>(null);
    this.current = current;
    this.setCurrent = setCurrent;
    this.onSelectCb = callbacks?.onSelect;
    this.onClearCb = callbacks?.onClear;
  }

  select(item: T): void {
    blurEditableFocus();
    this.setCurrent(item);
    this.onSelectCb?.(item);
  }

  clear(kind?: T["kind"]): void {
    const cur = this.current();
    if (!cur) return;
    if (kind !== undefined && cur.kind !== kind) return;
    this.setCurrent(null);
    this.onClearCb?.();
  }

  clearWhere(predicate: (item: T) => boolean): void {
    const cur = this.current();
    if (cur && predicate(cur)) {
      this.setCurrent(null);
      this.onClearCb?.();
    }
  }

  removeSelected(): boolean {
    const cur = this.current();
    if (!cur?.remove) return false;
    const removed = cur.remove();
    if (removed) {
      const after = this.current();
      if (after && after.kind === cur.kind && after.key === cur.key) {
        this.setCurrent(null);
      }
    }
    return removed;
  }
}
