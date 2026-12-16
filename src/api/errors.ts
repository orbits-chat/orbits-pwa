import { Error_Code } from '../gen/orbits/v1/frame_pb'

/** An error answer from the server (REST or WebSocket); code UNSPECIFIED means it was not reached. */
export class ApiError extends Error {
  constructor(readonly code: Error_Code, message: string, readonly status = 0) {
    super(message || Error_Code[code] || 'error')
  }
}
