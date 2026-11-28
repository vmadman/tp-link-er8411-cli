// Per-user directories, following each platform's convention.
//   state:  $XDG_STATE_HOME/cli-anything-er8411, ~/.local/state/cli-anything-er8411 by default;
//           %LOCALAPPDATA%\cli-anything-er8411 on Windows.
//   config: $XDG_CONFIG_HOME/cli-anything-er8411, ~/.config/cli-anything-er8411 by default;
//           %APPDATA%\cli-anything-er8411 on Windows.
import os from "node:os";
import path from "node:path";

export const APP_DIR_NAME = "cli-anything-er8411";

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_STATE_HOME) return path.join(env.XDG_STATE_HOME, APP_DIR_NAME);
  if (process.platform === "win32") {
    const base = env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    return path.join(base, APP_DIR_NAME);
  }
  return path.join(os.homedir(), ".local", "state", APP_DIR_NAME);
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, APP_DIR_NAME);
  if (process.platform === "win32") {
    const base = env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
    return path.join(base, APP_DIR_NAME);
  }
  return path.join(os.homedir(), ".config", APP_DIR_NAME);
}

/** Shows a path relative to the home directory as `~/...` when it is inside it. */
export function displayPath(p: string): string {
  const home = os.homedir();
  const rel = path.relative(home, p);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return `~/${rel.split(path.sep).join("/")}`;
  return p;
}
