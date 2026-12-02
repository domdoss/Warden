import fs from 'fs';
import path from 'path';

/**
 * Warden first-run config — `data/config.json`.
 *
 * Written by the setup wizard (release/onboard.mjs). Read here so the app can
 * honour the choices; every field is optional and falls back to env / defaults
 * so existing installs (and the dev tree) keep working untouched.
 */

export interface TailscaleConfig {
  enabled?: boolean;
  authKey?: string;
  hostname?: string;
}

export interface WardenConfig {
  assistantName?: string;
  timezone?: string;
  workspaceRoot?: string;
  ollamaUrl?: string;
  marmEnabled?: boolean;
  browserEnabled?: boolean;
  telegramBotToken?: string;
  imagegenModelsDir?: string;
  deepseekApiKey?: string;
  atlasModel?: string;
  vulkanModel?: string;
  tailscale?: TailscaleConfig;
  onboarded?: boolean;
}

const CONFIG_PATH = path.resolve(process.cwd(), 'data', 'config.json');

let cached: WardenConfig | null = null;

export function readWardenConfig(): WardenConfig {
  if (cached) return cached;
  try {
    cached = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as WardenConfig;
  } catch {
    cached = {};
  }
  return cached;
}

export function configPath(): string {
  return CONFIG_PATH;
}

export function configExists(): boolean {
  return fs.existsSync(CONFIG_PATH);
}
