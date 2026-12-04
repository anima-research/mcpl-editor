/**
 * Document model — Chronicle-backed with CM6 ChangeSet operations.
 *
 * Each edit is a `doc.op` record containing a serialized CM6 ChangeSet.
 * The server maintains the document as a CM6 Text object and applies
 * ChangeSets in Chronicle sequence order. Periodic `doc.checkpoint`
 * records store full text snapshots for fast catch-up.
 *
 * The Chronicle sequence number IS the collab version — clients use it
 * to track confirmed vs unconfirmed changes.
 */

import { ChangeSet, Text } from '@codemirror/state';
import type { JsStore } from '@animalabs/chronicle';

// ============================================================================
// Types & Errors
// ============================================================================

/** Thrown when an update or edit fails an optimistic version check. */
export class VersionConflictError extends Error {
  readonly expectedVersion: number;
  readonly actualVersion: number;

  constructor(expectedVersion: number, actualVersion: number) {
    super(`Version conflict: expected ${expectedVersion}, actual ${actualVersion}`);
    this.name = 'VersionConflictError';
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

/** Serialized update as stored in doc.op records. */
export interface SerializedUpdate {
  /** CM6 ChangeSet JSON (from ChangeSet.toJSON()) */
  changes: unknown;
  /** Client identifier */
  clientID: string;
}

export interface EditOperation {
  type: 'replace_all' | 'replace_range' | 'insert_after';
  text: string;
  startLine?: number;
  endLine?: number;
  line?: number;
}

export interface OutlineEntry {
  level: number;
  text: string;
  line: number;
}

export interface ChangeSpecRange {
  from: number;
  to: number;
  insert: string;
}

// ============================================================================
// Pure edit & diff helpers
// ============================================================================

function assertValidInteger(value: number, name: string): void {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new RangeError(`${name} must be an integer, got ${value}`);
  }
}

/**
 * Apply a sequence of line-based EditOperations to `text`, returning the new text.
 * Validates all 1-indexed line bounds and operation types before mutating.
 */
export function applyEditOperations(initialText: string, operations: EditOperation[]): string {
  if (!Array.isArray(operations)) {
    throw new TypeError('operations must be an array');
  }

  let text = initialText;

  for (const op of operations) {
    if (!op || typeof op !== 'object') {
      throw new TypeError('Each edit operation must be an object');
    }
    if (typeof op.text !== 'string') {
      throw new TypeError(`Edit operation "${String((op as { type?: unknown }).type)}" requires string text`);
    }

    switch (op.type) {
      case 'replace_all':
        text = op.text;
        break;

      case 'replace_range': {
        const lines = text.split('\n');
        const startLine = op.startLine ?? 1;
        const endLine = op.endLine ?? lines.length;
        assertValidInteger(startLine, 'startLine');
        assertValidInteger(endLine, 'endLine');

        if (startLine < 1) {
          throw new RangeError(`startLine (${startLine}) must be >= 1`);
        }
        if (startLine > lines.length) {
          throw new RangeError(`startLine (${startLine}) exceeds document line count (${lines.length})`);
        }
        if (endLine < startLine) {
          throw new RangeError(`endLine (${endLine}) must be >= startLine (${startLine})`);
        }
        if (endLine > lines.length) {
          throw new RangeError(`endLine (${endLine}) exceeds document line count (${lines.length})`);
        }

        const start = startLine - 1;
        const deleteCount = endLine - startLine + 1;
        const newLines = op.text.split('\n');
        lines.splice(start, deleteCount, ...newLines);
        text = lines.join('\n');
        break;
      }

      case 'insert_after': {
        const lines = text.split('\n');
        const after = op.line ?? 0;
        assertValidInteger(after, 'line');

        if (after < 0) {
          throw new RangeError(`line (${after}) must be >= 0`);
        }
        if (after > lines.length) {
          throw new RangeError(`line (${after}) exceeds document line count (${lines.length})`);
        }

        const newLines = op.text.split('\n');
        lines.splice(after, 0, ...newLines);
        text = lines.join('\n');
        break;
      }

      default:
        throw new Error(`Unknown edit operation type: ${String((op as { type?: unknown }).type)}`);
    }
  }

  return text;
}

/**
 * Compute a minimal single-span replacement `{ from, to, insert }` that transforms
 * `oldText` into `newText` by trimming their common prefix and common suffix.
 */
export function computeChangeSpec(oldText: string, newText: string): ChangeSpecRange {
  const oldLen = oldText.length;
  const newLen = newText.length;
  const minLen = Math.min(oldLen, newLen);

  let prefix = 0;
  while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
    prefix++;
  }

  const maxSuffix = minLen - prefix;
  let suffix = 0;
  while (
    suffix < maxSuffix &&
    oldText.charCodeAt(oldLen - 1 - suffix) === newText.charCodeAt(newLen - 1 - suffix)
  ) {
    suffix++;
  }

  return {
    from: prefix,
    to: oldLen - suffix,
    insert: newText.slice(prefix, newLen - suffix),
  };
}

// ============================================================================
// DocumentModel
// ============================================================================

const CHECKPOINT_INTERVAL = 100;

export class DocumentModel {
  private store: JsStore;
  private doc: Text;
  /** Version = number of doc.op records applied since init baseline. */
  private version = 0;
  private opsSinceCheckpoint = 0;
  /** Exact Chronicle sequence numbers for each applied version (1-indexed via index + 1). */
  private opSequences: number[] = [];

  constructor(store: JsStore) {
    this.store = store;
    this.doc = Text.of(['']);
  }

  /** Initialize from store — find latest checkpoint + replay ops. */
  init(): void {
    this.doc = Text.of(['']);
    this.version = 0;
    this.opsSinceCheckpoint = 0;
    this.opSequences = [];

    const checkpoints = this.store.query({
      types: ['doc.checkpoint'],
      reverse: true,
      limit: 1,
    });

    let fromSeq = 0;
    if (checkpoints.length > 0) {
      const cp = checkpoints[0]!;
      const payload = JSON.parse(Buffer.from(cp.payload).toString('utf-8'));
      this.doc = Text.of(payload.text.split('\n'));
      fromSeq = cp.sequence;
    }

    // Replay ops since checkpoint
    if (fromSeq < this.store.currentSequence()) {
      const ops = this.store.query({
        types: ['doc.op'],
        fromSequence: fromSeq + 1,
      });

      for (const record of ops) {
        const update = JSON.parse(Buffer.from(record.payload).toString('utf-8')) as SerializedUpdate;
        try {
          const changes = ChangeSet.fromJSON(update.changes);
          this.doc = changes.apply(this.doc);
          this.version++;
          this.opsSinceCheckpoint++;
          this.opSequences.push(record.sequence);
        } catch {
          // Skip invalid ops (e.g., from older full-text format)
        }
      }
    }
  }

  /** Current collab version (number of applied doc.ops). */
  getVersion(): number {
    return this.version;
  }

  /** Get current document text. */
  getText(): string {
    return this.doc.toString();
  }

  /** Get document length. */
  getLength(): number {
    return this.doc.length;
  }

  /** Get document text at a historical checkpoint. */
  getTextAt(checkpoint: string): string | null {
    const seq = this.parseCheckpoint(checkpoint);
    if (seq === null || seq > this.store.currentSequence()) return null;

    const checkpoints = this.store.query({
      types: ['doc.checkpoint'],
      toSequence: seq,
      reverse: true,
      limit: 1,
    });

    let text = '';
    let fromSeq = 0;
    if (checkpoints.length > 0) {
      const cp = checkpoints[0]!;
      const payload = JSON.parse(Buffer.from(cp.payload).toString('utf-8'));
      text = payload.text;
      fromSeq = cp.sequence;
    }

    if (fromSeq >= seq) return text;

    let doc = Text.of(text.split('\n'));
    const ops = this.store.query({
      types: ['doc.op'],
      fromSequence: fromSeq + 1,
      toSequence: seq,
    });

    for (const record of ops) {
      const update = JSON.parse(Buffer.from(record.payload).toString('utf-8')) as SerializedUpdate;
      try {
        const changes = ChangeSet.fromJSON(update.changes);
        doc = changes.apply(doc);
      } catch {
        // Skip
      }
    }

    return doc.toString();
  }

  /**
   * Apply a CM6 ChangeSet from a browser client.
   * Returns the assigned version and sequence for confirmation.
   * If `expectedVersion` is provided and does not match the current version,
   * throws `VersionConflictError` without mutating state.
   */
  applyUpdate(
    changesJSON: unknown,
    clientID: string,
    expectedVersion?: number,
  ): { version: number; sequence: number } {
    if (expectedVersion !== undefined && expectedVersion !== this.version) {
      throw new VersionConflictError(expectedVersion, this.version);
    }

    const changes = ChangeSet.fromJSON(changesJSON);
    const nextDoc = changes.apply(this.doc);

    const record = this.store.appendJson('doc.op', {
      changes: changesJSON,
      clientID,
    } satisfies SerializedUpdate);

    this.doc = nextDoc;
    this.version++;
    this.opsSinceCheckpoint++;
    this.opSequences.push(record.sequence);
    this.maybeCheckpoint();

    return { version: this.version, sequence: record.sequence };
  }

  /**
   * Apply edit operations from the agent (tool calls).
   * Converts line-based operations to a minimal CM6 ChangeSet, applies it,
   * and returns the update for broadcasting to browser clients.
   * If `expectedVersion` is provided and does not match the current version,
   * throws `VersionConflictError` without mutating state.
   */
  applyEdits(
    operations: EditOperation[],
    clientID: string,
    expectedVersion?: number,
  ): { text: string; version: number; sequence: number; changes: unknown } {
    if (expectedVersion !== undefined && expectedVersion !== this.version) {
      throw new VersionConflictError(expectedVersion, this.version);
    }

    const oldText = this.doc.toString();
    const text = applyEditOperations(oldText, operations);

    if (operations.length === 0) {
      return {
        text,
        version: this.version,
        sequence: this.store.currentSequence(),
        changes: ChangeSet.empty(this.doc.length).toJSON(),
      };
    }

    const spec = computeChangeSpec(oldText, text);
    const changes = ChangeSet.of(spec, this.doc.length);
    const changesJSON = changes.toJSON();
    const nextDoc = changes.apply(this.doc);

    const record = this.store.appendJson('doc.op', {
      changes: changesJSON,
      clientID,
    } satisfies SerializedUpdate);

    this.doc = nextDoc;
    this.version++;
    this.opsSinceCheckpoint++;
    this.opSequences.push(record.sequence);
    this.maybeCheckpoint();

    return { text, version: this.version, sequence: record.sequence, changes: changesJSON };
  }

  /** Get document outline (headings with line numbers, ignoring fenced code blocks). */
  getOutline(): OutlineEntry[] {
    const text = this.doc.toString();
    const lines = text.split('\n');
    const outline: OutlineEntry[] = [];
    let activeFence: { char: string; length: number } | null = null;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.replace(/\r$/, '');
      const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
      if (fenceMatch) {
        const marker = fenceMatch[1]!;
        const rest = fenceMatch[2]!;
        if (!activeFence) {
          // Backtick info strings cannot contain backticks per CommonMark
          if (!(marker[0] === '`' && rest.includes('`'))) {
            activeFence = { char: marker[0]!, length: marker.length };
          }
          continue;
        }
        if (marker[0] === activeFence.char && marker.length >= activeFence.length && rest.trim() === '') {
          activeFence = null;
          continue;
        }
      }

      if (activeFence) continue;

      const match = line.match(/^(#{1,6})\s+(.+)/);
      if (match) {
        const headingText = match[2]!.trim();
        if (headingText.length > 0) {
          outline.push({ level: match[1]!.length, text: headingText, line: i + 1 });
        }
      }
    }
    return outline;
  }

  currentCheckpoint(): string {
    return `seq_${this.store.currentSequence()}`;
  }

  parseCheckpoint(checkpoint: string): number | null {
    if (typeof checkpoint !== 'string') return null;
    const match = checkpoint.match(/^seq_(\d+)$/);
    if (!match) return null;
    return parseInt(match[1]!, 10);
  }

  forceCheckpoint(): void {
    this.store.appendJson('doc.checkpoint', { text: this.doc.toString() });
    this.opsSinceCheckpoint = 0;
  }

  /**
   * Get all updates since a given version (for catch-up).
   * Returns serialized updates that a client can apply to advance from `version`
   * to the current version, resilient to interleaved non-op records (chat, checkpoints).
   */
  getUpdatesSince(version: number): SerializedUpdate[] {
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
      throw new RangeError(`version must be a non-negative integer, got ${version}`);
    }
    if (version >= this.version) {
      return [];
    }

    const wantedSeqs = this.opSequences.slice(version);
    const wantedSet = new Set(wantedSeqs);
    const fromSeq = wantedSeqs[0]!;

    const ops = this.store.query({
      types: ['doc.op'],
      fromSequence: fromSeq,
    });

    return ops
      .filter(record => wantedSet.has(record.sequence))
      .map(record => JSON.parse(Buffer.from(record.payload).toString('utf-8')) as SerializedUpdate);
  }

  private maybeCheckpoint(): void {
    if (this.opsSinceCheckpoint >= CHECKPOINT_INTERVAL) {
      this.forceCheckpoint();
    }
    // Flush writes to disk so data survives container restarts
    this.store.sync();
  }
}
