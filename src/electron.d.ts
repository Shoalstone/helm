export interface ElectronAPI {
  getUserDataPath: () => Promise<string>;
  joinPath: (...parts: string[]) => Promise<string>;
  readFile: (filePath: string) => Promise<string>;
  writeFile: (filePath: string, content: string) => Promise<boolean>;
  writeFileSync: (filePath: string, content: string) => boolean;
  appendFile: (filePath: string, content: string) => Promise<boolean>;
  appendFileSync: (filePath: string, content: string) => boolean;
  copyFile: (from: string, to: string) => Promise<boolean>;
  openPath: (target: string) => Promise<boolean>;
  chooseFolder: (title: string) => Promise<string | undefined>;
  readDir: (dirPath: string) => Promise<string[]>;
  exists: (filePath: string) => Promise<boolean>;
  mkdir: (dirPath: string) => Promise<boolean>;
  stat: (filePath: string) => Promise<{
    isFile: boolean;
    isDirectory: boolean;
    size: number;
    mtime: Date;
  }>;
  rmdir: (dirPath: string) => Promise<boolean>;
  trash: (target: string) => Promise<boolean>;
  showSaveDialog: (options: {
    defaultPath?: string;
    filters?: { name: string; extensions: string[] }[];
  }) => Promise<string | undefined>;
  showOpenDialog: (options: {
    filters?: { name: string; extensions: string[] }[];
    properties?: string[];
  }) => Promise<string | undefined>;

  // Tinker API requests (made from the main process)
  tinkerRequest: (apiPath: string, apiKey: string, body: string) => Promise<{
    ok: boolean;
    status: number;
    statusText: string;
    body: string;
  }>;

  // Window controls
  windowMinimize: () => Promise<void>;
  windowMaximize: () => Promise<void>;
  windowClose: () => Promise<void>;
  windowIsMaximized: () => Promise<boolean>;
  windowIsFullscreen: () => Promise<boolean>;
  getPlatform: () => Promise<string>;
  onWindowMaximized: (callback: (isMaximized: boolean) => void) => void;
  onWindowFullscreen: (callback: (isFullscreen: boolean) => void) => void;
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
