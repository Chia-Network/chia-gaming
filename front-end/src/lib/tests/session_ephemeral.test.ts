import React from 'react';
import { act, create } from 'react-test-renderer';
import type { LiveGamePort } from '@games/host';
import { useGameSession, type UseGameSessionResult } from '../../hooks/useGameSession';
import { createSessionModel } from '../session/model';
import { SessionController } from '../session/SessionController';
import type { SessionPresentation } from '../session/sessionFrontend';

function presentation(
  phase: SessionPresentation['phase'],
  channelReady = true,
): SessionPresentation {
  return { model: createSessionModel(), phase, hand: null, coins: [], channelReady };
}

describe('ephemeral frames after play goes on chain', () => {
  it('stops sending and delivering frames once play leaves the channel', () => {
    const sent: Uint8Array[] = [];
    let deliver!: (body: Uint8Array) => void;
    const controller = new SessionController(null, 'ephemeral-test', 0n, 0n, {
      sendMessage: () => true,
      sendAck: () => true,
      sendEphemeral: (body) => {
        sent.push(body);
        return true;
      },
      onEphemeral: (listener) => {
        deliver = listener;
        return () => {};
      },
    });
    const internals = controller as unknown as { published: SessionPresentation };
    const port = controller.frontend.game;
    const received: Uint8Array[] = [];
    port.onEphemeral!((body) => received.push(body));

    internals.published = presentation('off-chain');
    expect(port.sendEphemeral!(Uint8Array.of(1))).toBe(true);
    deliver(Uint8Array.of(2));
    expect(sent).toEqual([Uint8Array.of(1)]);
    expect(received).toEqual([Uint8Array.of(2)]);

    for (const closed of [presentation('off-chain', false), presentation('on-chain')]) {
      internals.published = closed;
      expect(port.sendEphemeral!(Uint8Array.of(3))).toBe(false);
      deliver(Uint8Array.of(4));
    }
    expect(sent).toEqual([Uint8Array.of(1)]);
    expect(received).toEqual([Uint8Array.of(2)]);
  });

  it('mounts a port without ephemeral frames once play goes on chain', () => {
    const game: LiveGamePort = {
      isChannelReady: () => true,
      dispatch: jest.fn(),
      sendEphemeral: () => true,
      onEphemeral: () => () => {},
    };
    const ports: LiveGamePort[] = [];
    function Probe({ shown }: { shown: SessionPresentation }) {
      const session: UseGameSessionResult = useGameSession(
        { iStarted: true, myContribution: 1n, theirContribution: 1n, perGameAmount: 1n },
        { dispatch: jest.fn(), game },
        () => {},
        null,
        shown,
      );
      if (!session.handSource.frozen) ports.push(session.handSource.port);
      return null;
    }
    const element = (shown: SessionPresentation) => React.createElement(Probe, { shown });
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(element(presentation('off-chain')));
    });
    act(() => renderer.update(element(presentation('off-chain'))));
    act(() => renderer.update(element(presentation('on-chain'))));
    act(() => renderer.update(element(presentation('on-chain'))));
    act(() => renderer.unmount());

    const [first, second, onChain, stillOnChain] = ports.slice(-4);
    // The port keeps its identity while nothing changes, so games keep their effects.
    expect(first).toBe(game);
    expect(second).toBe(game);
    expect(onChain).not.toBe(game);
    expect(stillOnChain).toBe(onChain);
    expect(onChain.sendEphemeral).toBeUndefined();
    expect(onChain.onEphemeral).toBeUndefined();
    onChain.dispatch({ type: 'state-changed' });
    expect(game.dispatch).toHaveBeenCalledWith({ type: 'state-changed' });
  });
});
