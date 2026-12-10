// Runs the JavaScript of an n8n Code node outside n8n, with the few globals the nodes in this repo use
// ($input, $json, $binary, $('Node'), $getWorkflowStaticData). Enough for unit tests of the logic; not an n8n emulator.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

export function loadWorkflow(file) {
  return JSON.parse(readFileSync(path.join(ROOT, 'workflows', file), 'utf8'));
}

export function getNode(file, name) {
  const node = loadWorkflow(file).nodes.find(n => n.name === name);
  if (!node) throw new Error(`node "${name}" not found in ${file}`);
  return node;
}

// What $('Node') returns. `nodes` maps a node name to its items, or to { outputs: [items, items], isExecuted }.
function nodeRef(nodes, index) {
  return name => {
    const spec = Array.isArray(nodes[name]) ? { outputs: [nodes[name]] } : nodes[name];
    const need = () => {
      if (!spec) throw new Error(`Node '${name}' hasn't been executed`);
      return spec.outputs ?? [[]];
    };
    return {
      get isExecuted() { return !!spec && spec.isExecuted !== false; },
      all: (branch = 0) => need()[branch] ?? [],
      first: () => need()[0][0],
      last: () => need()[0].at(-1),
      get item() { const items = need()[0]; return items[index] ?? items[0]; },
    };
  };
}

/**
 * Run a Code node. `input` = the node's input items ({ json, binary? }), `nodes` = data of the nodes it reads with $(),
 * `staticData` = the object $getWorkflowStaticData('global') returns (mutated in place, like in production runs).
 * Returns what the code returns: an array of items, or one result per input item for "Run once for each item" nodes.
 */
export async function runCodeNode(file, name, { input = [], nodes = {}, staticData = {} } = {}) {
  const { jsCode, mode } = getNode(file, name).parameters;
  const run = (item, index) => new AsyncFunction('$input', '$json', '$binary', '$', '$getWorkflowStaticData', jsCode)(
    { all: () => input, first: () => input[0], last: () => input.at(-1), item },
    item?.json, item?.binary, nodeRef(nodes, index), () => staticData,
  );
  if (mode === 'runOnceForEachItem') {
    const out = [];
    for (let i = 0; i < input.length; i++) out.push(await run(input[i], i));
    return out;
  }
  return run(input[0], 0);
}

// A BigQuery jobs.query response for the given rows (all values as strings, like the REST API returns them).
export function bqResponse(fields, rows, extra = {}) {
  return {
    jobComplete: true,
    totalRows: String(rows.length),
    schema: { fields: fields.map(name => ({ name, type: 'STRING' })) },
    rows: rows.map(r => ({ f: fields.map(f => ({ v: r[f] ?? null })) })),
    ...extra,
  };
}

// The shape of the n8n Anthropic node output the parsers read.
export const claude = text => ({ json: { merged_response: text } });
