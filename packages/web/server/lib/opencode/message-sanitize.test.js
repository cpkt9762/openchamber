import { describe, expect, it } from 'vitest';

import { sanitizeMessageListPayload, trimToolPartDiagnostics } from './proxy.js';

const bigDiagnostics = (count) =>
  Array.from({ length: count }, (_, i) => ({ severity: 1, message: `${'x'.repeat(200)}-${i}` }));

const writePart = (overrides = {}) => ({
  type: 'tool',
  tool: 'write',
  state: {
    status: 'completed',
    input: { filePath: '/repo/a.ts', content: 'hello' },
    metadata: {
      diagnostics: {
        '/repo/a.ts': [{ severity: 1, message: 'primary error' }],
        '/repo/b.ts': bigDiagnostics(400),
        '/repo/c.ts': bigDiagnostics(400),
      },
    },
    ...overrides,
  },
});

describe('trimToolPartDiagnostics', () => {
  it('keeps only the acted-on file entry and drops the workspace-wide snapshot', () => {
    const part = writePart();
    const before = JSON.stringify(part).length;

    const trimmed = trimToolPartDiagnostics(part);

    expect(Object.keys(trimmed.state.metadata.diagnostics)).toEqual(['/repo/a.ts']);
    expect(trimmed.state.metadata.diagnostics['/repo/a.ts']).toEqual([{ severity: 1, message: 'primary error' }]);
    expect(JSON.stringify(trimmed).length).toBeLessThan(before / 10);
    // Non-diagnostics state is preserved.
    expect(trimmed.state.input).toEqual(part.state.input);
    expect(trimmed.state.status).toBe('completed');
  });

  it('returns the same reference when diagnostics already has a single file', () => {
    const part = {
      type: 'tool',
      tool: 'edit',
      state: { input: { filePath: '/repo/a.ts' }, metadata: { diagnostics: { '/repo/a.ts': [] } } },
    };
    expect(trimToolPartDiagnostics(part)).toBe(part);
  });

  it('leaves parts without tool diagnostics untouched (reference preserved)', () => {
    const textPart = { type: 'text', text: 'hi' };
    expect(trimToolPartDiagnostics(textPart)).toBe(textPart);
    const toolNoDiag = { type: 'tool', tool: 'bash', state: { metadata: {} } };
    expect(trimToolPartDiagnostics(toolNoDiag)).toBe(toolNoDiag);
  });

  it('drops an oversized snapshot we cannot attribute to a file', () => {
    const part = {
      type: 'tool',
      tool: 'apply_patch',
      state: { input: {}, metadata: { diagnostics: { '/repo/b.ts': bigDiagnostics(400), '/repo/c.ts': bigDiagnostics(400) } } },
    };
    const trimmed = trimToolPartDiagnostics(part);
    expect(trimmed.state.metadata.diagnostics).toEqual({});
  });

  it('keeps a small snapshot we cannot attribute to a file', () => {
    const diagnostics = { '/repo/b.ts': [{ severity: 1, message: 'e' }], '/repo/c.ts': [{ severity: 2, message: 'w' }] };
    const part = { type: 'tool', tool: 'apply_patch', state: { input: {}, metadata: { diagnostics } } };
    expect(trimToolPartDiagnostics(part)).toBe(part);
  });
});

describe('sanitizeMessageListPayload', () => {
  it('trims tool part diagnostics across a message list', () => {
    const payload = [
      { id: 'm1', parts: [writePart(), { type: 'text', text: 'done' }] },
      { id: 'm2', parts: [{ type: 'reasoning', text: 'think' }] },
    ];

    const result = sanitizeMessageListPayload(payload);

    expect(Object.keys(result[0].parts[0].state.metadata.diagnostics)).toEqual(['/repo/a.ts']);
    // Untouched message keeps its reference.
    expect(result[1]).toBe(payload[1]);
  });

  it('passes through non-array payloads unchanged', () => {
    const payload = { error: 'nope' };
    expect(sanitizeMessageListPayload(payload)).toBe(payload);
  });
});
