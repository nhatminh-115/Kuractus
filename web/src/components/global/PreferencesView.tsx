import { useEffect, useState } from 'react';
import { ArrowRight, Brain, KeyRound, MonitorCog, ShieldCheck, Sparkles, Workflow } from 'lucide-react';
import { api } from '../../services/api';
import { HooksManager } from './HooksManager';
import { SkillsManager } from './SkillsManager';
import { UserMemoryManager } from './UserMemoryManager';

interface PreferencesViewProps {
  apiTokenConfigured: boolean;
  desktop: boolean;
  onOpenApiAccess: () => void;
  onOpenAIProvider: () => void;
  onOpenDesktopSettings: () => void;
}

export function PreferencesView({ apiTokenConfigured, desktop, onOpenApiAccess, onOpenAIProvider, onOpenDesktopSettings }: PreferencesViewProps) {
  const [subView, setSubView] = useState<'overview' | 'skills' | 'hooks' | 'user_memory'>('overview');
  const [activeSkillCount, setActiveSkillCount] = useState<number | null>(null);
  const [activeHookCount, setActiveHookCount] = useState<number | null>(null);
  const [memoryCount, setMemoryCount] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    if (typeof api.fetchSkills === 'function') {
      api.fetchSkills()
        .then((res) => {
          if (!active || !Array.isArray(res?.skills)) return;
          setActiveSkillCount(res.skills.filter((item) => item.enabled).length);
        })
        .catch(() => {
          // Silent background count failure; full error handling lives inside SkillsManager.
        });
    }
    if (typeof api.fetchHooks === 'function') {
      api.fetchHooks()
        .then((res) => {
          if (!active || !Array.isArray(res?.hooks)) return;
          setActiveHookCount(res.hooks.filter((item) => item.enabled).length);
        })
        .catch(() => {
          // Silent background count failure; full error handling lives inside HooksManager.
        });
    }
    if (typeof api.fetchUserMemories === 'function') {
      api.fetchUserMemories()
        .then((res) => {
          if (!active || !Array.isArray(res?.memories)) return;
          setMemoryCount(res.memories.length);
        })
        .catch(() => {
          // Silent background count failure; full error handling lives inside UserMemoryManager.
        });
    }
    return () => { active = false; };
  }, []);

  if (subView === 'skills') {
    return (
      <SkillsManager
        onBack={() => setSubView('overview')}
        onSkillsUpdated={(items) => setActiveSkillCount(items.filter((item) => item.enabled).length)}
      />
    );
  }

  if (subView === 'hooks') {
    return (
      <HooksManager
        onBack={() => setSubView('overview')}
        onHooksUpdated={(items) => setActiveHookCount(items.filter((item) => item.enabled).length)}
      />
    );
  }

  if (subView === 'user_memory') {
    return (
      <UserMemoryManager
        onBack={() => setSubView('overview')}
        onMemoriesUpdated={(items) => setMemoryCount(items.length)}
      />
    );
  }

  return (
    <section className="preferences-v16" aria-labelledby="preferences-v16-title">
      <header className="preferences-v16__intro">
        <span className="eyebrow">YOUR WORKSPACE</span>
        <h1 id="preferences-v16-title">Preferences</h1>
        <p>Manage AI providers, agent skills, user memory, governance hooks, desktop behavior, and general access for Kuractus.</p>
      </header>

      <div className="preferences-v16__grid">
        <section className="preferences-card-v16">
          <span className="preferences-card-v16__icon"><Sparkles size={17} /></span>
          <div><span className="eyebrow">AI PROVIDER</span><h2>Models and API keys</h2><p>Connect a supported provider, test access, and choose the models available to your conversations.</p></div>
          <button type="button" onClick={onOpenAIProvider}>{desktop ? 'Manage AI providers' : 'View provider status'} <ArrowRight size={14} /></button>
        </section>

        <section className="preferences-card-v16">
          <span className="preferences-card-v16__icon"><Brain size={17} /></span>
          <div>
            <span className="eyebrow">MEMORY</span>
            <div className="preferences-card-v16__heading-row">
              <h2>User memory</h2>
              {memoryCount !== null ? (
                <span className="skills-v16__active-badge">{memoryCount} saved</span>
              ) : null}
            </div>
            <p>Inspect, edit, or delete what Kuractus remembers about your environment, preferences, and learned rules.</p>
          </div>
          <button type="button" onClick={() => setSubView('user_memory')}>Manage memory <ArrowRight size={14} /></button>
        </section>

        <section className="preferences-card-v16">
          <span className="preferences-card-v16__icon"><Workflow size={17} /></span>
          <div>
            <span className="eyebrow">AGENT SKILLS</span>
            <div className="preferences-card-v16__heading-row">
              <h2>Skills &amp; workflows</h2>
              {activeSkillCount !== null ? (
                <span className="skills-v16__active-badge">{activeSkillCount} active</span>
              ) : null}
            </div>
            <p>Manage built-in SKILL.md workflows or create custom global skills with scoped tool access.</p>
          </div>
          <button type="button" onClick={() => setSubView('skills')}>Manage skills <ArrowRight size={14} /></button>
        </section>

        <section className="preferences-card-v16">
          <span className="preferences-card-v16__icon"><ShieldCheck size={17} /></span>
          <div>
            <span className="eyebrow">GOVERNANCE</span>
            <div className="preferences-card-v16__heading-row">
              <h2>Hooks &amp; guardrails</h2>
              {activeHookCount !== null ? (
                <span className="skills-v16__active-badge">{activeHookCount} active</span>
              ) : null}
            </div>
            <p>Configure deterministic safety rules, instant syntax checks, secret scrubbing, and custom lifecycle hooks.</p>
          </div>
          <button type="button" onClick={() => setSubView('hooks')}>Manage hooks <ArrowRight size={14} /></button>
        </section>

        {desktop ? (
          <section className="preferences-card-v16">
            <span className="preferences-card-v16__icon"><MonitorCog size={17} /></span>
            <div><span className="eyebrow">DESKTOP</span><h2>Runtime and app behavior</h2><p>Manage the local runtime, backups, startup, notifications, and desktop shortcuts.</p></div>
            <button type="button" onClick={onOpenDesktopSettings}>Desktop settings <ArrowRight size={14} /></button>
          </section>
        ) : null}

        {!desktop ? (
          <section className="preferences-card-v16">
            <span className="preferences-card-v16__icon"><KeyRound size={17} /></span>
            <div><span className="eyebrow">SERVER ACCESS</span><h2>Server API token</h2><p>{apiTokenConfigured ? 'A shared token is saved for this browser session.' : 'Set the shared access token required by this Kuractus server.'}</p></div>
            <button type="button" onClick={onOpenApiAccess}>{apiTokenConfigured ? 'Manage server token' : 'Set up server access'} <ArrowRight size={14} /></button>
          </section>
        ) : null}
      </div>
    </section>
  );
}
