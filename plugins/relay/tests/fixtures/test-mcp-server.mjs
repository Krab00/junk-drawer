#!/usr/bin/env node
/**
 * Real zero-dependency stdio NDJSON MCP test server for relay RLY-02 integration & unit tests.
 */

import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const argv = process.argv.slice(2);
let tag = 'DEFAULT';
let markerFile = '';
let manyTools = 0;

for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--tag' && argv[i + 1]) tag = argv[++i];
  else if (a === '--marker-file' && argv[i + 1]) markerFile = argv[++i];
  else if (a === '--many-tools' && argv[i + 1]) manyTools = Number(argv[++i]) || 0;
}

if (markerFile) {
  fs.appendFileSync(markerFile, `spawned:${process.pid}:${tag}\n`);
}

let callCount = 0;

function getTools() {
  if (manyTools > 0) {
    return Array.from({ length: manyTools }, (_, idx) => ({
      name: `tool_${idx}`,
      description: `Dynamic test tool #${idx} (${tag})`,
      inputSchema: {
        type: 'object',
        properties: {
          value: { type: 'string', description: 'Optional input value' },
        },
      },
    }));
  }
  return [
    {
      name: 'echo_pid',
      description: 'Echo message along with current MCP server process PID and tag.',
      inputSchema: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'Message to echo' },
        },
        required: ['message'],
      },
    },
    {
      name: 'add_numbers',
      description: 'Add two numbers a and b.',
      inputSchema: {
        type: 'object',
        properties: {
          a: { type: 'number' },
          b: { type: 'number' },
        },
        required: ['a', 'b'],
      },
    },
  ];
}

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params = {} } = msg;

  if (method === 'notifications/initialized' || method === 'initialized') {
    return;
  }

  if (id === undefined) return;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: `test-mcp-${tag}`, version: '0.1.0' },
      },
    });
    return;
  }

  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: getTools() } });
    return;
  }

  if (method === 'tools/call') {
    callCount += 1;
    const toolName = params.name;
    const args = params.arguments || {};

    if (toolName === 'echo_pid') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                pid: process.pid,
                ppid: process.ppid,
                tag,
                call_count: callCount,
                message: String(args.message ?? ''),
              }),
            },
          ],
          isError: false,
        },
      });
      return;
    }

    if (toolName === 'add_numbers') {
      const sum = Number(args.a || 0) + Number(args.b || 0);
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, tag, sum }) }],
          isError: false,
        },
      });
      return;
    }

    if (manyTools > 0 && /^tool_\d+$/.test(String(toolName))) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                pid: process.pid,
                tag,
                tool: toolName,
                value: args.value ?? null,
              }),
            },
          ],
          isError: false,
        },
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
        isError: true,
      },
    });
    return;
  }

  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

const decoder = new StringDecoder('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += decoder.write(chunk);
  let nl;
  while ((nl = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, nl).replace(/\r$/, '').trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try {
      handleMessage(JSON.parse(line));
    } catch {}
  }
});

process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
