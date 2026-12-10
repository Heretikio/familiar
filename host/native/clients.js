// clients_list: the MCP clients attached to this bridge, answered by the
// native host that owns it (the only process that knows them all).
//
// Familiar for Mac asks for it to find the browser session that serves the
// same agent as its own session: both MCP servers are children of that
// agent, so the entry whose ppid is the agent's pid is the one to use, and
// both products then log the same session id. Not listed to MCP clients;
// a bridge client sends it as a tool_request. Only Familiar for Mac's own
// connection (client_hello with client "familiar-mac") gets an answer: the
// list holds every other session's id, pid and bypass flag, which an agent
// session has no business reading.
//
//   clients_list {}  ->  {"clients":[{clientId, session, name, pid, ppid,
//                          client, bypass, connectedAt, self}]}

export const MAC_CLIENT = "familiar-mac";

export const hostTools = {
  async clients_list(args, ctx) {
    if (!ctx || !ctx.client || ctx.client.client !== MAC_CLIENT) {
      throw new Error("clients_list is answered only to Familiar for Mac.");
    }
    const clients = [];
    for (const [clientId, info] of (ctx && ctx.clientInfo) || []) {
      clients.push({
        clientId,
        session: info.session,
        name: info.name || null,
        pid: info.pid || null,
        ppid: info.ppid || null,
        client: info.client || null,
        bypass: info.bypass === true,
        connectedAt: info.connectedAt || null,
        self: String(clientId) === String(ctx.clientId)
      });
    }
    return { content: [{ type: "text", text: JSON.stringify({ clients }) }] };
  }
};
