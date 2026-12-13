import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { buildFlowIndex, FlowExpansionState, tokenizeFlowText, formatFlowFooter } from '../../reader-common/flow/model.js';

const node = (id, kind, lines, keys = ['p'], children = []) => ({ id, kind, lines, keys, children });
const step = node('step', 'proof_step', [969, 999]);
const beat = node('beat', 'beat', [943, 1030], ['p'], [step]);
const other = node('other', 'beat', [1100, 1200], ['q'], [node('next', 'proof_step', [1120, 1130], ['q'])]);
const payload = { files: [{ file: 'chapter.typ', sections: [{ section_id: 's', target: 'heading', nodes: [beat, other] }] }] };
const idFor = (index, rawId) => [...index.nodeById.values()].find((node) => node.id === rawId).indexId;

test('index preserves file/section order, maps headings and recursive beat ownership without mutation', () => {
  const before = JSON.stringify(payload);
  const index = buildFlowIndex(payload);
  const section = index.sections[0], stepId = idFor(index, 'step');
  assert.equal(index.files[0].sections[0], section);
  assert.equal(index.sectionById.get(section.indexId), section);
  assert.equal(section.section_id, 's');
  assert.equal(index.headingToSectionId.get('heading'), section.indexId);
  assert.equal(index.nodeById.get(stepId).id, step.id);
  assert.equal(index.parentBeatById.get(stepId), idFor(index, 'beat'));
  assert.equal(index.keyToNodeId.get('p'), stepId);
  assert.equal(JSON.stringify(payload), before);
  assert.equal(buildFlowIndex(null).nodeById.size, 0);
});

test('proof always outranks beats even with a wider span; same-kind ties choose narrowest, stably', () => {
  for (const reverse of [false, true]) {
    const nodes = [node('small-beat', 'beat', [4, 4]), node('wide-step', 'proof_step', [1, 90]),
      node('small-step', 'proof_step', [3, 8]), node('tied-step', 'proof_step', [4, 9])];
    if (reverse) nodes.reverse();
    const index = buildFlowIndex({ files: [{ sections: [{ nodes }] }] });
    assert.equal(index.nodeById.get(index.keyToNodeId.get('p')).id, reverse ? 'tied-step' : 'small-step');
  }
  const index = buildFlowIndex({ files: [{ sections: [{ nodes: [node('step', 'proof_step', [1, 90]), node('beat', 'beat', [4, 4])] }] }] });
  assert.equal(index.nodeById.get(index.keyToNodeId.get('p')).id, 'step');
});

test('auto proof follows active beat, manual collapse lasts until departure, manual expansion survives departure', () => {
  const index = buildFlowIndex(payload), expansion = new FlowExpansionState();
  const beatId = idFor(index, 'beat'), stepId = idFor(index, 'step');
  const otherId = idFor(index, 'other'), nextId = idFor(index, 'next');
  assert.equal(expansion.isExpanded(beatId), false);
  expansion.syncActive(stepId, index);
  assert.deepEqual([...expansion.autoExpandedIds], [beatId]);
  assert.equal(expansion.isExpanded(otherId), false);
  expansion.toggle(beatId, index);
  expansion.syncActive(stepId, index);
  assert.equal(expansion.manuallyCollapsedIds.has(beatId), true);
  assert.equal(expansion.isExpanded(beatId), false);
  expansion.syncActive(nextId, index);
  assert.equal(expansion.isExpanded(otherId), true);
  expansion.syncActive(stepId, index);
  assert.equal(expansion.isExpanded(beatId), true);
  expansion.syncActive(null, index);
  assert.equal(expansion.isExpanded(beatId), false);
  expansion.toggle(beatId, index);
  expansion.syncActive(nextId, index);
  assert.equal(expansion.isExpanded(beatId), true);
  expansion.toggle(beatId, index);
  assert.equal(expansion.isExpanded(beatId), false);
});

test('nested beats own their children and leaf beats never auto-expand', () => {
  const nested = node('nested', 'beat', [1, 5], [], [node('deep', 'proof_step', [2, 3], [])]);
  const index = buildFlowIndex({ files: [{ sections: [{ nodes: [node('root', 'beat', [1, 9], [], [nested]), node('leaf', 'beat', [10, 10], [])] }] }] });
  const expansion = new FlowExpansionState();
  expansion.syncActive(idFor(index, 'deep'), index);
  assert.deepEqual([...expansion.autoExpandedIds], [idFor(index, 'nested'), idFor(index, 'root')]);
  expansion.syncActive(idFor(index, 'leaf'), index);
  assert.equal(expansion.autoExpandedIds.size, 0);
});

test('duplicate extractor IDs stay isolated across files, sections and recursive paths', () => {
  const duplicatePayload = { files: [0, 1].map((f) => ({ file: `${f}.typ`,
    sections: [0, 1].map((s) => ({ section_id: 's1', target: `heading-${f}-${s}`,
      nodes: [node('n1', 'beat', [1, 9], [], [
        node('n1', 'proof_step', [2, 3], [`passage-${f}-${s}`]),
      ])] })),
  })) };
  const before = JSON.stringify(duplicatePayload), index = buildFlowIndex(duplicatePayload);
  assert.equal(index.sectionById.size, 4);
  assert.equal(index.nodeById.size, 8);
  assert.deepEqual([...index.nodeById.keys()], [...buildFlowIndex(duplicatePayload).nodeById.keys()]);
  const expansion = new FlowExpansionState();
  const beats = index.sections.map((section) => section.nodes[0]);
  for (const [i, section] of index.sections.entries()) {
    const beat = beats[i], step = beat.children[0];
    assert.equal(section.section_id, 's1');
    assert.equal(beat.id, 'n1');
    assert.equal(step.id, 'n1');
    assert.equal(index.headingToSectionId.get(section.target), section.indexId);
    assert.equal(index.keyToNodeId.get(step.keys[0]), step.indexId);
    assert.equal(index.nodeById.get(step.indexId), step);
    assert.equal(step.sectionIndexId, section.indexId);
    assert.equal(index.parentBeatById.get(step.indexId), beat.indexId);
    expansion.syncActive(step.indexId, index);
    assert.deepEqual(beats.map((b) => expansion.isExpanded(b.indexId)), beats.map((b) => b === beat));
    expansion.toggle(beat.indexId, index);
    assert.equal(expansion.isExpanded(beat.indexId), false);
  }
  assert.equal(JSON.stringify(duplicatePayload), before);
});

test('nested ancestor collapse overrides expire only on departure from each subtree', () => {
  const nested = node('nested', 'beat', [2, 5], [], [node('deep', 'proof_step', [3, 4], [])]);
  const root = node('root', 'beat', [1, 9], [], [nested, node('sibling', 'proof_step', [6, 7], [])]);
  const index = buildFlowIndex({ files: [{ sections: [{ nodes: [root, other] }] }] });
  const expansion = new FlowExpansionState();
  const rootId = idFor(index, 'root'), nestedId = idFor(index, 'nested');
  const sync = (id) => expansion.syncActive(idFor(index, id), index);
  sync('deep');
  assert.equal(expansion.isExpanded(rootId), true);
  assert.equal(expansion.isExpanded(nestedId), true);
  expansion.toggle(rootId, index);
  expansion.toggle(nestedId, index);
  sync('deep');
  assert.equal(expansion.isExpanded(rootId), false);
  assert.equal(expansion.isExpanded(nestedId), false);
  sync('sibling');
  assert.equal(expansion.isExpanded(rootId), false, 'still inside root subtree');
  assert.equal(expansion.manuallyCollapsedIds.has(nestedId), false, 'left nested subtree');
  sync('deep');
  assert.equal(expansion.isExpanded(rootId), false);
  assert.equal(expansion.isExpanded(nestedId), true);
  sync('next');
  assert.equal(expansion.isExpanded(nestedId), false, 'old auto expansion collapses on departure');
  sync('deep');
  assert.equal(expansion.isExpanded(rootId), true);
  assert.equal(expansion.isExpanded(nestedId), true);
});

test('nested proof containers share expansion, collapse pruning and manual intent with beats', () => {
  const deep = node('deep', 'proof_step', [4, 5], []);
  const inner = node('inner', 'proof_step', [3, 6], [], [deep]);
  const branch = node('branch', 'proof_step', [2, 8], [], [inner, node('sibling', 'proof_step', [7, 7], [])]);
  const root = node('root', 'beat', [1, 9], [], [branch, node('outside', 'proof_step', [8, 9], [])]);
  const index = buildFlowIndex({ files: [{ sections: [{ nodes: [root, other] }] }] });
  const expansion = new FlowExpansionState();
  const rootId = idFor(index, 'root'), branchId = idFor(index, 'branch'), innerId = idFor(index, 'inner');
  const sync = (id) => expansion.syncActive(idFor(index, id), index);
  sync('deep');
  assert.deepEqual([...expansion.autoExpandedIds], [innerId, branchId, rootId]);
  expansion.toggle(branchId, index);
  expansion.toggle(innerId, index);
  sync('deep');
  assert.equal(expansion.isExpanded(branchId), false);
  assert.equal(expansion.isExpanded(innerId), false);
  sync('sibling');
  assert.equal(expansion.manuallyCollapsedIds.has(branchId), true, 'still inside branch');
  assert.equal(expansion.manuallyCollapsedIds.has(innerId), false, 'left inner subtree');
  sync('deep');
  assert.equal(expansion.isExpanded(innerId), true);
  assert.equal(expansion.isExpanded(branchId), false);
  sync('outside');
  assert.equal(expansion.manuallyCollapsedIds.size, 0);
  sync('deep');
  assert.equal(expansion.isExpanded(branchId), true, 'return auto-expands proof branch again');
  sync('next');
  expansion.toggle(innerId, index);
  sync('outside');
  assert.equal(expansion.isExpanded(innerId), true, 'manual expansion survives departure');
  expansion.toggle(innerId, index);
  assert.equal(expansion.isExpanded(innerId), false);
  expansion.toggle(idFor(index, 'deep'), index);
  expansion.toggle('missing', index);
  assert.equal(expansion.manuallyExpandedIds.size, 0, 'leaves and unknown IDs cannot expand');
});

const text = (value) => ({ type: 'text', value });
const sub = (...children) => ({ type: 'sub', children });
const sup = (...children) => ({ type: 'sup', children });
test('lightweight math supports nested braced scripts and safe literal text', () => {
  assert.deepEqual(tokenizeFlowText('Phi_n'), [text('Phi'), sub(text('n'))]);
  assert.deepEqual(tokenizeFlowText('T_{Phi_n}'), [text('T'), sub(text('Phi'), sub(text('n')))]);
  assert.deepEqual(tokenizeFlowText('B_epsilon(0)'), [text('B'), sub(text('epsilon')), text('(0)')]);
  assert.deepEqual(tokenizeFlowText('(2pi)^{-n/2}'), [text('(2pi)'), sup(text('-n/2'))]);
  assert.deepEqual(tokenizeFlowText('S^{n-1} M_p D^alpha'), [text('S'), sup(text('n-1')), text(' M'), sub(text('p')), text(' D'), sup(text('alpha'))]);
  for (const literal of ['snake_case', 'source_map_status', '<img src=x onerror=alert(1)>', 'T_{unclosed', 'ordinary_word'])
    assert.deepEqual(tokenizeFlowText(literal), [text(literal)]);
  assert.deepEqual(tokenizeFlowText(null), []);
});

test('40,000-character literals and malformed scripts tokenize well under 100ms', () => {
  for (const literal of ['x'.repeat(40000), 'A_{'.repeat(13000)]) {
    const start = performance.now();
    const tokens = tokenizeFlowText(literal);
    const elapsed = performance.now() - start;
    assert.deepEqual(tokens, [text(literal)]);
    assert.ok(elapsed < 100, `tokenization took ${elapsed.toFixed(2)}ms`);
  }
});

test('footer gives recursive proof ordinal, exact ranges, pending fallback and ordinary beat status', () => {
  const steps = Array.from({ length: 6 }, (_, i) => node(`s${i}`, 'proof_step', [969, 999]));
  const proof = { ...beat, children: steps };
  assert.deepEqual(formatFlowFooter(steps[3], proof), { statusText: 'Synced with proof · Step 4/6', lineText: 'L969–999', isProofStep: true });
  assert.equal(formatFlowFooter({ ...beat, lines: [943, 943] }, beat).lineText, 'L943');
  assert.equal(formatFlowFooter(beat, beat).statusText, 'Synced with scroll');
  assert.equal(formatFlowFooter({ ...step, keys: [] }, beat, { sourceMapStatus: 'pending' }).statusText, 'Syncing positions…');
  assert.match(formatFlowFooter(step, beat, { sourceMapStatus: 'pending' }).statusText, /^Synced with proof/);
  assert.equal(formatFlowFooter(null, null).lineText, '');
});

test('model executes with no DOM, browser or Node host globals', async () => {
  const source = await readFile(new URL('../../reader-common/flow/model.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  vm.runInContext(source.replaceAll('export ', '') + '\nthis.result = [buildFlowIndex(null).sections.length, tokenizeFlowText("M_p").length, new FlowExpansionState().isExpanded("b"), formatFlowFooter(null, null).lineText];', context);
  assert.equal(JSON.stringify(context.result), '[0,2,false,""]');
});
