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
    pendingChallenges: [],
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

import HubScreen from '../../../../hub/hub-frontend/src/hub';
import { useHubSocket } from '../../../../hub/hub-frontend/src/useHubSocket';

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
      renderer = create(React.createElement(HubScreen, { sessionId: 'ab'.repeat(16) }));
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
      renderer!.update(React.createElement(HubScreen, { sessionId: 'ab'.repeat(16) }));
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
        renderer = create(React.createElement(HubScreen, { sessionId: 'ab'.repeat(16) }));
      });
      const button = (label: string) =>
        renderer!.root.findAll(
          (node) => node.props.children === label && typeof node.props.onClick === 'function',
        )[0]!;
      act(() => button('Challenge').props.onClick());

      const buyIn = renderer!.root.find(
        (node) => node.type === 'input' && node.props.inputMode === 'decimal',
      );
      expect(buyIn.props.value).toBe('0.0000000001');
      act(() => buyIn.props.onChange({ target: { value: '100' } }));

      expect(renderer!.root.findAllByProps({ 'data-slot': 'amount-warning' })).toHaveLength(0);
      const send = button('Send Challenge');
      expect(send.props.disabled).toBe(false);
      act(() => send.props.onClick());
      const hundredXch = (100n * 1_000_000_000_000n).toString();
      expect(mockSendChallenge).toHaveBeenCalledWith('bob', hundredXch, hundredXch, '15', '15');
    } finally {
      mockPlayers = [];
      mockPublicId = null;
    }
  });

  it('blocks Send Challenge while a buy-in is not a valid amount', () => {
    mockSavedAlias = 'Alice';
    mockPublicId = 'me';
    mockPlayers = [
      { id: 'me', alias: 'Alice', status: 'waiting' },
      { id: 'bob', alias: 'Bob', status: 'waiting' },
    ];
    try {
      let renderer: ReactTestRenderer | undefined;
      act(() => {
        renderer = create(React.createElement(HubScreen, { sessionId: 'ab'.repeat(16) }));
      });
      const button = (label: string) =>
        renderer!.root.findAll(
          (node) => node.props.children === label && typeof node.props.onClick === 'function',
        )[0]!;
      act(() => button('Challenge').props.onClick());
      const buyIn = () =>
        renderer!.root.find((node) => node.type === 'input' && node.props.inputMode === 'decimal');
      act(() => buyIn().props.onChange({ target: { value: '0' } }));
      expect(button('Send Challenge').props.disabled).toBe(true);
      act(() => buyIn().props.onChange({ target: { value: '0.5' } }));
      expect(button('Send Challenge').props.disabled).toBe(false);
    } finally {
      mockPlayers = [];
      mockPublicId = null;
    }
  });
});
