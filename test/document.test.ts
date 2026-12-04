import { describe, expect, test } from 'bun:test';
import { ensureRuntimeDeps, FakeChronicleStore } from './helpers.js';

await ensureRuntimeDeps();

const { ChangeSet, Text } = await import('@codemirror/state');
const {
  DocumentModel,
  VersionConflictError,
  applyEditOperations,
  computeChangeSpec,
} = await import('../src/document.js');

function makeModel(initialText?: string) {
  const store = new FakeChronicleStore();
  const doc = new DocumentModel(store as unknown as import('@animalabs/chronicle').JsStore);
  doc.init();
  if (initialText !== undefined) {
    doc.applyEdits([{ type: 'replace_all', text: initialText }], 'init');
  }
  return { store, doc };
}

describe('applyEditOperations', () => {
  test('replace_all replaces full document text', () => {
    expect(applyEditOperations('old\ntext', [{ type: 'replace_all', text: 'new' }])).toBe('new');
    expect(applyEditOperations('hello', [{ type: 'replace_all', text: '' }])).toBe('');
  });

  test('replace_range replaces inclusive 1-indexed line span', () => {
    const src = 'line 1\nline 2\nline 3\nline 4';
    expect(
      applyEditOperations(src, [{ type: 'replace_range', startLine: 2, endLine: 3, text: 'TWO\nTHREE\nEXTRA' }]),
    ).toBe('line 1\nTWO\nTHREE\nEXTRA\nline 4');

    // Single line replacement
    expect(
      applyEditOperations(src, [{ type: 'replace_range', startLine: 1, endLine: 1, text: 'FIRST' }]),
    ).toBe('FIRST\nline 2\nline 3\nline 4');

    // Default startLine=1 and endLine=lines.length
    expect(
      applyEditOperations(src, [{ type: 'replace_range', text: 'ALL' }]),
    ).toBe('ALL');
    expect(
      applyEditOperations(src, [{ type: 'replace_range', startLine: 3, text: 'TAIL' }]),
    ).toBe('line 1\nline 2\nTAIL');
    expect(
      applyEditOperations(src, [{ type: 'replace_range', endLine: 2, text: 'HEAD' }]),
    ).toBe('HEAD\nline 3\nline 4');
  });

  test('insert_after inserts at line 0 (beginning), middle, and end', () => {
    const src = 'a\nb\nc';
    expect(applyEditOperations(src, [{ type: 'insert_after', line: 0, text: 'TOP' }])).toBe('TOP\na\nb\nc');
    expect(applyEditOperations(src, [{ type: 'insert_after', text: 'TOP' }])).toBe('TOP\na\nb\nc');
    expect(applyEditOperations(src, [{ type: 'insert_after', line: 2, text: 'X\nY' }])).toBe('a\nb\nX\nY\nc');
    expect(applyEditOperations(src, [{ type: 'insert_after', line: 3, text: 'END' }])).toBe('a\nb\nc\nEND');
  });

  test('applies multiple sequential operations with updated line numbering', () => {
    const result = applyEditOperations('one\ntwo\nthree', [
      { type: 'insert_after', line: 1, text: 'one-half' },
      { type: 'replace_range', startLine: 3, endLine: 4, text: 'TWO-AND-THREE' },
    ]);
    expect(result).toBe('one\none-half\nTWO-AND-THREE');
  });

  test('rejects invalid replace_range boundaries', () => {
    const src = 'a\nb\nc';
    expect(() => applyEditOperations(src, [{ type: 'replace_range', startLine: 0, endLine: 1, text: 'x' }])).toThrow(RangeError);
    expect(() => applyEditOperations(src, [{ type: 'replace_range', startLine: -1, endLine: 1, text: 'x' }])).toThrow(RangeError);
    expect(() => applyEditOperations(src, [{ type: 'replace_range', startLine: 3, endLine: 2, text: 'x' }])).toThrow(RangeError);
    expect(() => applyEditOperations(src, [{ type: 'replace_range', startLine: 4, endLine: 4, text: 'x' }])).toThrow(RangeError);
    expect(() => applyEditOperations(src, [{ type: 'replace_range', startLine: 2, endLine: 5, text: 'x' }])).toThrow(RangeError);
    expect(() => applyEditOperations(src, [{ type: 'replace_range', startLine: 1.5, endLine: 2, text: 'x' }])).toThrow(RangeError);
    expect(() => applyEditOperations(src, [{ type: 'replace_range', startLine: Number.NaN, endLine: 2, text: 'x' }])).toThrow(RangeError);
  });

  test('rejects invalid insert_after boundaries', () => {
    const src = 'a\nb';
    expect(() => applyEditOperations(src, [{ type: 'insert_after', line: -1, text: 'x' }])).toThrow(RangeError);
    expect(() => applyEditOperations(src, [{ type: 'insert_after', line: 3, text: 'x' }])).toThrow(RangeError);
    expect(() => applyEditOperations(src, [{ type: 'insert_after', line: 1.2, text: 'x' }])).toThrow(RangeError);
    expect(() => applyEditOperations(src, [{ type: 'insert_after', line: Number.POSITIVE_INFINITY, text: 'x' }])).toThrow(RangeError);
  });

  test('rejects unknown operation types and invalid inputs', () => {
    expect(() => applyEditOperations('a', [{ type: 'delete_line' as 'replace_all', text: '' }])).toThrow(/Unknown edit operation/);
    expect(() => applyEditOperations('a', [{ type: 'replace_all', text: 123 as unknown as string }])).toThrow(TypeError);
    expect(() => applyEditOperations('a', null as unknown as [])).toThrow(TypeError);
  });
});

describe('computeChangeSpec', () => {
  test('computes minimal diff range preserving prefix and suffix', () => {
    expect(computeChangeSpec('hello world', 'hello brave world')).toEqual({
      from: 6,
      to: 6,
      insert: 'brave ',
    });
    expect(computeChangeSpec('line1\nold\nline3', 'line1\nnew\nline3')).toEqual({
      from: 6,
      to: 9,
      insert: 'new',
    });
    expect(computeChangeSpec('same', 'same')).toEqual({
      from: 4,
      to: 4,
      insert: '',
    });
    expect(computeChangeSpec('abcdef', 'af')).toEqual({
      from: 1,
      to: 5,
      insert: '',
    });
  });

  test('produced ChangeSet transforms oldText into newText across edge cases', () => {
    const cases: Array<[string, string]> = [
      ['', 'hello'],
      ['hello', ''],
      ['a\nb\nc', 'a\nX\nY\nc'],
      ['prefix 🎉 middle', 'prefix 🚀 middle'],
      ['aaa', 'aaaa'],
      ['aaaa', 'aa'],
    ];
    for (const [oldText, newText] of cases) {
      const spec = computeChangeSpec(oldText, newText);
      const cs = ChangeSet.of(spec, oldText.length);
      const result = cs.apply(Text.of(oldText.split('\n'))).toString();
      expect(result).toBe(newText);
    }
  });
});

describe('DocumentModel', () => {
  test('starts empty at version 0 and seq_0', () => {
    const { doc } = makeModel();
    expect(doc.getText()).toBe('');
    expect(doc.getLength()).toBe(0);
    expect(doc.getVersion()).toBe(0);
    expect(doc.currentCheckpoint()).toBe('seq_0');
  });

  test('applyEdits produces minimal ChangeSet and persists cleanly', () => {
    const { doc, store } = makeModel('line 1\nline 2\nline 3');
    const res = doc.applyEdits(
      [{ type: 'replace_range', startLine: 2, endLine: 2, text: 'LINE TWO' }],
      'agent',
    );
    expect(res.text).toBe('line 1\nLINE TWO\nline 3');
    expect(res.version).toBe(2);
    expect(doc.getText()).toBe('line 1\nLINE TWO\nline 3');
    expect(doc.getLength()).toBe('line 1\nLINE TWO\nline 3'.length);
    expect(store.syncCalls).toBe(2);

    // Replay the returned ChangeSet on a fresh CM6 Text to verify minimal diff
    const replayed = ChangeSet.fromJSON(res.changes).apply(Text.of(['line 1', 'line 2', 'line 3']));
    expect(replayed.toString()).toBe('line 1\nLINE TWO\nline 3');
    // Minimal diff starts at offset 7 ("line 1\n"), not offset 0
    expect((res.changes as unknown[])[0]).toBe(7);
  });

  test('applyEdits is atomic: a failing second operation leaves document and store untouched', () => {
    const { doc, store } = makeModel('a\nb');
    const seqBefore = store.currentSequence();
    const versionBefore = doc.getVersion();

    expect(() =>
      doc.applyEdits(
        [
          { type: 'replace_range', startLine: 1, endLine: 1, text: 'MODIFIED' },
          { type: 'replace_range', startLine: 10, endLine: 12, text: 'OOB' },
        ],
        'agent',
      ),
    ).toThrow(RangeError);

    expect(doc.getText()).toBe('a\nb');
    expect(doc.getVersion()).toBe(versionBefore);
    expect(store.currentSequence()).toBe(seqBefore);
  });

  test('applyEdits with empty operations array is a no-op without bumping version or store', () => {
    const { doc, store } = makeModel('unchanged');
    const seqBefore = store.currentSequence();
    const verBefore = doc.getVersion();

    const res = doc.applyEdits([], 'agent');
    expect(res.text).toBe('unchanged');
    expect(res.version).toBe(verBefore);
    expect(res.sequence).toBe(seqBefore);
    expect(store.currentSequence()).toBe(seqBefore);
  });

  test('optimistic concurrency: expectedVersion enforces version match in applyUpdate and applyEdits', () => {
    const { doc } = makeModel('hello');
    expect(doc.getVersion()).toBe(1);

    // Matching expectedVersion succeeds
    const cs = ChangeSet.of({ from: 5, to: 5, insert: '!' }, 5).toJSON();
    const r1 = doc.applyUpdate(cs, 'browser-1', 1);
    expect(r1.version).toBe(2);
    expect(doc.getText()).toBe('hello!');

    // Stale expectedVersion throws VersionConflictError without mutating
    const cs2 = ChangeSet.of({ from: 6, to: 6, insert: '?' }, 6).toJSON();
    expect(() => doc.applyUpdate(cs2, 'browser-2', 1)).toThrow(VersionConflictError);
    expect(doc.getText()).toBe('hello!');
    expect(doc.getVersion()).toBe(2);

    // Same for applyEdits
    expect(() => doc.applyEdits([{ type: 'replace_all', text: 'stale' }], 'agent', 1)).toThrow(VersionConflictError);
    expect(doc.getText()).toBe('hello!');

    const r2 = doc.applyEdits([{ type: 'replace_all', text: 'fresh' }], 'agent', 2);
    expect(r2.version).toBe(3);
    expect(doc.getText()).toBe('fresh');
  });

  test('getUpdatesSince stays exact across interleaved chat messages and checkpoints', () => {
    const { doc, store } = makeModel();

    // Interleave chat messages BEFORE and BETWEEN doc ops
    store.appendJson('chat.message', { author: 'Human', text: 'hi 1' });
    store.appendJson('chat.message', { author: 'Agent', text: 'hi 2' });

    doc.applyEdits([{ type: 'replace_all', text: 'v1' }], 'c1'); // version 1
    store.appendJson('chat.message', { author: 'Human', text: 'mid chat' });
    doc.forceCheckpoint(); // inserts a doc.checkpoint record into Chronicle!
    doc.applyEdits([{ type: 'replace_all', text: 'v1+v2' }], 'c2'); // version 2
    store.appendJson('chat.message', { author: 'Human', text: 'another chat' });
    doc.applyEdits([{ type: 'replace_all', text: 'v1+v2+v3' }], 'c3'); // version 3

    expect(doc.getVersion()).toBe(3);

    // Catch-up from version 0 replays all 3 ops to reach exact current text
    const from0 = doc.getUpdatesSince(0);
    expect(from0).toHaveLength(3);
    let clientDoc = Text.of(['']);
    for (const u of from0) {
      clientDoc = ChangeSet.fromJSON(u.changes).apply(clientDoc);
    }
    expect(clientDoc.toString()).toBe('v1+v2+v3');

    // Catch-up from version 1 replays ONLY ops 2 and 3 (client already has 'v1')
    const from1 = doc.getUpdatesSince(1);
    expect(from1).toHaveLength(2);
    expect(from1.map(u => u.clientID)).toEqual(['c2', 'c3']);
    let clientAt1 = Text.of(['v1']);
    for (const u of from1) {
      clientAt1 = ChangeSet.fromJSON(u.changes).apply(clientAt1);
    }
    expect(clientAt1.toString()).toBe('v1+v2+v3');

    // Catch-up from version 3 (already up to date) returns []
    expect(doc.getUpdatesSince(3)).toEqual([]);
    expect(doc.getUpdatesSince(99)).toEqual([]);

    // Invalid versions throw RangeError
    expect(() => doc.getUpdatesSince(-1)).toThrow(RangeError);
    expect(() => doc.getUpdatesSince(1.5)).toThrow(RangeError);
  });

  test('init() restores from checkpoint + replays subsequent ops and skips invalid legacy ops', () => {
    const store = new FakeChronicleStore();
    const doc1 = new DocumentModel(store as unknown as import('@animalabs/chronicle').JsStore);
    doc1.init();

    doc1.applyEdits([{ type: 'replace_all', text: 'first' }], 'c1');
    doc1.forceCheckpoint();
    // Inject a corrupt legacy doc.op record
    store.appendJson('doc.op', { changes: 'not-a-valid-changeset', clientID: 'legacy' });
    doc1.applyEdits([{ type: 'replace_all', text: 'first\nsecond' }], 'c2');
    store.appendJson('chat.message', { text: 'noise' });
    doc1.applyEdits([{ type: 'insert_after', line: 2, text: 'third' }], 'c3');

    // Re-open in a fresh DocumentModel
    const doc2 = new DocumentModel(store as unknown as import('@animalabs/chronicle').JsStore);
    doc2.init();
    expect(doc2.getText()).toBe('first\nsecond\nthird');
    expect(doc2.getVersion()).toBe(2); // only 2 valid ops after checkpoint

    // Calling init() twice is idempotent
    doc2.init();
    expect(doc2.getText()).toBe('first\nsecond\nthird');
    expect(doc2.getVersion()).toBe(2);

    // getUpdatesSince(0) excludes the skipped legacy op and replays cleanly from checkpoint
    const missed = doc2.getUpdatesSince(0);
    expect(missed).toHaveLength(2);
    let replay = Text.of(['first']);
    for (const u of missed) {
      replay = ChangeSet.fromJSON(u.changes).apply(replay);
    }
    expect(replay.toString()).toBe('first\nsecond\nthird');
  });

  test('getTextAt retrieves historical checkpoints and rejects invalid or future checkpoints', () => {
    const { doc } = makeModel();
    const cp0 = doc.currentCheckpoint(); // seq_0

    const r1 = doc.applyEdits([{ type: 'replace_all', text: 'state 1' }], 'c1');
    const cp1 = `seq_${r1.sequence}`;

    doc.forceCheckpoint();
    const cpSnap = doc.currentCheckpoint();

    const r2 = doc.applyEdits([{ type: 'replace_all', text: 'state 2' }], 'c2');
    const cp2 = `seq_${r2.sequence}`;

    expect(doc.getTextAt(cp0)).toBe('');
    expect(doc.getTextAt(cp1)).toBe('state 1');
    expect(doc.getTextAt(cpSnap)).toBe('state 1');
    expect(doc.getTextAt(cp2)).toBe('state 2');

    // Invalid format and future sequences return null
    expect(doc.getTextAt('invalid')).toBeNull();
    expect(doc.getTextAt('seq_-1')).toBeNull();
    expect(doc.getTextAt(`seq_${r2.sequence + 1}`)).toBeNull();
    expect(doc.getTextAt('seq_999999')).toBeNull();
  });

  test('automatic checkpoint triggers after 100 ops', () => {
    const { doc, store } = makeModel();
    for (let i = 1; i <= 100; i++) {
      doc.applyEdits([{ type: 'replace_all', text: `rev ${i}` }], 'loop');
    }
    const checkpoints = store.query({ types: ['doc.checkpoint'] });
    expect(checkpoints).toHaveLength(1);
    const payload = JSON.parse(Buffer.from(checkpoints[0]!.payload).toString('utf-8'));
    expect(payload.text).toBe('rev 100');
  });

  test('getOutline extracts H1-H6 headings and ignores fenced code blocks and empty headings', () => {
    const md = [
      '# Title  ',
      'Some paragraph',
      '```bash',
      '# Not a heading in backtick fence',
      '## Also not a heading',
      '```',
      '## Section A\r',
      '~~~python',
      '### Not a heading in tilde fence',
      '~~~',
      '###   ',
      '####### Too many hashes',
      '###### Deep Heading',
    ].join('\n');

    const { doc } = makeModel(md);
    expect(doc.getOutline()).toEqual([
      { level: 1, text: 'Title', line: 1 },
      { level: 2, text: 'Section A', line: 7 },
      { level: 6, text: 'Deep Heading', line: 13 },
    ]);
  });
});
