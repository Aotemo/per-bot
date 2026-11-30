export type SyncedFile = {
  path: string;
  content: string;
};

export type RepositorySyncResult = {
  branch: string;
  changedFiles: SyncedFile[];
  deletedFiles: string[];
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
  sync(repository: string): Promise<RepositorySyncResult>;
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
