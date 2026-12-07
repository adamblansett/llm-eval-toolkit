import { Command } from 'commander';
import { loadDataset, loadOutputs, normalizeOutputs } from './datasets/loader.js';
import type { EvaluationDataset } from './datasets/types.js';
import { validateDataset } from './datasets/validator.js';
import { compareEvaluationWithBaseline } from './regression/comparator.js';
import { loadBaseline } from './regression/storage.js';
import type { BaselineData, RegressionPolicy } from './regression/types.js';
import { runEvaluation } from './runner/runner.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const SERVER_INFO = {
  name: 'llm-eval-toolkit',
  version: '0.2.0',
};

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export const MCP_TOOLS = [
  {
    name: 'validate_eval_dataset',
    description:
      'Validate an LLM evaluation dataset JSON/JSONL file or inline dataset object against schema and assertion rules.',
    inputSchema: {
      type: 'object',
      properties: {
        datasetPath: { type: 'string', description: 'Path to dataset JSON or JSONL file.' },
        dataset: { type: 'object', description: 'Inline EvaluationDataset object.' },
      },
    },
  },
  {
    name: 'run_eval_contract',
    description:
      'Execute deterministic contract evaluators on an evaluation dataset and saved output fixtures without external API calls.',
    inputSchema: {
      type: 'object',
      properties: {
        datasetPath: { type: 'string', description: 'Path to dataset JSON/JSONL file.' },
        dataset: { type: 'object', description: 'Inline EvaluationDataset object.' },
        outputsPath: { type: 'string', description: 'Path to outputs fixture JSON/JSONL file.' },
        outputs: {
          type: 'object',
          description: 'Inline map or fixture array mapping caseId to model output.',
        },
        tags: { type: 'array', items: { type: 'string' } },
        grep: { type: 'string' },
      },
    },
  },
  {
    name: 'compare_eval_baseline',
    description:
      'Compare an evaluation run report (or run dataset+outputs on the fly) against a saved baseline to detect regressions.',
    inputSchema: {
      type: 'object',
      properties: {
        baselinePath: { type: 'string', description: 'Path to saved baseline JSON file.' },
        baseline: { type: 'object', description: 'Inline BaselineData JSON object.' },
        datasetPath: { type: 'string' },
        dataset: { type: 'object' },
        outputsPath: { type: 'string' },
        outputs: { type: 'object' },
        policy: {
          type: 'string',
          enum: ['fail-on-regression', 'fail-on-any-failure', 'strict'],
        },
      },
    },
  },
] as const;

async function resolveDataset(args: Record<string, unknown>): Promise<EvaluationDataset> {
  if (args.dataset && typeof args.dataset === 'object') {
    return validateDataset(args.dataset);
  }
  if (typeof args.datasetPath === 'string' && args.datasetPath.trim()) {
    return await loadDataset(args.datasetPath.trim());
  }
  throw new Error('Provide either "datasetPath" or inline "dataset" object.');
}

async function resolveOutputs(args: Record<string, unknown>) {
  if (args.outputs !== undefined) {
    return normalizeOutputs(args.outputs);
  }
  if (typeof args.outputsPath === 'string' && args.outputsPath.trim()) {
    return await loadOutputs(args.outputsPath.trim());
  }
  throw new Error('Provide either "outputsPath" or inline "outputs" mapping.');
}

async function executeTool(
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; content: Array<{ type: 'text'; text: string }> }> {
  if (toolName === 'validate_eval_dataset') {
    const dataset = await resolveDataset(args);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              valid: true,
              name: dataset.name,
              version: dataset.version,
              caseCount: dataset.cases.length,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  if (toolName === 'run_eval_contract') {
    const dataset = await resolveDataset(args);
    const outputs = await resolveOutputs(args);
    const report = await runEvaluation(dataset, outputs, {
      tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
      grep: typeof args.grep === 'string' ? args.grep : undefined,
    });
    return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] };
  }

  if (toolName === 'compare_eval_baseline') {
    const dataset = await resolveDataset(args);
    const outputs = await resolveOutputs(args);
    const report = await runEvaluation(dataset, outputs);

    let baseline: BaselineData;
    if (args.baseline && typeof args.baseline === 'object') {
      baseline = args.baseline as BaselineData;
    } else if (typeof args.baselinePath === 'string' && args.baselinePath.trim()) {
      baseline = await loadBaseline(args.baselinePath.trim());
    } else {
      throw new Error('Provide either "baselinePath" or inline "baseline" object.');
    }

    const policy = (
      typeof args.policy === 'string' ? args.policy : 'fail-on-regression'
    ) as RegressionPolicy;
    const comparison = compareEvaluationWithBaseline(report, baseline, policy);
    return { content: [{ type: 'text', text: JSON.stringify(comparison, null, 2) }] };
  }

  throw new Error(`Unknown tool: ${toolName}`);
}

export async function handleMcpRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
  const { id, method, params } = req;
  if (method === 'notifications/initialized' || method === '$/cancelRequest') {
    return null;
  }
  const rpcId = id ?? null;
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: rpcId,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }
  if (method === 'ping') {
    return { jsonrpc: '2.0', id: rpcId, result: {} };
  }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id: rpcId, result: { tools: MCP_TOOLS } };
  }
  if (method === 'tools/call') {
    const toolName = String(params?.name ?? '');
    const args = (params?.arguments ?? {}) as Record<string, unknown>;
    try {
      const result = await executeTool(toolName, args);
      return { jsonrpc: '2.0', id: rpcId, result };
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Unknown tool:')) {
        return { jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: err.message } };
      }
      return {
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      };
    }
  }
  if (id === undefined) return null;
  return {
    jsonrpc: '2.0',
    id: rpcId,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

export function createMcpCommand(): Command {
  return new Command('mcp')
    .description('Start a Model Context Protocol (MCP) JSON-RPC 2.0 stdio server')
    .action(() => {
      startMcpServer();
    });
}

export function startMcpServer(): void {
  let buffer = Buffer.alloc(0);

  const dispatchMessage = (rawJson: string): void => {
    try {
      const req = JSON.parse(rawJson) as JsonRpcRequest;
      void handleMcpRequest(req).then((res) => {
        if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
      });
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
      );
    }
  };

  process.stdin.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      const asText = buffer.toString('utf-8');
      if (asText.startsWith('Content-Length:')) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const altEnd = headerEnd === -1 ? buffer.indexOf('\n\n') : headerEnd;
        const sepLen = headerEnd !== -1 ? 4 : 2;
        if (altEnd === -1) break;
        const header = buffer.subarray(0, altEnd).toString('utf-8');
        const match = /Content-Length:\s*(\d+)/i.exec(header);
        if (!match?.[1]) {
          buffer = buffer.subarray(altEnd + sepLen);
          continue;
        }
        const length = parseInt(match[1], 10);
        const total = altEnd + sepLen + length;
        if (buffer.length < total) break;
        const body = buffer.subarray(altEnd + sepLen, total).toString('utf-8');
        buffer = buffer.subarray(total);
        dispatchMessage(body);
      } else {
        const nlIdx = buffer.indexOf('\n');
        if (nlIdx === -1) break;
        const line = buffer.subarray(0, nlIdx).toString('utf-8').trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (line) dispatchMessage(line);
      }
    }
  });
}
