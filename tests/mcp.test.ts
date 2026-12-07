import { describe, expect, it } from 'vitest';
import { createBaselineFromReport } from '../src/regression/storage.js';
import { handleMcpRequest, MCP_PROTOCOL_VERSION, SERVER_INFO } from '../src/mcp.js';

describe('llm-eval-toolkit MCP server', () => {
  it('handles initialize and tools/list', async () => {
    const init = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(init?.result).toEqual({
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });

    const list = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (list?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toEqual([
      'validate_eval_dataset',
      'run_eval_contract',
      'compare_eval_baseline',
    ]);
  });

  it('validates datasets, runs contract evals, and compares against baseline', async () => {
    const dataset = {
      version: 1,
      name: 'Support Bot Contracts',
      cases: [
        {
          id: 'refund-json',
          input: 'Customer asks for refund status',
          assertions: [
            { type: 'json_valid' },
            { type: 'required_fields', fields: ['status', 'ticketId'] },
          ],
        },
      ],
    };

    const valRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'validate_eval_dataset', arguments: { dataset } },
    });
    const valPayload = JSON.parse(
      ((valRes?.result as { content: Array<{ text: string }> }).content[0] as { text: string })
        .text,
    );
    expect(valPayload.valid).toBe(true);
    expect(valPayload.caseCount).toBe(1);

    const runRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'run_eval_contract',
        arguments: {
          dataset,
          outputs: { 'refund-json': JSON.stringify({ status: 'approved', ticketId: 'T-42' }) },
        },
      },
    });
    const report = JSON.parse(
      ((runRes?.result as { content: Array<{ text: string }> }).content[0] as { text: string })
        .text,
    );
    expect(report.status).toBe('PASSED');
    expect(report.passedCases).toBe(1);

    const baseline = createBaselineFromReport(report);
    const cmpRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'compare_eval_baseline',
        arguments: {
          dataset,
          outputs: { 'refund-json': 'not valid json anymore' },
          baseline,
          policy: 'fail-on-regression',
        },
      },
    });
    const cmp = JSON.parse(
      ((cmpRes?.result as { content: Array<{ text: string }> }).content[0] as { text: string })
        .text,
    );
    expect(cmp.isRegression).toBe(true);
    expect(cmp.newlyFailingCases).toContain('refund-json');
  });
});
