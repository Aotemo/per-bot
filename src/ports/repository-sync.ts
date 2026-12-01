export type SyncedFile = {
  path: string;
  content: string;
};

export type RepositorySyncResult = {
  branch: string;
  changedFiles: SyncedFile[];
  deletedFiles: string[];
  /** Optional hook to persist the synced commit marker only after downstream DB commit succeeds. */
  commitSyncState?: () => void;
};

export type GrepMatch = {
  repository: string;
  branch: string;
  path: string;
  line: number;
  text: string;
};

export type GrepOptions = {
  pathPrefix?: string;
  isRegex?: boolean;
  maxMatches?: number;
};

export type GrepResult = {
  branch: string;
  matches: GrepMatch[];
  truncated: boolean;
};

export type ReadRepoFileResult = {
  repository: string;
  branch: string;
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  content: string;
};

export type RepositorySyncPort = {
  sync(
    repository: string,
    options?: { deferMarkerCommit?: boolean },
  ): Promise<RepositorySyncResult>;
  removeClone?(repository: string): void;
  listFiles?(
    repository: string,
    pathPrefix?: string,
  ): Promise<{ branch: string; files: string[]; truncated: boolean }>;
  grep?(repository: string, query: string, options?: GrepOptions): Promise<GrepResult>;
  readFile?(
    repository: string,
    filePath: string,
    options?: { startLine?: number; endLine?: number },
  ): Promise<ReadRepoFileResult>;
};
