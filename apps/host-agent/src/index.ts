// Library surface of the host agent (used by the gateway integration tests and the scale harness).

export { AGENT_VERSION } from '@pc/protocol';
export { type AgentStatus, HostAgent, type HostAgentOptions } from './agent';
export { Backoff } from './backoff';
export { runCli } from './commands';
export { agentWsUrl, defaultConfigPath, type HostConfig, loadConfig, saveConfig } from './config';
export { backupFiles, restoreFiles } from './desktop/files-backup';
export * from './drivers';
export { executeJob } from './jobs';
export { createLogger, type Logger, silentLogger } from './log';
export { registerHost } from './register';
export { openRelay } from './relay';
export { type FileEntry, Sandbox, SandboxError } from './sandbox';
