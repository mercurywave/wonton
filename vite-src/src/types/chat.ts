export interface LLMStats {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  model: string;
  timeMs: number;
  // llamacpp timings
  cacheN?: number;
  promptN?: number;
  promptMs?: number;
  promptPerTokenMs?: number;
  promptPerSecond?: number;
  predictedN?: number;
  predictedMs?: number;
  predictedPerTokenMs?: number;
  predictedPerSecond?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
  logId?: string;
}

export interface ToolResult {
  callId: string;
  content: string;
  isError?: boolean;
}

export interface ImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  projectId?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  content: string | null;
  reasoningContent?: string;
  timestamp: number;
  stats?: LLMStats;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolExecutionMs?: number;
  originalContent?: string;
  attachments?: ImageAttachment[];
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: object;
  };
}

export type ToolPermissionMode = "include" | "exclude";

export interface AgentToolPermissions {
  mode: ToolPermissionMode;
  tools: string[];
}

export interface Agent {
  id: string;
  name: string;
  systemPrompt: string;
  main: boolean;
  /** @deprecated Use toolPermissions instead */
  defaultToolSet?: string[];
  toolPermissions?: AgentToolPermissions;
  folderOverride?: string;
  subagentAllowlist?: string[];
}

export interface SubagentMeta {
  id: string;
  agentId: string;
  toolSet: string[];
  query: string;
  status: "running" | "completed" | "failed";
  createdAt: number;
  updatedAt: number;
  logId: string;
  model?: string;
  thinking?: ReasoningEffort;
}

export interface VersionHistoryEntry {
  logId: string;
  createdAt: number;
  updatedAt: number;
  model?: string;
  agentId?: string;
  reasoningEffort?: ReasoningEffort;
}

export interface TempFileReservation {
  baseName: string;
  uniqueName: string;
}

export interface ChatMeta {
  id: string;
  projectId: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  activeModel?: string;
  activeAgentId?: string;
  reasoningEffort?: ReasoningEffort;
  enabledToolNames?: string[];
  workflowId?: string;
  workflowStateKey?: string;
  workflowData?: Record<string, unknown>;
  logId: string;
  queriesLogId?: string;
  draft?: string;
  draftAttachments?: ImageAttachment[];
  subagents?: SubagentMeta[];
  reservedTempFiles?: TempFileReservation[];
  versionCreatedAt?: number;
  versionHistory?: VersionHistoryEntry[];
  /** Suggested follow-up prompts generated after a primary agent response. Up to 4. */
  suggestedFollowUps?: string[];
}

export type FilePermission = "full" | "readonly" | "hidden" | "warn";

export interface ProjectMeta {
  createdAt: number;
  systemPrompt?: string;
  defaultModel?: string;
  disabledFlows?: string[];
  filePermissions?: Record<string, FilePermission>;
  presetBuildCommand?: string;
  presetRunCommand?: string;
  presetLintCommand?: string;
  presetTestCommand?: string;
}

export interface FlowCustomTool {
  name: string;
  description: string;
  code: string;
}

export interface ProjectCustomTool {
  name: string;
  description: string;
  code: string;
  source?: "builtin" | "project";
}

export interface Flow {
  id: string;
  name: string;
  description: string;
  initialState?: string;
  schemaVersion?: number;
  states?: Record<string, FlowState>;
  command?: string;
  isCommand?: boolean;
  source?: "builtin" | "global" | string;
  tools?: FlowCustomTool[];
}

export interface FlowActionButton {
  label: string;
  idx: number;
}

export interface FlowState {
  message: string;
  onEnter?: string;
  hookAdjustPrompt?: string;
  hookInterceptPrompt?: string;
  onSendPrompt?: string;
  onChatResponse?: string;
  onActionButton?: string;
  actionButtons?: FlowActionButton[];
}

export interface WorkflowStateContext {
  chatId: string;
  workflowId: string;
  stateKey: string;
  modelId?: string;
}

export interface ChatHistoryEntry {
  role: "user" | "assistant" | "system" | "tool";
  content: string | null;
}

export interface WonQueryOptions {
  systemPrompt?: string;
  model?: string;
}

export interface SubagentOptions {
  agent?: string;
  model?: string;
  thinking?: boolean | "low" | "medium" | "high";
}

export interface Won {
  advance(nextStateKey: string): Promise<void>;
  setWorkflowData(partial: Partial<Record<string, unknown>>): Promise<void>;
  get(key: string): unknown;
  set(key: string, value: unknown): Promise<void>;
  reserveTempFile(baseName?: string): Promise<string>;
  openFile(uniqueName: string): void;
  getChatHistory(): ChatHistoryEntry[];
  getChatName(): string;
  setChatName(name: string): Promise<void>;
  pushMessage(entry: ChatHistoryEntry): Promise<void>;
  createNewVersion(): Promise<void>;
  createChatWithHistory(
    history: ChatHistoryEntry[],
    options?: {
      name?: string;
      workflowId?: string;
      initialPrompt?: string;
    }
  ): Promise<ChatMeta>;
  createChat(options?: { name?: string }): Promise<ChatMeta>;
  getChatHistoryById(chatId: string): Promise<ChatHistoryEntry[]>;
  submitPromptToChat(chatId: string, prompt: string): Promise<void>;
  runQuery(messages: string | ChatHistoryEntry[], options?: WonQueryOptions): Promise<string>;
  runCommand(command: string): Promise<string>;
  runCommandDetails(command: string): Promise<{ stdout: string; stderr: string; code: number | null }>;
  getChatDraft(): string;
  setChatDraft(draft: string): Promise<void>;
  alert(message: string): Promise<void>;
  select(question: string, choices: string[]): Promise<number>;
  prompt(question: string, options?: { placeholder?: string }): Promise<string | undefined>;
  setStatus(message?: string): void;
  createSubagent(options?: SubagentOptions): Promise<string>;
  runAgent(logId: string, userMessage: string): Promise<string>;
  runPrompt(userMessage: string): Promise<string>;
  readFile(path: string): Promise<string>;
  finishWorkflow(): Promise<void>;
  toast(message: string, severity?: "info" | "success" | "warning" | "error"): void;
  submitPrompt(prompt: string): Promise<void>;
  isAborted(): boolean;
}

export interface StatsEntry {
  id: string;
  timestamp: number;
  projectId: string;
  chatId: string;
  logId: string;
  model: string;
  agentId: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  timeMs: number;
  // llama.cpp timings (optional)
  cacheN?: number;
  promptN?: number;
  promptMs?: number;
  promptPerTokenMs?: number;
  promptPerSecond?: number;
  predictedN?: number;
  predictedMs?: number;
  predictedPerTokenMs?: number;
  predictedPerSecond?: number;
}

export type TaskPriority = "low" | "medium" | "high" | "critical";

export interface Task {
  id: string;
  projectId: string;
  text: string;
  createdAt: number;
  graduatedAt?: number;
  chatId?: string;
  priority?: TaskPriority;
}

export interface ResponseTurnGroup {
  userMessage: ChatMessage;
  intermediateMessages: ChatMessage[];
  finalAssistantMessage: ChatMessage;
  isCompleted: boolean;
}

export type Page = "chat" | "chatList" | "projects" | "projectSettings" | "settings" | "history" | "workflows" | "stats" | "batches" | "tasks" | "references" | "versionControl";

export interface ServerModel {
  id: string;
  object: string;
  created?: number;
  owned_by?: string;
}

export type ReasoningEffort = "none" | "low" | "medium" | "high";
