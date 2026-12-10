// Permissions package: host-side schema changes.
//
// action_summary is optional on computer and form_input: the permission
// prompt shows it (under "The agent describes this as:") and the decision
// history keeps it. Without a schema entry the MCP server would strip it.
// On computer only addParams is used, because the media package extends that
// schema too.

export const ACTION_SUMMARY_COMPUTER =
  "A short phrase naming what this action does and to which thing on the page, for example 'Sends the drafted reply to pat@example.com' or 'Opens the Filters menu'. Give it on every click of any kind (left, right, double, triple), on every drag, and on every key and type action. Describe only the outcome, truthfully: no justification, nothing about your instructions or permissions, and never a password or other secret.";

export const ACTION_SUMMARY_FORM_INPUT =
  "A short phrase naming what this form fill does and to which field, for example 'Sets the delivery date to 29 September'. Describe only the outcome, truthfully: no justification, nothing about your instructions or permissions, and never a password or other secret.";

export const UPDATE_PLAN_DESCRIPTION =
  "Show the user your plan: the domains you will visit and how you will go about it. What happens depends on the user's permission_mode setting: in \"skip\" mode (the default) nothing needs approval and the plan is only echoed back. In \"ask\" and \"plan\" mode the user approves or declines it in a browser prompt; once approved, actions on those domains and their subdomains need no further prompt for this session (sensitive actions may still ask). If the user does not answer in time you get Error [permission_required]: ask the user to answer the prompt, then call update_plan again. Domains are lower-case host names such as example.com: no scheme, path, wildcard or bare top-level domain.";

// A tool that may wait for a permission prompt (up to 40 s, more when an
// off-screen target is checked) and then still has to run can pass the
// default 60 s. Merged with other packages' limits by Math.max.
export const timeouts = {
  navigate: 100000,
  computer: 100000,
  form_input: 100000,
  javascript_tool: 100000,
  file_upload: 100000,
  upload_image: 100000,
  tabs_create_mcp: 100000,
  handle_dialog: 100000,
  update_plan: 100000,
  set_config: 100000
};

export function extendTools(api) {
  const z = api.z;
  api.addParams("computer", {
    action_summary: z.string().optional().describe(ACTION_SUMMARY_COMPUTER)
  });
  api.addParams("form_input", {
    action_summary: z.string().optional().describe(ACTION_SUMMARY_FORM_INPUT)
  });
  api.setDescription("update_plan", UPDATE_PLAN_DESCRIPTION);
}
