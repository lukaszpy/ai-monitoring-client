import path from 'node:path';
import type { AgentSession } from '../../src/shared/types.js';
import type { MonitoringAdapter } from './contract.js';
import { RecordFileStore, type FileInfo } from './file-store.js';
import { applyUsage, count, object, projectName, providerSession, text, timestamp, titleFrom, type Usage } from './records.js';
import { copilotCostUsage } from '../usage-cost.js';
import { sumModelUsage } from '../../src/shared/costs.js';
import { ActivityBuffer, recordCopilotActivity } from '../session-activity.js';

export interface CopilotAgentState {
  session: AgentSession;
  activity: ActivityBuffer;
  usage: Map<string, Usage>;
  current: Map<string, Usage>;
  pendingTools: Set<string>;
}

export interface CopilotFileState {
  filePath: string;
  rootId: string;
  root: CopilotAgentState;
  agents: Map<string, CopilotAgentState>;
  toolOwners: Map<string, string | null>;
  sequence: number;
}

const childId = (root: string, agent: string) => `${root}/agent/${agent}`;

function createAgentState(filePath: string, id: string, externalId: string, isSubagent: boolean): CopilotAgentState {
  const session = providerSession(filePath, 'copilot-cli');
  session.id = id;
  session.externalId = externalId;
  session.lineage = isSubagent ? 'unknown-parent' : 'root';
  session.source = isSubagent ? 'subagent' : 'cli';
  return { session, activity: new ActivityBuffer(), usage: new Map(), current: new Map(), pendingTools: new Set() };
}

export function createCopilot(info: FileInfo): CopilotFileState {
  const rootId = path.basename(path.dirname(info.filePath));
  return {
    filePath: info.filePath,
    rootId,
    root: createAgentState(info.filePath, rootId, rootId, false),
    agents: new Map(),
    toolOwners: new Map(),
    sequence: 0,
  };
}

function getOrCreateSubagent(state: CopilotFileState, agentId: string): CopilotAgentState {
  let agent = state.agents.get(agentId);
  if (!agent) {
    agent = createAgentState(state.filePath, childId(state.rootId, agentId), agentId, true);
    agent.session.parentId = state.root.session.id;
    agent.session.lineage = 'parent';
    if (state.root.session.cwd) {
      agent.session.cwd = state.root.session.cwd;
      agent.session.project = state.root.session.project;
    }
    state.agents.set(agentId, agent);
  }
  return agent;
}

function touch(session: AgentSession, at: string | null): void {
  if (!at) return;
  if (!session.createdAt || at < session.createdAt) session.createdAt = at;
  if (at > session.updatedAt) session.updatedAt = at;
}

export function applyCopilot(state: CopilotFileState, value: unknown): void {
  const r = object(value);
  const type = text(r.type);
  if (!type) return;
  const data = object(r.data);
  const at = timestamp(r.timestamp);
  state.sequence++;

  const agentId = text(r.agentId);
  const target = agentId ? getOrCreateSubagent(state, agentId) : state.root;
  const s = target.session;
  touch(s, at);
  recordCopilotActivity(target.activity, value, state.sequence);

  if (type === 'session.start') {
    const sid = text(data.sessionId);
    if (sid && sid !== state.rootId) {
      state.rootId = sid;
      state.root.session.id = sid;
      state.root.session.externalId = sid;
      for (const [aid, sub] of state.agents) {
        const previousParent = sub.session.parentId;
        sub.session.id = childId(sid, aid);
        if (!previousParent || !previousParent.includes('/agent/')) sub.session.parentId = sid;
      }
    }
    touch(state.root.session, timestamp(data.startTime));
    const ctx = object(data.context);
    const cwd = text(ctx.cwd, 8192) ?? text(ctx.gitRoot, 8192);
    if (cwd) {
      state.root.session.cwd = cwd;
      state.root.session.project = projectName(cwd);
      for (const sub of state.agents.values()) {
        if (!sub.session.cwd) { sub.session.cwd = cwd; sub.session.project = state.root.session.project; }
      }
    }
    const producer = text(data.producer);
    if (producer && /vscode/i.test(producer)) state.root.session.source = 'vscode';
    return;
  }

  if (type === 'session.resume') {
    const ctx = object(data.context);
    const cwd = text(ctx.cwd, 8192) ?? text(ctx.gitRoot, 8192);
    if (cwd) { s.cwd = cwd; s.project = projectName(cwd); }
    const model = text(data.selectedModel);
    if (model) s.model = model;
    const providerId = text(data.providerId);
    if (providerId) s.modelProvider = providerId;
    return;
  }

  if (type === 'session.model_change') {
    const model = text(data.newModel);
    if (model) s.model = model;
    return;
  }

  if (type === 'subagent.started' && agentId) {
    const displayName = text(data.agentDisplayName);
    const agentName = text(data.agentName) ?? text(data.agentType);
    const description = text(data.agentDescription);
    const model = text(data.model);
    if (displayName) s.nickname = displayName;
    if (agentName) s.role = agentName;
    if (description) s.title = description;
    else if (displayName && s.title.startsWith('Sesja ')) s.title = displayName;
    if (model) s.model = model;
    const toolCallId = text(data.toolCallId);
    if (toolCallId && state.toolOwners.has(toolCallId)) {
      const owner = state.toolOwners.get(toolCallId);
      s.parentId = owner && owner !== agentId ? childId(state.rootId, owner) : state.root.session.id;
    } else {
      s.parentId = state.root.session.id;
    }
    s.lineage = 'parent';
    s.status = 'running';
    return;
  }

  if (type === 'subagent.configured' && agentId) {
    const model = text(data.model);
    if (model) s.model = model;
    return;
  }

  if (type === 'subagent.completed' && agentId) {
    const displayName = text(data.agentDisplayName);
    const agentName = text(data.agentName);
    const model = text(data.model);
    if (displayName && !s.nickname) s.nickname = displayName;
    if (agentName && !s.role) s.role = agentName;
    if (model) s.model = model;
    target.pendingTools.clear();
    s.status = 'completed';
    return;
  }

  if (type === 'subagent.failed' && agentId) {
    target.pendingTools.clear();
    s.status = 'error';
    return;
  }

  if (type === 'user.message') {
    if (s.title.startsWith('Sesja ')) s.title = titleFrom(data.content) ?? s.title;
    s.status = 'running';
    return;
  }

  if (type === 'assistant.turn_start') {
    s.status = 'running';
    return;
  }

  if (type === 'assistant.message') {
    const model = text(data.model);
    if (model) s.model = model;
    const providerId = text(data.providerId);
    if (providerId) s.modelProvider = providerId;
    const toolRequests = Array.isArray(data.toolRequests) ? data.toolRequests : [];
    for (const item of toolRequests) {
      const callId = text(object(item).toolCallId);
      if (callId) state.toolOwners.set(callId, agentId ?? null);
    }
    if (toolRequests.length > 0) s.status = 'running';
    return;
  }

  if (type === 'assistant.turn_end') {
    if (s.status === 'running' && target.pendingTools.size === 0) s.status = 'idle';
    return;
  }

  if (type === 'tool.execution_start') {
    const callId = text(data.toolCallId);
    if (callId) {
      state.toolOwners.set(callId, agentId ?? null);
      target.pendingTools.add(callId);
    }
    s.status = 'running';
    return;
  }

  if (type === 'tool.execution_complete') {
    const callId = text(data.toolCallId);
    if (callId) target.pendingTools.delete(callId);
    return;
  }

  if (type === 'permission.requested') {
    s.status = 'waiting';
    return;
  }

  if (type === 'permission.completed') {
    if (s.status === 'waiting') s.status = 'running';
    return;
  }

  if (type === 'session.compaction_start') {
    s.status = 'compacting';
    return;
  }

  if (type === 'session.compaction_complete') {
    const applied = data.success !== false && (data.outcome === undefined || data.outcome === 'applied');
    if (applied) {
      s.compactions++;
      target.current.clear();
    }
    const used = object(data.compactionTokensUsed);
    const compInput = count(used.inputTokens);
    if (compInput !== null) {
      const compOutput = count(used.outputTokens) ?? 0;
      const compModel = text(used.model) ?? s.model;
      const compKey = text(data.serviceRequestId) ?? text(data.requestId) ?? text(r.id) ?? `compaction-${state.sequence}`;
      target.usage.set(compKey, {
        input: compInput,
        output: compOutput,
        total: compInput + compOutput,
        at: at ?? s.updatedAt,
        limit: count(data.tokenLimit) || null,
        model: compModel,
        cost: copilotCostUsage(used, compModel),
      });
    }
    if (s.status === 'compacting') s.status = target.pendingTools.size > 0 ? 'running' : 'idle';
    return;
  }

  if (type === 'session.task_complete') {
    target.pendingTools.clear();
    s.status = data.success === false ? 'error' : 'completed';
    return;
  }

  if (type === 'session.shutdown') {
    target.pendingTools.clear();
    s.status = 'completed';
    return;
  }

  if (type === 'abort') {
    target.pendingTools.clear();
    s.status = 'interrupted';
    return;
  }

  if (type === 'session.usage_record') {
    const usage = object(data.usage);
    const input = count(usage.inputTokens);
    if (input === null) return;
    const output = count(usage.outputTokens) ?? 0;
    const limit = count(usage.maxPromptTokens) || null;
    const model = text(usage.model) ?? s.model;
    const providerId = text(object(usage.provider).id);
    if (providerId) s.modelProvider = providerId;
    const accounting = object(usage.accounting);
    const key = text(accounting.usageId) ?? text(usage.providerCallId) ?? text(r.id) ?? `record-${state.sequence}`;
    const sample: Usage = {
      input,
      output,
      total: input + output,
      at: at ?? s.updatedAt,
      limit,
      model,
      cost: copilotCostUsage(usage, model),
    };
    target.usage.set(key, sample);
    target.current.set(key, sample);
  }
}

function finalizeAgent(agent: CopilotAgentState, modifiedAt: string, warnings: string[]): AgentSession {
  const s = structuredClone(agent.session);
  applyUsage(s, [...agent.current.values()]);
  s.totalTokens = [...agent.usage.values()].reduce((sum, usage) => sum + usage.total, 0);
  s.costUsage = sumModelUsage([...agent.usage.values()].flatMap(usage => usage.cost ? [usage.cost] : []));
  s.updatedAt ||= modifiedAt;
  s.createdAt ||= s.updatedAt;
  if ((s.status === 'running' || s.status === 'compacting') && Date.now() - Date.parse(s.updatedAt) > 120_000) {
    s.status = 'unknown';
  }
  s.warnings.push(...warnings);
  return s;
}

export class CopilotAdapter implements MonitoringAdapter {
  readonly runtime = 'copilot-cli' as const;
  private store: RecordFileStore<CopilotFileState>;
  private previews = new Map<string, ActivityBuffer>();

  constructor(directory: string) {
    this.store = new RecordFileStore(
      path.join(directory, 'session-state'),
      relative => {
        const parts = relative.split(path.sep);
        return parts.length === 2 && parts[1] === 'events.jsonl';
      },
      createCopilot,
      applyCopilot,
    );
  }

  async read() {
    const result = await this.store.read();
    const previews = new Map<string, ActivityBuffer>();
    const sessions: AgentSession[] = [];
    for (const { state, info, warnings } of result.files) {
      previews.set(state.root.session.id, state.root.activity);
      sessions.push(finalizeAgent(state.root, info.modifiedAt, warnings));
      for (const sub of state.agents.values()) {
        previews.set(sub.session.id, sub.activity);
        sessions.push(finalizeAgent(sub, info.modifiedAt, warnings));
      }
    }
    this.previews = previews;
    return { sessions, exists: result.exists, errors: result.errors };
  }

  preview(id: string) { return this.previews.get(id)?.snapshot() ?? null; }
  dispose() { this.previews.clear(); }
}
