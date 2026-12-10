import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { AmountUnitProvider } from 'chia-gaming-ui/blocks/amount-unit';

import { useSavedAmountUnit } from './amountUnit';
import HubScreen from './hub';
import { hubSessionFromParentMessage } from './iframeAuth';

function HubApp() {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [amountUnit, setAmountUnit] = useSavedAmountUnit();

  useEffect(() => {
    if (window.parent === window) return;
    const handleMessage = (event: MessageEvent) => {
      const receivedSessionId = hubSessionFromParentMessage(event, window.parent);
      if (receivedSessionId !== null) setSessionId(receivedSessionId);
    };
    window.addEventListener('message', handleMessage);
    window.parent.postMessage({ type: 'hub-auth-request' }, '*');
    return () => {
      window.removeEventListener('message', handleMessage);
    };
  }, []);

  return sessionId === null ? null : (
    <AmountUnitProvider unit={amountUnit} onUnitChange={setAmountUnit}>
      <HubScreen sessionId={sessionId} />
    </AmountUnitProvider>
  );
}

const container = document.getElementById('root');
const root = createRoot(container!);

root.render(<HubApp />);
