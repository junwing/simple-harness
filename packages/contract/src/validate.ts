import type { ApiErrorBody, MessageWire, MessageWireContentBlock } from './api.ts';
import type {
  AnyRunEventEnvelope,
  RunEventEnvelope,
  RunEventType,
  ToolCallWire,
  ToolResultWire,
  UsageWire,
} from './events.ts';
import { CONTRACT_VERSION } from './events.ts';

const RUN_EVENT_TYPES: readonly RunEventType[] = [
  'run_start',
  'step_start',
  'text_delta',
  'tool_start',
  'tool_end',
  'step_end',
  'run_end',
  'run_error',
];

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isRunEventType(value: unknown): value is RunEventType {
  return typeof value === 'string' && (RUN_EVENT_TYPES as readonly string[]).includes(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isToolCallWire(value: unknown): value is ToolCallWire {
  return (
    isRecord(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.name) &&
    isRecord(value.input)
  );
}

function isToolResultWire(value: unknown): value is ToolResultWire {
  return (
    isRecord(value) &&
    isNonEmptyString(value.callId) &&
    typeof value.content === 'string' &&
    typeof value.isError === 'boolean'
  );
}

function isUsageWire(value: unknown): value is UsageWire {
  if (!isRecord(value)) {
    return false;
  }
  if (
    typeof value.inputTokens !== 'number' ||
    !Number.isFinite(value.inputTokens) ||
    typeof value.outputTokens !== 'number' ||
    !Number.isFinite(value.outputTokens)
  ) {
    return false;
  }
  if (
    value.cacheReadInputTokens !== undefined &&
    (typeof value.cacheReadInputTokens !== 'number' || !Number.isFinite(value.cacheReadInputTokens))
  ) {
    return false;
  }
  if (
    value.cacheCreationInputTokens !== undefined &&
    (typeof value.cacheCreationInputTokens !== 'number' ||
      !Number.isFinite(value.cacheCreationInputTokens))
  ) {
    return false;
  }
  return true;
}

function isValidPayload(type: RunEventType, payload: Record<string, unknown>): boolean {
  switch (type) {
    case 'run_start':
      return true;
    case 'step_start':
    case 'step_end':
      return typeof payload.step === 'number' && Number.isInteger(payload.step) && payload.step >= 1;
    case 'text_delta':
      return typeof payload.text === 'string';
    case 'tool_start':
      return isToolCallWire(payload.call);
    case 'tool_end':
      return isToolCallWire(payload.call) && isToolResultWire(payload.result);
    case 'run_end': {
      if (payload.reason !== 'completed' && payload.reason !== 'max_steps') {
        return false;
      }
      return payload.usage === undefined || isUsageWire(payload.usage);
    }
    case 'run_error':
      return isNonEmptyString(payload.code) && typeof payload.message === 'string';
  }
}

/**
 * 校验事件信封必填字段、版本、type 与 payload 形态。
 * 未知 type、错误版本或缺失字段均返回 false。
 */
export function isRunEventEnvelope(value: unknown): value is AnyRunEventEnvelope {
  if (!isRecord(value)) {
    return false;
  }
  if (
    value.v !== CONTRACT_VERSION ||
    typeof value.seq !== 'number' ||
    !Number.isInteger(value.seq) ||
    value.seq < 1 ||
    !isNonEmptyString(value.runId) ||
    !isNonEmptyString(value.sessionId) ||
    !isRunEventType(value.type) ||
    typeof value.ts !== 'string' ||
    Number.isNaN(Date.parse(value.ts))
  ) {
    return false;
  }
  if (!isRecord(value.payload)) {
    return false;
  }
  return isValidPayload(value.type, value.payload);
}

export function parseRunEventEnvelope(value: unknown): AnyRunEventEnvelope {
  if (!isRunEventEnvelope(value)) {
    throw new Error('无效的 RunEventEnvelope 结构');
  }
  return value;
}

export function isApiErrorBody(value: unknown): value is ApiErrorBody {
  if (!isRecord(value) || !isRecord(value.error)) {
    return false;
  }
  const error = value.error;
  return (
    isNonEmptyString(error.code) &&
    typeof error.message === 'string' &&
    isNonEmptyString(error.requestId)
  );
}

export function isMessageWireContentBlock(value: unknown): value is MessageWireContentBlock {
  if (!isRecord(value) || typeof value.type !== 'string') {
    return false;
  }
  switch (value.type) {
    case 'text':
      return typeof value.text === 'string';
    case 'tool_use':
      return (
        isNonEmptyString(value.id) && isNonEmptyString(value.name) && isRecord(value.input)
      );
    case 'tool_result':
      return (
        isNonEmptyString(value.toolUseId) &&
        typeof value.content === 'string' &&
        (value.isError === undefined || typeof value.isError === 'boolean')
      );
    default:
      return false;
  }
}

export function isMessageWire(value: unknown): value is MessageWire {
  if (!isRecord(value)) {
    return false;
  }
  if (value.role !== 'user' && value.role !== 'assistant') {
    return false;
  }
  if (!Array.isArray(value.content)) {
    return false;
  }
  return value.content.every(isMessageWireContentBlock);
}

export function isRunEventEnvelopeOfType<T extends RunEventType>(
  value: unknown,
  type: T,
): value is RunEventEnvelope<T> {
  return isRunEventEnvelope(value) && value.type === type;
}
