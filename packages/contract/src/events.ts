/** 契约版本号，服务端与前端共用。 */
export const CONTRACT_VERSION = 2 as const;

export type RunEventType =
  | 'run_start'
  | 'step_start'
  | 'thinking_delta'
  | 'text_delta'
  | 'tool_start'
  | 'tool_end'
  | 'step_end'
  | 'run_end'
  | 'run_error';

export interface ToolCallWire {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultWire {
  callId: string;
  content: string;
  isError: boolean;
}

export interface UsageWire {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

export interface RunEventPayloadMap {
  run_start: Record<string, never>;
  step_start: { step: number };
  thinking_delta: { text: string };
  text_delta: { text: string };
  tool_start: { call: ToolCallWire };
  tool_end: { call: ToolCallWire; result: ToolResultWire };
  step_end: { step: number };
  run_end: {
    reason: 'completed' | 'max_steps' | 'max_tokens' | 'empty_output';
    usage?: UsageWire;
  };
  run_error: { code: string; message: string };
}

/** SSE 数据事件信封；`seq` 在单次 run 内从 1 开始严格递增。 */
export interface RunEventEnvelope<T extends RunEventType = RunEventType> {
  v: typeof CONTRACT_VERSION;
  seq: number;
  runId: string;
  sessionId: string;
  type: T;
  payload: RunEventPayloadMap[T];
  ts: string;
}

export type AnyRunEventEnvelope = {
  [K in RunEventType]: RunEventEnvelope<K>;
}[RunEventType];

/** 放宽 `run_end.reason` 的 `run_end` 信封：用于前向兼容未知结束原因。 */
export type WidenedRunEndEnvelope = Omit<
  Extract<AnyRunEventEnvelope, { type: 'run_end' }>,
  'payload'
> & {
  payload: Omit<RunEventPayloadMap['run_end'], 'reason'> & { reason: string };
};

/** 宽松事件分类结果：生产端严格校验与前端前向兼容分类分离。 */
export type RunEventClassification =
  | { kind: 'valid'; event: AnyRunEventEnvelope }
  | { kind: 'unknown_type'; type: string }
  | { kind: 'unknown_run_end_reason'; event: WidenedRunEndEnvelope }
  | { kind: 'invalid'; message: string };

/** 心跳为 SSE 注释行，不参与 seq 计数。 */
export const SSE_HEARTBEAT_FRAME = ': ping\n\n';

export function encodeSseEvent(envelope: RunEventEnvelope): string {
  return `event: ${envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

export function createRunEventEnvelope<T extends RunEventType>(input: {
  seq: number;
  runId: string;
  sessionId: string;
  type: T;
  payload: RunEventPayloadMap[T];
  ts?: string;
}): RunEventEnvelope<T> {
  return {
    v: CONTRACT_VERSION,
    seq: input.seq,
    runId: input.runId,
    sessionId: input.sessionId,
    type: input.type,
    payload: input.payload,
    ts: input.ts ?? new Date().toISOString(),
  };
}
