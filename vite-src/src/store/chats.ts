import { ChatMeta, ChatMessage, ImageAttachment, SubagentMeta, TempFileReservation } from "../types/chat";
import { FeedbackPayload, addToast } from "../contexts";
import { chatLogsStore } from "./chatLogs";
import {
  CHATS_DIR_NAME,
  MSGS_DIR_NAME,
  TMP_DIR_NAME,
  PROJ_FILE_NAME,
  isBackendConnected,
  getProjectDataDir,
  generateGuid,
} from "../utils/platformUtils";
import { filesystem } from "../utils/electronFs";

// --- approval queue (runtime-only, not persisted) ---

export interface ApprovalRequest {
  requestId: string;
  chatId: string;
  logId: string;
  payload: FeedbackPayload;
  resolve: (choice: number | string | void) => void;
  reject: (reason: unknown) => void;
}

interface ProjectApprovalQueue {
  [chatId: string]: ApprovalRequest[];
}

const approvalQueues = new Map<string, ProjectApprovalQueue>();

function dispatchApprovalListeners(projectId: string) {
  const set = approvalListeners.get(projectId);
  if (!set) return;
  for (const listener of set) {
    listener();
  }
}

const approvalListeners = new Map<string, Set<Listener>>();

// --- persistence functions for chat metas ---

async function listChatMeta(projectId: string): Promise<ChatMeta[]> {
  if (!isBackendConnected()) return [];

  const projectDir = await getProjectDataDir(projectId);
  const chatsDir = `${projectDir}/${CHATS_DIR_NAME}`;

  try {
    const entries = await filesystem.readDirectory(chatsDir);
    const metas: ChatMeta[] = [];
    for (const entry of entries) {
      const name = entry.entry;
      if (name.endsWith(".json") && !name.includes(PROJ_FILE_NAME)) {
        const chatId = name.replace(".json", "");
        try {
          const content = await filesystem.readFile(`${chatsDir}/${name}`);
          const meta = JSON.parse(content) as ChatMeta;
          meta.id = chatId;
          meta.projectId = meta.projectId || projectId;
          metas.push(meta);
        } catch {
          // ignore malformed files
        }
      }
    }
    return metas.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

async function createChat(
  projectId: string,
  name?: string,
  workflowId?: string,
  workflowStateKey?: string
): Promise<ChatMeta> {
  if (!isBackendConnected()) {
    const chatId = generateGuid();
    const logId = generateGuid();
    return {
      id: chatId,
      projectId,
      name: name || `Chat ${new Date().toLocaleTimeString()}`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      workflowId,
      workflowStateKey,
      logId: logId,
    };
  }

  const projectDir = await getProjectDataDir(projectId);
  const chatsDir = `${projectDir}/${CHATS_DIR_NAME}`;
  const msgsDir = `${projectDir}/${MSGS_DIR_NAME}`;

  const chatId = generateGuid();
  const logId = generateGuid();
  const queriesLogId = generateGuid();
  const now = Date.now();

  const chatMeta: ChatMeta = {
    id: chatId,
    projectId,
    name: name || `Chat ${new Date().toLocaleTimeString()}`,
    createdAt: now,
    updatedAt: now,
    workflowId,
    workflowStateKey,
    logId: logId,
    queriesLogId: queriesLogId,
  };

  try {
    await filesystem.writeFile(
      `${chatsDir}/${chatId}.json`,
      JSON.stringify(chatMeta, null, 2)
    );
    await filesystem.writeFile(`${msgsDir}/${logId}.jsonl`, "");
    await chatLogsStore.reserveLog(projectId, queriesLogId);
  } catch (err) {
    console.error("createChat: failed to write chat files", err);
    throw err;
  }

  return chatMeta;
}

async function deleteChat(projectId: string, chatId: string): Promise<void> {
  if (!isBackendConnected()) return;

  const projectDir = await getProjectDataDir(projectId);
  const chatsDir = `${projectDir}/${CHATS_DIR_NAME}`;
  const msgsDir = `${projectDir}/${MSGS_DIR_NAME}`;
  const tmpDir = `${projectDir}/${TMP_DIR_NAME}`;

  try {
    const content = await filesystem.readFile(`${chatsDir}/${chatId}.json`);
    const meta = JSON.parse(content) as ChatMeta;

    // Clean up reserved temp files before deleting the chat
    if (meta.reservedTempFiles?.length) {
      for (const reservation of meta.reservedTempFiles) {
        try {
          await filesystem.remove(`${tmpDir}/${reservation.uniqueName}`);
        } catch {
          // Temp file may have already been deleted, silently ignore
        }
      }
    }

    await filesystem.remove(`${chatsDir}/${chatId}.json`);
    if (meta.logId) {
      await filesystem.remove(`${msgsDir}/${meta.logId}.jsonl`);
    }
    if (meta.subagents?.length) {
      for (const subagent of meta.subagents) {
        if (subagent.logId) {
          try{
            await filesystem.remove(`${msgsDir}/${subagent.logId}.jsonl`);
          } catch { /* intentionally empty */ }
        }
      }
    }
    if (meta.versionHistory?.length) {
      for (const entry of meta.versionHistory) {
        if (entry.logId) {
          try {
            await filesystem.remove(`${msgsDir}/${entry.logId}.jsonl`);
          } catch { /* intentionally empty */ }
        }
      }
    }
    if (meta.queriesLogId) {
      try {
        await filesystem.remove(`${msgsDir}/${meta.queriesLogId}.jsonl`);
      } catch { /* intentionally empty */ }
    }
  } catch (err) {
    console.error("deleteChat: failed to remove chat files", err);
  }
}

const metaUpdateQueues = new Map<string, Promise<unknown>>();

async function updateChatMeta(
  projectId: string,
  chatId: string,
  updates: Partial<ChatMeta>,
  silent?: boolean,
  draftRevision?: number,
  abortSignal?: AbortSignal
): Promise<ChatMeta | null> {
  const key = `${projectId}/${chatId}`;
  const previous = metaUpdateQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    if (abortSignal?.aborted) return null;
    if (draftRevision !== undefined && drafts.get(key)?.revision !== draftRevision) return null;
    return writeChatMeta(projectId, chatId, updates, silent);
  });
  metaUpdateQueues.set(key, next);
  try {
    return await next;
  } finally {
    if (metaUpdateQueues.get(key) === next) metaUpdateQueues.delete(key);
  }
}

async function writeChatMeta(
  projectId: string,
  chatId: string,
  updates: Partial<ChatMeta>,
  silent?: boolean
): Promise<ChatMeta | null> {
  if (!isBackendConnected()) return null;

  try {
    const projectDir = await getProjectDataDir(projectId);
    const metaPath = `${projectDir}/${CHATS_DIR_NAME}/${chatId}.json`;
    const content = await filesystem.readFile(metaPath);
    const meta = JSON.parse(content) as ChatMeta;
    const effectiveUpdates = Object.fromEntries(
      Object.entries(updates).filter(([k, v]) => {
        const key = k as keyof ChatMeta;
        return JSON.stringify(meta[key]) !== JSON.stringify(v);
      })
    );
    if (Object.keys(effectiveUpdates).length === 0) return meta;
    const next = { ...meta, ...effectiveUpdates, updatedAt: Date.now() };
    await filesystem.writeFile(metaPath, JSON.stringify(next, null, 2));
    
    const current = state.get(projectId);
    if (current) {
      const metas = current.metas.map((c) =>
        c.id === chatId ? withCurrentDraft(projectId, next) : c
      );
      state.set(projectId, { metas, isLoaded: true });
      if(!silent) { dispatch(projectId); }
    }
    
    return next;
  } catch (err) {
    console.error("updateChatMeta: failed to update chat meta", err);
  }
  return null;
}

// --- store ---

type Listener = () => void;

interface ChatsState {
  metas: ChatMeta[];
  isLoaded: boolean;
}

interface ChatsStore {
  getChatMetas(projectId: string): ChatMeta[];
  getChat(projectId: string, chatId: string): ChatMeta | undefined;
  getLogId(projectId: string, chatId: string): string;
  load(projectId: string): Promise<void>;
  createChat(
    projectId: string,
    name?: string,
    workflowId?: string,
    workflowStateKey?: string
  ): Promise<ChatMeta>;
  deleteChat(projectId: string, chatId: string): Promise<void>;
  renameChat(projectId: string, chatId: string, name: string): Promise<void>;
  setChatDraft(projectId: string, chatId: string, draft: string, silent?: boolean): Promise<void>;
  updateChatMeta(
    projectId: string,
    chatId: string,
    updates: Partial<ChatMeta>,
    silent?: boolean
  ): Promise<void>;
  refresh(projectId: string): Promise<ChatMeta[]>;
  subscribe(projectId: string, listener: Listener): () => void;
  getDraft(projectId: string, chatId: string): ChatDraft;
  updateDraft(projectId: string, chatId: string, updates: Partial<Pick<ChatDraft, "text" | "attachments">>): void;
  flushDraft(projectId: string, chatId: string, abortSignal?: AbortSignal): Promise<boolean>;
  subscribeDraft(projectId: string, chatId: string, listener: Listener): () => void;
  getReservedTempFiles(projectId: string, chatId: string): Promise<TempFileReservation[] | undefined>;
  saveSubagentMeta(projectId: string, chatId: string, subagentMeta: SubagentMeta): Promise<void>;
  createNewVersionLog(projectId: string, chatId: string): Promise<string>;
  appendMessage(projectId: string, chatId: string, logId: string, message: ChatMessage): Promise<void>;
}

const state = new Map<string, ChatsState>();
const listeners = new Map<string, Set<Listener>>();

interface ChatDraft {
  text: string;
  attachments: ImageAttachment[];
  revision: number;
}

const drafts = new Map<string, ChatDraft>();
const savedDraftRevisions = new Map<string, number>();
const draftListeners = new Map<string, Set<Listener>>();
const draftTimers = new Map<string, ReturnType<typeof setTimeout>>();
const emptyDraft: ChatDraft = { text: "", attachments: [], revision: 0 };

function withCurrentDraft(projectId: string, meta: ChatMeta): ChatMeta {
  const draft = drafts.get(`${projectId}/${meta.id}`);
  return draft ? { ...meta, draft: draft.text, draftAttachments: draft.attachments } : meta;
}

function getDraft(projectId: string, chatId: string): ChatDraft {
  const key = `${projectId}/${chatId}`;
  let draft = drafts.get(key);
  if (!draft) {
    const meta = state.get(projectId)?.metas.find(chat => chat.id === chatId);
    if (!meta) return emptyDraft;
    draft = { text: meta?.draft ?? "", attachments: meta?.draftAttachments ?? [], revision: 0 };
    drafts.set(key, draft);
  }
  return draft;
}

function updateDraft(projectId: string, chatId: string, updates: Partial<Pick<ChatDraft, "text" | "attachments">>): void {
  const key = `${projectId}/${chatId}`;
  const current = getDraft(projectId, chatId);
  const next = { ...current, ...updates, revision: current.revision + 1 };
  drafts.set(key, next);
  const project = state.get(projectId);
  if (project) {
    state.set(projectId, { ...project, metas: project.metas.map(meta => meta.id === chatId ? withCurrentDraft(projectId, meta) : meta) });
    if (Boolean(current.text) !== Boolean(next.text)) dispatch(projectId);
  }
  draftListeners.get(key)?.forEach(listener => listener());
  const timer = draftTimers.get(key);
  if (timer) clearTimeout(timer);
  draftTimers.set(key, setTimeout(() => { void flushDraft(projectId, chatId); }, 5000));
}

async function flushDraft(projectId: string, chatId: string, abortSignal?: AbortSignal): Promise<boolean> {
  const key = `${projectId}/${chatId}`;
  const timer = draftTimers.get(key);
  if (timer) clearTimeout(timer);
  draftTimers.delete(key);
  while (true) {
    const draft = drafts.get(key);
    if (!draft || draft.revision <= (savedDraftRevisions.get(key) ?? 0)) return true;
    if (abortSignal?.aborted) return false;
    const result = await updateChatMeta(projectId, chatId, {
      draft: draft.text,
      draftAttachments: draft.attachments,
    }, true, draft.revision, abortSignal);
    if (!result && drafts.get(key)?.revision === draft.revision) {
      if (isBackendConnected()) {
        addToast("Could not save chat draft.", "error");
        return false;
      }
      return true;
    }
    if (result) savedDraftRevisions.set(key, Math.max(savedDraftRevisions.get(key) ?? 0, draft.revision));
  }
}

function dispatch(projectId: string) {
  const set = listeners.get(projectId);
  if (!set) return;
  for (const listener of set) {
    listener();
  }
}

const chatStore: ChatsStore = {
  getDraft,
  updateDraft,
  flushDraft,
  subscribeDraft(projectId, chatId, listener) {
    const key = `${projectId}/${chatId}`;
    if (!draftListeners.has(key)) draftListeners.set(key, new Set());
    draftListeners.get(key)!.add(listener);
    return () => {
      const current = draftListeners.get(key);
      current?.delete(listener);
      if (!current?.size) draftListeners.delete(key);
    };
  },
  getChatMetas(projectId: string) {
    return state.get(projectId)?.metas ?? [];
  },

  getChat(projectId: string, chatId: string) {
    return state.get(projectId)?.metas.find((m) => m.id === chatId);
  },

  getLogId(projectId: string, chatId: string) {
    const meta = state.get(projectId)?.metas.find((m) => m.id === chatId);
    return meta?.logId || chatId;
  },

  async load(projectId: string) {
    const existing = state.get(projectId);
    if (existing?.isLoaded) return;

    const metas = (await listChatMeta(projectId)).map(meta => withCurrentDraft(projectId, meta));
    state.set(projectId, { metas, isLoaded: true });
    dispatch(projectId);
    for (const meta of metas) {
      draftListeners.get(`${projectId}/${meta.id}`)?.forEach(listener => listener());
    }
  },

  async createChat(projectId, name?, workflowId?, workflowStateKey?) {
    const chat = await createChat(projectId, name, workflowId, workflowStateKey);

    const current = state.get(projectId);
    if (current) {
      state.set(projectId, { metas: [chat, ...current.metas], isLoaded: true });
      dispatch(projectId);
    }

    return chat;
  },

  async deleteChat(projectId, chatId) {
    const key = `${projectId}/${chatId}`;
    const timer = draftTimers.get(key);
    if (timer) clearTimeout(timer);
    draftTimers.delete(key);
    drafts.delete(key);
    savedDraftRevisions.delete(key);
    await (metaUpdateQueues.get(key) ?? Promise.resolve()).catch(() => {});
    await deleteChat(projectId, chatId);

    const current = state.get(projectId);
    if (current) {
      state.set(projectId, {
        metas: current.metas.filter((c) => c.id !== chatId),
        isLoaded: true,
      });
      dispatch(projectId);
    }
  },

  async renameChat(projectId, chatId, name) {
    await this.updateChatMeta(projectId, chatId, { name });
  },

  async setChatDraft(projectId, chatId, draft, silent?: boolean) {
    // Set the draft in memory and persist it immediately, cancelling any
    // pending autosave timer
    updateDraft(projectId, chatId, { text: draft });
    await flushDraft(projectId, chatId);
    if (!silent) dispatch(projectId);
  },

  async updateChatMeta(projectId, chatId, updates, silent?: boolean) {
    const { draft, draftAttachments, ...otherUpdates } = updates;
    const hasDraft = Object.prototype.hasOwnProperty.call(updates, "draft");
    const hasAttachments = Object.prototype.hasOwnProperty.call(updates, "draftAttachments");
    const hasOther = Object.keys(otherUpdates).length > 0;
    if (hasDraft || hasAttachments || hasOther) {
      if (!this.getChat(projectId, chatId)) await this.load(projectId);
    }
    let draftFailed = false;
    if (hasDraft || hasAttachments) {
      updateDraft(projectId, chatId, {
        ...(hasDraft ? { text: draft ?? "" } : {}),
        ...(hasAttachments ? { attachments: draftAttachments ?? [] } : {}),
      });
      draftFailed = !await flushDraft(projectId, chatId);
      if (draftFailed && !silent) dispatch(projectId);
    }
    if (hasOther) {
      await updateChatMeta(projectId, chatId, otherUpdates, silent);
    }
    if (draftFailed && !silent) throw new Error("Could not save chat draft.");
  },

  async refresh(projectId) {
    const metas = (await listChatMeta(projectId)).map(meta => withCurrentDraft(projectId, meta));
    state.set(projectId, { metas, isLoaded: true });
    dispatch(projectId);
    return metas;
  },

  subscribe(projectId, listener) {
    if (!listeners.has(projectId)) {
      listeners.set(projectId, new Set<Listener>());
    }
    listeners.get(projectId)!.add(listener);
    return () => {
      listeners.get(projectId)?.delete(listener);
    };
  },

  async getReservedTempFiles(projectId, chatId) {
    await chatStore.load(projectId);
    const metas = state.get(projectId)?.metas ?? [];
    const meta = metas.find((m) => m.id === chatId);
    return meta?.reservedTempFiles;
  },

  async saveSubagentMeta(projectId, chatId, subagentMeta) {
    const current = state.get(projectId);
    if (!current) return;

    const chat = current.metas.find((m) => m.id === chatId);
    if (!chat) return;

    const subagents = [...(chat.subagents || []).filter(s => s.id !== subagentMeta.id), subagentMeta];

    await this.updateChatMeta(projectId, chatId, { subagents });
  },

  async createNewVersionLog(projectId, chatId) {
    const current = state.get(projectId);
    if (!current) return generateGuid();

    const chat = current.metas.find((m) => m.id === chatId);
    if (!chat) return generateGuid();

    const versionHistory = [
      ...(chat.versionHistory || []),
      {
        logId: chat.logId,
        createdAt: Date.now(),
        updatedAt: chat.updatedAt,
        model: chat.activeModel,
        agentId: chat.activeAgentId,
        reasoningEffort: chat.reasoningEffort,
      },
    ];
    const newLogId = await chatLogsStore.createLog(projectId);

    await this.updateChatMeta(projectId, chatId, {
      logId: newLogId,
      versionHistory,
      versionCreatedAt: undefined,
    });

    return newLogId;
  },

  async appendMessage(projectId, chatId, logId, message) {
    await chatLogsStore.appendMessage(projectId, logId, message);
    await this.updateChatMeta(projectId, chatId, {}, true);
  },
};

export { chatStore };

// --- approval queue functions ---

function queueApproval(projectId: string, request: ApprovalRequest): void {
  let projectQueue = approvalQueues.get(projectId);
  if (!projectQueue) {
    projectQueue = {};
    approvalQueues.set(projectId, projectQueue);
  }
  const chatQueue = projectQueue[request.chatId] || [];
  chatQueue.push(request);
  projectQueue[request.chatId] = chatQueue;
  dispatchApprovalListeners(projectId);
}

function dequeueApproval(projectId: string, chatId: string, choice: number | string | void): void {
  const projectQueue = approvalQueues.get(projectId);
  if (!projectQueue) return;
  const chatQueue = projectQueue[chatId];
  if (!chatQueue || chatQueue.length === 0) return;
  const request = chatQueue.shift()!;
  request.resolve(choice);
  if (chatQueue.length === 0) {
    delete projectQueue[chatId];
  }
  dispatchApprovalListeners(projectId);
}

function rejectPendingApproval(projectId: string, chatId: string, reason: unknown): void {
  const projectQueue = approvalQueues.get(projectId);
  if (!projectQueue) return;
  const chatQueue = projectQueue[chatId];
  if (!chatQueue) return;
  for (const request of chatQueue) {
    request.reject(reason);
  }
  delete projectQueue[chatId];
  dispatchApprovalListeners(projectId);
}

function getPendingApprovalCount(projectId: string, chatId: string): number {
  const projectQueue = approvalQueues.get(projectId);
  if (!projectQueue) return 0;
  return (projectQueue[chatId] || []).length;
}

function getFirstPendingApproval(projectId: string, chatId: string): ApprovalRequest | undefined {
  const projectQueue = approvalQueues.get(projectId);
  if (!projectQueue) return undefined;
  const chatQueue = projectQueue[chatId];
  if (!chatQueue || chatQueue.length === 0) return undefined;
  return chatQueue[0];
}

function getFirstPendingApprovalAcrossAllChats(projectId: string): ApprovalRequest | undefined {
  const projectQueue = approvalQueues.get(projectId);
  if (!projectQueue) return undefined;
  for (const chatId of Object.keys(projectQueue)) {
    const chatQueue = projectQueue[chatId];
    if (chatQueue && chatQueue.length > 0) {
      return chatQueue[0];
    }
  }
  return undefined;
}

function subscribeApproval(projectId: string, listener: Listener): () => void {
  if (!approvalListeners.has(projectId)) {
    approvalListeners.set(projectId, new Set<Listener>());
  }
  approvalListeners.get(projectId)!.add(listener);
  return () => {
    approvalListeners.get(projectId)?.delete(listener);
  };
}

export {
  queueApproval,
  dequeueApproval,
  rejectPendingApproval,
  getPendingApprovalCount,
  getFirstPendingApproval,
  getFirstPendingApprovalAcrossAllChats,
  subscribeApproval,
};
