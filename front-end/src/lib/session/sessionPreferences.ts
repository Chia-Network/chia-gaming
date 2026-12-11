import { DEFAULT_AMOUNT_UNIT, type AmountUnit } from 'chia-gaming-ui/lib/amount';

import { DEFAULT_TRANSACTION_FEE_MOJOS } from '../../constants/fees';
import type {
  BlockchainType,
  ChiaNetwork,
  SessionPreferencesSave,
  DurableApplicationState,
} from './saveEnvelope';

export interface SessionPreferenceQueries {
  myHubPlayerId: string | undefined;
  blockchainType: BlockchainType | undefined;
  network: ChiaNetwork;
  alias: string | undefined;
  theme: 'dark' | 'light' | undefined;
  cardDecks: Readonly<Record<string, string>>;
  defaultFee: bigint;
  amountUnit: AmountUnit;
  activeTab: string | undefined;
  unreadGame: boolean;
  walletAlert: boolean;
  hubAlert: boolean;
  hubUrl: string | undefined;
  lastHubUrl: string | undefined;
  knownHubUrls: readonly string[];
}

export type SessionPreferenceUpdate =
  | { key: 'network'; value: ChiaNetwork }
  | { key: 'alias'; value: string }
  | { key: 'theme'; value: 'dark' | 'light' }
  | { key: 'cardDecks'; value: Record<string, string> }
  | { key: 'defaultFee'; value: bigint }
  | { key: 'amountUnit'; value: AmountUnit }
  | { key: 'activeTab'; value: string }
  | { key: 'unreadGame' | 'walletAlert' | 'hubAlert'; value: boolean }
  | { key: 'hubUrl' | 'lastHubUrl'; value: string | undefined }
  | { key: 'knownHubUrls'; value: string[] };

/** Most hubs remembered as previously connected. */
export const KNOWN_HUB_LIMIT = 20;

/** Move `origin` to the front of the known-hub list, keeping it bounded. */
export function withKnownHub(known: readonly string[], origin: string): string[] {
  return [origin, ...known.filter((url) => url !== origin)].slice(0, KNOWN_HUB_LIMIT);
}

export function selectSessionPreference<K extends keyof SessionPreferenceQueries>(
  state: DurableApplicationState,
  key: K,
): SessionPreferenceQueries[K] {
  const preferences = state.preferences;
  const values: SessionPreferenceQueries = {
    myHubPlayerId: state.identity.myHubPlayerId,
    blockchainType: preferences.blockchainType,
    network: preferences.network ?? 'mainnet',
    alias: preferences.alias,
    theme: preferences.theme,
    cardDecks: preferences.cardDecks ?? {},
    defaultFee: preferences.defaultFee ?? DEFAULT_TRANSACTION_FEE_MOJOS,
    amountUnit: preferences.amountUnit ?? DEFAULT_AMOUNT_UNIT,
    activeTab: preferences.activeTab,
    unreadGame: preferences.unreadGame ?? false,
    walletAlert: preferences.walletAlert ?? false,
    hubAlert: preferences.hubAlert ?? false,
    hubUrl: preferences.hubUrl,
    lastHubUrl: preferences.lastHubUrl,
    knownHubUrls: preferences.knownHubUrls ?? [],
  };
  return values[key];
}

export function applySessionPreferenceUpdate(
  state: DurableApplicationState,
  update: SessionPreferenceUpdate,
): DurableApplicationState {
  return {
    ...state,
    preferences: {
      ...state.preferences,
      ...preferencePatch(update),
    },
  };
}

function preferencePatch(update: SessionPreferenceUpdate): Partial<SessionPreferencesSave> {
  switch (update.key) {
    case 'unreadGame':
    case 'walletAlert':
    case 'hubAlert':
      return { [update.key]: update.value || undefined };
    case 'hubUrl':
    case 'lastHubUrl':
      return { [update.key]: update.value || undefined };
    case 'knownHubUrls':
      return { knownHubUrls: update.value.length > 0 ? update.value : undefined };
    default:
      return { [update.key]: update.value };
  }
}
