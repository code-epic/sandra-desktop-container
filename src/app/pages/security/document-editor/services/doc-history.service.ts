import { Injectable } from '@angular/core';
import { DocLayoutMeta } from '../models/document-model';
import { RangeBookmark } from './doc-selection.service';

export interface DocHistorySnapshot {
  html: string;
  layout: DocLayoutMeta;
  bookmark: RangeBookmark | null;
  timestamp: number;
}

@Injectable()
export class DocHistoryService {
  private undoStack: DocHistorySnapshot[] = [];
  private redoStack: DocHistorySnapshot[] = [];
  private readonly maxSnapshots = 80;
  private readonly typingCoalesceMs = 500;

  reset(initialHtml: string, initialLayout: DocLayoutMeta): void {
    this.undoStack = [
      {
        html: initialHtml,
        layout: { ...initialLayout },
        bookmark: null,
        timestamp: Date.now(),
      },
    ];
    this.redoStack = [];
  }

  get canUndo(): boolean {
    return this.undoStack.length > 1;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  record(
    html: string,
    layout: DocLayoutMeta,
    bookmark: RangeBookmark | null,
    atomic = false
  ): void {
    const now = Date.now();
    const top = this.undoStack[this.undoStack.length - 1];

    if (top && top.html === html && JSON.stringify(top.layout) === JSON.stringify(layout)) {
      top.bookmark = bookmark;
      return;
    }

    if (!atomic && top && now - top.timestamp < this.typingCoalesceMs && this.undoStack.length > 1) {
      top.html = html;
      top.layout = { ...layout };
      top.bookmark = bookmark;
      top.timestamp = now;
      this.redoStack = [];
      return;
    }

    this.undoStack.push({
      html,
      layout: { ...layout },
      bookmark,
      timestamp: now,
    });

    if (this.undoStack.length > this.maxSnapshots) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  undo(currentHtml: string, currentLayout: DocLayoutMeta, currentBookmark: RangeBookmark | null): DocHistorySnapshot | null {
    if (this.undoStack.length <= 1) return null;

    const top = this.undoStack[this.undoStack.length - 1];
    if (top.html !== currentHtml) {
      this.redoStack.push({
        html: currentHtml,
        layout: { ...currentLayout },
        bookmark: currentBookmark,
        timestamp: Date.now(),
      });
    } else {
      const popped = this.undoStack.pop()!;
      this.redoStack.push(popped);
    }

    const target = this.undoStack[this.undoStack.length - 1];
    return target ? { ...target, layout: { ...target.layout } } : null;
  }

  redo(): DocHistorySnapshot | null {
    if (this.redoStack.length === 0) return null;
    const next = this.redoStack.pop()!;
    this.undoStack.push(next);
    return { ...next, layout: { ...next.layout } };
  }
}
