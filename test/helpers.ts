/**
 * Test helpers for mcpl-editor unit tests.
 *
 * Provides:
 * - Conditional fallback shims for `@codemirror/state` and `@animalabs/mcpl-core`
 *   when `node_modules` is absent (uses the real packages whenever installed).
 * - In-memory Chronicle `JsStore` double matching the subset of methods used by
 *   `DocumentModel` and `ChatManager`.
 * - In-memory `McplConnection` double for driving `EditorMcplServer`.
 */
import { mock } from 'bun:test';

// ============================================================================
// Conditional dependency shims (only used when node_modules is not installed)
// ============================================================================

let shimsReady = false;

export async function ensureRuntimeDeps(): Promise<void> {
  if (shimsReady) return;
  shimsReady = true;

  try {
    await import('@codemirror/state');
  } catch {
    class ShimText {
      private readonly value: string;
      private constructor(value: string) {
        this.value = value;
      }
      static of(lines: readonly string[]): ShimText {
        return new ShimText(lines.join('\n'));
      }
      get length(): number {
        return this.value.length;
      }
      toString(): string {
        return this.value;
      }
    }

    type ChangeToken = number | [number, ...string[]];

    class ShimChangeSet {
      readonly length: number;
      private readonly tokens: ChangeToken[];

      private constructor(tokens: ChangeToken[], length: number) {
        this.tokens = tokens;
        this.length = length;
      }

      static empty(length: number): ShimChangeSet {
        return new ShimChangeSet(length > 0 ? [length] : [], length);
      }

      static of(
        spec: { from: number; to?: number; insert?: string },
        docLength: number,
      ): ShimChangeSet {
        const from = spec.from;
        const to = spec.to ?? from;
        const insert = spec.insert ?? '';
        if (from < 0 || to < from || to > docLength) {
          throw new RangeError(`Invalid change range ${from}..${to} for doc length ${docLength}`);
        }
        const tokens: ChangeToken[] = [];
        if (from > 0) tokens.push(from);
        const del = to - from;
        if (del > 0 || insert.length > 0) {
          if (insert.length > 0) {
            tokens.push([del, ...insert.split('\n')]);
          } else {
            tokens.push([del]);
          }
        }
        const tail = docLength - to;
        if (tail > 0) tokens.push(tail);
        return new ShimChangeSet(tokens, docLength);
      }

      static fromJSON(json: unknown): ShimChangeSet {
        if (!Array.isArray(json)) {
          throw new RangeError('Invalid ChangeSet JSON');
        }
        let len = 0;
        const tokens: ChangeToken[] = [];
        for (const part of json) {
          if (typeof part === 'number' && Number.isInteger(part) && part >= 0) {
            len += part;
            tokens.push(part);
          } else if (Array.isArray(part) && part.length >= 1 && typeof part[0] === 'number' && part[0] >= 0) {
            len += part[0];
            tokens.push(part as [number, ...string[]]);
          } else {
            throw new RangeError('Invalid ChangeSet JSON token');
          }
        }
        return new ShimChangeSet(tokens, len);
      }

      toJSON(): ChangeToken[] {
        return this.tokens.map(t => (Array.isArray(t) ? [...t] : t));
      }

      apply(doc: ShimText): ShimText {
        const src = doc.toString();
        if (src.length !== this.length) {
          throw new RangeError(`Applying change set to a document with the wrong length (${src.length} !== ${this.length})`);
        }
        let pos = 0;
        let out = '';
        for (const tok of this.tokens) {
          if (typeof tok === 'number') {
            out += src.slice(pos, pos + tok);
            pos += tok;
          } else {
            const [del, ...insertedLines] = tok;
            pos += del;
            if (insertedLines.length > 0) {
              out += insertedLines.join('\n');
            }
          }
        }
        return ShimText.of(out.split('\n'));
      }
    }

    mock.module('@codemirror/state', () => ({
      Text: ShimText,
      ChangeSet: ShimChangeSet,
    }));
  }

  try {
    await import('@animalabs/mcpl-core');
  } catch {
    mock.module('@animalabs/mcpl-core', () => ({
      method: {
        INITIALIZE: 'initialize',
        FEATURE_SETS_UPDATE: 'featureSets/update',
        STATE_UPDATE: 'state/update',
        STATE_GET: 'state/get',
        STATE_ROLLBACK: 'state/rollback',
        PUSH_EVENT: 'push/event',
        CHANNELS_REGISTER: 'channels/register',
        CHANNELS_LIST: 'channels/list',
        CHANNELS_OPEN: 'channels/open',
        CHANNELS_CLOSE: 'channels/close',
        CHANNELS_PUBLISH: 'channels/publish',
        CHANNELS_INCOMING: 'channels/incoming',
        BRANCHES_CHANGED: 'branches/changed',
      },
      textContent: (text: string) => ({ type: 'text', text }),
    }));
  }
}

// ============================================================================
// In-memory Chronicle JsStore double
// ============================================================================

export interface FakeRecord {
  id: number;
  sequence: number;
  recordType: string;
  payload: Uint8Array;
  timestamp: number;
}

export interface FakeQueryOptions {
  types?: string[];
  fromSequence?: number;
  toSequence?: number;
  reverse?: boolean;
  limit?: number;
}

export class FakeChronicleStore {
  readonly records: FakeRecord[] = [];
  syncCalls = 0;
  private seq = 0;

  currentSequence(): number {
    return this.seq;
  }

  appendJson(recordType: string, payload: unknown): FakeRecord {
    const seq = ++this.seq;
    const record: FakeRecord = {
      id: seq,
      sequence: seq,
      recordType,
      payload: Buffer.from(JSON.stringify(payload), 'utf-8'),
      timestamp: Date.now(),
    };
    this.records.push(record);
    return record;
  }

  query(opts: FakeQueryOptions = {}): FakeRecord[] {
    let result = this.records.filter(r => {
      if (opts.types && opts.types.length > 0 && !opts.types.includes(r.recordType)) return false;
      if (opts.fromSequence !== undefined && r.sequence < opts.fromSequence) return false;
      if (opts.toSequence !== undefined && r.sequence > opts.toSequence) return false;
      return true;
    });
    if (opts.reverse) {
      result = [...result].reverse();
    }
    if (opts.limit !== undefined) {
      result = result.slice(0, opts.limit);
    }
    return result;
  }

  sync(): void {
    this.syncCalls++;
  }
}

// ============================================================================
// In-memory McplConnection double
// ============================================================================

export type IncomingMsg =
  | { type: 'request'; request: { jsonrpc: '2.0'; id: number | string; method: string; params?: unknown } }
  | { type: 'notification'; notification: { jsonrpc: '2.0'; method: string; params?: unknown } };

export class FakeMcplConnection {
  isClosed = false;
  readonly responses: Array<{ id: number | string; result: unknown }> = [];
  readonly errors: Array<{ id: number | string; code: number; message: string }> = [];
  readonly outgoingRequests: Array<{ method: string; params: unknown }> = [];

  private queue: IncomingMsg[] = [];
  private waiters: Array<{ resolve: (msg: IncomingMsg) => void; reject: (err: Error) => void }> = [];

  pushRequest(id: number | string, method: string, params?: unknown): void {
    this.enqueue({ type: 'request', request: { jsonrpc: '2.0', id, method, params } });
  }

  pushNotification(method: string, params?: unknown): void {
    this.enqueue({ type: 'notification', notification: { jsonrpc: '2.0', method, params } });
  }

  close(): void {
    this.isClosed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(new Error('Connection closed'));
    }
  }

  private enqueue(msg: IncomingMsg): void {
    if (this.waiters.length > 0) {
      this.waiters.shift()!.resolve(msg);
    } else {
      this.queue.push(msg);
    }
  }

  async nextMessage(): Promise<IncomingMsg> {
    if (this.queue.length > 0) {
      return this.queue.shift()!;
    }
    if (this.isClosed) {
      throw new Error('Connection closed');
    }
    return new Promise<IncomingMsg>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  sendResponse(id: number | string, result: unknown): void {
    this.responses.push({ id, result });
  }

  sendError(id: number | string, code: number, message: string): void {
    this.errors.push({ id, code, message });
  }

  async sendRequest(method: string, params?: unknown): Promise<unknown> {
    this.outgoingRequests.push({ method, params });
    return { accepted: true };
  }
}
