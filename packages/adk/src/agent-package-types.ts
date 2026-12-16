/** One agent-package tool's HTTP endpoint, as pinned in generated/agent-pin.ts. */
export interface AgentToolEndpoint {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Gateway path with {param} placeholders. */
  path: string;
  /** Required input fields, from the tool's input_schema. */
  required: readonly string[];
}

/** Served documentation, separate from the endpoint data used to resolve calls. */
export interface AgentToolDocumentation {
  readonly description: string;
  /** The complete input_schema, preserved without interpreting its keywords. */
  readonly input_schema: Readonly<Record<string, unknown>>;
}
