// Flow policy deliberately depends only on JavaScript values, never on a renderer.
const span = (node) => Array.isArray(node?.lines)
  ? node.lines : [node?.lines?.start, node?.lines?.end];
const width = (node) => { const [start, end] = span(node); return end - start; };

export function buildFlowIndex(flowPayload) {
  const sectionById = new Map(), nodeById = new Map(), parentBeatById = new Map();
  const parentNodeById = new Map();
  const keyToNodeId = new Map(), headingToSectionId = new Map();
  function visit(raw, sectionIndexId, indexId, parentId, beat) {
    const node = { ...raw, indexId, sectionIndexId };
    nodeById.set(indexId, node);
    if (parentId) parentNodeById.set(indexId, parentId);
    if (node.kind === 'beat') beat = node;
    if (beat) parentBeatById.set(indexId, beat.indexId);
    for (const key of node.keys ?? []) {
      const previous = nodeById.get(keyToNodeId.get(key));
      if (!previous || (node.kind === 'proof_step' && previous.kind !== 'proof_step') ||
        (node.kind === previous.kind && width(node) < width(previous))) keyToNodeId.set(key, indexId);
    }
    node.children = (raw.children ?? []).map((child, childIndex) =>
      visit(child, sectionIndexId, `${indexId}/${childIndex}`, indexId, beat));
    return node;
  }
  // Extractor IDs are local metadata, not globally unique identities. Copy the tree
  // so every indexed object has a deterministic key without mutating the payload.
  const files = (flowPayload?.files ?? []).map((file, fileIndex) => ({ ...file,
    sections: (file.sections ?? []).map((raw, sectionIndex) => {
      const indexId = `${fileIndex}/${sectionIndex}`;
      const section = { ...raw, indexId,
        nodes: (raw.nodes ?? []).map((node, nodeIndex) =>
          visit(node, indexId, `${indexId}/${nodeIndex}`, null, null)) };
      sectionById.set(indexId, section);
      if (section.target) headingToSectionId.set(section.target, indexId);
      return section;
    }),
  }));
  const sections = files.flatMap((file) => file.sections);
  return { files, sections, sectionById, nodeById, parentBeatById, parentNodeById,
    keyToNodeId, headingToSectionId };
}

export class FlowExpansionState {
  constructor() {
    this.activeBeatIds = new Set();
    this.autoExpandedBeatIds = new Set();
    this.manuallyExpandedIds = new Set();
    this.manuallyCollapsedBeatIds = new Set();
  }
  syncActive(activeNodeId, index) {
    this.activeBeatIds.clear();
    for (let node = index.nodeById.get(activeNodeId); node;
      node = index.nodeById.get(index.parentNodeById.get(node.indexId))) {
      if (node.kind === 'beat' && node.children.length) this.activeBeatIds.add(node.indexId);
    }
    for (const id of this.manuallyCollapsedBeatIds) {
      if (!this.activeBeatIds.has(id)) this.manuallyCollapsedBeatIds.delete(id);
    }
    this.autoExpandedBeatIds = new Set([...this.activeBeatIds]
      .filter((id) => !this.manuallyCollapsedBeatIds.has(id)));
  }
  toggle(beatId) {
    if (this.isExpanded(beatId)) {
      this.manuallyExpandedIds.delete(beatId);
      if (this.activeBeatIds.has(beatId)) this.manuallyCollapsedBeatIds.add(beatId);
      this.autoExpandedBeatIds.delete(beatId);
    } else {
      this.manuallyExpandedIds.add(beatId);
      this.manuallyCollapsedBeatIds.delete(beatId);
    }
  }
  isExpanded(beatId) {
    return !this.manuallyCollapsedBeatIds.has(beatId) &&
      (this.autoExpandedBeatIds.has(beatId) || this.manuallyExpandedIds.has(beatId));
  }
}

export function tokenizeFlowText(text) {
  const input = String(text ?? '');
  const letter = (char) => char >= 'A' && char <= 'Z' || char >= 'a' && char <= 'z';
  const alphanumeric = (char) => letter(char) || char >= '0' && char <= '9';
  const greek = new Set(['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'theta',
    'lambda', 'mu', 'pi', 'sigma', 'phi', 'omega']);
  // Pair braces once, including malformed input, rather than rescanning a suffix
  // for every script marker. Recursive parsing is capped at a fixed depth.
  const braceEnds = new Map(), stack = [];
  for (let i = 0; i < input.length; i++) {
    if (input[i] === '{') stack.push(i);
    else if (input[i] === '}' && stack.length) braceEnds.set(stack.pop(), i);
  }
  // Restrict bare scripts to mathematical atoms; ordinary snake_case stays literal.
  function parse(start, limit, depth = 0) {
    if (depth > 24) return [{ type: 'text', value: input.slice(start, limit) }];
    const nodes = [];
    let literalStart = start, atomStart = -1;
    const flush = (end) => {
      if (end > literalStart) nodes.push({ type: 'text', value: input.slice(literalStart, end) });
    };
    for (let i = start; i < limit; i++) {
      const mark = input[i];
      if (letter(mark)) { if (atomStart < 0) atomStart = i; continue; }
      const wordStart = atomStart;
      atomStart = -1;
      if (mark !== '_' && mark !== '^') continue;
      const atom = wordStart < 0 ? '' : input.slice(wordStart, i);
      const mathAtom = i > literalStart && input[i - 1] === ')' ||
        atom && (atom.length === 1 || atom[0] >= 'A' && atom[0] <= 'Z' || greek.has(atom));
      if (!mathAtom) continue;
      let contentStart = i + 1, contentEnd, end;
      if (input[contentStart] === '{') {
        contentEnd = braceEnds.get(contentStart);
        if (contentEnd === undefined || contentEnd >= limit) continue;
        contentStart++;
        end = contentEnd + 1;
      } else {
        end = contentStart;
        while (end < limit && alphanumeric(input[end])) end++;
        if (end === contentStart) continue;
        contentEnd = end;
      }
      flush(i);
      nodes.push({ type: mark === '_' ? 'sub' : 'sup', children: parse(contentStart, contentEnd, depth + 1) });
      literalStart = end;
      i = end - 1;
    }
    flush(limit);
    return nodes;
  }
  return parse(0, input.length);
}

export function formatFlowFooter(activeNode, activeBeat, options = {}) {
  const isProofStep = activeNode?.kind === 'proof_step';
  const steps = [];
  const visit = (node) => {
    for (const child of node?.children ?? []) {
      if (child.kind === 'proof_step') steps.push(child);
      visit(child);
    }
  };
  visit(activeBeat);
  const step = steps.findIndex((node) => (node.indexId ?? node.id) === (activeNode?.indexId ?? activeNode?.id));
  const pending = options.sourceMapStatus === 'pending' && !(activeNode?.keys?.length);
  const statusText = pending ? 'Syncing positions…' : isProofStep
    ? `Synced with proof${step >= 0 ? ` · Step ${step + 1}/${steps.length}` : ''}`
    : activeNode ? 'Synced with scroll' : 'Follow the document';
  const [start, end] = span(activeNode);
  const lineText = start ? `L${start}${end !== start ? `–${end}` : ''}` : '';
  return { statusText, lineText, isProofStep };
}
