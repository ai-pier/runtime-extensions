# @ai-pier/codex-runtime

Prepare model-provider arguments and credentials for a Codex app-server process managed by your own launcher. The factory defaults to the native configuration. Pass a complete override to the factory to make it the default or to `prepare` to select it for one launch.

```ts
import { createCodexLaunchPreset } from '@ai-pier/codex-runtime/launch';

const preset = createCodexLaunchPreset({
  mode: 'override',
  model: 'team-model',
  providerId: 'team',
  providerName: 'Team gateway',
  baseUrl: 'https://gateway.example/v1',
  wireApi: 'responses',
  apiKeyEnv: 'TEAM_API_KEY',
  requiresOpenAiAuth: false,
});

const { clientArgs, childOnlyEnv } = preset.prepare(undefined, { apiKey: token });
const native = preset.prepare({ mode: 'native' });
```

Append `clientArgs` to the app-server argument array. Add `childOnlyEnv` only to the model process environment. The host controls the executable, transport, tool environment, approvals and existing session lifecycle. Use `publicHeaders` for non-secret routing labels. Credentials must come from the host at launch time. The runtime supports CommonJS and ESM.

From this directory, `npm pack --pack-destination /tmp` produces `/tmp/ai-pier-codex-runtime-0.1.0.tgz` ready for installation in a separate host. No build step or runtime dependency is required.
