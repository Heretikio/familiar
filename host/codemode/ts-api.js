// Turns the browser tools' JSON Schemas into a TypeScript declaration block.
//
// The block goes into the execute_code description so the model can see what
// each `chrome.<tool>(...)` call accepts. It is built in process, from the
// schemas alone, so the description exists before the sandbox Worker is up.

const INDENT = "  ";

/** `tabs_context_mcp` -> `TabsContextMcp`. */
export function pascalName(name) {
  return String(name)
    .split(/[^A-Za-z0-9]+|_/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join("");
}

function oneLine(text) {
  return String(text).replace(/\s+/g, " ").trim();
}

// A description must never close the surrounding comment early.
function commentSafe(text) {
  return oneLine(text).replace(/\*\//g, "*\\/");
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function propertyKey(key) {
  return IDENT.test(key) ? key : JSON.stringify(key);
}

function union(parts) {
  const unique = [...new Set(parts)];
  if (unique.length === 0) return "never";
  return unique.join(" | ");
}

/** One JSON Schema node to a TypeScript type expression. */
export function schemaToTs(schema, depth = 0) {
  if (!schema || typeof schema !== "object") return "unknown";
  // OpenAPI 3 output (zod-to-json-schema target "openApi3") writes z.null()
  // as { enum: ["null"], nullable: true } and other nullable types with a
  // nullable flag instead of a "null" type.
  if (schema.nullable === true) {
    if (Array.isArray(schema.enum) && schema.enum.length === 1 && schema.enum[0] === "null") return "null";
    const { nullable, ...rest } = schema;
    return union([schemaToTs(rest, depth), "null"]);
  }

  if (Array.isArray(schema.enum)) return union(schema.enum.map((v) => JSON.stringify(v)));
  if ("const" in schema) return JSON.stringify(schema.const);

  const variants = schema.anyOf || schema.oneOf;
  if (Array.isArray(variants)) return union(variants.map((v) => schemaToTs(v, depth)));

  let type = schema.type;
  if (Array.isArray(type)) {
    return union(type.map((t) => schemaToTs({ ...schema, type: t }, depth)));
  }
  if (!type && schema.properties) type = "object";

  switch (type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array":
      return `(${schemaToTs(schema.items, depth)})[]`;
    case "object":
      return objectToTs(schema, depth);
    default:
      return "unknown";
  }
}

function objectToTs(schema, depth) {
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const keys = Object.keys(props);
  if (keys.length === 0) {
    const extra = schema.additionalProperties;
    if (extra && typeof extra === "object") return `{ [key: string]: ${schemaToTs(extra, depth)} }`;
    return "{}";
  }
  const pad = INDENT.repeat(depth + 1);
  const lines = ["{"];
  for (const key of keys) {
    const prop = props[key];
    if (prop && typeof prop.description === "string" && prop.description.trim()) {
      lines.push(`${pad}/** ${commentSafe(prop.description)} */`);
    }
    const optional = required.has(key) ? "" : "?";
    lines.push(`${pad}${propertyKey(key)}${optional}: ${schemaToTs(prop, depth + 1)};`);
  }
  lines.push(`${INDENT.repeat(depth)}}`);
  return lines.join("\n");
}

/**
 * Build the declaration block for a tool list.
 * tools: [{ name, description, inputSchema }]; namespace: the sandbox global.
 */
export function generateTsApi(tools, namespace = "codemode") {
  const list = Array.isArray(tools) ? tools : [];
  const aliases = [];
  const members = [];
  for (const tool of list) {
    if (!tool || typeof tool.name !== "string") continue;
    const base = pascalName(tool.name) || "Tool";
    const schema = tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : { type: "object" };
    const input = schemaToTs({ type: "object", ...schema });
    aliases.push(`type ${base}Input = ${input};`);
    aliases.push(`type ${base}Output = unknown;`);

    const doc = tool.description && String(tool.description).trim() ? tool.description : tool.name;
    members.push(`${INDENT}/** ${commentSafe(doc)} */`);
    members.push(`${INDENT}${propertyKey(tool.name)}: (input: ${base}Input) => Promise<${base}Output>;`);
  }
  const out = [...aliases, "", `declare const ${namespace}: {`, ...members, "};"].join("\n");
  return out.trim();
}
