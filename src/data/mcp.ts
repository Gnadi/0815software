// ─── Which modules an AI assistant can reach over MCP ───────────────────────
// Read at build time from each module's own server/mcp-tools.ts, so the
// landing page's "N modules, M tools" cannot drift from what the modules
// actually serve: a module that gains a tool, or a first MCP server, shows up
// on the next build without anyone touching this file.
import { modules } from './modules';

const sources = import.meta.glob('../../modules/*/server/mcp-tools.ts', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

export interface McpModule {
  slug: string;
  n: string;
  title: string;
  tools: string[];
}

// A tool's name is snake_case with an area prefix (docs/MCP-CONTRACT.md § 2);
// MCP_SERVER's own `name: MODULE_SLUG` is not a string literal and so is not
// counted as a tool.
const TOOL_NAME = /\bname:\s*'([a-z][a-z0-9_]*)'/g;

export const mcpModules: McpModule[] = modules
  .map((m) => {
    const key = Object.keys(sources).find((p) => p.includes(`/modules/${m.folder}/`));
    const tools = key ? [...sources[key].matchAll(TOOL_NAME)].map((x) => x[1]) : [];
    return { slug: m.slug, n: m.n, title: m.title, tools };
  })
  .filter((m) => m.tools.length > 0);

export const mcpToolCount = mcpModules.reduce((sum, m) => sum + m.tools.length, 0);

if (mcpModules.length === 0) {
  // An empty list would print "0 modules" on the landing page; fail the build.
  throw new Error('src/data/mcp.ts found no module with server/mcp-tools.ts');
}
