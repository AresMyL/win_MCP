import type { ToolAnnotations } from "@modelcontextprotocol/server";

type Hints = Required<Pick<ToolAnnotations,
  "readOnlyHint" | "destructiveHint" | "idempotentHint" | "openWorldHint">>;

const localRead: Hints = {
  readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
};
const localChange: Hints = {
  readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false,
};
const openChange: Hints = { ...localChange, openWorldHint: true };

// Describe the most powerful action a tool accepts, including indirect calls.
// Keep write and process-control tools conservative even for additive actions.
export const TOOL_ANNOTATIONS = {
  ping: localRead,
  read_file: localRead,
  write_file: localChange,
  edit_file: localChange,
  create_directory: { ...localChange, idempotentHint: true },
  list_directory: localRead,
  move_file: localChange,
  search_files: localRead,
  get_file_info: localRead,
  file_archive: localChange,
  list_allowed_directories: localRead,
  auth: localChange,
  execute_command: openChange,
  search_content: localRead,
  git_status: localRead,
  git_diff: localRead,
  compare_files: localRead,
  apply_patch: localChange,
  web_fetch: { ...localRead, openWorldHint: true },
  git_workflow: openChange,
  java_development: openChange,
  todo_write: { ...localChange, idempotentHint: true },
  todo_read: localRead,
  ask_user: openChange,
  get_development_task: localRead,
  read_development_task_logs: localRead,
  cancel_development_task: localChange,
  inspect_development_environment: localRead,
  plan_environment_changes: localChange,
  apply_environment_plan: openChange,
  android_development: openChange,
  windows_development: openChange,
  node_development: openChange,
  python_development: openChange,
  manage_development_project: openChange,
  transfer_capabilities: localRead,
  manage_binary_artifact: openChange,
  manage_text_transfer: localChange,
  list_local_workspaces: localRead,
  run_local_workflow: openChange,
  list_development_tasks: localRead,
  staging_android_verify: openChange,
  workspace_context: localChange,
  local_dev_server: openChange,
  manage_clients: localChange,
  command_task: localChange,
  command_task_status: localRead,
  browser_control: openChange,
  restart_service: localChange,
  discover_tools: localRead,
  invoke_tool: openChange,
} satisfies Record<string, Hints>;

export function toolAnnotations(name: string, existing?: ToolAnnotations): ToolAnnotations {
  const hints = Object.hasOwn(TOOL_ANNOTATIONS, name)
    ? TOOL_ANNOTATIONS[name as keyof typeof TOOL_ANNOTATIONS]
    : openChange;
  return { ...existing, ...hints };
}
