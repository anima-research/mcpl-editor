import { describe, expect, test } from 'bun:test';
import { ensureRuntimeDeps, FakeChronicleStore, FakeMcplConnection } from './helpers.js';

await ensureRuntimeDeps();

const { DocumentModel } = await import('../src/document.js');
const { ChatManager, CHAT_CHANNEL } = await import('../src/chat.js');
const { EditorMcplServer } = await import('../src/mcpl.js');
const {
  featureSets,
  isEnabled,
  featureSetForTool,
  matchesFeatureSetPattern,
  updateEnabledFeatureSets,
} = await import('../src/feature-sets.js');
const { toolDefinitions } = await import('../src/tools.js');

async function flush() {
  await new Promise(r => setTimeout(r, 10));
}

function setupServer(initialText = '# Hello\n\nWorld') {
  const store = new FakeChronicleStore();
  const doc = new DocumentModel(store as unknown as import('@animalabs/chronicle').JsStore);
  doc.init();
  doc.applyEdits([{ type: 'replace_all', text: initialText }], 'init');
  const chat = new ChatManager(store as unknown as import('@animalabs/chronicle').JsStore);
  const server = new EditorMcplServer(doc, chat);
  const broadcasts: Array<{ changes: unknown; clientID: string }> = [];
  server.setBroadcast((changes, clientID) => broadcasts.push({ changes, clientID }));
  const conn = new FakeMcplConnection();
  return { store, doc, chat, server, conn, broadcasts };
}

function pushMcplInit(conn: FakeMcplConnection, withMcpl = true) {
  conn.pushRequest(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: withMcpl ? { experimental: { mcpl: { version: '0.5' } } } : {},
  });
  conn.pushNotification('notifications/initialized');
}

describe('feature-sets and tool definitions', () => {
  test('toolDefinitions declares get_document, edit_document, and get_outline', () => {
    const names = toolDefinitions.map(t => t.name);
    expect(names).toEqual(['get_document', 'edit_document', 'get_outline']);
    const editTool = toolDefinitions.find(t => t.name === 'edit_document')!;
    expect(editTool.inputSchema.required).toEqual(['operations']);
  });

  test('isEnabled handles exact matches, prefix wildcards, global wildcard, and empty name', () => {
    expect(isEnabled('editor.read', new Set(['editor.read']))).toBe(true);
    expect(isEnabled('editor.write', new Set(['editor.read']))).toBe(false);
    expect(isEnabled('editor.write', new Set(['editor.*']))).toBe(true);
    expect(isEnabled('editor.deep.sub', new Set(['editor.*']))).toBe(true);
    expect(isEnabled('other.read', new Set(['editor.*']))).toBe(false);
    expect(isEnabled('editor.write', new Set(['*']))).toBe(true);
    expect(isEnabled('', new Set(['*']))).toBe(false);
  });

  test('matchesFeatureSetPattern matches exact, prefix.*, and *', () => {
    expect(matchesFeatureSetPattern('editor.read', 'editor.read')).toBe(true);
    expect(matchesFeatureSetPattern('editor.read', 'editor.*')).toBe(true);
    expect(matchesFeatureSetPattern('editor', 'editor.*')).toBe(false);
    expect(matchesFeatureSetPattern('editor.read', '*')).toBe(true);
    expect(matchesFeatureSetPattern('', '*')).toBe(false);
  });

  test('updateEnabledFeatureSets handles disabling wildcards and subtracting from wildcards', () => {
    const enabled = new Set(Object.keys(featureSets));
    updateEnabledFeatureSets(enabled, { disabled: ['editor.*'] });
    expect(enabled.size).toBe(0);
    expect(isEnabled('editor.read', enabled)).toBe(false);

    // Enable via wildcard, then disable a single feature set
    updateEnabledFeatureSets(enabled, { enabled: ['editor.*'] });
    expect(isEnabled('editor.read', enabled)).toBe(true);
    expect(isEnabled('editor.write', enabled)).toBe(true);

    updateEnabledFeatureSets(enabled, { disabled: ['editor.write'] });
    expect(isEnabled('editor.write', enabled)).toBe(false);
    expect(isEnabled('editor.read', enabled)).toBe(true);
  });

  test('featureSetForTool maps editor tools to read/write feature sets', () => {
    expect(featureSetForTool('get_document')).toBe('editor.read');
    expect(featureSetForTool('get_outline')).toBe('editor.read');
    expect(featureSetForTool('edit_document')).toBe('editor.write');
  });
});

describe('EditorMcplServer handlers', () => {
  test('MCPL initialize, tools/list, get_document, get_outline, and edit_document flow', async () => {
    const { server, conn, doc, broadcasts } = setupServer('# Intro\n\nBody');
    const servePromise = server.serve(conn as unknown as import('@animalabs/mcpl-core').McplConnection);

    pushMcplInit(conn, true);
    conn.pushRequest(2, 'tools/list', {});
    conn.pushRequest(3, 'tools/call', { name: 'get_document', arguments: {} });
    conn.pushRequest(4, 'tools/call', { name: 'get_outline', arguments: {} });
    conn.pushRequest(5, 'tools/call', {
      name: 'edit_document',
      arguments: {
        operations: [{ type: 'insert_after', line: 3, text: '\n## Second' }],
      },
    });
    await flush();
    conn.close();
    await servePromise;

    // Channel registration occurred on MCPL init
    expect(conn.outgoingRequests.some(r => r.method === 'channels/register')).toBe(true);

    // tools/list returned all 3 tools
    const listResp = conn.responses.find(r => r.id === 2)!.result as { tools: Array<{ name: string }> };
    expect(listResp.tools.map(t => t.name)).toEqual(['get_document', 'edit_document', 'get_outline']);

    // get_document returned initial content
    const docResp = conn.responses.find(r => r.id === 3)!.result as { content: Array<{ text: string }> };
    expect(docResp.content[0]!.text).toBe('# Intro\n\nBody');

    // get_outline returned formatted headings
    const outlineResp = conn.responses.find(r => r.id === 4)!.result as { content: Array<{ text: string }> };
    expect(outlineResp.content[0]!.text).toBe('Intro (line 1)');

    // edit_document updated doc, broadcast to browsers, and emitted state/update
    const editResp = conn.responses.find(r => r.id === 5)!.result as {
      content: Array<{ text: string }>;
      state: { checkpoint: string };
    };
    expect(editResp.state.checkpoint).toBe(doc.currentCheckpoint());
    expect(doc.getText()).toBe('# Intro\n\nBody\n\n## Second');
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]!.clientID).toBe('agent');
    expect(conn.outgoingRequests.some(r => r.method === 'state/update')).toBe(true);
  });

  test('plain MCP client (without experimental.mcpl) can still invoke tools', async () => {
    const { server, conn } = setupServer('# Plain MCP');
    const servePromise = server.serve(conn as unknown as import('@animalabs/mcpl-core').McplConnection);

    pushMcplInit(conn, false);
    conn.pushRequest(2, 'tools/call', { name: 'get_document', arguments: {} });
    conn.pushRequest(3, 'tools/call', {
      name: 'edit_document',
      arguments: { operations: [{ type: 'replace_all', text: '# Updated' }] },
    });
    await flush();
    conn.close();
    await servePromise;

    expect(conn.errors).toEqual([]);
    const getResp = conn.responses.find(r => r.id === 2)!.result as { content: Array<{ text: string }> };
    expect(getResp.content[0]!.text).toBe('# Plain MCP');
    // Plain MCP does not register MCPL channels or send state/update
    expect(conn.outgoingRequests).toEqual([]);
  });

  test('featureSets/update gates tools cleanly including wildcard disable/enable', async () => {
    const { server, conn } = setupServer('hello');
    const servePromise = server.serve(conn as unknown as import('@animalabs/mcpl-core').McplConnection);

    pushMcplInit(conn, true);
    // Disable editor.write -> edit_document fails with -32001, get_document still works
    conn.pushNotification('featureSets/update', { disabled: ['editor.write'] });
    conn.pushRequest(2, 'tools/call', {
      name: 'edit_document',
      arguments: { operations: [{ type: 'replace_all', text: 'blocked' }] },
    });
    conn.pushRequest(3, 'tools/call', { name: 'get_document', arguments: {} });

    // Disable editor.* -> even get_document fails with -32001, unknown tool still gets -32601
    conn.pushNotification('featureSets/update', { disabled: ['editor.*'] });
    conn.pushRequest(4, 'tools/call', { name: 'get_document', arguments: {} });
    conn.pushRequest(5, 'tools/call', { name: 'no_such_tool', arguments: {} });

    // Re-enable editor.read -> get_document works again
    conn.pushNotification('featureSets/update', { enabled: ['editor.read'] });
    conn.pushRequest(6, 'tools/call', { name: 'get_document', arguments: {} });

    await flush();
    conn.close();
    await servePromise;

    expect(conn.errors.find(e => e.id === 2)).toMatchObject({ code: -32001 });
    expect(conn.responses.find(r => r.id === 3)).toBeDefined();
    expect(conn.errors.find(e => e.id === 4)).toMatchObject({ code: -32001 });
    expect(conn.errors.find(e => e.id === 5)).toMatchObject({ code: -32601 });
    expect(conn.responses.find(r => r.id === 6)).toBeDefined();
  });

  test('edit_document returns isError result for invalid ranges or non-array operations', async () => {
    const { server, conn, doc, broadcasts } = setupServer('line 1\nline 2');
    const servePromise = server.serve(conn as unknown as import('@animalabs/mcpl-core').McplConnection);

    pushMcplInit(conn, true);
    conn.pushRequest(2, 'tools/call', {
      name: 'edit_document',
      arguments: { operations: [{ type: 'replace_range', startLine: 5, endLine: 6, text: 'bad' }] },
    });
    conn.pushRequest(3, 'tools/call', {
      name: 'edit_document',
      arguments: { operations: 'not-an-array' },
    });
    conn.pushRequest(4, 'tools/call', {
      name: 'edit_document',
      arguments: { operations: [] },
    });
    await flush();
    conn.close();
    await servePromise;

    const r2 = conn.responses.find(r => r.id === 2)!.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(r2.isError).toBe(true);
    expect(r2.content[0]!.text).toContain('exceeds document line count');

    const r3 = conn.responses.find(r => r.id === 3)!.result as { isError?: boolean };
    expect(r3.isError).toBe(true);

    // Empty operations succeeds without broadcasting an empty update
    const r4 = conn.responses.find(r => r.id === 4)!.result as { isError?: boolean };
    expect(r4.isError).toBeUndefined();
    expect(broadcasts).toHaveLength(0);
    expect(doc.getText()).toBe('line 1\nline 2');
  });

  test('state/rollback restores historical checkpoint, broadcasts to browsers, and rejects missing checkpoint', async () => {
    const { server, conn, doc, broadcasts } = setupServer('original');
    const cpOriginal = doc.currentCheckpoint();
    doc.applyEdits([{ type: 'replace_all', text: 'modified' }], 'browser-1');
    expect(doc.getText()).toBe('modified');

    const servePromise = server.serve(conn as unknown as import('@animalabs/mcpl-core').McplConnection);
    pushMcplInit(conn, true);
    conn.pushRequest(2, 'state/rollback', { checkpoint: cpOriginal });
    conn.pushRequest(3, 'state/rollback', { checkpoint: 'seq_9999' });
    conn.pushRequest(4, 'state/rollback', {});
    await flush();
    conn.close();
    await servePromise;

    expect(doc.getText()).toBe('original');
    const r2 = conn.responses.find(r => r.id === 2)!.result as { success: boolean; checkpoint: string };
    expect(r2.success).toBe(true);
    expect(r2.checkpoint).toBe(doc.currentCheckpoint());
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]!.clientID).toBe('rollback');

    const r3 = conn.responses.find(r => r.id === 3)!.result as { success: boolean; reason: string };
    expect(r3.success).toBe(false);
    expect(r3.reason).toBe('Checkpoint not found');

    const r4 = conn.responses.find(r => r.id === 4)!.result as { success: boolean };
    expect(r4.success).toBe(false);
  });

  test('get_document with historical and missing atCheckpoint', async () => {
    const { server, conn, doc } = setupServer('v1');
    const cp1 = doc.currentCheckpoint();
    doc.applyEdits([{ type: 'replace_all', text: 'v2' }], 'agent');

    const servePromise = server.serve(conn as unknown as import('@animalabs/mcpl-core').McplConnection);
    pushMcplInit(conn, true);
    conn.pushRequest(2, 'tools/call', { name: 'get_document', arguments: { atCheckpoint: cp1 } });
    conn.pushRequest(3, 'tools/call', { name: 'get_document', arguments: { atCheckpoint: 'seq_999' } });
    await flush();
    conn.close();
    await servePromise;

    const r2 = conn.responses.find(r => r.id === 2)!.result as { content: Array<{ text: string }>; isError?: boolean };
    expect(r2.isError).toBeUndefined();
    expect(r2.content[0]!.text).toBe('v1');

    const r3 = conn.responses.find(r => r.id === 3)!.result as { isError?: boolean };
    expect(r3.isError).toBe(true);
  });

  test('channels/list, channels/open, channels/close, and channels/publish store agent messages', async () => {
    const { server, conn, store } = setupServer('doc');
    const servePromise = server.serve(conn as unknown as import('@animalabs/mcpl-core').McplConnection);

    pushMcplInit(conn, true);
    conn.pushRequest(2, 'channels/list', {});
    conn.pushRequest(3, 'channels/open', {});
    conn.pushNotification('channels/publish', {
      channelId: CHAT_CHANNEL.id,
      content: [{ type: 'text', text: 'Hello from agent' }],
    });
    conn.pushRequest(4, 'channels/close', {});
    await flush();
    conn.close();
    await servePromise;

    const listResp = conn.responses.find(r => r.id === 2)!.result as { channels: Array<{ id: string }> };
    expect(listResp.channels).toEqual([CHAT_CHANNEL]);
    expect(conn.responses.find(r => r.id === 4)!.result).toEqual({ closed: true });

    const chatRecords = store.query({ types: ['chat.message'] });
    expect(chatRecords).toHaveLength(1);
    const payload = JSON.parse(Buffer.from(chatRecords[0]!.payload).toString('utf-8'));
    expect(payload).toMatchObject({ author: 'Agent', text: 'Hello from agent', source: 'agent' });
  });
});
