import { createApplication } from '../application/Application';
import { releaseLeaseIfOwner } from '../session/saveCoordination';
import { storageRepository } from '../session/storageRepository';
import './save.harness';

describe('amount unit preference', () => {
  beforeEach(async () => {
    storageRepository._resetForTests();
    await storageRepository.claimApplicationState();
  });

  it('defaults to mojos', () => {
    expect(storageRepository.query('amountUnit')).toBe('mojo');
    expect(createApplication().snapshot().amountUnit).toBe('mojo');
  });

  it('is published to the view and survives a reload', async () => {
    const application = createApplication();
    await application.dispatch({ type: 'amount-unit', unit: 'xch' });
    expect(application.snapshot().amountUnit).toBe('xch');
    expect(storageRepository.query('amountUnit')).toBe('xch');

    releaseLeaseIfOwner();
    storageRepository._resetForTests();
    await storageRepository.claimApplicationState();
    expect(storageRepository.query('amountUnit')).toBe('xch');
    expect(createApplication().snapshot().amountUnit).toBe('xch');
  });
});
