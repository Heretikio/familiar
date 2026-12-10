// Tool schemas after host/tools/media.js: read from host/tool-definitions.js
// (no server is started, R5).
import { TOOLS, toolInputJsonSchema } from "../../tool-definitions.js";
import { timeouts } from "../../tools/media.js";

let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) pass++;
  else fail++;
  console.log((cond ? "  PASS " : "  FAIL ") + msg);
}

const tool = (name) => TOOLS.find((t) => t.name === name);
const schema = (name) => toolInputJsonSchema(tool(name));

const computer = schema("computer");
ok(computer.properties.scale && computer.properties.scale.type === "number", "computer has scale");
ok(computer.properties.scale.minimum === 0.1 && computer.properties.scale.maximum === 1, "scale is limited to 0.1..1");
ok(/stay in the full-size frame/.test(computer.properties.scale.description), "scale says coordinates stay full size");
for (const p of ["action", "tabId", "coordinate", "region", "save_to_disk", "text", "start_coordinate"]) {
  ok(!!computer.properties[p], `computer keeps ${p}`);
}
ok(!(computer.required || []).includes("scale"), "scale is optional");

const up = schema("upload_image");
ok(up.properties.coordinate && up.properties.coordinate.type === "array", "upload_image has coordinate");
ok(up.properties.ref && !(up.required || []).includes("ref"), "upload_image ref is optional");
ok((up.required || []).includes("imageId") && (up.required || []).includes("tabId"), "imageId and tabId stay required");
ok(/Use one of the two, never both/.test(tool("upload_image").description), "upload_image says ref and coordinate are exclusive");

const gif = schema("gif_creator");
ok(gif.properties.coordinate && gif.properties.coordinate.type === "array", "gif_creator has coordinate");
ok(gif.properties.download && gif.properties.filename && gif.properties.options && gif.properties.action, "gif_creator keeps its parameters");
ok(/default: false/.test(gif.properties.options.properties.showWatermark.description), "the watermark default is documented as false");

const fu = tool("file_upload");
ok(/credential-like files/.test(fu.description) && /upload_max_mb/.test(fu.description), "file_upload describes the path policy");

const dl = schema("downloads_list");
ok(dl && dl.properties.limit, "downloads_list is listed with limit");

ok(timeouts.gif_creator === 170000, "gif_creator registers a 170 s timeout");

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exitCode = 1;
