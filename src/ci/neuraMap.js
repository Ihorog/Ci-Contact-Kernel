'use strict';

const { ResponsibilityGraph } = require('./responsibilityGraph');

// Input is the owner's parsed, trusted CI-NEURA-001 map. Keep private addresses,
// account names and raw evidence out of the runtime registry and audit.
function loadMap(map) {
  if (map?.id !== 'CI-NEURA-001' || !map.nodes?.owner || !Array.isArray(map.edges))
    throw new Error('Invalid map');
  const graph = new ResponsibilityGraph();
  const ids = new Set(Object.keys(map.nodes));
  const known = id => { if (!ids.has(id)) throw new Error('Missing map reference'); };
  const refs = new Set();
  for (const [id,n] of Object.entries(map.nodes)) {
    if (!id || id === 'all' || ![0,1,null].includes(n.participation) ||
        !Object.hasOwn(map.sources, n.evidence)) throw new Error('Invalid node');
    const ancestors = new Set();
    let cursor = id;
    while (cursor !== 'owner') {
      if (ancestors.has(cursor)) throw new Error('Parent cycle');
      ancestors.add(cursor);
      cursor = map.nodes[cursor].parent;
      known(cursor);
    }
    if (map.nodes.owner.parent !== null) throw new Error('Root cannot have a parent');
    graph.registerUnit({ id, name: id, provider: n.evidence, environment: 'local',
      type: 'node', approval_class: 'read_only',
      desired_status: n.participation === 1 ? 'active' : 'inactive',
      metadata: { participation: n.participation, parent: n.parent } });
  }
  for (const { source, relation, target, evidence } of map.edges) {
    known(source); known(target);
    if (!Object.hasOwn(map.sources, evidence) || typeof relation !== 'string' || !relation)
      throw new Error('Invalid edge');
    const key = JSON.stringify([source, relation, target]);
    if (refs.has(key)) continue;
    refs.add(key);
    if (relation === 'depends_on' || relation === 'storage' || relation === 'verified_project')
      graph.addDependencyEdge(source, target);
    if (relation === 'dns') graph.addDependencyEdge(target, source);
  }
  return { graph, references: refs.size, duplicates: map.edges.length - refs.size };
}
module.exports = { loadMap };
