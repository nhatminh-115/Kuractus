import type { AuraFlowEdge, AuraFlowNode } from '../../types';

const HORIZONTAL_GAP = 176;
const VERTICAL_GAP = 52;
const COMPONENT_GAP = 280;

interface NodeSize {
  width: number;
  height: number;
}

interface ComponentLayout {
  ids: string[];
  positions: Map<string, { x: number; y: number }>;
  width: number;
  height: number;
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function compareNodes(a: AuraFlowNode, b: AuraFlowNode): number {
  return a.position.y - b.position.y
    || a.position.x - b.position.x
    || a.id.localeCompare(b.id);
}

function nodeSize(node: AuraFlowNode): NodeSize {
  const density = node.data.density;
  const kind = node.data.kind;
  const bodyLength = typeof node.data.body === 'string' ? node.data.body.length : 0;
  const maxLines = density === 'full' ? 32 : density === 'compact' ? 3 : 1;
  const estimatedLines = Math.min(maxLines, Math.max(1, Math.ceil(bodyLength / 38)));
  const fallbackWidth = kind === 'turn' ? 396
    : kind === 'bridge' ? 325
      : kind === 'merge' ? 315
        : kind === 'note' ? 287
          : kind === 'paper' ? 280
            : kind === 'execution' ? 205 : 296;
  const promptHeight = kind === 'turn' && node.data.userPrompt
    ? (node.data.userExpanded
        ? Math.min(200, 72 + Math.ceil(node.data.userPrompt.length / 46) * 19)
        : 46)
    : 0;
  const codeHeight = kind === 'turn' && node.data.codeSnippet && density !== 'collapsed' ? 74 : 0;
  const tableCount = kind === 'turn' ? (node.data.tablePlaceholders?.length ?? 0) : 0;
  const tableHeight = tableCount > 0
    ? (density === 'full' ? Math.min(260, 48 + tableCount * 140) : tableCount * 46)
    : 0;
  const kindMinimumHeight = kind === 'turn'
    ? (density === 'full' ? 230 : density === 'collapsed' ? 128 : 172) + promptHeight + codeHeight + tableHeight
    : kind === 'bridge'
      ? density === 'full' ? 320 : density === 'compact' ? 220 : 100
      : kind === 'merge'
        ? density === 'full' ? 260 : density === 'compact' ? 180 : 96
        : kind === 'note'
          ? density === 'full' ? 220 : density === 'compact' ? 150 : 96
          : kind === 'paper'
            ? density === 'full' ? 210 : density === 'compact' ? 145 : 96
            : density === 'full' ? 190 : density === 'collapsed' ? 96 : 136;
  const measuredHeight = positive(node.measured?.height) ?? positive(node.height);
  const turnEstimatedHeight = Math.max(kindMinimumHeight, 84 + estimatedLines * 20 + promptHeight + codeHeight + tableHeight);

  return {
    width: positive(node.measured?.width) ?? positive(node.width) ?? fallbackWidth,
    height: kind === 'turn' && node.data.userExpanded
      ? Math.max(measuredHeight ?? 0, turnEstimatedHeight)
      : measuredHeight ?? Math.max(kindMinimumHeight, 58 + estimatedLines * 18 + promptHeight + codeHeight + tableHeight),
  };
}

function connectedComponents(
  ids: string[],
  neighbors: Map<string, Set<string>>,
  nodeById: Map<string, AuraFlowNode>,
): string[][] {
  const visited = new Set<string>();
  const components: string[][] = [];
  const orderedIds = [...ids].sort((a, b) => compareNodes(nodeById.get(a)!, nodeById.get(b)!));

  for (const start of orderedIds) {
    if (visited.has(start)) continue;
    const stack = [start];
    const component: string[] = [];
    visited.add(start);

    while (stack.length) {
      const current = stack.pop()!;
      component.push(current);
      const adjacent = [...(neighbors.get(current) ?? [])]
        .filter((id) => !visited.has(id))
        .sort((a, b) => compareNodes(nodeById.get(b)!, nodeById.get(a)!));
      for (const id of adjacent) {
        visited.add(id);
        stack.push(id);
      }
    }
    components.push(component);
  }

  return components;
}

function stronglyConnectedComponents(
  ids: string[],
  outgoing: Map<string, Set<string>>,
  nodeById: Map<string, AuraFlowNode>,
): string[][] {
  let nextIndex = 0;
  const indexById = new Map<string, number>();
  const lowLinkById = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const groups: string[][] = [];

  const visit = (id: string) => {
    indexById.set(id, nextIndex);
    lowLinkById.set(id, nextIndex);
    nextIndex += 1;
    stack.push(id);
    onStack.add(id);

    for (const target of outgoing.get(id) ?? []) {
      if (!indexById.has(target)) {
        visit(target);
        lowLinkById.set(id, Math.min(lowLinkById.get(id)!, lowLinkById.get(target)!));
      } else if (onStack.has(target)) {
        lowLinkById.set(id, Math.min(lowLinkById.get(id)!, indexById.get(target)!));
      }
    }

    if (lowLinkById.get(id) !== indexById.get(id)) return;
    const group: string[] = [];
    let member = '';
    do {
      member = stack.pop()!;
      onStack.delete(member);
      group.push(member);
    } while (member !== id);
    groups.push(group);
  };

  for (const id of [...ids].sort((a, b) => compareNodes(nodeById.get(a)!, nodeById.get(b)!))) {
    if (!indexById.has(id)) visit(id);
  }
  return groups;
}

function barycenter(
  id: string,
  neighbors: Map<string, Set<string>>,
  layerById: Map<string, number>,
  layer: number,
  orderById: Map<string, number>,
  direction: 'incoming' | 'outgoing',
): number | null {
  const adjacent = [...(neighbors.get(id) ?? [])].filter((neighbor) => {
    const neighborLayer = layerById.get(neighbor) ?? layer;
    return direction === 'incoming' ? neighborLayer < layer : neighborLayer > layer;
  });
  const positions = adjacent
    .map((neighbor) => orderById.get(neighbor))
    .filter((position): position is number => typeof position === 'number');
  if (!positions.length) return null;
  return positions.reduce((sum, position) => sum + position, 0) / positions.length;
}

function layoutComponent(
  ids: string[],
  outgoing: Map<string, Set<string>>,
  incoming: Map<string, Set<string>>,
  nodeById: Map<string, AuraFlowNode>,
  sizes: Map<string, NodeSize>,
): ComponentLayout {
  const groups = stronglyConnectedComponents(ids, outgoing, nodeById);
  const groupByNode = new Map<string, number>();
  groups.forEach((group, groupIndex) => group.forEach((id) => groupByNode.set(id, groupIndex)));

  const groupOutgoing = new Map<number, Set<number>>();
  const groupIndegree = new Map<number, number>();
  groups.forEach((_, index) => {
    groupOutgoing.set(index, new Set());
    groupIndegree.set(index, 0);
  });

  for (const id of ids) {
    const sourceGroup = groupByNode.get(id)!;
    for (const target of outgoing.get(id) ?? []) {
      const targetGroup = groupByNode.get(target)!;
      if (sourceGroup === targetGroup || groupOutgoing.get(sourceGroup)!.has(targetGroup)) continue;
      groupOutgoing.get(sourceGroup)!.add(targetGroup);
      groupIndegree.set(targetGroup, groupIndegree.get(targetGroup)! + 1);
    }
  }

  const groupSort = (a: number, b: number) => {
    const aNode = groups[a].map((id) => nodeById.get(id)!).sort(compareNodes)[0];
    const bNode = groups[b].map((id) => nodeById.get(id)!).sort(compareNodes)[0];
    return compareNodes(aNode, bNode);
  };
  const ready = groups.map((_, index) => index).filter((index) => groupIndegree.get(index) === 0).sort(groupSort);
  const groupLayer = new Map<number, number>(groups.map((_, index) => [index, 0]));

  while (ready.length) {
    const current = ready.shift()!;
    for (const target of [...groupOutgoing.get(current)!].sort(groupSort)) {
      groupLayer.set(target, Math.max(groupLayer.get(target) ?? 0, (groupLayer.get(current) ?? 0) + 1));
      groupIndegree.set(target, groupIndegree.get(target)! - 1);
      if (groupIndegree.get(target) === 0) {
        ready.push(target);
        ready.sort(groupSort);
      }
    }
  }

  const layerById = new Map<string, number>();
  for (const id of ids) layerById.set(id, groupLayer.get(groupByNode.get(id)!) ?? 0);
  const maxLayer = Math.max(0, ...layerById.values());
  if (maxLayer === 0 && ids.length > 1) {
    const orderedIds = [...ids].sort((a, b) => compareNodes(nodeById.get(a)!, nodeById.get(b)!));
    const columnCount = Math.ceil(Math.sqrt(orderedIds.length));
    const columns = Array.from({ length: columnCount }, () => [] as string[]);
    orderedIds.forEach((id, index) => columns[index % columnCount].push(id));
    const widths = columns.map((column) => Math.max(...column.map((id) => sizes.get(id)!.width)));
    const heights = columns.map((column) => column.reduce((sum, id) => sum + sizes.get(id)!.height, 0) + Math.max(0, column.length - 1) * VERTICAL_GAP);
    const boardHeight = Math.max(...heights);
    const positions = new Map<string, { x: number; y: number }>();
    let boardWidth = 0;

    columns.forEach((column, columnIndex) => {
      let y = (boardHeight - heights[columnIndex]) / 2;
      for (const id of column) {
        positions.set(id, { x: Math.round(boardWidth), y: Math.round(y) });
        y += sizes.get(id)!.height + VERTICAL_GAP;
      }
      boardWidth += widths[columnIndex] + HORIZONTAL_GAP;
    });

    return { ids, positions, width: boardWidth - HORIZONTAL_GAP, height: boardHeight };
  }

  const layers = new Map<number, string[]>();
  for (let layer = 0; layer <= maxLayer; layer += 1) layers.set(layer, []);
  for (const id of ids) layers.get(layerById.get(id)!)!.push(id);
  for (const members of layers.values()) members.sort((a, b) => compareNodes(nodeById.get(a)!, nodeById.get(b)!));

  const refreshOrder = () => {
    const order = new Map<string, number>();
    for (let layer = 0; layer <= maxLayer; layer += 1) {
      const members = layers.get(layer)!;
      const denominator = Math.max(1, members.length);
      members.forEach((id, index) => order.set(id, (index + 0.5) / denominator));
    }
    return order;
  };

  const countCrossings = (
    layer: number,
    order: Map<string, number>,
    edgesMap: Map<string, Set<string>>,
    direction: 'incoming' | 'outgoing',
  ) => {
    const members = layers.get(layer)!;
    let crossings = 0;
    for (let i = 0; i < members.length; i += 1) {
      const leftId = members[i];
      const leftNeighbors = [...(edgesMap.get(leftId) ?? [])]
        .filter((neighbor) => (direction === 'incoming'
          ? (layerById.get(neighbor) ?? layer) < layer
          : (layerById.get(neighbor) ?? layer) > layer))
        .map((neighbor) => order.get(neighbor) ?? 0);
      if (!leftNeighbors.length) continue;
      for (let j = i + 1; j < members.length; j += 1) {
        const rightId = members[j];
        const rightNeighbors = [...(edgesMap.get(rightId) ?? [])]
          .filter((neighbor) => (direction === 'incoming'
            ? (layerById.get(neighbor) ?? layer) < layer
            : (layerById.get(neighbor) ?? layer) > layer))
          .map((neighbor) => order.get(neighbor) ?? 0);
        for (const aPos of leftNeighbors) {
          for (const bPos of rightNeighbors) {
            if (aPos > bPos) crossings += 1;
          }
        }
      }
    }
    return crossings;
  };

  const swapAdjacentCrossings = (layer: number, direction: 'incoming' | 'outgoing') => {
    const members = layers.get(layer)!;
    if (members.length < 2) return;
    const edgesMap = direction === 'incoming' ? incoming : outgoing;
    const order = refreshOrder();
    let improved = true;
    while (improved) {
      improved = false;
      for (let i = 0; i < members.length - 1; i += 1) {
        const before = countCrossings(layer, order, edgesMap, direction);
        [members[i], members[i + 1]] = [members[i + 1], members[i]];
        const after = countCrossings(layer, order, edgesMap, direction);
        if (after < before) {
          improved = true;
        } else {
          [members[i], members[i + 1]] = [members[i + 1], members[i]];
        }
      }
    }
  };

  for (let sweep = 0; sweep < 4; sweep += 1) {
    for (let layer = 1; layer <= maxLayer; layer += 1) {
      const order = refreshOrder();
      const previous = new Map(layers.get(layer)!.map((id, index) => [id, index]));
      layers.get(layer)!.sort((a, b) => {
        const aCenter = barycenter(a, incoming, layerById, layer, order, 'incoming');
        const bCenter = barycenter(b, incoming, layerById, layer, order, 'incoming');
        if (aCenter === null && bCenter !== null) return 1;
        if (aCenter !== null && bCenter === null) return -1;
        return (aCenter ?? 0) - (bCenter ?? 0) || previous.get(a)! - previous.get(b)!;
      });
      swapAdjacentCrossings(layer, 'incoming');
    }
    for (let layer = maxLayer - 1; layer >= 0; layer -= 1) {
      const order = refreshOrder();
      const previous = new Map(layers.get(layer)!.map((id, index) => [id, index]));
      layers.get(layer)!.sort((a, b) => {
        const aCenter = barycenter(a, outgoing, layerById, layer, order, 'outgoing');
        const bCenter = barycenter(b, outgoing, layerById, layer, order, 'outgoing');
        if (aCenter === null && bCenter !== null) return 1;
        if (aCenter !== null && bCenter === null) return -1;
        return (aCenter ?? 0) - (bCenter ?? 0) || previous.get(a)! - previous.get(b)!;
      });
      swapAdjacentCrossings(layer, 'outgoing');
    }
  }

  const columnWidths = new Map<number, number>();
  const columnHeights = new Map<number, number>();
  for (let layer = 0; layer <= maxLayer; layer += 1) {
    const members = layers.get(layer)!;
    columnWidths.set(layer, Math.max(...members.map((id) => sizes.get(id)!.width)));
    columnHeights.set(layer, members.reduce((sum, id) => sum + sizes.get(id)!.height, 0) + Math.max(0, members.length - 1) * VERTICAL_GAP);
  }

  const maxColHeight = Math.max(0, ...columnHeights.values());
  const columnX = new Map<number, number>();
  let boardWidth = 0;
  for (let layer = 0; layer <= maxLayer; layer += 1) {
    columnX.set(layer, boardWidth);
    boardWidth += columnWidths.get(layer)!;
    if (layer < maxLayer) boardWidth += HORIZONTAL_GAP;
  }

  const positions = new Map<string, { x: number; y: number }>();
  for (let layer = 0; layer <= maxLayer; layer += 1) {
    const members = layers.get(layer)!;
    const x = Math.round(columnX.get(layer)!);
    if (layer === 0) {
      const colHeight = columnHeights.get(layer)!;
      let y = (maxColHeight - colHeight) / 2;
      for (const id of members) {
        positions.set(id, { x, y: Math.round(y) });
        y += sizes.get(id)!.height + VERTICAL_GAP;
      }
      continue;
    }

    let cursorY = -Infinity;
    for (let i = 0; i < members.length; i += 1) {
      const id = members[i];
      const selfSize = sizes.get(id)!;
      const parents = [...(incoming.get(id) ?? [])].filter((parent) => (layerById.get(parent) ?? layer) < layer && positions.has(parent));
      let desiredTop: number;
      if (parents.length > 0) {
        const parentCenter = parents.reduce((sum, parent) => {
          const pos = positions.get(parent)!;
          return sum + pos.y + sizes.get(parent)!.height / 2;
        }, 0) / parents.length;
        // Center siblings that share the exact same single parent symmetrically around that parent
        if (parents.length === 1) {
          const singleParent = parents[0];
          const sameParentSiblings: number[] = [];
          for (let j = 0; j < members.length; j += 1) {
            const sibParents = [...(incoming.get(members[j]) ?? [])].filter((p) => (layerById.get(p) ?? layer) < layer);
            if (sibParents.length === 1 && sibParents[0] === singleParent) sameParentSiblings.push(j);
          }
          if (sameParentSiblings.length > 1) {
            const groupHeight = sameParentSiblings.reduce((sum, idx) => sum + sizes.get(members[idx])!.height, 0)
              + (sameParentSiblings.length - 1) * VERTICAL_GAP;
            const firstIdx = sameParentSiblings[0];
            if (i === firstIdx) {
              desiredTop = parentCenter - groupHeight / 2;
            } else {
              desiredTop = positions.get(members[i - 1])!.y + sizes.get(members[i - 1])!.height + VERTICAL_GAP;
            }
          } else {
            desiredTop = parentCenter - selfSize.height / 2;
          }
        } else {
          desiredTop = parentCenter - selfSize.height / 2;
        }
      } else {
        const fallbackMid = maxColHeight / 2;
        desiredTop = fallbackMid - selfSize.height / 2;
      }
      const placedY = Math.round(Math.max(desiredTop, cursorY));
      positions.set(id, { x, y: placedY });
      cursorY = placedY + selfSize.height + VERTICAL_GAP;
    }
  }

  // Backward alignment pass: recenter parent nodes toward their children within non-overlapping bounds
  for (let layer = maxLayer - 1; layer >= 0; layer -= 1) {
    const members = layers.get(layer)!;
    for (let i = 0; i < members.length; i += 1) {
      const id = members[i];
      const selfSize = sizes.get(id)!;
      const children = [...(outgoing.get(id) ?? [])].filter((child) => (layerById.get(child) ?? layer) > layer && positions.has(child));
      if (!children.length) continue;
      const childrenMid = children.reduce((sum, child) => sum + positions.get(child)!.y + sizes.get(child)!.height / 2, 0) / children.length;
      const targetTop = Math.round(childrenMid - selfSize.height / 2);
      const minAllowed = i > 0
        ? positions.get(members[i - 1])!.y + sizes.get(members[i - 1])!.height + VERTICAL_GAP
        : -Infinity;
      const maxAllowed = i < members.length - 1
        ? positions.get(members[i + 1])!.y - VERTICAL_GAP - selfSize.height
        : Infinity;
      const clampedTop = Math.max(minAllowed, Math.min(maxAllowed, targetTop));
      positions.set(id, { x: positions.get(id)!.x, y: clampedTop });
    }
  }

  const allTops = [...positions.values()].map((pos) => pos.y);
  const minY = allTops.length ? Math.min(...allTops) : 0;
  let maxBottom = 0;
  for (const [id, pos] of positions) {
    const normalizedY = Math.round(pos.y - minY);
    positions.set(id, { x: pos.x, y: normalizedY });
    maxBottom = Math.max(maxBottom, normalizedY + sizes.get(id)!.height);
  }

  return { ids, positions, width: boardWidth, height: maxBottom };
}

export function layoutBoardNodes(nodes: AuraFlowNode[], edges: AuraFlowEdge[]): AuraFlowNode[] {
  if (nodes.length < 2) return nodes;

  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const outgoing = new Map<string, Set<string>>(nodes.map((node) => [node.id, new Set<string>()]));
  const incoming = new Map<string, Set<string>>(nodes.map((node) => [node.id, new Set<string>()]));
  const neighbors = new Map<string, Set<string>>(nodes.map((node) => [node.id, new Set<string>()]));

  for (const edge of edges) {
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target) || edge.source === edge.target) continue;
    neighbors.get(edge.source)!.add(edge.target);
    neighbors.get(edge.target)!.add(edge.source);
    const directionalFlow = edge.data?.edgeKind === 'reply'
      || edge.data?.edgeKind === 'context'
      || edge.data?.edgeFamily === 'context'
      || edge.data?.edgeFamily === 'provenance'
      || edge.data?.edgeKind == null;
    if (directionalFlow) {
      outgoing.get(edge.source)!.add(edge.target);
      incoming.get(edge.target)!.add(edge.source);
    }
  }

  const sizes = new Map(nodes.map((node) => [node.id, nodeSize(node)]));
  const components = connectedComponents(nodes.map((node) => node.id), neighbors, nodeById)
    .map((ids) => layoutComponent(ids, outgoing, incoming, nodeById, sizes))
    .sort((a, b) => {
      const aNode = a.ids.map((id) => nodeById.get(id)!).sort(compareNodes)[0];
      const bNode = b.ids.map((id) => nodeById.get(id)!).sort(compareNodes)[0];
      return compareNodes(aNode, bNode);
    });

  const totalArea = components.reduce((sum, component) => sum + component.width * component.height, 0);
  const rowWidthLimit = Math.max(1800, Math.sqrt(totalArea) * 1.7);
  const positions = new Map<string, { x: number; y: number }>();
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;

  for (const component of components) {
    if (cursorX > 0 && cursorX + component.width > rowWidthLimit) {
      cursorX = 0;
      cursorY += rowHeight + COMPONENT_GAP;
      rowHeight = 0;
    }
    for (const [id, position] of component.positions) {
      positions.set(id, {
        x: Math.round(cursorX + position.x),
        y: Math.round(cursorY + position.y),
      });
    }
    cursorX += component.width + COMPONENT_GAP;
    rowHeight = Math.max(rowHeight, component.height);
  }

  return nodes.map((node) => ({
    ...node,
    position: positions.get(node.id) ?? node.position,
  }));
}
