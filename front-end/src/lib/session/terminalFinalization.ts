import type { CoinOfInterestEntry } from '../../types/ChiaGaming';
import { StorageAuthorityLostError, StorageAuthorityRequiredError } from './indexedDb';
import { markSavedSession } from './saveCoordination';
import { selectDashboardCoins } from './selectors';
import type { SessionController } from './SessionController';
import {
  buildDurableApplicationState,
  type TerminalCapture as TerminalSnapshotInput,
} from './sessionMachinePersist';
import { storageRepository } from './storageRepository';
import type { SessionModel } from './types';

export interface TerminalSessionIdentity {
  myName: string;
  opponentName?: string;
  iStarted: boolean;
}

export type TerminalCapture = Omit<TerminalSnapshotInput, 'walletProviderScope'> & {
  controller: SessionController;
};

export interface TerminalFinalizationDependencies {
  persistTerminal(capture: TerminalCapture): Promise<void>;
  updateMarker: () => void;
  teardown: (controller: SessionController) => void;
}

const defaultDependencies: TerminalFinalizationDependencies = {
  persistTerminal: async (capture) => {
    const input: TerminalSnapshotInput = {
      ...capture,
      walletProviderScope: capture.controller.getWalletProviderScope(),
    };
    const snapshot = storageRepository.patchApplicationState((root) =>
      buildDurableApplicationState(root, input)!,
    );
    await storageRepository.write(snapshot);
  },
  updateMarker: markSavedSession,
  teardown: (controller) => controller.cleanup(),
};

const pendingFinalizations = new WeakMap<SessionController, Promise<TerminalFinalizationResult>>();

export interface TerminalFinalizationResult {
  model: SessionModel;
  identity: TerminalSessionIdentity;
  coins: CoinOfInterestEntry[];
  saveFailed: boolean;
}

export function finalizeTerminalSession(
  args: {
    controller: SessionController;
    identity: TerminalSessionIdentity;
  },
  overrides: Partial<TerminalFinalizationDependencies> = {},
): Promise<TerminalFinalizationResult> {
  const dependencies = { ...defaultDependencies, ...overrides };
  const existing = pendingFinalizations.get(args.controller);
  if (existing) return existing;

  const identity = { ...args.identity };

  const finalization = (async () => {
    const snapshot = await args.controller.quiesceAndSealForTerminalFinalization();
    const model = structuredClone(snapshot.model);
    const coins = selectDashboardCoins(model, snapshot.coinsOfInterest);
    const capture: TerminalCapture = {
      kind: 'terminal',
      controller: args.controller,
      model,
      identity: {
        iStarted: identity.iStarted,
        myAlias: identity.myName,
        opponentAlias: identity.opponentName ?? null,
      },
      coinsOfInterest: coins,
    };
    let saveFailed = false;
    try {
      await dependencies.persistTerminal(capture);
    } catch (error) {
      if (
        error instanceof StorageAuthorityLostError ||
        error instanceof StorageAuthorityRequiredError
      ) {
        throw error;
      }
      saveFailed = true;
    }
    dependencies.updateMarker();
    dependencies.teardown(args.controller);
    return { model, identity, coins, saveFailed };
  })();
  pendingFinalizations.set(args.controller, finalization);
  void finalization.then(
    () => pendingFinalizations.delete(args.controller),
    () => pendingFinalizations.delete(args.controller),
  );
  return finalization;
}
