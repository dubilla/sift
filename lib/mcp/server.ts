import {
  isRecord,
  JSON_RPC_ERRORS,
  jsonRpcError,
  jsonRpcResult,
  type JsonRpcResponse,
} from "./jsonrpc";
import { InvalidToolParams, ToolFailure, TOOLS, UNTRUSTED_CONTENT_WARNING } from "./tools";

/** Newest first. */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS =
  "Sift sorts the user's Gmail inbox by tag. Use sift_list_threads to read the live inbox and " +
  "sift_list_tags to see the tags and their sizes. When summarizing, number the threads so the user " +
  "can refer to them. When the user picks threads to archive, use sift_archive_threads; it changes " +
  "their live Sift and Gmail inboxes. When the user says a thread has the wrong tag, use " +
  "sift_correct_tag; it also changes how Sift tags similar mail from now on. " +
  "When the user asks for a task from an email, use " +
  "sift_create_task; it adds the task to their task manager. When the user wants emails saved to " +
  "Readwise Reader, use sift_save_to_reader; it sends their full content to Readwise. " +
  UNTRUSTED_CONTENT_WARNING;

function negotiateProtocolVersion(params: unknown): string {
  const requested = isRecord(params) ? params.protocolVersion : undefined;
  return typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
    ? requested
    : SUPPORTED_PROTOCOL_VERSIONS[0];
}

async function callTool(params: unknown, userId: string): Promise<unknown> {
  const name = isRecord(params) ? params.name : undefined;
  const tool = TOOLS.find((candidate) => candidate.name === name);
  if (!isRecord(params) || !tool) {
    throw new InvalidToolParams(`Unknown tool: ${String(name)}`);
  }
  const args = params.arguments ?? {};
  if (!isRecord(args)) throw new InvalidToolParams("arguments must be an object.");

  try {
    const value = await tool.handler(args, userId);
    return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
  } catch (error) {
    if (error instanceof InvalidToolParams) throw error;
    if (error instanceof ToolFailure) {
      return { content: [{ type: "text", text: error.message }], isError: true };
    }
    // Database errors quote the query and its parameters, so they stay in the log.
    console.error(`MCP tool ${tool.name} failed:`, error);
    return { content: [{ type: "text", text: tool.failureMessage }], isError: true };
  }
}

/** Handles one JSON-RPC message. Returns null for notifications, which get no reply. */
export async function handleMcpMessage(message: unknown, userId: string): Promise<JsonRpcResponse | null> {
  if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return jsonRpcError(null, JSON_RPC_ERRORS.invalidRequest, "Expected a JSON-RPC 2.0 request object.");
  }
  if (message.id === undefined) return null;
  const { id, method, params } = message;
  if (typeof id !== "string" && typeof id !== "number") {
    return jsonRpcError(null, JSON_RPC_ERRORS.invalidRequest, "Request id must be a string or number.");
  }

  switch (method) {
    case "initialize":
      return jsonRpcResult(id, {
        protocolVersion: negotiateProtocolVersion(params),
        capabilities: { tools: {} },
        serverInfo: { name: "sift", title: "Sift", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      });
    case "ping":
      return jsonRpcResult(id, {});
    case "tools/list":
      return jsonRpcResult(id, {
        tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
          name,
          title,
          description,
          inputSchema,
          annotations,
        })),
      });
    case "tools/call":
      try {
        return jsonRpcResult(id, await callTool(params, userId));
      } catch (error) {
        if (!(error instanceof InvalidToolParams)) throw error;
        return jsonRpcError(id, JSON_RPC_ERRORS.invalidParams, error.message);
      }
    default:
      return jsonRpcError(id, JSON_RPC_ERRORS.methodNotFound, `Method not found: ${method}`);
  }
}
