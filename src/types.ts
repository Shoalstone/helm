export interface TreeNode {
  id: string;
  text: string;
  parentId: string | null;
  childIds: string[];
  locked: boolean;
  lockReason?: 'expanding' | 'scout-active' | 'witness-active' | 'copilot-deciding' | 'trident-active';
  ended?: boolean; // The model ended the text here itself (finish_reason "stop"); the editor marks the end
}

export interface Tree {
  id: string;
  name: string;
  nodes: Map<string, TreeNode>;
  rootId: string;
  currentNodeId: string;
  bookmarkedNodeIds: string[]; // IDs of bookmarked nodes
}

export interface ScoutConfig {
  id: string;
  name: string;
  type: 'Scout' | 'Witness' | 'Campaign' | 'Trident';
  instructions: string;
  vision: number; // Number of parent nodes to include
  range: number; // Branching factor when expanding
  depth: number; // Maximum depth to explore
  active: boolean;
  activeNodeId: string | null;
  outputs: string[]; // Store assistant model outputs
  problem?: string; // Why the last run stopped on its own, such as a failed request
  buttonNumber?: number; // Optional button number for ctrl+x invocation (1-9)
  cycles?: number; // Number of Scout->Witness cycles to run (Campaign only)
  campaignScoutInstructions?: string; // Instructions for the Campaign's Scout phase
  campaignWitnessInstructions?: string; // Instructions for the Campaign's Witness phase
  campaignScoutVision?: number; // Vision for Campaign's Scout phase
  campaignScoutRange?: number; // Range for Campaign's Scout phase
  campaignScoutDepth?: number; // Depth for Campaign's Scout phase
  campaignWitnessVision?: number; // Vision for Campaign's Witness phase
  campaignWitnessRange?: number; // Range for Campaign's Witness phase
  campaignWitnessDepth?: number; // Depth for Campaign's Witness phase
  shotgunEnabled?: boolean; // Enable shotgun mode
  shotgunLayers?: number; // Number of initial layers to shotgun (1-10)
  shotgunRanges?: number[]; // Array of ranges for each shotgunned layer
  prongs?: number; // Number of initial branches for Trident (Trident only)
  tries?: number; // Number of retry attempts per node for Trident (Trident only)
}

export interface CopilotConfig {
  enabled: boolean;
  expansionEnabled: boolean;
  instructions: string;
  vision: number;
  range: number;
  depth: number;
  outputs: string[];
}

export interface ModelSettings {
  modelName: string;
  temperature: number;
  topP: number;
  maxTokens: number;
}

export interface Settings {
  apiKey: string;
  tinkerApiKey?: string; // API key for Thinking Machines' Tinker
  continuations: ModelSettings & {
    branchingFactor: number;
    assistantMode?: boolean;
    savedModels?: string[];
    useCustomEndpoint?: boolean; // Toggle to use custom OpenAI-compatible endpoint
    customBaseUrl?: string; // Custom base URL for OpenAI-compatible API
    customApiKey?: string; // API key for custom endpoint
    customEndpointFormat?: 'openai' | 'raw'; // Format for custom endpoint requests
    enableLogprobs?: boolean; // Toggle to request log probabilities
    topLogprobs?: number; // Number of most likely tokens to return (0-20)
    useTinker?: boolean; // Toggle to continue text with a model on Tinker
    tinkerModelName?: string; // Tinker model name or tinker:// checkpoint path
  };
  assistant: ModelSettings & {
    savedModels?: string[];
    useFineTuningPrompts?: boolean; // Agents use the fixed judge layout instead of their instructions
    useCustomEndpoint?: boolean; // Toggle to use custom OpenAI-compatible endpoint
    customBaseUrl?: string; // Custom base URL for OpenAI-compatible API
    customApiKey?: string; // API key for custom endpoint
    customEndpointFormat?: 'openai' | 'raw'; // Format for custom endpoint requests
    useTinker?: boolean; // Toggle to use a chat model on Tinker
    tinkerModelName?: string; // Tinker model name or tinker:// checkpoint path
  };
}

export interface TrainingConfig {
  record: boolean; // Record training data (the training log, src/utils/trainingLog.ts) in every tree
}

export type PanelModule =
  | 'Tree'
  | 'Graph'
  | 'Agents'
  | 'Copilot'
  | 'Actions'
  | 'Settings'
  | 'Training'
  | null;

export interface PanelConfig {
  top: PanelModule;
  bottom: PanelModule;
}
