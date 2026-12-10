// Fixture for host/test/seam.test.mjs: one of everything a host/tools/ module
// may export.
export function extendTools(api) {
  api.addTool({
    name: "seam_local",
    description: "Fixture tool answered inside the MCP server process.",
    paramShape: { word: api.z.string().optional() }
  });
  api.addParams("computer", { seam_extra: api.z.string().optional().describe("fixture param") });
}

export const localTools = {
  seam_local: async (args, ctx) => ctx.textResult(`local ${args.word || "none"} session=${typeof ctx.session}`)
};

export const timeouts = { seam_slow: 123000 };
