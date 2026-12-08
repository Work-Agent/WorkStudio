import type { ProviderInfoView } from '../../../shared/types.ts';
import { command, useResourceReady } from '../api/bridge.ts';
import { notifyError } from './notices.ts';

export const SIMBALINK_PROVIDER = 'simbalink';

export function useSimbalinkAccount() {
  const { value, ready } = useResourceReady<ProviderInfoView[]>(
    'agent',
    'providers',
    [],
  );
  return {
    account: value.find((provider) => provider.id === SIMBALINK_PROVIDER),
    ready,
  };
}

export async function runSimbalinkAction(
  action: 'openLogin' | 'refreshModels',
): Promise<void> {
  try {
    await command('agent', 'providers', action, {
      providerId: SIMBALINK_PROVIDER,
    });
  } catch (error) {
    notifyError(
      error instanceof Error ? error.message : String(error),
      'account',
    );
  }
}
