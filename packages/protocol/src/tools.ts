/**
 * MCP tools exposed to AI agents at /v1/mcp/:agentId and executed by the host agent
 * on the agent's own machine. Argument schemas are shared by the gateway (validation +
 * MCP tool listing) and the host agent (defence-in-depth re-validation).
 */
import path from 'node:path';
import { z } from 'zod';

export const MAX_TEXT_INPUT = 10_000;
export const MAX_FILE_CONTENT = 1024 * 1024; // 1 MiB of UTF-8 text
export const MAX_PATH = 1024;
export const MAX_URL = 2048;
export const MAX_COMMAND = 4000;

const pathArg = z
  .string()
  .min(1)
  .max(MAX_PATH)
  .refine((p) => !p.includes('\0'), 'path must not contain NUL')
  .describe(
    'Absolute path on the machine, e.g. C:\\Users\\agent\\Documents\\report.xlsx or /home/agent/report.txt; ~/ is the home folder on Linux',
  );

export const toolShapes = {
  screenshot: {},
  click: {
    x: z.number().int().min(0).max(16384).describe('X coordinate in screen pixels'),
    y: z.number().int().min(0).max(16384).describe('Y coordinate in screen pixels'),
    button: z.enum(['left', 'right', 'middle']).optional().describe('Mouse button (default left)'),
    double: z.boolean().optional().describe('Double click'),
  },
  type_text: { text: z.string().min(1).max(MAX_TEXT_INPUT).describe('Text to type at the current focus') },
  press_keys: {
    keys: z
      .array(z.string().min(1).max(32))
      .min(1)
      .max(8)
      .describe('Keys pressed together, e.g. ["ctrl","s"] or ["enter"]'),
  },
  list_files: { path: pathArg },
  read_file: { path: pathArg },
  write_file: {
    path: pathArg,
    content: z.string().max(MAX_FILE_CONTENT).describe('UTF-8 text content (max 1 MiB)'),
  },
  move_to_trash: { path: pathArg },
  run_command: {
    command: z.string().min(1).max(MAX_COMMAND).describe('Shell command to run'),
    timeoutSec: z.number().int().min(1).max(120).optional().describe('Timeout in seconds (default 30)'),
  },
  open_url: {
    url: z
      .string()
      .min(1)
      .max(MAX_URL)
      .refine((u) => /^https?:\/\//i.test(u), 'only http(s) URLs')
      .describe('http(s) URL to open in the browser'),
  },
} as const;

export type ToolName = keyof typeof toolShapes;
export const TOOL_NAMES = Object.keys(toolShapes) as ToolName[];

export const toolSchemas = {
  screenshot: z.object(toolShapes.screenshot),
  click: z.object(toolShapes.click),
  type_text: z.object(toolShapes.type_text),
  press_keys: z.object(toolShapes.press_keys),
  list_files: z.object(toolShapes.list_files),
  read_file: z.object(toolShapes.read_file),
  write_file: z.object(toolShapes.write_file),
  move_to_trash: z.object(toolShapes.move_to_trash),
  run_command: z.object(toolShapes.run_command),
  open_url: z.object(toolShapes.open_url),
} satisfies Record<ToolName, z.ZodType>;

export type ToolArgs = { [K in ToolName]: z.infer<(typeof toolSchemas)[K]> };

export const toolDescriptions: Record<ToolName, string> = {
  screenshot: 'Take a screenshot of the machine screen (PNG).',
  click: 'Click at a screen position.',
  type_text: 'Type text at the current keyboard focus.',
  press_keys: 'Press a key combination.',
  list_files: 'List files in a folder you are allowed to read.',
  read_file: 'Read a UTF-8 text file you are allowed to read.',
  write_file: 'Write a UTF-8 text file in a folder you are allowed to write.',
  move_to_trash: 'Move a file to the trash (files are never hard-deleted).',
  run_command: 'Run a shell command (only when the shell scope is enabled).',
  open_url: 'Open a web page that is on your allowlist.',
};

/** How long to wait for a tool: a command may take as long as the agent asked for, typing depends on its length. */
export function toolTimeoutMs(tool: ToolName, args: Record<string, unknown>, normal: number): number {
  if (tool === 'run_command') return Math.max(normal, (Number(args.timeoutSec ?? 30) + 5) * 1000);
  if (tool === 'type_text') return Math.max(normal, String(args.text).length * 20);
  return normal;
}

/** Tools that change state (used for MCP annotations). */
export const DESTRUCTIVE_TOOLS: ReadonlySet<ToolName> = new Set(['write_file', 'move_to_trash', 'run_command']);

export function isToolName(name: string): name is ToolName {
  return Object.hasOwn(toolShapes, name);
}

export type PathStyle = 'win' | 'posix';

/**
 * Normalises an agent-supplied path (resolves `.`/`..`, collapses separators) so that the
 * path that is authorised is exactly the path that is executed. Windows-style paths
 * (`C:\…`, `C:/…`) are normalised with win32 rules, everything else with POSIX rules.
 * UNC paths and relative paths are rejected.
 */
export function normalizeAgentPath(input: string): { style: PathStyle; path: string } {
  if (input.includes('\0')) throw new Error('path must not contain NUL');
  if (/^[a-zA-Z]:([\\/]|$)/.test(input)) {
    const normal = path.win32.normalize(input.length === 2 ? `${input}\\` : input);
    // Uppercase drive letter for a canonical form; strip trailing separator except at root.
    let out = normal.charAt(0).toUpperCase() + normal.slice(1);
    if (out.length > 3 && out.endsWith('\\')) out = out.slice(0, -1);
    return { style: 'win', path: out };
  }
  if (input.startsWith('\\\\') || input.startsWith('//')) throw new Error('network (UNC) paths are not allowed');
  if (input.includes('\\')) throw new Error('mixed path separators are not allowed');
  // "~" is the home folder of the computer's account, whatever its name; ".." cannot leave it.
  if (input === '~' || input.startsWith('~/')) {
    const inside = path.posix.normalize(`/${input.slice(2)}`).replace(/\/$/, '');
    return { style: 'posix', path: `~${inside}` };
  }
  if (!input.startsWith('/')) throw new Error('path must be absolute');
  let out = path.posix.normalize(input);
  if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return { style: 'posix', path: out };
}

/** Fields passed to AgentService.authorizeAction for a tool call. */
export function actionTarget(tool: ToolName, args: Record<string, unknown>): { path?: string; url?: string } {
  if (tool === 'list_files' || tool === 'read_file' || tool === 'write_file' || tool === 'move_to_trash') {
    return { path: String(args.path) };
  }
  if (tool === 'open_url') return { url: String(args.url) };
  return {};
}
