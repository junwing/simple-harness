import type { ToolCallWire, ToolResultWire, UsageWire } from '@harness/web-contract';

export interface ToolCardState {
  call: ToolCallWire;
  result?: ToolResultWire;
  status: 'running' | 'done' | 'error';
}

export interface DisplayMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  tools: ToolCardState[];
  pending?: boolean;
}

export interface SessionMessagesState {
  messages: DisplayMessage[];
  truncated: boolean;
  loaded: boolean;
  loading?: boolean;
  error?: string;
}

export interface RunErrorState {
  code: string;
  message: string;
}

export interface RunState {
  running: boolean;
  runId?: string;
  error?: RunErrorState;
  runEndReason?: 'completed' | 'max_steps' | 'max_tokens' | 'empty_output' | (string & {});
  usage?: UsageWire;
  cancelled?: boolean;
}
