import os from "node:os";
import path from "node:path";

const MACOS_PROTECTED_HOME_DIRECTORIES = ["Desktop", "Documents", "Downloads"];

function isWithin(candidate, parent) {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Resolve the checkout mock directory without ever writing into a macOS
 * privacy-protected home folder. A stale local env file used to point at the
 * Desktop checkout clone, which made the Node process display a system file
 * access prompt in the middle of the demo.
 *
 * An unsafe override is ignored in favour of the repository-local fallback.
 * `onUnsafe` lets server and CLI callers surface a clear warning without
 * coupling this small path policy to either runtime's logger.
 */
export function resolveSafeMirrorsDir({
  configuredDir,
  baseDir,
  fallbackDir,
  homeDir = os.homedir(),
  onUnsafe = () => {},
}) {
  const configured = configuredDir?.trim();
  if (!configured) return path.resolve(fallbackDir);

  const expanded = configured === "~"
    ? homeDir
    : configured.startsWith(`~${path.sep}`)
      ? path.join(homeDir, configured.slice(2))
      : configured;
  const resolved = path.resolve(baseDir, expanded);
  const protectedRoot = MACOS_PROTECTED_HOME_DIRECTORIES
    .map((directory) => path.join(/* turbopackIgnore: true */ homeDir, directory))
    .find((directory) => isWithin(resolved, directory));

  if (!protectedRoot) return resolved;

  const fallback = path.resolve(fallbackDir);
  onUnsafe({ configuredDir: resolved, protectedRoot, fallbackDir: fallback });
  return fallback;
}
