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
  beforeEach(() => {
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
    mockSendChallenge.mockClear();
    mockPlayers = [];
    mockPublicId = null;
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });

  it('does not auto-join again when a manually entered alias is saved', () => {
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

  function challenge() {
    mockSavedAlias = 'Alice';
    mockPublicId = 'me';
    mockPlayers = [
      { id: 'me', alias: 'Alice', status: 'waiting' },
      { id: 'bob', alias: 'Bob', status: 'waiting' },
    ];
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<HubScreen sessionId={'ab'.repeat(16)} />);
    });
    const button = (label: string) =>
      renderer.root.findAll(
        (node) => node.props.children === label && typeof node.props.onClick === 'function',
      )[0]!;
    act(() => button('Challenge').props.onClick());
    const amounts = () =>
      renderer.root.findAll((node) => node.type === 'input' && node.props.inputMode === 'decimal');
    return {
      root: renderer.root,
      amounts,
      edit: (value: string, index = 0) =>
        act(() => amounts()[index]!.props.onChange({ target: { value } })),
      different: (checked: boolean) =>
        act(() =>
          renderer.root.findByProps({ type: 'checkbox' }).props.onChange({ target: { checked } }),
        ),
      send: () => button('Send Challenge'),
    };
  }

  it('sends a large buy-in without asking for confirmation', () => {
    const { root, amounts, edit, send } = challenge();
    expect(amounts()[0]!.props.value).toBe('0.0000000001');
    edit('100');
    expect(root.findAllByProps({ 'data-slot': 'amount-warning' })).toHaveLength(0);
    expect(send().props.disabled).toBe(false);
    act(() => send().props.onClick());
    const hundredXch = (100n * 1_000_000_000_000n).toString();
    expect(mockSendChallenge).toHaveBeenCalledWith('bob', hundredXch, hundredXch, '15', '15');
  });

  it('blocks Send Challenge while a buy-in is not a valid amount', () => {
    const { edit, send } = challenge();
    edit('0');
    expect(send().props.disabled).toBe(true);
    edit('0.5');
    expect(send().props.disabled).toBe(false);
  });

  it('copies the visible draft when switching to different amounts and validates both', () => {
    const { amounts, edit, different, send } = challenge();
    edit('30');
    edit('');
    different(true);
    expect(amounts().map((input) => input.props.value)).toEqual(['', '']);
    expect(send().props.disabled).toBe(true);
    edit('1');
    expect(send().props.disabled).toBe(true);
    act(() => amounts()[0]!.props.onKeyDown({ key: 'Enter', nativeEvent: {} }));
    expect(mockSendChallenge).not.toHaveBeenCalled();
    edit('2', 1);
    expect(send().props.disabled).toBe(false);
    different(false);
    expect(amounts()[0]!.props.value).toBe('');
    expect(send().props.disabled).toBe(true);
    edit('0.5');
    different(true);
    expect(amounts().map((input) => input.props.value)).toEqual(['0.5', '0.5']);
    edit('0', 1);
    expect(send().props.disabled).toBe(true);
    edit('0.25', 1);
    act(() => send().props.onClick());
    expect(mockSendChallenge).toHaveBeenCalledWith(
      'bob',
      '500000000000',
      '250000000000',
      '15',
      '15',
    );
  });

  it('only sends on Enter outside composition', () => {
    const { amounts } = challenge();
    const enter = (nativeEvent: Partial<KeyboardEvent>) =>
      act(() => amounts()[0]!.props.onKeyDown({ key: 'Enter', nativeEvent }));
    enter({ isComposing: true });
    expect(mockSendChallenge).not.toHaveBeenCalled();
    enter({ keyCode: 229 });
    expect(mockSendChallenge).not.toHaveBeenCalled();
    enter({});
    expect(mockSendChallenge).toHaveBeenCalledTimes(1);
  });
});
