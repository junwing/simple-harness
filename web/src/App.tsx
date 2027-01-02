import { useEffect, useRef, useState } from 'react';
import type { MetaResponse, SessionSummary, UserInfo } from '@harness/web-contract';
import type { AnyRunEventEnvelope, WidenedRunEndEnvelope } from '@harness/web-contract';
import { api, readCookie, runUrl } from './api/client.ts';
import { streamRun } from './api/sse.ts';
import { Composer } from './components/Composer.tsx';
import { LoginPage } from './components/LoginPage.tsx';
import { MessageList } from './components/MessageList.tsx';
import { SessionList } from './components/SessionList.tsx';
import {
  describeRequestError,
  isAbortError,
  isConflict,
  isUnauthorized,
} from './errors.ts';
import type {
  DisplayMessage,
  RunState,
  SessionMessagesState,
  ToolCardState,
} from './types.ts';
import { buildDisplayMessages } from './utils/display.ts';

type BootState = 'loading' | 'ready' | 'login';

const FLUSH_INTERVAL_MS = 50;

function updateToolCard(
  tools: ToolCardState[],
  call: ToolCardState['call'],
  updater: (existing: ToolCardState | undefined) => ToolCardState,
): ToolCardState[] {
  const index = tools.findIndex((item) => item.call.id === call.id);
  if (index === -1) {
    return [...tools, updater(undefined)];
  }
  return tools.map((item, itemIndex) => (itemIndex === index ? updater(item) : item));
}

export function App() {
  const [boot, setBoot] = useState<BootState>('loading');
  const [user, setUser] = useState<UserInfo | null>(null);
  const [meta, setMeta] = useState<MetaResponse | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messagesBySession, setMessagesBySession] = useState<
    Record<string, SessionMessagesState>
  >({});
  const [runs, setRuns] = useState<Record<string, RunState>>({});
  const [creating, setCreating] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);

  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const pendingTextRef = useRef<Map<string, string>>(new Map());
  const flushTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const streamMessageIdRef = useRef<Map<string, string>>(new Map());

  const clearFlushTimer = (sessionId: string) => {
    const timer = flushTimersRef.current.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      flushTimersRef.current.delete(sessionId);
    }
  };

  const applyAssistantUpdate = (
    sessionId: string,
    updater: (message: DisplayMessage) => DisplayMessage,
  ) => {
    const assistantId = streamMessageIdRef.current.get(sessionId);
    if (assistantId === undefined) {
      return;
    }
    setMessagesBySession((previous) => {
      const current = previous[sessionId];
      if (current === undefined) {
        return previous;
      }
      let changed = false;
      const messages = current.messages.map((message) => {
        if (message.id !== assistantId) {
          return message;
        }
        changed = true;
        return updater(message);
      });
      if (!changed) {
        return previous;
      }
      return { ...previous, [sessionId]: { ...current, messages } };
    });
  };

  const flushSessionText = (sessionId: string) => {
    clearFlushTimer(sessionId);
    const pending = pendingTextRef.current.get(sessionId);
    if (pending === undefined || pending === '') {
      return;
    }
    pendingTextRef.current.set(sessionId, '');
    applyAssistantUpdate(sessionId, (message) => ({
      ...message,
      text: message.text + pending,
    }));
  };

  const scheduleFlush = (sessionId: string) => {
    if (flushTimersRef.current.has(sessionId)) {
      return;
    }
    const timer = setTimeout(() => {
      flushTimersRef.current.delete(sessionId);
      flushSessionText(sessionId);
    }, FLUSH_INTERVAL_MS);
    flushTimersRef.current.set(sessionId, timer);
  };

  const markAssistantDone = (sessionId: string) => {
    applyAssistantUpdate(sessionId, (message) =>
      message.pending === true ? { ...message, pending: false } : message,
    );
  };

  const abortAllRuns = () => {
    for (const controller of controllersRef.current.values()) {
      controller.abort();
    }
    controllersRef.current.clear();
    for (const timer of flushTimersRef.current.values()) {
      clearTimeout(timer);
    }
    flushTimersRef.current.clear();
    pendingTextRef.current.clear();
    streamMessageIdRef.current.clear();
  };

  const resetToLogin = () => {
    abortAllRuns();
    setUser(null);
    setMeta(null);
    setSessions([]);
    setActiveSessionId(null);
    setMessagesBySession({});
    setRuns({});
    setBoot('login');
  };

  const handleAuthFailure = (error: unknown): boolean => {
    if (isUnauthorized(error)) {
      resetToLogin();
      return true;
    }
    return false;
  };

  useEffect(() => {
    let cancelled = false;
    const bootApp = async () => {
      try {
        const meResponse = await api.me();
        if (cancelled) {
          return;
        }
        const [metaResponse, sessionsResponse] = await Promise.all([
          api.meta(),
          api.listSessions(),
        ]);
        if (cancelled) {
          return;
        }
        setUser(meResponse.user);
        setMeta(metaResponse);
        setSessions(sessionsResponse.sessions);
        setBoot('ready');
      } catch (error) {
        if (cancelled) {
          return;
        }
        if (isUnauthorized(error)) {
          setBoot('login');
          return;
        }
        setGlobalError(describeRequestError(error));
        setBoot('login');
      }
    };
    void bootApp();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(
    () => () => {
      for (const controller of controllersRef.current.values()) {
        controller.abort();
      }
      for (const timer of flushTimersRef.current.values()) {
        clearTimeout(timer);
      }
    },
    [],
  );

  const refreshSessions = async () => {
    try {
      const response = await api.listSessions();
      setSessions(response.sessions);
    } catch (error) {
      handleAuthFailure(error);
    }
  };

  const handleLogin = async (username: string, password: string) => {
    const response = await api.login(username, password);
    const [metaResponse, sessionsResponse] = await Promise.all([
      api.meta(),
      api.listSessions(),
    ]);
    setUser(response.user);
    setMeta(metaResponse);
    setSessions(sessionsResponse.sessions);
    setGlobalError(null);
    setBoot('ready');
  };

  const handleLogout = async () => {
    abortAllRuns();
    try {
      await api.logout();
    } catch {
      // 即使登出请求失败也回到登录页
    }
    resetToLogin();
  };

  const loadMessages = async (sessionId: string) => {
    setMessagesBySession((previous) => {
      const current = previous[sessionId] ?? {
        messages: [],
        truncated: false,
        loaded: false,
      };
      return {
        ...previous,
        [sessionId]: { ...current, loading: true, error: undefined },
      };
    });
    try {
      const response = await api.getMessages(sessionId);
      const messages = buildDisplayMessages(response.messages);
      setMessagesBySession((previous) => ({
        ...previous,
        [sessionId]: {
          messages,
          truncated: response.truncated,
          loaded: true,
          loading: false,
        },
      }));
      setRuns((previous) => ({
        ...previous,
        [sessionId]: {
          ...(previous[sessionId] ?? { running: false }),
          running: response.running,
        },
      }));
    } catch (error) {
      if (handleAuthFailure(error)) {
        return;
      }
      setMessagesBySession((previous) => {
        const current = previous[sessionId] ?? {
          messages: [],
          truncated: false,
          loaded: false,
        };
        return {
          ...previous,
          [sessionId]: {
            ...current,
            loading: false,
            error: describeRequestError(error),
          },
        };
      });
    }
  };

  const handleSelectSession = (sessionId: string) => {
    setActiveSessionId(sessionId);
    if (runs[sessionId]?.running === true) {
      return;
    }
    void loadMessages(sessionId);
  };

  const handleCreateSession = async () => {
    if (creating) {
      return;
    }
    setCreating(true);
    setGlobalError(null);
    try {
      const response = await api.createSession();
      setSessions((previous) => [response.session, ...previous]);
      setActiveSessionId(response.session.id);
      setMessagesBySession((previous) => ({
        ...previous,
        [response.session.id]: { messages: [], truncated: false, loaded: true },
      }));
      setRuns((previous) => ({
        ...previous,
        [response.session.id]: { running: false },
      }));
    } catch (error) {
      if (handleAuthFailure(error)) {
        return;
      }
      setGlobalError(describeRequestError(error));
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    if (!window.confirm('确认删除该会话？此操作不可恢复。')) {
      return;
    }
    setGlobalError(null);
    try {
      await api.deleteSession(sessionId);
      setSessions((previous) => previous.filter((item) => item.id !== sessionId));
      setActiveSessionId((previous) => (previous === sessionId ? null : previous));
      setMessagesBySession((previous) => {
        const next = { ...previous };
        delete next[sessionId];
        return next;
      });
      setRuns((previous) => {
        const next = { ...previous };
        delete next[sessionId];
        return next;
      });
    } catch (error) {
      if (handleAuthFailure(error)) {
        return;
      }
      setGlobalError(describeRequestError(error));
    }
  };

  const handleSend = (input: string) => {
    if (activeSessionId === null || input.trim() === '') {
      return;
    }
    const sessionId = activeSessionId;
    if (runs[sessionId]?.running === true) {
      return;
    }
    const controller = new AbortController();
    controllersRef.current.set(sessionId, controller);
    const uniqueSuffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const assistantId = `stream-assistant-${uniqueSuffix}`;
    const userId = `local-user-${uniqueSuffix}`;
    streamMessageIdRef.current.set(sessionId, assistantId);
    pendingTextRef.current.set(sessionId, '');

    setMessagesBySession((previous) => {
      const current = previous[sessionId] ?? {
        messages: [],
        truncated: false,
        loaded: true,
      };
      return {
        ...previous,
        [sessionId]: {
          ...current,
          loaded: true,
          loading: false,
          error: undefined,
          messages: [
            ...current.messages,
            { id: userId, role: 'user', text: input, tools: [] },
            {
              id: assistantId,
              role: 'assistant',
              text: '',
              tools: [],
              pending: true,
            },
          ],
        },
      };
    });
    setRuns((previous) => ({
      ...previous,
      [sessionId]: { running: true },
    }));

    const handleEvent = (event: AnyRunEventEnvelope | WidenedRunEndEnvelope) => {
      switch (event.type) {
        case 'run_start': {
          setRuns((previous) => ({
            ...previous,
            [sessionId]: {
              ...(previous[sessionId] ?? { running: true }),
              running: true,
              runId: event.runId,
            },
          }));
          break;
        }
        case 'text_delta': {
          pendingTextRef.current.set(
            sessionId,
            (pendingTextRef.current.get(sessionId) ?? '') + event.payload.text,
          );
          scheduleFlush(sessionId);
          break;
        }
        case 'tool_start': {
          flushSessionText(sessionId);
          const call = event.payload.call;
          applyAssistantUpdate(sessionId, (message) => ({
            ...message,
            tools: updateToolCard(message.tools, call, (existing) =>
              existing !== undefined ? existing : { call, status: 'running' },
            ),
          }));
          break;
        }
        case 'tool_end': {
          flushSessionText(sessionId);
          const { call, result } = event.payload;
          applyAssistantUpdate(sessionId, (message) => ({
            ...message,
            tools: updateToolCard(message.tools, call, (existing) => ({
              call,
              result,
              status: result.isError ? 'error' : 'done',
              ...(existing?.status === 'running' ? {} : {}),
            })),
          }));
          break;
        }
        case 'run_end': {
          flushSessionText(sessionId);
          setRuns((previous) => ({
            ...previous,
            [sessionId]: {
              ...(previous[sessionId] ?? { running: false }),
              running: false,
              runId: event.runId,
              runEndReason: event.payload.reason,
              ...(event.payload.usage !== undefined ? { usage: event.payload.usage } : {}),
            },
          }));
          markAssistantDone(sessionId);
          void refreshSessions();
          break;
        }
        case 'run_error': {
          flushSessionText(sessionId);
          if (event.payload.code === 'ABORTED') {
            setRuns((previous) => ({
              ...previous,
              [sessionId]: {
                ...(previous[sessionId] ?? { running: false }),
                running: false,
                cancelled: true,
              },
            }));
          } else {
            setRuns((previous) => ({
              ...previous,
              [sessionId]: {
                ...(previous[sessionId] ?? { running: false }),
                running: false,
                error: { code: event.payload.code, message: event.payload.message },
              },
            }));
          }
          markAssistantDone(sessionId);
          void refreshSessions();
          break;
        }
        default:
          break;
      }
    };

    void (async () => {
      try {
        await streamRun({
          url: runUrl(sessionId),
          input,
          csrf: readCookie('harness_csrf') ?? '',
          signal: controller.signal,
          onEvent: handleEvent,
        });
      } catch (error) {
        flushSessionText(sessionId);
        if (isAbortError(error)) {
          markAssistantDone(sessionId);
          setRuns((previous) => ({
            ...previous,
            [sessionId]: {
              ...(previous[sessionId] ?? { running: false }),
              running: false,
              cancelled: true,
              error: undefined,
            },
          }));
          void refreshSessions();
          return;
        }
        if (handleAuthFailure(error)) {
          return;
        }
        if (isConflict(error)) {
          markAssistantDone(sessionId);
          setRuns((previous) => ({
            ...previous,
            [sessionId]: {
              running: false,
              error: { code: 'RUN_IN_PROGRESS', message: describeRequestError(error) },
            },
          }));
          void loadMessages(sessionId);
          return;
        }
        markAssistantDone(sessionId);
        setRuns((previous) => ({
          ...previous,
          [sessionId]: {
            ...(previous[sessionId] ?? { running: false }),
            running: false,
            error: { code: 'ERROR', message: describeRequestError(error) },
          },
        }));
      } finally {
        clearFlushTimer(sessionId);
        pendingTextRef.current.delete(sessionId);
        if (controllersRef.current.get(sessionId) === controller) {
          controllersRef.current.delete(sessionId);
        }
        streamMessageIdRef.current.delete(sessionId);
      }
    })();
  };

  const handleStop = (sessionId: string) => {
    const controller = controllersRef.current.get(sessionId);
    if (controller !== undefined) {
      controller.abort();
      void api.cancelRun(sessionId).catch(() => undefined);
      return;
    }
    void api
      .cancelRun(sessionId)
      .then(() => {
        setRuns((previous) => ({
          ...previous,
          [sessionId]: {
            ...(previous[sessionId] ?? { running: false }),
            running: false,
            cancelled: true,
          },
        }));
      })
      .catch(() => undefined);
  };

  if (boot === 'loading') {
    return <div className="boot-screen">正在加载…</div>;
  }

  if (boot === 'login' || user === null) {
    return (
      <div className="login-shell">
        <LoginPage onLogin={handleLogin} />
        {globalError !== null && (
          <div className="global-error" role="alert">
            {globalError}
          </div>
        )}
      </div>
    );
  }

  const activeMessages = activeSessionId !== null ? messagesBySession[activeSessionId] : undefined;
  const activeRun = activeSessionId !== null ? runs[activeSessionId] : undefined;

  return (
    <div className="app-layout">
      <SessionList
        sessions={sessions}
        activeId={activeSessionId}
        runs={runs}
        creating={creating}
        onSelect={handleSelectSession}
        onCreate={() => {
          void handleCreateSession();
        }}
        onDelete={(sessionId) => {
          void handleDeleteSession(sessionId);
        }}
      />
      <main className="chat-main">
        <header className="topbar">
          <div className="topbar-left">
            <span className="app-name">Harness Web</span>
            {meta !== null && <span className="model-badge">{meta.model}</span>}
          </div>
          <div className="topbar-right">
            <span className="user-name">{user.displayName}</span>
            <button
              className="secondary-button"
              type="button"
              onClick={() => {
                void handleLogout();
              }}
            >
              退出
            </button>
          </div>
        </header>
        {globalError !== null && (
          <div className="global-error" role="alert">
            {globalError}
          </div>
        )}
        <section className="chat-body">
          {activeSessionId === null ? (
            <div className="empty-chat">请选择或新建一个会话。</div>
          ) : (
            <MessageList
              messages={activeMessages?.messages ?? []}
              run={activeRun}
              loading={activeMessages?.loading === true}
              error={activeMessages?.error}
            />
          )}
        </section>
        <Composer
          disabled={activeSessionId === null}
          running={activeRun?.running === true}
          onSend={handleSend}
          onStop={() => {
            if (activeSessionId !== null) {
              handleStop(activeSessionId);
            }
          }}
        />
      </main>
    </div>
  );
}
