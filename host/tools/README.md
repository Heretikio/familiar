# host/tools

Feature tool modules, loaded automatically in file-name order by
`host/tool-definitions.js` and `host/tool-runtime.js` (see `host/familiar/load.js`).
One file per work package. Files starting with `_` are not loaded.

A module may export any of:

```js
// Add tools or patch built-in schemas. api = { z, tools, addTool, patchTool, addParams, setDescription }
export function extendTools(api) {}

// Tools answered inside the MCP server process (never sent to the browser).
// ctx = { callExtension(name, args), session, textResult(text) }
export const localTools = { my_tool: async (args, ctx) => ctx.textResult("ok") };

// Per-tool request timeout in milliseconds (default 60000).
export const timeouts = { my_slow_tool: 180000 };

// Look at every finished call (local or answered by the browser). Return a
// result to replace it, or nothing to keep it. Hooks run in file order.
export async function afterCall(toolName, args, result, ctx) {}
```
