/** @fileoverview Shared browser and server job upload limit. */

const MAX_UPLOAD_MIB = 128;
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MIB * 1024 * 1024;
export const UPLOAD_SIZE_ERROR = `Job files must be ${MAX_UPLOAD_MIB} MiB or smaller.`;
