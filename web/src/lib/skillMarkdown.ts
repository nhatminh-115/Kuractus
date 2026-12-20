export interface SkillFormFields {
  name: string;
  description: string;
  capabilities: string[];
  body: string;
  enabled: boolean;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FRONTMATTER_RE = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n+([\s\S]*))?$/;

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      const inner = trimmed.slice(1, -1);
      if (first === '"') {
        return inner.replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
      }
      return inner.replace(/''/g, "'");
    }
  }
  return trimmed;
}

function formatYamlScalar(value: string): string {
  if (/^[a-zA-Z0-9._/@+\- ]+$/.test(value) && !value.includes(': ') && value.trim() === value && !['true', 'false', 'null'].includes(value.toLowerCase())) {
    return value;
  }
  return JSON.stringify(value);
}

export function serializeSkillMarkdown(fields: SkillFormFields): string {
  const name = fields.name.trim();
  const description = fields.description.trim().replace(/\s*\r?\n\s*/g, ' ');
  const capabilities = [...new Set(fields.capabilities.map((cap) => cap.trim()).filter(Boolean))];
  const body = fields.body.trim();

  const lines = [
    '---',
    `name: ${name}`,
    `description: ${formatYamlScalar(description)}`,
  ];
  if (capabilities.length > 0) {
    lines.push('capabilities:');
    for (const cap of capabilities) {
      lines.push(`  - ${formatYamlScalar(cap)}`);
    }
  } else {
    lines.push('capabilities: []');
  }
  lines.push(`enabled: ${fields.enabled ? 'true' : 'false'}`);
  lines.push('---', '', body, '');
  return lines.join('\n');
}

export function parseSkillMarkdownClient(raw: string): { fields?: SkillFormFields; error?: string } {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const match = FRONTMATTER_RE.exec(normalized);
  if (!match) {
    return { error: "SKILL.md must begin with YAML frontmatter enclosed in '---' delimiters." };
  }

  const frontmatter = match[1];
  const body = (match[2] ?? '').trim();
  const data: Record<string, string | boolean | string[]> = {};
  const lines = frontmatter.split('\n');

  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      index += 1;
      continue;
    }
    if (line.startsWith(' ') || line.startsWith('\t')) {
      return { error: `Invalid YAML frontmatter indentation near "${trimmed}".` };
    }
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) {
      return { error: `Invalid YAML frontmatter line: "${trimmed}".` };
    }
    const key = line.slice(0, colonIdx).trim();
    const valRaw = line.slice(colonIdx + 1).trim();
    index += 1;

    if (!valRaw) {
      const items: string[] = [];
      while (index < lines.length) {
        const nextLine = lines[index];
        const nextTrimmed = nextLine.trim();
        if (!nextTrimmed || nextTrimmed.startsWith('#')) {
          index += 1;
          continue;
        }
        if (nextTrimmed.startsWith('- ')) {
          items.push(unquoteYaml(nextTrimmed.slice(2)));
          index += 1;
          continue;
        }
        if (nextLine.startsWith(' ') || nextLine.startsWith('\t')) {
          index += 1;
          continue;
        }
        break;
      }
      data[key] = items;
      continue;
    }

    if (valRaw.startsWith('[') && valRaw.endsWith(']')) {
      const inner = valRaw.slice(1, -1).trim();
      data[key] = inner ? inner.split(',').map((item) => unquoteYaml(item)).filter(Boolean) : [];
    } else if (valRaw.toLowerCase() === 'true' || valRaw.toLowerCase() === 'false') {
      data[key] = valRaw.toLowerCase() === 'true';
    } else {
      data[key] = unquoteYaml(valRaw);
    }
  }

  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!SLUG_RE.test(name)) {
    return { error: "Frontmatter 'name' must be a valid lowercase slug (letters, digits, '_', '-')." };
  }
  const description = typeof data.description === 'string' ? data.description.trim() : '';
  if (!description) {
    return { error: "Frontmatter 'description' is required." };
  }
  if (!body) {
    return { error: 'Markdown instruction body cannot be empty.' };
  }
  const rawCaps = data.capabilities ?? data['allowed-tools'] ?? data.allowed_tools ?? [];
  const capabilities = Array.isArray(rawCaps)
    ? [...new Set(rawCaps.map((item) => item.trim()).filter(Boolean))]
    : typeof rawCaps === 'string'
      ? [...new Set(rawCaps.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean))]
      : [];
  const enabled = typeof data.enabled === 'boolean' ? data.enabled : true;

  return {
    fields: { name, description, capabilities, body, enabled },
  };
}
