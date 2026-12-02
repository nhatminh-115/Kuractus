import { describe, expect, it } from 'vitest';
import type { AuraFlowEdge, AuraFlowNode } from '../types';
import { layoutBoardNodes } from '../components/board/autoLayout';

function makeNode(id: string, x: number, y: number, height = 132): AuraFlowNode {
  return {
    id,
    type: 'aura',
    position: { x, y },
    measured: { width: 296, height },
    data: {
      kind: 'answer',
      title: id,
      body: `Content for ${id}`,
      density: 'compact',
      layer: 'conversation',
    },
  };
}

function makeEdge(id: string, source: string, target: string): AuraFlowEdge {
  return { id, source, target, type: 'smoothstep', data: { edgeKind: 'reply' } };
}

function expectNoOverlaps(nodes: AuraFlowNode[]) {
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const a = nodes[i];
      const b = nodes[j];
      const aWidth = a.measured?.width ?? 296;
      const aHeight = a.measured?.height ?? 132;
      const bWidth = b.measured?.width ?? 296;
      const bHeight = b.measured?.height ?? 132;
      const separated = a.position.x + aWidth <= b.position.x
        || b.position.x + bWidth <= a.position.x
        || a.position.y + aHeight <= b.position.y
        || b.position.y + bHeight <= a.position.y;
      expect(separated, `Expected ${a.id} and ${b.id} not to overlap`).toBe(true);
    }
  }
}

describe('Board automatic graph layout', () => {
  it('places conversation descendants in successive columns and keeps sibling cards apart', () => {
    const nodes = [
      makeNode('root', 0, 0, 160),
      makeNode('branch-a', 0, 0, 220),
      makeNode('branch-b', 0, 0, 132),
      makeNode('answer-a', 0, 0, 260),
    ];
    const edges = [
      makeEdge('root-a', 'root', 'branch-a'),
      makeEdge('root-b', 'root', 'branch-b'),
      makeEdge('a-answer', 'branch-a', 'answer-a'),
    ];

    const laidOut = layoutBoardNodes(nodes, edges);
    const byId = new Map(laidOut.map((node) => [node.id, node]));

    expect(byId.get('root')!.position.x).toBeLessThan(byId.get('branch-a')!.position.x);
    expect(byId.get('branch-a')!.position.x).toBeLessThan(byId.get('answer-a')!.position.x);
    expect(byId.get('root')!.position.x).toBeLessThan(byId.get('branch-b')!.position.x);
    expectNoOverlaps(laidOut);
  });

  it('handles cycles and disconnected objects without overlapping cards', () => {
    const nodes = [
      makeNode('cycle-a', 0, 0, 220),
      makeNode('cycle-b', 0, 0, 140),
      makeNode('cycle-c', 0, 0, 180),
      makeNode('orphan-a', 0, 0, 250),
      makeNode('orphan-b', 0, 0, 120),
    ];
    const edges = [
      makeEdge('a-b', 'cycle-a', 'cycle-b'),
      makeEdge('b-c', 'cycle-b', 'cycle-c'),
      makeEdge('c-a', 'cycle-c', 'cycle-a'),
    ];

    const laidOut = layoutBoardNodes(nodes, edges);
    expect(new Set(laidOut.map((node) => node.id)).size).toBe(nodes.length);
    expectNoOverlaps(laidOut);
  });

  it('reserves the wider footprint of unmeasured bridge and note cards', () => {
    const bridge = {
      ...makeNode('bridge', 0, 0),
      measured: undefined,
      data: { ...makeNode('bridge-data', 0, 0).data, kind: 'bridge' as const },
    };
    const answer = { ...makeNode('answer', 0, 0), measured: undefined };
    const laidOut = layoutBoardNodes([bridge, answer], [makeEdge('bridge-answer', 'bridge', 'answer')]);
    const laidOutBridge = laidOut.find((node) => node.id === 'bridge')!;
    const laidOutAnswer = laidOut.find((node) => node.id === 'answer')!;

    expect(laidOutAnswer.position.x - laidOutBridge.position.x).toBeGreaterThanOrEqual(325 + 176);
    expectNoOverlaps(laidOut);
  });

  it('lays out context-flow and provenance edges in their directed order', () => {
    const nodes = [
      makeNode('source-a', 0, 0),
      makeNode('source-b', 0, 0),
      makeNode('context-bridge', 0, 0, 210),
      makeNode('study-session', 0, 0),
    ];
    const edges = [
      { ...makeEdge('a-bridge', 'source-a', 'context-bridge'), data: { edgeKind: 'context' as const, edgeFamily: 'context' as const } },
      { ...makeEdge('b-bridge', 'source-b', 'context-bridge'), data: { edgeKind: 'context' as const, edgeFamily: 'context' as const } },
      { ...makeEdge('bridge-study', 'context-bridge', 'study-session'), data: { edgeKind: 'semantic' as const, edgeFamily: 'provenance' as const } },
    ];

    const laidOut = layoutBoardNodes(nodes, edges);
    const byId = new Map(laidOut.map((node) => [node.id, node]));
    expect(byId.get('context-bridge')!.position.x).toBeGreaterThan(byId.get('source-a')!.position.x);
    expect(byId.get('context-bridge')!.position.x).toBeGreaterThan(byId.get('source-b')!.position.x);
    expect(byId.get('study-session')!.position.x).toBeGreaterThan(byId.get('context-bridge')!.position.x);
    expectNoOverlaps(laidOut);
  });

  it('keeps semantic cross-links from collapsing unrelated nodes into a hierarchy cycle', () => {
    const nodes = [makeNode('a', 0, 0), makeNode('b', 0, 0), makeNode('c', 0, 0), makeNode('d', 0, 0)];
    const edges = [
      { ...makeEdge('a-b', 'a', 'b'), data: { edgeKind: 'semantic' as const } },
      { ...makeEdge('b-c', 'b', 'c'), data: { edgeKind: 'semantic' as const } },
      { ...makeEdge('c-a', 'c', 'a'), data: { edgeKind: 'semantic' as const } },
    ];

    const laidOut = layoutBoardNodes(nodes, edges);
    expect(new Set(laidOut.map((node) => node.position.x)).size).toBeGreaterThan(1);
    expectNoOverlaps(laidOut);
  });

  it('uses measured dimensions, preserves node data, and produces deterministic positions', () => {
    const nodes = [makeNode('a', 500, 300, 310), makeNode('b', 100, 50, 180), makeNode('c', 900, 600, 240)];
    const edges = [makeEdge('a-b', 'a', 'b'), makeEdge('b-c', 'b', 'c')];

    const first = layoutBoardNodes(nodes, edges);
    const second = layoutBoardNodes(nodes, edges);

    expect(first.map((node) => node.position)).toEqual(second.map((node) => node.position));
    expect(first.map((node) => node.id)).toEqual(nodes.map((node) => node.id));
    expect(first[0].data).toBe(nodes[0].data);
    expectNoOverlaps(first);
  });
});
