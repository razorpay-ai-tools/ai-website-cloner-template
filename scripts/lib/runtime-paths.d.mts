export interface SafeMirrorsDirOptions {
  configuredDir?: string;
  baseDir: string;
  fallbackDir: string;
  homeDir?: string;
  onUnsafe?: (details: {
    configuredDir: string;
    protectedRoot: string;
    fallbackDir: string;
  }) => void;
}

export function resolveSafeMirrorsDir(options: SafeMirrorsDirOptions): string;
