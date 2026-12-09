import { Socket } from 'node:net';
import { FiveMClient } from '@ghosttypes/ff-api';
import { afterEach, expect, it, jest } from '@jest/globals';
import { getConnectionStateManager } from '../services/ConnectionStateManager';
import { getPrinterDiscoveryService } from '../services/PrinterDiscoveryService';
import { getSavedPrinterService } from '../services/SavedPrinterService';
import type { PrinterDetails } from '../types/printer';
import { getConnectionFlowManager } from './ConnectionFlowManager';
import { getPrinterBackendManager } from './PrinterBackendManager';
import { getPrinterContextManager } from './PrinterContextManager';

jest.mock('../services/SavedPrinterService', () => {
  const service = {
    savePrinter: jest.fn(),
    updateLastConnected: jest.fn(),
  };
  return { getSavedPrinterService: () => service };
});

afterEach(async () => {
  jest.restoreAllMocks();
  const contextManager = getPrinterContextManager();
  const contextId = contextManager.getActiveContextId();
  if (contextId) {
    await getConnectionStateManager().clearContext(contextId);
    contextManager.removeContext(contextId);
  }
});

it.each([
  'Creator 5',
  'Creator 5 Pro',
])('reconnects a saved %s over its configured HTTP port without opening a legacy socket', async (printerModel) => {
  const printer: PrinterDetails = {
    Name: printerModel,
    IPAddress: '192.0.2.21',
    SerialNumber: 'TEST-CREATOR5',
    CheckCode: 'test-only',
    ClientType: 'new',
    printerModel,
    httpPort: 18898,
    commandPort: 18899,
    forceLegacyMode: true,
  };

  jest.spyOn(getPrinterDiscoveryService(), 'scanNetwork').mockResolvedValue([]);
  const verifyConnection = jest
    .spyOn(FiveMClient.prototype, 'verifyConnection')
    .mockResolvedValue(true);
  const sendProductCommand = jest
    .spyOn(FiveMClient.prototype, 'sendProductCommand')
    .mockResolvedValue(true);
  const socketConnect = jest.spyOn(Socket.prototype, 'connect').mockImplementation(function (
    this: Socket
  ) {
    return this;
  });
  const initializeBackend = jest
    .spyOn(getPrinterBackendManager(), 'initializeBackend')
    .mockResolvedValue({ success: true });

  const results = await getConnectionFlowManager().connectHeadlessFromSaved([printer]);

  expect(results).toEqual([
    { contextId: expect.any(String), printer: expect.objectContaining({ ...printer }) },
  ]);
  const [{ contextId }] = results;
  const client = getConnectionStateManager().getPrimaryClient(contextId);
  expect(client).toBeInstanceOf(FiveMClient);
  expect((client as FiveMClient).getEndpoint('/detail')).toBe('http://192.0.2.21:18898/detail');
  expect(client).toHaveProperty('httpOnly', true);
  expect(verifyConnection).toHaveBeenCalledTimes(1);
  expect(sendProductCommand).toHaveBeenCalledTimes(1);
  expect(socketConnect).not.toHaveBeenCalled();
  expect(initializeBackend).toHaveBeenCalledWith(contextId, {
    printerDetails: expect.objectContaining({
      httpPort: printer.httpPort,
      commandPort: printer.commandPort,
    }),
    primaryClient: client as FiveMClient,
    secondaryClient: undefined,
  });
  expect(getSavedPrinterService().updateLastConnected).toHaveBeenCalledWith(printer.SerialNumber);
});
