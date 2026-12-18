/**
 * Print shortest retainer chains for a node in a `.heapsnapshot` file.
 *
 *   node scripts/perf-heap-retainers.mjs <snapshot> <target> [--targets=N]
 *
 * `<target>` matches a node name, a string value, or `__hermitPerfSnapshot_*`
 * to locate an observed render snapshot by its tag. The gate passes
 * `--snapshot tmp/x.heapsnapshot`; this script is the crash-only offline view,
 * never part of a normal run.
 */
import fs from 'node:fs';

const [file, target, ...rest] = process.argv.slice(2);
if (!file || !target) {
  console.error('usage: node scripts/perf-heap-retainers.mjs <snapshot> <target> [--targets=N]', rest);
  process.exit(2);
}
const maxTargets = Number(process.argv.find((value) => value.startsWith('--targets='))?.split('=')[1] || 1) || 1;
const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
const meta = snapshot.snapshot.meta;
const nf = meta.node_fields;
const nt = meta.node_types[0];
const ef = meta.edge_fields;
const et = meta.edge_types[0];
const nodes = snapshot.nodes;
const edges = snapshot.edges;
const strings = snapshot.strings;
const nfc = nf.length;
const efc = ef.length;
const iType = nf.indexOf('type');
const iName = nf.indexOf('name');
const iSize = nf.indexOf('self_size');
const iEdgeCount = nf.indexOf('edge_count');
const iId = nf.indexOf('id');
const eType = ef.indexOf('type');
const eName = ef.indexOf('name_or_index');
const eTo = ef.indexOf('to_node');
const nodeCount = nodes.length / nfc;
const edgeCount = edges.length / efc;

const describeNode = (index) => {
  const base = index * nfc;
  return `${nt[nodes[base + iType]]}:${String(strings[nodes[base + iName]] ?? '').slice(0, 80)} (size=${nodes[base + iSize]}, id=${nodes[base + iId]})`;
};

const targets = [];
const owners = new Int32Array(edgeCount);
let edgeIndex = 0;
for (let i = 0; i < nodeCount; i += 1) {
  const count = nodes[i * nfc + iEdgeCount];
  for (let k = 0; k < count; k += 1) owners[edgeIndex++] = i;
}
const edgeNameOf = (e) => {
  const type = et[edges[e * efc + eType]];
  const raw = edges[e * efc + eName];
  if (type === 'element' || type === 'hidden') return `[${raw}]`;
  return String(strings[raw] ?? raw);
};
const prefix = target.endsWith('*');
const matchName = (name) => (prefix ? name.startsWith(target.slice(0, -1)) : name === target);
const matchNeedle = (name) => name.includes(target.endsWith('*') ? target.slice(0, -1) : target);
for (let e = 0; e < edgeCount; e += 1) {
  if (et[edges[e * efc + eType]] === 'weak') continue;
  if (matchName(edgeNameOf(e))) targets.push(owners[e]);
}
if (targets.length === 0) {
  for (let i = 0; i < nodeCount; i += 1) {
    const base = i * nfc;
    const type = nt[nodes[base + iType]];
    const name = String(strings[nodes[base + iName]] ?? '');
    if (type === 'string' && matchNeedle(name)) targets.push(i);
    else if (type !== 'string' && matchName(name)) targets.push(i);
  }
}
console.log(`nodes=${nodeCount} edges=${edgeCount} targets=${targets.length}`);

if (targets.length === 0) process.exit(0);

// Reverse adjacency: for each node, indices of edges pointing at it.
const offsets = new Int32Array(nodeCount + 1);
for (let e = 0; e < edgeCount; e += 1) {
  const to = edges[e * efc + eTo] / nfc;
  if (to < nodeCount) offsets[to + 1] += 1;
}
for (let i = 0; i < nodeCount; i += 1) offsets[i + 1] += offsets[i];
const fill = offsets.slice();
const reverseEdges = new Int32Array(edgeCount);
for (let e = 0; e < edgeCount; e += 1) {
  const to = edges[e * efc + eTo] / nfc;
  if (to < nodeCount) reverseEdges[fill[to]++] = e;
}
for (const start of targets.slice(-maxTargets)) {
  console.log(`\n=== retainer chain for ${describeNode(start)} ===`);
  const parent = new Map([[start, null]]);
  const queue = [start];
  let foundRoot = null;
  for (let qi = 0; qi < queue.length && !foundRoot; qi += 1) {
    const current = queue[qi];
    for (let k = offsets[current]; k < offsets[current + 1]; k += 1) {
      const e = reverseEdges[k];
      if (et[edges[e * efc + eType]] === 'weak') continue;
      const owner = owners[e];
      if (owner === current || parent.has(owner)) continue;
      parent.set(owner, { owner: current, edgeType: et[edges[e * efc + eType]], edgeName: edgeNameOf(e) });
      queue.push(owner);
      if (
        owner === 0 ||
        (nt[nodes[owner * nfc + iType]] === 'synthetic' && String(strings[nodes[owner * nfc + iName]]).includes('root'))
      ) {
        foundRoot = owner;
        break;
      }
    }
    if (queue.length > 300_000) break;
  }
  if (!foundRoot) foundRoot = queue[queue.length - 1];
  const chain = [];
  for (let node = foundRoot; node !== null; node = parent.get(node)?.owner ?? null) {
    const link = parent.get(node);
    chain.push(`${describeNode(node)}${link ? `  --[${link.edgeType} ${link.edgeName}]-->  child` : ''}`);
    if (chain.length > 40) break;
  }
  console.log(chain.join('\n'));
}
