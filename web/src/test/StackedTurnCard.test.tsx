import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BoardCanvas } from '../components/board/BoardCanvas';
import { mapWorkspaceGraphToBoard, pairSeedBoardGraph } from '../components/board/turnCards';
import { api } from '../services/api';
import type { AuraFlowEdge, AuraFlowNode, WorkspaceGraph } from '../types';

function makePairedWorkspaceGraph(): WorkspaceGraph {
  return {
    project_name: 'Kuractus Project',
    objects: [
      {
        id: 'user-1',
        project_name: 'Kuractus Project',
        session_id: 'session-1',
        source_message_id: 'msg-u1',
        object_type: 'conversation_turn',
        created_by: 'user',
        title: 'Analyze lease recovery race conditions',
        content: 'Analyze lease recovery race conditions in run_recovery.py.',
        metadata_json: { role: 'user' },
        revision: 1,
        created_at: '2026-11-01T10:00:00Z',
        updated_at: '2026-11-01T10:00:00Z',
      },
      {
        id: 'turn-1',
        project_name: 'Kuractus Project',
        session_id: 'session-1',
        source_message_id: 'msg-a1',
        object_type: 'conversation_turn',
        created_by: 'assistant',
        title: 'Lease lock analysis',
        content: 'acquire_resume_lock uses conditional update.\n\n```sql\nUPDATE run_locks SET owner = $1 WHERE expires_at < now();\n```',
        metadata_json: {
          role: 'assistant',
          ckpt: 'ckpt#28',
          routing_provenance: { model: 'deepseek-chat' },
          rich_content: {
            sources: [{ title: 'Postgres Docs', domain: 'postgresql.org', url: 'https://postgresql.org/docs' }],
            artifacts: [],
          },
        },
        revision: 2,
        created_at: '2026-11-01T10:00:05Z',
        updated_at: '2026-11-01T10:00:05Z',
      },
      {
        id: 'user-pending',
        project_name: 'Kuractus Project',
        session_id: 'session-1',
        source_message_id: 'msg-u2',
        object_type: 'conversation_turn',
        created_by: 'user',
        title: 'Run integration tests',
        content: 'Run test_run_recovery.py in sandbox.',
        metadata_json: { role: 'user' },
        revision: 1,
        created_at: '2026-11-01T10:01:00Z',
        updated_at: '2026-11-01T10:01:00Z',
      },
      {
        id: 'branch-1',
        project_name: 'Kuractus Project',
        session_id: 'session-branch',
        source_message_id: null,
        object_type: 'conversation_branch',
        created_by: 'user',
        title: 'Fork branch',
        content: '',
        metadata_json: {},
        revision: 1,
        created_at: '2026-11-01T10:02:00Z',
        updated_at: '2026-11-01T10:02:00Z',
      },
      {
        id: 'note-1',
        project_name: 'Kuractus Project',
        session_id: null,
        source_message_id: null,
        object_type: 'manual_note',
        created_by: 'user',
        title: 'Manual follow-up note',
        content: 'Verify lease TTL edge case.',
        metadata_json: {},
        revision: 1,
        created_at: '2026-11-01T10:03:00Z',
        updated_at: '2026-11-01T10:03:00Z',
      },
    ],
    edges: [
      {
        id: 'e-reply-1',
        project_name: 'Kuractus Project',
        source_object_id: 'user-1',
        target_object_id: 'turn-1',
        relation_type: 'reply',
        edge_family: 'context',
        created_by: 'system',
        metadata_json: {},
        created_at: '2026-11-01T10:00:05Z',
      },
      {
        id: 'e-continues',
        project_name: 'Kuractus Project',
        source_object_id: 'turn-1',
        target_object_id: 'user-pending',
        relation_type: 'continues',
        edge_family: 'context',
        created_by: 'system',
        metadata_json: {},
        created_at: '2026-11-01T10:01:00Z',
      },
      {
        id: 'e-branch',
        project_name: 'Kuractus Project',
        source_object_id: 'turn-1',
        target_object_id: 'branch-1',
        relation_type: 'branches_to',
        edge_family: 'context',
        created_by: 'user',
        metadata_json: {},
        created_at: '2026-11-01T10:02:00Z',
      },
    ],
    execution_traces: [
      {
        run_id: 'run-1',
        session_id: 'session-1',
        user_object_id: 'user-1',
        response_object_id: 'turn-1',
        events: [
          { id: 'ev-1', event_type: 'model_selected', created_at: '2026-11-01T10:00:01Z', agent_role: 'root', provider: 'deepseek', model: 'deepseek-chat' },
          { id: 'ev-2', event_type: 'tool_executed', created_at: '2026-11-01T10:00:02Z', tool_name: 'read_file', success: true },
          { id: 'ev-3', event_type: 'run_completed', created_at: '2026-11-01T10:00:04Z' },
        ],
      },
      {
        run_id: 'run-2',
        session_id: 'session-1',
        user_object_id: 'user-pending',
        events: [
          { id: 'ev-4', event_type: 'model_selected', created_at: '2026-11-01T10:01:01Z', agent_role: 'root', provider: 'deepseek', model: 'deepseek-chat' },
          { id: 'ev-5', event_type: 'approval_requested', created_at: '2026-11-01T10:01:02Z', tool_name: 'run_command', risk_level: 'high' },
        ],
      },
    ],
    layout: {
      project_name: 'Kuractus Project',
      layout: {
        positions: {
          'turn-1': { x: 80, y: 120 },
          'user-pending': { x: 560, y: 120 },
          'branch-1': { x: 560, y: 420 },
          'note-1': { x: 80, y: 420 },
        },
        densities: { 'turn-1': 'compact', 'user-pending': 'compact', 'branch-1': 'compact', 'note-1': 'compact' },
      },
      revision: 4,
    },
  };
}

describe('Stacked Turn Card Board adapter & interactions', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('pairs (user, assistant) into Stacked Turn Cards, preserves standalone objects, and remaps edges', () => {
    const graph = makePairedWorkspaceGraph();
    const mapped = mapWorkspaceGraphToBoard(graph);

    expect(mapped.nodes.map((n) => n.id)).toEqual(['turn-1', 'user-pending', 'branch-1', 'note-1']);

    const pairedCard = mapped.nodes.find((n) => n.id === 'turn-1')!;
    expect(pairedCard.data.kind).toBe('turn');
    expect(pairedCard.data.userPrompt).toBe('Analyze lease recovery race conditions in run_recovery.py.');
    expect(pairedCard.data.userObjectId).toBe('user-1');
    expect(pairedCard.data.checkpointLabel).toBe('ckpt#28');
    expect(pairedCard.data.codeSnippet).toContain('UPDATE run_locks');
    expect(pairedCard.data.turnSources?.[0]?.label).toBe('postgresql.org');
    expect(pairedCard.data.executionStepsCount).toBe(3);
    expect(pairedCard.data.runStatus).toBe('completed');

    const approvalCard = mapped.nodes.find((n) => n.id === 'user-pending')!;
    expect(approvalCard.data.kind).toBe('turn');
    expect(approvalCard.data.runStatus).toBe('waiting_approval');
    expect(approvalCard.data.runStatusDetail).toBe('Waiting for approval');

    // Internal user->assistant reply edge dropped; sequential turn edge & branch edge preserved
    expect(mapped.edges.map((e) => `${e.source}->${e.target}`)).toEqual([
      'turn-1->user-pending',
      'turn-1->branch-1',
    ]);
    // Execution trace edges connect to the merged Stacked Turn Card IDs instead of missing user-1
    expect(mapped.executionEdges.some((e) => e.source === 'turn-1')).toBe(true);
    expect(mapped.executionEdges.some((e) => e.source === 'user-pending')).toBe(true);
  });

  it('pairs seed user/answer nodes without losing non-turn knowledge nodes', () => {
    const seedNodes: AuraFlowNode[] = [
      { id: 'u1', position: { x: 40, y: 100 }, data: { kind: 'user', title: 'Prompt', body: 'Question text', density: 'compact', layer: 'conversation' } },
      { id: 'a1', position: { x: 350, y: 100 }, data: { kind: 'answer', title: 'Answer', body: 'Reply prose', density: 'compact', layer: 'conversation' } },
      { id: 'n1', position: { x: 700, y: 100 }, data: { kind: 'note', title: 'Note', body: 'Note text', density: 'compact', layer: 'knowledge' } },
    ];
    const seedEdges: AuraFlowEdge[] = [
      { id: 'e1', source: 'u1', target: 'a1', data: { edgeKind: 'reply' } },
      { id: 'e2', source: 'a1', target: 'n1', data: { edgeKind: 'semantic' } },
    ];
    const paired = pairSeedBoardGraph(seedNodes, seedEdges);
    expect(paired.nodes.map((n) => n.id)).toEqual(['a1', 'n1']);
    expect(paired.nodes[0].data.kind).toBe('turn');
    expect(paired.nodes[0].data.userPrompt).toBe('Question text');
    expect(paired.edges.map((e) => `${e.source}->${e.target}`)).toEqual(['a1->n1']);
  });

  it('toggles individual and all user prompt trays, triggers step inspector, chat open, and branch actions', async () => {
    const graph = makePairedWorkspaceGraph();
    vi.spyOn(api, 'fetchWorkspaceGraphPage').mockResolvedValue(graph);
    vi.spyOn(api, 'attachWorkspaceSession').mockResolvedValue({ session_id: 'session-1', project_name: 'Kuractus Project' });
    const branchSpy = vi.spyOn(api, 'branchConversation').mockResolvedValue({
      id: 'branch-new', title: 'Branch', project_name: 'Kuractus Project',
      created_at: '2026-11-01T10:05:00Z', updated_at: '2026-11-01T10:05:00Z',
    });
    const onOpenExecutionSteps = vi.fn();
    const onOpenTurnInChat = vi.fn();

    const { container } = render(
      <ReactFlowProvider>
        <BoardCanvas
          boardKey="stacked-turn-ui"
          seedNodes={[]}
          seedEdges={[]}
          workspaceProjectName="Kuractus Project"
          workspaceSessionIds={['session-1']}
          onOpenExecutionSteps={onOpenExecutionSteps}
          onOpenTurnInChat={onOpenTurnInChat}
        />
      </ReactFlowProvider>,
    );

    expect(await screen.findByText('Lease lock analysis')).toBeInTheDocument();
    expect(screen.getByText('Waiting for approval')).toBeInTheDocument();
    expect(container.querySelector('[data-id="user-1"]')).toBeNull();
    expect(container.querySelector('[data-id="turn-1"]')).toBeInTheDocument();

    // Accordion toggle on a single Stacked Turn Card
    const tray1 = container.querySelector('[data-testid="user-tray-turn-1"] button.user-tray__trigger')!;
    expect(tray1).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(tray1);
    await waitFor(() => expect(tray1).toHaveAttribute('aria-expanded', 'true'));
    expect(container.querySelector('[data-testid="user-tray-turn-1"] .user-expand-grid')).toHaveClass('open');

    // Global toolbar button Expand prompts -> expands all remaining trays
    fireEvent.click(screen.getByRole('button', { name: 'Expand prompts' }));
    await waitFor(() => {
      expect(container.querySelector('[data-testid="user-tray-user-pending"] .user-expand-grid')).toHaveClass('open');
    });
    expect(screen.getByRole('button', { name: 'Collapse prompts' })).toBeInTheDocument();

    // Global toolbar button Collapse prompts -> collapses all trays
    fireEvent.click(screen.getByRole('button', { name: 'Collapse prompts' }));
    await waitFor(() => {
      expect(container.querySelector('[data-testid="user-tray-turn-1"] .user-expand-grid')).not.toHaveClass('open');
    });

    // Footer actions: Kuractus · N steps >, Open in Chat, and Branch from here
    const turnButtons = [...container.querySelectorAll('[data-id="turn-1"] button')];
    const stepsBtn = turnButtons.find((button) => /Kuractus · 3 steps/i.test(button.textContent ?? ''))!;
    expect(stepsBtn).toBeDefined();
    fireEvent.click(stepsBtn);
    expect(onOpenExecutionSteps).toHaveBeenCalledWith(expect.objectContaining({ id: 'turn-1' }));

    const openChatBtn = turnButtons.find((button) => /Open in Chat/i.test(button.textContent ?? ''))!;
    expect(openChatBtn).toBeDefined();
    fireEvent.click(openChatBtn);
    expect(onOpenTurnInChat).toHaveBeenCalledWith(expect.objectContaining({ id: 'turn-1' }));

    const branchBtn = turnButtons.find((button) => /Branch from here/i.test(button.textContent ?? ''))!;
    expect(branchBtn).toBeDefined();
    fireEvent.click(branchBtn);
    await waitFor(() => expect(branchSpy).toHaveBeenCalledWith('session-1', 'msg-a1'));
  });

  it('renders Markdown cleanly and shows named Table placeholders in compact mode until expanded to Full', async () => {
    const baseGraph = makePairedWorkspaceGraph();
    const tableGraph: WorkspaceGraph = {
      ...baseGraph,
      objects: [
        baseGraph.objects[0],
        {
          ...baseGraph.objects[1],
          title: 'Markdown rendering guide',
          content: [
            'Here is the **complete** formatting comparison:',
            '',
            '| Feature | Syntax | Output |',
            '| --- | --- | --- |',
            '| Bold | `**text**` | Bold text |',
            '| Heading | `### Title` | Section title |',
            '| Code | `` `x` `` | Inline code |',
          ].join('\n'),
        },
      ],
      edges: [baseGraph.edges[0]!],
      execution_traces: baseGraph.execution_traces ? [baseGraph.execution_traces[0]!] : [],
    };
    vi.spyOn(api, 'fetchWorkspaceGraphPage').mockResolvedValue(tableGraph);
    vi.spyOn(api, 'attachWorkspaceSession').mockResolvedValue({ session_id: 'session-1', project_name: 'Kuractus Project' });

    const { container } = render(
      <ReactFlowProvider>
        <BoardCanvas
          boardKey="stacked-turn-table"
          seedNodes={[]}
          seedEdges={[]}
          workspaceProjectName="Kuractus Project"
          workspaceSessionIds={['session-1']}
        />
      </ReactFlowProvider>,
    );

    await waitFor(() => expect(container.querySelector('[data-id="turn-1"] button.turn-table-placeholder')).toBeInTheDocument());
    const placeholder = container.querySelector<HTMLButtonElement>('[data-id="turn-1"] button.turn-table-placeholder')!;
    expect(placeholder).toHaveTextContent('Feature · Syntax · Output');
    expect(placeholder).toHaveTextContent('3 rows');
    expect(container.querySelector('[data-id="turn-1"] table')).not.toBeInTheDocument();
    expect(container.querySelector('[data-id="turn-1"]')?.textContent).not.toContain('| --- |');

    fireEvent.click(placeholder);
    await waitFor(() => expect(container.querySelector('[data-id="turn-1"] table')).toBeInTheDocument());
  });

  it('replaces ASCII dashed-rule, short-dash GFM, and inline pipe tables with Table placeholders instead of dashes', async () => {
    const baseGraph = makePairedWorkspaceGraph();
    const mixedTableGraph: WorkspaceGraph = {
      ...baseGraph,
      objects: [
        baseGraph.objects[0],
        {
          ...baseGraph.objects[1],
          title: 'ASCII and compact tables',
          content: [
            'Summary overview:',
            '',
            '------------------',
            '',
            'Feature | Output',
            '------------------',
            'Bold | **x**',
            'Code | `y`',
            '',
            '| Short | Col |',
            '| - | - |',
            '| 1 | ok |',
            '',
            '| Inline | Header | |---|---| | row1 | val1 |',
          ].join('\n'),
        },
      ],
      edges: [baseGraph.edges[0]!],
      execution_traces: [],
    };
    vi.spyOn(api, 'fetchWorkspaceGraphPage').mockResolvedValue(mixedTableGraph);
    vi.spyOn(api, 'attachWorkspaceSession').mockResolvedValue({ session_id: 'session-1', project_name: 'Kuractus Project' });

    const { container } = render(
      <ReactFlowProvider>
        <BoardCanvas
          boardKey="stacked-turn-dashed-tables"
          seedNodes={[]}
          seedEdges={[]}
          workspaceProjectName="Kuractus Project"
          workspaceSessionIds={['session-1']}
        />
      </ReactFlowProvider>,
    );

    await waitFor(() => {
      const placeholders = container.querySelectorAll('[data-id="turn-1"] button.turn-table-placeholder');
      expect(placeholders.length).toBe(3);
    });
    const cardText = container.querySelector('[data-id="turn-1"]')?.textContent ?? '';
    expect(cardText).not.toContain('---');
    const placeholders = [...container.querySelectorAll<HTMLButtonElement>('[data-id="turn-1"] button.turn-table-placeholder')];
    expect(placeholders[0]).toHaveTextContent('Feature · Output');
    expect(placeholders[0]).toHaveTextContent('Table · 2 cols · 2 rows');
    expect(placeholders[1]).toHaveTextContent('Short · Col');
    expect(placeholders[2]).toHaveTextContent('Inline · Header');
  });
});
