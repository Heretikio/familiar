# host/native

Feature native-host modules, loaded automatically in file-name order by
`host/native-host.js` (see `host/familiar/load.js`). One file per work package.
Files starting with `_` are not loaded.

A module may export any of:

```js
// Messages the EXTENSION sends to the host, keyed by msg.type.
// Answer a askHost() from the extension with ctx.reply(msg, { ok: true, result }).
export const handlers = { my_message: (msg, ctx) => ctx.reply(msg, { ok: true, result: 1 }) };

// Tools an MCP client calls that the host answers itself (never forwarded
// to the extension). Return a tool result or throw.
export const hostTools = { my_host_tool: async (args, ctx) => ({ content: [{ type: "text", text: "ok" }] }) };

// Called once at startup with the host context.
export function init(ctx) {}
```

`ctx` is `{ writeNativeMessage, reply, clients, clientInfo, sendToClient, broadcast, configDir, bridge }`,
where `bridge` is `{ list, select, routeFor, defaultDeviceId, sendAll, waitForAccept, mode }`,
plus `clientId` and `client` when a tool is being answered.
