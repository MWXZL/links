import type { ChatMode } from "./types";

export type SessionKind = Exclude<ChatMode, null>;

export interface ActiveBranch {
  key: string;
  id: string;
  label: string;
}

export interface PendingStreamBubble {
  kind: SessionKind;
  messageId: string;
  index: number;
  domId: string;
}

/**
 * Mutable state owned by the currently selected conversation.
 *
 * Keeping this state together is intentional: a session switch, a branch
 * load, and a stream completion must all invalidate the same set of cursors
 * and request guards.  The class has no DOM or IPC dependency so its
 * invariants can be tested independently of the desktop shell.
 */
export class SessionContext {
  readonly renderWindowSize = 500;
  readonly loadBatchSize = 500;

  mode: ChatMode = null;
  characterId: string | null = null;
  groupId: string | null = null;
  epoch = 0;

  activeBranch: ActiveBranch | null = null;
  directWindow = this.renderWindowSize;
  groupWindow = this.renderWindowSize;
  renderedDirectEnd = 0;
  renderedGroupEnd = 0;
  scrollPinned = true;

  busy = false;
  activeRequestId: string | null = null;
  abortGroup = false;
  pendingStreamBubble: PendingStreamBubble | null = null;

  branchLoadSeq = 0;
  branchRenderSeq = 0;

  beginSession(kind: SessionKind, id: string): number {
    this.epoch += 1;
    this.mode = kind;
    this.characterId = kind === "direct" ? id : null;
    this.groupId = kind === "group" ? id : null;
    this.activeBranch = null;
    this.directWindow = this.renderWindowSize;
    this.groupWindow = this.renderWindowSize;
    this.renderedDirectEnd = 0;
    this.renderedGroupEnd = 0;
    this.scrollPinned = true;
    this.branchLoadSeq += 1;
    this.pendingStreamBubble = null;
    this.activeRequestId = null;
    this.abortGroup = false;
    return this.epoch;
  }

  clearSession(): void {
    this.epoch += 1;
    this.mode = null;
    this.characterId = null;
    this.groupId = null;
    this.activeBranch = null;
    this.pendingStreamBubble = null;
    this.activeRequestId = null;
    this.abortGroup = false;
    this.directWindow = this.renderWindowSize;
    this.groupWindow = this.renderWindowSize;
    this.renderedDirectEnd = 0;
    this.renderedGroupEnd = 0;
    this.scrollPinned = true;
  }

  isCurrent(epoch: number, kind: ChatMode, id: string): boolean {
    return epoch === this.epoch && kind === this.mode &&
      (kind === "direct" ? this.characterId === id : kind === "group" ? this.groupId === id : false);
  }

  beginRequest(requestId: string, target?: PendingStreamBubble): void {
    this.busy = true;
    this.activeRequestId = requestId;
    this.pendingStreamBubble = target ?? null;
  }

  replaceRequest(requestId: string, target?: PendingStreamBubble): void {
    this.busy = true;
    this.activeRequestId = requestId;
    this.pendingStreamBubble = target ?? null;
  }

  completeRequest(requestId: string): boolean {
    if (this.activeRequestId !== requestId) return false;
    this.activeRequestId = null;
    return true;
  }

  finishGeneration(): void {
    this.busy = false;
    this.activeRequestId = null;
    this.pendingStreamBubble = null;
    this.abortGroup = false;
  }

  requestStop(): void {
    this.abortGroup = true;
  }

  clearPendingStreamBubble(): void {
    this.pendingStreamBubble = null;
  }

  setPendingStreamBubble(target: PendingStreamBubble): void {
    this.pendingStreamBubble = target;
  }

  nextBranchLoad(): number {
    this.branchLoadSeq += 1;
    return this.branchLoadSeq;
  }

  nextBranchRender(): number {
    this.branchRenderSeq += 1;
    return this.branchRenderSeq;
  }

  setBusy(value: boolean): void {
    this.busy = value;
  }

  resetRenderedEnd(kind: SessionKind): void {
    if (kind === "direct") this.renderedDirectEnd = 0;
    else this.renderedGroupEnd = 0;
  }

  setRenderedEnd(kind: SessionKind, end: number): void {
    if (kind === "direct") this.renderedDirectEnd = end;
    else this.renderedGroupEnd = end;
  }

  currentKey(): string {
    return this.mode === "direct" && this.characterId ? `d:${this.characterId}` :
      this.mode === "group" && this.groupId ? `g:${this.groupId}` : "";
  }
}
