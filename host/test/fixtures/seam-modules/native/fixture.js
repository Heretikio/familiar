// Fixture for host/test/seam.test.mjs: one of everything a host/native/ module
// may export.
let started = false;

export function init() {
  started = true;
}

export const handlers = {
  seam_ping: (msg, ctx) => ctx.reply(msg, { ok: true, result: { pong: msg.n, started, clients: ctx.clients.size } })
};

export const hostTools = {
  seam_host_tool: async (args, ctx) => ({
    content: [{ type: "text", text: `host tool for ${ctx.client.session} (${ctx.client.name}) arg=${args.x}` }]
  }),
  seam_host_throws: async () => {
    throw new Error("host tool failed on purpose");
  }
};
