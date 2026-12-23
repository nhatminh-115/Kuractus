import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PreferencesView } from '../components/global/PreferencesView';
import { api } from '../services/api';
import type { HookRecord } from '../types';

const builtinGuard: HookRecord = {
  id: 'sensitive_file_and_command_guard',
  name: 'Sensitive file & command guard',
  description: 'Blocks reading/writing secrets and destructive shell commands.',
  event: 'PreToolUse',
  kind: 'builtin',
  tool_matcher: '*',
  timeout_seconds: 15,
  enabled: true,
  source: 'builtin',
  editable: false,
  deletable: false,
};

const customHook: HookRecord = {
  id: 'no_lockfile_edits',
  name: 'No lockfile edits',
  description: 'Prevent manual lockfile changes.',
  event: 'PreToolUse',
  kind: 'pattern_block',
  tool_matcher: 'write_workspace_file',
  path_glob: '*lock.json',
  block_message: 'Do not edit lockfiles directly.',
  timeout_seconds: 15,
  enabled: true,
  source: 'custom',
  editable: true,
  deletable: true,
};

describe('Preferences Hooks & Guardrails Manager', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api, 'fetchSkills').mockResolvedValue({ skills: [], available_capabilities: [] });
  });

  it('lists built-in and custom hooks, toggles enabled, creates, dry-run tests, and deletes custom hook', async () => {
    const fetchHooksSpy = vi.spyOn(api, 'fetchHooks').mockResolvedValue({
      hooks: [builtinGuard, customHook],
    });
    const toggleSpy = vi.spyOn(api, 'setHookEnabled').mockResolvedValue({
      ...builtinGuard,
      enabled: false,
    });
    const createSpy = vi.spyOn(api, 'createHook').mockResolvedValue({
      id: 'block_drop_sql',
      name: 'Block DROP SQL',
      description: '',
      event: 'PreToolUse',
      kind: 'pattern_block',
      tool_matcher: 'sandbox_shell_execute',
      argument_regex: 'DROP\\s+TABLE',
      block_message: 'SQL drop blocked.',
      timeout_seconds: 15,
      enabled: true,
      source: 'custom',
      editable: true,
      deletable: true,
    });
    const testSpy = vi.spyOn(api, 'testHook').mockResolvedValue({
      hook_id: 'sensitive_file_and_command_guard',
      hook_name: 'Sensitive file & command guard',
      event: 'PreToolUse',
      matched: true,
      decision: 'block',
      action: 'block',
      message: 'Access to sensitive file .env is blocked.',
      duration_ms: 2,
    });
    const deleteSpy = vi.spyOn(api, 'deleteHook').mockResolvedValue(undefined);

    render(
      <PreferencesView
        apiTokenConfigured={false}
        desktop={false}
        onOpenApiAccess={vi.fn()}
        onOpenAIProvider={vi.fn()}
        onOpenDesktopSettings={vi.fn()}
      />,
    );

    expect(await screen.findByText('2 active')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Manage hooks/i }));

    expect(await screen.findByRole('heading', { name: 'Hooks & Guardrails' })).toBeInTheDocument();
    expect(fetchHooksSpy).toHaveBeenCalled();

    const preSection = screen.getByRole('heading', { name: 'Before tool execution' }).closest<HTMLElement>('section.hooks-v16__group')!;
    const postSection = screen.getByRole('heading', { name: 'After tool execution' }).closest<HTMLElement>('section.hooks-v16__group')!;
    const stopSection = screen.getByRole('heading', { name: 'Before finishing turn' }).closest<HTMLElement>('section.hooks-v16__group')!;

    expect(within(preSection).getByText('No lockfile edits')).toBeInTheDocument();
    expect(within(preSection).getByText('Sensitive file & command guard')).toBeInTheDocument();
    expect(within(postSection).getByText(/No hooks configured/i)).toBeInTheDocument();
    expect(within(stopSection).getByText(/No hooks configured/i)).toBeInTheDocument();

    const builtinRow = within(preSection).getByText('Sensitive file & command guard').closest<HTMLElement>('article')!;
    expect(within(builtinRow).queryByRole('button', { name: /Delete/i })).not.toBeInTheDocument();

    // Toggle built-in guardrail
    fireEvent.click(screen.getByRole('switch', { name: 'Toggle Sensitive file & command guard' }));
    await waitFor(() => expect(toggleSpy).toHaveBeenCalledWith('sensitive_file_and_command_guard', false));

    // Dry-run test on built-in guardrail
    fireEvent.click(within(builtinRow).getByRole('button', { name: /Test/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Run test' }));
    await waitFor(() => expect(testSpy).toHaveBeenCalledWith('sensitive_file_and_command_guard', expect.objectContaining({
      path: '.env',
    })));
    expect(await screen.findByText('Blocked')).toBeInTheDocument();
    expect(screen.getByText('Access to sensitive file .env is blocked.')).toBeInTheDocument();

    // Create custom pattern block hook from PreToolUse section quick-add button
    fireEvent.click(within(preSection).getByRole('button', { name: /Add hook/i }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Block DROP SQL' } });
    fireEvent.click(screen.getByRole('button', { name: 'sandbox_shell_execute' }));
    fireEvent.change(screen.getByLabelText('Argument / content regex'), { target: { value: 'DROP\\s+TABLE' } });
    fireEvent.change(screen.getByLabelText('Block message'), { target: { value: 'SQL drop blocked.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create hook' }));

    await waitFor(() => expect(createSpy).toHaveBeenCalledWith({
      name: 'Block DROP SQL',
      description: '',
      event: 'PreToolUse',
      kind: 'pattern_block',
      tool_matcher: 'sandbox_shell_execute',
      path_glob: null,
      argument_regex: 'DROP\\s+TABLE',
      block_message: 'SQL drop blocked.',
      command: null,
      timeout_seconds: 15,
      enabled: true,
    }));
    expect(await screen.findByText('Block DROP SQL')).toBeInTheDocument();

    // Delete custom hook via inline confirmation
    const lockCard = screen.getByText('No lockfile edits').closest('article')!;
    fireEvent.click(within(lockCard).getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(lockCard).getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith('no_lockfile_edits'));
    expect(screen.queryByText('No lockfile edits')).not.toBeInTheDocument();

    // Return to Preferences overview (must not use title="Back")
    const backBtn = screen.getByRole('button', { name: /Back to Preferences/i });
    expect(backBtn).not.toHaveAttribute('title', 'Back');
    fireEvent.click(backBtn);
    expect(await screen.findByRole('heading', { name: 'Preferences' })).toBeInTheDocument();
  });
});
