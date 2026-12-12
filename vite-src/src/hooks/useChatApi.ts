import { useState, useCallback, useRef, useEffect } from "react";
import { ChatMessage, ImageAttachment, LLMStats, ProjectMeta, ToolCall, Agent, ReasoningEffort } from "../types/chat";
import { ResolvedServerSettings } from "./useChatSettings";
import { runQuery } from "./useLLMQuery";
import { buildApiMessages, makeApiCall, mergeStats, parseSSEChunk, makeSilentApiCall } from "../utils/llmApi";

import { chatStore } from "../store/chats";
import { chatLogsStore } from "../store/chatLogs";
import { statsStore } from "../store/stats";
import { executeToolCall, filterToAvailableTools, getAvailableTools, executeCustomTool, findCustomTool, getCustomToolDefinitions } from "../tools";
import { FlowCustomTool } from "../types/chat";
import { EXECUTE_SUBAGENT_TOOL_NAME } from "../tools/executeSubagent";
import { emit, FeedbackPayload } from "../contexts";

interface ChatMessageWithToolCalls extends Omit<ChatMessage, "toolCalls"> {
  toolCalls?: ToolCall[];
}

interface ToolCallLoopOptions {
  settings: ResolvedServerSettings;
  systemPrompt: string;
  model: string;
  toolNames: string[];
  folderPath?: string;
  initialMessages: ChatMessage[];
  signal?: AbortSignal;
  projectId?: string;
  chatId?: string;
  logId?: string;
  isSubagent?: boolean;
  isMainLog?: boolean;
  agentId?: string;
  agent?: Agent;
  allAgents?: Agent[];
  reasoningEffort?: ReasoningEffort;
  customTools?: FlowCustomTool[];
  enabledToolNames?: string[];
  onChatUpdated?: () => void;
  onValidate?: (projectId: string, chatId: string, logId: string, payload: FeedbackPayload) => Promise<number | string | void>;
  onFinish?: () => void;
  onSuggestionsGenerated?: (suggestions: string[]) => void;
  onUserMessageAccepted?: () => void;
}

interface ToolCallLoopResult {
  finalMessage: ChatMessageWithToolCalls;
  allMessages: ChatMessage[];
  stats: LLMStats | null;
}

const activeToolCallLoops = new Map<string, AbortController>();

export function isToolCallLoopRunning(projectId: string, logId: string): boolean {
  return activeToolCallLoops.has(JSON.stringify([projectId, logId]));
}

export async function runToolCallLoop(options: ToolCallLoopOptions): Promise<ToolCallLoopResult> {
  const { projectId, logId } = options;
  if (!projectId || !logId) return runToolCallLoopImpl(options);
  const key = JSON.stringify([projectId, logId]);
  if (activeToolCallLoops.has(key)) {
    throw new Error("This chat thread is already processing a message");
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  activeToolCallLoops.set(key, controller);
  try {
    if (controller.signal.aborted) throw new DOMException("The operation was aborted", "AbortError");
    return await runToolCallLoopImpl({ ...options, signal: controller.signal });
  } finally {
    options.signal?.removeEventListener("abort", abort);
    chatLogsStore.clearPendingMessage(projectId, logId);
    activeToolCallLoops.delete(key);
  }
}

async function runToolCallLoopImpl(options: ToolCallLoopOptions): Promise<ToolCallLoopResult> {
  const {
    settings,
    systemPrompt,
    model,
    toolNames,
    folderPath,
    initialMessages,
    signal,
    projectId,
    chatId,
    logId,
    isSubagent,
    isMainLog,
    agentId,
    agent,
    allAgents,
    reasoningEffort,
    customTools,
    enabledToolNames,
    onChatUpdated,
    onValidate,
    onFinish,
    onSuggestionsGenerated,
    onUserMessageAccepted,
  } = options;

  const standardTools = await filterToAvailableTools(toolNames, folderPath, agent, allAgents, enabledToolNames);
  const customToolDefs = customTools ? getCustomToolDefinitions({ tools: customTools }) : [];
  const tools = [...standardTools, ...customToolDefs];

  const allAssistantMessages: ChatMessageWithToolCalls[] = [];
  let hasMoreToolCalls = true;
  let round = 0;
  const MAX_TOOL_ROUNDS = settings.maxToolRounds > 0 ? settings.maxToolRounds : 200;
  const persistedMessageIds = new Set<string>();
  const requestStartTime = Date.now();

  // First message is the user message, persist it
  const userMessage = initialMessages[initialMessages.length - 1];
  if (round === 0 && projectId && logId && userMessage) {
    await chatLogsStore.appendMessage(projectId, logId, userMessage);
    persistedMessageIds.add(userMessage.id);
  }
  onUserMessageAccepted?.();

  const { messages: initialApiMessages } = await buildApiMessages(initialMessages, systemPrompt, tools);
  let currentApiMessages = initialApiMessages;

  if (projectId && logId) {
    chatLogsStore.setPendingMessage(projectId, logId, {
      id: crypto.randomUUID(),
      role: "assistant",
      content: "",
      timestamp: Date.now(),
      toolCalls: [],
    });
  }

  const updatePendingMessage = (
    messageId: string,
    content: string,
    toolCalls?: ToolCall[],
    role?: ChatMessage["role"],
    toolCallId?: string,
    reasoningContent?: string,
  ) => {
    if (!projectId || !logId || role === "tool") return;
    const pending = chatLogsStore.getPendingMessage(projectId, logId);
    const baseMessage = pending?.id === messageId ? pending : { id: messageId, timestamp: Date.now() };
    chatLogsStore.updatePendingMessage(projectId, logId, {
      ...baseMessage,
      role: role ?? "assistant",
      content,
      reasoningContent,
      toolCalls: toolCalls ?? [],
      toolCallId,
    } as ChatMessage);
  };

  while (hasMoreToolCalls && round < MAX_TOOL_ROUNDS) {
    const { stream: roundStream } = await makeApiCall(
      settings,
      currentApiMessages,
      model,
      tools,
      signal,
      isSubagent,
      reasoningEffort
    );

    const assistantId = crypto.randomUUID();
    const accumulated: string[] = [];
    const accumulatedReasoning: string[] = [];
    let parsedStats: LLMStats | null = null;
    const toolCallsMap = new Map<number, { id: string; name: string; args: string }>();

    updatePendingMessage(assistantId, "", [], "assistant");

    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await roundStream.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      const parts = buffer.split("\n\n");
      buffer = parts.pop() || "";

      for (const part of parts) {
        const result = parseSSEChunk(part);

        if (result.text) {
          accumulated.push(result.text);
        }
        if (result.reasoningText) {
          accumulatedReasoning.push(result.reasoningText);
        }
        updatePendingMessage(assistantId, accumulated.join(""), Array.from(toolCallsMap.entries())
          .filter(([, call]) => call.id && call.name)
          .map(([, call]) => ({ id: call.id, name: call.name, arguments: call.args })),
          "assistant",
          undefined,
          accumulatedReasoning.join(""));
        parsedStats = mergeStats(parsedStats, result.stats);

        for (const call of result.toolCalls) {
          const existing = toolCallsMap.get(call.index);
          if (existing) {
            if (call.id) existing.id = call.id;
            if (call.name) existing.name = call.name;
            if (call.args) existing.args += call.args;
          } else {
            toolCallsMap.set(call.index, { id: call.id, name: call.name, args: call.args });
          }
        }
      }
    }

    // Process remaining buffer
    if (buffer.trim()) {
      const result = parseSSEChunk(buffer);

      if (result.text) {
        accumulated.push(result.text);
      }
      if (result.reasoningText) {
        accumulatedReasoning.push(result.reasoningText);
      }
      parsedStats = mergeStats(parsedStats, result.stats);

      for (const call of result.toolCalls) {
        const existing = toolCallsMap.get(call.index);
        if (existing) {
          if (call.id) existing.id = call.id;
          if (call.name) existing.name = call.name;
          if (call.args) existing.args += call.args;
        } else {
          toolCallsMap.set(call.index, { id: call.id, name: call.name, args: call.args });
        }
      }
    }

    const toolCalls: ToolCall[] = Array.from(toolCallsMap.entries())
      .filter(([, call]) => call.id && call.name)
      .map(([, call]) => ({
        id: call.id,
        name: call.name,
        arguments: call.args,
        logId: call.name === EXECUTE_SUBAGENT_TOOL_NAME ? crypto.randomUUID() : undefined,
      }));

    const assistantMessage: ChatMessageWithToolCalls = {
      id: assistantId,
      role: "assistant",
      content: accumulated.join(""),
      reasoningContent: accumulatedReasoning.join("") || undefined,
      timestamp: Date.now(),
    };

    if (parsedStats) {
      assistantMessage.stats = { ...parsedStats, timeMs: Date.now() - requestStartTime };
    }

    // Record stats for this API call
    if (parsedStats && projectId && chatId && logId) {
      statsStore.appendEntry(
        projectId,
        chatId,
        logId,
        parsedStats.model,
        agentId || "",
        parsedStats.promptTokens,
        parsedStats.completionTokens,
        parsedStats.totalTokens,
        parsedStats.timeMs,
        parsedStats.cacheN,
        parsedStats.promptN,
        parsedStats.promptMs,
        parsedStats.promptPerTokenMs,
        parsedStats.promptPerSecond,
        parsedStats.predictedN,
        parsedStats.predictedMs,
        parsedStats.predictedPerTokenMs,
        parsedStats.predictedPerSecond,
      ).catch(() => {});
    }

    if (toolCalls.length > 0) {
      assistantMessage.toolCalls = toolCalls;
    }

    allAssistantMessages.push(assistantMessage);

    if (toolCalls.length === 0) {
      hasMoreToolCalls = false;
    } else {
      const toolResults: ChatMessage[] = [];

      // Create partial tool result messages before executing tool calls
      for (const tc of toolCalls) {
        const toolResultMessage: ChatMessage = {
          id: crypto.randomUUID(),
          role: "tool",
          content: "",
          timestamp: Date.now(),
          toolCallId: tc.id,
        };
        toolResults.push(toolResultMessage);

        updatePendingMessage(toolResultMessage.id, toolResultMessage.content ?? "", [], "tool", toolResultMessage.toolCallId);
      }

      updatePendingMessage(assistantId, assistantMessage.content ?? "", toolCalls, "assistant");

      // Execute tool calls and update results
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i];
        let args: object = {};
        try {
          args = JSON.parse(tc.arguments);
        } catch {
          args = { raw: tc.arguments };
        }

        const executionStartTime = Date.now();
        const toolContext = {
          folderPath,
          projectId,
          chatId,
          logId,
          settings,
          onChatUpdated,
          showFeedback: onValidate,
          customTools,
        };
        let result: { callId: string; content: string; isError?: boolean };
        if (customTools) {
          const customTool = findCustomTool({ tools: customTools }, tc.name);
          if (customTool) {
            result = await executeCustomTool(customTool, args, toolContext);
          } else {
            result = await executeToolCall(tc.name, tc, args, toolContext);
          }
        } else {
          result = await executeToolCall(tc.name, tc, args, toolContext);
        }

        // Update the tool result message with actual content
        const toolResultMessage = toolResults[i];
        toolResultMessage.content = result.content;
        toolResultMessage.toolExecutionMs = Date.now() - executionStartTime;
        updatePendingMessage(toolResultMessage.id, result.content, [], "tool", toolResultMessage.toolCallId);
      }

      // Persist assistant message and its tool results in order
      if (projectId && logId) {
        await chatLogsStore.appendMessage(projectId, logId, assistantMessage);
        persistedMessageIds.add(assistantMessage.id);
        for (const tr of toolResults) {
          await chatLogsStore.appendMessage(projectId, logId, tr);
          persistedMessageIds.add(tr.id);
        }
      }

      // Build next API call with assistant message and tool results appended
      currentApiMessages = [...currentApiMessages, {
        role: "assistant" as const,
        content: assistantMessage.content || null,
        tool_calls: assistantMessage.toolCalls?.map((tc) => ({
          type: "function" as const,
          id: tc.id,
          function: { name: tc.name, arguments: tc.arguments },
        })),
      }, ...toolResults.map((tr) => ({
        role: "tool" as const,
        tool_call_id: tr.toolCallId,
        content: tr.content,
      }))];

      round++;
    }
  }

  // The last assistant message is the final response
  const finalAssistantMessage = allAssistantMessages[allAssistantMessages.length - 1];

  // Persist any remaining assistant messages
  if (projectId && logId) {
    for (const msg of allAssistantMessages) {
      if (persistedMessageIds.has(msg.id)) continue;
      await chatLogsStore.appendMessage(projectId, logId, msg);
    }
  }

  const allMessages = [...initialMessages, ...allAssistantMessages];
  for (const am of allAssistantMessages) {
    if (am.toolCalls?.length) {
      // tool result messages are appended after each assistant round
    }
  }

  // Generate follow-up suggestions for primary agent (non-subagent) responses
  if (!settings.disableSuggestedFollowUps && !isSubagent && isMainLog && onSuggestionsGenerated && projectId && chatId && logId) {
    generateSuggestions({
      settings,
      model,
      initialMessages,
      assistantMessage: finalAssistantMessage,
      onSuggestionsGenerated,
    }).catch((error) => {
      console.debug('Suggestion generation failed:', error);
    });
  }

  onFinish?.();

  return { finalMessage: finalAssistantMessage, allMessages, stats: finalAssistantMessage.stats || null };
}

async function generateSuggestions(options: {
  settings: ResolvedServerSettings;
  model: string;
  initialMessages: ChatMessage[];
  assistantMessage: ChatMessageWithToolCalls;
  onSuggestionsGenerated: (suggestions: string[]) => void;
}): Promise<void> {
  const { settings, model, initialMessages, assistantMessage, onSuggestionsGenerated } = options;

  // Build API messages with conversation history, excluding the last assistant message
  // (which is the response we're generating suggestions for)
  const messagesWithoutLastAssistant = initialMessages.slice(0, -1);
  const { messages: apiMessages } = await buildApiMessages(messagesWithoutLastAssistant, undefined);

  // Add the assistant's final response
  const apiMessagesWithResponse = [...apiMessages, {
    role: "assistant" as const,
    content: assistantMessage.content || null,
  }];

  // Create a follow-up prompt asking for suggestions
  const suggestionsPrompt: ChatMessage = {
    id: crypto.randomUUID(),
    role: "user" as const,
    content: "Based on the conversation above, suggest up to 4 concise follow-up prompts the user might want to try. Each suggestion should be a complete, actionable prompt. Return ONLY the suggestions, one per line, numbered 1-4. Do not include any other text or explanations.",
    timestamp: Date.now(),
  };

  const fullApiMessages = [...apiMessagesWithResponse, {
    role: "user" as const,
    content: suggestionsPrompt.content,
  }];

  try {
    const response = await makeSilentApiCall(
      settings,
      fullApiMessages,
      model,
      undefined,
      undefined,
      false,
      'none' // No thinking for suggestions
    );

    // Parse the response into suggestions
    const parsedSuggestions = parseSuggestions(response);
    if (parsedSuggestions.length > 0) {
      onSuggestionsGenerated(parsedSuggestions);
    }
  } catch {
    // Silently ignore suggestion generation failures
  }
}

function parseSuggestions(response: string): string[] {
  if (!response || !response.trim()) return [];

  const lines = response
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);

  // Extract numbered suggestions (1., 2., etc.)
  const suggestions: string[] = [];
  for (const line of lines) {
    const match = line.match(/^\d+[.)]\s+(.+)$/);
    if (match) {
      const suggestion = match[1].trim();
      if (suggestion.length > 0 && suggestion.length < 500) {
        suggestions.push(suggestion);
      }
    } else if (line.length > 10 && line.length < 500 && !line.startsWith('```') && /^[A-Z]/.test(line)) {
      // If no numbered format, only treat lines as suggestions if they:
      // - Start with uppercase (sentence case)
      // - Are at least 10 characters (filter out short fragments)
      // - Are not code blocks
      suggestions.push(line);
    }
  }

  // Limit to 4 suggestions
  return suggestions.slice(0, 4);
}

export function useChatApi(
  settings: ResolvedServerSettings,
  chatId?: string,
  projectId?: string,
  projectMeta?: ProjectMeta,
  agentSystemPrompt?: string,
  onTitleGenerated?: (chatId: string, name: string) => void,
  folderPath?: string,
  logId?: string,
  onChatUpdated?: () => void,
  agentId?: string,
  allAgents?: Agent[],
  onValidate?: (projectId: string, chatId: string, logId: string, payload: import("../contexts").FeedbackPayload) => Promise<number | string | void>,
  reasoningEffort?: ReasoningEffort,
  customTools?: FlowCustomTool[],
  enabledToolNames?: string[],
  isMainLog?: boolean,
  onSuggestionsGenerated?: (suggestions: string[]) => void,
) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);
  const loadRequestIdRef = useRef(0);
  const prevChatIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (projectId && chatId) {
      const loadAndSet = (targetLogId: string, requestId: number) => {
        chatLogsStore.load(projectId, targetLogId).then(() => {
          if (requestId !== loadRequestIdRef.current) return;
          const msgs = chatLogsStore.getLog(projectId, targetLogId) || [];
          setMessages(msgs);
        });
      };
      const requestId = ++loadRequestIdRef.current;
      if (logId) {
        loadAndSet(logId, requestId);
      } else {
        chatStore.load(projectId).then(() => {
          if (requestId !== loadRequestIdRef.current) return;
          const resolvedLogId = chatStore.getLogId(projectId, chatId);
          loadAndSet(resolvedLogId, requestId);
        });
      }

      const targetLogId = logId || (chatStore.getLogId(projectId, chatId) ?? "");
      const unsubscribe = chatLogsStore.subscribe(projectId, targetLogId, () => {
        const msgs = chatLogsStore.getLog(projectId, targetLogId) || [];
        setMessages(msgs);
      });
      return unsubscribe;
    } else if (prevChatIdRef.current) {
      // Chat became invalid (projectId or chatId is now falsy)
      setMessages([]);
    }
    prevChatIdRef.current = chatId || null;
  }, [projectId, chatId, logId]);

  const generateTitle = useCallback(
    async (userContent: string, model: string) => {
      if (!projectId || !chatId) return;

      try {
        await chatStore.load(projectId);
        const metas = chatStore.getChatMetas(projectId);
        const meta = metas.find((m) => m.id === chatId);
        if (!meta?.queriesLogId) return;

        const titlePrompt = "Generate a 2-4 word title for this conversation based on the previous prompt. Do not act on the previous prompt Respond with ONLY the title, nothing else.";
        const messages: ChatMessage[] = [
          {
            id: crypto.randomUUID(),
            role: "user",
            content: userContent,
            timestamp: Date.now(),
          },
          {
            id: crypto.randomUUID(),
            role: "user",
            content: titlePrompt,
            timestamp: Date.now(),
          },
        ];

        const result = await runQuery(messages, {
          settings,
          projectId,
          chatId,
          model,
        });

        if (!result) return;

        const title = result.finalMessage.content?.trim();
        if (!title) return;

        await chatStore.updateChatMeta(projectId, chatId, { name: title });
        onTitleGenerated?.(chatId, title);
      } catch {
        // silently ignore title generation failures
      }
    },
    [projectId, chatId, settings, onTitleGenerated]
  );

  const sendMessage = useCallback(
    async (content: string, modelId: string, originalContent?: string, attachments?: ImageAttachment[], onUserMessageAccepted?: () => void) => {
      const effectiveModel = modelId;
      const userMessage: ChatMessage = {
        id: crypto.randomUUID(),
        role: "user",
        content,
        timestamp: Date.now(),
        originalContent: originalContent || undefined,
        attachments: attachments?.length ? attachments : undefined,
      };

      setIsLoading(true);

      try {
        const resolvedAgentId = agentId || "builtin:default";
        const agent = allAgents?.find((a) => a.id === resolvedAgentId);

        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;

        const systemPrompt = agentSystemPrompt || projectMeta?.systemPrompt || settings.systemPrompt;
        const model = effectiveModel || projectMeta?.defaultModel || settings.defaultModel;

        // Generate title before kicking off the agent (only for first message)
        if (messagesRef.current.length === 0 && projectId && chatId) {
          const titleModel = modelId || projectMeta?.defaultModel || settings.defaultModel;
          generateTitle(originalContent || content || "Image", titleModel).catch(() => {});
        }

        // Include userMessage since setMessages is async and messages state is stale
        const allMessagesForApi = [...messagesRef.current, userMessage];

        const resolvedTools = await getAvailableTools(folderPath, agent, allAgents, enabledToolNames);

        const toolCallResult = await runToolCallLoop({
          settings,
          systemPrompt,
          model,
          toolNames: resolvedTools.map(t => t.function.name),
          folderPath,
          initialMessages: allMessagesForApi,
          signal: controller.signal,
          projectId,
          chatId,
          logId,
          isMainLog,
          agentId: resolvedAgentId,
          agent,
          allAgents,
          reasoningEffort,
          customTools,
          enabledToolNames,
          onChatUpdated,
          onValidate,
          onSuggestionsGenerated,
          onUserMessageAccepted,
        });

        return toolCallResult.finalMessage;

      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          return;
        }
        const errorMessage: ChatMessage = {
          id: crypto.randomUUID(),
          role: "assistant",
          content: error instanceof Error ? error.message : "Unknown error occurred",
          timestamp: Date.now(),
        };
        setMessages((prev) => [...prev, errorMessage]);
        return undefined;
      } finally {
        setIsLoading(false);
      }
    },
    [settings, projectId, chatId, projectMeta, agentSystemPrompt, generateTitle, folderPath, agentId, onValidate, customTools, enabledToolNames, allAgents, logId, onChatUpdated, reasoningEffort, isMainLog, onSuggestionsGenerated]
  );

  const stopGeneration = useCallback(() => {
    abortRef.current?.abort();
    if (projectId && logId) {
      activeToolCallLoops.get(JSON.stringify([projectId, logId]))?.abort();
    }
    setIsLoading(false);
    // Also abort any active workflow hooks
    emit("abortWorkflow");
  }, [projectId, logId]);

  return {
    messages,
    isLoading,
    sendMessage,
    stopGeneration,
    setMessages,
  };
}
