export type CodexLaunchSelection =
  | { mode: 'native' }
  | {
      mode: 'override';
      model: string;
      providerId: string;
      providerName: string;
      baseUrl: string;
      wireApi: 'responses';
      apiKeyEnv?: string;
      requiresOpenAiAuth?: boolean;
      supportsWebSockets?: boolean;
      modelCatalogUrl?: string;
      /** Absolute path to a local model catalog JSON file (`-c model_catalog_json=...`). */
      modelCatalogJson?: string;
      /** Positive integer context window override (`-c model_context_window=...`) to neutralize polluted host config. */
      modelContextWindow?: number;
      /** Provider remote compaction protocol capability (`-c model_providers.<id>.capabilities.remote_compaction="v2"`). */
      remoteCompaction?: 'v2';
      requestMaxRetries?: number;
      streamMaxRetries?: number;
      disableFeature?: 'shell_snapshot';
      /** Disable account-level external Apps/Connectors via `-c features.apps=false` on override launches. */
      disableApps?: boolean;
      /** Non-secret routing labels. The launcher may expose argv via process inspection. */
      publicHeaders?: Readonly<Record<string, string>>;
    };
export interface CodexLaunchMaterial {
  /** A flat array to append after "app-server" without invoking a shell. */
  clientArgs: string[];
  /** Pass only to the Codex process. The host owns its separate environment for tools. */
  childOnlyEnv: Readonly<Record<string, string>>;
}
export declare function createCodexLaunchPreset(defaultSelection?: CodexLaunchSelection): {
  /** An explicit selection replaces the default in full. Resolve credentials at launch time. */
  prepare(selection?: CodexLaunchSelection, credentials?: { apiKey: string }): CodexLaunchMaterial;
};
