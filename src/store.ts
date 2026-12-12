import { create } from 'zustand';
import {
  Tree,
  TreeNode,
  ScoutConfig,
  CopilotConfig,
  Settings,
  PanelConfig,
  TuningConfig,
} from './types';
import { saveTree, normalizeLineEndings, saveTreeOnClose, loadTree, createNewTree, deleteTree as deleteTreeFromFS, renameTree as renameTreeFromFS, extractSubtree as extractSubtreeFromFS, getTreeListAsync } from './utils/fileSystem';

const SETTINGS_STORAGE_KEY = 'helm-settings';
const TREE_SETTINGS_STORAGE_KEY_PREFIX = 'helm-tree-settings-'; // Prefix for tree-specific settings
const TREE_SETTINGS_MODE_STORAGE_KEY_PREFIX = 'helm-tree-settingsmode-'; // Prefix for tree settings mode preference
const SCOUTS_STORAGE_KEY = 'helm-scouts';
const COPILOT_STORAGE_KEY = 'helm-copilot';
const UI_STATE_STORAGE_KEY = 'helm-ui-state';
const AUTOMATIC_BOOKMARK_STORAGE_KEY = 'helm-automatic-bookmark';
const CURRENT_TREE_STORAGE_KEY = 'helm-current-tree';
const TUNING_STORAGE_KEY = 'helm-tuning';
const TREE_SAVE_DEBOUNCE_MS = 500;
const MAX_STORED_OUTPUTS = 20; // Agent and tuning panels show only the latest few outputs
let treeSaveBeforeUnloadRegistered = false;

const DEFAULT_LEFT_PANEL: PanelConfig = {
  top: 'Agents',
  bottom: 'Copilot',
};

const DEFAULT_RIGHT_PANEL: PanelConfig = {
  top: 'Tree',
  bottom: 'Graph',
};

const DEFAULT_LEFT_PANEL_SET_B: PanelConfig = {
  top: null,
  bottom: null,
};

const DEFAULT_RIGHT_PANEL_SET_B: PanelConfig = {
  top: null,
  bottom: null,
};

const DEFAULT_SETTINGS: Settings = {
  apiKey: '',
  continuations: {
    modelName: 'meta-llama/llama-3.1-405b',
    temperature: 1.0,
    topP: 1.0,
    maxTokens: 100,
    branchingFactor: 2,
    assistantMode: false,
    savedModels: [],
    enableLogprobs: false,
    topLogprobs: 5,
    useTinker: false,
    tinkerModelName: 'thinkingmachines/Inkling-2-Mini-Base',
  },
  assistant: {
    modelName: 'openai/gpt-oss-20b',
    temperature: 1.0,
    topP: 1.0,
    maxTokens: 2000,
    savedModels: [],
    useTinker: false,
    tinkerModelName: 'thinkingmachines/Inkling-2-Mini',
  },
};

const loadSettings = (): Settings => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return { ...DEFAULT_SETTINGS };
  }

  try {
    const stored = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!stored) {
      return { ...DEFAULT_SETTINGS };
    }

    const parsed = JSON.parse(stored) as Partial<Settings>;

    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      continuations: {
        ...DEFAULT_SETTINGS.continuations,
        ...(parsed.continuations ?? {}),
      },
      assistant: {
        ...DEFAULT_SETTINGS.assistant,
        ...(parsed.assistant ?? {}),
      },
    };
  } catch (error) {
    console.error('Failed to load settings from storage', error);
    return { ...DEFAULT_SETTINGS };
  }
};

const persistSettings = (settings: Settings) => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }

  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch (error) {
    console.error('Failed to save settings to storage', error);
  }
};

const loadTreeSpecificSettings = (treeId: string): Settings => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return { ...DEFAULT_SETTINGS };
  }

  try {
    const stored = window.localStorage.getItem(TREE_SETTINGS_STORAGE_KEY_PREFIX + treeId);
    if (!stored) {
      return { ...DEFAULT_SETTINGS };
    }

    const parsed = JSON.parse(stored) as Partial<Settings>;
    // API keys are shared by all trees, so they come from global settings
    const globalSettings = loadSettings();

    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      apiKey: globalSettings.apiKey || parsed.apiKey || '',
      tinkerApiKey: globalSettings.tinkerApiKey || parsed.tinkerApiKey || '',
      continuations: {
        ...DEFAULT_SETTINGS.continuations,
        ...(parsed.continuations ?? {}),
      },
      assistant: {
        ...DEFAULT_SETTINGS.assistant,
        ...(parsed.assistant ?? {}),
      },
    };
  } catch (error) {
    console.error('Failed to load tree-specific settings from storage', error);
    return { ...DEFAULT_SETTINGS };
  }
};

const persistTreeSpecificSettings = (treeId: string, settings: Settings) => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }

  try {
    window.localStorage.setItem(TREE_SETTINGS_STORAGE_KEY_PREFIX + treeId, JSON.stringify(settings));
  } catch (error) {
    console.error('Failed to save tree-specific settings to storage', error);
  }
};

const deleteTreeSpecificSettings = (treeId: string) => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }

  try {
    window.localStorage.removeItem(TREE_SETTINGS_STORAGE_KEY_PREFIX + treeId);
  } catch (error) {
    console.error('Failed to delete tree-specific settings from storage', error);
  }
};

const loadTreeSettingsMode = (treeId: string): 'global' | 'tree-specific' => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return 'global';
  }

  try {
    const stored = window.localStorage.getItem(TREE_SETTINGS_MODE_STORAGE_KEY_PREFIX + treeId);
    if (stored === 'tree-specific') {
      return 'tree-specific';
    }
    return 'global';
  } catch (error) {
    console.error('Failed to load tree settings mode from storage', error);
    return 'global';
  }
};

const persistTreeSettingsMode = (treeId: string, mode: 'global' | 'tree-specific') => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }

  try {
    window.localStorage.setItem(TREE_SETTINGS_MODE_STORAGE_KEY_PREFIX + treeId, mode);
  } catch (error) {
    console.error('Failed to save tree settings mode to storage', error);
  }
};

const deleteTreeSettingsMode = (treeId: string) => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }

  try {
    window.localStorage.removeItem(TREE_SETTINGS_MODE_STORAGE_KEY_PREFIX + treeId);
  } catch (error) {
    console.error('Failed to delete tree settings mode from storage', error);
  }
};

const loadScouts = (): ScoutConfig[] => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return [];
  }

  try {
    const stored = window.localStorage.getItem(SCOUTS_STORAGE_KEY);
    if (!stored) {
      return [];
    }

    const parsed = JSON.parse(stored) as Partial<ScoutConfig>[];
    // Mark all scouts as inactive on load since no operations survive a restart
    return parsed.map(scout => ({
      ...scout,
      type: scout.type ?? 'Scout',
      active: false,
      activeNodeId: null,
      campaignScoutInstructions: scout.campaignScoutInstructions ?? scout.instructions ?? '',
      campaignWitnessInstructions: scout.campaignWitnessInstructions ?? scout.instructions ?? '',
      outputs: (scout.outputs ?? []).slice(-MAX_STORED_OUTPUTS),
    })) as ScoutConfig[];
  } catch (error) {
    console.error('Failed to load scouts from storage', error);
    return [];
  }
};

const persistScouts = (scouts: ScoutConfig[]) => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }

  try {
    window.localStorage.setItem(SCOUTS_STORAGE_KEY, JSON.stringify(scouts));
  } catch (error) {
    console.error('Failed to save scouts to storage', error);
  }
};

const DEFAULT_COPILOT: CopilotConfig = {
  enabled: false,
  expansionEnabled: false,
  instructions: 'Choose to expand nodes that are interesting, and cull nodes that are boring.',
  vision: 4,
  range: 2,
  depth: 2,
  outputs: [],
};

const loadCopilot = (): CopilotConfig => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return { ...DEFAULT_COPILOT };
  }

  try {
    const stored = window.localStorage.getItem(COPILOT_STORAGE_KEY);
    if (!stored) {
      return { ...DEFAULT_COPILOT };
    }

    const parsed = JSON.parse(stored) as Partial<CopilotConfig>;
    return {
      ...DEFAULT_COPILOT,
      ...parsed,
      // Disable copilot on load since no operations survive a restart
      enabled: false,
      outputs: (parsed.outputs ?? []).slice(-MAX_STORED_OUTPUTS),
    };
  } catch (error) {
    console.error('Failed to load copilot from storage', error);
    return { ...DEFAULT_COPILOT };
  }
};

const persistCopilot = (copilot: CopilotConfig) => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }

  try {
    window.localStorage.setItem(COPILOT_STORAGE_KEY, JSON.stringify(copilot));
  } catch (error) {
    console.error('Failed to save copilot to storage', error);
  }
};

export type RibbonWindow = 'None' | 'Help' | 'Graph' | 'Terminal';

export interface TerminalMessage {
  id: string;
  type: 'error' | 'debug' | 'info' | 'command';
  message: string;
  timestamp: Date;
}

interface UIState {
  bottomPanelHeight: number;
  ribbonWindow: RibbonWindow;
  leftPanel: PanelConfig;
  rightPanel: PanelConfig;
  leftPanelSetB: PanelConfig;
  rightPanelSetB: PanelConfig;
  panelSetToggle: boolean; // false = Set A (default), true = Set B
}

const DEFAULT_UI_STATE: UIState = {
  bottomPanelHeight: 50,
  ribbonWindow: 'Help',
  leftPanel: { ...DEFAULT_LEFT_PANEL },
  rightPanel: { ...DEFAULT_RIGHT_PANEL },
  leftPanelSetB: { ...DEFAULT_LEFT_PANEL_SET_B },
  rightPanelSetB: { ...DEFAULT_RIGHT_PANEL_SET_B },
  panelSetToggle: false,
};

const loadUIState = (): UIState => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return { ...DEFAULT_UI_STATE };
  }

  try {
    const stored = window.localStorage.getItem(UI_STATE_STORAGE_KEY);
    if (!stored) {
      return { ...DEFAULT_UI_STATE };
    }

    const parsed = JSON.parse(stored) as Partial<UIState>;
    return {
      bottomPanelHeight: parsed.bottomPanelHeight ?? DEFAULT_UI_STATE.bottomPanelHeight,
      ribbonWindow: parsed.ribbonWindow ?? DEFAULT_UI_STATE.ribbonWindow,
      leftPanel: {
        ...DEFAULT_LEFT_PANEL,
        ...(parsed.leftPanel ?? {}),
      },
      rightPanel: {
        ...DEFAULT_RIGHT_PANEL,
        ...(parsed.rightPanel ?? {}),
      },
      leftPanelSetB: {
        ...DEFAULT_LEFT_PANEL_SET_B,
        ...(parsed.leftPanelSetB ?? {}),
      },
      rightPanelSetB: {
        ...DEFAULT_RIGHT_PANEL_SET_B,
        ...(parsed.rightPanelSetB ?? {}),
      },
      panelSetToggle: parsed.panelSetToggle ?? DEFAULT_UI_STATE.panelSetToggle,
    };
  } catch (error) {
    console.error('Failed to load UI state from storage', error);
    return {
      bottomPanelHeight: DEFAULT_UI_STATE.bottomPanelHeight,
      ribbonWindow: DEFAULT_UI_STATE.ribbonWindow,
      leftPanel: { ...DEFAULT_LEFT_PANEL },
      rightPanel: { ...DEFAULT_RIGHT_PANEL },
      leftPanelSetB: { ...DEFAULT_LEFT_PANEL_SET_B },
      rightPanelSetB: { ...DEFAULT_RIGHT_PANEL_SET_B },
      panelSetToggle: DEFAULT_UI_STATE.panelSetToggle,
    };
  }
};

const persistUIState = (uiState: UIState) => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }

  try {
    window.localStorage.setItem(UI_STATE_STORAGE_KEY, JSON.stringify(uiState));
  } catch (error) {
    console.error('Failed to save UI state to storage', error);
  }
};

interface AutomaticBookmarkConfig {
  parentsToInclude: string;
  criteria: string;
}

const DEFAULT_AUTOMATIC_BOOKMARK_CONFIG: AutomaticBookmarkConfig = {
  parentsToInclude: '3',
  criteria: '',
};

const loadAutomaticBookmarkConfig = (): AutomaticBookmarkConfig => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return { ...DEFAULT_AUTOMATIC_BOOKMARK_CONFIG };
  }

  try {
    const stored = window.localStorage.getItem(AUTOMATIC_BOOKMARK_STORAGE_KEY);
    if (!stored) {
      return { ...DEFAULT_AUTOMATIC_BOOKMARK_CONFIG };
    }

    const parsed = JSON.parse(stored) as Partial<AutomaticBookmarkConfig>;
    return {
      ...DEFAULT_AUTOMATIC_BOOKMARK_CONFIG,
      ...parsed,
    };
  } catch (error) {
    console.error('Failed to load automatic bookmark config from storage', error);
    return { ...DEFAULT_AUTOMATIC_BOOKMARK_CONFIG };
  }
};

const persistAutomaticBookmarkConfig = (config: AutomaticBookmarkConfig) => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }

  try {
    window.localStorage.setItem(AUTOMATIC_BOOKMARK_STORAGE_KEY, JSON.stringify(config));
  } catch (error) {
    console.error('Failed to save automatic bookmark config to storage', error);
  }
};

const loadCurrentTreeId = (): string | null => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return null;
  }

  try {
    const stored = window.localStorage.getItem(CURRENT_TREE_STORAGE_KEY);
    return stored || null;
  } catch (error) {
    console.error('Failed to load current tree id from storage', error);
    return null;
  }
};

const persistCurrentTreeId = (treeId: string | null) => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }

  try {
    if (!treeId) {
      window.localStorage.removeItem(CURRENT_TREE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(CURRENT_TREE_STORAGE_KEY, treeId);
    }
  } catch (error) {
    console.error('Failed to save current tree id to storage', error);
  }
};

const DEFAULT_TUNING: TuningConfig = {
  captureDecisions: false,
  captureSiblingPreference: false,
  trainingData: [],
  externalDataSource: null,
  openaiApiKey: '',
  fineTunedModelName: '',
  fineTunes: [],
  uploadedFileId: null,
  uploadStatus: null,
  currentJobId: null,
  outputs: [],
  contextDepth: 2,
  epochs: 1,
  batchSize: 4,
  learningRate: 'auto',
  shuffleDecisions: true,
};

const loadTuning = (): TuningConfig => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return { ...DEFAULT_TUNING };
  }

  try {
    const stored = window.localStorage.getItem(TUNING_STORAGE_KEY);
    if (!stored) {
      return { ...DEFAULT_TUNING };
    }

    const parsed = JSON.parse(stored) as Partial<TuningConfig>;
    return {
      ...DEFAULT_TUNING,
      ...parsed,
      outputs: (parsed.outputs ?? []).slice(-MAX_STORED_OUTPUTS),
    };
  } catch (error) {
    console.error('Failed to load tuning from storage', error);
    return { ...DEFAULT_TUNING };
  }
};

const persistTuning = (tuning: TuningConfig) => {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }

  try {
    window.localStorage.setItem(TUNING_STORAGE_KEY, JSON.stringify(tuning));
  } catch (error) {
    console.error('Failed to save tuning to storage', error);
  }
};

interface AppState {
  // Tree state
  trees: string[];
  currentTree: Tree | null;

  // UI state
  leftPanel: PanelConfig;
  rightPanel: PanelConfig;
  leftPanelSetB: PanelConfig;
  rightPanelSetB: PanelConfig;
  panelSetToggle: boolean; // false = Set A, true = Set B
  bottomPanelHeight: number; // Height as percentage of available space below ribbon
  ribbonWindow: RibbonWindow; // Which window is displayed below the ribbon

  // Terminal state
  terminalMessages: TerminalMessage[];
  terminalVerbose: boolean;

  // Agent state
  scouts: ScoutConfig[];
  copilot: CopilotConfig;
  scoutStartRequest: string | null; // Scout ID to start

  // Settings
  settings: Settings;
  getTreeSettingsMode: () => 'global' | 'tree-specific'; // Get current tree's settings mode
  setTreeSettingsMode: (mode: 'global' | 'tree-specific') => void;

  // Tuning
  tuning: TuningConfig;

  // Actions
  loadTreeList: () => Promise<void>;
  selectTree: (treeId: string) => Promise<void>;
  createTree: (name: string) => Promise<void>;
  renameTree: (newName: string) => Promise<void>;
  deleteTree: (treeId: string) => Promise<void>;
  extractSubtree: (name: string) => Promise<void>;
  setCurrentNode: (nodeId: string) => void;
  updateNodeText: (nodeId: string, text: string) => void;
  lockNode: (
    nodeId: string,
    reason: 'expanding' | 'scout-active' | 'witness-active' | 'copilot-deciding' | 'trident-active'
  ) => boolean;
  unlockNode: (nodeId: string) => void;
  addNode: (parentId: string, text: string) => string;
  splitNodeAt: (nodeId: string, splitIndex: number, options?: { requireUnlockedChildren?: boolean }) => string | null;
  deleteNode: (nodeId: string) => void;
  mergeWithParent: (nodeId: string) => void;
  massMerge: () => void;
  cullAndMergeToBookmarks: () => void;
  updateSettings: (settings: Partial<Settings>) => void;
  updatePanels: (side: 'left' | 'right', config: Partial<PanelConfig>) => void;
  togglePanelSet: () => void;
  setBottomPanelHeight: (height: number) => void;
  setRibbonWindow: (window: RibbonWindow) => void;

  // Scout actions
  addScout: (scout: ScoutConfig) => void;
  updateScout: (scoutId: string, updates: Partial<ScoutConfig>) => void;
  deleteScout: (scoutId: string) => void;
  addScoutOutput: (scoutId: string, output: string) => void;
  requestScoutStart: (scoutId: string) => void;
  clearScoutStartRequest: () => void;

  // Copilot actions
  updateCopilot: (updates: Partial<CopilotConfig>) => void;
  addCopilotOutput: (output: string) => void;

  // Bookmark actions
  toggleBookmark: (nodeId: string) => void;
  getNextBookmarkedNode: (currentNodeId: string, direction: 'up' | 'down') => string | null;
  getNextBookmarkedNodeWithHierarchy: (currentNodeId: string, direction: 'left' | 'right') => string | null;

  // Automatic bookmark config
  automaticBookmarkConfig: AutomaticBookmarkConfig;
  updateAutomaticBookmarkConfig: (updates: Partial<AutomaticBookmarkConfig>) => void;

  // Tuning actions
  updateTuning: (updates: Partial<TuningConfig>) => void;
  addTuningOutput: (output: string) => void;
  captureDecision: (decision: 'expand' | 'cull', nodeId?: string) => void;
  markNodeExpanded: (nodeId: string) => void;
  deleteDecision: (index: number) => void;

  // Terminal actions
  addTerminalMessage: (type: 'error' | 'debug' | 'info' | 'command', message: string) => void;
  clearTerminal: () => void;
  toggleTerminalVerbose: () => void;
}

export const useStore = create<AppState>((set, get) => {
  const uiState = loadUIState();
  const persistedAutomaticBookmarkConfig = loadAutomaticBookmarkConfig();
  const storedTreeId = loadCurrentTreeId();
  let treeSaveTimeout: ReturnType<typeof setTimeout> | null = null;
  let treeSaveFailing = false;

  const performTreeSave = () => {
    const tree = get().currentTree;
    if (tree) {
      saveTree(tree)
        .then(() => {
          treeSaveFailing = false;
        })
        .catch((error) => {
          // Alert once per run of failed saves rather than on every save
          if (!treeSaveFailing) {
            treeSaveFailing = true;
            alert(`Failed to save tree "${tree.name}": ${error instanceof Error ? error.message : error}`);
          }
        });
    }
  };

  const flushTreeSave = () => {
    if (treeSaveTimeout) {
      clearTimeout(treeSaveTimeout);
      treeSaveTimeout = null;
    }
    performTreeSave();
  };

  const scheduleTreeSave = () => {
    if (treeSaveTimeout) {
      clearTimeout(treeSaveTimeout);
    }
    treeSaveTimeout = setTimeout(() => {
      performTreeSave();
      treeSaveTimeout = null;
    }, TREE_SAVE_DEBOUNCE_MS);
  };

  if (typeof window !== 'undefined' && !treeSaveBeforeUnloadRegistered) {
    window.addEventListener('beforeunload', () => {
      // An async save started now would never finish, so write synchronously
      if (treeSaveTimeout) {
        clearTimeout(treeSaveTimeout);
        treeSaveTimeout = null;
      }
      const tree = get().currentTree;
      if (tree) {
        saveTreeOnClose(tree);
      }
    });
    treeSaveBeforeUnloadRegistered = true;
  }

  const persistCurrentUIState = (overrides?: Partial<UIState>) => {
    const state = get();
    persistUIState({
      bottomPanelHeight: overrides?.bottomPanelHeight ?? state.bottomPanelHeight,
      ribbonWindow: overrides?.ribbonWindow ?? state.ribbonWindow,
      leftPanel: overrides?.leftPanel ?? state.leftPanel,
      rightPanel: overrides?.rightPanel ?? state.rightPanel,
      leftPanelSetB: overrides?.leftPanelSetB ?? state.leftPanelSetB,
      rightPanelSetB: overrides?.rightPanelSetB ?? state.rightPanelSetB,
      panelSetToggle: overrides?.panelSetToggle ?? state.panelSetToggle,
    });
  };

  // Load the tree list on initialization
  getTreeListAsync()
    .then((treeList) => {
      set({ trees: treeList });
    })
    .catch((error) => {
      console.error('Failed to load tree list', error);
    });

  if (storedTreeId) {
    loadTree(storedTreeId)
      .then((tree) => {
        // Load the appropriate settings based on the tree's settings mode
        const settingsMode = loadTreeSettingsMode(tree.id);
        let newSettings: Settings;
        if (settingsMode === 'tree-specific') {
          // Check if tree-specific settings already exist
          const hasExistingSettings = typeof window !== 'undefined' &&
            typeof window.localStorage !== 'undefined' &&
            window.localStorage.getItem(TREE_SETTINGS_STORAGE_KEY_PREFIX + tree.id) !== null;

          if (hasExistingSettings) {
            newSettings = loadTreeSpecificSettings(tree.id);
          } else {
            // First time using tree-specific mode for this tree
            // Copy current global settings as the starting point (consistent with manual toggle)
            newSettings = loadSettings();
            persistTreeSpecificSettings(tree.id, newSettings);
          }
        } else {
          newSettings = loadSettings();
        }

        // Keep the saved currentNodeId instead of resetting to root
        set({ currentTree: tree, settings: newSettings });
      })
      .catch((error) => {
        console.error(`Failed to load stored tree ${storedTreeId}`, error);
        persistCurrentTreeId(null);
      });
  }

  return {
    trees: [],
    currentTree: null,

    leftPanel: uiState.leftPanel,
    rightPanel: uiState.rightPanel,
    leftPanelSetB: uiState.leftPanelSetB,
    rightPanelSetB: uiState.rightPanelSetB,
    panelSetToggle: uiState.panelSetToggle,

    bottomPanelHeight: uiState.bottomPanelHeight,
    ribbonWindow: uiState.ribbonWindow,

    terminalMessages: [],
    terminalVerbose: false,

    scouts: loadScouts(),

    copilot: loadCopilot(),

    scoutStartRequest: null,

    settings: loadSettings(),

    automaticBookmarkConfig: persistedAutomaticBookmarkConfig,

    tuning: loadTuning(),

  loadTreeList: async () => {
    const treeList = await getTreeListAsync();
    set({ trees: treeList });
  },

  selectTree: async (treeId: string) => {
    flushTreeSave();
    try {
      const tree = await loadTree(treeId);

      // Load the appropriate settings based on the tree's settings mode
      const settingsMode = loadTreeSettingsMode(tree.id);
      let newSettings: Settings;
      if (settingsMode === 'tree-specific') {
        // Check if tree-specific settings already exist
        const hasExistingSettings = typeof window !== 'undefined' &&
          typeof window.localStorage !== 'undefined' &&
          window.localStorage.getItem(TREE_SETTINGS_STORAGE_KEY_PREFIX + tree.id) !== null;

        if (hasExistingSettings) {
          newSettings = loadTreeSpecificSettings(tree.id);
        } else {
          // First time using tree-specific mode for this tree
          // Copy current global settings as the starting point (consistent with manual toggle)
          newSettings = loadSettings();
          persistTreeSpecificSettings(tree.id, newSettings);
        }
      } else {
        newSettings = loadSettings();
      }

      // Keep the saved currentNodeId instead of resetting to root
      set({ currentTree: tree, settings: newSettings });
      persistCurrentTreeId(treeId);
    } catch (error) {
      console.error(`Failed to select tree ${treeId}`, error);
      set({ currentTree: null, settings: loadSettings() });
      persistCurrentTreeId(null);
    } finally {
      flushTreeSave();
    }
  },

  createTree: async (name: string) => {
    flushTreeSave();
    const tree = await createNewTree(name);
    const trees = get().trees;
    // A new tree uses global settings, not the previous tree's own
    set({ trees: [...trees, tree.id], currentTree: tree, settings: loadSettings() });
    persistCurrentTreeId(tree.id);
  },

  renameTree: async (newName: string) => {
    const currentTree = get().currentTree;
    if (!currentTree) {
      throw new Error('No tree selected');
    }

    const oldTreeId = currentTree.id;
    flushTreeSave();
    const renamedTree = await renameTreeFromFS(oldTreeId, newName);

    // Migrate tree-specific settings and settings mode to new tree ID
    const settingsMode = loadTreeSettingsMode(oldTreeId);
    if (settingsMode === 'tree-specific') {
      // Copy tree-specific settings to new ID
      const treeSettings = loadTreeSpecificSettings(oldTreeId);
      persistTreeSpecificSettings(renamedTree.id, treeSettings);
      deleteTreeSpecificSettings(oldTreeId);
    }

    // Migrate settings mode preference
    persistTreeSettingsMode(renamedTree.id, settingsMode);
    deleteTreeSettingsMode(oldTreeId);

    // Update the trees list
    const trees = get().trees.map(id => id === oldTreeId ? renamedTree.id : id);

    // Keep the tree in memory (agents' locks, changes made during the rename) rather than the copy read back from disk
    const latestTree = get().currentTree;
    const renamedCurrentTree = latestTree?.id === oldTreeId
      ? { ...latestTree, id: renamedTree.id, name: renamedTree.name }
      : renamedTree;

    set({ trees, currentTree: renamedCurrentTree });
    persistCurrentTreeId(renamedTree.id);
    flushTreeSave();
  },

  deleteTree: async (treeId: string) => {
    await deleteTreeFromFS(treeId);
    // Clean up tree-specific settings and settings mode preference
    deleteTreeSpecificSettings(treeId);
    deleteTreeSettingsMode(treeId);
    const trees = get().trees.filter(id => id !== treeId);
    const currentTree = get().currentTree;

    // If we deleted the current tree, clear it
    if (currentTree?.id === treeId) {
      set({ trees, currentTree: null, settings: loadSettings() });
      persistCurrentTreeId(null);
    } else {
      set({ trees });
    }
  },

  extractSubtree: async (name: string) => {
    const currentTree = get().currentTree;
    if (!currentTree) {
      throw new Error('No tree selected');
    }

    const newTree = await extractSubtreeFromFS(currentTree, currentTree.currentNodeId, name);

    // Inherit parent tree's settings mode and tree-specific settings
    const parentSettingsMode = loadTreeSettingsMode(currentTree.id);
    persistTreeSettingsMode(newTree.id, parentSettingsMode);

    if (parentSettingsMode === 'tree-specific') {
      // Copy parent's tree-specific settings to the new subtree
      const parentSettings = loadTreeSpecificSettings(currentTree.id);
      persistTreeSpecificSettings(newTree.id, parentSettings);
    }

    const trees = get().trees;
    set({ trees: [...trees, newTree.id] });
  },

  setCurrentNode: (nodeId: string) => {
    const tree = get().currentTree;
    if (!tree) return;

    set({
      currentTree: {
        ...tree,
        nodes: new Map(tree.nodes),
        currentNodeId: nodeId,
      },
    });

    flushTreeSave();
  },

  updateNodeText: (nodeId: string, text: string) => {
    const tree = get().currentTree;
    if (!tree) return;

    const node = tree.nodes.get(nodeId);
    if (!node || node.locked) return;

    node.text = normalizeLineEndings(text);
    tree.nodes.set(nodeId, node);

    set({ currentTree: { ...tree, nodes: new Map(tree.nodes) } });
    scheduleTreeSave();
  },

  lockNode: (
    nodeId: string,
    reason: 'expanding' | 'scout-active' | 'witness-active' | 'copilot-deciding' | 'trident-active'
  ) => {
    const tree = get().currentTree;
    if (!tree) return false;

    const node = tree.nodes.get(nodeId);
    if (!node) return false;

    // Don't overwrite locks from other agents
    if (node.locked && node.lockReason !== reason) {
      console.warn(`[Lock Conflict] Cannot lock node ${nodeId.substring(0, 16)} with ${reason} - already locked with ${node.lockReason}`);
      return false;
    }

    // Already locked for the same reason - treat as success
    if (node.locked) {
      return true;
    }

    node.locked = true;
    node.lockReason = reason;
    tree.nodes.set(nodeId, node);

    set({ currentTree: { ...tree, nodes: new Map(tree.nodes) } });
    return true;
  },

  unlockNode: (nodeId: string) => {
    const tree = get().currentTree;
    if (!tree) return;

    const node = tree.nodes.get(nodeId);
    if (!node) return;

    node.locked = false;
    node.lockReason = undefined;
    tree.nodes.set(nodeId, node);

    set({ currentTree: { ...tree, nodes: new Map(tree.nodes) } });
  },

  addNode: (parentId: string, text: string) => {
    const tree = get().currentTree;
    if (!tree) return '';

    const parent = tree.nodes.get(parentId);
    if (!parent) return '';

    if (
      parent.locked &&
      parent.lockReason !== 'expanding' &&
      parent.lockReason !== 'scout-active' &&
      parent.lockReason !== 'witness-active' &&
      parent.lockReason !== 'copilot-deciding' &&
      parent.lockReason !== 'trident-active'
    ) {
      return '';
    }

    const nodeId = `node_${crypto.randomUUID()}`;
    const newNode: TreeNode = {
      id: nodeId,
      text: normalizeLineEndings(text),
      parentId,
      childIds: [],
      locked: false,
    };

    parent.childIds.push(nodeId);
    tree.nodes.set(nodeId, newNode);
    tree.nodes.set(parentId, parent);

    set({ currentTree: { ...tree, nodes: new Map(tree.nodes) } });
    flushTreeSave();

    return nodeId;
  },

  splitNodeAt: (nodeId: string, splitIndex: number, options) => {
    const tree = get().currentTree;
    if (!tree) return null;

    const node = tree.nodes.get(nodeId);
    if (!node) return null;

    if (node.locked || splitIndex < 0 || splitIndex > node.text.length) {
      return null;
    }

    const requireUnlockedChildren = options?.requireUnlockedChildren ?? false;
    const originalChildren = [...node.childIds];

    if (requireUnlockedChildren) {
      for (const childId of originalChildren) {
        const child = tree.nodes.get(childId);
        if (child?.locked) {
          return null;
        }
      }
    }

    const textBefore = node.text.slice(0, splitIndex);
    const textAfter = node.text.slice(splitIndex);

    const newChildId = `node_${crypto.randomUUID()}`;
    const newChild: TreeNode = {
      id: newChildId,
      text: textAfter,
      parentId: nodeId,
      childIds: originalChildren,
      locked: false,
    };

    node.text = textBefore;
    node.childIds = [newChildId];
    tree.nodes.set(nodeId, node);

    for (const childId of originalChildren) {
      const child = tree.nodes.get(childId);
      if (!child) continue;
      child.parentId = newChildId;
      tree.nodes.set(childId, child);
    }

    tree.nodes.set(newChildId, newChild);

    set({
      currentTree: {
        ...tree,
        nodes: new Map(tree.nodes),
      },
    });
    flushTreeSave();

    return newChildId;
  },

  deleteNode: (nodeId: string) => {
    const tree = get().currentTree;
    if (!tree || nodeId === tree.rootId) return;

    const node = tree.nodes.get(nodeId);
    if (!node || (node.locked && node.lockReason !== 'witness-active' && node.lockReason !== 'copilot-deciding' && node.lockReason !== 'trident-active')) return;

    const parent = tree.nodes.get(node.parentId!);
    if (!parent || (parent.locked && parent.lockReason !== 'witness-active' && parent.lockReason !== 'copilot-deciding' && parent.lockReason !== 'trident-active' && parent.lockReason !== 'scout-active')) return;

    // Don't delete if the node is bookmarked (bookmarked nodes are anchors)
    const nodeIsBookmarked = tree.bookmarkedNodeIds.includes(nodeId);
    if (nodeIsBookmarked) {
      return;
    }

    // Get the index before removing from parent's children
    const deletedIndex = parent.childIds.indexOf(nodeId);

    // Remove from parent's children
    parent.childIds = parent.childIds.filter(id => id !== nodeId);
    tree.nodes.set(node.parentId!, parent);

    // Collect all node IDs that will be deleted (for bookmark cleanup)
    const deletedNodeIds = new Set<string>();
    const collectDeletedIds = (id: string) => {
      deletedNodeIds.add(id);
      const n = tree.nodes.get(id);
      if (n) {
        n.childIds.forEach(collectDeletedIds);
      }
    };
    collectDeletedIds(nodeId);

    // Recursively delete all children
    const deleteRecursive = (id: string) => {
      const n = tree.nodes.get(id);
      if (!n) return;
      n.childIds.forEach(deleteRecursive);
      tree.nodes.delete(id);
    };
    deleteRecursive(nodeId);

    // Remove deleted nodes from bookmarks
    const updatedBookmarks = tree.bookmarkedNodeIds.filter(id => !deletedNodeIds.has(id));
    tree.bookmarkedNodeIds = updatedBookmarks;

    // Navigate to sibling or parent (only if the current node was deleted, itself or with an ancestor)
    let newCurrentId = tree.currentNodeId;
    if (deletedNodeIds.has(tree.currentNodeId)) {
      const siblings = parent.childIds; // Already filtered
      if (deletedIndex > 0 && siblings.length >= deletedIndex) {
        // Navigate to previous sibling
        newCurrentId = siblings[deletedIndex - 1];
      } else if (siblings.length > 0) {
        // Navigate to first remaining sibling
        newCurrentId = siblings[0];
      } else {
        // Navigate to parent if no siblings remain
        newCurrentId = node.parentId!;
      }
    }

    set({
      currentTree: {
        ...tree,
        nodes: new Map(tree.nodes),
        currentNodeId: newCurrentId,
        bookmarkedNodeIds: updatedBookmarks,
      }
    });
    flushTreeSave();
  },

  mergeWithParent: (nodeId: string) => {
    const tree = get().currentTree;
    if (!tree || nodeId === tree.rootId) return;

    const node = tree.nodes.get(nodeId);
    if (!node || (node.locked && node.lockReason !== 'witness-active')) return;

    const parent = tree.nodes.get(node.parentId!);
    if (!parent || (parent.locked && parent.lockReason !== 'witness-active')) return;

    const siblingIds = parent.childIds.filter(id => id !== nodeId && tree.nodes.has(id));
    if (siblingIds.length > 0) {
      return;
    }

    // Don't merge if the node is bookmarked (bookmarked nodes are anchors)
    const nodeIsBookmarked = tree.bookmarkedNodeIds.includes(nodeId);
    if (nodeIsBookmarked) {
      return;
    }

    // Append node text to parent (no trimming!)
    const parentText = typeof parent.text === 'string' ? parent.text : '';
    const nodeText = typeof node.text === 'string' ? node.text : '';
    parent.text = parentText + nodeText;

    // Move children to parent
    parent.childIds = parent.childIds.filter(id => id !== nodeId).concat(node.childIds);

    // Update children's parent reference
    node.childIds.forEach(childId => {
      const child = tree.nodes.get(childId);
      if (child) {
        child.parentId = parent.id;
        tree.nodes.set(childId, child);
      }
    });

    tree.nodes.set(parent.id, parent);
    tree.nodes.delete(nodeId);

    // Remove merged node from bookmarks
    const updatedBookmarks = tree.bookmarkedNodeIds.filter(id => id !== nodeId);
    tree.bookmarkedNodeIds = updatedBookmarks;

    // Only switch to parent if the merged node was the current node
    const newCurrentId = tree.currentNodeId === nodeId ? parent.id : tree.currentNodeId;
    set({
      currentTree: {
        ...tree,
        nodes: new Map(tree.nodes),
        currentNodeId: newCurrentId,
        bookmarkedNodeIds: updatedBookmarks,
      }
    });
    flushTreeSave();
  },

  massMerge: () => {
    const tree = get().currentTree;
    if (!tree) return;

    const rootId = tree.rootId;
    const nodesWithDepth: { id: string; depth: number }[] = [];
    const bookmarkedSet = new Set(tree.bookmarkedNodeIds);

    const traverse = (nodeId: string, depth: number) => {
      const node = tree.nodes.get(nodeId);
      if (!node) return;
      nodesWithDepth.push({ id: nodeId, depth });
      node.childIds.forEach(childId => traverse(childId, depth + 1));
    };

    traverse(rootId, 0);
    nodesWithDepth.sort((a, b) => b.depth - a.depth);

    let currentNodeId = tree.currentNodeId;
    let mergedAny = false;
    const deletedBookmarkIds = new Set<string>();

    for (const { id } of nodesWithDepth) {
      if (id === rootId || !tree.nodes.has(id)) {
        continue;
      }

      const node = tree.nodes.get(id);
      if (!node || (node.locked && node.lockReason !== 'witness-active')) {
        continue;
      }

      const parent = node.parentId ? tree.nodes.get(node.parentId) : null;
      if (!parent || (parent.locked && parent.lockReason !== 'witness-active')) {
        continue;
      }

      const siblingIds = parent.childIds.filter(childId => childId !== id && tree.nodes.has(childId));
      if (siblingIds.length > 0) {
        continue;
      }

      // Don't merge if the child is bookmarked (bookmarked nodes are anchors)
      const nodeIsBookmarked = bookmarkedSet.has(id);
      if (nodeIsBookmarked) {
        continue;
      }

      const parentText = typeof parent.text === 'string' ? parent.text : '';
      const nodeText = typeof node.text === 'string' ? node.text : '';
      parent.text = parentText + nodeText;
      parent.childIds = parent.childIds.filter(childId => childId !== id);
      node.childIds.forEach(childId => {
        const child = tree.nodes.get(childId);
        if (child) {
          child.parentId = parent.id;
          tree.nodes.set(childId, child);
          parent.childIds.push(childId);
        }
      });

      tree.nodes.set(parent.id, parent);
      tree.nodes.delete(id);
      deletedBookmarkIds.add(id);

      if (currentNodeId === id) {
        currentNodeId = parent.id;
      }

      mergedAny = true;
    }

    if (!mergedAny) {
      return;
    }

    if (deletedBookmarkIds.size > 0) {
      const updatedBookmarks = tree.bookmarkedNodeIds.filter(id => !deletedBookmarkIds.has(id));
      tree.bookmarkedNodeIds = updatedBookmarks;
    }

    set({
      currentTree: {
        ...tree,
        nodes: new Map(tree.nodes),
        currentNodeId,
        bookmarkedNodeIds: tree.bookmarkedNodeIds,
      }
    });
    flushTreeSave();
  },

  cullAndMergeToBookmarks: () => {
    const tree = get().currentTree;
    if (!tree || tree.bookmarkedNodeIds.length === 0) return;

    const bookmarkedSet = new Set(tree.bookmarkedNodeIds);
    const nodesToKeep = new Set<string>();

    // Add all bookmarked nodes
    bookmarkedSet.forEach(id => nodesToKeep.add(id));

    // Add all ancestors of bookmarked nodes
    bookmarkedSet.forEach(bookmarkId => {
      let currentId: string | null = bookmarkId;
      while (currentId) {
        nodesToKeep.add(currentId);
        const node = tree.nodes.get(currentId);
        if (!node) break;
        currentId = node.parentId;
      }
    });

    // Check if a subtree contains any bookmarks
    const hasBookmarkInSubtree = (nodeId: string): boolean => {
      if (bookmarkedSet.has(nodeId)) return true;
      const node = tree.nodes.get(nodeId);
      if (!node) return false;
      return node.childIds.some(childId => hasBookmarkInSubtree(childId));
    };

    // Add descendants of bookmarked nodes with special logic
    const addDescendantsOfBookmark = (bookmarkId: string) => {
      const node = tree.nodes.get(bookmarkId);
      if (!node) return;

      // Check if this bookmark's subtree contains other bookmarks
      const hasNestedBookmarks = node.childIds.some(childId => hasBookmarkInSubtree(childId));

      if (!hasNestedBookmarks) {
        // No nested bookmarks: keep ALL descendants
        const addAllDescendants = (nodeId: string) => {
          nodesToKeep.add(nodeId);
          const n = tree.nodes.get(nodeId);
          if (!n) return;
          n.childIds.forEach(childId => addAllDescendants(childId));
        };
        node.childIds.forEach(childId => addAllDescendants(childId));
      } else {
        // Has nested bookmarks: only keep paths to those bookmarks
        const addPathsToBookmarks = (nodeId: string) => {
          const n = tree.nodes.get(nodeId);
          if (!n) return;

          // If this node or its subtree has bookmarks, keep it and continue
          if (hasBookmarkInSubtree(nodeId)) {
            nodesToKeep.add(nodeId);
            n.childIds.forEach(childId => addPathsToBookmarks(childId));
          }
          // Otherwise, don't keep this branch
        };
        node.childIds.forEach(childId => addPathsToBookmarks(childId));
      }
    };

    bookmarkedSet.forEach(bookmarkId => addDescendantsOfBookmark(bookmarkId));

    // Delete all nodes not in nodesToKeep
    const nodesToDelete: string[] = [];
    tree.nodes.forEach((_node, nodeId) => {
      if (!nodesToKeep.has(nodeId)) {
        nodesToDelete.push(nodeId);
      }
    });

    // Remove deleted nodes from their parents' childIds
    nodesToDelete.forEach(nodeId => {
      const node = tree.nodes.get(nodeId);
      if (!node || !node.parentId) return;

      const parent = tree.nodes.get(node.parentId);
      if (parent) {
        parent.childIds = parent.childIds.filter(id => id !== nodeId);
        tree.nodes.set(node.parentId, parent);
      }
    });

    // Delete the nodes
    nodesToDelete.forEach(nodeId => {
      tree.nodes.delete(nodeId);
    });

    // Now perform custom mass merge that respects bookmark boundaries
    const rootId = tree.rootId;
    const nodesWithDepth: { id: string; depth: number }[] = [];

    const traverse = (nodeId: string, depth: number) => {
      const node = tree.nodes.get(nodeId);
      if (!node) return;
      nodesWithDepth.push({ id: nodeId, depth });
      node.childIds.forEach(childId => traverse(childId, depth + 1));
    };

    traverse(rootId, 0);
    nodesWithDepth.sort((a, b) => b.depth - a.depth);

    let currentNodeId = tree.currentNodeId;
    const updatedBookmarks = new Set(tree.bookmarkedNodeIds);

    for (const { id } of nodesWithDepth) {
      if (id === rootId || !tree.nodes.has(id)) {
        continue;
      }

      const node = tree.nodes.get(id);
      if (!node || node.locked) {
        continue;
      }

      const parent = node.parentId ? tree.nodes.get(node.parentId) : null;
      if (!parent || parent.locked) {
        continue;
      }

      // Check if node has siblings
      const siblingIds = parent.childIds.filter(childId => childId !== id && tree.nodes.has(childId));
      if (siblingIds.length > 0) {
        continue;
      }

      // Don't merge if the child is bookmarked (bookmarked nodes are anchors)
      const nodeIsBookmarked = updatedBookmarks.has(id);
      if (nodeIsBookmarked) {
        continue;
      }

      // Merge node into parent
      const parentText = typeof parent.text === 'string' ? parent.text : '';
      const nodeText = typeof node.text === 'string' ? node.text : '';
      parent.text = parentText + nodeText;
      parent.childIds = parent.childIds.filter(childId => childId !== id);
      node.childIds.forEach(childId => {
        const child = tree.nodes.get(childId);
        if (child) {
          child.parentId = parent.id;
          tree.nodes.set(childId, child);
          parent.childIds.push(childId);
        }
      });

      tree.nodes.set(parent.id, parent);
      tree.nodes.delete(id);

      if (currentNodeId === id) {
        currentNodeId = parent.id;
      }
    }

    // Update current node if it was deleted
    if (!tree.nodes.has(currentNodeId)) {
      currentNodeId = tree.rootId;
    }

    set({
      currentTree: {
        ...tree,
        nodes: new Map(tree.nodes),
        currentNodeId,
        bookmarkedNodeIds: Array.from(updatedBookmarks),
      }
    });
    flushTreeSave();
  },

  updateSettings: (newSettings: Partial<Settings>) => {
    const state = get();
    const currentTree = state.currentTree;
    const settings = state.settings;

    const merged: Settings = {
      ...settings,
      ...newSettings,
      continuations: {
        ...settings.continuations,
        ...(newSettings.continuations ?? {}),
      },
      assistant: {
        ...settings.assistant,
        ...(newSettings.assistant ?? {}),
      },
    };

    // Determine where to save based on current tree's settings mode
    if (currentTree) {
      const settingsMode = loadTreeSettingsMode(currentTree.id);
      if (settingsMode === 'tree-specific') {
        // Save to tree-specific storage
        persistTreeSpecificSettings(currentTree.id, merged);
        // API keys are shared by all trees, so they're also saved globally
        if ('apiKey' in newSettings || 'tinkerApiKey' in newSettings) {
          persistSettings({ ...loadSettings(), apiKey: merged.apiKey, tinkerApiKey: merged.tinkerApiKey });
        }
      } else {
        // Save to global storage
        persistSettings(merged);
      }
    } else {
      // No tree loaded, save to global
      persistSettings(merged);
    }

    set({ settings: merged });
  },

  getTreeSettingsMode: () => {
    const state = get();
    const currentTree = state.currentTree;

    if (!currentTree) {
      return 'global';
    }

    return loadTreeSettingsMode(currentTree.id);
  },

  setTreeSettingsMode: (mode: 'global' | 'tree-specific') => {
    const state = get();
    const currentTree = state.currentTree;

    if (!currentTree) return;

    // Save the new settings mode preference
    persistTreeSettingsMode(currentTree.id, mode);

    // Load the appropriate settings
    let newSettings: Settings;
    if (mode === 'tree-specific') {
      // Check if tree-specific settings already exist
      const hasExistingSettings = typeof window !== 'undefined' &&
        typeof window.localStorage !== 'undefined' &&
        window.localStorage.getItem(TREE_SETTINGS_STORAGE_KEY_PREFIX + currentTree.id) !== null;

      if (hasExistingSettings) {
        // Load existing tree-specific settings
        newSettings = loadTreeSpecificSettings(currentTree.id);
      } else {
        // First time switching to tree-specific: use current settings as the starting point
        newSettings = { ...state.settings };
        // Save these as the initial tree-specific settings
        persistTreeSpecificSettings(currentTree.id, newSettings);
      }
    } else {
      // Load global settings
      newSettings = loadSettings();
    }

    set({
      settings: newSettings,
    });
  },

  updatePanels: (side: 'left' | 'right', config: Partial<PanelConfig>) => {
    const state = get();
    const isSetB = state.panelSetToggle;

    if (side === 'left') {
      if (isSetB) {
        const updated = { ...state.leftPanelSetB, ...config };
        set({ leftPanelSetB: updated });
        persistCurrentUIState({ leftPanelSetB: updated });
      } else {
        const updated = { ...state.leftPanel, ...config };
        set({ leftPanel: updated });
        persistCurrentUIState({ leftPanel: updated });
      }
    } else {
      if (isSetB) {
        const updated = { ...state.rightPanelSetB, ...config };
        set({ rightPanelSetB: updated });
        persistCurrentUIState({ rightPanelSetB: updated });
      } else {
        const updated = { ...state.rightPanel, ...config };
        set({ rightPanel: updated });
        persistCurrentUIState({ rightPanel: updated });
      }
    }
  },

  togglePanelSet: () => {
    const state = get();
    const newToggle = !state.panelSetToggle;
    set({ panelSetToggle: newToggle });
    persistCurrentUIState({ panelSetToggle: newToggle });
  },

  setBottomPanelHeight: (height: number) => {
    const newHeight = Math.max(0, Math.min(90, height));
    set({ bottomPanelHeight: newHeight });
    persistCurrentUIState({ bottomPanelHeight: newHeight });
  },

  setRibbonWindow: (window: RibbonWindow) => {
    set({ ribbonWindow: window });
    persistCurrentUIState({ ribbonWindow: window });
  },

  addScout: (scout: ScoutConfig) => {
    const scouts = get().scouts;
    const updated = [...scouts, scout];
    set({ scouts: updated });
    persistScouts(updated);
  },

  updateScout: (scoutId: string, updates: Partial<ScoutConfig>) => {
    const scouts = get().scouts;
    const updated = scouts.map((s) => (s.id === scoutId ? { ...s, ...updates } : s));
    set({ scouts: updated });
    persistScouts(updated);
  },

  deleteScout: (scoutId: string) => {
    const scouts = get().scouts;
    const updated = scouts.filter((s) => s.id !== scoutId);
    set({ scouts: updated });
    persistScouts(updated);
  },

  addScoutOutput: (scoutId: string, output: string) => {
    const scouts = get().scouts;
    const updated = scouts.map((s) =>
      s.id === scoutId ? { ...s, outputs: [...s.outputs, output].slice(-MAX_STORED_OUTPUTS) } : s
    );
    set({ scouts: updated });
    persistScouts(updated);
  },

  requestScoutStart: (scoutId: string) => {
    set({ scoutStartRequest: scoutId });
  },

  clearScoutStartRequest: () => {
    set({ scoutStartRequest: null });
  },

  updateCopilot: (updates: Partial<CopilotConfig>) => {
    const copilot = get().copilot;
    const updated = { ...copilot, ...updates };
    set({ copilot: updated });
    persistCopilot(updated);
  },

  addCopilotOutput: (output: string) => {
    const copilot = get().copilot;
    const updated = { ...copilot, outputs: [...copilot.outputs, output].slice(-MAX_STORED_OUTPUTS) };
    set({ copilot: updated });
    persistCopilot(updated);
  },

  toggleBookmark: (nodeId: string) => {
    const tree = get().currentTree;
    if (!tree) return;

    const bookmarkedNodeIds = [...tree.bookmarkedNodeIds];
    const index = bookmarkedNodeIds.indexOf(nodeId);

    if (index >= 0) {
      // Remove bookmark
      bookmarkedNodeIds.splice(index, 1);
    } else {
      // Add bookmark
      bookmarkedNodeIds.push(nodeId);
    }

    const updatedTree = {
      ...tree,
      nodes: new Map(tree.nodes),
      bookmarkedNodeIds,
    };

    set({ currentTree: updatedTree });
    flushTreeSave();
  },

  getNextBookmarkedNode: (currentNodeId: string, direction: 'up' | 'down') => {
    const tree = get().currentTree;
    if (!tree || tree.bookmarkedNodeIds.length === 0) return null;

    const bookmarkedNodeIds = tree.bookmarkedNodeIds;
    const currentIndex = bookmarkedNodeIds.indexOf(currentNodeId);

    if (currentIndex >= 0) {
      // Current node is bookmarked, navigate to next/previous bookmark
      if (direction === 'down') {
        const nextIndex = (currentIndex + 1) % bookmarkedNodeIds.length;
        return bookmarkedNodeIds[nextIndex];
      } else {
        const prevIndex = (currentIndex - 1 + bookmarkedNodeIds.length) % bookmarkedNodeIds.length;
        return bookmarkedNodeIds[prevIndex];
      }
    } else {
      // Current node is not bookmarked, find nearest bookmark
      // For simplicity, navigate to the first bookmark
      return bookmarkedNodeIds[0];
    }
  },

  getNextBookmarkedNodeWithHierarchy: (currentNodeId: string, direction: 'left' | 'right') => {
    const tree = get().currentTree;
    if (!tree || tree.bookmarkedNodeIds.length === 0) return null;

    const bookmarkedNodeIds = tree.bookmarkedNodeIds;

    // Helper function to check if targetId is a descendant of ancestorId
    const isDescendant = (ancestorId: string, targetId: string): boolean => {
      let currentId: string | null = targetId;
      while (currentId) {
        const node = tree.nodes.get(currentId);
        if (!node) return false;
        if (node.parentId === ancestorId) return true;
        if (currentId === ancestorId) return false;
        currentId = node.parentId;
      }
      return false;
    };

    // Helper function to check if targetId is an ancestor of descendantId
    const isAncestor = (targetId: string, descendantId: string): boolean => {
      return isDescendant(targetId, descendantId);
    };

    // Helper function to get depth of a node from current node
    const getDepthFromCurrent = (nodeId: string): number => {
      let depth = 0;
      let currentId: string | null = nodeId;
      while (currentId && currentId !== currentNodeId) {
        const node = tree.nodes.get(currentId);
        if (!node || !node.parentId) return Infinity;
        currentId = node.parentId;
        depth++;
      }
      return currentId === currentNodeId ? depth : Infinity;
    };

    if (direction === 'right') {
      // Prefer descendants (down in hierarchy)
      const descendants = bookmarkedNodeIds.filter(id => isDescendant(currentNodeId, id));
      if (descendants.length > 0) {
        // Find the closest descendant (minimum depth)
        let closestId = descendants[0];
        let minDepth = getDepthFromCurrent(closestId);
        for (const id of descendants) {
          const depth = getDepthFromCurrent(id);
          if (depth < minDepth) {
            minDepth = depth;
            closestId = id;
          }
        }
        return closestId;
      }
      // No descendants, cycle to next bookmark
      const currentIndex = bookmarkedNodeIds.indexOf(currentNodeId);
      if (currentIndex >= 0) {
        const nextIndex = (currentIndex + 1) % bookmarkedNodeIds.length;
        return bookmarkedNodeIds[nextIndex];
      }
      // Current node not bookmarked, return first bookmark
      return bookmarkedNodeIds[0];
    } else {
      // direction === 'left', prefer ancestors (up in hierarchy)
      const ancestors = bookmarkedNodeIds.filter(id => isAncestor(id, currentNodeId));
      if (ancestors.length > 0) {
        // Find the closest ancestor (the one that is most nested, i.e., nearest parent)
        // This means finding the ancestor with the maximum depth from root
        let closestId = ancestors[0];
        let maxDepth = -1;

        for (const id of ancestors) {
          // Calculate depth from root
          let depth = 0;
          let currentId: string | null = id;
          while (currentId) {
            const node = tree.nodes.get(currentId);
            if (!node || !node.parentId) break;
            currentId = node.parentId;
            depth++;
          }

          if (depth > maxDepth) {
            maxDepth = depth;
            closestId = id;
          }
        }
        return closestId;
      }
      // No ancestors, cycle to previous bookmark
      const currentIndex = bookmarkedNodeIds.indexOf(currentNodeId);
      if (currentIndex >= 0) {
        const prevIndex = (currentIndex - 1 + bookmarkedNodeIds.length) % bookmarkedNodeIds.length;
        return bookmarkedNodeIds[prevIndex];
      }
      // Current node not bookmarked, return first bookmark
      return bookmarkedNodeIds[0];
    }
  },

  updateAutomaticBookmarkConfig: (updates: Partial<AutomaticBookmarkConfig>) => {
    const current = get().automaticBookmarkConfig;
    const updated = { ...current, ...updates };
    set({ automaticBookmarkConfig: updated });
    persistAutomaticBookmarkConfig(updated);
  },

  updateTuning: (updates: Partial<TuningConfig>) => {
    const tuning = get().tuning;
    const updated = { ...tuning, ...updates };
    set({ tuning: updated });
    persistTuning(updated);
  },

  addTuningOutput: (output: string) => {
    const tuning = get().tuning;
    const updated = { ...tuning, outputs: [...tuning.outputs, output].slice(-MAX_STORED_OUTPUTS) };
    set({ tuning: updated });
    persistTuning(updated);
  },

  captureDecision: (decision: 'expand' | 'cull', nodeId?: string) => {
    const state = get();
    const tuning = state.tuning;
    const tree = state.currentTree;

    if (!tree) {
      return;
    }

    // Use provided nodeId or fall back to current node
    const targetNodeId = nodeId || tree.currentNodeId;
    const targetNode = tree.nodes.get(targetNodeId);
    if (!targetNode) {
      return;
    }

    // Build context from parent nodes, limited by contextDepth
    const contextNodes: string[] = [];
    let parentId = targetNode.parentId;
    let depth = 0;
    while (parentId && depth < tuning.contextDepth) {
      const parentNode = tree.nodes.get(parentId);
      if (parentNode) {
        contextNodes.unshift(parentNode.text);
        parentId = parentNode.parentId;
        depth++;
      } else {
        break;
      }
    }

    const context = contextNodes.join('');
    const newEntries: any[] = [];
    const outputs: string[] = [];

    // Handle sibling preference capture (for expand only)
    if (decision === 'expand' && tuning.captureSiblingPreference && targetNode.parentId) {
      const parent = tree.nodes.get(targetNode.parentId);
      if (parent) {
        const siblings = parent.childIds
          .map(id => tree.nodes.get(id))
          .filter((n): n is TreeNode => n !== undefined);

        // Only record if there are at least 2 siblings (a real choice)
        // and none of the siblings have been expanded yet
        if (siblings.length >= 2 && siblings.every(s => !s.everExpanded)) {
          // This is the first expansion among siblings
          const continuations = siblings.map(s => s.text);
          const choiceIndex = siblings.findIndex(s => s.id === targetNode.id);

          if (choiceIndex !== -1) {
            newEntries.push({
              type: 'choice',
              context,
              continuations,
              choiceIndex,
            });
            outputs.push('Captured sibling preference choice');
          }
        }
      }
    }

    // Handle expand/cull decision capture (only if not already expanded)
    if (tuning.captureDecisions && !targetNode.everExpanded) {
      newEntries.push({
        type: 'decision',
        context,
        currentNode: targetNode.text,
        decision,
      });
      outputs.push(`Captured ${decision} decision`);
    }

    // Update tuning state if we have new entries
    if (newEntries.length > 0) {
      const updated = {
        ...tuning,
        trainingData: [...tuning.trainingData, ...newEntries],
        outputs: [...tuning.outputs, ...outputs].slice(-MAX_STORED_OUTPUTS),
      };

      set({ tuning: updated });
      persistTuning(updated);
    }
  },

  markNodeExpanded: (nodeId: string) => {
    const tree = get().currentTree;
    if (!tree) return;

    const node = tree.nodes.get(nodeId);
    if (!node) return;

    // Mark the node as ever expanded (in place, like every other mutation, so agents holding this node object see later changes)
    node.everExpanded = true;
    tree.nodes.set(nodeId, node);

    set({ currentTree: { ...tree, nodes: new Map(tree.nodes) } });
    flushTreeSave();
  },

  deleteDecision: (index: number) => {
    const tuning = get().tuning;
    if (index < 0 || index >= tuning.trainingData.length) {
      return;
    }

    const updatedTrainingData = [
      ...tuning.trainingData.slice(0, index),
      ...tuning.trainingData.slice(index + 1)
    ];

    const updated = {
      ...tuning,
      trainingData: updatedTrainingData,
      outputs: [...tuning.outputs, `Deleted decision ${index + 1}`].slice(-MAX_STORED_OUTPUTS),
    };

    set({ tuning: updated });
    persistTuning(updated);
  },

  addTerminalMessage: (type: 'error' | 'debug' | 'info' | 'command', message: string) => {
    const state = get();

    // Only accumulate messages when Terminal is open to prevent RAM issues
    if (state.ribbonWindow !== 'Terminal') {
      return;
    }

    // Skip debug messages when verbose mode is off
    if (type === 'debug' && !state.terminalVerbose) {
      return;
    }

    const messages = state.terminalMessages;
    const newMessage: TerminalMessage = {
      id: `msg_${crypto.randomUUID()}`,
      type,
      message,
      timestamp: new Date(),
    };

    // Limit to 1000 messages - keep most recent
    const MAX_TERMINAL_MESSAGES = 1000;
    const updatedMessages = [...messages, newMessage];
    const limitedMessages = updatedMessages.length > MAX_TERMINAL_MESSAGES
      ? updatedMessages.slice(updatedMessages.length - MAX_TERMINAL_MESSAGES)
      : updatedMessages;

    set({ terminalMessages: limitedMessages });
  },

  clearTerminal: () => {
    set({ terminalMessages: [] });
  },

  toggleTerminalVerbose: () => {
    const currentVerbose = get().terminalVerbose;
    set({ terminalVerbose: !currentVerbose });
  },
  };
});
