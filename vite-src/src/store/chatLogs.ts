import { ChatMessage } from "../types/chat";
import {
  MSGS_DIR_NAME,
  isBackendConnected,
  getProjectDataDir,
  generateGuid,
} from "../utils/platformUtils";
import { filesystem } from "../utils/electronFs";

// --- persistence functions ---

async function _readLog(projectId: string, logId: string): Promise<ChatMessage[]> {
  if (!isBackendConnected()) return [];

  const projectDir = await getProjectDataDir(projectId);
  const msgsDir = `${projectDir}/${MSGS_DIR_NAME}`;
  const jsonlPath = `${msgsDir}/${logId}.jsonl`;

  try {
    const content = await filesystem.readFile(jsonlPath);
    if (!content.trim()) return [];

    const lines = content.trim().split("\n");
    const messages: ChatMessage[] = [];
    const seenIds = new Set<string>();
    for (const line of lines) {
      try {
        const msg = JSON.parse(line) as ChatMessage;
        if (seenIds.has(msg.id)) continue;
        seenIds.add(msg.id);
        messages.push(msg);
      } catch {
        // ignore malformed lines
      }
    }
    return messages;
  } catch {
    return [];
  }
}

async function _appendMessage(projectId: string, logId: string, message: ChatMessage): Promise<void> {
  if (!isBackendConnected()) return;

  const projectDir = await getProjectDataDir(projectId);
  const msgsDir = `${projectDir}/${MSGS_DIR_NAME}`;
  const jsonlPath = `${msgsDir}/${logId}.jsonl`;

  const line = JSON.stringify(message) + "\n";
  await filesystem.appendFile(jsonlPath, line);
}

async function _deleteLog(projectId: string, logId: string): Promise<void> {
  if (!isBackendConnected()) return;

  const projectDir = await getProjectDataDir(projectId);
  const msgsDir = `${projectDir}/${MSGS_DIR_NAME}`;
  const jsonlPath = `${msgsDir}/${logId}.jsonl`;

  try {
    await filesystem.remove(jsonlPath);
  } catch (err) {
    console.error("chatLogsStore: failed to delete log", err);
  }
}

async function _replaceLog(projectId: string, logId: string, messages: ChatMessage[]): Promise<void> {
  if (!isBackendConnected()) return;

  const projectDir = await getProjectDataDir(projectId);
  const msgsDir = `${projectDir}/${MSGS_DIR_NAME}`;
  const jsonlPath = `${msgsDir}/${logId}.jsonl`;

  const content = messages.map(m => JSON.stringify(m)).join("\n") + (messages.length > 0 ? "\n" : "");
  await filesystem.writeFile(jsonlPath, content);
}

// --- store ---

type Listener = () => void;

interface ChatLogState {
  logs: Map<string, ChatMessage[]>;
  pendingMessages: Map<string, ChatMessage>;
  isLoaded: boolean;
}

interface ChatLogsStore {
  getLog(projectId: string, logId: string): ChatMessage[] | undefined;
  load(projectId: string, logId: string): Promise<void>;
  appendMessage(projectId: string, logId: string, message: ChatMessage): Promise<void>;
  createLog(projectId: string): Promise<string>;
  reserveLog(projectId: string, logId: string): Promise<void>;
  deleteLog(projectId: string, logId: string): Promise<void>;
  replaceLog(projectId: string, logId: string, messages: ChatMessage[]): Promise<void>;
  subscribe(projectId: string, logId: string, listener: Listener): () => void;
  setPendingMessage(projectId: string, logId: string, message: ChatMessage): void;
  updatePendingMessage(projectId: string, logId: string, message: ChatMessage): void;
  clearPendingMessage(projectId: string, logId: string): void;
  getPendingMessage(projectId: string, logId: string): ChatMessage | undefined;
}

const state = new Map<string, ChatLogState>();
const listeners = new Map<string, Map<string, Set<Listener>>>();

function getListeners(projectId: string, logId: string): Set<Listener> {
  const projectListeners = listeners.get(projectId);
  if (!projectListeners) {
    const newMap = new Map<string, Set<Listener>>();
    newMap.set(logId, new Set<Listener>());
    listeners.set(projectId, newMap);
    return newMap.get(logId)!;
  }
  if (!projectListeners.has(logId)) {
    projectListeners.set(logId, new Set<Listener>());
  }
  return projectListeners.get(logId)!;
}

function dispatch(projectId: string, logId: string) {
  const set = listeners.get(projectId)?.get(logId);
  if (!set) return;
  for (const listener of set) {
    listener();
  }
}

const chatLogsStore: ChatLogsStore = {
  getLog(projectId: string, logId: string): ChatMessage[] | undefined {
    const projectState = state.get(projectId);
    if (!projectState) return undefined;
    const messages = projectState.logs.get(logId);
    if (!messages) return undefined;

    const pending = projectState.pendingMessages.get(logId);
    if (!pending) return messages;

    const hasPending = messages.some((m) => m.id === pending.id);
    if (hasPending) return messages;

    return [...messages, pending];
  },

  async load(projectId: string, logId: string) {
    const projectState = state.get(projectId);
    if (projectState?.logs.has(logId)) return;

    const messages = await _readLog(projectId, logId);
    const current = state.get(projectId);
    const logs = current?.logs || new Map<string, ChatMessage[]>();
    const pendingMessages = current?.pendingMessages || new Map<string, ChatMessage>();
    logs.set(logId, messages);
    state.set(projectId, { logs, pendingMessages, isLoaded: true });
    dispatch(projectId, logId);
  },

  async appendMessage(projectId, logId, message) {
    await _appendMessage(projectId, logId, message);

    const projectState = state.get(projectId);
    if (projectState) {
      const messages = projectState.logs.get(logId);
      if (messages) {
        const next = [...messages, message];
        const logs = new Map(projectState.logs);
        logs.set(logId, next);
        const pendingMessages = new Map(projectState.pendingMessages);
        if (pendingMessages.get(logId)?.id === message.id) {
          pendingMessages.delete(logId);
        }
        state.set(projectId, { logs, pendingMessages, isLoaded: true });
        dispatch(projectId, logId);
      }
    }
  },

  async createLog(projectId: string): Promise<string> {
    const logId = generateGuid();
    await this.reserveLog(projectId, logId);
    return logId;
  },

  async reserveLog(projectId: string, logId: string): Promise<void> {

    if (isBackendConnected()) {
      try {
        const projectDir = await getProjectDataDir(projectId);
        const msgsDir = `${projectDir}/${MSGS_DIR_NAME}`;
        await filesystem.writeFile(`${msgsDir}/${logId}.jsonl`, "");
      } catch (err) {
        console.error("chatLogsStore: failed to create log file", err);
        throw err;
      }
    }

    const current = state.get(projectId);
    const logs = current?.logs || new Map<string, ChatMessage[]>();
    const pendingMessages = current?.pendingMessages || new Map<string, ChatMessage>();
    logs.set(logId, []);
    state.set(projectId, { logs, pendingMessages, isLoaded: true });
    dispatch(projectId, logId);
  },

  async deleteLog(projectId: string, logId: string) {
    await _deleteLog(projectId, logId);

    const projectState = state.get(projectId);
    if (projectState) {
      const logs = new Map(projectState.logs);
      const pendingMessages = new Map(projectState.pendingMessages);
      pendingMessages.delete(logId);
      logs.delete(logId);
      state.set(projectId, { logs, pendingMessages, isLoaded: true });
    }
    listeners.get(projectId)?.delete(logId);
  },

  async replaceLog(projectId: string, logId: string, messages: ChatMessage[]) {
    await _replaceLog(projectId, logId, messages);

    const projectState = state.get(projectId);
    if (projectState) {
      const logs = new Map(projectState.logs);
      const pendingMessages = new Map(projectState.pendingMessages);
      pendingMessages.delete(logId);
      logs.set(logId, messages);
      state.set(projectId, { logs, pendingMessages, isLoaded: true });
      dispatch(projectId, logId);
    }
  },

  subscribe(projectId: string, logId: string, listener: Listener) {
    getListeners(projectId, logId).add(listener);
    return () => {
      listeners.get(projectId)?.get(logId)?.delete(listener);
    };
  },

setPendingMessage(projectId: string, logId: string, message: ChatMessage) {
    const projectState = state.get(projectId);
    if (!projectState) return;
    const pendingMessages = new Map(projectState.pendingMessages);
    pendingMessages.set(logId, message);
    state.set(projectId, { logs: new Map(projectState.logs), pendingMessages, isLoaded: true });
    dispatch(projectId, logId);
  },

  updatePendingMessage(projectId: string, logId: string, message: ChatMessage) {
    const projectState = state.get(projectId);
    if (!projectState) return;
    const pendingMessages = new Map(projectState.pendingMessages);
    pendingMessages.set(logId, message);
    state.set(projectId, { logs: new Map(projectState.logs), pendingMessages, isLoaded: true });
    dispatch(projectId, logId);
  },

  clearPendingMessage(projectId: string, logId: string) {
    const projectState = state.get(projectId);
    if (!projectState) return;
    const pendingMessages = new Map(projectState.pendingMessages);
    pendingMessages.delete(logId);
    state.set(projectId, { logs: new Map(projectState.logs), pendingMessages, isLoaded: true });
    dispatch(projectId, logId);
  },

  getPendingMessage(projectId: string, logId: string): ChatMessage | undefined {
    return state.get(projectId)?.pendingMessages.get(logId);
  },
};

export { chatLogsStore };
