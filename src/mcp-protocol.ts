/**
 * MCP protocol constants shared by the daemon handler, the Ask outbox and the tool schemas.
 *
 * The daemon uses the stateful initialize handshake. Requests can still carry the
 * task extension explicitly in their per-request client capabilities.
 */
export const CLIENT_CAPABILITIES_META = "io.modelcontextprotocol/clientCapabilities";
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** Longest a task-capable voice_ask blocks before returning its task (`wait_seconds`, clamped 0–90). */
export const MAX_WAIT_SECONDS = 90;
/** Suggested `tasks/get` interval. An answer arrives at human speed; Claude clamps this to 250–30000. */
export const TASK_POLL_MS = 2000;
