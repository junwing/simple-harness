export type {
  AgentEvent,
  ChatRequest,
  ContentBlock,
  JsonSchema,
  Message,
  Provider,
  ProviderEvent,
  SchemaType,
  ToolCall,
  ToolContext,
  ToolDefinition,
  ToolResult,
  ToolSpec,
  Usage,
} from './types.ts';

export { HarnessError, ProviderError } from './errors.ts';
export type { HarnessErrorOptions, ProviderErrorOptions } from './errors.ts';

export { ConfigError, loadHarnessConfig, redactConfig } from './config/index.ts';
export type {
  ConfigErrorCode,
  ConfigErrorOptions,
  ConfigLayerName,
  ConfigSourceInfo,
  ConfigWarning,
  LoadHarnessConfigOptions,
  ResolvedAgentConfig,
  ResolvedAgentContinuationConfig,
  ResolvedAgentThinkingConfig,
  ResolvedConfig,
  ResolvedMcpConfig,
  ResolvedMcpServerConfig,
  ResolvedMemoryConfig,
  ResolvedModelConfig,
  ResolvedBuiltinToolsConfig,
  ResolvedSessionConfig,
  ResolvedShellToolsConfig,
  ResolvedSkillsConfig,
  ResolvedToolsConfig,
  ResolvedToolsResultsConfig,
  ToolsResultsConfig,
} from './config/index.ts';

export { FileSession, InMemorySession, createSessionFactory } from './session/index.ts';
export type {
  FileSessionOptions,
  Session,
  SessionFactory,
  SessionFactoryOptions,
  SessionMeta,
  SessionMetaContext,
  SessionOpenOptions,
  ThinkingRecord,
} from './session/index.ts';

export { ToolRegistry } from './tools/registry.ts';
export { coerceToolArguments, validateSchema, validateValue } from './tools/schema.ts';
export type { ValidationResult } from './tools/schema.ts';
export { offloadToolResult } from './tools/result-store.ts';
export type { OffloadOptions, OffloadResult } from './tools/result-store.ts';
export { BUILTIN_TOOL_NAMES, createBuiltinTools } from './tools/builtin/index.ts';
export type {
  BuiltinShellOptions,
  BuiltinToolName,
  BuiltinToolsOptions,
} from './tools/builtin/index.ts';

export { OpenAICompatibleProvider } from './providers/openai-compatible.ts';
export type { OpenAICompatibleProviderOptions } from './providers/openai-compatible.ts';
export { AnthropicProvider } from './providers/anthropic.ts';
export type { AnthropicProviderOptions } from './providers/anthropic.ts';
export { ProviderRegistry, createDefaultProviderRegistry } from './providers/registry.ts';
export type { ProviderFactory, ProviderFactoryDeps } from './providers/registry.ts';

export { HttpTransport, McpClient, McpManager, StdioTransport } from './mcp/index.ts';
export type {
  HttpTransportOptions,
  McpManagerOptions,
  McpToolCallResult,
  McpToolSpec,
  McpTransport,
  StdioTransportOptions,
} from './mcp/index.ts';

export { SkillRegistry, parseSkillMarkdown } from './skills/index.ts';
export type {
  ParseSkillResult,
  ParsedSkillDocument,
  SkillContributions,
  SkillDefinition,
  SkillDiagnostic,
  SkillMetadata,
  SkillRegistryOptions,
} from './skills/index.ts';

export { FileMemoryStore, createMemoryTools, renderMemoryPrompt } from './memory/index.ts';
export type {
  FileMemoryStoreOptions,
  MemoryEntry,
  MemoryEvent,
  MemoryKind,
  MemoryScope,
  MemoryToolsOptions,
} from './memory/index.ts';

export { CONTINUATION_USER_PROMPT, createAgent } from './agent.ts';
export type { Agent, AgentOptions } from './agent.ts';

export { createHarnessFromConfig } from './runtime/bootstrap.ts';
export type { CreateHarnessDeps, HarnessRuntime } from './runtime/bootstrap.ts';
