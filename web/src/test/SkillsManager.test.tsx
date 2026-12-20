import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PreferencesView } from '../components/global/PreferencesView';
import { parseSkillMarkdownClient, serializeSkillMarkdown } from '../lib/skillMarkdown';
import { api } from '../services/api';
import type { SkillCapabilityOption, SkillRecord } from '../types';

const sampleCapabilities: SkillCapabilityOption[] = [
  {
    capability: 'workspace.files.read',
    provider_id: 'aura.workspace',
    provider_name: 'Kuractus Workspace',
    tools: ['list_workspace_files', 'read_workspace_file'],
    privacy_boundary: 'local',
  },
  {
    capability: 'web.search',
    provider_id: 'aura.public_web',
    provider_name: 'Public Web Search',
    tools: ['web_search'],
    privacy_boundary: 'cloud',
  },
];

const builtinSkill: SkillRecord = {
  name: 'coding',
  description: 'Inspect project code and run verification checks.',
  capabilities: ['workspace.files.read'],
  body: '## Coding\nInspect code before editing.',
  raw_markdown: '---\nname: coding\ndescription: Inspect project code and run verification checks.\ncapabilities:\n  - workspace.files.read\nenabled: true\n---\n\n## Coding\nInspect code before editing.\n',
  enabled: true,
  source: 'builtin',
  editable: false,
  deletable: false,
};

const customSkill: SkillRecord = {
  name: 'sec_review',
  description: 'Run focused security checks.',
  capabilities: ['workspace.files.read'],
  body: '## Security\nCheck input validation.',
  raw_markdown: '---\nname: sec_review\ndescription: Run focused security checks.\ncapabilities:\n  - workspace.files.read\nenabled: true\n---\n\n## Security\nCheck input validation.\n',
  enabled: true,
  source: 'custom',
  editable: true,
  deletable: true,
};

describe('SKILL.md serializer and Preferences Skills Manager', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('round-trips Form fields through Raw SKILL.md cleanly', () => {
    const raw = serializeSkillMarkdown({
      name: 'release_audit',
      description: 'Audit release notes before tagging.',
      capabilities: ['workspace.files.read', 'web.search'],
      body: '1. Verify version.\n2. Inspect changelog.',
      enabled: true,
    });
    const parsed = parseSkillMarkdownClient(raw);
    expect(parsed.error).toBeUndefined();
    expect(parsed.fields).toEqual({
      name: 'release_audit',
      description: 'Audit release notes before tagging.',
      capabilities: ['workspace.files.read', 'web.search'],
      body: '1. Verify version.\n2. Inspect changelog.',
      enabled: true,
    });
  });

  it('navigates from Preferences to Skills Manager, lists sections, toggles enabled, creates and deletes skills', async () => {
    const fetchSpy = vi.spyOn(api, 'fetchSkills').mockResolvedValue({
      skills: [builtinSkill, customSkill],
      available_capabilities: sampleCapabilities,
    });
    const toggleSpy = vi.spyOn(api, 'setSkillEnabled').mockResolvedValue({
      ...builtinSkill,
      enabled: false,
    });
    const createSpy = vi.spyOn(api, 'createSkill').mockResolvedValue({
      name: 'qa_check',
      description: 'Verify acceptance criteria.',
      capabilities: ['workspace.files.read'],
      body: '1. Run tests.',
      raw_markdown: '---\nname: qa_check\ndescription: Verify acceptance criteria.\ncapabilities:\n  - workspace.files.read\nenabled: true\n---\n\n1. Run tests.\n',
      enabled: true,
      source: 'custom',
      editable: true,
      deletable: true,
    });
    const deleteSpy = vi.spyOn(api, 'deleteSkill').mockResolvedValue(undefined);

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
    fireEvent.click(screen.getByRole('button', { name: /Manage skills/i }));

    expect(await screen.findByRole('heading', { name: 'Agent Skills' })).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalled();

    const customSection = screen.getByRole('heading', { name: 'Custom skills (1)' }).closest('section')!;
    const builtinSection = screen.getByRole('heading', { name: 'Built-in skills (1)' }).closest('section')!;
    expect(within(customSection).getByText('sec_review')).toBeInTheDocument();
    expect(within(builtinSection).getByText('coding')).toBeInTheDocument();

    // Built-in has no Delete button
    expect(within(builtinSection).queryByRole('button', { name: /Delete/i })).not.toBeInTheDocument();

    // Toggle built-in enabled switch
    fireEvent.click(screen.getByRole('switch', { name: 'Toggle coding skill' }));
    await waitFor(() => expect(toggleSpy).toHaveBeenCalledWith('coding', false));

    // Create custom skill via Form tab
    fireEvent.click(screen.getByRole('button', { name: /New skill/i }));
    fireEvent.change(screen.getByLabelText('Name (slug)'), { target: { value: 'qa_check' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Verify acceptance criteria.' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /workspace\.files\.read/i }));
    fireEvent.change(screen.getByLabelText('Instructions (Markdown)'), { target: { value: '1. Run tests.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create skill' }));

    await waitFor(() => expect(createSpy).toHaveBeenCalledWith({
      name: 'qa_check',
      description: 'Verify acceptance criteria.',
      capabilities: ['workspace.files.read'],
      body: '1. Run tests.',
      enabled: true,
    }));
    expect(await screen.findByText('qa_check')).toBeInTheDocument();

    // Delete custom skill via inline confirmation
    const secCard = screen.getByText('sec_review').closest('article')!;
    fireEvent.click(within(secCard).getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(secCard).getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith('sec_review'));
    expect(screen.queryByText('sec_review')).not.toBeInTheDocument();

    // Return back to Preferences overview
    fireEvent.click(screen.getByRole('button', { name: /Back to Preferences/i }));
    expect(await screen.findByRole('heading', { name: 'Preferences' })).toBeInTheDocument();
  });

  it('supports importing via Raw SKILL.md tab and shows inline YAML errors on invalid frontmatter', async () => {
    vi.spyOn(api, 'fetchSkills').mockResolvedValue({
      skills: [builtinSkill],
      available_capabilities: sampleCapabilities,
    });
    const rawImport = '---\nname: doc_summarizer\ndescription: Summarize docs tightly.\n---\n\nAlways cite headings.';
    const createSpy = vi.spyOn(api, 'createSkill').mockResolvedValue({
      name: 'doc_summarizer',
      description: 'Summarize docs tightly.',
      capabilities: [],
      body: 'Always cite headings.',
      raw_markdown: rawImport,
      enabled: true,
      source: 'custom',
      editable: true,
      deletable: true,
    });

    render(
      <PreferencesView
        apiTokenConfigured={false}
        desktop={false}
        onOpenApiAccess={vi.fn()}
        onOpenAIProvider={vi.fn()}
        onOpenDesktopSettings={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Manage skills/i }));
    await screen.findByRole('heading', { name: 'Agent Skills' });

    fireEvent.click(screen.getByRole('button', { name: /Import SKILL\.md/i }));
    const rawArea = screen.getByLabelText('Raw SKILL.md editor');

    // Switching to Form with malformed frontmatter shows clear error
    fireEvent.change(rawArea, { target: { value: 'missing frontmatter' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Form' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/YAML frontmatter/i);

    // Valid raw SKILL.md imports directly
    fireEvent.change(rawArea, { target: { value: rawImport } });
    fireEvent.click(screen.getByRole('button', { name: 'Create skill' }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledWith({ raw_markdown: rawImport }));
    expect(await screen.findByText('doc_summarizer')).toBeInTheDocument();
  });
});
