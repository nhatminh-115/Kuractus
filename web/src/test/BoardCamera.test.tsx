import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import type { AuraFlowNode } from '../types';
import { BoardCanvas } from '../components/board/BoardCanvas';

const { setCenterMock, fitViewMock, setViewportMock } = vi.hoisted(() => ({
  setCenterMock: vi.fn(),
  fitViewMock: vi.fn(),
  setViewportMock: vi.fn(),
}));

vi.mock('@xyflow/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xyflow/react')>();
  const React = await import('react');
  return {
    ...actual,
    ReactFlow: (props: { onInit?: (instance: unknown) => void }) => {
      const initialized = React.useRef(false);
      React.useEffect(() => {
        if (initialized.current) return;
        initialized.current = true;
        props.onInit?.({
          setCenter: setCenterMock,
          fitView: fitViewMock,
          setViewport: setViewportMock,
        });
      }, [props.onInit]);
      return React.createElement('div', { 'data-testid': 'react-flow-mock' });
    },
  };
});

const resizeObserverDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');

beforeEach(() => {
  setCenterMock.mockClear();
  fitViewMock.mockClear();
  setViewportMock.mockClear();
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    writable: true,
    value: class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.callback([{ target, contentRect: new DOMRect(0, 0, 1200, 800) } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    },
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1200, 800));
});

afterEach(() => {
  vi.restoreAllMocks();
  if (resizeObserverDescriptor) {
    Object.defineProperty(globalThis, 'ResizeObserver', resizeObserverDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, 'ResizeObserver');
  }
});

function makeNode(body: string): AuraFlowNode {
  return {
    id: 'focus-node',
    type: 'aura',
    position: { x: 240, y: 180 },
    data: {
      kind: 'answer',
      title: 'Focused answer',
      body,
      density: 'compact',
      layer: 'conversation',
    },
  };
}

describe('Board camera focus requests', () => {
  it('does not steal the viewport after node updates, but honors a new explicit focus request', async () => {
    const renderBoard = (body: string, focusRequestId = 1) => (
      <ReactFlowProvider>
        <BoardCanvas
          boardKey="camera-focus-regression"
          seedNodes={[makeNode(body)]}
          seedEdges={[]}
          focusNodeId="focus-node"
          focusRequestId={focusRequestId}
        />
      </ReactFlowProvider>
    );

    const view = render(renderBoard('Initial node content'));
    await waitFor(() => expect(setCenterMock).toHaveBeenCalledTimes(1));

    view.rerender(renderBoard('Node content updated while the user is panning'));
    await waitFor(() => expect(setCenterMock).toHaveBeenCalledTimes(1));

    view.rerender(renderBoard('Node content updated while the user is panning', 2));
    await waitFor(() => expect(setCenterMock).toHaveBeenCalledTimes(2));
  });
});
