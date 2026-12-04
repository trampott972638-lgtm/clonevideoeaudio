// Shared by the server configuration and the explicit live test runner.
export const DEFAULT_TEXT_MODEL = "openai/gpt-4.1";

export function isSameTextModel(requested: string, reported: unknown) {
  if (typeof reported !== "string") return false;
  // Dated snapshots are aliases; nano/mini suffixes are different models.
  const canonical = (value: string) => value.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  return canonical(requested) === canonical(reported);
}
