/** @fileoverview Fresh Creator 5 firmware status for guarded commands. */

import type { FFPrinterDetail, FiveMClient } from '@ghosttypes/ff-api';

export async function readCreator5Detail(
  client: FiveMClient,
  timeout = 2_000
): Promise<FFPrinterDetail | null> {
  try {
    const { data } = await client.httpClient.post<{ code: number; detail?: FFPrinterDetail }>(
      client.getEndpoint('/detail'),
      { serialNumber: client.serialNumber, checkCode: client.checkCode },
      { timeout }
    );
    return data?.code === 0 ? (data.detail ?? null) : null;
  } catch {
    return null;
  }
}
