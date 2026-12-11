import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

const mockJoinHub = jest.fn();
const mockSetAlias = jest.fn();
const mockSendChallenge = jest.fn();
let mockSavedAlias: string | null = null;
let mockPlayers: { id: string; alias: string; status: 'waiting' }[] = [];
let mockPublicId: string | null = null;

jest.mock('../../../../hub/hub-frontend/src/useHubSocket', () => ({
  useHubSocket: jest.fn(() => ({
    players: mockPlayers,
    hubUpdateReceived: mockPlayers.length > 0,
    pendingChallenge: null,
    challengeSent: false,
    isConnected: true,
    isReconnecting: false,
    initialConnectionFailed: false,
    reconnectBlocked: false,
    savedAlias: mockSavedAlias,
    aliasLoaded: true,
    joinHub: mockJoinHub,
    setAlias: mockSetAlias,
    sendChallenge: mockSendChallenge,
    acceptChallenge: jest.fn(),
    declineChallenge: jest.fn(),
    cancelChallenge: jest.fn(),
    setHubAlias: jest.fn(),
    publicId: mockPublicId,
  })),
}));

import { AmountUnitProvider } from 'chia-gaming-ui/blocks/amount-unit';
import HubScreen from '../../../../hub/hub-frontend/src/hub';
import { useHubSocket } from '../../../../hub/hub-frontend/src/useHubSocket';

// The hub app supplies its saved unit above HubScreen.
const hubScreen = () =>
  React.createElement(
    AmountUnitProvider,
    { unit: 'mojo', onUnitChange: () => {} },
    React.createElement(HubScreen, { sessionId: 'ab'.repeat(16) }),
  );

describe('hub automatic join', () => {
  it('does not auto-join again when a manually entered alias is saved', () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { origin: 'https://hub.example' } },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { baseURI: 'https://hub.example/hubs/beta/app/build/' },
    });
    mockSavedAlias = null;
    mockJoinHub.mockClear();
    mockSetAlias.mockClear();

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(hubScreen());
    });

    expect(useHubSocket).toHaveBeenCalledWith('https://hub.example/hubs/beta/', 'ab'.repeat(16));

    const input = renderer!.root.findByProps({ placeholder: 'Your name' });
    act(() => {
      input.props.onChange({ target: { value: 'Alice' } });
    });
    act(() => {
      input.props.onKeyDown({ key: 'Enter' });
    });

    expect(mockSetAlias).toHaveBeenCalledWith('Alice');
    expect(mockJoinHub).toHaveBeenCalledTimes(1);
    expect(mockJoinHub).toHaveBeenCalledWith('Alice');

    mockSavedAlias = 'Alice';
    act(() => {
      renderer!.update(hubScreen());
    });
    expect(mockJoinHub).toHaveBeenCalledTimes(1);
  });

  it('sends a large buy-in without asking for confirmation', () => {
    mockSavedAlias = 'Alice';
    mockPublicId = 'me';
    mockPlayers = [
      { id: 'me', alias: 'Alice', status: 'waiting' },
      { id: 'bob', alias: 'Bob', status: 'waiting' },
    ];
    mockSendChallenge.mockClear();
    try {
      let renderer: ReactTestRenderer | undefined;
      act(() => {
        renderer = create(hubScreen());
      });
      const button = (label: string) =>
        renderer!.root.findAll(
          (node) => node.props.children === label && typeof node.props.onClick === 'function',
        )[0]!;
      act(() => button('Challenge').props.onClick());

      const hundredXch = (100n * 1_000_000_000_000n).toString();
      const buyIn = renderer!.root.find(
        (node) => node.type === 'input' && node.props.inputMode !== undefined,
      );
      act(() => buyIn.props.onChange({ target: { value: hundredXch } }));

      expect(renderer!.root.findAllByProps({ 'data-slot': 'amount-warning' })).toHaveLength(0);
      const send = button('Send Challenge');
      expect(send.props.disabled).toBe(false);
      act(() => send.props.onClick());
      expect(mockSendChallenge).toHaveBeenCalledWith('bob', hundredXch, hundredXch, '15', '15');
    } finally {
      mockPlayers = [];
      mockPublicId = null;
    }
  });
});
