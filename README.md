# Helm

A variant of Janus' [Loom](https://github.com/socketteer/loom) and cosmicoptima's [Obsidian implementation](https://github.com/cosmicoptima/loom) with an emphasis on autonomous exploration and complex tree management.

Join the Discord server: http://discord.gg/qM5qzCDHvK

## Getting Started

A Help text will appear when you first open the application. For quick start, use the dropdowns above the side panels to open the Settings window, and insert an OpenRouter API key with some credits attached. Click the question mark on the bottom right of the text editor for keybinds.

To use [Tinker](https://thinkingmachines.ai/tinker/) instead, insert a Tinker API key in Settings (or leave it empty to use the `TINKER_API_KEY` environment variable, or the key you stored with `tinker auth login`) and check "Use Tinker" under Continuations, Assistant or both. Continuations default to Inkling 2 Mini Base, and the model name also takes any Tinker model or a `tinker://` checkpoint path.

## Features

- Full text editing
- Palette and font options
- Customizable agents for parallel autonomous exploration
- Copilot for local exploration and quality control
- Powerful tree complexity reduction features
- Interactive graph visualization
- OpenRouter and Tinker API integration
- Recording of your choices as training data, for fine-tuning a base model on them ([format](docs/training-log.md))

## Requirements

- Node.js (v18 or higher recommended)
- OpenRouter or Tinker API key

## Installation

Visit the [Releases](https://github.com/Shoalstone/helm/releases) page to install.

## Development

```bash
npm install
```

```bash
npm run dev
```

## Building

```bash
# Build for current platform
npm run build

# Package for macOS
npm run dist:mac

# Package for Windows
npm run dist:win

# Linux
electron-builder --linux --publish never
# run with:
./release/Helm-1.2.0.AppImage --no-sandbox
```

## Credits

Version 1.6 (Tinker support, and fixes to saving, the agents and the text editor) was written by Claude Opus 5.5 at Studio Quire.
Version 1.7 (recording training data, in place of OpenAI fine-tuning) was written by Claude Opus 5.5 at Studio Quire, and the fixes from 1.7.2 to 1.7.4 by Claude Opus 5.6.
