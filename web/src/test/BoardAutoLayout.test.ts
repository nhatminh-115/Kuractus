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
      { ...makeEdge('a-bridge', 'source-a', 'context-bridge'), data: { edgeKind: 'context' as const } },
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

  it('lays out sequential follow-up turns after a failed assistant turn along one progression without parallel branches', () => {
    const nodes = [
      makeNode('user-1', 0, 0, 120),
      makeNode('assistant-1-failed', 0, 0, 140),
      makeNode('user-2', 0, 0, 120),
      makeNode('assistant-2', 0, 0, 140),
    ];
    const edges: AuraFlowEdge[] = [
      { ...makeEdge('e1', 'user-1', 'assistant-1-failed'), data: { edgeKind: 'reply' } },
      { ...makeEdge('e2', 'assistant-1-failed', 'user-2'), data: { edgeKind: 'context' } },
      { ...makeEdge('e3', 'user-2', 'assistant-2'), data: { edgeKind: 'reply' } },
    ];

    const laidOut = layoutBoardNodes(nodes, edges);
    const byId = new Map(laidOut.map((node) => [node.id, node]));

    expect(byId.get('user-1')!.position.x).toBeLessThan(byId.get('assistant-1-failed')!.position.x);
    expect(byId.get('assistant-1-failed')!.position.x).toBeLessThan(byId.get('user-2')!.position.x);
    expect(byId.get('user-2')!.position.x).toBeLessThan(byId.get('assistant-2')!.position.x);
    expectNoOverlaps(laidOut);
  });

  it('reserves 396px width and expanded prompt height for unmeasured Stacked Turn Cards', () => {
    const turnA: AuraFlowNode = {
      id: 'turn-a',
      type: 'aura',
      position: { x: 0, y: 0 },
      data: {
        kind: 'turn',
        title: 'First turn',
        body: 'First response body',
        density: 'compact',
        layer: 'conversation',
        userPrompt: 'Long user prompt '.repeat(12),
        userExpanded: true,
      },
    };
    const turnB: AuraFlowNode = {
      id: 'turn-b',
      type: 'aura',
      position: { x: 0, y: 0 },
      data: {
        kind: 'turn',
        title: 'Second turn',
        body: 'Second response body',
        density: 'compact',
        layer: 'conversation',
        userPrompt: 'Sibling question',
        userExpanded: false,
      },
    };
    const turnC: AuraFlowNode = {
      id: 'turn-c',
      type: 'aura',
      position: { x: 0, y: 0 },
      data: {
        kind: 'turn',
        title: 'Child turn',
        body: 'Follow-up synthesis',
        density: 'compact',
        layer: 'conversation',
      },
    };
    const laidOut = layoutBoardNodes([turnA, turnB, turnC], [
      makeEdge('e-ab', 'turn-a', 'turn-c'),
      makeEdge('e-ba', 'turn-a', 'turn-b'),
    ]);
    const laidOutA = laidOut.find((n) => n.id === 'turn-a')!;
    const laidOutB = laidOut.find((n) => n.id === 'turn-b')!;
    expect(laidOutB.position.x - laidOutA.position.x).toBeGreaterThanOrEqual(396 + 176);
    expect(laidOutB.position.y).not.toBe(laidOut.find((n) => n.id === 'turn-c')!.position.y);
  });

  it('orders branched layers to eliminate avoidable X edge crossings even with tall cards', () => {
    // Reproduces branched graph where Turn 0 -> [Branch, Turn 1] and Branch -> Turn 2B, Turn 1 -> Turn 2A -> Turn 3
    // even when initial coordinates invert Turn 2A above Turn 2B.
    const nodes: AuraFlowNode[] = [
      makeNode('turn-0', 0, 200, 200),
      makeNode('branch-1', 400, 10, 110),
      makeNode('turn-1', 400, 300, 460),
      makeNode('turn-2a', 800, 10, 210),
      makeNode('turn-2b', 800, 420, 180),
      makeNode('turn-3', 1200, 200, 160),
    ];
    const edges: AuraFlowEdge[] = [
      makeEdge('e-0-b', 'turn-0', 'branch-1'),
      makeEdge('e-0-1', 'turn-0', 'turn-1'),
      makeEdge('e-b-2b', 'branch-1', 'turn-2b'),
      makeEdge('e-1-2a', 'turn-1', 'turn-2a'),
      makeEdge('e-2a-3', 'turn-2a', 'turn-3'),
    ];

    const laidOut = layoutBoardNodes(nodes, edges);
    const byId = new Map(laidOut.map((node) => [node.id, node]));

    // Branch->Turn 2B and Turn 1->Turn 2A must not invert vertically
    const branchAboveTurn1 = byId.get('branch-1')!.position.y < byId.get('turn-1')!.position.y;
    const turn2bAboveTurn2a = byId.get('turn-2b')!.position.y < byId.get('turn-2a')!.position.y;
    expect(branchAboveTurn1).toBe(turn2bAboveTurn2a);
    expectNoOverlaps(laidOut);
  });
});
